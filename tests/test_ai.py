"""Tests for the AI assistant module."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "konfigurator"))

from app.ai import AIConfig, AIAssistant, AIError, load_ai_config, save_ai_config


def test_ai_config_defaults() -> None:
    cfg = AIConfig()
    assert cfg.provider == "meta"
    assert cfg.default_model == "muse-ember-1.1"
    assert cfg.default_base_url == "https://api.meta.ai/v1"
    assert not cfg.api_key


def test_ai_config_from_dict() -> None:
    cfg = AIConfig.from_dict({
        "provider": "openai",
        "api_key": "sk-test",
        "model": "gpt-4",
    })
    assert cfg.provider == "openai"
    assert cfg.api_key == "sk-test"
    assert cfg.model == "gpt-4"
    assert cfg.default_model == "gpt-4o"


def test_ai_config_safe_dict() -> None:
    cfg = AIConfig(provider="meta", api_key="secret-key", model="muse-ember-1.1")
    safe = cfg.to_safe_dict()
    assert "api_key" not in safe
    assert "secret" not in str(safe)
    assert safe["has_key"] is True
    assert safe["provider"] == "meta"


def test_ai_config_persistence(tmp_path: Path) -> None:
    cfg = AIConfig(provider="anthropic", api_key="test-key", model="claude-3")
    save_ai_config(tmp_path, cfg)
    
    loaded = load_ai_config(tmp_path)
    assert loaded.provider == "anthropic"
    assert loaded.api_key == "test-key"
    assert loaded.model == "claude-3"


def test_ai_config_load_missing(tmp_path: Path) -> None:
    cfg = load_ai_config(tmp_path)
    assert cfg.provider == "meta"
    assert not cfg.api_key


def test_ai_assistant_not_available_without_key() -> None:
    cfg = AIConfig()
    assistant = AIAssistant(cfg)
    assert not assistant.available


def test_ai_assistant_available_with_key() -> None:
    cfg = AIConfig(api_key="test-key")
    assistant = AIAssistant(cfg)
    assert assistant.available


def test_ai_assistant_validate_project() -> None:
    cfg = AIConfig(api_key="test-key")
    assistant = AIAssistant(cfg)
    
    # Valid project
    valid_project = {
        "name": "Test",
        "floors": [{"id": "parter", "name": "Parter"}],
        "areas": [{"id": "salon", "name": "Salon", "floor": "parter"}],
        "controllers": [{"id": "r1", "node": "boneio-r1", "profile": "boneio-gen1-v07"}],
        "circuits": [],
        "inputs": [],
    }
    assistant._validate_project(valid_project)  # Should not raise
    
    # Invalid project - missing required fields
    with pytest.raises(AIError, match="Projekt nie zawiera wymaganych pól"):
        assistant._validate_project({"name": "Bad"})
    
    # Invalid project - bad controller
    with pytest.raises(AIError, match="Sterownik bez wymaganych pól"):
        assistant._validate_project({
            **valid_project,
            "controllers": [{"id": "r1"}],
        })
    
    # Invalid project - unknown profile
    with pytest.raises(AIError, match="Nieznany profil płyty"):
        assistant._validate_project({
            **valid_project,
            "controllers": [{"id": "r1", "node": "test", "profile": "unknown-profile"}],
        })


def test_ai_extract_json() -> None:
    cfg = AIConfig(api_key="test-key")
    assistant = AIAssistant(cfg)
    
    # Plain JSON
    assert assistant._extract_json('{"key": "value"}') == '{"key": "value"}'
    
    # JSON in markdown code block
    text = '''Here is the project:
```json
{"name": "Dom"}
```
'''
    assert assistant._extract_json(text) == '{"name": "Dom"}'
    
    # JSON in code block without language
    text2 = '''```
{"floors": []}
```'''
    assert assistant._extract_json(text2) == '{"floors": []}'


def test_ai_parse_response() -> None:
    cfg = AIConfig(api_key="test-key")
    assistant = AIAssistant(cfg)
    
    # Valid JSON response
    result = assistant._parse_response('{"name": "Test", "floors": []}')
    assert result == {"name": "Test", "floors": []}
    
    # JSON in markdown
    result = assistant._parse_response('```json\n{"name": "Test"}\n```')
    assert result == {"name": "Test"}
    
    # Invalid JSON
    with pytest.raises(AIError, match="AI nie zwróciło poprawnego JSON-a"):
        assistant._parse_response("This is not JSON")


@pytest.mark.asyncio
async def test_ai_generate_requires_key() -> None:
    cfg = AIConfig()  # No API key
    assistant = AIAssistant(cfg)
    
    with pytest.raises(AIError, match="Brak klucza API"):
        await assistant.generate_project("Test description")
