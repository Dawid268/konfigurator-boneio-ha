"""AI assistant for the boneIO configurator.

Supports multiple providers (Meta Muse Ember, OpenAI, Anthropic) and can:
- Generate projects from natural language descriptions (Polish)
- Edit existing projects based on instructions
- Analyze images and documents (where supported)

Security:
- API keys are stored in environment variables or add-on options (never in project)
- Only an allowlist of project fields is sent to AI providers; nested
  structures (e.g. ruleIR) are filtered recursively and secret-looking text
  (passwords, tokens, addresses...) is scrubbed.
- AI output is merged with the original project (omitted fields/collections
  keep their old values; secrets and invisible fields such as gpioOut,
  board, workspace and settings.ai always come from the original), then
  validated. Invalid output is rejected without touching the project.
- Deletions happen only when the model proposes them explicitly (``_delete``)
  and the user approves them in the preview.
- Changes require user confirmation before applying.
"""
from __future__ import annotations

import copy
import hashlib
import json
import logging
import os
import re
from dataclasses import dataclass
from typing import Any

import aiohttp

_LOG = logging.getLogger("konfigurator.ai")

# Provider configurations
PROVIDERS = {
    "meta": {
        "name": "Meta (Muse Ember)",
        "base_url": "https://api.meta.ai/v1",
        "model": "muse-ember-1.1",
        "env_keys": ["KS_AI_KEY", "MODEL_API_KEY"],
        "supports_images": True,
        "supports_documents": True,
    },
    "openai": {
        "name": "OpenAI",
        "base_url": "https://api.openai.com/v1",
        "model": "gpt-4o",
        "env_keys": ["KS_AI_KEY", "OPENAI_API_KEY"],
        "supports_images": True,
        "supports_documents": False,
    },
    "anthropic": {
        "name": "Anthropic",
        "base_url": "https://api.anthropic.com/v1",
        "model": "claude-sonnet-4-20250514",
        "env_keys": ["KS_AI_KEY", "ANTHROPIC_API_KEY"],
        "supports_images": True,
        "supports_documents": True,
    },
}

# Optional image upload limits (shared with the HTTP layer and the UI).
ALLOWED_IMAGE_MIME = {"image/jpeg", "image/png", "image/webp"}
MAX_IMAGE_BYTES = 5 * 1024 * 1024

# Hardware capacities per profile, mirroring web/js/profiles-boneio.js.
# generic-esp32 capacity comes from the controller's gpioOut/gpioIn lists.
def _outs(n: int) -> list[str]:
    return [f"out_{i:02d}" for i in range(1, n + 1)]


def _ins(n: int) -> list[str]:
    return [f"in_{i:02d}" for i in range(1, n + 1)]


PROFILE_CAPACITY: dict[str, dict[str, Any]] = {
    "boneio-gen1-v07": {"outputs": _outs(32), "inputs": _ins(35), "pairs": True},
    "boneio-gen1-v05": {"outputs": _outs(32), "inputs": _ins(35), "pairs": True},
    "boneio-8x10a-gen2": {"outputs": _outs(8), "inputs": _ins(8), "pairs": False},
    "boneio-input24-gen2": {"outputs": [], "inputs": _ins(24), "pairs": False},
    "generic-esp32": {"outputs": None, "inputs": None, "pairs": False},
}

# Fields the AI may see and propose. Everything else (keys, haEntry,
# extraYaml, address, ha_device_id, ha_id, workspace, settings.ai...) is
# invisible to the model and always restored from the original project.
_TOP_FIELDS = ("schema", "name", "settings", "floors", "areas", "controllers",
               "circuits", "inputs", "ruleIR", "workspace", "keys")
_ENTITY_FIELDS: dict[str, tuple[str, ...]] = {
    "floors": ("id", "name", "level"),
    "areas": ("id", "name", "floor"),
    "controllers": ("id", "name", "node", "profile", "area", "web", "pairs",
                    "gpioOut", "gpioIn", "board"),
    "circuits": ("id", "ctrl", "type", "out", "out2", "name", "area", "labels",
                 "fuse", "open_s", "close_s", "deviceClass", "restore"),
    "inputs": ("id", "ctrl", "ch", "kind", "name", "area", "mode", "toHA",
               "single", "double", "hold", "deviceClass"),
    "ruleIR": ("id", "title", "trigger", "body"),
}
_COLLECTIONS = tuple(_ENTITY_FIELDS.keys())

# System prompt for project generation - includes complete schema
SYSTEM_PROMPT = """Jesteś asystentem do konfiguracji instalacji elektrycznej z boneIO.
Tworzysz i edytujesz projekty w formacie JSON na podstawie opisu użytkownika.

PEŁNA STRUKTURA PROJEKTU (wszystkie pola):
{
  "schema": 1,
  "name": "Nazwa domu",
  "settings": {
    "esphomeMin": "2026.11.0",
    "timezone": "Europe/Warsaw",
    "timing": {"click": 0.4, "gap": 0.3, "hold": 0.7}
  },
  "floors": [
    {"id": "parter", "name": "Parter", "level": 0}
  ],
  "areas": [
    {"id": "salon", "name": "Salon", "floor": "parter"}
  ],
  "controllers": [
    {
      "id": "r1",
      "node": "boneio-r1",
      "name": "Rozdzielnica R1",
      "profile": "boneio-gen1-v07",
      "area": "",
      "web": true,
      "pairs": {}
    }
  ],
  "circuits": [
    {"id": "r1_o01", "ctrl": "r1", "out": "out_01", "type": "light", "name": "Sufit", "area": "salon", "labels": ["oświetlenie"], "fuse": "F1"},
    {"id": "r1_o25", "ctrl": "r1", "out": "out_25", "out2": "out_26", "type": "cover", "name": "Roleta", "area": "salon", "labels": ["rolety"], "open_s": 20, "close_s": 20, "fuse": "F10"}
  ],
  "inputs": [
    {"ctrl": "r1", "ch": "in_01", "kind": "button", "name": "Przycisk 1", "area": "salon", "mode": "local", "toHA": true, "single": "toggle:r1_o01", "double": "", "hold": "scope:light:area:salon"},
    {"ctrl": "r1", "ch": "in_02", "kind": "contact", "name": "Czujnik", "area": "salon", "deviceClass": "door"}
  ],
  "ruleIR": [],
  "workspace": null
}

PROFILE STEROWNIKÓW:
- boneio-gen1-v07: 32 wyjścia (out_01-out_32), 35 wejść (in_01-in_35), pary rolet (pairs: {13: "cover", ...})
- boneio-gen1-v05: jak v07, starszy firmware
- boneio-8x10a-gen2: 8 wyjść przekaźnikowych 10A (out_01-out_08), 8 wejść, bez par rolet
- boneio-input24-gen2: tylko 24 wejścia, bez wyjść
- generic-esp32: dowolne ESP32; wyjścia/wejścia z list gpioOut/gpioIn sterownika

TYPY OBWODÓW:
- light: światło (1 wyjście)
- switch: gniazdo/urządzenie (1 wyjście)
- cover: roleta (2 wyjścia: out + out2, pola open_s i close_s w sekundach)

TYPY WEJŚĆ:
- button: przycisk (single/double/hold = akcja)
- contact: kontaktron (deviceClass: door/window/garage_door/motion)
- unused: nieużywane

AKCJE PRZYCISKÓW:
- toggle:ID, on:ID, off:ID - sterowanie obwodem
- cover_up:ID, cover_down:ID - roleta jednym kliknięciem
- cover_up_hold:ID, cover_down_hold:ID - roleta przy przytrzymaniu
- scope:light:area:ID - wyłącz światła w pokoju
- scope:light:floor:ID - wyłącz światła na piętrze
- scope:light:all: - wyłącz wszystkie światła
- ha - tylko przez Home Assistant

TRYBY WEJŚĆ (mode):
- local: działa lokalnie na sterowniku
- ha_first: najpierw HA, lokalnie tylko gdy HA niedostępny

ZASADY:
1. Odpowiadaj TYLKO poprawnym JSON-em (bez markdown, bez komentarzy)
2. ID-ki: f1, a1, r1, r1_o01, r1_o02, itd.
3. Node sterownika: małe litery, myślniki (boneio-r1, boneio-pietro)
4. Nazwy obwodów: krótkie, polskie (Sufit, Kinkiety, Roleta)
5. Rolety zajmują DWIE sąsiednie wyjścia (out + out2)
6. Ustaw pairs na sterowniku gdy używasz par rolet (np. pairs: {13: "cover"} dla out_25+out_26)
7. Nigdy nie ustawiaj pól keys, workspace, extraYaml, address, haEntry, ha_device_id ani settings.ai — są automatycznie zachowywane z obecnego projektu i nie wolno ich wysyłać ani zmieniać. Nie zwracaj żadnego YAML.
8. Przy edycji możesz zwrócić tylko zmienione kolekcje i pola: pominięte pole, kolekcja lub element zostaje bez zmian. Usunięcie elementu tylko jawnie, np. {"_delete": {"circuits": ["r1_o01"]}} — pominięcie elementu NIE oznacza jego usunięcia."""


