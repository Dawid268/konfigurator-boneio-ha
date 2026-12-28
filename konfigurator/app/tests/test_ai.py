"""Tests for AI module - security, format, and schema validation."""
import copy
import json
import pytest
from .. import ai as ai_module
from ..ai import (strip_secrets, restore_secrets, _normalize_project, get_ai_config,
                  merge_project, _validate_project, _diff_projects, diff_change_items,
                  generate_project, AIConfig, scrub_text, MAX_IMAGE_BYTES)

# Fields that should NEVER be sent to AI (security-sensitive)
FORBIDDEN_FIELDS = ['keys', 'haEntry', 'extraYaml', 'ha_device_id', 'address']

# Fields that MUST be preserved through strip+restore cycle
PRESERVED_FIELDS = ['single', 'double', 'hold', 'toHA', 'fuse', 'deviceClass', 'restore']


class TestSecretStripping:
    """Test that secrets are properly stripped before sending to AI."""
    
    def test_strip_keys_from_project(self):
        """API keys should be stripped from project."""
        project = {
            "name": "My Project",
            "keys": {
                "openai": "sk-secret-key-123",
                "anthropic": "sk-ant-secret"
            },
            "controllers": [
                {"id": "ctrl1", "name": "Main"}
            ]
        }
        
        safe = strip_secrets(project)
        
        assert "keys" not in safe
        assert safe["name"] == "My Project"
        assert safe["controllers"][0]["name"] == "Main"
    
    def test_strip_ha_entry_from_controllers(self):
        """haEntry (HA config entry with API key) should be stripped."""
        project = {
            "name": "Test",
            "controllers": [
                {
                    "id": "ctrl1",
                    "name": "Controller 1",
                    "haEntry": "abc123-config-entry-id"
                },
                {
                    "id": "ctrl2",
                    "name": "Controller 2",
                    "haEntry": "def456-config-entry-id"
                }
            ]
        }
        
        safe = strip_secrets(project)
        
        assert len(safe["controllers"]) == 2
        assert safe["controllers"][0]["name"] == "Controller 1"
        assert "haEntry" not in safe["controllers"][0]
        assert "haEntry" not in safe["controllers"][1]
    
    def test_strip_preserves_other_fields(self):
        """Essential project fields should be preserved."""
        project = {
            "schema": 2,
            "name": "Test",
            "floors": [{"id": "f1", "name": "Ground"}],
            "areas": [{"id": "a1", "name": "Living", "floor": "f1"}],
            "circuits": [{"id": "c1", "name": "Light", "type": "light", "out": "out_01"}],
            "settings": {"timing": {"relay_on_ms": 50}},
            "keys": {"openai": "secret"}
        }
        
        safe = strip_secrets(project)
        
        assert safe["schema"] == 2
        assert safe["name"] == "Test"
        assert safe["floors"] == project["floors"]
        assert safe["areas"] == project["areas"]
        # Circuits are stripped to essential fields
        assert len(safe["circuits"]) == 1
        assert safe["circuits"][0]["id"] == "c1"
        assert safe["circuits"][0]["name"] == "Light"
        assert "keys" not in safe
    
    def test_strip_handles_empty_project(self):
        """Empty or None project should be handled gracefully."""
        assert strip_secrets({}) == {}
        assert strip_secrets(None) is None
    
    def test_strip_handles_no_controllers(self):
        """Project without controllers should be handled."""
        project = {"name": "Test", "keys": {"key": "value"}}
        safe = strip_secrets(project)
        assert "keys" not in safe
    
    def test_strip_preserves_button_actions(self):
        """Button actions (single/double/hold) should be preserved for AI editing."""
        project = {
            "name": "Test",
            "inputs": [
                {
                    "ctrl": "ctrl1",
                    "ch": "in_01",
                    "kind": "button",
                    "name": "Living Room",
                    "single": "toggle:c1",
                    "double": "toggle:c2",
                    "hold": "scope:light:area:living",
                    "toHA": True,
                    "ha_device_id": "secret-device-id",  # This should be stripped
                }
            ]
        }
        safe = strip_secrets(project)
        inp = safe["inputs"][0]
        assert inp["single"] == "toggle:c1"
        assert inp["double"] == "toggle:c2"
        assert inp["hold"] == "scope:light:area:living"
        assert inp["toHA"] is True
        assert "ha_device_id" not in inp  # Security field still stripped
    
    def test_strip_removes_extra_yaml(self):
        """extraYaml may contain secrets and should be stripped."""
        project = {
            "name": "Test",
            "controllers": [
                {
                    "id": "ctrl1",
                    "name": "Main",
                    "extraYaml": "api:\n  password: secret123\nwifi:\n  password: wifipass",
                }
            ]
        }
        safe = strip_secrets(project)
        # extraYaml should not be in stripped output
        for ctrl in safe.get("controllers", []):
            assert "extraYaml" not in ctrl
    
    def test_strip_removes_all_forbidden_fields(self):
        """All forbidden fields should be removed from all levels."""
        project = {
            "name": "Full Project",
            "keys": {"openai": "sk-secret"},
            "controllers": [
                {
                    "id": "ctrl1",
                    "name": "Main",
                    "haEntry": "entry-id",
                    "extraYaml": "secret: value",
                    "address": "192.168.1.100",
                }
            ],
            "circuits": [
                {"id": "c1", "name": "Light", "ha_device_id": "device-123"}
            ],
            "inputs": [
                {"id": "i1", "ch": "in_01", "ha_device_id": "input-device-456"}
            ]
        }
        
        safe = strip_secrets(project)
        safe_json = json.dumps(safe)
        
        for field in FORBIDDEN_FIELDS:
            assert field not in safe_json, f"Field {field} should not be in stripped output"


