"""AI assistant for the boneIO configurator.

Supports multiple AI providers (Meta Muse, OpenAI-compatible, Anthropic) to generate
and modify projects from Polish descriptions, photos, and documents.

Security:
- API keys stay on the server, never sent to the browser or to the model
- All AI output is validated against the project model before applying
- AI cannot deploy, flash, or modify files directly - only suggests changes
"""
from __future__ import annotations

import base64
import json
import logging
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import aiohttp

_LOG = logging.getLogger("konfigurator.ai")

# Project schema for AI context - Polish version for better understanding
PROJECT_SCHEMA_PL = """
Schemat projektu konfiguratora boneIO (JSON):

{
  "name": "Nazwa domu",
  "floors": [{"id": "parter", "name": "Parter", "level": 0}],
  "areas": [{"id": "salon", "name": "Salon", "floor": "parter"}],  // pokoje
  "controllers": [{
    "id": "r1", "node": "boneio-r1", "name": "Rozdzielnica R1",
    "profile": "boneio-gen1-v07",  // profil płyty boneIO
    "area": "rozdzielnia", "web": true, "address": "",
    "pairs": {13: "cover", 14: "cover"}  // pary wyjść w trybie rolety (1-16)
  }],
  "circuits": [{
    "id": "r1_o01", "ctrl": "r1", "type": "light",  // light|switch|cover
    "out": "out_01", "name": "Sufit", "area": "salon",
    "labels": ["oświetlenie"], "fuse": "F11",
    // tylko dla cover:
    "out2": "out_02", "open_s": 20, "close_s": 20
  }],
  "inputs": [{
    "ctrl": "r1", "ch": "in_01", "kind": "button",  // button|contact|unused
    "name": "Salon przy drzwiach", "area": "salon",
    "mode": "local",  // local|ha_first
    "toHA": true,
    "single": "toggle:r1_o01",  // akcja na kliknięcie
    "double": "toggle:r1_o02",  // akcja na podwójne kliknięcie
    "hold": "scope:light:area:salon"  // akcja na przytrzymanie
  }]
}

Akcje przycisków:
- "toggle:ID_OBWODU" - przełącz światło/gniazdo
- "cover_up:ID" / "cover_down:ID" - otwórz/zamknij roletę
- "cover_up_hold:ID" / "cover_down_hold:ID" - roleta działa póki trzymasz
- "scope:light:area:ID_POKOJU" - zgaś wszystkie światła w pokoju
- "scope:light:floor:ID_PIETRA" - zgaś wszystkie światła na piętrze
- "scope:light:all:" - zgaś wszystko w domu
- "ha" - tylko zdarzenie do Home Assistant
- "" - nic

Profile płyt boneIO:
- boneio-gen1-v07: 32x10 v0.7 (32 wyjścia przekaźnikowe, 32 wejścia, pary 1-16 na rolety)
- boneio-gen1-v05: 32x10 v0.5-0.6
- boneio-8x10a-gen2: 8x10A Gen2 (8 wyjść, 24 wejścia)
- boneio-input24-gen2: Input24 Gen2 (tylko 24 wejścia)
- generic-esp32: dowolne ESP32 (własne piny GPIO)

Zasady:
1. Każda roleta zajmuje 2 wyjścia (góra+dół) i zwykle 2 przyciski
2. Nazwy obwodów bez pokoju - pokój jest osobnym polem (w HA będzie "Salon · Sufit")
3. ID-ki małymi literami bez polskich znaków, z podkreślnikami
4. Domyślnie przycisk: klik=światło, 2×klik=drugie światło, przytrzymanie=zgaś pokój
5. Na płytach gen1 pary wyjść 25-32 (pary 13-16) najlepsze na rolety
"""

SYSTEM_PROMPT_PL = f"""Jesteś asystentem konfiguratora instalacji elektrycznej boneIO.
Użytkownik opisuje swój dom po polsku - pokoje, światła, rolety, przyciski.
Na podstawie opisu generujesz lub modyfikujesz projekt w formacie JSON.

{PROJECT_SCHEMA_PL}

WAŻNE:
- Odpowiadaj TYLKO poprawnym JSON-em projektu (bez markdown, bez komentarzy)
- Jeśli modyfikujesz istniejący projekt, zachowaj wszystkie niezmienione elementy
- Dobieraj sterowniki automatycznie na podstawie liczby obwodów i wejść
- Nazwy po polsku, ID-ki bez polskich znaków
- Każdy przycisk w pokoju domyślnie steruje pierwszym światłem w tym pokoju
- Nie zmieniaj kluczy API ani ustawień technicznych, jeśli już istnieją
"""