@dataclass
class AIConfig:
    provider: str
    api_key: str | None = None

    @property
    def config(self) -> dict | None:
        return PROVIDERS.get(self.provider)

    @property
    def available(self) -> bool:
        return bool(self.config and self.api_key)


def get_ai_config(settings: dict | None = None, addon_options: dict | None = None) -> AIConfig:
    """Get AI configuration from settings, add-on options, and environment.

    Priority: environment variables > add-on options > project settings
    """
    # Get provider from settings or add-on options
    provider = ""
    if settings:
        provider = settings.get("ai", {}).get("provider", "")
    if not provider and addon_options:
        provider = addon_options.get("ai_provider", "")

    if not provider or provider not in PROVIDERS:
        return AIConfig(provider="")

    prov = PROVIDERS[provider]

    # Try to find API key (never from project settings for security)
    api_key = None

    # 1. Environment variables (highest priority)
    for env_key in prov["env_keys"]:
        api_key = os.environ.get(env_key)
        if api_key:
            break

    # 2. Add-on options (for HA add-on configuration)
    if not api_key and addon_options:
        api_key = addon_options.get("ai_api_key")

    return AIConfig(provider=provider, api_key=api_key)


# ------------------------------------------------------------------ scrubbing
_SECRET_KEY_EXACT = {
    "keys", "key", "workspace", "address", "haid", "haentry", "extrayaml",
    "hadeviceid", "hadevice", "noisepsk", "encryptionkey",
}
_SECRET_KEY_PARTS = (
    "password", "passwd", "token", "apikey", "secret", "psk", "encryption",
    "credential", "haentry", "extrayaml", "hadevice",
)
_TEXT_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"(?i)\b(password|passwd|hasło|token|api[_-]?key|klucz|sekret|psk)(\s*[:=]\s*)[^\s,;\"']+"),
     r"\1\2[usunięte]"),
    (re.compile(r"(?i)Bearer\s+[A-Za-z0-9._\-+/=]+"), "Bearer [usunięte]"),
    (re.compile(r"\bsk-[A-Za-z0-9_\-]{8,}"), "[usunięte]"),
    (re.compile(r"\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b"), "[usunięte]"),
    (re.compile(r"\b(?:[0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}\b"), "[adres]"),
    (re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b"), "[adres]"),
    (re.compile(r"\b[A-Za-z0-9+/]{40,}={0,2}\b"), "[usunięte]"),
]


def _is_secret_key(name: Any) -> bool:
    if not isinstance(name, str):
        return False
    norm = re.sub(r"[^a-z0-9]", "", name.lower())
    if norm in _SECRET_KEY_EXACT:
        return True
    return any(part in norm for part in _SECRET_KEY_PARTS)


def scrub_text(text: str) -> str:
    """Remove recognisable secrets (passwords, tokens, keys, addresses) from text."""
    out = text
    for pat, repl in _TEXT_PATTERNS:
        out = pat.sub(repl, out)
    return out


def _scrub_value(value: Any) -> Any:
    """Deep-copy a value dropping secret keys at any depth and scrubbing strings."""
    if isinstance(value, dict):
        return {k: _scrub_value(v) for k, v in value.items() if not _is_secret_key(k)}
    if isinstance(value, list):
        return [_scrub_value(v) for v in value]
    if isinstance(value, str):
        return scrub_text(value)
    return copy.deepcopy(value)


def _filter_entity(entity: Any, fields: tuple[str, ...]) -> dict | None:
    if not isinstance(entity, dict):
        return None
    return {f: _scrub_value(entity[f]) for f in fields if f in entity}


def _entity_key(collection: str, item: Any, index: int = 0) -> str | None:
    """Stable identity used to match AI elements with the original project."""
    if not isinstance(item, dict):
        return None
    if collection == "inputs":
        ctrl, ch = item.get("ctrl"), item.get("ch")
        if ctrl and ch:
            return f"{ctrl}:{ch}"
        return str(item["id"]) if item.get("id") else None
    if collection == "ruleIR":
        return str(item["id"]) if item.get("id") else f"__idx{index}"
    return str(item["id"]) if item.get("id") else None


def strip_secrets(project: dict) -> dict:
    """Return only the fields the AI provider may see.

    Allowlist per collection; nested structures (ruleIR triggers/bodies...) are
    filtered recursively, secret-looking keys are dropped at any depth and
    secret-looking text (passwords, tokens, IP/MAC addresses...) is scrubbed.
    ``keys``, ``workspace``, ``extraYaml``, ``address``, ``haEntry``,
    ``ha_device_id`` and ``settings.ai`` never leave the device.
    """
    if not project:
        return project

    def entities(coll: str) -> list[dict]:
        raw = project.get(coll)
        if not isinstance(raw, list):
            return []
        out = []
        for item in raw:
            filtered = _filter_entity(item, _ENTITY_FIELDS[coll])
            if filtered is not None:
                out.append(filtered)
        return out

    settings_in = project.get("settings") if isinstance(project.get("settings"), dict) else {}
    settings = {k: _scrub_value(settings_in[k])
                for k in ("timing", "esphomeMin", "timezone") if k in settings_in}

    name = project.get("name", "")
    safe: dict[str, Any] = {
        "schema": copy.deepcopy(project.get("schema", 1)),
        "name": scrub_text(name) if isinstance(name, str) else copy.deepcopy(name),
        "floors": entities("floors"),
        "areas": entities("areas"),
        "settings": settings,
    }
    for coll in ("controllers", "circuits", "inputs", "ruleIR"):
        if coll in project:
            safe[coll] = entities(coll)
    return safe


def _deep_merge_plain(base: dict, overlay: dict) -> dict:
    out = copy.deepcopy(base)
    for k, v in overlay.items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = _deep_merge_plain(out[k], v)
        else:
            out[k] = copy.deepcopy(v)
    return out


def restore_secrets(new_project: dict, old_project: dict | None) -> dict:
    """Restore fields the AI must never set from the original project.

    Restores ``keys`` and ``workspace`` wholesale, merges settings with
    ``settings.ai`` taken from the original, and for every matched element
    (by stable ID / ctrl:ch / node fallback) fills missing fields from the
    original and overwrites fields outside the AI allowlist (haEntry,
    extraYaml, address, ha_device_id, ha_id, gpioOut/... when absent) with
    the original values. Elements invented by the AI keep only allowlisted
    fields. Deleting elements is *not* undone here — see merge_project.
    """
    if not old_project:
        return new_project

    result = copy.deepcopy(new_project)

    for top in ("keys", "workspace"):
        if top in old_project:
            result[top] = copy.deepcopy(old_project[top])
        else:
            result.pop(top, None)

    old_settings = old_project.get("settings") if isinstance(old_project.get("settings"), dict) else {}
    new_settings = result.get("settings") if isinstance(result.get("settings"), dict) else {}
    if old_settings or new_settings or "settings" in result:
        merged_settings = _deep_merge_plain(old_settings, new_settings)
        if "ai" in old_settings:
            merged_settings["ai"] = copy.deepcopy(old_settings["ai"])
        else:
            merged_settings.pop("ai", None)
        result["settings"] = merged_settings

    # Drop anything that is not a known project field (e.g. "_delete" markers).
    for key in list(result.keys()):
        if key not in _TOP_FIELDS:
            del result[key]

    for coll in _COLLECTIONS:
        items = result.get(coll)
        if not isinstance(items, list):
            continue
        old_items = old_project.get(coll) if isinstance(old_project.get(coll), list) else []
        old_by_key: dict[str, dict] = {}
        for idx, old_item in enumerate(old_items):
            k = _entity_key(coll, old_item, idx)
            if k is not None and isinstance(old_item, dict):
                old_by_key[k] = old_item
        old_ctrl_by_node = {}
        if coll == "controllers":
            old_ctrl_by_node = {c.get("node"): c for c in old_items
                                if isinstance(c, dict) and c.get("node")}
        for idx, item in enumerate(items):
            if not isinstance(item, dict):
                continue
            k = _entity_key(coll, item, idx)
            old_item = old_by_key.get(k) if k else None
            if old_item is None and coll == "controllers" and item.get("node"):
                old_item = old_ctrl_by_node.get(item["node"])
            # An unchanged rule is restored exactly as it was, unknown fields
            # included — never scrubbed or rebuilt from the stripped proposal.
            if coll == "ruleIR" and old_item is not None and all(
                    item.get(f, old_item.get(f)) == old_item.get(f)
                    for f in _ENTITY_FIELDS[coll]):
                items[idx] = copy.deepcopy(old_item)
                continue
            if old_item is not None:
                for field, value in old_item.items():
                    if field not in _ENTITY_FIELDS[coll] or field not in item:
                        item[field] = copy.deepcopy(value)
            # A matched element keeps only allowlisted + restored fields;
            # a brand-new element keeps only allowlisted fields. Either way
            # the AI cannot smuggle secrets/YAML in.
            for field in list(item.keys()):
                if field in _ENTITY_FIELDS[coll]:
                    item[field] = _scrub_value(item[field])
                elif old_item is None or field not in old_item:
                    del item[field]
    return result