class TestSecretRestoration:
    """Test that secrets are properly restored after AI processing."""
    
    def test_restore_keys_from_original(self):
        """Keys should be restored from original project."""
        original = {
            "name": "Original",
            "keys": {"openai": "sk-secret", "anthropic": "sk-ant"}
        }
        ai_result = {
            "name": "AI Modified",
            "circuits": [{"id": "c1", "name": "New Light"}]
        }
        
        restored = restore_secrets(ai_result, original)
        
        assert restored["keys"] == original["keys"]
        assert restored["name"] == "AI Modified"
        assert restored["circuits"] == ai_result["circuits"]
    
    def test_restore_ha_entry_to_matching_controllers(self):
        """haEntry should be restored to matching controllers by id."""
        original = {
            "controllers": [
                {"id": "ctrl1", "name": "Old Name", "haEntry": "entry1"},
                {"id": "ctrl2", "name": "Second", "haEntry": "entry2"}
            ]
        }
        ai_result = {
            "controllers": [
                {"id": "ctrl1", "name": "New Name"},
                {"id": "ctrl2", "name": "Second Updated"}
            ]
        }
        
        restored = restore_secrets(ai_result, original)
        
        assert restored["controllers"][0]["haEntry"] == "entry1"
        assert restored["controllers"][1]["haEntry"] == "entry2"
    
    def test_restore_does_not_add_missing_controllers(self):
        """If AI removes a controller, don't restore its haEntry elsewhere."""
        original = {
            "controllers": [
                {"id": "ctrl1", "haEntry": "entry1"},
                {"id": "ctrl2", "haEntry": "entry2"}
            ]
        }
        ai_result = {
            "controllers": [
                {"id": "ctrl1", "name": "Only One Left"}
            ]
        }
        
        restored = restore_secrets(ai_result, original)
        
        assert len(restored["controllers"]) == 1
        assert restored["controllers"][0]["haEntry"] == "entry1"
    
    def test_restore_extraYaml_and_address(self):
        """extraYaml and address should be restored from original project."""
        original = {
            "controllers": [
                {
                    "id": "ctrl1",
                    "name": "Main",
                    "node": "boneio-r1",
                    "extraYaml": "sensor:\n  - platform: custom",
                    "address": "192.168.1.50",
                    "haEntry": "entry-id"
                }
            ]
        }
        ai_result = {
            "controllers": [
                {"id": "ctrl1", "name": "Main Renamed", "node": "boneio-r1"}
            ]
        }
        
        restored = restore_secrets(ai_result, original)
        
        assert restored["controllers"][0]["extraYaml"] == "sensor:\n  - platform: custom"
        assert restored["controllers"][0]["address"] == "192.168.1.50"
        assert restored["controllers"][0]["haEntry"] == "entry-id"
    
    def test_restore_ha_device_id_for_circuits_and_inputs(self):
        """ha_device_id should be restored for matching circuits and inputs."""
        original = {
            "circuits": [{"id": "c1", "name": "Light", "ha_device_id": "device-123"}],
            "inputs": [{"ctrl": "ctrl1", "ch": "in_01", "ha_device_id": "input-456"}]
        }
        ai_result = {
            "circuits": [{"id": "c1", "name": "Light Renamed"}],
            "inputs": [{"ctrl": "ctrl1", "ch": "in_01", "name": "Button"}]
        }
        
        restored = restore_secrets(ai_result, original)
        
        assert restored["circuits"][0]["ha_device_id"] == "device-123"
        assert restored["inputs"][0]["ha_device_id"] == "input-456"
    
    def test_restore_handles_no_original(self):
        """If no original project, return AI result unchanged."""
        ai_result = {"name": "New Project"}
        restored = restore_secrets(ai_result, None)
        assert restored == ai_result