@dataclass
class AIConfig:
    """AI provider configuration."""
    provider: str = "meta"  # meta, openai, anthropic
    api_key: str = ""
    model: str = ""
    base_url: str = ""
    max_tokens: int = 8192
    temperature: float = 0.3

    @classmethod
    def from_dict(cls, d: dict) -> "AIConfig":
        return cls(
            provider=d.get("provider", "meta"),
            api_key=d.get("api_key", ""),
            model=d.get("model", ""),
            base_url=d.get("base_url", ""),
            max_tokens=d.get("max_tokens", 8192),
            temperature=d.get("temperature", 0.3),
        )

    def to_safe_dict(self) -> dict:
        """Return config without the API key (for sending to browser)."""
        return {
            "provider": self.provider,
            "model": self.model or self.default_model,
            "base_url": self.base_url or self.default_base_url,
            "has_key": bool(self.api_key),
        }

    @property
    def default_model(self) -> str:
        return {
            "meta": "muse-ember-1.1",
            "openai": "gpt-4o",
            "anthropic": "claude-sonnet-4-20250514",
        }.get(self.provider, "muse-ember-1.1")

    @property
    def default_base_url(self) -> str:
        return {
            "meta": "https://api.meta.ai/v1",
            "openai": "https://api.openai.com/v1",
            "anthropic": "https://api.anthropic.com",
        }.get(self.provider, "https://api.meta.ai/v1")