def _collect_deletions(proposed: dict) -> dict[str, set[str]]:
    """Explicit deletions proposed by the model: ``_delete`` map or per-element flags."""
    deletions: dict[str, set[str]] = {c: set() for c in _COLLECTIONS}
    raw = proposed.get("_delete")
    if isinstance(raw, dict):
        for coll, keys in raw.items():
            if coll in deletions and isinstance(keys, list):
                for key in keys:
                    if isinstance(key, str):
                        deletions[coll].add(key)
    for coll in _COLLECTIONS:
        items = proposed.get(coll)
        if isinstance(items, list):
            for idx, item in enumerate(items):
                if isinstance(item, dict) and item.get("_delete"):
                    k = _entity_key(coll, item, idx)
                    if k is not None:
                        deletions[coll].add(k)
    return {c: s for c, s in deletions.items() if s}


def _action_target(value: Any) -> str | None:
    """Circuit referenced by a button action string, or None."""
    if not isinstance(value, str) or not value:
        return None
    parts = value.split(":")
    if parts[0] in ("toggle", "on", "off", "cover_up", "cover_down",
                    "cover_up_hold", "cover_down_hold") and len(parts) > 1:
        return parts[1]
    return None


def _contains_deleted_circuit(node: Any, deleted: set[str]) -> bool:
    if isinstance(node, dict):
        if node.get("circuit") in deleted:
            return True
        return any(_contains_deleted_circuit(v, deleted) for v in node.values())
    if isinstance(node, list):
        return any(_contains_deleted_circuit(v, deleted) for v in node)
    return False


def _scope_deleted(stmt: dict, del_areas: set[str], del_floors: set[str]) -> bool:
    scope = stmt.get("scope") if isinstance(stmt.get("scope"), dict) else None
    if not scope:
        return False
    if scope.get("kind") == "area" and scope.get("id") in del_areas:
        return True
    return scope.get("kind") == "floor" and scope.get("id") in del_floors


def _clean_stmts(stmts: Any, del_circuits: set[str], del_areas: set[str],
                 del_floors: set[str]) -> list:
    out: list = []
    for stmt in stmts if isinstance(stmts, list) else []:
        if not isinstance(stmt, dict):
            out.append(copy.deepcopy(stmt))
            continue
        if stmt.get("circuit") in del_circuits or _scope_deleted(stmt, del_areas, del_floors):
            continue
        if stmt.get("do") == "if":
            if _contains_deleted_circuit(stmt.get("cond"), del_circuits):
                continue
            cleaned = copy.deepcopy(stmt)
            cleaned["then"] = _clean_stmts(stmt.get("then"), del_circuits, del_areas, del_floors)
            cleaned["else"] = _clean_stmts(stmt.get("else"), del_circuits, del_areas, del_floors)
            if cleaned["then"] or cleaned["else"]:
                out.append(cleaned)
            continue
        out.append(copy.deepcopy(stmt))
    return out


def _cleanup_after_deletions(result: dict, original: dict) -> None:
    """Tidy references left behind by explicitly deleted elements (in place)."""
    def keys_of(project: dict, coll: str) -> set[str]:
        items = project.get(coll) if isinstance(project.get(coll), list) else []
        return {k for i, it in enumerate(items)
                if (k := _entity_key(coll, it, i)) is not None}

    del_ctrls = keys_of(original, "controllers") - keys_of(result, "controllers")
    del_circuits = keys_of(original, "circuits") - keys_of(result, "circuits")
    del_inputs = keys_of(original, "inputs") - keys_of(result, "inputs")
    del_areas = keys_of(original, "areas") - keys_of(result, "areas")
    del_floors = keys_of(original, "floors") - keys_of(result, "floors")

    if del_ctrls and isinstance(result.get("circuits"), list):
        for c in result["circuits"]:
            if isinstance(c, dict) and c.get("ctrl") in del_ctrls and c.get("id"):
                del_circuits.add(str(c["id"]))
        result["circuits"] = [c for c in result["circuits"]
                              if not (isinstance(c, dict) and c.get("ctrl") in del_ctrls)]
    if del_ctrls and isinstance(result.get("inputs"), list):
        for i in result["inputs"]:
            if isinstance(i, dict) and i.get("ctrl") in del_ctrls and i.get("ctrl") and i.get("ch"):
                del_inputs.add(f"{i['ctrl']}:{i['ch']}")
        result["inputs"] = [i for i in result["inputs"]
                            if not (isinstance(i, dict) and i.get("ctrl") in del_ctrls)]

    if del_circuits and isinstance(result.get("inputs"), list):
        for inp in result["inputs"]:
            if isinstance(inp, dict):
                for gesture in ("single", "double", "hold"):
                    if _action_target(inp.get(gesture)) in del_circuits:
                        inp[gesture] = ""

    if del_areas:
        for coll, field in (("circuits", "area"), ("inputs", "area"), ("controllers", "area")):
            if isinstance(result.get(coll), list):
                for item in result[coll]:
                    if isinstance(item, dict) and item.get(field) in del_areas:
                        item[field] = ""
    if del_floors and isinstance(result.get("areas"), list):
        for area in result["areas"]:
            if isinstance(area, dict) and area.get("floor") in del_floors:
                area["floor"] = ""

    if (del_circuits or del_areas or del_floors or del_inputs) and isinstance(result.get("ruleIR"), list):
        cleaned_rules = []
        for rule in result["ruleIR"]:
            if not isinstance(rule, dict):
                cleaned_rules.append(rule)
                continue
            trigger = rule.get("trigger") if isinstance(rule.get("trigger"), dict) else {}
            if trigger.get("circuit") in del_circuits:
                continue
            if trigger.get("ctrl") and trigger.get("ch") \
                    and f"{trigger['ctrl']}:{trigger['ch']}" in del_inputs:
                continue
            new_rule = copy.deepcopy(rule)
            if isinstance(rule.get("body"), list) and rule["body"]:
                cleaned = _clean_stmts(rule["body"], del_circuits, del_areas, del_floors)
                if not cleaned:
                    continue
                new_rule["body"] = cleaned
            cleaned_rules.append(new_rule)
        result["ruleIR"] = cleaned_rules


def _sanitize_new_project(proposed: dict) -> dict:
    """Whitelist a project returned for a brand-new project (no original)."""
    clean: dict[str, Any] = {}
    for field in ("schema", "name"):
        if field in proposed:
            clean[field] = copy.deepcopy(proposed[field])
    settings = proposed.get("settings")
    if isinstance(settings, dict):
        clean["settings"] = {k: _scrub_value(settings[k])
                             for k in ("timing", "esphomeMin", "timezone") if k in settings}
    elif "settings" in proposed:
        clean["settings"] = copy.deepcopy(settings)
    for coll in _COLLECTIONS:
        if coll not in proposed:
            continue
        raw = proposed[coll]
        if not isinstance(raw, list):
            clean[coll] = copy.deepcopy(raw)
            continue
        items = []
        for item in raw:
            if isinstance(item, dict) and item.get("_delete"):
                continue
            filtered = _filter_entity(item, _ENTITY_FIELDS[coll])
            if filtered is None:
                items.append(copy.deepcopy(item))
                continue
            if coll == "ruleIR":
                filtered.setdefault("origin", "auto")
            items.append(filtered)
        clean[coll] = items
    return clean