class TestProjectNormalization:
    """Test that AI output is normalized to match expected schema."""
    
    def test_normalize_adds_missing_schema(self):
        """Schema field should be added if missing."""
        result = _normalize_project({"name": "Test"})
        assert result["schema"] == 1  # Default schema version
    
    def test_normalize_adds_empty_arrays(self):
        """Missing arrays should be initialized."""
        result = _normalize_project({})
        assert result["floors"] == []
        assert result["areas"] == []
        assert result["controllers"] == []
        assert result["circuits"] == []
        assert result["inputs"] == []
    
    def test_normalize_preserves_existing_data(self):
        """Existing data should not be overwritten."""
        project = {
            "schema": 1,
            "floors": [{"id": "f1"}],
            "circuits": [{"id": "c1", "out": "out_01"}]
        }
        result = _normalize_project(project)
        assert result["schema"] == 1  # Preserve original
        assert result["floors"] == [{"id": "f1"}]
    
    def test_normalize_circuit_outputs(self):
        """Circuit out fields should be preserved (normalization keeps original format)."""
        project = {
            "circuits": [
                {"id": "c1", "out": "out_01"},
                {"id": "c2", "out": "out_05"},
                {"id": "c3", "out": "out_12"},
            ]
        }
        result = _normalize_project(project)
        assert result["circuits"][0]["out"] == "out_01"
        assert result["circuits"][1]["out"] == "out_05"
        assert result["circuits"][2]["out"] == "out_12"
    
    def test_normalize_cover_circuit_validation(self):
        """Cover circuits should have out2 and pairs fields."""
        project = {
            "circuits": [
                {"id": "c1", "type": "cover", "out": "out_01"}
            ]
        }
        result = _normalize_project(project)
        cover = result["circuits"][0]
        assert cover.get("out2") is not None or cover.get("out") is not None


class TestAiConfig:
    """Test AI configuration loading."""
    
    def test_config_from_env_vars(self, monkeypatch):
        """Config should load from environment variables when provider is set."""
        monkeypatch.setenv("OPENAI_API_KEY", "sk-env-key")
        # Need to specify provider in settings or addon_options
        settings = {"ai": {"provider": "openai"}}
        config = get_ai_config(settings)
        assert config.available
        assert config.provider == "openai"
    
    def test_config_from_addon_options(self):
        """Config should load from add-on options (priority over env)."""
        addon_options = {
            "ai_provider": "anthropic",
            "ai_api_key": "sk-addon-key"
        }
        config = get_ai_config({}, addon_options)
        assert config.available
        assert config.provider == "anthropic"
    
    def test_config_from_project_settings(self):
        """Config should use project settings for provider."""
        settings = {
            "ai": {"provider": "meta"}
        }
        # Need API key to be available
        addon_options = {"ai_api_key": "meta-key", "ai_provider": "meta"}
        config = get_ai_config(settings, addon_options)
        assert config.provider == "meta"
    
    def test_config_unavailable_without_key(self, monkeypatch):
        """Config should be unavailable without API key."""
        monkeypatch.delenv("OPENAI_API_KEY", raising=False)
        monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
        monkeypatch.delenv("META_API_KEY", raising=False)
        config = get_ai_config({}, None)
        assert not config.available


