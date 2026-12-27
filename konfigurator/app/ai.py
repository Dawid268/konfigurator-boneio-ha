"""AI assistant for the boneIO configurator.

Supports multiple providers (Meta Muse Ember, OpenAI, Anthropic) and can:
- Generate projects from natural language descriptions (Polish)
- Edit existing projects based on instructions
- Analyze images and documents (where supported)

Security:
- API keys are stored in environment variables or add-on options (never in project)
- Secrets (controller keys) are NEVER sent to AI providers
- Output is validated before being shown
- Changes require user confirmation before applying
"""
from __future__ import annotations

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
      "address": "",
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
- boneio-gen1-v07: 32 wyjścia (out_01-out_32), 24 wejścia (in_01-in_24), pary rolet (pairs: {13: "cover", ...})
- boneio-gen1-v05: jak v07, starszy firmware
- boneio-8x10a-gen2: 8 wyjść przekaźnikowych 10A (out_01-out_08), bez par rolet
- boneio-input24-gen2: tylko 24 wejścia, bez wyjść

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
6. Ustaw pairs na sterowniku gdy używasz par rolet (np. pairs: {13: "cover"} dla out_25+out_26)"""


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


def strip_secrets(project: dict) -> dict:
    """Remove all secrets and unnecessary data from project before sending to AI.
    
    Returns a minimal copy with only the data AI needs to understand the project.
    Removes: keys, haEntry, extraYaml, ha_device_id, address, and other sensitive/unnecessary fields.
    
    IMPORTANT: Preserves button actions (single/double/hold) since AI may modify them.
    """
    if not project:
        return project
    
    # Only include fields AI needs
    safe = {
        "schema": project.get("schema", 1),
        "name": project.get("name", ""),
        "floors": project.get("floors", []),
        "areas": project.get("areas", []),
        "settings": {
            "timing": project.get("settings", {}).get("timing"),
            "esphomeMin": project.get("settings", {}).get("esphomeMin"),
            "timezone": project.get("settings", {}).get("timezone"),
        },
    }
    
    # Strip controllers to essential fields only (no secrets: haEntry, extraYaml, address)
    if "controllers" in project:
        safe["controllers"] = [
            {
                "id": ctrl.get("id"),
                "name": ctrl.get("name"),
                "node": ctrl.get("node"),
                "profile": ctrl.get("profile"),
                "area": ctrl.get("area"),
                "pairs": ctrl.get("pairs"),
                "web": ctrl.get("web"),
            }
            for ctrl in project["controllers"]
        ]
    
    # Strip circuits to essential fields (no secrets: ha_device_id)
    if "circuits" in project:
        safe["circuits"] = [
            {
                "id": c.get("id"),
                "name": c.get("name"),
                "type": c.get("type"),
                "ctrl": c.get("ctrl"),
                "out": c.get("out"),
                "out2": c.get("out2"),
                "area": c.get("area"),
                "labels": c.get("labels"),
                "fuse": c.get("fuse"),
                "open_s": c.get("open_s"),
                "close_s": c.get("close_s"),
                "deviceClass": c.get("deviceClass"),
                "restore": c.get("restore"),
            }
            for c in project["circuits"]
        ]
    
    # Strip inputs - INCLUDE button actions (single/double/hold) but NOT ha_device_id
    if "inputs" in project:
        safe["inputs"] = [
            {
                "id": inp.get("id"),
                "ch": inp.get("ch"),
                "ctrl": inp.get("ctrl"),
                "name": inp.get("name"),
                "kind": inp.get("kind"),
                "area": inp.get("area"),
                "mode": inp.get("mode"),
                "toHA": inp.get("toHA"),
                "single": inp.get("single"),
                "double": inp.get("double"),
                "hold": inp.get("hold"),
                "deviceClass": inp.get("deviceClass"),
            }
            for inp in project["inputs"]
        ]
    
    # Include ruleIR if present
    if "ruleIR" in project:
        safe["ruleIR"] = project["ruleIR"]
    
    return safe


def restore_secrets(new_project: dict, old_project: dict | None) -> dict:
    """Restore secrets and sensitive fields from old project to new project.
    
    Restores:
    - 'keys' dict (API keys)
    - haEntry, extraYaml, address for matching controllers
    - ha_device_id for matching circuits and inputs
    
    This ensures AI edits don't lose data that was stripped before sending.
    """
    if not old_project:
        return new_project
    
    # Restore keys
    if "keys" in old_project:
        new_project["keys"] = old_project["keys"]
    
    # Restore controller secrets (haEntry, extraYaml, address)
    if "controllers" in new_project and "controllers" in old_project:
        old_by_id = {c.get("id"): c for c in old_project.get("controllers", []) if c.get("id")}
        old_by_node = {c.get("node"): c for c in old_project.get("controllers", []) if c.get("node")}
        for ctrl in new_project["controllers"]:
            # Try to match by id first, then by node
            old_ctrl = old_by_id.get(ctrl.get("id"))
            if not old_ctrl and ctrl.get("node"):
                old_ctrl = old_by_node.get(ctrl["node"])
            if old_ctrl:
                # Restore sensitive/stripped fields
                if "haEntry" in old_ctrl:
                    ctrl["haEntry"] = old_ctrl["haEntry"]
                if "extraYaml" in old_ctrl:
                    ctrl["extraYaml"] = old_ctrl["extraYaml"]
                if "address" in old_ctrl:
                    ctrl["address"] = old_ctrl["address"]
    
    # Restore circuit ha_device_id
    if "circuits" in new_project and "circuits" in old_project:
        old_by_id = {c.get("id"): c for c in old_project.get("circuits", []) if c.get("id")}
        for circuit in new_project["circuits"]:
            old_circuit = old_by_id.get(circuit.get("id"))
            if old_circuit and "ha_device_id" in old_circuit:
                circuit["ha_device_id"] = old_circuit["ha_device_id"]
    
    # Restore input ha_device_id
    if "inputs" in new_project and "inputs" in old_project:
        old_by_key = {f"{i.get('ctrl')}:{i.get('ch')}": i for i in old_project.get("inputs", [])}
        for inp in new_project["inputs"]:
            key = f"{inp.get('ctrl')}:{inp.get('ch')}"
            old_inp = old_by_key.get(key)
            if old_inp and "ha_device_id" in old_inp:
                inp["ha_device_id"] = old_inp["ha_device_id"]
    
    return new_project


async def generate_project(
    description: str,
    current_project: dict | None = None,
    config: AIConfig | None = None,
    image_data: bytes | None = None,
    image_mime: str = "image/jpeg",
) -> dict:
    """Generate or edit a project based on a natural language description.
    
    Security: Never sends secrets (keys) to AI providers.
    
    Returns: {"project": {...}, "summary": "...", "changes": [...]} or {"error": "..."}
    """
    if not config or not config.available:
        return {"error": "Asystent AI nie jest skonfigurowany. Ustaw dostawcę i klucz API w opcjach dodatku lub zmiennej środowiskowej."}
    
    prov = config.config
    if not prov:
        return {"error": f"Nieznany dostawca: {config.provider}"}
    
    # SECURITY: Strip secrets before sending to AI
    safe_project = strip_secrets(current_project) if current_project else None
    
    # Build the prompt
    if safe_project:
        user_content = f"""Obecny projekt (bez kluczy API):
{json.dumps(safe_project, ensure_ascii=False, indent=2)}