def merge_project(original: dict | None, proposed: dict) -> dict:
    """Merge an AI proposal into the original project without losing data.

    Omitted collections, elements and fields keep their original values.
    Matched elements (stable IDs; inputs by ctrl:ch) take only allowlisted
    fields the model actually sent; every other field (secrets, gpioOut,
    board, workspace...) stays as in the original. An element disappears
    only when the model deletes it explicitly (``_delete``); references to
    deleted circuits/areas/inputs are then cleaned up.
    """
    if not isinstance(proposed, dict):
        return copy.deepcopy(proposed)  # type: ignore[return-value]
    if not original:
        return _normalize_project(_sanitize_new_project(proposed))

    result = copy.deepcopy(original)
    deletions = _collect_deletions(proposed)

    for field in ("schema", "name"):
        if field in proposed:
            result[field] = copy.deepcopy(proposed[field])

    if "settings" in proposed:
        prop_settings = proposed["settings"]
        base_settings = result.get("settings") if isinstance(result.get("settings"), dict) else {}
        if isinstance(prop_settings, dict) and isinstance(base_settings, dict):
            merged = copy.deepcopy(base_settings)
            for key in ("esphomeMin", "timezone"):
                if key in prop_settings:
                    merged[key] = copy.deepcopy(prop_settings[key])
            if "timing" in prop_settings:
                if isinstance(prop_settings["timing"], dict) and isinstance(merged.get("timing"), dict):
                    merged_timing = copy.deepcopy(merged["timing"])
                    merged_timing.update(_scrub_value(prop_settings["timing"]))
                    merged["timing"] = merged_timing
                else:
                    merged["timing"] = copy.deepcopy(prop_settings["timing"])
            orig_settings = original.get("settings") if isinstance(original.get("settings"), dict) else {}
            if "ai" in orig_settings:
                merged["ai"] = copy.deepcopy(orig_settings["ai"])
            else:
                merged.pop("ai", None)
            result["settings"] = merged
        else:
            result["settings"] = copy.deepcopy(prop_settings)

    for coll in _COLLECTIONS:
        orig_items = result.get(coll) if isinstance(result.get(coll), list) else []
        if coll in proposed and not isinstance(proposed[coll], list):
            result[coll] = copy.deepcopy(proposed[coll])
            continue
        prop_items = proposed.get(coll) if coll in proposed else None

        prop_by_key: dict[str, dict] = {}
        if prop_items is not None:
            for idx, item in enumerate(prop_items):
                if isinstance(item, dict):
                    k = _entity_key(coll, item, idx)
                    if k is not None and k not in prop_by_key:
                        prop_by_key[k] = item

        merged_items: list = []
        consumed: set[str] = set()
        for idx, old_item in enumerate(orig_items):
            if not isinstance(old_item, dict):
                merged_items.append(copy.deepcopy(old_item))
                continue
            k = _entity_key(coll, old_item, idx)
            if k is not None and k in deletions.get(coll, set()):
                continue
            prop_item = prop_by_key.get(k) if k is not None else None
            if prop_item is not None and not prop_item.get("_delete"):
                consumed.add(k)  # type: ignore[arg-type]
                # An unchanged rule keeps its exact original form, including
                # fields outside the AI allowlist (origin, blockId, ...).
                if coll == "ruleIR" and all(
                        prop_item.get(f, old_item.get(f)) == old_item.get(f)
                        for f in _ENTITY_FIELDS[coll]):
                    merged_items.append(copy.deepcopy(old_item))
                    continue
                new_item = copy.deepcopy(old_item)
                for field in _ENTITY_FIELDS[coll]:
                    if field in prop_item:
                        new_item[field] = _scrub_value(prop_item[field])
                merged_items.append(new_item)
            elif prop_item is not None and prop_item.get("_delete"):
                consumed.add(k)  # type: ignore[arg-type]
            else:
                merged_items.append(copy.deepcopy(old_item))

        if prop_items is not None:
            seen_keys: set[str] = set()
            for idx, item in enumerate(prop_items):
                if not isinstance(item, dict):
                    merged_items.append(copy.deepcopy(item))
                    continue
                k = _entity_key(coll, item, idx)
                if k is not None and k in seen_keys:
                    # Duplicate ID from the model: keep it so validation rejects it.
                    new_item = {f: _scrub_value(item[f]) for f in _ENTITY_FIELDS[coll] if f in item}
                    merged_items.append(new_item)
                    continue
                if k is not None:
                    seen_keys.add(k)
                if k is not None and k in consumed:
                    continue
                if item.get("_delete") or (k is not None and k in deletions.get(coll, set())):
                    continue
                new_item = {f: _scrub_value(item[f]) for f in _ENTITY_FIELDS[coll] if f in item}
                if coll == "ruleIR":
                    new_item.setdefault("origin", "auto")
                merged_items.append(new_item)
        result[coll] = merged_items

    _cleanup_after_deletions(result, original)
    return result


def project_base_hash(project: dict | None) -> str:
    """Stable hash of the project an AI proposal was generated from."""
    payload = json.dumps(project or {}, sort_keys=True, ensure_ascii=False, default=str)
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]


async def generate_project(
    description: str,
    current_project: dict | None = None,
    config: AIConfig | None = None,
    image_data: bytes | None = None,
    image_mime: str = "image/jpeg",
) -> dict:
    """Generate or edit a project based on a natural language description.

    Security: never sends secrets to AI providers; the model's answer is
    merged with the original (see merge_project) and validated before it is
    returned. On any error the original project is left untouched.

    Returns: {"project": ..., "summary": ..., "changes": [...],
    "change_items": [...], "base_hash": ...} or {"error": "..."}.
    """
    if not config or not config.available:
        return {"error": "Asystent AI nie jest skonfigurowany. Ustaw opcje dodatku ai_provider (meta, openai albo anthropic) i ai_api_key albo zmienne środowiskowe (KS_AI_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY)."}

    prov = config.config
    if not prov:
        return {"error": f"Nieznany dostawca: {config.provider}"}

    if image_data:
        if image_mime not in ALLOWED_IMAGE_MIME:
            return {"error": "Dozwolony format obrazu to JPEG, PNG albo WebP."}
        if len(image_data) > MAX_IMAGE_BYTES:
            return {"error": "Obraz jest zbyt duży — maksymalny rozmiar to 5 MB."}

    # SECURITY: only the allowlisted, scrubbed project is sent to the provider.
    safe_project = strip_secrets(current_project) if current_project else None
    description = scrub_text(description)

    if safe_project:
        user_content = f"""Obecny projekt (bez kluczy API i sekretów):
{json.dumps(safe_project, ensure_ascii=False, indent=2)}

Instrukcja użytkownika: {description}

Zwróć projekt JSON po zmianach. Możesz zwrócić tylko zmienione kolekcje i pola — pominięte pola i elementy zostają bez zmian. Element usuń tylko jawnie przez "_delete": {{"circuits": ["ID"]}}. Nie ustawiaj pól keys, workspace, extraYaml, address, haEntry, ha_device_id ani settings.ai."""
    else:
        user_content = f"""Utwórz projekt instalacji elektrycznej na podstawie opisu:

{description}

Zwróć kompletny projekt JSON ze wszystkimi wymaganymi polami."""

    try:
        if config.provider == "meta":
            result = await _call_meta(prov, config.api_key, user_content, image_data, image_mime)
        elif config.provider == "openai":
            result = await _call_openai(prov, config.api_key, user_content, image_data, image_mime)
        elif config.provider == "anthropic":
            result = await _call_anthropic(prov, config.api_key, user_content, image_data, image_mime)
        else:
            return {"error": f"Nieobsługiwany dostawca: {config.provider}"}

        parsed = _parse_project_json(result)
        if "error" in parsed:
            return parsed
        if not isinstance(parsed, dict):
            return {"error": "Model zwrócił odpowiedź, która nie jest poprawnym projektem JSON. Spróbuj ponownie albo zmień opis — projekt pozostał bez zmian."}

        # Merge with the original so omitted data survives, then normalize
        # defaults for brand-new elements and validate strictly.
        project = merge_project(current_project, parsed)
        project = _normalize_project(project, current_project)
        project = restore_secrets(project, current_project)

        validation = _validate_project(project)
        if validation:
            return {"error": f"Odpowiedź AI została odrzucona, projekt pozostał bez zmian: {validation}"}

        items = diff_change_items(current_project, project)
        changes = _diff_projects(current_project, project, items)
        summary = _generate_summary(current_project, project, items)

        return {"project": project, "summary": summary, "changes": changes,
                "change_items": items, "base_hash": project_base_hash(current_project)}

    except aiohttp.ClientError as e:
        _LOG.error("AI request failed: %s", e)
        return {"error": f"Błąd połączenia z API: {e}"}
    except Exception as e:
        _LOG.error("AI error: %s", e)
        return {"error": f"Błąd: {e}"}


async def _call_meta(prov: dict, api_key: str, content: str, image_data: bytes | None, image_mime: str) -> str:
    """Call Meta's Model API (Responses endpoint).

    Format based on https://dev.meta.ai/docs/quickstart
    """
    import base64

    # Build input - can be string or list of content items
    if image_data:
        img_b64 = base64.b64encode(image_data).decode()
        input_content = [
            {"type": "input_image", "image_url": f"data:{image_mime};base64,{img_b64}"},
            {"type": "input_text", "text": content}
        ]
    else:
        input_content = content  # Simple string input

    async with aiohttp.ClientSession() as session:
        async with session.post(
            f"{prov['base_url']}/responses",
            headers={
                "Authorization": f"Bearer {api_key}",
                "Content-Type": "application/json",
            },
            json={
                "model": prov["model"],
                "instructions": SYSTEM_PROMPT,
                "input": input_content,
                "reasoning": {"effort": "medium"},
            },
            timeout=aiohttp.ClientTimeout(total=120),
        ) as r:
            if r.status != 200:
                text = await r.text()
                raise aiohttp.ClientResponseError(r.request_info, r.history, status=r.status, message=text[:200])
            data = await r.json()

            # Extract text from response - look for output_text in message content
            output = data.get("output", [])
            for item in output:
                if item.get("type") == "message":
                    for block in item.get("content", []):
                        if block.get("type") == "output_text":
                            return block.get("text", "")

            # Fallback: check for output_text at top level (SDK convenience)
            if "output_text" in data:
                return data["output_text"]

            return str(output)


async def _call_openai(prov: dict, api_key: str, content: str, image_data: bytes | None, image_mime: str) -> str:
    """Call OpenAI API."""
    import base64

    messages = [{"role": "system", "content": SYSTEM_PROMPT}]

    if image_data:
        img_b64 = base64.b64encode(image_data).decode()
        messages.append({
            "role": "user",
            "content": [
                {"type": "image_url", "image_url": {"url": f"data:{image_mime};base64,{img_b64}"}},
                {"type": "text", "text": content}
            ]
        })
    else:
        messages.append({"role": "user", "content": content})

    async with aiohttp.ClientSession() as session:
        async with session.post(
            f"{prov['base_url']}/chat/completions",
            headers={
                "Authorization": f"Bearer {api_key}",
                "Content-Type": "application/json",
            },
            json={
                "model": prov["model"],
                "messages": messages,
                "temperature": 0.3,
            },
            timeout=aiohttp.ClientTimeout(total=120),
        ) as r:
            if r.status != 200:
                text = await r.text()
                raise aiohttp.ClientResponseError(r.request_info, r.history, status=r.status, message=text[:200])
            data = await r.json()
            return data["choices"][0]["message"]["content"]