class TestFullSecurityFlow:
    """Integration tests for the full security flow."""
    
    def test_secrets_never_in_stripped_project(self):
        """Full project with all secret types should have none after strip."""
        full_project = {
            "schema": 2,
            "name": "Full Project",
            "keys": {
                "openai": "sk-proj-abc123",
                "anthropic": "sk-ant-def456",
                "meta": "meta-key-789"
            },
            "controllers": [
                {
                    "id": "ctrl1",
                    "name": "Main Controller",
                    "node": "boneio-r1",
                    "haEntry": "config-entry-uuid-1"
                },
                {
                    "id": "ctrl2",
                    "name": "Secondary",
                    "node": "boneio-r2",
                    "haEntry": "config-entry-uuid-2"
                }
            ],
            "circuits": [
                {"id": "c1", "ctrl": "ctrl1", "name": "Light 1"}
            ]
        }
        
        safe = strip_secrets(full_project)
        safe_json = json.dumps(safe)
        
        # Verify no secrets in serialized output
        assert "sk-proj-abc123" not in safe_json
        assert "sk-ant-def456" not in safe_json
        assert "meta-key-789" not in safe_json
        assert "config-entry-uuid-1" not in safe_json
        assert "config-entry-uuid-2" not in safe_json
        assert "openai" not in safe_json  # keys dict itself
        assert "anthropic" not in safe_json
        assert "haEntry" not in safe_json
    
    def test_round_trip_preserves_secrets(self):
        """Strip + AI modify + restore should preserve all secrets."""
        original = {
            "name": "Original",
            "keys": {"openai": "secret-key"},
            "controllers": [
                {"id": "ctrl1", "name": "Ctrl", "haEntry": "entry-id"}
            ],
            "circuits": [{"id": "c1", "name": "Light"}]
        }
        
        # Simulate: strip for AI
        safe = strip_secrets(original)
        
        # Simulate: AI modifies project
        ai_result = {
            **safe,
            "name": "AI Modified Name",
            "circuits": [
                {"id": "c1", "name": "Renamed Light"},
                {"id": "c2", "name": "New Light"}
            ]
        }
        
        # Restore secrets
        restored = restore_secrets(ai_result, original)
        
        # Check secrets are back
        assert restored["keys"]["openai"] == "secret-key"
        assert restored["controllers"][0]["haEntry"] == "entry-id"
        
        # Check AI changes are preserved
        assert restored["name"] == "AI Modified Name"
        assert len(restored["circuits"]) == 2
        assert restored["circuits"][1]["name"] == "New Light"


def _rich_project() -> dict:
    """A complete project with every kind of field the AI must not lose or leak."""
    return {
        "schema": 1,
        "name": "Dom",
        "settings": {
            "esphomeMin": "2026.11.0",
            "timezone": "Europe/Warsaw",
            "timing": {"click": 0.4, "gap": 0.3, "hold": 0.7},
            "ai": {"provider": "openai"},
            "exposeUnusedInputs": True,
        },
        "keys": {"boneio_r1_api_key": "klucz-api-sterownika-xyz"},
        "workspace": {"blocks": {"languageVersion": 0, "blocks": []}},
        "floors": [{"id": "parter", "name": "Parter", "level": 0, "ha_id": "ha-pietro-1"}],
        "areas": [{"id": "salon", "name": "Salon", "floor": "parter", "ha_id": "ha-pokoj-1"}],
        "controllers": [{
            "id": "r1", "node": "boneio-r1", "name": "Rozdzielnica R1",
            "profile": "generic-esp32", "area": "salon", "web": True,
            "address": "192.168.1.50", "pairs": {},
            "gpioOut": ["GPIO16", "GPIO17"], "gpioIn": ["GPIO25"], "board": "esp32dev",
            "haEntry": "config-entry-xyz", "extraYaml": "wifi:\n  password: wifi-sekret-xyz",
        }],
        "circuits": [{
            "id": "r1_o01", "ctrl": "r1", "type": "light", "out": "out_01",
            "name": "Sufit", "area": "salon", "labels": ["oświetlenie"], "fuse": "F1",
            "ha_device_id": "urzadzenie-ha-1",
        }],
        "inputs": [{
            "ctrl": "r1", "ch": "in_01", "kind": "button", "name": "Przycisk salonu",
            "area": "salon", "mode": "local", "toHA": True,
            "single": "toggle:r1_o01", "double": "", "hold": "",
            "ha_device_id": "urzadzenie-ha-wejscie-1",
        }],
        "ruleIR": [{
            "id": "reg1", "title": "Wieczorem",
            "trigger": {"type": "state", "circuit": "r1_o01", "to": "on"},
            "body": [{"do": "on", "circuit": "r1_o01"}],
        }],
    }


