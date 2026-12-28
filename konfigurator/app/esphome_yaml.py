"""ESPHome YAML parsing for import (server side).

Parses configurator-generated and official boneIO ESPHome files into the plain
dict shape understood by the frontend auto-setup (see web/js/auto.js):
node/profile/address/pairs, areas with real names, circuits (light/switch/
cover with outputs), inputs (button/contact with single/double/hold actions),
and the unrecognised remainder as ``extra_yaml`` (the controller's own YAML)
without duplicating sections the generator re-creates.

ESPHome tags (!secret, !include, !lambda, ...) are tolerated: they become
``{"__tag__": "!secret", "value": ...}`` markers and are never resolved, so
secrets are neither read nor logged here.
"""
from __future__ import annotations

import copy
import json
import re
from typing import Any

import yaml

MAX_YAML_BYTES = 1_048_576

_CORE_KNOWN = {
    "substitutions", "esphome", "esp32", "ethernet", "wifi", "logger", "api",
    "ota", "web_server", "packages", "time", "dashboard_import",
}
_PROFILE_KNOWN: dict[str, set[str]] = {
    "boneio-gen1-v07": _CORE_KNOWN | {"light", "switch", "cover", "binary_sensor", "event", "output"},
    "boneio-gen1-v05": _CORE_KNOWN | {"light", "switch", "cover", "binary_sensor", "event", "output"},
    "boneio-8x10a-gen2": _CORE_KNOWN | {"light", "switch", "cover", "binary_sensor", "event", "output",
                                        "i2c", "uart", "modbus", "pcf8574", "debug", "sensor"},
    "boneio-input24-gen2": _CORE_KNOWN | {"light", "switch", "cover", "binary_sensor", "event", "output",
                                          "i2c", "uart", "modbus", "pcf8574", "sensor"},
    "generic-esp32": _CORE_KNOWN | {"light", "switch", "cover", "binary_sensor", "event", "output"},
}
# Switches that belong to the board profile (regenerated verbatim), not to the project.
_SYSTEM_SWITCH_IDS = {"local_control", "buzzer", "can_bus_switch", "restart", "safe_mode"}
_CONTACT_CLASSES = {"opening", "door", "window", "garage_door", "motion", "moisture", "smoke",
                    "vibration", "tamper", "connectivity", "battery", "cold", "gas", "problem"}

META_BEGIN = "# --- KONFIGURATOR META BEGIN ---"
META_END = "# --- KONFIGURATOR META END ---"
_OWN_YAML_HEADER_RE = re.compile(r"^#\s*Własny YAML dla .*dołączany jako pakiet\.?\s*$")


def _extract_meta(text: str) -> dict[str, Any] | None:
    """Embedded configurator metadata JSON from a META comment block, if valid."""
    chunks: list[str] = []
    inside = False
    for line in text.splitlines():
        stripped = line.strip()
        if stripped == META_BEGIN:
            inside = True
            chunks = []
            continue
        if stripped == META_END:
            inside = False
            break
        if inside:
            chunks.append(line[2:] if line.startswith("# ") else line.lstrip("#"))
    if not chunks:
        return None
    try:
        data = json.loads("".join(chunks))
    except ValueError:
        return None
    if not isinstance(data, dict) or data.get("v") != 1:
        return None
    return data


def strip_own_yaml_header(text: str) -> str:
    """Drop leading generated '# Własny YAML …' header lines (idempotent import)."""
    s = text.strip()
    while s:
        first, _, rest = s.partition("\n")
        if not _OWN_YAML_HEADER_RE.match(first.strip()):
            break
        s = rest.strip()
    return s


class _EspLoader(yaml.SafeLoader):
    pass


def _construct_tagged(loader: yaml.Loader, suffix: str, node: Any) -> Any:
    if isinstance(node, yaml.ScalarNode):
        value: Any = loader.construct_scalar(node)
    elif isinstance(node, yaml.SequenceNode):
        value = loader.construct_sequence(node, deep=True)
    else:
        value = loader.construct_mapping(node, deep=True)
    return {"__tag__": "!" + suffix, "value": value}


_EspLoader.add_multi_constructor("!", _construct_tagged)