Instrukcja użytkownika: {description}

Zwróć zmodyfikowany projekt JSON z wszystkimi polami."""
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
        
        # Parse and validate the response
        project = _parse_project_json(result)
        if "error" in project:
            return project
        
        # Normalize the project structure
        project = _normalize_project(project)
        
        # Validate the project structure
        validation = _validate_project(project)
        if validation:
            return {"error": f"Błąd walidacji: {validation}"}
        
        # SECURITY: Restore secrets from original project
        project = restore_secrets(project, current_project)
        
        # Generate a detailed summary of changes
        changes = _diff_projects(current_project, project)
        summary = _generate_summary(current_project, project)
        
        return {"project": project, "summary": summary, "changes": changes}
        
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
        return json.loads(text)
    except json.JSONDecodeError as e:
        return {"error": f"Nie udało się sparsować odpowiedzi AI jako JSON: {e}"}


def _normalize_project(project: dict) -> dict:
    """Normalize project structure to match expected schema."""
    # Ensure all required fields exist
    project.setdefault("schema", 1)
    project.setdefault("name", "Nowy dom")
    project.setdefault("settings", {})
    project["settings"].setdefault("esphomeMin", "2026.11.0")
    project["settings"].setdefault("timezone", "Europe/Warsaw")
    project["settings"].setdefault("timing", {"click": 0.4, "gap": 0.3, "hold": 0.7})
    
    project.setdefault("floors", [])
    project.setdefault("areas", [])
    project.setdefault("controllers", [])
    project.setdefault("circuits", [])
    project.setdefault("inputs", [])
    project.setdefault("ruleIR", [])
    project.setdefault("workspace", None)
    project.setdefault("keys", {})
    
    # Normalize controllers
    for ctrl in project.get("controllers", []):
        ctrl.setdefault("web", True)
        ctrl.setdefault("address", "")
        ctrl.setdefault("area", "")
        ctrl.setdefault("pairs", {})
    
    # Normalize circuits
    for cir in project.get("circuits", []):
        cir.setdefault("labels", [])
        cir.setdefault("fuse", "")
        if cir.get("type") == "cover":
            cir.setdefault("open_s", 20)
            cir.setdefault("close_s", 20)
    
    # Normalize inputs
    for inp in project.get("inputs", []):
        inp.setdefault("mode", "local")
        inp.setdefault("toHA", True)
        if inp.get("kind") == "button":
            inp.setdefault("single", "")
            inp.setdefault("double", "")
            inp.setdefault("hold", "")
    
    return project


def _validate_project(project: dict) -> str | None:
    """Validate project structure. Returns error message or None if valid."""
    if not isinstance(project, dict):
        return "Projekt musi być obiektem"
    
    required = ["name", "floors", "areas", "controllers", "circuits", "inputs"]
    for field in required:
        if field not in project:
            return f"Brak wymaganego pola: {field}"
        if not isinstance(project[field], list) and field != "name":
            return f"Pole {field} musi być listą"
    
    # Validate controllers
    for ctrl in project.get("controllers", []):
        if not ctrl.get("id"):
            return "Sterownik bez ID"
        if not ctrl.get("node"):
            return f"Sterownik {ctrl.get('name', '?')} bez węzła (node)"
        if not re.match(r"^[a-z0-9][a-z0-9-]*$", ctrl["node"]):
            return f"Nieprawidłowa nazwa węzła: {ctrl['node']}"
        if not ctrl.get("profile"):
            return f"Sterownik {ctrl.get('name', '?')} bez profilu"
    
    # Validate circuits
    ctrl_ids = {c["id"] for c in project.get("controllers", [])}
    for cir in project.get("circuits", []):
        if not cir.get("id"):
            return "Obwód bez ID"
        if not cir.get("ctrl"):
            return f"Obwód {cir.get('name', '?')} bez sterownika"
        if cir["ctrl"] not in ctrl_ids:
            return f"Obwód {cir.get('name', '?')} ma nieistniejący sterownik: {cir['ctrl']}"
        if not cir.get("out"):
            return f"Obwód {cir.get('name', '?')} bez wyjścia"
        if cir.get("type") == "cover" and not cir.get("out2"):
            return f"Roleta {cir.get('name', '?')} bez drugiego wyjścia (out2)"
    
    # Validate inputs
    for inp in project.get("inputs", []):
        if not inp.get("ctrl"):
            return f"Wejście {inp.get('name', '?')} bez sterownika"
        if inp["ctrl"] not in ctrl_ids:
            return f"Wejście {inp.get('name', '?')} ma nieistniejący sterownik: {inp['ctrl']}"
        if not inp.get("ch"):
            return f"Wejście {inp.get('name', '?')} bez kanału (ch)"
    
    return None


def _diff_projects(old: dict | None, new: dict) -> list[str]:
    """Generate list of specific changes between projects."""
    changes = []
    
    if not old:
        changes.append(f"Utworzono nowy projekt: {new.get('name', '?')}")
        return changes
    
    # Name change
    if old.get("name") != new.get("name"):
        changes.append(f"Zmieniono nazwę: {old.get('name')} → {new.get('name')}")
    
    # Floors
    old_floors = {f["id"]: f for f in old.get("floors", [])}
    new_floors = {f["id"]: f for f in new.get("floors", [])}
    for fid in set(new_floors) - set(old_floors):
        changes.append(f"+ Piętro: {new_floors[fid].get('name')}")
    for fid in set(old_floors) - set(new_floors):
        changes.append(f"- Piętro: {old_floors[fid].get('name')}")
    
    # Areas
    old_areas = {a["id"]: a for a in old.get("areas", [])}
    new_areas = {a["id"]: a for a in new.get("areas", [])}
    for aid in set(new_areas) - set(old_areas):
        changes.append(f"+ Pokój: {new_areas[aid].get('name')}")
    for aid in set(old_areas) - set(new_areas):
        changes.append(f"- Pokój: {old_areas[aid].get('name')}")
    
    # Controllers
    old_ctrls = {c["id"]: c for c in old.get("controllers", [])}
    new_ctrls = {c["id"]: c for c in new.get("controllers", [])}
    for cid in set(new_ctrls) - set(old_ctrls):
        changes.append(f"+ Sterownik: {new_ctrls[cid].get('name')}")
    for cid in set(old_ctrls) - set(new_ctrls):
        changes.append(f"- Sterownik: {old_ctrls[cid].get('name')}")
    
    # Circuits
    old_circs = {c["id"]: c for c in old.get("circuits", [])}
    new_circs = {c["id"]: c for c in new.get("circuits", [])}
    for cid in set(new_circs) - set(old_circs):
        changes.append(f"+ Obwód: {new_circs[cid].get('name')}")
    for cid in set(old_circs) - set(new_circs):
        changes.append(f"- Obwód: {old_circs[cid].get('name')}")
    
    # Inputs
    old_inputs = {f"{i['ctrl']}:{i['ch']}": i for i in old.get("inputs", [])}
    new_inputs = {f"{i['ctrl']}:{i['ch']}": i for i in new.get("inputs", [])}
    for iid in set(new_inputs) - set(old_inputs):
        changes.append(f"+ Wejście: {new_inputs[iid].get('name')}")
    for iid in set(old_inputs) - set(new_inputs):
        changes.append(f"- Wejście: {old_inputs[iid].get('name')}")
    
    if not changes:
        changes.append("Brak widocznych zmian w strukturze")
    
    return changes


def _generate_summary(old: dict | None, new: dict) -> str:
    """Generate a human-readable summary of changes."""
    if not old:
        floors = len(new.get("floors", []))
        areas = len(new.get("areas", []))
        controllers = len(new.get("controllers", []))
        circuits = len(new.get("circuits", []))
        return f"Utworzono nowy projekt: {floors} pięter, {areas} pokoi, {controllers} sterowników, {circuits} obwodów."
    
    changes = []
    
    # Compare counts
    old_areas = len(old.get("areas", []))
    new_areas = len(new.get("areas", []))
    if new_areas != old_areas:
        changes.append(f"pokoje: {old_areas} → {new_areas}")
    
    old_circuits = len(old.get("circuits", []))
    new_circuits = len(new.get("circuits", []))
    if new_circuits != old_circuits:
        changes.append(f"obwody: {old_circuits} → {new_circuits}")
    
    old_controllers = len(old.get("controllers", []))
    new_controllers = len(new.get("controllers", []))
    if new_controllers != old_controllers:
        changes.append(f"sterowniki: {old_controllers} → {new_controllers}")
    
    if changes:
        return f"Zmodyfikowano projekt: {', '.join(changes)}."
    return "Zaktualizowano projekt bez zmian w liczbie elementów."