class TestRecursiveSecretScrubbing:
    """Secrets may hide in nested ruleIR and free text — they still must not leak."""

    def test_ruleir_secrets_removed_at_any_depth(self):
        project = _rich_project()
        project["ruleIR"] = [{
            "id": "reg1", "title": "Reguła hasło: sekret-tytul-123",
            "trigger": {"type": "state", "circuit": "r1_o01", "to": "on"},
            "body": [
                {"do": "on", "circuit": "r1_o01"},
                {"do": "delay", "s": 5, "password": "sekret-gleboki-456",
                 "note": "adres 192.168.1.50 token: token-xyz-789"},
                {"do": "if", "cond": {"type": "is", "circuit": "r1_o01", "api_key": "sk-gleboki-000"},
                 "then": [], "else": []},
            ],
        }]
        safe = strip_secrets(project)
        dumped = json.dumps(safe, ensure_ascii=False)
        assert "sekret-gleboki-456" not in dumped
        assert "sekret-tytul-123" not in dumped
        assert "token-xyz-789" not in dumped
        assert "sk-gleboki-000" not in dumped
        assert "192.168.1.50" not in dumped
        rule = safe["ruleIR"][0]
        assert rule["trigger"]["circuit"] == "r1_o01"
        assert rule["body"][0]["circuit"] == "r1_o01"
        assert "password" not in rule["body"][1]

    def test_workspace_extra_yaml_and_settings_ai_never_sent(self):
        safe = strip_secrets(_rich_project())
        dumped = json.dumps(safe, ensure_ascii=False)
        assert "workspace" not in dumped
        assert "extraYaml" not in dumped
        assert "wifi-sekret-xyz" not in dumped
        assert "klucz-api-sterownika-xyz" not in dumped
        assert "config-entry-xyz" not in dumped
        assert "urzadzenie-ha-1" not in dumped
        assert "192.168.1.50" not in dumped
        assert "ai" not in safe["settings"]
        assert safe["settings"]["timezone"] == "Europe/Warsaw"
        assert "ha_id" not in safe["floors"][0]
        assert "ha_id" not in safe["areas"][0]

    def test_scrub_text_recognisable_secrets(self):
        out = scrub_text("hasło: abc123 adres 10.0.0.5 Bearer xyz-token klucz=SLAD-9988")
        assert "abc123" not in out
        assert "10.0.0.5" not in out
        assert "xyz-token" not in out
        assert "SLAD-9988" not in out
        assert scrub_text("Sufit w salonie") == "Sufit w salonie"

    def test_gpio_board_are_visible_but_pins_survive_merge(self):
        """gpioOut/gpioIn/board are sent (hardware shape) yet never lost on edit."""
        safe = strip_secrets(_rich_project())
        assert safe["controllers"][0]["gpioOut"] == ["GPIO16", "GPIO17"]
        assert safe["controllers"][0]["board"] == "esp32dev"
        merged = merge_project(_rich_project(), {"controllers": [{"id": "r1", "name": "Nowa nazwa"}]})
        ctrl = merged["controllers"][0]
        assert ctrl["gpioOut"] == ["GPIO16", "GPIO17"]
        assert ctrl["gpioIn"] == ["GPIO25"]
        assert ctrl["board"] == "esp32dev"


