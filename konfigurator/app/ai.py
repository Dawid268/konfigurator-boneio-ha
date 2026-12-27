"""AI assistant for the boneIO configurator.

Supports multiple providers (Meta Muse Ember, OpenAI, Anthropic) and can:
- Generate projects from natural language descriptions (Polish)
- Edit existing projects based on instructions
- Analyze images and documents (where supported)

Security:
- API keys are never logged or sent to the browser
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
        "env_key": "KS_AI_KEY",
        "supports_images": True,
        "supports_documents": True,
    },
    "openai": {
        "name": "OpenAI",
        "base_url": "https://api.openai.com/v1",
        "model": "gpt-4o",
        "env_key": "OPENAI_API_KEY",
        "supports_images": True,
        "supports_documents": False,
    },
    "anthropic": {
        "name": "Anthropic",
        "base_url": "https://api.anthropic.com/v1",
        "model": "claude-sonnet-4-20250514",
        "env_key": "ANTHROPIC_API_KEY",
        "supports_images": True,
        "supports_documents": True,
    },
}

# System prompt for project generation
SYSTEM_PROMPT = """Jesteś asystentem do konfiguracji instalacji elektrycznej z boneIO.
Tworzysz i edytujesz projekty w formacie JSON na podstawie opisu użytkownika.

Struktura projektu:
{
  "name": "Nazwa domu",
  "floors": [{"id": "f1", "name": "Parter", "level": 0}],
  "areas": [{"id": "a1", "name": "Salon", "floor": "f1"}],
  "controllers": [{"id": "c1", "name": "Rozdzielnica R1", "node": "boneio-r1", "profile": "boneio-gen1-v07", "address": ""}],
  "circuits": [{"id": "cir1", "ctrl": "c1", "out": "out_01", "type": "light", "name": "Sufit", "area": "a1"}],
  "inputs": [{"ctrl": "c1", "ch": "in_01", "kind": "button", "name": "Przycisk 1", "single": "toggle:cir1"}],
  "settings": {"esphomeMin": "2024.11.0", "timezone": "Europe/Warsaw"}
}

Profile sterowników boneIO:
- boneio-gen1-v07: 32 wyjścia (out_01-out_32), 24 wejścia (in_01-in_24), pary rolet (1-16)
- boneio-gen1-v05: 32 wyjścia, 24 wejścia, starsze oprogramowanie
- boneio-8x10a-gen2: 8 wyjść przekaźnikowych 10A
- boneio-input24-gen2: 24 wejścia, bez wyjść

Typy obwodów: light (światło), switch (gniazdo/urządzenie), cover (roleta - wymaga 2 wyjść)
Typy wejść: button (przycisk), contact (kontaktron), unused (nieużywane)
Akcje przycisków: toggle:ID, on:ID, off:ID, cover_up:ID, cover_down:ID, scope:light:area:ID

Odpowiadaj TYLKO poprawnym JSON-em projektu (bez markdown, bez komentarzy).
Generuj krótkie, polskie nazwy obwodów (np. "Sufit", "Kinkiety", "Roleta").
ID-ki powinny być proste: f1, f2, a1, a2, c1, cir1, cir2 itd.
Node sterownika: małe litery, myślniki, np. boneio-r1, boneio-pietro."""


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


def get_ai_config(settings: dict) -> AIConfig:
    """Get AI configuration from project settings and environment."""
    ai = settings.get("ai", {})
    provider = ai.get("provider", "")
    
    if not provider or provider not in PROVIDERS:
        return AIConfig(provider="")
    
    prov = PROVIDERS[provider]
    # Try environment variable first, then fall back to settings
    api_key = os.environ.get(prov["env_key"]) or os.environ.get("KS_AI_KEY")
    
    return AIConfig(provider=provider, api_key=api_key)


async def generate_project(
    description: str,
    current_project: dict | None = None,
    config: AIConfig | None = None,
    image_data: bytes | None = None,
    image_mime: str = "image/jpeg",
) -> dict:
    """Generate or edit a project based on a natural language description.
    
    Returns: {"project": {...}, "summary": "..."} or {"error": "..."}
    """
    if not config or not config.available:
        return {"error": "Asystent AI nie jest skonfigurowany. Ustaw dostawcę i klucz API."}
    
    prov = config.config
    if not prov:
        return {"error": f"Nieznany dostawca: {config.provider}"}
    
    # Build the prompt
    if current_project:
        user_content = f"""Obecny projekt:
{json.dumps(current_project, ensure_ascii=False, indent=2)}

Instrukcja użytkownika: {description}

Zwróć zmodyfikowany projekt JSON."""
    else:
        user_content = f"""Utwórz projekt instalacji elektrycznej na podstawie opisu:

{description}

Zwróć kompletny projekt JSON."""
    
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
        
        # Validate the project structure
        validation = _validate_project(project)
        if validation:
            return {"error": f"Błąd walidacji: {validation}"}
        
        # Generate a summary of changes
        summary = _generate_summary(current_project, project)
        
        return {"project": project, "summary": summary}
        
    except aiohttp.ClientError as e:
        _LOG.error("AI request failed: %s", e)
        return {"error": f"Błąd połączenia z API: {e}"}
    except Exception as e:
        _LOG.error("AI error: %s", e)
        return {"error": f"Błąd: {e}"}


async def _call_meta(prov: dict, api_key: str, content: str, image_data: bytes | None, image_mime: str) -> str:
    """Call Meta's Muse Ember API."""
    import base64
    
    messages = []
    if image_data:
        img_b64 = base64.b64encode(image_data).decode()
        messages.append({
            "role": "user",
            "content": [
                {"type": "image", "source": {"type": "base64", "media_type": image_mime, "data": img_b64}},
                {"type": "text", "text": content}
            ]
        })
    else:
        messages.append({"role": "user", "content": content})
    
    async with aiohttp.ClientSession() as session:
        async with session.post(
            f"{prov['base_url']}/responses",
            headers={
                "Authorization": f"Bearer {api_key}",
                "Content-Type": "application/json",
            },
            json={
                "model": prov["model"],
                "system": SYSTEM_PROMPT,
                "input": messages,
                "reasoning": {"effort": "medium"},  # Balance speed and quality
            },
            timeout=aiohttp.ClientTimeout(total=120),
        ) as r:
            if r.status != 200:
                text = await r.text()
                raise aiohttp.ClientResponseError(r.request_info, r.history, status=r.status, message=text[:200])
            data = await r.json()
            # Extract text from response
            output = data.get("output", [])
            for item in output:
                if item.get("type") == "message":
                    for block in item.get("content", []):
                        if block.get("type") == "text":
                            return block.get("text", "")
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
    # Try to find JSON in the response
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
    
    # Validate circuits
    for cir in project.get("circuits", []):
        if not cir.get("id"):
            return "Obwód bez ID"
        if not cir.get("ctrl"):
            return f"Obwód {cir.get('name', '?')} bez sterownika"
        if not cir.get("out"):
            return f"Obwód {cir.get('name', '?')} bez wyjścia"
    
    return None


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