def _unwrap(value: Any) -> Any:
    """Strip ESPHome tag markers, returning the plain value."""
    if isinstance(value, dict) and set(value) == {"__tag__", "value"}:
        return _unwrap(value["value"])
    if isinstance(value, dict):
        return {k: _unwrap(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_unwrap(v) for v in value]
    return value


def _tag_of(value: Any) -> str | None:
    if isinstance(value, dict) and set(value) == {"__tag__", "value"}:
        return str(value["__tag__"])
    return None


def _plain_str(value: Any) -> str | None:
    v = _unwrap(value)
    if v is None or isinstance(v, bool):
        return None if v is None else str(v)
    if isinstance(v, (str, int, float)):
        s = str(v).strip()
        return s if s and s != "None" else None
    return None


def _duration_s(value: Any) -> float | int | None:
    v = _unwrap(value)
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        return int(v) if float(v).is_integer() else float(v)
    if isinstance(v, str):
        m = re.fullmatch(r"\s*(\d+(?:\.\d+)?)\s*(ms|s|m)?\s*", v)
        if m:
            n = float(m.group(1))
            if m.group(2) == "ms":
                n /= 1000.0
            elif m.group(2) == "m":
                n *= 60.0
            return int(n) if float(n).is_integer() else n
    return None


def _raw_sections(text: str) -> dict[str, str]:
    """Top-level YAML sections as raw text (for preserving unknown fragments verbatim)."""
    secs: dict[str, str] = {}
    cur: str | None = None
    buf: list[str] = []
    for line in text.splitlines():
        m = re.match(r"^([A-Za-z_][\w]*):", line)
        if m:
            if cur is not None:
                secs[cur] = "\n".join(buf).rstrip()
            cur = m.group(1)
            buf = [line]
        elif cur is not None:
            buf.append(line)
    if cur is not None:
        secs[cur] = "\n".join(buf).rstrip()
    return secs


def _dump_fragment(section: str, items: list[Any]) -> str:
    plain = _unwrap({section: items})
    return yaml.safe_dump(plain, allow_unicode=True, sort_keys=False, default_flow_style=False).rstrip()


def _detect_profile(data: dict, text: str) -> tuple[str | None, dict[str, str]]:
    esp = data.get("esphome") if isinstance(data.get("esphome"), dict) else {}
    project = esp.get("project") if isinstance(esp.get("project"), dict) else {}
    proj_name = _plain_str(project.get("name")) or ""
    version = _plain_str(project.get("version")) or ""
    hay = f"{proj_name} {version} {text[:6000]}"
    pairs: dict[str, str] = {}
    packages = data.get("packages") if isinstance(data.get("packages"), dict) else {}
    files: list[str] = []
    internals = packages.get("internals_packages") if isinstance(packages, dict) else None
    if isinstance(internals, dict):
        for f in internals.get("files") or []:
            s = _plain_str(f)
            if s:
                files.append(s)
    joined_files = " ".join(files)
    for m in re.finditer(r"boards/(cover|output)/out(\d+)_(\d+)\.yaml", joined_files):
        pairs[str((int(m.group(2)) + 1) // 2)] = m.group(1)
    if "input24" in hay:
        return "boneio-input24-gen2", pairs
    if "8x10a" in proj_name.lower() or "8x10a" in joined_files or "esp8" in (_plain_str((data.get("substitutions") or {}).get("serial_prefix") or "") or ""):
        return "boneio-8x10a-gen2", pairs
    if "32x10" in proj_name or "boards/" in joined_files or "32x10" in hay[:2000]:
        old = bool(re.search(r"0\.[56]\b", version)) or "v0_5" in hay or "v0_6" in hay or "devices_v0_5" in joined_files
        return ("boneio-gen1-v05" if old else "boneio-gen1-v07"), pairs
    outputs = data.get("output") or []
    if isinstance(outputs, list) and outputs and all(isinstance(o, dict) and o.get("platform") == "gpio" for o in outputs):
        return "generic-esp32", pairs
    return None, pairs


def _collect_refs(value: Any, acc: list[str]) -> None:
    v = value
    if isinstance(v, dict) and set(v) == {"__tag__", "value"}:
        _collect_refs(v["value"], acc)
        return
    if isinstance(v, str):
        acc.append(v)
    elif isinstance(v, dict):
        for item in v.values():
            _collect_refs(item, acc)
    elif isinstance(v, list):
        for item in v:
            _collect_refs(item, acc)


class _Parser:
    def __init__(self, text: str, extra_package_text: str | None, extra_package_path: str | None) -> None:
        self.text = text
        self.extra_package_text = extra_package_text
        self.extra_package_path = extra_package_path
        self.warnings: list[str] = []
        self.extra_fragments: list[str] = []
        self.entity_to_circuit: dict[str, str] = {}
        self.circuits: list[dict[str, Any]] = []
        self.areas_by_esp: dict[str, dict[str, str]] = {}
        self.devices: dict[str, dict[str, str]] = {}
        self.ctrl_candidates: set[str] = set()

    # -- actions ------------------------------------------------------
    def _flatten(self, actions: Any, acc: list[tuple[str, str]], flags: dict[str, bool]) -> None:
        if isinstance(actions, dict):
            actions = [actions]
        if not isinstance(actions, list):
            return
        for act in actions:
            if not isinstance(act, dict):
                continue
            for key, val in act.items():
                if key == "if" and isinstance(val, dict):
                    cond_text = yaml.safe_dump(_unwrap(val.get("condition")), allow_unicode=True)
                    then = val.get("then") or []
                    els = val.get("else") or []
                    if "current_operation" in cond_text:
                        stop_refs: list[str] = []
                        _collect_refs(then, stop_refs)
                        else_refs: list[tuple[str, str]] = []
                        self._flatten(els, else_refs, flags)
                        for verb, cid in else_refs:
                            if verb in ("cover_up", "cover_down"):
                                acc.append((verb, cid))
                        continue
                    if "api.connected" in cond_text and "not" in cond_text:
                        flags["ha_first"] = True
                    self._flatten(then, acc, flags)
                    # An else branch is an alternative, not an addition: only
                    # surface it when the then-branch produced nothing.
                    before = len(acc)
                    extra: list[tuple[str, str]] = []
                    self._flatten(els, extra, flags)
                    if len(acc) == before:
                        acc.extend(extra)
                    continue
                if key == "event.trigger":
                    flags["event_trigger"] = True
                    continue
                if key == "homeassistant.event":
                    flags["ha_event"] = True
                    continue
                if key.startswith(("light.", "switch.", "cover.", "output.")):
                    domain, _, verb = key.partition(".")
                    refs: list[str] = []
                    _collect_refs(val, refs)
                    target = refs[0] if refs else ""
                    if domain == "output":
                        continue
                    if re.fullmatch(r"cover_(open|close)_\d+_out\d+", target):
                        continue  # internal cover relay of a paired board
                    cid = self.entity_to_circuit.get(target)
                    if not cid:
                        if target and target not in ("local_control",):
                            self.warnings.append(f"Pominięto akcję {key}: {target} (nieznany obwód)")
                        continue
                    if domain == "cover":
                        if verb in ("open", "close"):
                            acc.append((f"cover_{'up' if verb == 'open' else 'down'}", cid))
                        continue
                    mapped = {"toggle": "toggle", "turn_on": "on", "turn_off": "off"}.get(verb)
                    if mapped:
                        acc.append((mapped, cid))
                    continue
                # delay / lambda / component.update ... : no binding effect

    def _binding_from(self, acts: list[tuple[str, str]], input_name: str, click_label: str) -> str:
        if not acts:
            return ""
        if len(acts) == 1:
            verb, cid = acts[0]
            return f"{verb}:{cid}"
        verbs = {v for v, _ in acts}
        cids = [c for _, c in acts]
        if verbs in ({"off"}, {"on"}) and len(set(zip(acts, cids))) >= 2:
            verb = next(iter(verbs))
            target_set = set(cids)
            by_id = {(c.get("circuitId") or c.get("espId")): c for c in self.circuits}
            domain = "light" if all(by_id.get(c, {}).get("type") == "light" for c in target_set) else \
                "cover" if all(by_id.get(c, {}).get("type") == "cover" for c in target_set) else None
            if verb == "off" and domain == "cover":
                verb = "off"  # scope cover off == close in bindingRules
            if domain:
                areas = {by_id[c].get("area", "") for c in target_set}
                if len(areas) == 1:
                    area = next(iter(areas))
                    in_area = {(c.get("circuitId") or c.get("espId")) for c in self.circuits if c.get("type") == domain and c.get("area", "") == area}
                    if in_area == target_set and area:
                        self.warnings.append(
                            f'Przycisk "{input_name}": zakres akcji odtworzono jako cały pokój (plik nie zapisuje zakresu wprost) — sprawdź')
                        return f"scope:{domain}:area:{area}"
                all_in_domain = {(c.get("circuitId") or c.get("espId")) for c in self.circuits if c.get("type") == domain}
                if all_in_domain == target_set and len(target_set) >= 2:
                    self.warnings.append(
                        f'Przycisk "{input_name}": zakres akcji odtworzono jako wszystkie obwody z pliku (plik nie zapisuje zakresu wprost) — sprawdź, czy to nie piętro')
                    return f"scope:{domain}:all:"
            self.warnings.append(
                f'Przycisk "{input_name}" ({click_label}): akcja steruje kilkoma obwodami — '
                "nie da się jej jednoznacznie odtworzyć, zachowano pierwszą; reszta jest w ostrzeżeniach pliku")
            return f"{acts[0][0]}:{acts[0][1]}"
        if verbs == {"toggle"}:
            self.warnings.append(
                f'Przycisk "{input_name}" ({click_label}): kilka przełączeń — zachowano pierwsze')
            return f"toggle:{acts[0][1]}"
        self.warnings.append(
            f'Przycisk "{input_name}" ({click_label}): złożona akcja — zachowano pierwszą')
        return f"{acts[0][0]}:{acts[0][1]}"

    def _classify_click(self, item: dict) -> str | None:
        timing = item.get("timing") or []
        texts = [str(_unwrap(t)) for t in timing if isinstance(timing, list)]
        if not texts:
            return None
        if "at least" in texts[0]:
            return "hold"
        if sum(1 for t in texts if t.startswith("ON ")) >= 2:
            return "double"
        return "single"

    # -- embedded configurator metadata -------------------------------
    def _apply_meta(self, meta: dict[str, Any] | None, node: str | None,
                    areas_out: list[dict[str, Any]], inputs_out: list[dict[str, Any]]) -> dict[str, Any]:
        """Enrich YAML-derived circuits/inputs with metadata fields the YAML
        cannot express (HA/scope bindings, floors, rules, fuse/labels).
        YAML values win on conflict; any conflict yields one mismatch warning."""
        out: dict[str, Any] = {"meta": None, "metaMismatch": False, "floors": [],
                               "ruleIR": [], "projectName": None, "settings": {}, "ctrlId": None}
        if len(self.ctrl_candidates) == 1:
            out["ctrlId"] = next(iter(self.ctrl_candidates))
        if meta is None:
            return out
        meta_ctrl = meta.get("ctrl") if isinstance(meta.get("ctrl"), dict) else {}
        meta_node = _plain_str(meta_ctrl.get("node"))
        if meta_node and node and meta_node != node:
            self.warnings.append(
                "Metadane Konfiguratora w pliku pochodzą z innego sterownika — zignorowano je, "
                "odtworzono konfigurację z samego YAML")
            return out
        out["meta"] = meta
        out["projectName"] = meta.get("projectName") if isinstance(meta.get("projectName"), str) else None
        if isinstance(meta.get("settings"), dict):
            out["settings"] = copy.deepcopy(meta["settings"])
        if isinstance(meta.get("floors"), list):
            out["floors"] = [copy.deepcopy(f) for f in meta["floors"] if isinstance(f, dict) and f.get("id")]
        if isinstance(meta.get("ruleIR"), list):
            out["ruleIR"] = copy.deepcopy(meta["ruleIR"])
        meta_ctrl_id = _plain_str(meta_ctrl.get("id"))
        if meta_ctrl_id:
            out["ctrlId"] = meta_ctrl_id
        meta_areas = [a for a in (meta.get("areas") or []) if isinstance(a, dict)] if isinstance(meta.get("areas"), list) else []
        mismatch = 0
        meta_area_by_id = {str(a.get("id")): a for a in meta_areas if a.get("id")}
        for rec in areas_out:
            ma = meta_area_by_id.get(str(rec.get("id")))
            if ma:
                if ma.get("floor"):
                    rec["floorId"] = ma["floor"]
                if ma.get("name") and rec.get("name") and ma["name"] != rec["name"]:
                    mismatch += 1
        # circuits: match by output number
        meta_circuits = [c for c in (meta.get("circuits") or []) if isinstance(c, dict)] if isinstance(meta.get("circuits"), list) else []
        meta_by_out: dict[str, dict[str, Any]] = {}
        for mc in meta_circuits:
            if mc.get("out"):
                meta_by_out.setdefault(str(mc["out"]), mc)
        matched_outs: set[str] = set()
        for circ in self.circuits:
            mc = meta_by_out.get(str(circ.get("out")))
            if mc is None:
                mismatch += 1
                continue
            matched_outs.add(str(circ.get("out")))
            if mc.get("type") and circ.get("type") and mc["type"] != circ["type"]:
                mismatch += 1
                continue
            if mc.get("name") and circ.get("name") and mc["name"] != circ["name"]:
                mismatch += 1
            if mc.get("area") and circ.get("area") and mc["area"] != circ["area"]:
                mismatch += 1
            if circ.get("type") == "cover":
                if mc.get("out2") and circ.get("out2") and mc["out2"] != circ["out2"]:
                    mismatch += 1
                for k in ("open_s", "close_s"):
                    if mc.get(k) is not None and circ.get(k) is not None:
                        try:
                            if float(mc[k]) != float(circ[k]):  # type: ignore[arg-type]
                                mismatch += 1
                        except (TypeError, ValueError):
                            if str(mc[k]) != str(circ[k]):
                                mismatch += 1
            if mc.get("restore") and circ.get("restore") and mc["restore"] != circ["restore"]:
                mismatch += 1
            if mc.get("id"):
                circ["circuitId"] = mc["id"]
            for k in ("labels", "fuse", "restore", "deviceClass", "unassigned"):
                if k in mc and mc[k] is not None:
                    if k == "restore" and circ.get("restore") and mc[k] != circ["restore"]:
                        continue  # YAML wins on conflict
                    if k == "deviceClass" and circ.get("deviceClass") and mc[k] != circ["deviceClass"]:
                        continue
                    circ[k] = copy.deepcopy(mc[k])
            if circ.get("type") == "cover":
                for k in ("open_s", "close_s"):
                    if circ.get(k) is None and mc.get(k) is not None:
                        circ[k] = mc[k]
        mismatch += len([o for o in meta_by_out if o not in matched_outs])
        if meta_circuits:
            order = {str(mc.get("out")): i for i, mc in enumerate(meta_circuits) if mc.get("out")}
            self.circuits.sort(key=lambda c: order.get(str(c.get("out")), len(order)))
        # inputs: match by channel id; metadata carries HA/scope bindings
        meta_inputs = [i for i in (meta.get("inputs") or []) if isinstance(i, dict)] if isinstance(meta.get("inputs"), list) else []
        meta_in_by_ch: dict[str, dict[str, Any]] = {}
        for mi in meta_inputs:
            ch = mi.get("ch") or mi.get("id")
            if ch:
                meta_in_by_ch.setdefault(str(ch), mi)
        matched_ch: set[str] = set()
        for inp in inputs_out:
            mi = meta_in_by_ch.get(str(inp.get("id")))
            if mi is None:
                mismatch += 1
                continue
            matched_ch.add(str(inp.get("id")))
            if mi.get("name") and inp.get("name") and mi["name"] != inp["name"]:
                mismatch += 1
            if mi.get("area") and inp.get("area") and mi["area"] != inp["area"]:
                mismatch += 1
            if mi.get("kind") and inp.get("kind") and mi["kind"] != inp["kind"]:
                mismatch += 1
                continue
            # Metadata supersedes the YAML guesses for this input: drop the
            # now-obsolete per-button warnings (HA-only / guessed scope).
            prefix = f'Przycisk "{inp.get("name")}"'
            self.warnings[:] = [w for w in self.warnings if not w.startswith(prefix)]
            for g in ("single", "double", "hold"):
                if g in mi:
                    inp[g] = mi[g] or ""
            if "mode" in mi and mi["mode"]:
                inp["mode"] = mi["mode"]
            if "toHA" in mi:
                inp["toHA"] = bool(mi["toHA"])
            if inp.get("kind") == "contact" and mi.get("deviceClass"):
                inp["deviceClass"] = mi["deviceClass"]
        mismatch += len([c for c in meta_in_by_ch if c not in matched_ch])
        if meta_inputs:
            iorder = {str(mi.get("ch") or mi.get("id")): i for i, mi in enumerate(meta_inputs) if (mi.get("ch") or mi.get("id"))}
            inputs_out.sort(key=lambda inp: iorder.get(str(inp.get("id")), len(iorder)))
        if mismatch:
            out["metaMismatch"] = True
            self.warnings.append(
                "Metadane Konfiguratora w pliku nie odpowiadają YAML (plik mógł zostać ręcznie zmieniony) "
                "— zachowano wartości z YAML tam, gdzie się różnią; sprawdź import")
        return out

    # -- main ---------------------------------------------------------
    def parse(self) -> dict[str, Any]:
        try:
            data = yaml.load(self.text, Loader=_EspLoader)
        except yaml.YAMLError as e:
            return {"error": f"Błąd parsowania YAML: {e}", "outputs": [], "inputs": [], "warnings": [], "areas": []}
        if not isinstance(data, dict):
            return {"error": "Plik YAML nie zawiera sekcji najwyższego poziomu", "outputs": [], "inputs": [], "warnings": [], "areas": []}

        subs = data.get("substitutions") if isinstance(data.get("substitutions"), dict) else {}
        esp = data.get("esphome") if isinstance(data.get("esphome"), dict) else {}
        source = "konfigurator" if "wygenerowane przez Konfigurator" in self.text else (
            "boneio-official" if re.search(r"boneio", self.text, re.I) else "unknown")

        esp_name = _plain_str(_unwrap(esp.get("name")))
        node = _plain_str(subs.get("name")) or (esp_name if esp_name and not esp_name.startswith("$") else None)
        friendly = _plain_str(subs.get("friendly_name")) or None
        if not friendly:
            f2 = _plain_str(_unwrap(esp.get("friendly_name")))
            friendly = f2 if f2 and not f2.startswith("$") else None

        profile, pairs = _detect_profile(data, self.text)

        # areas / devices with real names
        areas_out: list[dict[str, Any]] = []
        for a in esp.get("areas") or []:
            if isinstance(a, dict):
                esp_id = _plain_str(a.get("id")) or ""
                name = _plain_str(a.get("name")) or ""
                pid = esp_id[2:] if esp_id.startswith("a_") else esp_id
                if pid and name:
                    rec = {"id": pid, "espId": esp_id, "name": name}
                    areas_out.append(rec)
                    self.areas_by_esp[esp_id] = rec
        for d in esp.get("devices") or []:
            if isinstance(d, dict):
                did = _plain_str(d.get("id"))
                if did:
                    self.devices[did] = {"name": _plain_str(d.get("name")) or "",
                                         "area_id": _plain_str(d.get("area_id")) or ""}

        def dev_info(item: dict) -> tuple[str | None, str]:
            dev_id = _plain_str(item.get("device_id")) or ""
            info = self.devices.get(dev_id, {})
            area_esp = info.get("area_id", "")
            area_id = ""
            if area_esp in self.areas_by_esp:
                area_id = self.areas_by_esp[area_esp]["id"]
            elif area_esp.startswith("a_"):
                area_id = area_esp[2:]
            elif area_esp:
                area_id = area_esp
            return (info.get("name") or None), area_id

        output_by_id: dict[str, str] = {}
        gpio_out: list[str] = []
        for o in data.get("output") or []:
            if isinstance(o, dict):
                oid = _plain_str(o.get("id"))
                pin = _plain_str(o.get("pin")) or (_plain_str((o.get("pin") or {}).get("number")) if isinstance(o.get("pin"), dict) else None)
                if oid:
                    # Index-based fallback used by official files without out_XX ids.
                    m = re.search(r"(\d+)$", oid)
                    output_by_id[oid] = f"out_{int(m.group(1)):02d}" if re.fullmatch(r"out_\d+", oid) else oid
                    if pin:
                        gpio_out.append(pin.upper() if pin.upper().startswith("GPIO") else f"GPIO{pin}")

        def resolve_output(item: dict, fallback_id: str = "") -> str | None:
            raw = _plain_str(item.get("output")) or ""
            if re.fullmatch(r"out_\d+", raw):
                return raw
            if raw in output_by_id:
                return output_by_id[raw]
            m = re.search(r"(?:^|_)o_?(\d{1,2})$", _plain_str(item.get("id")) or fallback_id, re.I) or \
                re.search(r"out_?(\d{1,2})", _plain_str(item.get("id")) or fallback_id, re.I)
            if m:
                return f"out_{int(m.group(1)):02d}"
            return None

        unparsed: dict[str, list[Any]] = {}

        def add_circuit(section: str, item: dict, ctype: str) -> None:
            eid = _plain_str(item.get("id")) or ""
            dev_name, area = dev_info(item)
            name = _plain_str(item.get("name")) or dev_name or ""
            out = resolve_output(item, eid)
            circ: dict[str, Any] = {"type": ctype, "name": name, "area": area, "espId": eid}
            if ctype == "cover":
                refs_open: list[str] = []
                _collect_refs(item.get("open_action"), refs_open)
                refs_close: list[str] = []
                _collect_refs(item.get("close_action"), refs_close)
                pair_match = None
                all_refs = refs_open + refs_close
                for r in all_refs:
                    pm = re.fullmatch(r"cover_(?:open|close)_(\d+)_out(\d+)", r)
                    if pm:
                        pair_match = pm
                        break
                outs_open = [r for r in refs_open if re.fullmatch(r"out_\d+", r)]
                outs_close = [r for r in refs_close if re.fullmatch(r"out_\d+", r)]
                if pair_match:
                    first = int(pair_match.group(2))
                    circ["out"] = f"out_{first:02d}"
                    circ["out2"] = f"out_{first + 1:02d}"
                    pairs[str((first + 1) // 2)] = "cover"
                elif outs_open and outs_close:
                    circ["out"], circ["out2"] = outs_open[0], outs_close[0]
                elif out:
                    circ["out"] = out
                    circ["out2"] = f"out_{int(out.split('_')[1]) + 1:02d}"
                else:
                    unparsed.setdefault(section, []).append(item)
                    self.warnings.append(f'Roleta "{name or eid}": nie można określić wyjść — fragment zachowano we własnym YAML')
                    return
                circ["open_s"] = _duration_s(item.get("open_duration"))
                circ["close_s"] = _duration_s(item.get("close_duration"))
                dc = _plain_str(item.get("device_class"))
                if dc:
                    circ["deviceClass"] = dc
            else:
                if not out:
                    unparsed.setdefault(section, []).append(item)
                    self.warnings.append(
                        f'"{name or eid}": nie można określić numeru wyjścia — fragment zachowano we własnym YAML '
                        "(typ urządzenia nie został zgadnięty)")
                    return
                circ["out"] = out
            restore = _plain_str(item.get("restore_mode"))
            if restore and ctype != "cover":
                circ["restore"] = restore
            # Circuit id: generated files encode the project id as c_<ctrl>_oNN;
            # otherwise fall back to the sub-device id dev_<circuit id>.
            dev_id = _plain_str(item.get("device_id")) or ""
            if dev_id:
                circ["devId"] = dev_id
            m = re.fullmatch(r"c_(.+)", eid)
            cid = m.group(1) if m else None
            if cid is None and dev_id.startswith("dev_"):
                cid = dev_id[4:] or None
            circ["circuitId"] = cid
            if cid:
                pref = re.sub(r"_o\d+(?:_\d+)?$", "", cid)
                if pref and pref != cid:
                    self.ctrl_candidates.add(pref)
            self.circuits.append(circ)
            if eid:
                self.entity_to_circuit[eid] = circ.get("circuitId") or eid

        for item in data.get("light") or []:
            if isinstance(item, dict):
                add_circuit("light", item, "light")
        for item in data.get("switch") or []:
            if not isinstance(item, dict):
                continue
            sid = _plain_str(item.get("id")) or ""
            if sid in _SYSTEM_SWITCH_IDS or item.get("internal") is True or item.get("platform") in ("restart", "safe_mode"):
                continue
            if _plain_str(item.get("platform")) == "output" or "device_id" in item or _plain_str(item.get("platform")) in ("gpio",):
                add_circuit("switch", item, "switch")
            elif _plain_str(item.get("platform")) == "template" and sid.startswith("c_"):
                add_circuit("switch", item, "switch")
            # other profile switches are regenerated from the board profile
        for item in data.get("cover") or []:
            if isinstance(item, dict):
                add_circuit("cover", item, "cover")

        # Fix circuit ids to project convention when the source id was generic:
        # entity_to_circuit already maps esp id -> circuitId-or-espid; the
        # frontend assigns stable project ids on merge.
        inputs_out: list[dict[str, Any]] = []
        gpio_in: list[str] = []
        for item in data.get("binary_sensor") or []:
            if not isinstance(item, dict):
                continue
            iid = _plain_str(item.get("id")) or ""
            pin = item.get("pin")
            if isinstance(pin, dict):
                n = _plain_str(pin.get("number"))
                if n:
                    gpio_in.append(n.upper() if n.upper().startswith("GPIO") else f"GPIO{n}")
            if item.get("disabled_by_default") is True:
                continue
            m = re.search(r"(\d+)\s*$", iid)
            if not re.fullmatch(r"in_\d+", iid):
                self.warnings.append(f'Wejście "{_plain_str(item.get("name")) or iid}": nietypowy identyfikator — pominięto')
                continue
            dev_name, area = dev_info(item)
            direct_dev = _plain_str(item.get("device_id")) or ""
            if direct_dev.startswith("dev_"):
                dm = re.fullmatch(r"(.+)_(in_\d+)", direct_dev[4:])
                if dm:
                    self.ctrl_candidates.add(dm.group(1))
            if not dev_name and not area:
                # Generated buttons are internal and carry no device_id; the
                # device entry is dev_<ctrl>_<in_XX> in esphome.devices.
                for did, dinfo in self.devices.items():
                    if did.endswith(f"_{iid}"):
                        if did.startswith("dev_"):
                            dm = re.fullmatch(r"(.+)_(in_\d+)", did[4:])
                            if dm:
                                self.ctrl_candidates.add(dm.group(1))
                        dev_name, area = dinfo.get("name") or None, ""
                        aesp = dinfo.get("area_id", "")
                        area = self.areas_by_esp.get(aesp, {}).get("id", "") if aesp in self.areas_by_esp else (
                            aesp[2:] if aesp.startswith("a_") else aesp)
                        break
            raw_name = _plain_str(item.get("name"))
            name = raw_name or dev_name or iid
            if re.fullmatch(r"IN \d+", name or ""):
                name = dev_name or name
            flags: dict[str, bool] = {}
            click_flags: dict[str, dict[str, bool]] = {"single": {}, "double": {}, "hold": {}}
            acts_single: list[tuple[str, str]] = []
            acts = {"single": acts_single, "double": [], "hold": []}
            has_on = any(k in item for k in ("on_press", "on_multi_click", "on_release"))
            if "on_press" in item:
                self._flatten(item.get("on_press"), acts["single"], click_flags["single"])
            if "on_multi_click" in item:
                multi = item.get("on_multi_click")
                for sub in multi if isinstance(multi, list) else []:
                    if isinstance(sub, dict):
                        click = self._classify_click(sub)
                        if click:
                            self._flatten(sub.get("then"), acts[click], click_flags[click])
            for cf in click_flags.values():
                for k, v in cf.items():
                    flags[k] = flags.get(k, False) or v
            # hold-to-move cover buttons: on_press cover.open/close + on_release cover.stop
            if item.get("on_release") and acts["single"]:
                rel_refs: list[str] = []
                _collect_refs(item.get("on_release"), rel_refs)
                rel_acts: list[tuple[str, str]] = []
                self._flatten(item.get("on_release"), rel_acts, {})
                if len(acts["single"]) == 1 and acts["single"][0][0] in ("cover_up", "cover_down"):
                    verb, cid = acts["single"][0]
                    acts["single"] = [(verb + "_hold", cid)]
            device_class = _plain_str(item.get("device_class"))
            if not has_on and device_class in _CONTACT_CLASSES:
                kind = "contact"
            elif not has_on and device_class and device_class != "button":
                kind = "contact"
            elif not has_on and item.get("internal") is not True and "device_id" not in item and device_class is None \
                    and source != "konfigurator":
                kind = "contact" if device_class else "button"
                self.warnings.append(f'Wejście "{name}": brak akcji w pliku — przyjęto jako {kind} (sprawdź ręcznie)')
            else:
                kind = "button"
            single = self._binding_from(acts["single"], name, "1×") if acts["single"] else ""
            double = self._binding_from(acts["double"], name, "2×") if acts["double"] else ""
            hold = self._binding_from(acts["hold"], name, "przytrzymanie") if acts["hold"] else ""
            for click_name, bound in (("single", single), ("double", double), ("hold", hold)):
                if click_flags[click_name].get("ha_event") and not bound:
                    label = {"single": "1×", "double": "2×", "hold": "przytrzymanie"}[click_name]
                    self.warnings.append(
                        f'Przycisk "{name}" ({label}): akcja idzie przez Home Assistant i nie da się jej '
                        "odtworzyć z samego pliku ESPHome")
            rec: dict[str, Any] = {
                "id": iid, "kind": kind, "name": name, "area": area,
                "single": single, "double": double, "hold": hold,
                "mode": "ha_first" if flags.get("ha_first") else "local",
                "toHA": bool(flags.get("event_trigger") or flags.get("ha_event")),
            }
            if kind == "contact" and device_class:
                rec["deviceClass"] = device_class
            inputs_out.append(rec)

        meta_info = self._apply_meta(_extract_meta(self.text), node, areas_out, inputs_out)

        # address / web
        address = None
        for sec in ("ethernet", "wifi"):
            block = data.get(sec)
            if isinstance(block, dict):
                address = _plain_str(block.get("use_address")) or address
        web = "web_server" in data

        # custom YAML from the attached package (konfigurator/<node>_wlasne.yaml)
        packages = data.get("packages") if isinstance(data.get("packages"), dict) else {}
        wlasne_ref = None
        if isinstance(packages, dict):
            for v in packages.values():
                if _tag_of(v) == "!include":
                    p = _plain_str(v.get("value")) if isinstance(v, dict) else None
                    if p and "wlasne" in str(p):
                        wlasne_ref = p
                if isinstance(v, dict):
                    for vv in v.values():
                        if _tag_of(vv) == "!include":
                            p = _plain_str(vv.get("value")) if isinstance(vv, dict) else None
                            if p and "wlasne" in str(p):
                                wlasne_ref = p
        extra_yaml_parts: list[str] = []
        if self.extra_package_text is not None:
            extra_yaml_parts.append(strip_own_yaml_header(self.extra_package_text))
        elif wlasne_ref:
            self.warnings.append(
                f"Plik dołącza własny YAML ({wlasne_ref}), ale nie dołączono jego treści — "
                "odtwórz go z katalogu ESPHome (skan katalogu robi to automatycznie)")

        known = _PROFILE_KNOWN.get(profile or "", _CORE_KNOWN | {"light", "switch", "cover", "binary_sensor", "event", "output"})
        raw_secs = _raw_sections(self.text)
        for sec, raw in raw_secs.items():
            if sec not in known:
                extra_yaml_parts.append(raw)
        for sec, items in unparsed.items():
            extra_yaml_parts.append(_dump_fragment(sec, items))
        extra_yaml = "\n\n".join(p for p in extra_yaml_parts if p.strip())

        result: dict[str, Any] = {
            "node": node, "name": friendly, "profile": profile, "source": source,
            "address": address, "web": web, "pairs": pairs,
            "areas": areas_out,
            "outputs": self.circuits, "inputs": inputs_out,
            "extraYaml": extra_yaml, "warnings": self.warnings,
            "extraPackagePath": self.extra_package_path,
            "error": None,
            "ctrlId": meta_info["ctrlId"], "floors": meta_info["floors"],
            "ruleIR": meta_info["ruleIR"], "projectName": meta_info["projectName"],
            "settings": meta_info["settings"], "meta": meta_info["meta"],
            "metaMismatch": meta_info["metaMismatch"],
        }
        if profile == "generic-esp32":
            result["gpioOut"] = gpio_out
            result["gpioIn"] = gpio_in
        ctrl_area_name = _plain_str(_unwrap(esp.get("area")))
        if ctrl_area_name:
            result["ctrlAreaName"] = ctrl_area_name
        if not node and not self.circuits and not inputs_out:
            result["error"] = ("Nie znaleziono rozpoznawalnych elementów ESPHome w pliku YAML. "
                               "Upewnij się, że to plik boneIO lub wygenerowany przez konfigurator.")
        return result


def parse_esphome_yaml(text: str, extra_package_text: str | None = None,
                       extra_package_path: str | None = None) -> dict[str, Any]:
    """Parse one ESPHome YAML text into the frontend import shape (see module docstring)."""
    if len(text.encode("utf-8", "replace")) > MAX_YAML_BYTES:
        return {"error": "Plik YAML jest za duży (limit 1 MB)", "outputs": [], "inputs": [], "warnings": [], "areas": []}
    return _Parser(text, extra_package_text, extra_package_path).parse()