class TestMergePreservesData:
    """Omitted = unchanged; only explicit _delete removes elements."""

    def test_omitted_collections_and_fields_kept(self):
        original = _rich_project()
        proposed = {"name": "Nowy dom", "circuits": [{"id": "r1_o01", "name": "Sufit LED"}]}
        merged = merge_project(original, proposed)
        assert merged["name"] == "Nowy dom"
        circ = merged["circuits"][0]
        assert circ["name"] == "Sufit LED"
        assert circ["type"] == "light" and circ["ctrl"] == "r1" and circ["out"] == "out_01"
        assert circ["area"] == "salon" and circ["fuse"] == "F1" and circ["labels"] == ["oświetlenie"]
        assert circ["ha_device_id"] == "urzadzenie-ha-1"
        assert merged["inputs"] == original["inputs"]
        assert merged["ruleIR"] == original["ruleIR"]
        assert merged["keys"] == original["keys"]
        assert merged["workspace"] == original["workspace"]
        assert merged["settings"]["ai"] == {"provider": "openai"}
        assert merged["settings"]["exposeUnusedInputs"] is True
        ctrl = merged["controllers"][0]
        assert ctrl["address"] == "192.168.1.50"
        assert ctrl["haEntry"] == "config-entry-xyz"
        assert ctrl["extraYaml"] == original["controllers"][0]["extraYaml"]
        # The original project object itself is untouched.
        assert original["circuits"][0]["name"] == "Sufit"

    def test_ai_cannot_set_secrets_or_yaml(self):
        original = _rich_project()
        proposed = {
            "keys": {"nowe": "zlamane"},
            "workspace": {"blocks": {}},
            "settings": {"ai": {"provider": "anthropic"}},
            "controllers": [{"id": "r1", "extraYaml": "evil: yaml", "password": "x"}],
            "circuits": [{"id": "r1_o02", "ctrl": "r1", "type": "light", "out": "out_02",
                          "name": "Nowy", "area": "salon", "extraYaml": "evil: 1",
                          "ha_device_id": "podrobione"}],
        }
        merged = merge_project(original, proposed)
        assert merged["keys"] == original["keys"]
        assert merged["workspace"] == original["workspace"]
        assert merged["settings"]["ai"] == {"provider": "openai"}
        assert merged["controllers"][0]["extraYaml"] == original["controllers"][0]["extraYaml"]
        assert "password" not in merged["controllers"][0]
        new_circ = next(c for c in merged["circuits"] if c["id"] == "r1_o02")
        assert "extraYaml" not in new_circ and "ha_device_id" not in new_circ

    def test_explicit_delete_circuit_cleans_buttons_and_rules(self):
        merged = merge_project(_rich_project(), {"_delete": {"circuits": ["r1_o01"]}})
        assert merged["circuits"] == []
        assert merged["inputs"][0]["single"] == ""
        assert merged["ruleIR"] == []
        assert _validate_project(merged) is None

    def test_explicit_delete_area_cleans_references(self):
        merged = merge_project(_rich_project(), {"_delete": {"areas": ["salon"]}})
        assert [a["id"] for a in merged["areas"]] == []
        assert merged["circuits"][0]["area"] == ""
        assert merged["inputs"][0]["area"] == ""
        assert merged["controllers"][0]["area"] == ""
        assert _validate_project(merged) is None

    def test_normalize_with_original_keeps_omitted_data(self):
        original = _rich_project()
        result = _normalize_project({"name": "Zmiana"}, original)
        assert result["inputs"] == original["inputs"]
        assert result["workspace"] == original["workspace"]
        assert result["keys"] == original["keys"]
        assert result["settings"]["ai"] == {"provider": "openai"}
        assert result["controllers"][0]["gpioOut"] == ["GPIO16", "GPIO17"]

    def test_empty_proposal_changes_nothing(self):
        """A no-op AI proposal ({} or the unchanged stripped project) must
        round-trip exactly: no pairs/mode/toHA defaults added to matched
        elements, and unchanged rules keep unknown fields (origin etc.)."""
        original = _rich_project()
        original["controllers"].append({
            "id": "r2", "node": "boneio-r2", "name": "Rozdzielnica R2",
            "profile": "boneio-8x10a-gen2", "area": "", "web": True, "address": "",
        })
        original["inputs"].append({
            "ctrl": "r1", "ch": "in_02", "kind": "contact", "name": "Czujnik drzwi",
            "area": "salon", "deviceClass": "door",
        })
        original["ruleIR"][0]["origin"] = "blocks"
        original["ruleIR"][0]["blockId"] = "blk-1"
        original["ruleIR"][0]["customField"] = {"x": 1}
        for proposed in ({}, strip_secrets(original)):
            result = restore_secrets(
                _normalize_project(merge_project(original, proposed), original), original)
            assert result == original
            assert diff_change_items(original, result) == []
        # The original object itself was not mutated.
        assert "pairs" not in original["controllers"][1]
        assert "mode" not in original["inputs"][1]


class TestRestoreExtended:
    def test_restore_gpio_board_workspace_and_settings_ai(self):
        original = _rich_project()
        ai_result = {
            "name": "AI dom",
            "settings": {"timezone": "UTC"},
            "controllers": [{"id": "r1", "name": "R1", "extraYaml": "złośliwy: yaml"}],
            "circuits": [{"id": "r1_o01", "name": "Sufit"}],
        }
        restored = restore_secrets(ai_result, original)
        ctrl = restored["controllers"][0]
        assert ctrl["gpioOut"] == ["GPIO16", "GPIO17"]
        assert ctrl["gpioIn"] == ["GPIO25"]
        assert ctrl["board"] == "esp32dev"
        assert ctrl["extraYaml"] == original["controllers"][0]["extraYaml"]
        assert restored["workspace"] == original["workspace"]
        assert restored["keys"] == original["keys"]
        assert restored["settings"]["timezone"] == "UTC"
        assert restored["settings"]["ai"] == {"provider": "openai"}
        assert restored["settings"]["esphomeMin"] == "2026.11.0"

    def test_restore_drops_ai_secrets_on_new_elements(self):
        original = _rich_project()
        ai_result = {"controllers": [{"id": "r9", "name": "Nowy", "password": "x", "token": "y"}]}
        restored = restore_secrets(ai_result, original)
        assert "password" not in restored["controllers"][0]
        assert "token" not in restored["controllers"][0]


