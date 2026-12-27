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
            main = next((d for d in devices if e["entry_id"] in d.get("config_entries", []) and not d.get("via_device_id")), None)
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

    async def sync(self, payload: dict) -> list[str]:
        """Bring floors, areas, labels, device areas/labels and generated automations in line with the project."""
        log: list[str] = []
        async with aiohttp.ClientSession() as s:
            ws = await self.ws_session(s)
            try:
                floors = {f["name"]: f for f in await ws.call("config/floor_registry/list")}
                for f in payload.get("floors", []):
                    if f["name"] not in floors:
                        floors[f["name"]] = await ws.call("config/floor_registry/create", name=f["name"], level=f.get("level", 0))
                        log.append(f"Utworzono piętro {f['name']}")
                areas = {a["name"]: a for a in await ws.call("config/area_registry/list")}
                for a in payload.get("areas", []):
                    floor_id = floors.get(a.get("floor") or "", {}).get("floor_id")
                    if a["name"] not in areas:
                        areas[a["name"]] = await ws.call("config/area_registry/create", name=a["name"], floor_id=floor_id)
                        log.append(f"Utworzono pokój {a['name']}")
                    elif floor_id and areas[a["name"]].get("floor_id") != floor_id:
                        areas[a["name"]] = await ws.call("config/area_registry/update", area_id=areas[a["name"]]["area_id"], floor_id=floor_id)
                        log.append(f"Pokój {a['name']} przypisany do piętra {a['floor']}")
                labels = {lb["name"]: lb for lb in await ws.call("config/label_registry/list")}
                for name in payload.get("labels", []):
                    if name not in labels:
                        labels[name] = await ws.call("config/label_registry/create", name=name)
                        log.append(f"Utworzono etykietę {name}")
                devices = await ws.call("config/device_registry/list")
                for c in payload.get("controllers", []):
                    main = _find_main(devices, c)
                    if not main:
                        log.append(f"{c['name']}: sterownika nie ma jeszcze w HA — dodaj go (krok „Dodaj do HA”)")
                        continue
                    want_area = areas.get(c.get("area") or "", {}).get("area_id")
                    if want_area and main.get("area_id") != want_area:
                        await ws.call("config/device_registry/update", device_id=main["id"], area_id=want_area)
                    kids = [d for d in devices if d.get("via_device_id") == main["id"]]
                    matched_kids: set[str] = set()
                    
                    # Matching strategy for identically named circuits:
                    # 1. If child has ha_device_id, use it directly (stable identifier)
                    # 2. If child has matching name + exact area, use that device
                    # 3. If child has matching name + no area yet, pick first unmatched
                    # 4. For remaining, match by name in order (fallback)
                    
                    # Pass 1: Match by stable ha_device_id (if previously synced)
                    for child in c.get("children", []):
                        if child.get("ha_device_id"):
                            d = next((x for x in kids if x["id"] == child["ha_device_id"]), None)
                            if d and d["id"] not in matched_kids:
                                matched_kids.add(d["id"])
                                child["_matched_device"] = d
                    
                    # Pass 2: Match by name + exact area (already in correct area)
                    for child in c.get("children", []):
                        if "_matched_device" in child:
                            continue
                        area_id = areas.get(child.get("area") or "", {}).get("area_id")
                        for d in kids:
                            if d["id"] in matched_kids:
                                continue
                            if d.get("name") == child["name"] and d.get("area_id") == area_id:
                                matched_kids.add(d["id"])
                                child["_matched_device"] = d
                                break
                    
                    # Pass 3: Match by name to devices without area (first sync scenario)
                    # Group children by name to handle multiple circuits with same name
                    children_by_name: dict[str, list[dict]] = {}
                    for child in c.get("children", []):
                        if "_matched_device" not in child:
                            children_by_name.setdefault(child["name"], []).append(child)
                    
                    for d in kids:
                        if d["id"] in matched_kids:
                            continue
                        if not d.get("area_id"):  # Device has no area yet
                            waiting = children_by_name.get(d.get("name"), [])
                            if waiting:
                                child = waiting.pop(0)  # Take first unmatched child with this name
                                matched_kids.add(d["id"])
                                child["_matched_device"] = d
                    
                    # Pass 4: Fallback - match remaining by name only
                    for child in c.get("children", []):
                        if "_matched_device" in child:
                            continue
                        for d in kids:
                            if d["id"] in matched_kids:
                                continue
                            if d.get("name") == child["name"]:
                                matched_kids.add(d["id"])
                                child["_matched_device"] = d
                                break
                    
                    # Now process all matched children and update areas
                    # Also build a mapping to persist ha_device_id
                    device_mappings: list[dict] = []
                    for child in c.get("children", []):
                        match = child.pop("_matched_device", None)
                        if not match:
                            continue
                        
                        # Record the mapping for persistence
                        device_mappings.append({
                            "circuit_id": child.get("circuit_id"),
                            "input_id": child.get("input_id"),
                            "ha_device_id": match["id"],
                            "controller_id": c.get("id"),
                        })
                        
                        child_area_id = areas.get(child.get("area") or "", {}).get("area_id")
                        upd: dict[str, Any] = {}
                        if child_area_id and match.get("area_id") != child_area_id:
                            upd["area_id"] = child_area_id
                        lab = sorted({labels[n]["label_id"] for n in child.get("labels", []) if n in labels} | set(match.get("labels", [])))
                        if lab != sorted(match.get("labels", [])):
                            upd["labels"] = lab
                        if upd:
                            await ws.call("config/device_registry/update", device_id=match["id"], **upd)
                            log.append(f"{c['name']} → {child['name']} ({child.get('area', 'bez pokoju')}): zaktualizowano pokój/etykiety")
                    log.append(f"{c['name']}: urządzenia sprawdzone")
                    
                    # Return mappings in log for server to persist
                    if device_mappings:
                        log.append(f"__MAPPINGS__:{json.dumps(device_mappings)}")
            finally:
                await ws.close()
            log += await self.push_automations(
                s, payload.get("automations", ""),
                confirm_delete_stale=bool(payload.get("confirm_delete_stale")))
        return log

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
        hit = next((d for d in devices if not d.get("via_device_id") and c["entry"] in d.get("config_entries", [])), None)
        if hit:
            return hit
    names = {c["name"].lower(), c["node"].lower()}
    for d in devices:
        if d.get("via_device_id"):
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