async def _call_anthropic(prov: dict, api_key: str, content: str, image_data: bytes | None, image_mime: str) -> str:
    """Call Anthropic API."""
    import base64

    user_content = []
    if image_data:
        img_b64 = base64.b64encode(image_data).decode()
        user_content.append({
            "type": "image",
            "source": {"type": "base64", "media_type": image_mime, "data": img_b64}
        })
    user_content.append({"type": "text", "text": content})

    async with aiohttp.ClientSession() as session:
        async with session.post(
            f"{prov['base_url']}/messages",
            headers={
                "x-api-key": api_key,
                "Content-Type": "application/json",
                "anthropic-version": "2023-06-01",
            },
            json={
                "model": prov["model"],
                "max_tokens": 8192,
                "system": SYSTEM_PROMPT,
                "messages": [{"role": "user", "content": user_content}],
            },
            timeout=aiohttp.ClientTimeout(total=120),
        ) as r:
            if r.status != 200:
                text = await r.text()
                raise aiohttp.ClientResponseError(r.request_info, r.history, status=r.status, message=text[:200])
            data = await r.json()
            for block in data.get("content", []):
                if block.get("type") == "text":
                    return block.get("text", "")
            return ""


def _parse_project_json(text: str) -> dict:
    """Extract and parse JSON from AI response."""
    if not isinstance(text, str):
        text = str(text)
    text = text.strip()

    # Remove markdown code blocks if present
    if text.startswith("```"):
        lines = text.split("\n")
        lines = [l for l in lines if not l.startswith("```")]
        text = "\n".join(lines)

    # Try to find JSON object
    start = text.find("{")
    end = text.rfind("}") + 1
    if start >= 0 and end > start:
        text = text[start:end]

    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        return {"error": "Model zwrócił odpowiedź, która nie jest poprawnym JSON-em i nie udało się jej odczytać. Spróbuj ponownie albo zmień opis polecenia — projekt pozostał bez zmian."}
    if not isinstance(parsed, dict):
        return {"error": "Model zwrócił odpowiedź, która nie jest projektem JSON (oczekiwano obiektu). Spróbuj ponownie albo zmień opis polecenia — projekt pozostał bez zmian."}
    return parsed


def _normalize_project(project: dict, original: dict | None = None) -> dict:
    """Normalize project structure to match expected schema.

    Without an original, missing fields get neutral defaults (new project).
    With an original, missing fields/collections are filled from it, so an
    AI edit can never erase data by omission.
    """
    base = original if isinstance(original, dict) else {}

    def pick(field: str, default: Any) -> None:
        if field not in project:
            project[field] = copy.deepcopy(base[field]) if field in base else copy.deepcopy(default)

    pick("schema", 1)
    pick("name", "Nowy dom")
    if not isinstance(project.get("settings"), dict):
        project["settings"] = copy.deepcopy(base["settings"]) if isinstance(base.get("settings"), dict) else {}
    orig_settings = base.get("settings") if isinstance(base.get("settings"), dict) else {}
    for key, default in (("esphomeMin", "2026.11.0"), ("timezone", "Europe/Warsaw")):
        if key not in project["settings"] and (key in orig_settings or not base):
            project["settings"][key] = copy.deepcopy(orig_settings.get(key, default))
    if "timing" not in project["settings"] and ("timing" in orig_settings or not base):
        project["settings"]["timing"] = copy.deepcopy(orig_settings.get("timing", {"click": 0.4, "gap": 0.3, "hold": 0.7}))

    for coll in ("floors", "areas", "controllers", "circuits", "inputs", "ruleIR"):
        pick(coll, [])
    pick("workspace", None)
    pick("keys", {})

    # Fill omitted element fields from the matched original element first.
    if base:
        for coll in _COLLECTIONS:
            orig_items = base.get(coll) if isinstance(base.get(coll), list) else []
            by_key = {}
            for idx, item in enumerate(orig_items):
                k = _entity_key(coll, item, idx)
                if k is not None and isinstance(item, dict):
                    by_key[k] = item
            items = project.get(coll) if isinstance(project.get(coll), list) else []
            for idx, item in enumerate(items):
                if not isinstance(item, dict):
                    continue
                old_item = by_key.get(_entity_key(coll, item, idx) or "")
                if old_item:
                    for field, value in old_item.items():
                        if field not in item:
                            item[field] = copy.deepcopy(value)

    # Defaults go only to brand-new elements. A matched original element keeps
    # exactly the fields it had — an empty/no-op proposal must not add e.g.
    # ``pairs: {}`` to a controller or ``mode``/``toHA`` to a contact sensor.
    def _is_new(coll: str, item: dict, idx: int) -> bool:
        if not base:
            return True
        orig_items = base.get(coll) if isinstance(base.get(coll), list) else []
        orig_keys = {_entity_key(coll, it, i) for i, it in enumerate(orig_items) if isinstance(it, dict)}
        return _entity_key(coll, item, idx) not in orig_keys

    for idx, ctrl in enumerate(project.get("controllers", []) if isinstance(project.get("controllers"), list) else []):
        if isinstance(ctrl, dict) and _is_new("controllers", ctrl, idx):
            ctrl.setdefault("web", True)
            ctrl.setdefault("address", "")
            ctrl.setdefault("area", "")
            ctrl.setdefault("pairs", {})

    for idx, cir in enumerate(project.get("circuits", []) if isinstance(project.get("circuits"), list) else []):
        if isinstance(cir, dict) and _is_new("circuits", cir, idx):
            cir.setdefault("labels", [])
            cir.setdefault("fuse", "")
            if cir.get("type") == "cover":
                cir.setdefault("open_s", 20)
                cir.setdefault("close_s", 20)

    for idx, inp in enumerate(project.get("inputs", []) if isinstance(project.get("inputs"), list) else []):
        if isinstance(inp, dict) and _is_new("inputs", inp, idx):
            inp.setdefault("mode", "local")
            inp.setdefault("toHA", True)
            if inp.get("kind") == "button":
                inp.setdefault("single", "")
                inp.setdefault("double", "")
                inp.setdefault("hold", "")

    return project


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _profile_capacity(ctrl: dict) -> tuple[set[str], set[str], bool] | None:
    """(outputs, inputs, has_pairs) for a controller, or None for unknown profile."""
    profile = ctrl.get("profile")
    spec = PROFILE_CAPACITY.get(profile) if isinstance(profile, str) else None
    if spec is None:
        return None
    if profile == "generic-esp32":
        gpio_out = ctrl.get("gpioOut") if isinstance(ctrl.get("gpioOut"), list) else []
        gpio_in = ctrl.get("gpioIn") if isinstance(ctrl.get("gpioIn"), list) else []
        return set(_outs(len(gpio_out))), set(_ins(len(gpio_in))), False
    return set(spec["outputs"]), set(spec["inputs"]), bool(spec["pairs"])


def _pair_of(out: str) -> int | None:
    m = re.match(r"^out_(\d+)$", out or "")
    return (int(m.group(1)) + 1) // 2 if m else None


def _pair_mode(ctrl: dict, out: str) -> str:
    pairs = ctrl.get("pairs") if isinstance(ctrl.get("pairs"), dict) else {}
    pair = _pair_of(out)
    if pair is None:
        return "output"
    mode = pairs.get(str(pair), pairs.get(pair))  # type: ignore[arg-type]
    return mode if isinstance(mode, str) else "output"


def _validate_action(value: Any, circuit_ids: set[str], area_ids: set[str],
                     floor_ids: set[str], inp_name: str, gesture: str) -> str | None:
    if value is None or value == "" or value == "ha":
        return None
    if not isinstance(value, str):
        return f"Wejście {inp_name}: akcja „{gesture}” musi być tekstem"
    parts = value.split(":")
    kind = parts[0]
    if kind in ("toggle", "on", "off", "cover_up", "cover_down", "cover_up_hold", "cover_down_hold"):
        if len(parts) != 2 or parts[1] not in circuit_ids:
            return f"Wejście {inp_name}: akcja „{value}” wskazuje nieistniejący obwód"
        return None
    if kind == "scope":
        if len(parts) != 4:
            return f"Wejście {inp_name}: nieprawidłowa akcja zakresu „{value}”"
        domain, skind, sid = parts[1], parts[2], parts[3]
        if domain not in ("light", "cover", "switch"):
            return f"Wejście {inp_name}: nieprawidłowa akcja zakresu „{value}”"
        if skind == "area" and sid not in area_ids:
            return f"Wejście {inp_name}: akcja „{value}” wskazuje nieistniejący pokój"
        if skind == "floor" and sid not in floor_ids:
            return f"Wejście {inp_name}: akcja „{value}” wskazuje nieistniejące piętro"
        if skind not in ("area", "floor", "all"):
            return f"Wejście {inp_name}: nieprawidłowy zakres akcji „{value}”"
        return None
    return f"Wejście {inp_name}: nieznany rodzaj akcji „{value}”"