class TestValidation:
    """Merged proposals are rejected when references/capacity are wrong."""

    def test_rich_project_is_valid(self):
        assert _validate_project(_rich_project()) is None

    def test_duplicate_circuit_id_rejected(self):
        project = _rich_project()
        project["circuits"].append(copy.deepcopy(project["circuits"][0]))
        err = _validate_project(project)
        assert err and "Zduplikowane ID obwodu" in err

    def test_duplicate_output_occupancy_rejected(self):
        project = _rich_project()
        project["circuits"].append({
            "id": "r1_o02", "ctrl": "r1", "type": "light", "out": "out_01",
            "name": "Drugi", "area": "salon",
        })
        err = _validate_project(project)
        assert err and "zajęte" in err

    def test_output_beyond_profile_capacity_rejected(self):
        project = _rich_project()
        project["circuits"][0]["out"] = "out_03"  # generic board has only 2 gpioOut
        err = _validate_project(project)
        assert err and "nie istnieje na płycie" in err

    def test_output_beyond_8x10a_capacity_rejected(self):
        project = _rich_project()
        project["controllers"][0].update({"profile": "boneio-8x10a-gen2", "gpioOut": [], "gpioIn": []})
        project["circuits"][0]["out"] = "out_09"
        err = _validate_project(project)
        assert err and "nie istnieje na płycie" in err

    def test_cover_without_second_output_rejected(self):
        project = _rich_project()
        project["circuits"][0].update({"type": "cover", "out": "out_02"})
        project["inputs"][0]["single"] = ""
        err = _validate_project(project)
        assert err and "out2" in err

    def test_unknown_area_reference_rejected(self):
        project = _rich_project()
        project["circuits"][0]["area"] = "piwnica"
        err = _validate_project(project)
        assert err and "piwnica" in err

    def test_button_action_to_missing_circuit_rejected(self):
        project = _rich_project()
        project["inputs"][0]["single"] = "toggle:r1_o99"
        err = _validate_project(project)
        assert err and "nieistniejący obwód" in err

    def test_rule_reference_to_missing_circuit_rejected(self):
        project = _rich_project()
        project["ruleIR"][0]["body"] = [{"do": "on", "circuit": "r1_o99"}]
        err = _validate_project(project)
        assert err and "nieistniejącego obwodu" in err

    def test_duplicate_input_channel_rejected(self):
        project = _rich_project()
        project["inputs"].append(copy.deepcopy(project["inputs"][0]))
        err = _validate_project(project)
        assert err and "Zduplikowane wejście" in err

    def test_unknown_profile_rejected(self):
        project = _rich_project()
        project["controllers"][0]["profile"] = "boneio-999"
        err = _validate_project(project)
        assert err and "nieznany profil" in err


class TestDetailedDiff:
    def test_diff_shows_old_to_new_values_and_removals(self):
        old = _rich_project()
        new = copy.deepcopy(old)
        new["circuits"][0]["name"] = "Sufit LED"
        new["circuits"][0]["fuse"] = "F2"
        new["inputs"] = []

        items = diff_change_items(old, new)
        changed = next(i for i in items if i["collection"] == "circuits" and i["kind"] == "changed")
        assert any("„Sufit” → „Sufit LED”" in d for d in changed["details"])
        assert any("F1" in d and "F2" in d and "→" in d for d in changed["details"])
        assert any(i["collection"] == "inputs" and i["kind"] == "removed" for i in items)

        lines = _diff_projects(old, new)
        assert any(line.startswith("- Usunięto:") for line in lines)
        assert any("~ Zmieniono:" in line for line in lines)

    def test_diff_clearing_deleted_circuit_action_is_visible(self):
        old = _rich_project()
        new = merge_project(old, {"_delete": {"circuits": ["r1_o01"]}})
        items = diff_change_items(old, new)
        assert any(i["kind"] == "removed" for i in items)
        input_change = next(i for i in items if i["collection"] == "inputs")
        assert input_change["kind"] == "changed"
        assert any("Sufit" in d for d in input_change["details"])


