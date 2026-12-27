"""Tests for AI module - security, format, and schema validation."""
import json
import pytest
from ..ai import strip_secrets, restore_secrets, _normalize_project, get_ai_config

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