def _validate_rule_refs(node: Any, circuit_ids: set[str], area_ids: set[str],
                        floor_ids: set[str], rule_name: str) -> str | None:
    if isinstance(node, dict):
        if "circuit" in node:
            target = node.get("circuit")
            if not isinstance(target, str) or target not in circuit_ids:
                return f"Reguła {rule_name}: odwołanie do nieistniejącego obwodu „{target}”"
        scope = node.get("scope") if isinstance(node.get("scope"), dict) else None
        if scope is not None and ("kind" in scope or node.get("do") == "scope"):
            kind, sid = scope.get("kind"), scope.get("id")
            if kind == "area" and sid not in area_ids:
                return f"Reguła {rule_name}: zakres wskazuje nieistniejący pokój „{sid}”"
            if kind == "floor" and sid not in floor_ids:
                return f"Reguła {rule_name}: zakres wskazuje nieistniejące piętro „{sid}”"
            if kind not in ("area", "floor", "all"):
                return f"Reguła {rule_name}: nieprawidłowy zakres „{kind}”"
        for value in node.values():
            err = _validate_rule_refs(value, circuit_ids, area_ids, floor_ids, rule_name)
            if err:
                return err
    elif isinstance(node, list):
        for value in node:
            err = _validate_rule_refs(value, circuit_ids, area_ids, floor_ids, rule_name)
            if err:
                return err
    return None


def _validate_project(project: dict) -> str | None:
    """Validate a (merged) project. Returns a Polish error message or None."""
    if not isinstance(project, dict):
        return "Projekt musi być obiektem"

    schema = project.get("schema", 1)
    if not isinstance(schema, int) or isinstance(schema, bool) or schema < 1:
        return "Pole schema musi być liczbą całkowitą dodatnią"
    name = project.get("name")
    if not isinstance(name, str) or not name.strip():
        return "Projekt musi mieć nazwę"

    settings = project.get("settings", {})
    if not isinstance(settings, dict):
        return "Ustawienia projektu (settings) muszą być obiektem"
    timing = settings.get("timing")
    if timing is not None:
        if not isinstance(timing, dict):
            return "Ustawienia timing muszą być obiektem"
        for key, value in timing.items():
            if not _is_number(value) or value <= 0:
                return f"Ustawienie timing.{key} musi być liczbą dodatnią"

    for field in ("floors", "areas", "controllers", "circuits", "inputs", "ruleIR"):
        value = project.get(field, [])
        if not isinstance(value, list):
            return f"Pole {field} musi być listą"
        for item in value:
            if not isinstance(item, dict):
                return f"Każdy element pola {field} musi być obiektem"

    def dup_check(ids: list, what: str) -> str | None:
        seen: set[str] = set()
        for value in ids:
            if value in seen:
                return f"Zduplikowane ID ({what}): {value}"
            seen.add(value)
        return None

    # Floors and areas
    floor_ids: set[str] = set()
    for fl in project.get("floors", []):
        if not isinstance(fl.get("id"), str) or not fl.get("id"):
            return "Piętro bez ID"
        if not isinstance(fl.get("name"), str) or not fl.get("name"):
            return f"Piętro {fl.get('id')} bez nazwy"
        if "level" in fl and fl["level"] is not None and not isinstance(fl["level"], int):
            return f"Piętro {fl.get('name')}: poziom (level) musi być liczbą całkowitą"
        floor_ids.add(fl["id"])
    err = dup_check([f["id"] for f in project.get("floors", [])], "piętro")
    if err:
        return err

    area_ids: set[str] = set()
    for area in project.get("areas", []):
        if not isinstance(area.get("id"), str) or not area.get("id"):
            return "Pokój bez ID"
        if not isinstance(area.get("name"), str) or not area.get("name"):
            return f"Pokój {area.get('id')} bez nazwy"
        floor_ref = area.get("floor")
        if floor_ref and floor_ref not in floor_ids:
            return f"Pokój {area.get('name')} wskazuje nieistniejące piętro: {floor_ref}"
        area_ids.add(area["id"])
    err = dup_check([a["id"] for a in project.get("areas", [])], "pokój")
    if err:
        return err

    # Controllers
    ctrl_by_id: dict[str, dict] = {}
    nodes: set[str] = set()
    for ctrl in project.get("controllers", []):
        label = ctrl.get("name") or ctrl.get("id") or "?"
        if not isinstance(ctrl.get("id"), str) or not ctrl.get("id"):
            return "Sterownik bez ID"
        if ctrl["id"] in ctrl_by_id:
            return f"Zduplikowane ID sterownika: {ctrl['id']}"
        if not isinstance(ctrl.get("node"), str) or not ctrl.get("node"):
            return f"Sterownik {label} bez węzła (node)"
        if not re.match(r"^[a-z0-9][a-z0-9-]*$", ctrl["node"]) or len(ctrl["node"]) > 31:
            return f"Nieprawidłowa nazwa węzła sterownika {label}: {ctrl['node']}"
        if ctrl["node"] in nodes:
            return f"Dwa sterowniki mają tę samą nazwę węzła: {ctrl['node']}"
        nodes.add(ctrl["node"])
        if not isinstance(ctrl.get("profile"), str) or not ctrl.get("profile"):
            return f"Sterownik {label} bez profilu"
        if _profile_capacity(ctrl) is None:
            return f"Sterownik {label} ma nieznany profil: {ctrl.get('profile')}"
        if ctrl.get("profile") == "generic-esp32":
            for field in ("gpioOut", "gpioIn"):
                pins = ctrl.get(field)
                if not isinstance(pins, list) or not all(isinstance(p, str) for p in pins):
                    return f"Sterownik {label}: pole {field} musi być listą pinów (tekstów)"
        ctrl_area = ctrl.get("area")
        if ctrl_area and ctrl_area not in area_ids:
            return f"Sterownik {label} wskazuje nieistniejący pokój: {ctrl_area}"
        pairs = ctrl.get("pairs")
        if pairs is not None:
            if not isinstance(pairs, dict):
                return f"Sterownik {label}: pole pairs musi być obiektem"
            for pair_no, mode in pairs.items():
                try:
                    pair_int = int(pair_no)  # type: ignore[arg-type]
                except (TypeError, ValueError):
                    return f"Sterownik {label}: nieprawidłowy numer pary rolet: {pair_no}"
                if not 1 <= pair_int <= 16:
                    return f"Sterownik {label}: para rolet poza zakresem 1-16: {pair_no}"
                if mode not in ("cover", "output"):
                    return f"Sterownik {label}: nieprawidłowy tryb pary {pair_no}: {mode}"
        ctrl_by_id[ctrl["id"]] = ctrl
    ctrl_ids = set(ctrl_by_id)

    # Circuits: types, references, capacity and output occupancy.
    circuit_ids: set[str] = set()
    used_outputs: dict[tuple[str, str], str] = {}
    for cir in project.get("circuits", []):
        label = cir.get("name") or cir.get("id") or "?"
        if not isinstance(cir.get("id"), str) or not cir.get("id"):
            return "Obwód bez ID"
        if cir["id"] in circuit_ids:
            return f"Zduplikowane ID obwodu: {cir['id']}"
        circuit_ids.add(cir["id"])
        if not isinstance(cir.get("ctrl"), str) or cir.get("ctrl") not in ctrl_ids:
            return f"Obwód {label} ma nieistniejący sterownik: {cir.get('ctrl')}"
        ctrl = ctrl_by_id[cir["ctrl"]]
        caps = _profile_capacity(ctrl)
        assert caps is not None
        outputs_cap, _inputs_cap, has_pairs = caps
        ctype = cir.get("type")
        if ctype not in ("light", "switch", "cover"):
            return f"Obwód {label} ma nieprawidłowy typ: {ctype}"
        out = cir.get("out")
        if not isinstance(out, str) or not out:
            return f"Obwód {label} bez wyjścia"
        if out not in outputs_cap:
            return f"Obwód {label}: wyjście {out} nie istnieje na płycie {ctrl.get('profile')}"
        out2 = cir.get("out2")
        if ctype == "cover":
            if has_pairs:
                if _pair_mode(ctrl, out) != "cover":
                    return f"Roleta {label}: para wyjść {out} musi być w trybie rolety na sterowniku {ctrl.get('name')}"
                out_num = int(out.split("_")[1])
                if out_num % 2 != 1:
                    return f"Roleta {label}: na płycie z parami rola zaczyna się od nieparzystego wyjścia, podano {out}"
                if out2 and out2 not in outputs_cap:
                    return f"Roleta {label}: drugie wyjście {out2} nie istnieje na płycie {ctrl.get('profile')}"
            else:
                if not isinstance(out2, str) or not out2:
                    return f"Roleta {label} bez drugiego wyjścia (out2)"
                if out2 == out:
                    return f"Roleta {label}: oba wyjścia rolety są takie same ({out})"
                if out2 not in outputs_cap:
                    return f"Roleta {label}: drugie wyjście {out2} nie istnieje na płycie {ctrl.get('profile')}"
        elif out2:
            return f"Obwód {label}: tylko roleta ma drugie wyjście (out2)"
        if has_pairs and ctype != "cover" and _pair_mode(ctrl, out) == "cover":
            return f"Obwód {label}: wyjście {out} należy do pary w trybie rolety"
        for occupied in (out, out2 if ctype == "cover" else None):
            if occupied:
                key = (cir["ctrl"], occupied)
                if key in used_outputs:
                    return f"Wyjście {occupied} sterownika {ctrl.get('name')} jest zajęte przez „{used_outputs[key]}” i „{label}”"
                used_outputs[key] = str(label)
        area_ref = cir.get("area")
        if area_ref and area_ref not in area_ids:
            return f"Obwód {label} wskazuje nieistniejący pokój: {area_ref}"
        labels = cir.get("labels")
        if labels is not None and (not isinstance(labels, list)
                                   or not all(isinstance(x, str) for x in labels)):
            return f"Obwód {label}: etykiety (labels) muszą być listą tekstów"
        for time_field in ("open_s", "close_s"):
            if cir.get(time_field) is not None and (not _is_number(cir[time_field]) or cir[time_field] <= 0):
                return f"Obwód {label}: {time_field} musi być liczbą dodatnią"
        for str_field in ("fuse", "deviceClass", "restore"):
            if cir.get(str_field) is not None and not isinstance(cir[str_field], str):
                return f"Obwód {label}: pole {str_field} musi być tekstem"

    # Inputs: references, capacity, uniqueness and button actions.
    input_keys: set[str] = set()
    for inp in project.get("inputs", []):
        label = inp.get("name") or f"{inp.get('ctrl')}:{inp.get('ch')}"
        if not isinstance(inp.get("ctrl"), str) or inp.get("ctrl") not in ctrl_ids:
            return f"Wejście {label} ma nieistniejący sterownik: {inp.get('ctrl')}"
        ctrl = ctrl_by_id[inp["ctrl"]]
        caps = _profile_capacity(ctrl)
        assert caps is not None
        _outputs_cap, inputs_cap, _has_pairs = caps
        ch = inp.get("ch")
        if not isinstance(ch, str) or not ch:
            return f"Wejście {label} bez kanału (ch)"
        if ch not in inputs_cap:
            return f"Wejście {label}: kanał {ch} nie istnieje na płycie {ctrl.get('profile')}"
        key = f"{inp['ctrl']}:{ch}"
        if key in input_keys:
            return f"Zduplikowane wejście: {key}"
        input_keys.add(key)
        kind = inp.get("kind", "button")
        if kind not in ("button", "contact", "unused"):
            return f"Wejście {label} ma nieprawidłowy rodzaj: {kind}"
        area_ref = inp.get("area")
        if area_ref and area_ref not in area_ids:
            return f"Wejście {label} wskazuje nieistniejący pokój: {area_ref}"
        mode = inp.get("mode")
        if mode is not None and mode not in ("local", "ha_first"):
            return f"Wejście {label} ma nieprawidłowy tryb: {mode}"
        if inp.get("toHA") is not None and not isinstance(inp.get("toHA"), bool):
            return f"Wejście {label}: pole toHA musi być prawdą/fałszem"
        if kind == "button":
            for gesture in ("single", "double", "hold"):
                err = _validate_action(inp.get(gesture), circuit_ids, area_ids, floor_ids, str(label), gesture)
                if err:
                    return err

    # Rules: unique IDs and every circuit/area/floor/input reference.
    rule_ids: set[str] = set()
    for rule in project.get("ruleIR", []):
        rule_name = rule.get("title") or rule.get("id") or "?"
        rid = rule.get("id")
        if rid:
            if rid in rule_ids:
                return f"Zduplikowane ID reguły: {rid}"
            rule_ids.add(rid)
        trigger = rule.get("trigger") if isinstance(rule.get("trigger"), dict) else {}
        trig_ctrl, trig_ch = trigger.get("ctrl"), trigger.get("ch")
        if trig_ctrl is not None and trig_ctrl not in ctrl_ids:
            return f"Reguła {rule_name}: wyzwalacz wskazuje nieistniejący sterownik: {trig_ctrl}"
        if trig_ctrl and trig_ch and f"{trig_ctrl}:{trig_ch}" not in input_keys:
            return f"Reguła {rule_name}: wyzwalacz wskazuje nieistniejące wejście {trig_ctrl}:{trig_ch}"
        err = _validate_rule_refs(rule, circuit_ids, area_ids, floor_ids, str(rule_name))
        if err:
            return err

    return None