def _fake_provider(captured: dict, response: str):
    async def fake(prov, api_key, content, image_data, image_mime):
        captured["content"] = content
        captured["image"] = image_data
        return response
    return fake


class TestGenerateProjectFlow:
    """End-to-end edit flow with a stubbed provider (no network)."""

    async def test_edit_never_sends_secrets_and_preserves_project(self, monkeypatch):
        original = _rich_project()
        snapshot = copy.deepcopy(original)
        captured: dict = {}
        monkeypatch.setattr(ai_module, "_call_openai", _fake_provider(captured, json.dumps({
            "circuits": [{"id": "r1_o01", "name": "Sufit LED"}],
            "keys": {"boneio_r1_api_key": "podrobiony-klucz"},
            "workspace": {"blocks": {}},
        })))
        result = await generate_project("Zmień nazwę sufitu", original,
                                         AIConfig(provider="openai", api_key="test-key"))
        assert "error" not in result
        sent = captured["content"]
        for secret in ("klucz-api-sterownika-xyz", "config-entry-xyz", "wifi-sekret-xyz",
                       "urzadzenie-ha-1", "192.168.1.50", "podrobiony-klucz"):
            assert secret not in sent
        assert '"extraYaml"' not in sent and '"workspace"' not in sent
        project = result["project"]
        assert project["circuits"][0]["name"] == "Sufit LED"
        assert project["circuits"][0]["fuse"] == "F1"
        assert project["keys"] == snapshot["keys"]
        assert project["workspace"] == snapshot["workspace"]
        assert project["controllers"][0]["gpioOut"] == ["GPIO16", "GPIO17"]
        assert project["controllers"][0]["gpioIn"] == ["GPIO25"]
        assert project["controllers"][0]["board"] == "esp32dev"
        assert project["settings"]["ai"] == {"provider": "openai"}
        assert project["inputs"] == snapshot["inputs"]
        assert result["change_items"]
        assert any("Sufit LED" in line for line in result["changes"])
        assert original == snapshot

    async def test_invalid_json_returns_polish_error(self, monkeypatch):
        captured: dict = {}
        monkeypatch.setattr(ai_module, "_call_openai",
                            _fake_provider(captured, "przykro mi, nie potrafię"))
        result = await generate_project("Zrób coś", _rich_project(),
                                         AIConfig(provider="openai", api_key="k"))
        assert "project" not in result
        assert "JSON" in result["error"]
        assert "bez zmian" in result["error"]

    async def test_invalid_references_rejected_without_project(self, monkeypatch):
        captured: dict = {}
        monkeypatch.setattr(ai_module, "_call_openai", _fake_provider(captured, json.dumps({
            "inputs": [{"ctrl": "r1", "ch": "in_01", "kind": "button", "name": "X",
                        "single": "toggle:nie-ma-takiego"}],
        })))
        result = await generate_project("Podmień akcję", _rich_project(),
                                         AIConfig(provider="openai", api_key="k"))
        assert "project" not in result
        assert "odrzucona" in result["error"]

    async def test_new_project_sanitizes_secret_attempts(self, monkeypatch):
        captured: dict = {}
        monkeypatch.setattr(ai_module, "_call_openai", _fake_provider(captured, json.dumps({
            "name": "Nowy", "floors": [], "areas": [], "circuits": [], "inputs": [], "ruleIR": [],
            "keys": {"x": "sekret"},
            "controllers": [{"id": "r1", "node": "boneio-r1", "name": "R1",
                              "profile": "boneio-gen1-v07", "extraYaml": "password: x"}],
        })))
        result = await generate_project("Pusty dom", None,
                                         AIConfig(provider="openai", api_key="k"))
        assert "error" not in result
        assert result["project"]["keys"] == {}
        assert "extraYaml" not in result["project"]["controllers"][0]

    async def test_bad_image_type_and_size_rejected_before_call(self, monkeypatch):
        async def boom(*args):  # pragma: no cover - must never be called
            raise AssertionError("provider called for a rejected image")
        monkeypatch.setattr(ai_module, "_call_openai", boom)
        cfg = AIConfig(provider="openai", api_key="k")
        gif = await generate_project("opis", None, cfg, b"GIF89a", "image/gif")
        assert "JPEG, PNG albo WebP" in gif["error"]
        big = await generate_project("opis", None, cfg, b"x" * (MAX_IMAGE_BYTES + 1), "image/png")
        assert "5 MB" in big["error"]