class AIAssistant:
    """AI assistant for generating and modifying boneIO projects."""

    def __init__(self, config: AIConfig):
        self.config = config

    @property
    def available(self) -> bool:
        return bool(self.config.api_key)

    async def generate_project(
        self,
        description: str,
        current_project: dict | None = None,
        images: list[bytes] | None = None,
    ) -> dict:
        """Generate or modify a project based on a Polish description.
        
        Args:
            description: User's description in Polish
            current_project: Existing project to modify (or None for new)
            images: Optional list of images (e.g., wiring diagrams, floor plans)
        
        Returns:
            Generated/modified project dict
        
        Raises:
            AIError: On API or validation errors
        """
        if not self.available:
            raise AIError("Brak klucza API — skonfiguruj asystenta AI w ustawieniach")

        messages = self._build_messages(description, current_project, images)
        
        try:
            response = await self._call_api(messages)
            project = self._parse_response(response)
            self._validate_project(project)
            return project
        except aiohttp.ClientError as e:
            raise AIError(f"Błąd połączenia z API: {e}") from e

    async def suggest_improvements(self, project: dict) -> list[dict]:
        """Suggest improvements for an existing project.
        
        Returns list of suggestions: [{"title": "...", "description": "...", "action": {...}}]
        """
        if not self.available:
            return []

        prompt = f"""Przeanalizuj ten projekt instalacji boneIO i zasugeruj ulepszenia.
Skup się na:
- Brakujących połączeniach przycisków
- Optymalizacji przydziału wyjść
- Typowych wzorcach automatyzacji

Projekt:
{json.dumps(project, ensure_ascii=False, indent=2)}

Odpowiedz JSON-em z listą sugestii:
[{{"title": "Tytuł", "description": "Opis", "priority": "high|medium|low"}}]
"""
        messages = [
            {"role": "system", "content": "Jesteś ekspertem od instalacji elektrycznych boneIO. Odpowiadaj po polsku, tylko JSON."},
            {"role": "user", "content": prompt},
        ]
        
        try:
            response = await self._call_api(messages)
            return json.loads(self._extract_json(response))
        except Exception as e:
            _LOG.warning("AI suggestions failed: %s", e)
            return []

    def _build_messages(
        self,
        description: str,
        current_project: dict | None,
        images: list[bytes] | None,
    ) -> list[dict]:
        """Build the message list for the AI API."""
        messages = [{"role": "system", "content": SYSTEM_PROMPT_PL}]
        
        user_content: list[dict[str, Any]] = []
        
        # Add images if provided (for providers that support vision)
        if images and self.config.provider in ("meta", "openai", "anthropic"):
            for img in images[:4]:  # Limit to 4 images
                user_content.append({
                    "type": "image_url",
                    "image_url": {
                        "url": f"data:image/jpeg;base64,{base64.b64encode(img).decode()}",
                    },
                })
        
        # Build the text prompt
        text_parts = []
        if current_project:
            # Remove sensitive data before sending
            safe_project = {k: v for k, v in current_project.items() if k != "keys"}
            text_parts.append(f"Obecny projekt (zmodyfikuj go zgodnie z opisem):\n{json.dumps(safe_project, ensure_ascii=False, indent=2)}\n")
        
        text_parts.append(f"Opis użytkownika:\n{description}")
        
        if current_project:
            text_parts.append("\nZachowaj istniejące elementy, które nie są wymienione w opisie. Zwróć cały projekt.")
        else:
            text_parts.append("\nWygeneruj kompletny projekt na podstawie opisu.")
        
        user_content.append({"type": "text", "text": "\n\n".join(text_parts)})
        
        # For text-only messages, simplify the format
        if len(user_content) == 1 and user_content[0]["type"] == "text":
            messages.append({"role": "user", "content": user_content[0]["text"]})
        else:
            messages.append({"role": "user", "content": user_content})
        
        return messages

    async def _call_api(self, messages: list[dict]) -> str:
        """Call the AI API and return the response text."""
        cfg = self.config
        base_url = cfg.base_url or cfg.default_base_url
        model = cfg.model or cfg.default_model
        
        headers = {"Content-Type": "application/json"}
        
        if cfg.provider == "anthropic":
            headers["x-api-key"] = cfg.api_key
            headers["anthropic-version"] = "2023-06-01"
            url = f"{base_url}/v1/messages"
            body = {
                "model": model,
                "max_tokens": cfg.max_tokens,
                "temperature": cfg.temperature,
                "system": messages[0]["content"] if messages and messages[0]["role"] == "system" else "",
                "messages": [m for m in messages if m["role"] != "system"],
            }
        else:
            # OpenAI-compatible (Meta, OpenAI)
            headers["Authorization"] = f"Bearer {cfg.api_key}"
            if cfg.provider == "meta":
                url = f"{base_url}/responses"
                body = {
                    "model": model,
                    "input": messages,
                    "max_output_tokens": cfg.max_tokens,
                    "temperature": cfg.temperature,
                }
            else:
                url = f"{base_url}/chat/completions"
                body = {
                    "model": model,
                    "messages": messages,
                    "max_tokens": cfg.max_tokens,
                    "temperature": cfg.temperature,
                }
        
        async with aiohttp.ClientSession() as session:
            async with session.post(url, headers=headers, json=body, timeout=aiohttp.ClientTimeout(total=120)) as r:
                text = await r.text()
                if r.status >= 400:
                    raise AIError(f"API zwróciło błąd {r.status}: {text[:500]}")
                data = json.loads(text)
        
        # Extract text from response based on provider format
        if cfg.provider == "anthropic":
            return data.get("content", [{}])[0].get("text", "")
        elif cfg.provider == "meta":
            # Meta Responses API format
            for item in data.get("output", []):
                if item.get("type") == "message":
                    for content in item.get("content", []):
                        if content.get("type") == "output_text":
                            return content.get("text", "")
            return ""
        else:
            # OpenAI format
            return data.get("choices", [{}])[0].get("message", {}).get("content", "")

    def _extract_json(self, text: str) -> str:
        """Extract JSON from AI response (may be wrapped in markdown)."""
        # Try to find JSON in code blocks
        match = re.search(r"```(?:json)?\s*([\s\S]*?)```", text)
        if match:
            return match.group(1).strip()
        # Try to find raw JSON object
        match = re.search(r"\{[\s\S]*\}", text)
        if match:
            return match.group(0)
        return text.strip()

    def _parse_response(self, text: str) -> dict:
        """Parse the AI response as a project JSON."""
        json_text = self._extract_json(text)
        try:
            return json.loads(json_text)
        except json.JSONDecodeError as e:
            raise AIError(f"AI nie zwróciło poprawnego JSON-a: {e}") from e

    def _validate_project(self, project: dict) -> None:
        """Validate the generated project structure."""
        required = ["floors", "areas", "controllers", "circuits", "inputs"]
        missing = [k for k in required if k not in project]
        if missing:
            raise AIError(f"Projekt nie zawiera wymaganych pól: {', '.join(missing)}")
        
        if not isinstance(project.get("controllers"), list):
            raise AIError("'controllers' musi być listą")
        
        for ctrl in project.get("controllers", []):
            if not ctrl.get("id") or not ctrl.get("node") or not ctrl.get("profile"):
                raise AIError(f"Sterownik bez wymaganych pól: {ctrl}")
        
        valid_profiles = {
            "boneio-gen1-v07", "boneio-gen1-v05", "boneio-8x10a-gen2",
            "boneio-input24-gen2", "generic-esp32",
        }
        for ctrl in project.get("controllers", []):
            if ctrl.get("profile") not in valid_profiles:
                raise AIError(f"Nieznany profil płyty: {ctrl.get('profile')}")


class AIError(Exception):
    """AI-related error."""
    pass


def load_ai_config(data_dir: Path) -> AIConfig:
    """Load AI config from the data directory."""
    config_file = data_dir / "ai_config.json"
    if config_file.exists():
        try:
            return AIConfig.from_dict(json.loads(config_file.read_text()))
        except Exception as e:
            _LOG.warning("Failed to load AI config: %s", e)
    return AIConfig()


def save_ai_config(data_dir: Path, config: AIConfig) -> None:
    """Save AI config to the data directory."""
    data_dir.mkdir(parents=True, exist_ok=True)
    config_file = data_dir / "ai_config.json"
    config_file.write_text(json.dumps({
        "provider": config.provider,
        "api_key": config.api_key,
        "model": config.model,
        "base_url": config.base_url,
        "max_tokens": config.max_tokens,
        "temperature": config.temperature,
    }, indent=2))