# ----------------------------------------------------------------------- diff
_COLLECTION_LABELS = {
    "floors": "Piętro", "areas": "Pokój", "controllers": "Sterownik",
    "circuits": "Obwód", "inputs": "Wejście", "ruleIR": "Reguła",
}
_FIELD_LABELS = {
    "name": "nazwa", "type": "rodzaj", "kind": "rodzaj", "out": "wyjście",
    "out2": "drugie wyjście", "area": "pokój", "ctrl": "sterownik",
    "floor": "piętro", "level": "poziom", "node": "nazwa węzła",
    "profile": "płyta", "web": "panel WWW", "pairs": "pary rolet",
    "labels": "etykiety", "fuse": "zabezpieczenie", "open_s": "czas otwierania",
    "close_s": "czas zamykania", "deviceClass": "klasa urządzenia",
    "restore": "zachowanie po restarcie", "ch": "kanał", "mode": "tryb",
    "toHA": "wysyłanie kliknięć do HA", "single": "pojedyncze kliknięcie",
    "double": "podwójne kliknięcie", "hold": "przytrzymanie",
    "gpioOut": "piny wyjść", "gpioIn": "piny wejść", "board": "płytka",
    "title": "tytuł", "trigger": "wyzwalacz", "body": "akcje reguły",
    "timezone": "strefa czasowa", "esphomeMin": "minimalna wersja ESPHome",
    "timing": "czasy przycisków", "schema": "wersja schematu",
}
_TYPE_LABELS = {
    "light": "światło", "switch": "gniazdo / przekaźnik", "cover": "roleta",
    "button": "przycisk", "contact": "czujnik", "unused": "nieużywane",
    "local": "lokalnie", "ha_first": "najpierw HA",
}
_DIFF_IGNORED_FIELDS = {"keys", "workspace", "haEntry", "extraYaml", "address",
                        "ha_device_id", "ha_id", "origin"}


def _describe_action(value: Any, circuit_names: dict[str, str],
                     area_names: dict[str, str], floor_names: dict[str, str]) -> str:
    if value in (None, ""):
        return "— (brak)"
    if not isinstance(value, str):
        return str(value)
    if value == "ha":
        return "tylko przez Home Assistant"
    parts = value.split(":")
    kind = parts[0]
    if kind in ("toggle", "on", "off", "cover_up", "cover_down", "cover_up_hold", "cover_down_hold") and len(parts) > 1:
        cname = circuit_names.get(parts[1], parts[1])
        verb = {"toggle": "przełącz", "on": "włącz", "off": "wyłącz",
                "cover_up": "roleta w górę", "cover_down": "roleta w dół",
                "cover_up_hold": "trzymaj: roleta w górę",
                "cover_down_hold": "trzymaj: roleta w dół"}[kind]
        return f"{verb}: „{cname}”"
    if kind == "scope" and len(parts) == 4:
        domain = {"light": "światła", "cover": "rolety", "switch": "gniazda"}.get(parts[1], parts[1])
        target = {"area": area_names.get(parts[3], parts[3]),
                  "floor": floor_names.get(parts[3], parts[3]),
                  "all": "cały dom"}.get(parts[2], parts[3])
        return f"wyłącz {domain}: {target}"
    return value


def _format_value(value: Any, field: str | None, maps: dict[str, dict[str, str]]) -> str:
    if value is None or value == "":
        return "—"
    if isinstance(value, bool):
        return "tak" if value else "nie"
    if field == "area" and isinstance(value, str):
        return f"„{maps['areas'].get(value, value)}”"
    if field == "floor" and isinstance(value, str):
        return f"„{maps['floors'].get(value, value)}”"
    if field == "ctrl" and isinstance(value, str):
        return f"„{maps['controllers'].get(value, value)}”"
    if field in ("out", "out2") and isinstance(value, str):
        return value.upper().replace("_", " ")
    if field in ("type", "kind", "mode") and isinstance(value, str):
        return _TYPE_LABELS.get(value, value)
    if field in ("single", "double", "hold"):
        return _describe_action(value, maps["circuits"], maps["areas"], maps["floors"])
    if isinstance(value, list):
        if not value:
            return "—"
        return ", ".join(_format_value(v, None, maps) for v in value)
    if isinstance(value, dict):
        if not value:
            return "—"
        return ", ".join(f"{k}: {_format_value(v, None, maps)}" for k, v in sorted(value.items(), key=lambda kv: str(kv[0])))
    if isinstance(value, str):
        return f"„{value}”"
    return str(value)


