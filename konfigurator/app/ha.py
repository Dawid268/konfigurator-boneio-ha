"""Home Assistant access: registries over WebSocket, automations and config flows over REST,
and read-only discovery of ESPHome devices from HA's storage files."""
from __future__ import annotations

import json
import logging
import os
import re
import secrets
import time
import uuid
from pathlib import Path
from typing import Any

import aiohttp
import yaml

_LOG = logging.getLogger("konfigurator.ha")
AUTOMATION_PREFIX = "ks_"
MAX_AUTOMATION_BACKUPS = 20
_AUTOMATION_BACKUP_RE = re.compile(r"^\d{8}-\d{6}-[a-f0-9]+\.json$")


def valid_automation_backup_name(filename: str) -> bool:
    return bool(filename) and "/" not in filename and "\\" not in filename and bool(_AUTOMATION_BACKUP_RE.match(filename))


def _write_automation_backup_file(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        path.parent.chmod(0o700)
    except OSError:
        pass
    tmp = path.parent / f".{path.name}.{uuid.uuid4().hex}.tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(text.encode("utf-8"))
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    except BaseException:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise


class HAError(Exception):
    pass


class HAResolveError(HAError):
    """Exact HA resolution failed; ``code`` maps to an HTTP status in the server."""

    def __init__(self, message: str, code: str = "not_found") -> None:
        super().__init__(message)
        self.code = code


def fnv1a_32bit_hash(text: str) -> int:
    """ESPHome numeric device_id for a sub-device id (esphome/core/config.py)."""
    h = 2166136261
    for ch in str(text):
        h ^= ord(ch)
        h = (h * 16777619) & 0xFFFFFFFF
    return h


def _parent_device_id(device: dict) -> str | None:
    """HA 2026.9+ uses parent_device_id for sub-devices; older releases use via_device_id."""
    return device.get("parent_device_id") or device.get("via_device_id") or None


def _is_main_device(device: dict) -> bool:
    return _parent_device_id(device) is None


def _normalize_mac(mac: Any) -> str:
    return re.sub(r"[^0-9a-f]", "", str(mac or "").lower())


def _device_mac(device: dict | None) -> str | None:
    if not device:
        return None
    for conn in device.get("connections") or []:
        try:
            kind, value = conn[0], conn[1]
        except (TypeError, IndexError, KeyError):
            continue
        if kind == "mac" and value:
            return str(value)
    return None


def _ident_parts(device: dict) -> tuple[str | None, int | None]:
    """(mac prefix, numeric id) from the ESPHome identifier ["esphome", f"{mac}_{device_id}"]."""
    for ident in device.get("identifiers") or []:
        try:
            domain, value = ident[0], ident[1]
        except (TypeError, IndexError, KeyError):
            continue
        if str(domain) != "esphome":
            continue
        text = str(value)
        head, sep, tail = text.rpartition("_")
        if sep and tail.isdigit():
            return (head or None), int(tail)
        if text.isdigit():
            return None, int(text)
    return None, None


def _esphome_device_number(device: dict) -> int | None:
    return _ident_parts(device)[1]


def _expected_esphome_number(child: dict) -> int | None:
    sub = child.get("esphome_device_id") or child.get("esphome_subdevice_id")
    if not sub:
        if child.get("circuit_id"):
            sub = f"dev_{child['circuit_id']}"
        elif child.get("input_id") and ":" in str(child["input_id"]):
            ctrl, ch = str(child["input_id"]).split(":", 1)
            sub = f"dev_{ctrl}_{ch}"
    return fnv1a_32bit_hash(sub) if sub else None


def _device_display_name(device: dict) -> str:
    return device.get("name_by_user") or device.get("name") or ""


def match_ha_children(kids: list[dict], children: list[dict],
                      main_mac: str | None = None) -> tuple[dict[int, dict], list[dict]]:
    """Match project children to HA sub-devices of one controller. Pure, no I/O.

    Priority: 1) exact ESPHome identifier (FNV-1a of the generated sub-device
    id), 2) stored ha_device_id — unless that device carries an ESPHome
    identifier of a different sub-device, 3) name, but only when exactly one
    child and exactly one eligible device share the name. Devices that carry
    any ESPHome identifier are never matched by name to a different child.
    Returns ({child index: device}, [structured warnings]).
    """
    numbers = [_esphome_device_number(d) for d in kids]
    macs = [_ident_parts(d)[0] for d in kids]
    expected = [_expected_esphome_number(c) for c in children]
    main_mac_n = _normalize_mac(main_mac) if main_mac else ""

    def mac_ok(ki: int) -> bool:
        if numbers[ki] is None or not main_mac_n or not macs[ki]:
            return True
        return _normalize_mac(macs[ki]) == main_mac_n

    def warn(code: str, message: str, child: dict | None = None,
             device_ids: list[str] | None = None, name: str | None = None,
             group: list[dict] | None = None) -> dict:
        w: dict[str, Any] = {"code": code, "message": message,
                             "name": name or (child.get("name") if child else None)}
        if child:
            if child.get("circuit_id"):
                w["circuit_id"] = child["circuit_id"]
            if child.get("input_id"):
                w["input_id"] = child["input_id"]
        if group:
            w["children"] = [
                {"circuit_id": c.get("circuit_id"), "input_id": c.get("input_id"), "name": c.get("name")}
                for c in group
            ]
        if device_ids is not None:
            w["ha_device_ids"] = device_ids
        return w

    matches: dict[int, dict] = {}
    used: set[int] = set()
    warnings: list[dict] = []

    # Pass 1: exact ESPHome identifier.
    for ci, child in enumerate(children):
        exp = expected[ci]
        if exp is None:
            continue
        cands = [ki for ki in range(len(kids))
                 if ki not in used and numbers[ki] == exp and mac_ok(ki)]
        if len(cands) == 1:
            used.add(cands[0])
            matches[ci] = kids[cands[0]]
        elif len(cands) > 1:
            warnings.append(warn(
                "ambiguous_esphome_id",
                f"Kilka urządzeń HA ma ten sam identyfikator ESPHome obwodu „{child.get('name')}” — nie dopasowano",
                child, [kids[ki]["id"] for ki in cands]))

    # Pass 2: stored ha_device_id (weaker than the exact identifier above).
    for ci, child in enumerate(children):
        if ci in matches or not child.get("ha_device_id"):
            continue
        stored = child.get("ha_device_id")
        ki = next((i for i, d in enumerate(kids) if d.get("id") == stored and i not in used), None)
        if ki is None:
            continue
        if numbers[ki] is not None and expected[ci] is not None and numbers[ki] != expected[ci]:
            warnings.append(warn(
                "stored_id_conflict",
                f"Zapisane mapowanie „{child.get('name')}” wskazuje urządzenie z identyfikatorem "
                "ESPHome innego podurządzenia — zignorowano błędne mapowanie",
                child, [kids[ki]["id"]]))
            continue
        if numbers[ki] is not None and not mac_ok(ki):
            continue
        used.add(ki)
        matches[ci] = kids[ki]

    # Pass 3: name fallback, unambiguous cases only.
    remaining = [ci for ci in range(len(children)) if ci not in matches]
    if remaining:
        eligible = [ki for ki in range(len(kids)) if ki not in used and numbers[ki] is None]
        ineligible = [ki for ki in range(len(kids)) if ki not in used and numbers[ki] is not None]
        by_name_children: dict[str, list[int]] = {}
        for ci in remaining:
            by_name_children.setdefault(children[ci].get("name") or "", []).append(ci)
        by_name_eligible: dict[str, list[int]] = {}
        for ki in eligible:
            by_name_eligible.setdefault(_device_display_name(kids[ki]), []).append(ki)
        by_name_ineligible: dict[str, list[int]] = {}
        for ki in ineligible:
            by_name_ineligible.setdefault(_device_display_name(kids[ki]), []).append(ki)
        for name, idxs in by_name_children.items():
            if not name:
                continue
            cands = by_name_eligible.get(name, [])
            named_ineligible = by_name_ineligible.get(name, [])
            if len(idxs) == 1 and len(cands) == 1:
                used.add(cands[0])
                matches[idxs[0]] = kids[cands[0]]
                continue
            if not cands and not named_ineligible:
                continue  # device simply not in HA yet
            group = [children[i] for i in idxs]
            ids = [kids[ki]["id"] for ki in cands + named_ineligible]
            if len(idxs) == 1 and not cands and named_ineligible:
                warnings.append(warn(
                    "esphome_id_points_elsewhere",
                    f"Urządzenie „{name}” ma identyfikator ESPHome innego podurządzenia — "
                    "nie dopasowano go po nazwie",
                    group[0], ids, name=name))
            else:
                warnings.append(warn(
                    "ambiguous_name",
                    f"Niejednoznaczna nazwa „{name}” ({len(idxs)} w projekcie, "
                    f"{len(ids)} w HA) — niczego nie dopasowano po nazwie; "
                    "nadaj obwodom jednoznaczne nazwy albo dopasuj urządzenia w HA",
                    group[0], ids, name=name, group=group))
    return matches, warnings


def _controller_children(project: dict, ctrl: dict) -> list[dict]:
    """Sync-shaped child descriptors for one project controller (circuits + used inputs)."""
    children: list[dict] = []
    for c in project.get("circuits", []):
        if c.get("ctrl") == ctrl.get("id"):
            children.append({"name": c.get("name"), "circuit_id": c.get("id"),
                             "esphome_device_id": f"dev_{c.get('id')}",
                             "ha_device_id": c.get("ha_device_id")})
    for i in project.get("inputs", []):
        if i.get("ctrl") == ctrl.get("id") and i.get("kind") in ("button", "contact"):
            children.append({"name": i.get("name"), "input_id": f"{i.get('ctrl')}:{i.get('ch')}",
                             "esphome_device_id": f"dev_{i.get('ctrl')}_{i.get('ch')}",
                             "ha_device_id": i.get("ha_device_id")})
    return children


def _resolve_project_devices(project: dict, devices: list[dict]) -> dict[str, dict]:
    """Exact HA device for every circuit/input of the project (no name guessing beyond the matcher)."""
    out: dict[str, dict] = {}
    for ctrl in project.get("controllers", []):
        main = _find_main(devices, {"entry": ctrl.get("haEntry"), "name": ctrl.get("name"), "node": ctrl.get("node")})
        circuits: dict[str, dict] = {}
        inputs: dict[str, dict] = {}
        warnings: list[dict] = []
        if main:
            kids = [d for d in devices if _parent_device_id(d) == main["id"]]
            children = _controller_children(project, ctrl)
            matches, warnings = match_ha_children(kids, children, _device_mac(main))
            for idx, child in enumerate(children):
                dev = matches.get(idx)
                if not dev:
                    continue
                if child.get("circuit_id"):
                    circuits[child["circuit_id"]] = dev
                elif child.get("input_id"):
                    inputs[child["input_id"]] = dev
        out[str(ctrl.get("id"))] = {"main": main, "circuits": circuits, "inputs": inputs, "warnings": warnings}
    return out


def _entity_info(entry: dict, states_by_id: dict[str, dict]) -> dict:
    entity_id = entry.get("entity_id") or ""
    st = states_by_id.get(entity_id)
    state = st.get("state") if st else None
    attributes = st.get("attributes") if st and isinstance(st.get("attributes"), dict) else {}
    return {
        "entity_id": entity_id,
        "domain": entity_id.split(".", 1)[0] if "." in entity_id else "",
        "platform": entry.get("platform"),
        "unique_id": entry.get("unique_id"),
        "disabled": bool(entry.get("disabled_by")),
        "disabled_by": entry.get("disabled_by"),
        "state": state,
        # Real press kind of an HA event entity (single/double/hold/...); the
        # overview shows it in Polish instead of a raw timestamp.
        "event_type": attributes.get("event_type"),
        "available": bool(st) and state != "unavailable",
    }


def _entities_by_device(entities: list[dict]) -> dict[str, list[dict]]:
    out: dict[str, list[dict]] = {}
    for e in entities or []:
        if e.get("device_id") and e.get("entity_id"):
            out.setdefault(str(e["device_id"]), []).append(e)
    return out


def _pick_entity(infos: list[dict], wanted_domain: str) -> dict | None:
    live = [i for i in infos if not i["disabled"]]
    pool = [i for i in live if i["domain"] == wanted_domain] or live
    return pool[0] if pool else (infos[0] if infos else None)


def _entity_matches_channel(entry: dict, ch: str) -> bool:
    for value in (entry.get("unique_id"), entry.get("entity_id")):
        text = str(value or "")
        if text == ch or text.endswith(f"_{ch}") or text.endswith(f"-{ch}"):
            return True
    return False


def _input_watch_list(project: dict, devices: list[dict], entities: list[dict],
                      node: str, channels: list[str] | None = None) -> tuple[list[dict], list[dict]]:
    """Observable HA entities for one controller's inputs, resolved through the registries.

    Buttons are internal in ESPHome, so only their event entities (buttons with
    "send clicks to HA") and contacts' binary_sensors can be watched. Free
    channels resolve to the diagnostic binary_sensor on the main device when
    the firmware exposes it. Inputs without any watched entity produce a
    structured warning instead of a guess.
    """
    ctrl = next((c for c in project.get("controllers", []) if c.get("node") == node), None)
    if ctrl is None:
        return [], [{"code": "no_controller", "message": f"Sterownik {node} nie istnieje w projekcie"}]
    resolved = _resolve_project_devices(project, devices).get(str(ctrl.get("id")), {})
    main = resolved.get("main")
    by_device = _entities_by_device(entities)
    records = [i for i in project.get("inputs", []) if i.get("ctrl") == ctrl.get("id")]
    watch: list[dict] = []
    warnings: list[dict] = []

    def add(kind: str, ch: str, name: str | None, device: dict | None, domains: tuple[str, ...]) -> None:
        infos: list[dict] = []
        if device is not None:
            for e in by_device.get(str(device.get("id")), []):
                domain = str(e.get("entity_id", "")).split(".", 1)[0]
                if domain in domains:
                    infos.append(e)
        if kind == "unused" and main is not None:
            for e in by_device.get(str(main.get("id")), []):
                domain = str(e.get("entity_id", "")).split(".", 1)[0]
                if domain == "binary_sensor" and _entity_matches_channel(e, ch):
                    infos.append(e)
        entity_ids = sorted({str(e["entity_id"]) for e in infos})
        watch.append({"ctrl": ctrl.get("id"), "ch": ch, "kind": kind, "name": name or ch,
                      "entity_id": entity_ids[0] if entity_ids else None,
                      "entity_ids": entity_ids})
        if not entity_ids:
            if kind == "unused":
                msg = (f"Wolne wejście {ch} nie jest udostępnione w HA. Włącz opcję "
                       "„Udostępniaj nieużywane wejścia”, zapisz pliki i wgraj firmware na sterownik, "
                       "a potem uruchom nasłuch ponownie.")
            elif kind == "contact":
                msg = f"Wejście {ch} nie ma encji binary_sensor w HA — sprawdź, czy sterownik jest dodany do HA i dostępny."
            else:
                msg = (f"Wejście {ch} nie ma dostępnej encji zdarzeń w HA (przycisk jest internal). "
                       "Włącz dla niego „Wysyłaj kliknięcia do HA”, zapisz pliki i wgraj firmware; "
                       "przyciski rolety w trybie „trzymaj” rozpoznasz po włączeniu opcji "
                       "„Udostępniaj nieużywane wejścia”.")
            warnings.append({"code": "not_observable", "ch": ch, "ctrl": ctrl.get("id"), "message": msg})

    seen: set[str] = set()
    for rec in records:
        ch = str(rec.get("ch"))
        seen.add(ch)
        kind = str(rec.get("kind") or "unused")
        if kind == "contact":
            add(kind, ch, rec.get("name"), resolved.get("inputs", {}).get(f"{ctrl.get('id')}:{ch}"), ("binary_sensor",))
        elif kind == "button":
            dev = resolved.get("inputs", {}).get(f"{ctrl.get('id')}:{ch}")
            before = len(watch)
            add(kind, ch, rec.get("name"), dev, ("event", "binary_sensor"))
            if watch[before]["entity_ids"]:
                event_ids = [eid for eid in watch[before]["entity_ids"] if eid.startswith("event.")]
                if event_ids:
                    watch[before]["entity_ids"] = event_ids
                    watch[before]["entity_id"] = event_ids[0]
        else:
            add("unused", ch, rec.get("name"), None, ("binary_sensor",))
    for ch in channels or []:
        ch = str(ch)
        if ch and ch not in seen:
            seen.add(ch)
            add("unused", ch, None, None, ("binary_sensor",))
    return watch, warnings


async def _rename_entities_with_own_names(ws: Any, entities: list[dict], device_id: Any, name: str) -> list[str]:
    """Rename entities of one device that carry their own user name masking the device name.

    The entity registry carries a user-set name in "name" (unlike devices,
    which use name_by_user) and config/entity_registry/update accepts
    "name" as well. An entity's own area_id masks the device's room, so it
    is cleared (None) to let the entity inherit the device's area.
    entity_id (and thus automations) stays untouched. Entities following
    the device name and room need no update.
    Returns the entity_ids that were updated.
    """
    renamed: list[str] = []
    for e in entities or []:
        if str(e.get("device_id")) != str(device_id) or e.get("disabled_by"):
            continue
        if not e.get("entity_id"):
            continue
        upd: dict[str, Any] = {}
        if e.get("name") and e["name"] != name:
            upd["name"] = name
        if e.get("area_id"):
            upd["area_id"] = None
        if upd:
            await ws.call("config/entity_registry/update", entity_id=e["entity_id"], **upd)
            renamed.append(str(e["entity_id"]))
    return renamed


def _snapshot_of(watch: list[dict], states_by_id: dict[str, dict]) -> dict[str, list[Any]]:
    out: dict[str, list[Any]] = {}
    for item in watch:
        for eid in item["entity_ids"]:
            st = states_by_id.get(eid)
            out[eid] = [st.get("state") if st else None,
                        st.get("last_changed") if st else None,
                        st.get("last_updated") if st else None]
    return out


class HA:
    """Thin client. base_url is e.g. http://supervisor/core (add-on) or http://homeassistant.local:8123."""

    def __init__(self, base_url: str | None, token: str | None, config_dir: Path,
                 automation_backup_dir: Path | None = None):
        self.base = (base_url or "").rstrip("/")
        self.token = token
        self.config_dir = config_dir
        self.automation_backup_dir = automation_backup_dir

    @property
    def available(self) -> bool:
        return bool(self.base and self.token)

    def _headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.token}", "Content-Type": "application/json"}

    # ---------- REST ----------
    async def rest(self, session: aiohttp.ClientSession, method: str, path: str, body: Any = None) -> Any:
        async with session.request(method, f"{self.base}/api/{path}", headers=self._headers(),
                                   data=None if body is None else json.dumps(body)) as r:
            text = await r.text()
            if r.status >= 400:
                raise HAError(f"{method} /api/{path}: HTTP {r.status} {text[:300]}")
            return json.loads(text) if text else None

    # ---------- WebSocket ----------
    async def ws_session(self, session: aiohttp.ClientSession) -> "WS":
        url = self.base.replace("http://", "ws://").replace("https://", "wss://") + "/api/websocket"
        ws = await session.ws_connect(url, heartbeat=30)
        msg = await ws.receive_json()
        if msg.get("type") != "auth_required":
            raise HAError(f"Nieoczekiwana odpowiedź HA: {msg}")
        await ws.send_json({"type": "auth", "access_token": self.token})
        msg = await ws.receive_json()
        if msg.get("type") != "auth_ok":
            raise HAError("Home Assistant odrzucił token")
        return WS(ws)

    # ---------- discovery from storage (works without token) ----------
    def _storage(self, name: str) -> dict:
        p = self.config_dir / ".storage" / name
        try:
            return json.loads(p.read_text(encoding="utf-8")).get("data", {})
        except (OSError, ValueError):
            return {}

    def esphome_devices(self) -> list[dict]:
        entries = [e for e in self._storage("core.config_entries").get("entries", []) if e.get("domain") == "esphome"]
        devices = self._storage("core.device_registry").get("devices", [])
        out = []
        for e in entries:
            main = next((d for d in devices if e["entry_id"] in d.get("config_entries", []) and _is_main_device(d)), None)
            data = e.get("data", {})
            out.append({
                "entry_id": e["entry_id"], "title": e.get("title"), "host": data.get("host"), "port": data.get("port", 6053),
                "has_key": bool(data.get("noise_psk")), "name": (main or {}).get("name_by_user") or (main or {}).get("name"),
                "manufacturer": (main or {}).get("manufacturer"), "model": (main or {}).get("model"),
                "sw_version": (main or {}).get("sw_version"), "device_id": (main or {}).get("id"),
                "mac": next((c[1] for c in (main or {}).get("connections", []) if c[0] == "mac"), None),
            })
        return out

    def esphome_key(self, entry_id: str) -> str | None:
        for e in self._storage("core.config_entries").get("entries", []):
            if e.get("entry_id") == entry_id and e.get("domain") == "esphome":
                return e.get("data", {}).get("noise_psk")
        return None

    # ---------- high level ----------
    async def get_floors(self) -> list[dict]:
        """Get list of floors (with real names) from Home Assistant."""
        async with aiohttp.ClientSession() as s:
            ws = await self.ws_session(s)
            try:
                floors = await ws.call("config/floor_registry/list")
                return [{"floor_id": f["floor_id"], "name": f["name"], "level": f.get("level", 0)} for f in floors]
            finally:
                await ws.close()

    async def get_areas(self) -> list[dict]:
        """Get list of areas from Home Assistant, with real floor names resolved."""
        async with aiohttp.ClientSession() as s:
            ws = await self.ws_session(s)
            try:
                floors = {f["floor_id"]: f["name"] for f in await ws.call("config/floor_registry/list")}
                areas = await ws.call("config/area_registry/list")
                return [{"area_id": a["area_id"], "name": a["name"], "floor_id": a.get("floor_id"),
                         "floor_name": floors.get(a.get("floor_id")) if a.get("floor_id") else None} for a in areas]
            finally:
                await ws.close()

    async def _registries(self, s: aiohttp.ClientSession) -> tuple[list[dict], list[dict]]:
        ws = await self.ws_session(s)
        try:
            devices = await ws.call("config/device_registry/list") or []
            entities = await ws.call("config/entity_registry/list") or []
            return list(devices), list(entities)
        finally:
            await ws.close()

    async def _states_by_id(self, s: aiohttp.ClientSession) -> dict[str, dict]:
        states = await self.rest(s, "GET", "states") or []
        return {str(st["entity_id"]): st for st in states if isinstance(st, dict) and st.get("entity_id")}

    async def bindings(self, project: dict) -> dict:
        """Exact circuit/input -> HA entity bindings with states and controller availability.

        Resolution goes through the device and entity registries only: a
        circuit's entities are those registered on its exact sub-device.
        """
        async with aiohttp.ClientSession() as s:
            devices, entities = await self._registries(s)
            states_by_id = await self._states_by_id(s)
        resolved_all = _resolve_project_devices(project, devices)
        by_device = _entities_by_device(entities)
        controllers_out: list[dict] = []
        all_warnings: list[dict] = []
        for ctrl in project.get("controllers", []):
            resolved = resolved_all.get(str(ctrl.get("id")), {})
            main = resolved.get("main")
            for w in resolved.get("warnings", []):
                all_warnings.append({**w, "controller_id": ctrl.get("id"), "controller": ctrl.get("name")})
            circuits_out: list[dict] = []
            pool: list[dict] = []
            for c in project.get("circuits", []):
                if c.get("ctrl") != ctrl.get("id"):
                    continue
                dev = resolved.get("circuits", {}).get(str(c.get("id")))
                infos = [_entity_info(e, states_by_id) for e in by_device.get(str(dev["id"]), [])
                         if str(e.get("entity_id", "")).split(".", 1)[0] in ("light", "switch", "cover")] if dev else []
                pool += infos
                wanted = {"light": "light", "switch": "switch", "cover": "cover"}.get(str(c.get("type")), "")
                picked = _pick_entity(infos, wanted)
                circuits_out.append({
                    "circuit_id": c.get("id"), "name": c.get("name"), "type": c.get("type"),
                    "out": c.get("out"), "out2": c.get("out2"), "area": c.get("area"),
                    "ha_device_id": dev["id"] if dev else None,
                    "entity_id": picked["entity_id"] if picked else None,
                    "state": picked["state"] if picked else None,
                    "available": bool(picked and picked["available"]),
                    "entities": infos,
                })
            if not pool and main is not None:
                pool = [_entity_info(e, states_by_id) for e in by_device.get(str(main["id"]), [])]
            if any(i["available"] for i in pool):
                online, status = True, "online"
            elif pool:
                online, status = False, "offline"
            else:
                online, status = None, "unknown"
            inputs_out: list[dict] = []
            for inp in project.get("inputs", []):
                if inp.get("ctrl") != ctrl.get("id"):
                    continue
                kind = str(inp.get("kind") or "unused")
                dev = resolved.get("inputs", {}).get(f"{ctrl.get('id')}:{inp.get('ch')}")
                if kind == "unused":
                    raw = [e for e in by_device.get(str(main["id"]), []) if main is not None
                           and str(e.get("entity_id", "")).split(".", 1)[0] == "binary_sensor"
                           and _entity_matches_channel(e, str(inp.get("ch")))] if main else []
                    wanted_domain = "binary_sensor"
                else:
                    raw = list(by_device.get(str(dev["id"]), [])) if dev else []
                    wanted_domain = "binary_sensor" if kind == "contact" else "event"
                domains = (wanted_domain,) if kind != "button" else ("event", "binary_sensor")
                infos = [_entity_info(e, states_by_id) for e in raw
                         if str(e.get("entity_id", "")).split(".", 1)[0] in domains]
                if kind == "button":
                    events = [i for i in infos if i["domain"] == "event"]
                    if events:
                        infos = events
                picked = _pick_entity(infos, wanted_domain)
                inputs_out.append({
                    "input_id": f"{ctrl.get('id')}:{inp.get('ch')}",
                    "ctrl": ctrl.get("id"), "ch": inp.get("ch"), "name": inp.get("name"),
                    "kind": kind, "area": inp.get("area"),
                    "ha_device_id": dev["id"] if dev else None,
                    "entity_id": picked["entity_id"] if picked else None,
                    "state": picked["state"] if picked else None,
                    "event_type": picked.get("event_type") if picked else None,
                    "available": bool(picked and picked["available"]),
                    "entities": infos,
                })
            controllers_out.append({
                "id": ctrl.get("id"), "node": ctrl.get("node"), "name": ctrl.get("name"),
                "ha_device_id": main["id"] if main else None,
                "online": online, "status": status,
                "circuits": circuits_out, "inputs": inputs_out,
            })
        return {
            "controllers": controllers_out,
            "floors": [{"id": f.get("id"), "name": f.get("name"), "level": f.get("level", 0),
                        "ha_id": f.get("ha_id")} for f in project.get("floors", [])],
            "areas": [{"id": a.get("id"), "name": a.get("name"), "floor": a.get("floor"),
                       "ha_id": a.get("ha_id")} for a in project.get("areas", [])],
            "warnings": all_warnings,
        }

    async def set_circuit_output(self, project: dict, circuit: dict, action: str) -> dict:
        """Toggle a circuit through its exact HA entity. Never guesses an entity_id."""
        ctrl = next((c for c in project.get("controllers", []) if c.get("id") == circuit.get("ctrl")), None)
        if ctrl is None:
            raise HAResolveError(f"Obwód {circuit.get('name')} nie należy do żadnego sterownika w projekcie")
        async with aiohttp.ClientSession() as s:
            devices, entities = await self._registries(s)
            states_by_id = await self._states_by_id(s)
            resolved = _resolve_project_devices(project, devices).get(str(ctrl.get("id")), {})
            dev = resolved.get("circuits", {}).get(str(circuit.get("id")))
            if dev is None:
                raise HAResolveError(
                    f"Nie udało się dopasować urządzenia obwodu „{circuit.get('name')}” w HA "
                    "po identyfikatorze ESPHome — najpierw wgraj firmware i dodaj sterownik do HA, "
                    "a potem zsynchronizuj projekt")
            wanted = {"light": "light", "switch": "switch", "cover": "cover"}.get(str(circuit.get("type")))
            if wanted is None:
                raise HAResolveError(f"Nieznany typ obwodu: {circuit.get('type')!r}", "bad_request")
            by_device = _entities_by_device(entities)
            infos = [_entity_info(e, states_by_id) for e in by_device.get(str(dev["id"]), [])
                     if str(e.get("entity_id", "")).split(".", 1)[0] in ("light", "switch", "cover")]
            live_wanted = [i for i in infos if not i["disabled"] and i["domain"] == wanted]
            if len(live_wanted) > 1:
                raise HAResolveError(
                    f"Obwód „{circuit.get('name')}” ma kilka encji {wanted} w HA — napraw wpisy w rejestrze encji",
                    "ambiguous")
            if not live_wanted:
                raise HAResolveError(
                    f"Obwód „{circuit.get('name')}” nie ma (aktywnej) encji {wanted} w HA")
            picked = live_wanted[0]
            entity_id = picked["entity_id"]
            if not picked["available"]:
                raise HAResolveError(
                    f"Encja {entity_id} jest niedostępna — sterownik jest offline albo encja jest wyłączona",
                    "unavailable")
            if wanted == "cover":
                if action == "toggle":
                    raise HAResolveError("Roleta nie obsługuje akcji toggle — użyj on (otwórz) albo off (zamknij)",
                                         "bad_request")
                service = "open_cover" if action == "on" else "close_cover"
            else:
                service = {"on": "turn_on", "off": "turn_off", "toggle": "toggle"}[action]
            await self.rest(s, "POST", f"services/{wanted}/{service}", {"entity_id": entity_id})
        return {"success": True, "action": action, "entity_id": entity_id,
                "state_before": picked["state"],
                "message": f"Wykonano {action} na encji {entity_id}"}

    async def sync_circuit_label(self, project: dict, circuit: dict) -> dict:
        """Push one circuit's label (name, room) to its exact HA device.

        Sets the device's name_by_user and area_id (creating the HA area when
        missing) and renames entities that carry their own masking name.
        Device resolution goes through the exact ESPHome identifier matcher —
        nothing is guessed by name when identifiers exist. Raises HAError /
        HAResolveError on failure; callers keep the local label regardless.
        Returns {"ha_device_id", "area_id", "renamed_entities", "room_created"}.
        """
        ctrl = next((c for c in project.get("controllers", []) if c.get("id") == circuit.get("ctrl")), None)
        if ctrl is None:
            raise HAResolveError(f"Obwód {circuit.get('name')} nie należy do żadnego sterownika w projekcie")
        room_created = False
        area_ha_id: str | None = None
        renamed: list[str] = []
        async with aiohttp.ClientSession() as s:
            ws = await self.ws_session(s)
            try:
                devices = await ws.call("config/device_registry/list") or []
                entities = await ws.call("config/entity_registry/list") or []
                resolved = _resolve_project_devices(project, devices).get(str(ctrl.get("id")), {})
                dev = resolved.get("circuits", {}).get(str(circuit.get("id")))
                if dev is None:
                    raise HAResolveError(
                        f"Nie udało się dopasować urządzenia obwodu „{circuit.get('name')}” w HA "
                        "po identyfikatorze ESPHome — najpierw wgraj firmware i dodaj sterownik do HA")
                area_rec = next((a for a in project.get("areas", []) if a.get("id") == circuit.get("area")), None) \
                    if circuit.get("area") else None
                if area_rec is not None:
                    areas = await ws.call("config/area_registry/list") or []
                    rec = next((a for a in areas if area_rec.get("ha_id") and a.get("area_id") == area_rec["ha_id"]), None) \
                        or next((a for a in areas if a.get("name") == area_rec.get("name")), None)
                    if rec is None:
                        floor_id = None
                        floor_rec = next((f for f in project.get("floors", []) if f.get("id") == area_rec.get("floor")), None)
                        if floor_rec is not None:
                            floors = await ws.call("config/floor_registry/list") or []
                            frec = next((f for f in floors if floor_rec.get("ha_id") and f.get("floor_id") == floor_rec["ha_id"]), None) \
                                or next((f for f in floors if f.get("name") == floor_rec.get("name")), None)
                            floor_id = frec.get("floor_id") if frec else None
                        rec = await ws.call("config/area_registry/create", name=area_rec["name"], floor_id=floor_id)
                        room_created = True
                    area_ha_id = rec["area_id"]
                name = str(circuit.get("name") or "")
                upd: dict[str, Any] = {}
                if name and dev.get("name_by_user") != name:
                    upd["name_by_user"] = name
                if area_ha_id and dev.get("area_id") != area_ha_id:
                    upd["area_id"] = area_ha_id
                if upd:
                    await ws.call("config/device_registry/update", device_id=dev["id"], **upd)
                if name:
                    renamed = await _rename_entities_with_own_names(ws, entities, dev["id"], name)
            finally:
                await ws.close()
        return {"ha_device_id": dev["id"], "area_id": area_ha_id,
                "renamed_entities": renamed, "room_created": room_created}

    async def listen_start(self, project: dict, node: str, channels: list[str] | None = None) -> dict:
        async with aiohttp.ClientSession() as s:
            devices, entities = await self._registries(s)
            states_by_id = await self._states_by_id(s)
        watch, warnings = _input_watch_list(project, devices, entities, node, channels)
        for item in watch:
            if item["entity_ids"] and not any(eid in states_by_id for eid in item["entity_ids"]):
                warnings.append({
                    "code": "not_observable", "ch": item["ch"], "ctrl": item["ctrl"],
                    "message": (f"Wejście {item['ch']}: encja w HA nie ma stanu (jest wyłączona, "
                                "niedostępna albo sterownik jest offline) — włącz ją w HA / wgraj firmware "
                                "z udostępnionymi wejściami i spróbuj ponownie"),
                })
        snapshot = _snapshot_of(watch, states_by_id)
        for item in watch:
            item["state"] = states_by_id.get(item["entity_id"], {}).get("state") if item["entity_id"] else None
        return {"watch": watch, "snapshot": snapshot, "warnings": warnings}

    async def listen_poll(self, project: dict, node: str, channels: list[str] | None,
                          snapshot: Any) -> dict:
        old: dict[str, Any] = snapshot if isinstance(snapshot, dict) else {}
        async with aiohttp.ClientSession() as s:
            devices, entities = await self._registries(s)
            states_by_id = await self._states_by_id(s)
        watch, warnings = _input_watch_list(project, devices, entities, node, channels)
        new_snapshot = _snapshot_of(watch, states_by_id)
        changed: list[dict] = []
        for item in watch:
            hits = {}
            for eid in item["entity_ids"]:
                cur = new_snapshot.get(eid)
                prev = old.get(eid)
                prev_triple = list(prev) if isinstance(prev, (list, tuple)) else [None, None, None]
                if cur is not None and prev_triple != cur:
                    hits[eid] = cur[0]
            if hits:
                changed.append({**item, "states": hits,
                                "state": hits.get(item["entity_id"]) if item["entity_id"] else next(iter(hits.values()), None)})
        return {"changed": changed, "snapshot": new_snapshot, "watch": watch, "warnings": warnings}

    async def sync(self, payload: dict) -> dict:
        """Bring floors, areas, labels, device areas/labels and generated automations in line with the project.

        Returns {"log": [...], "mappings": [...], "warnings": [...],
        "floor_mappings": [...], "area_mappings": [...]} so the caller can
        persist the exact device/floor/area ids back into the project.
        """
        log: list[str] = []
        mappings: list[dict] = []
        warnings: list[dict] = []
        floor_mappings: list[dict] = []
        area_mappings: list[dict] = []
        async with aiohttp.ClientSession() as s:
            ws = await self.ws_session(s)
            try:
                floors_by_id: dict[str, dict] = {}
                floors_by_name: dict[str, dict] = {}
                for f in await ws.call("config/floor_registry/list"):
                    floors_by_id[f["floor_id"]] = f
                    floors_by_name[f["name"]] = f
                floor_by_project_id: dict[str, dict] = {}
                for f in payload.get("floors", []):
                    rec = None
                    # A stored HA floor id wins over the name: never duplicate a floor.
                    if f.get("ha_id") and f["ha_id"] in floors_by_id:
                        rec = floors_by_id[f["ha_id"]]
                    elif f.get("name") in floors_by_name:
                        rec = floors_by_name[f["name"]]
                    if rec is None:
                        rec = await ws.call("config/floor_registry/create", name=f["name"], level=f.get("level", 0))
                        floors_by_id[rec["floor_id"]] = rec
                        floors_by_name[rec["name"]] = rec
                        log.append(f"Utworzono piętro {f['name']}")
                    floors_by_name[f["name"]] = rec
                    if f.get("id"):
                        floor_by_project_id[f["id"]] = rec
                        floor_mappings.append({"floor_id": f["id"], "ha_id": rec["floor_id"]})
                areas_by_id: dict[str, dict] = {}
                areas_by_name: dict[str, dict] = {}
                for a in await ws.call("config/area_registry/list"):
                    areas_by_id[a["area_id"]] = a
                    areas_by_name[a["name"]] = a
                areas = areas_by_name
                for a in payload.get("areas", []):
                    floor_rec = None
                    if a.get("floor_ha_id") and a["floor_ha_id"] in floors_by_id:
                        floor_rec = floors_by_id[a["floor_ha_id"]]
                    elif a.get("floor_ref") and a["floor_ref"] in floor_by_project_id:
                        floor_rec = floor_by_project_id[a["floor_ref"]]
                    elif a.get("floor"):
                        floor_rec = floors_by_name.get(a["floor"])
                    floor_id = floor_rec.get("floor_id") if floor_rec else None
                    rec = None
                    if a.get("ha_id") and a["ha_id"] in areas_by_id:
                        rec = areas_by_id[a["ha_id"]]
                    elif a.get("name") in areas_by_name:
                        rec = areas_by_name[a["name"]]
                    if rec is None:
                        rec = await ws.call("config/area_registry/create", name=a["name"], floor_id=floor_id)
                        areas_by_id[rec["area_id"]] = rec
                        areas_by_name[rec["name"]] = rec
                        log.append(f"Utworzono pokój {a['name']}")
                    elif floor_id and rec.get("floor_id") != floor_id:
                        rec = await ws.call("config/area_registry/update", area_id=rec["area_id"], floor_id=floor_id)
                        log.append(f"Pokój {a['name']} przypisany do piętra {a.get('floor') or floor_id}")
                        areas_by_id[rec["area_id"]] = rec
                    areas_by_name[a["name"]] = rec
                    if a.get("id"):
                        area_mappings.append({"area_id": a["id"], "ha_id": rec["area_id"]})
                labels = {lb["name"]: lb for lb in await ws.call("config/label_registry/list")}
                for name in payload.get("labels", []):
                    if name not in labels:
                        labels[name] = await ws.call("config/label_registry/create", name=name)
                        log.append(f"Utworzono etykietę {name}")
                devices = await ws.call("config/device_registry/list")
                entities = await ws.call("config/entity_registry/list") or []
                for c in payload.get("controllers", []):
                    main = _find_main(devices, c)
                    if not main:
                        log.append(f"{c['name']}: sterownika nie ma jeszcze w HA — dodaj go (krok „Dodaj do HA”)")
                        continue
                    want_area = areas.get(c.get("area") or "", {}).get("area_id")
                    if want_area and main.get("area_id") != want_area:
                        await ws.call("config/device_registry/update", device_id=main["id"], area_id=want_area)
                    kids = [d for d in devices if _parent_device_id(d) == main["id"]]
                    children = c.get("children", [])
                    matches, ctrl_warnings = match_ha_children(kids, children, _device_mac(main))
                    for w in ctrl_warnings:
                        w = {**w, "controller_id": c.get("id"), "controller": c.get("name")}
                        warnings.append(w)
                        log.append(f"{c['name']}: ⚠ {w['message']}")
                    for idx, child in enumerate(children):
                        match = matches.get(idx)
                        if not match:
                            continue
                        # A phone label saved locally but not yet confirmed in HA
                        # (label_sync saved/error): this full sync must push the
                        # current name/room instead of leaving the old HA name.
                        pending_label = child.get("circuit_id") and child.get("label_sync") in ("saved", "error")
                        child_area_id = areas.get(child.get("area") or "", {}).get("area_id")
                        upd: dict[str, Any] = {}
                        if pending_label and child.get("name") and match.get("name_by_user") != child["name"]:
                            upd["name_by_user"] = child["name"]
                        if child_area_id and match.get("area_id") != child_area_id:
                            upd["area_id"] = child_area_id
                        lab = sorted({labels[n]["label_id"] for n in child.get("labels", []) if n in labels} | set(match.get("labels", [])))
                        if lab != sorted(match.get("labels", [])):
                            upd["labels"] = lab
                        if upd:
                            await ws.call("config/device_registry/update", device_id=match["id"], **upd)
                            log.append(f"{c['name']} → {child['name']} ({child.get('area', 'bez pokoju')}): zaktualizowano pokój/etykiety")
                        label_synced = False
                        if pending_label and child.get("name"):
                            await _rename_entities_with_own_names(ws, entities, match["id"], child["name"])
                            label_synced = True
                        mapping: dict[str, Any] = {
                            "circuit_id": child.get("circuit_id"),
                            "input_id": child.get("input_id"),
                            "ha_device_id": match["id"],
                            "controller_id": c.get("id"),
                        }
                        if label_synced:
                            mapping["label_synced"] = True
                        mappings.append(mapping)
                    log.append(f"{c['name']}: urządzenia sprawdzone")
            finally:
                await ws.close()
            log += await self.push_automations(
                s, payload.get("automations", ""),
                confirm_delete_stale=bool(payload.get("confirm_delete_stale")))
        return {"log": log, "mappings": mappings, "warnings": warnings,
                "floor_mappings": floor_mappings, "area_mappings": area_mappings}

    async def _automation_config(self, s: aiohttp.ClientSession, aid: str) -> dict | None:
        try:
            data = await self.rest(s, "GET", f"config/automation/config/{aid}")
        except HAError:
            return None
        return data if isinstance(data, dict) else None

    def _save_automation_backup(self, configs: dict[str, Any]) -> str | None:
        """Persist configs of ks_ automations about to change/be deleted. Raises HAError on failure."""
        if self.automation_backup_dir is None or not configs:
            return None
        try:
            ts = time.strftime("%Y%m%d-%H%M%S")
            self.automation_backup_dir.mkdir(parents=True, exist_ok=True)
            filename = ""
            path = self.automation_backup_dir / "placeholder.json"
            for _ in range(100):
                filename = f"{ts}-{secrets.token_hex(3)}.json"
                path = self.automation_backup_dir / filename
                if not path.exists():
                    break
            record = {"time": ts, "automations": configs}
            _write_automation_backup_file(path, json.dumps(record, ensure_ascii=False, indent=1))
            # Retention: keep the newest MAX_AUTOMATION_BACKUPS automatic copies.
            files = sorted(
                (p for p in self.automation_backup_dir.glob("*.json") if valid_automation_backup_name(p.name)),
                key=lambda p: (p.stat().st_mtime, p.name), reverse=True)
            for old in files[MAX_AUTOMATION_BACKUPS:]:
                try:
                    old.unlink()
                except OSError:
                    pass
        except OSError as e:
            raise HAError(f"Nie udało się zapisać kopii automatyzacji ks_ przed synchronizacją ({e})") from e
        return filename

    def list_automation_backups(self) -> list[dict]:
        if self.automation_backup_dir is None or not self.automation_backup_dir.exists():
            return []
        out: list[dict] = []
        try:
            paths = sorted(
                (p for p in self.automation_backup_dir.glob("*.json") if valid_automation_backup_name(p.name)),
                key=lambda p: (p.stat().st_mtime, p.name), reverse=True)
        except OSError:
            return []
        for path in paths:
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
                ids = sorted(data.get("automations", {}).keys()) if isinstance(data.get("automations"), dict) else []
                when = data.get("time", path.name[:15])
            except (OSError, ValueError):
                ids, when = [], path.name[:15]
            out.append({"filename": path.name, "time": when, "ids": ids, "count": len(ids)})
        return out

    async def restore_automation_backup(self, filename: str) -> list[str]:
        """Re-post the ks_ automations stored in a backup taken before a sync."""
        if not valid_automation_backup_name(filename):
            raise ValueError("Nieprawidłowa nazwa kopii automatyzacji")
        if self.automation_backup_dir is None:
            raise HAError("Brak katalogu kopii automatyzacji")
        path = self.automation_backup_dir / filename
        if not path.is_file():
            raise FileNotFoundError(filename)
        try:
            path.resolve().relative_to(self.automation_backup_dir.resolve())
        except ValueError as e:
            raise ValueError("Nieprawidłowa ścieżka kopii automatyzacji") from e
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as e:
            raise HAError(f"Uszkodzona kopia automatyzacji: {e}") from e
        configs = data.get("automations") if isinstance(data, dict) else None
        if not isinstance(configs, dict):
            raise HAError("Uszkodzona kopia automatyzacji: brak sekcji automations")
        restored: list[str] = []
        async with aiohttp.ClientSession() as s:
            for aid in sorted(configs):
                await self.rest(s, "POST", f"config/automation/config/{aid}", configs[aid])
                restored.append(aid)
        return restored

    async def get_ks_automations(self) -> list[dict]:
        """Read-only list of the ks_ automation configs currently in HA.

        Used to rebuild button actions/rules when importing pre-metadata
        ESPHome files, and to show the user which ks_ automations a sync
        would delete. Never writes anything."""
        async with aiohttp.ClientSession() as s:
            states = await self.rest(s, "GET", "states")
            ids = [
                str(st["attributes"]["id"]) for st in states
                if st.get("entity_id", "").startswith("automation.")
                and str(st.get("attributes", {}).get("id", "")).startswith(AUTOMATION_PREFIX)
            ]
            out: list[dict] = []
            for aid in ids:
                cfg = await self._automation_config(s, aid)
                if isinstance(cfg, dict):
                    out.append(cfg)
            return out

    async def push_automations(self, s: aiohttp.ClientSession, automations_yaml: str,
                               confirm_delete_stale: bool = False) -> list[str]:
        items = yaml.safe_load(automations_yaml or "") or []
        wanted = {a["id"]: a for a in items if isinstance(a, dict) and a.get("id")}
        log = []
        states = await self.rest(s, "GET", "states")
        existing_ks = [
            str(st["attributes"]["id"]) for st in states
            if st.get("entity_id", "").startswith("automation.")
            and str(st.get("attributes", {}).get("id", "")).startswith(AUTOMATION_PREFIX)
        ]
        stale = [aid for aid in existing_ks if aid not in wanted]
        if stale and not confirm_delete_stale:
            # Never silently drop automations we could not reconstruct into the
            # project: keep them in HA until the user explicitly confirms.
            log.append(
                "Zachowano automatyzacje ks_ spoza projektu (nie usunięto — wymagane wyraźne potwierdzenie): "
                + ", ".join(sorted(stale)))

        # Save the current config of every ks_ automation this sync will change or delete.
        to_backup: dict[str, Any] = {}
        for aid in existing_ks:
            if aid in stale and not confirm_delete_stale:
                continue
            current = await self._automation_config(s, aid)
            if current is None:
                continue
            if aid in wanted:
                def canon(cfg: dict) -> str:
                    return json.dumps({k: v for k, v in cfg.items() if k != "id"}, sort_keys=True, default=str)
                if canon(current) == canon(wanted[aid]):
                    continue
            to_backup[aid] = current
        backup_name = self._save_automation_backup(to_backup)
        if backup_name:
            log.append(f"Kopia automatyzacji ks_ zapisana przed synchronizacją: {backup_name} ({len(to_backup)})")

        for aid, conf in wanted.items():
            await self.rest(s, "POST", f"config/automation/config/{aid}", conf)
        if wanted:
            log.append(f"Automatyzacje zapisane: {len(wanted)} (prefiks {AUTOMATION_PREFIX})")
        if confirm_delete_stale:
            for aid in stale:
                await self.rest(s, "DELETE", f"config/automation/config/{aid}")
            if stale:
                log.append(f"Usunięte automatyzacje ks_ spoza projektu (potwierdzone): {', '.join(sorted(stale))}")
        return log

    async def add_esphome(self, host: str, key: str, port: int = 6053) -> str:
        """Add (or re-key) an ESPHome device through the config flow, so nobody has to paste the key by hand."""
        async with aiohttp.ClientSession() as s:
            flow = await self.rest(s, "POST", "config/config_entries/flow", {"handler": "esphome", "show_advanced_options": False})
            for _ in range(5):
                if flow.get("type") == "create_entry":
                    return "Dodano do Home Assistant"
                if flow.get("type") == "abort":
                    reason = flow.get("reason")
                    if reason in ("already_configured", "already_in_progress"):
                        return await self._reauth(s, key) or "Sterownik jest już w HA"
                    raise HAError(f"HA przerwał dodawanie: {reason}")
                fields = {f["name"] for f in flow.get("data_schema", [])}
                if "host" in fields:
                    data = {"host": host, "port": port}
                elif "noise_psk" in fields:
                    data = {"noise_psk": key}
                elif not fields:
                    data = {}
                else:
                    raise HAError(f"Nieznany krok konfiguracji: {flow.get('step_id')} {sorted(fields)}")
                flow = await self.rest(s, "POST", f"config/config_entries/flow/{flow['flow_id']}", data)
            raise HAError("Za dużo kroków konfiguracji")

    async def _reauth(self, s: aiohttp.ClientSession, key: str) -> str | None:
        ws = await self.ws_session(s)
        try:
            flows = await ws.call("config_entries/flow/progress")
        finally:
            await ws.close()
        done = 0
        for f in flows:
            if f.get("handler") == "esphome" and f.get("context", {}).get("source") == "reauth":
                await self.rest(s, "POST", f"config/config_entries/flow/{f['flow_id']}", {"noise_psk": key})
                done += 1
        return f"Zaktualizowano klucz w HA ({done})" if done else None


def _find_main(devices: list[dict], c: dict) -> dict | None:
    if c.get("entry"):
        hit = next((d for d in devices if _is_main_device(d) and c["entry"] in d.get("config_entries", [])), None)
        if hit:
            return hit
    names = {str(c.get("name") or "").lower(), str(c.get("node") or "").lower()} - {""}
    for d in devices:
        if not _is_main_device(d):
            continue
        if (d.get("name") or "").lower() in names or (d.get("name_by_user") or "").lower() in names:
            return d
    return None


class WS:
    def __init__(self, ws: aiohttp.ClientWebSocketResponse):
        self.ws = ws
        self.n = 0

    async def call(self, type_: str, **kw: Any) -> Any:
        self.n += 1
        await self.ws.send_json({"id": self.n, "type": type_, **kw})
        while True:
            msg = await self.ws.receive_json()
            if msg.get("id") == self.n and msg.get("type") == "result":
                if not msg.get("success"):
                    raise HAError(f"{type_}: {msg.get('error', {}).get('message')}")
                return msg.get("result")

    async def close(self) -> None:
        await self.ws.close()