def _entity_label(collection: str, item: dict, maps: dict[str, dict[str, str]]) -> str:
    singular = _COLLECTION_LABELS[collection]
    name = item.get("name") or item.get("title")
    if collection == "inputs":
        ctrl_name = maps["controllers"].get(str(item.get("ctrl")), item.get("ctrl") or "?")
        ch = str(item.get("ch") or "?").upper().replace("_", " ")
        return f"Wejście „{name}” ({ctrl_name} {ch})" if name else f"Wejście {ctrl_name} {ch}"
    if collection == "ruleIR":
        return f"Reguła „{name}”" if name else f"Reguła {item.get('id', '?')}"
    if name:
        return f"{singular} „{name}”"
    return f"{singular} {item.get('id', '?')}"


def _removed_impact(collection: str, item: dict, old: dict) -> list[str]:
    details: list[str] = []
    if collection == "circuits" and item.get("id"):
        cid = str(item["id"])
        for inp in old.get("inputs", []) if isinstance(old.get("inputs"), list) else []:
            if isinstance(inp, dict):
                for gesture in ("single", "double", "hold"):
                    if _action_target(inp.get(gesture)) == cid:
                        details.append(f"Przycisk „{inp.get('name') or inp.get('ch')}” "
                                       f"({gesture}) przestanie sterować tym obwodem")
        rules = old.get("ruleIR", []) if isinstance(old.get("ruleIR"), list) else []
        for rule in rules:
            if isinstance(rule, dict) and _contains_deleted_circuit(rule, {cid}):
                details.append(f"Reguła „{rule.get('title') or rule.get('id')}” zostanie usunięta albo oczyszczona z odwołań do tego obwodu")
    elif collection == "areas" and item.get("id"):
        aid = str(item["id"])
        n_circ = sum(1 for c in old.get("circuits", []) if isinstance(c, dict) and c.get("area") == aid)
        n_inp = sum(1 for i in old.get("inputs", []) if isinstance(i, dict) and i.get("area") == aid)
        if n_circ or n_inp:
            details.append(f"Obwody i wejścia z tego pokoju ({n_circ} obw., {n_inp} wej.) stracą przypisanie do pokoju")
    elif collection == "controllers" and item.get("id"):
        cid = str(item["id"])
        n_circ = sum(1 for c in old.get("circuits", []) if isinstance(c, dict) and c.get("ctrl") == cid)
        n_inp = sum(1 for i in old.get("inputs", []) if isinstance(i, dict) and i.get("ctrl") == cid)
        if n_circ or n_inp:
            details.append(f"Razem ze sterownikiem zniknie {n_circ} obwodów i {n_inp} wejść")
    elif collection == "inputs":
        key = _entity_key("inputs", item)
        rules = old.get("ruleIR", []) if isinstance(old.get("ruleIR"), list) else []
        for rule in rules:
            if isinstance(rule, dict) and isinstance(rule.get("trigger"), dict):
                trig = rule["trigger"]
                if trig.get("ctrl") and trig.get("ch") and f"{trig['ctrl']}:{trig['ch']}" == key:
                    details.append(f"Reguła „{rule.get('title') or rule.get('id')}” wyzwalana tym wejściem zostanie usunięta")
    return details


def diff_change_items(old: dict | None, new: dict) -> list[dict]:
    """Structured, human-readable changes for the preview (Polish, old → new)."""
    if not isinstance(new, dict):
        return []
    maps: dict[str, dict[str, str]] = {"floors": {}, "areas": {}, "controllers": {}, "circuits": {}}
    for project in (old or {}, new):
        for coll in maps:
            items = project.get(coll) if isinstance(project.get(coll), list) else []
            for item in items:
                if isinstance(item, dict) and item.get("id"):
                    maps[coll][str(item["id"])] = str(item.get("name") or item["id"])

    items: list[dict] = []

    def add(collection: str, key: str, kind: str, label: str, details: list[str]) -> None:
        items.append({"collection": collection, "key": key, "kind": kind,
                      "label": label, "details": [d for d in details if d]})

    if old:
        if old.get("name") != new.get("name"):
            add("project", "name", "changed", "Projekt",
                [f"nazwa: {_format_value(old.get('name'), 'name', maps)} → {_format_value(new.get('name'), 'name', maps)}"])
        old_settings = old.get("settings") if isinstance(old.get("settings"), dict) else {}
        new_settings = new.get("settings") if isinstance(new.get("settings"), dict) else {}
        for key in ("esphomeMin", "timezone", "timing"):
            if old_settings.get(key) != new_settings.get(key):
                add("project", f"settings.{key}", "changed", "Ustawienia projektu",
                    [f"{_FIELD_LABELS.get(key, key)}: {_format_value(old_settings.get(key), key, maps)}"
                     f" → {_format_value(new_settings.get(key), key, maps)}"])

    for coll in _COLLECTIONS:
        old_items = []
        if old and isinstance(old.get(coll), list):
            old_items = old[coll]
        new_items = new.get(coll) if isinstance(new.get(coll), list) else []

        old_by_key: dict[str, dict] = {}
        for idx, item in enumerate(old_items):
            k = _entity_key(coll, item, idx)
            if k is not None and isinstance(item, dict):
                old_by_key[k] = item
        new_by_key: dict[str, dict] = {}
        for idx, item in enumerate(new_items):
            k = _entity_key(coll, item, idx)
            if k is not None and isinstance(item, dict) and k not in new_by_key:
                new_by_key[k] = item

        for idx, item in enumerate(new_items):
            if not isinstance(item, dict):
                continue
            k = _entity_key(coll, item, idx) or f"__idx{idx}"
            label = _entity_label(coll, item, maps)
            if not old or k not in old_by_key:
                brief_fields = [f for f in ("type", "kind", "ctrl", "out", "area", "node", "profile", "ch")
                                if item.get(f) not in (None, "")]
                details = []
                if brief_fields:
                    details.append(", ".join(
                        f"{_FIELD_LABELS.get(f, f)}: {_format_value(item.get(f), f, maps)}" for f in brief_fields))
                add(coll, k, "added", label, details)

        for idx, item in enumerate(old_items):
            if not isinstance(item, dict):
                continue
            k = _entity_key(coll, item, idx) or f"__idx{idx}"
            label = _entity_label(coll, item, maps)
            if k not in new_by_key:
                add(coll, k, "removed", label, _removed_impact(coll, item, old or {}))
                continue
            new_item = new_by_key[k]
            details = []
            label = _entity_label(coll, new_item, maps)
            for field in _ENTITY_FIELDS[coll]:
                if field == "id" or field in _DIFF_IGNORED_FIELDS:
                    continue
                if item.get(field) != new_item.get(field):
                    details.append(f"{_FIELD_LABELS.get(field, field)}: "
                                   f"{_format_value(item.get(field), field, maps)} → "
                                   f"{_format_value(new_item.get(field), field, maps)}")
            if details:
                add(coll, k, "changed", label, details)
    return items


def _diff_projects(old: dict | None, new: dict, items: list[dict] | None = None) -> list[str]:
    """Generate a readable Polish list of specific changes between projects."""
    if not old:
        return [f"Utworzono nowy projekt: {new.get('name', '?')} "
                f"({len(new.get('floors', [])) if isinstance(new.get('floors'), list) else 0} pięter, "
                f"{len(new.get('areas', [])) if isinstance(new.get('areas'), list) else 0} pokoi, "
                f"{len(new.get('controllers', [])) if isinstance(new.get('controllers'), list) else 0} sterowników, "
                f"{len(new.get('circuits', [])) if isinstance(new.get('circuits'), list) else 0} obwodów)"]

    if items is None:
        items = diff_change_items(old, new)
    lines: list[str] = []
    for item in items:
        if item["kind"] == "added":
            lines.append(f"+ Dodano: {item['label']}")
        elif item["kind"] == "removed":
            lines.append(f"- Usunięto: {item['label']}")
        else:
            lines.append(f"~ Zmieniono: {item['label']}")
        for detail in item.get("details", []):
            lines.append(f"  {detail}")
    if not lines:
        lines.append("Brak zmian względem obecnego projektu.")
    return lines


def _generate_summary(old: dict | None, new: dict, items: list[dict] | None = None) -> str:
    """Generate a human-readable summary of changes."""
    if not old:
        floors = len(new.get("floors", [])) if isinstance(new.get("floors"), list) else 0
        areas = len(new.get("areas", [])) if isinstance(new.get("areas"), list) else 0
        controllers = len(new.get("controllers", [])) if isinstance(new.get("controllers"), list) else 0
        circuits = len(new.get("circuits", [])) if isinstance(new.get("circuits"), list) else 0
        return f"Utworzono nowy projekt: {floors} pięter, {areas} pokoi, {controllers} sterowników, {circuits} obwodów."

    if items is None:
        items = diff_change_items(old, new)
    if not items:
        return "Projekt bez zmian."
    added = sum(1 for i in items if i["kind"] == "added")
    changed = sum(1 for i in items if i["kind"] == "changed")
    removed = sum(1 for i in items if i["kind"] == "removed")
    bits = []
    if added:
        bits.append(f"dodano {added}")
    if changed:
        bits.append(f"zmieniono {changed}")
    if removed:
        bits.append(f"usunięto {removed}")
    return f"Propozycja AI: {', '.join(bits)}."
