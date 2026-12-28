"""Backend tests: file planning/writing, secrets merge, job runner, and HA sync against a fake Home Assistant."""
from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest
import aiohttp
from aiohttp import web

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "konfigurator"))
from app.ha import HA, fnv1a_32bit_hash, match_ha_children  # noqa: E402
from app.server import Settings, create_app, merge_secrets  # noqa: E402

GEN = "# Test — wygenerowane przez Konfigurator instalacji.\n"


@pytest.fixture
def settings(tmp_path: Path) -> Settings:
    (tmp_path / "esphome").mkdir()
    return Settings(config_dir=tmp_path, data_dir=tmp_path / "data", esphome_bin=sys.executable)


def test_merge_secrets_keeps_other_lines() -> None:
    text = "# moje\nwifi_ssid: dom\nr1_api_key: \"stary\"\n"
    new, changed = merge_secrets(text, {"r1_api_key": "nowy", "r2_api_key": "x"})
    assert changed == ["r1_api_key", "r2_api_key"]
    assert new.splitlines() == ["# moje", "wifi_ssid: dom", 'r1_api_key: "nowy"', 'r2_api_key: "x"']
    assert merge_secrets(new, {"r1_api_key": "nowy"})[1] == []


async def test_project_roundtrip(aiohttp_client, settings: Settings) -> None:
    c = await aiohttp_client(create_app(settings))
    assert await (await c.get("/api/project")).json() is None
    r = await c.put("/api/project", json={"name": "Dom", "controllers": []})
    assert r.status == 200
    assert (await (await c.get("/api/project")).json())["name"] == "Dom"
    assert (await c.put("/api/project", json=[1])).status == 400


async def test_plan_apply_backup_and_foreign(aiohttp_client, settings: Settings) -> None:
    c = await aiohttp_client(create_app(settings))
    esp = settings.esphome_dir
    (esp / "r1.yaml").write_text(GEN + "a: 1\n")
    (esp / "reczny.yaml").write_text("esphome:\n  name: reczny\n")
    files = [{"path": "r1.yaml", "content": GEN + "a: 2\n"}, {"path": "r2.yaml", "content": GEN},
             {"path": "konfigurator/r1_wlasne.yaml", "content": "x: 1\n"}]
    plan = {p["path"]: p for p in await (await c.post("/api/plan", json={"files": files, "secrets": {"r1_api_key": "k"}})).json()}
    assert plan["r1.yaml"]["status"] == "changed" and "-a: 1" in plan["r1.yaml"]["diff"]
    assert plan["r2.yaml"]["status"] == "new"
    assert plan["secrets.yaml"]["diff"] == "~ r1_api_key\n"
    r = await c.post("/api/apply", json={"files": files, "secrets": {"r1_api_key": "k"}})
    res = await r.json()
    assert sorted(res["written"]) == ["konfigurator/r1_wlasne.yaml", "r1.yaml", "r2.yaml", "secrets.yaml"]
    assert (settings.config_dir / res["backup"] / "r1.yaml").read_text() == GEN + "a: 1\n"
    assert 'r1_api_key: "k"' in (esp / "secrets.yaml").read_text()
    # a hand-written file is not overwritten without explicit force
    hand = [{"path": "reczny.yaml", "content": GEN}]
    assert (await c.post("/api/apply", json={"files": hand})).status == 409
    assert (await c.post("/api/apply", json={"files": hand, "force": ["reczny.yaml"]})).status == 200


@pytest.mark.parametrize("bad", ["../x.yaml", "/etc/passwd", "a/b.yaml", "secrets.yaml.bak", "X.yaml", "konfigurator/../../x.yaml"])
async def test_paths_are_confined(aiohttp_client, settings: Settings, bad: str) -> None:
    c = await aiohttp_client(create_app(settings))
    assert (await c.post("/api/apply", json={"files": [{"path": bad, "content": ""}]})).status == 400


async def test_job_runs_and_reports(aiohttp_client, settings: Settings, tmp_path: Path) -> None:
    # esphome_bin is the Python interpreter here: `python config r1.yaml` fails, which is enough to test the job plumbing
    (settings.esphome_dir / "r1.yaml").write_text(GEN)
    c = await aiohttp_client(create_app(settings))
    assert (await c.post("/api/esphome/validate/nie-ma")).status == 404
    job = (await (await c.post("/api/esphome/validate/r1")).json())["job"]
    import asyncio
    for _ in range(100):
        st = await (await c.get(f"/api/jobs/{job}")).json()
        if st["status"] != "running":
            break
        await asyncio.sleep(0.05)
    assert st["status"] == "error" and st["lines"][0].startswith("$ esphome config r1.yaml")
    assert (await c.post("/api/esphome/install/r1", json={"address": "1.2.3.4; rm -rf /"})).status == 400


# ---------------------------------------------------------------- fake Home Assistant
class FakeHA:
    def __init__(self) -> None:
        self.floors: list[dict] = []
        self.areas: list[dict] = [{"area_id": "salon", "name": "Salon", "floor_id": None}]
        self.labels: list[dict] = []
        self.devices = [
            {"id": "d1", "name": "boneIO Rozdzielnica", "name_by_user": None, "via_device_id": None, "area_id": None, "labels": []},
            {"id": "d2", "name": "Sufit", "via_device_id": "d1", "area_id": None, "labels": []},
        ]
        self.automations: dict[str, dict] = {"ks_old": {"id": "ks_old"}, "moja": {"id": "moja"}}
        self.flow_steps: list[dict] = []
        self.entities: list[dict] = []
        self.state_objects: list[dict] = []
        self.service_calls: list[tuple[str, str, dict]] = []

    def app(self) -> web.Application:
        app = web.Application()
        app.router.add_get("/api/websocket", self.ws)
        app.router.add_get("/api/states", self.states)
        app.router.add_post("/api/services/{domain}/{service}", self.service)
        app.router.add_route("*", "/api/config/automation/config/{id}", self.automation)
        app.router.add_post("/api/config/config_entries/flow", self.flow_start)
        app.router.add_post("/api/config/config_entries/flow/{fid}", self.flow_step)
        return app

    async def service(self, request: web.Request) -> web.Response:
        self.service_calls.append((request.match_info["domain"], request.match_info["service"], await request.json()))
        return web.json_response([])

    async def ws(self, request: web.Request) -> web.WebSocketResponse:
        ws = web.WebSocketResponse()
        await ws.prepare(request)
        await ws.send_json({"type": "auth_required"})
        auth = await ws.receive_json()
        await ws.send_json({"type": "auth_ok" if auth["access_token"] == "tok" else "auth_invalid"})
        async for msg in ws:
            m = json.loads(msg.data)
            t, res = m["type"], None
            if t == "config/floor_registry/list":
                res = self.floors
            elif t == "config/floor_registry/create":
                res = {"floor_id": m["name"].lower(), "name": m["name"]}
                self.floors.append(res)
            elif t == "config/area_registry/list":
                res = self.areas
            elif t == "config/area_registry/create":
                res = {"area_id": m["name"].lower(), "name": m["name"], "floor_id": m.get("floor_id")}
                self.areas.append(res)
            elif t == "config/area_registry/update":
                res = next(a for a in self.areas if a["area_id"] == m["area_id"])
                res["floor_id"] = m["floor_id"]
            elif t == "config/label_registry/list":
                res = self.labels
            elif t == "config/label_registry/create":
                res = {"label_id": m["name"].lower(), "name": m["name"]}
                self.labels.append(res)
            elif t == "config/device_registry/list":
                res = self.devices
            elif t == "config/entity_registry/list":
                res = self.entities
            elif t == "config/device_registry/update":
                d = next(d for d in self.devices if d["id"] == m["device_id"])
                d.update({k: v for k, v in m.items() if k in ("area_id", "labels")})
                res = d
            await ws.send_json({"id": m["id"], "type": "result", "success": True, "result": res})
        return ws

    async def states(self, _: web.Request) -> web.Response:
        auto = [{"entity_id": f"automation.{k}", "attributes": {"id": k}} for k in self.automations]
        return web.json_response(auto + self.state_objects)

    async def automation(self, request: web.Request) -> web.Response:
        aid = request.match_info["id"]
        if request.method == "POST":
            self.automations[aid] = await request.json()
        elif request.method == "DELETE":
            self.automations.pop(aid)
        return web.json_response({"result": "ok"})

    async def flow_start(self, _: web.Request) -> web.Response:
        return web.json_response({"flow_id": "f1", "type": "form", "step_id": "user", "data_schema": [{"name": "host"}, {"name": "port"}]})

    async def flow_step(self, request: web.Request) -> web.Response:
        data = await request.json()
        self.flow_steps.append(data)
        if "host" in data:
            return web.json_response({"flow_id": "f1", "type": "form", "step_id": "encryption_key", "data_schema": [{"name": "noise_psk"}]})
        return web.json_response({"flow_id": "f1", "type": "create_entry"})


async def test_ha_sync_and_add(aiohttp_server, aiohttp_client, settings: Settings) -> None:
    fake = FakeHA()
    srv = await aiohttp_server(fake.app())
    settings.ha_url, settings.ha_token = str(srv.make_url("")).rstrip("/"), "tok"
    c = await aiohttp_client(create_app(settings))
    payload = {
        "floors": [{"name": "Parter", "level": 0}], "areas": [{"name": "Salon", "floor": "Parter"}, {"name": "Kuchnia", "floor": "Parter"}],
        "labels": ["Oświetlenie"],
        "controllers": [{"node": "boneio-r1", "name": "boneIO Rozdzielnica", "area": "Kuchnia",
                         "children": [{"name": "Sufit", "area": "Salon", "labels": ["Oświetlenie"]}]}],
        "automations": "- id: ks_a1\n  alias: Test\n  triggers: []\n  actions: []\n",
    }
    r = await c.post("/api/ha/sync", json=payload)
    assert r.status == 200, await r.text()
    assert [f["name"] for f in fake.floors] == ["Parter"]
    assert {a["name"]: a["floor_id"] for a in fake.areas} == {"Salon": "parter", "Kuchnia": "parter"}
    assert fake.devices[0]["area_id"] == "kuchnia"
    assert fake.devices[1]["area_id"] == "salon" and fake.devices[1]["labels"] == ["oświetlenie"]
    assert set(fake.automations) == {"ks_a1", "ks_old", "moja"}  # stale ks_ kept without explicit confirmation
    # second run changes nothing
    await c.post("/api/ha/sync", json=payload)
    assert len(fake.areas) == 2 and len(fake.labels) == 1
    # only an explicit confirmation deletes stale ks_ automations; user's own kept
    r = await c.post("/api/ha/sync", json={**payload, "confirm_delete_stale": True})
    assert r.status == 200, await r.text()
    assert set(fake.automations) == {"ks_a1", "moja"}
    r = await c.post("/api/ha/add", json={"host": "10.0.0.5", "key": "abc"})
    assert (await r.json())["result"] == "Dodano do Home Assistant"
    assert fake.flow_steps == [{"host": "10.0.0.5", "port": 6053}, {"noise_psk": "abc"}]


def test_discovery_from_storage(tmp_path: Path) -> None:
    st = tmp_path / ".storage"
    st.mkdir()
    (st / "core.config_entries").write_text(json.dumps({"data": {"entries": [
        {"entry_id": "e1", "domain": "esphome", "title": "boneio-r1", "data": {"host": "10.0.0.5", "port": 6053, "noise_psk": "K"}},
        {"entry_id": "e2", "domain": "hue", "title": "x", "data": {}}]}}))
    (st / "core.device_registry").write_text(json.dumps({"data": {"devices": [
        {"id": "d1", "config_entries": ["e1"], "name": "boneIO R1", "manufacturer": "boneio", "model": "32x10-cover-mix-lights",
         "sw_version": "2026.11.2", "connections": [["mac", "aa:bb"]], "via_device_id": None},
        {"id": "d2", "config_entries": ["e1"], "name": "Sufit", "via_device_id": "d1"}]}}))
    ha = HA(None, None, tmp_path)
    [d] = ha.esphome_devices()
    assert d["host"] == "10.0.0.5" and d["model"] == "32x10-cover-mix-lights" and d["mac"] == "aa:bb" and d["has_key"]
    assert "K" not in json.dumps(d)
    assert ha.esphome_key("e1") == "K"


# ---------------------------------------------------------------- backup and security tests
from app.server import (
    create_project_backup, list_project_backups, get_project_backup,
    list_esphome_backups, restore_esphome_backup, validate_project, redact_secrets
)


def test_project_backup_create_and_list(settings: Settings) -> None:
    project = {"name": "Test", "controllers": [], "circuits": [], "keys": {"node1": "secret123"}}
    
    # Create backup
    filename = create_project_backup(settings, project, "manual")
    assert filename is not None
    assert filename.endswith(".json")
    assert "manual" in filename
    
    # List backups
    backups = list_project_backups(settings)
    assert len(backups) == 1
    assert backups[0]["name"] == "Test"
    assert backups[0]["reason"] == "manual"
    
    # Get backup
    restored = get_project_backup(settings, filename)
    assert restored is not None
    assert restored["name"] == "Test"
    assert "_backup_time" not in restored  # metadata should be removed


def test_project_backup_deduplication(settings: Settings) -> None:
    project = {"name": "Test", "controllers": []}
    
    # Create first backup
    filename1 = create_project_backup(settings, project, "auto")
    assert filename1 is not None
    
    # Create duplicate backup - should be skipped
    filename2 = create_project_backup(settings, project, "auto")
    assert filename2 is None  # duplicate skipped
    
    # Only one backup should exist
    assert len(list_project_backups(settings)) == 1


def test_project_backup_security(settings: Settings) -> None:
    # Try path traversal in filename
    assert get_project_backup(settings, "../../../etc/passwd") is None
    assert get_project_backup(settings, "invalid.json") is None
    assert get_project_backup(settings, "20261227-120000-manual-abc12345.json.bak") is None


def test_esphome_backup_list(settings: Settings) -> None:
    # Create backup directory structure
    backup_dir = settings.esphome_backup_dir / "20261227-120000"
    backup_dir.mkdir(parents=True)
    (backup_dir / "r1.yaml").write_text("test: 1")
    (backup_dir / "r2.yaml").write_text("test: 2")
    
    backups = list_esphome_backups(settings)
    assert len(backups) == 1
    assert backups[0]["dirname"] == "20261227-120000"
    assert set(backups[0]["files"]) == {"r1.yaml", "r2.yaml"}


def test_esphome_backup_restore(settings: Settings) -> None:
    # Setup: create backup and current files
    backup_dir = settings.esphome_backup_dir / "20261227-120000"
    backup_dir.mkdir(parents=True)
    (backup_dir / "r1.yaml").write_text("old: content")
    
    settings.esphome_dir.mkdir(parents=True, exist_ok=True)
    (settings.esphome_dir / "r1.yaml").write_text("current: content")
    
    # Restore
    result = restore_esphome_backup(settings, "20261227-120000")
    assert "r1.yaml" in result["restored"]
    assert (settings.esphome_dir / "r1.yaml").read_text() == "old: content"
    
    # Current file should be backed up
    assert result["current_backup"] is not None


def test_esphome_backup_restore_security(settings: Settings) -> None:
    # Try path traversal
    with pytest.raises(web.HTTPBadRequest):
        restore_esphome_backup(settings, "../../../etc")
    
    with pytest.raises(web.HTTPBadRequest):
        restore_esphome_backup(settings, "invalid-name")
    
    with pytest.raises(web.HTTPNotFound):
        restore_esphome_backup(settings, "20261227-120000")


def test_validate_project_valid() -> None:
    # Valid project - should not raise
    validate_project({"name": "Test", "controllers": [{"node": "boneio-r1"}]})
    validate_project({"controllers": []})


def test_validate_project_invalid() -> None:
    with pytest.raises(web.HTTPBadRequest):
        validate_project([1, 2, 3])  # not a dict
    
    with pytest.raises(web.HTTPBadRequest):
        validate_project({"name": "Test"})  # missing controllers
    
    with pytest.raises(web.HTTPBadRequest):
        validate_project({"controllers": [{"node": "INVALID NODE!"}]})  # invalid node name
    
    with pytest.raises(web.HTTPBadRequest):
        validate_project({"controllers": [], "keys": {"x": "a" * 200}})  # key too long


def test_redact_secrets() -> None:
    text = 'api_key: "ABC123XYZ789ABCDEFGHIJ"'
    redacted = redact_secrets(text)
    assert "ABC123" not in redacted
    assert "[REDACTED]" in redacted
    
    text2 = 'noise_psk: "secretkeyvalue12345678"'
    redacted2 = redact_secrets(text2)
    assert "secretkey" not in redacted2
    
    text3 = 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.test'
    redacted3 = redact_secrets(text3)
    assert "eyJhbGc" not in redacted3


async def test_backup_api_endpoints(aiohttp_client, settings: Settings) -> None:
    c = await aiohttp_client(create_app(settings))
    
    # Save a project first
    r = await c.put("/api/project", json={"name": "TestProject", "controllers": []})
    assert r.status == 200
    
    # List backups (should include auto backup from save)
    r = await c.get("/api/backups/projects")
    assert r.status == 200
    # May or may not have backups yet
    
    # Create manual backup
    r = await c.post("/api/backups/projects")
    assert r.status == 200
    
    # List backups
    r = await c.get("/api/backups/projects")
    backups = await r.json()
    assert len(backups) >= 1
    
    # Get specific backup
    filename = backups[0]["filename"]
    r = await c.get(f"/api/backups/projects/{filename}")
    assert r.status == 200
    backup_data = await r.json()
    assert backup_data["name"] == "TestProject"


async def test_security_headers(aiohttp_client, settings: Settings) -> None:
    c = await aiohttp_client(create_app(settings))
    r = await c.get("/api/status")
    assert r.headers.get("X-Content-Type-Options") == "nosniff"
    assert r.headers.get("X-Frame-Options") == "SAMEORIGIN"


async def test_input_validation_ha_add(aiohttp_server, aiohttp_client, settings: Settings) -> None:
    # Need a fake HA server for this test to get past the need_ha() check
    fake = FakeHA()
    srv = await aiohttp_server(fake.app())
    settings.ha_url, settings.ha_token = str(srv.make_url("")).rstrip("/"), "tok"
    c = await aiohttp_client(create_app(settings))
    
    # Invalid host (spaces not allowed)
    r = await c.post("/api/ha/add", json={"host": "invalid host!", "key": "abc", "port": 6053})
    assert r.status == 400
    
    # Invalid key (special chars not allowed)
    r = await c.post("/api/ha/add", json={"host": "valid-host", "key": "not!valid!key", "port": 6053})
    assert r.status == 400
    
    # Invalid port (out of range)
    r = await c.post("/api/ha/add", json={"host": "valid-host", "key": "abc", "port": 99999})
    assert r.status == 400


async def test_backup_restore_loads_project(aiohttp_client, settings: Settings) -> None:
    """Test that restoring a backup actually loads the restored project."""
    c = await aiohttp_client(create_app(settings))
    
    # Save original project
    original = {"name": "Original", "controllers": [{"id": "c1", "node": "boneio-r1"}], "circuits": [], "inputs": []}
    r = await c.put("/api/project", json=original)
    assert r.status == 200
    
    # Create manual backup
    r = await c.post("/api/backups/projects")
    assert r.status == 200
    
    # List backups and get filename
    r = await c.get("/api/backups/projects")
    backups = await r.json()
    original_backup = backups[0]["filename"]
    
    # Save a different project
    modified = {"name": "Modified", "controllers": [{"id": "c2", "node": "boneio-r2"}], "circuits": [], "inputs": []}
    r = await c.put("/api/project", json=modified)
    assert r.status == 200
    
    # Verify modified project is current
    r = await c.get("/api/project")
    current = await r.json()
    assert current["name"] == "Modified"
    
    # Restore original backup
    r = await c.post(f"/api/backups/projects/{original_backup}/restore")
    assert r.status == 200
    
    # Verify project was actually restored
    r = await c.get("/api/project")
    restored = await r.json()
    assert restored["name"] == "Original"
    assert restored["controllers"][0]["node"] == "boneio-r1"


async def test_ai_status_no_key(aiohttp_client, settings: Settings) -> None:
    """Test AI status endpoint without API key."""
    c = await aiohttp_client(create_app(settings))
    
    # Save project with AI provider
    project = {"name": "Test", "controllers": [], "circuits": [], "inputs": [], "settings": {"ai": {"provider": "meta"}}}
    r = await c.put("/api/project", json=project)
    assert r.status == 200
    
    # Check AI status
    r = await c.get("/api/ai/status")
    assert r.status == 200
    data = await r.json()
    assert data["provider"] == "meta"
    assert data["available"] is False  # No API key set
    assert "meta" in data["providers"]


async def test_ai_generate_no_description(aiohttp_client, settings: Settings) -> None:
    """Test AI generate endpoint without description."""
    c = await aiohttp_client(create_app(settings))
    
    r = await c.post("/api/ai/generate", json={})
    assert r.status == 400


async def test_ai_generate_no_config(aiohttp_client, settings: Settings) -> None:
    """Test AI generate endpoint without AI configured."""
    c = await aiohttp_client(create_app(settings))

    r = await c.post("/api/ai/generate", json={"description": "Test dom"})
    assert r.status == 200
    data = await r.json()
    assert "error" in data
    assert "nie jest skonfigurowany" in data["error"].lower()


async def test_ai_status_provider_override_lists_env_keys(aiohttp_client, settings: Settings) -> None:
    """Picking a provider in the UI refreshes status for exactly that provider."""
    c = await aiohttp_client(create_app(settings))

    r = await c.get("/api/ai/status?provider=openai")
    assert r.status == 200
    data = await r.json()
    assert data["provider"] == "openai"
    assert data["providers"]["openai"]["env_keys"] == ["KS_AI_KEY", "OPENAI_API_KEY"]


async def test_ai_generate_rejects_bad_image_and_unknown_provider(aiohttp_client, settings: Settings) -> None:
    """Image type/size and provider are validated before any provider call."""
    import base64

    c = await aiohttp_client(create_app(settings))

    gif = "data:image/gif;base64," + base64.b64encode(b"GIF89a").decode()
    r = await c.post("/api/ai/generate", json={"description": "opis", "image": gif})
    assert r.status == 400
    assert "JPEG, PNG albo WebP" in await r.text()

    big = "data:image/png;base64," + base64.b64encode(b"x" * (5 * 1024 * 1024 + 1)).decode()
    r = await c.post("/api/ai/generate", json={"description": "opis", "image": big})
    assert r.status == 400
    assert "5 MB" in await r.text()

    r = await c.post("/api/ai/generate", json={"description": "opis", "provider": "nieznany"})
    assert r.status == 400
    assert "Nieznany dostawca" in await r.text()



MAC = "aa:bb:cc:dd:ee:ff"


def _esp_ident(subdevice_id: str) -> list:
    return ["esphome", f"{MAC}_{fnv1a_32bit_hash(subdevice_id)}"]


def _main_device(link: str = "via_device_id") -> dict:
    return {"id": "main", "name": "boneio-r1", "config_entries": ["entry1"],
            "connections": [["mac", MAC]], "labels": [], "area_id": None}


@pytest.mark.parametrize("link", ["via_device_id", "parent_device_id"])
async def test_ha_sync_identically_named_circuits(aiohttp_server, aiohttp_client, settings: Settings, link: str) -> None:
    """Two 'Sufit' circuits at first sync: the exact ESPHome identifier decides
    which HA device lands in which room — even when HA lists them reversed and
    the stored ha_device_id of the first circuit points at the wrong device."""
    fake = FakeHA()
    fake.devices = [
        _main_device(link),
        # reversed order: the Kuchnia circuit's device comes first in HA
        {"id": "dev-kuchnia", "name": "Sufit", link: "main", "identifiers": [_esp_ident("dev_r1_o02")], "area_id": None, "labels": []},
        {"id": "dev-salon", "name": "Sufit", link: "main", "identifiers": [_esp_ident("dev_r1_o01")], "area_id": None, "labels": []},
    ]
    srv = await aiohttp_server(fake.app())
    settings.ha_url, settings.ha_token = str(srv.make_url("")).rstrip("/"), "tok"
    c = await aiohttp_client(create_app(settings))

    payload = {
        "floors": [], "areas": [{"name": "Salon"}, {"name": "Kuchnia"}], "labels": [],
        "controllers": [{
            "name": "boneio-r1", "node": "boneio-r1", "entry": "entry1", "id": "r1",
            "children": [
                {"name": "Sufit", "area": "Salon", "circuit_id": "r1_o01",
                 "esphome_device_id": "dev_r1_o01", "ha_device_id": "dev-kuchnia"},  # stale, wrong on purpose
                {"name": "Sufit", "area": "Kuchnia", "circuit_id": "r1_o02",
                 "esphome_device_id": "dev_r1_o02", "ha_device_id": None},
            ],
        }],
        "automations": "",
    }
    r = await c.post("/api/ha/sync", json=payload)
    assert r.status == 200, await r.text()
    resp = await r.json()
    by_id = {d["id"]: d for d in fake.devices}
    assert by_id["dev-salon"]["area_id"] == "salon"
    assert by_id["dev-kuchnia"]["area_id"] == "kuchnia"
    assert resp["warnings"] == []
    assert {(m["circuit_id"], m["ha_device_id"]) for m in resp["mappings"]} == {
        ("r1_o01", "dev-salon"), ("r1_o02", "dev-kuchnia"),
    }


async def test_ha_sync_ambiguous_name_changes_nothing(aiohttp_server, aiohttp_client, settings: Settings) -> None:
    """Same-name devices without ESPHome identifiers: no guessing, no area
    changes, no mappings — only a structured warning."""
    fake = FakeHA()
    fake.devices = [
        _main_device(),
        {"id": "dev-a", "name": "Sufit", "via_device_id": "main", "identifiers": [], "area_id": None, "labels": []},
        {"id": "dev-b", "name": "Sufit", "via_device_id": "main", "identifiers": [], "area_id": None, "labels": []},
    ]
    srv = await aiohttp_server(fake.app())
    settings.ha_url, settings.ha_token = str(srv.make_url("")).rstrip("/"), "tok"
    c = await aiohttp_client(create_app(settings))
    payload = {
        "floors": [], "areas": [{"name": "Salon"}, {"name": "Kuchnia"}], "labels": [],
        "controllers": [{
            "name": "boneio-r1", "node": "boneio-r1", "entry": "entry1", "id": "r1",
            "children": [
                {"name": "Sufit", "area": "Salon", "circuit_id": "r1_o01", "esphome_device_id": "dev_r1_o01"},
                {"name": "Sufit", "area": "Kuchnia", "circuit_id": "r1_o02", "esphome_device_id": "dev_r1_o02"},
            ],
        }],
        "automations": "",
    }
    r = await c.post("/api/ha/sync", json=payload)
    assert r.status == 200, await r.text()
    resp = await r.json()
    assert resp["mappings"] == []
    assert [w["code"] for w in resp["warnings"]] == ["ambiguous_name"]
    assert resp["warnings"][0]["name"] == "Sufit"
    assert set(resp["warnings"][0]["ha_device_ids"]) == {"dev-a", "dev-b"}
    assert all(d["area_id"] is None for d in fake.devices[1:])


async def test_ha_sync_returns_mappings_and_reuses_floor_id(aiohttp_server, aiohttp_client, settings: Settings) -> None:
    """Sync returns device/floor/area mappings, persists them to the project
    file, and never duplicates a floor that carries its HA id."""
    fake = FakeHA()
    fake.devices = [
        _main_device(),
        {"id": "dev-salon", "name": "Sufit", "via_device_id": "main", "identifiers": [_esp_ident("dev_r1_o01")], "area_id": None, "labels": []},
    ]
    srv = await aiohttp_server(fake.app())
    settings.ha_url, settings.ha_token = str(srv.make_url("")).rstrip("/"), "tok"
    c = await aiohttp_client(create_app(settings))
    project = {
        "name": "Dom", "controllers": [{"id": "r1", "node": "boneio-r1", "name": "boneio-r1"}],
        "circuits": [{"id": "r1_o01", "ctrl": "r1", "type": "light", "out": "out_01", "name": "Sufit", "area": "salon"}],
        "inputs": [], "floors": [{"id": "parter", "name": "Parter", "level": 0}],
        "areas": [{"id": "salon", "name": "Salon", "floor": "parter"}],
    }
    assert (await c.put("/api/project", json=project)).status == 200
    payload = {
        "floors": [{"id": "parter", "name": "Parter", "level": 0, "ha_id": None}],
        "areas": [{"id": "salon", "name": "Salon", "floor": "Parter", "floor_ref": "parter"}],
        "labels": [],
        "controllers": [{"id": "r1", "node": "boneio-r1", "name": "boneio-r1", "entry": "entry1", "area": "Salon",
                         "children": [{"name": "Sufit", "area": "Salon", "circuit_id": "r1_o01",
                                       "esphome_device_id": "dev_r1_o01"}]}],
        "automations": "",
    }
    resp = await (await c.post("/api/ha/sync", json=payload)).json()
    assert resp["mappings"] == [{"circuit_id": "r1_o01", "input_id": None, "ha_device_id": "dev-salon", "controller_id": "r1"}]
    assert resp["floor_mappings"] == [{"floor_id": "parter", "ha_id": "parter"}]
    assert resp["area_mappings"] == [{"area_id": "salon", "ha_id": "salon"}]
    saved = await (await c.get("/api/project")).json()
    assert saved["circuits"][0]["ha_device_id"] == "dev-salon"
    assert saved["floors"][0]["ha_id"] == "parter"
    assert saved["areas"][0]["ha_id"] == "salon"

    # A renamed floor that still carries its HA id must not be duplicated.
    payload2 = {**payload, "floors": [{"id": "parter", "name": "Parter po remoncie", "level": 0, "ha_id": "parter"}]}
    resp2 = await (await c.post("/api/ha/sync", json=payload2)).json()
    assert [f["name"] for f in fake.floors] == ["Parter"]
    assert resp2["floor_mappings"] == [{"floor_id": "parter", "ha_id": "parter"}]


def test_fnv1a_known_values() -> None:
    assert fnv1a_32bit_hash("") == 2166136261
    assert fnv1a_32bit_hash("dev_r1_o01") == 47277193


def test_match_unambiguous_name_fallback() -> None:
    kids = [{"id": "d1", "name": "Sufit"}]
    children = [{"name": "Sufit", "circuit_id": "r1_o01"}]
    matches, warnings = match_ha_children(kids, children)
    assert matches[0]["id"] == "d1"
    assert warnings == []


def test_match_device_with_other_esphome_id_is_not_name_matched() -> None:
    kids = [{"id": "d1", "name": "Sufit", "identifiers": [_esp_ident("dev_r1_o09")]}]
    children = [{"name": "Sufit", "circuit_id": "r1_o01", "esphome_device_id": "dev_r1_o01"}]
    matches, warnings = match_ha_children(kids, children, MAC)
    assert matches == {}
    assert [w["code"] for w in warnings] == ["esphome_id_points_elsewhere"]


def _io_fake() -> FakeHA:
    fake = FakeHA()
    fake.devices = [
        _main_device(),
        {"id": "dev-kuchnia", "name": "Sufit", "via_device_id": "main", "identifiers": [_esp_ident("dev_r1_o02")], "area_id": "kuchnia", "labels": []},
        {"id": "dev-salon", "name": "Sufit", "via_device_id": "main", "identifiers": [_esp_ident("dev_r1_o01")], "area_id": "salon", "labels": []},
        {"id": "dev-btn", "name": "Salon przycisk", "via_device_id": "main", "identifiers": [_esp_ident("dev_r1_in_01")], "area_id": "salon", "labels": []},
    ]
    fake.entities = [
        {"entity_id": "light.salon_sufit", "device_id": "dev-salon", "platform": "esphome", "unique_id": "u1", "disabled_by": None},
        {"entity_id": "event.salon_przycisk", "device_id": "dev-btn", "platform": "esphome", "unique_id": "u2", "disabled_by": None},
        {"entity_id": "binary_sensor.boneio_r1_in_02", "device_id": "main", "platform": "esphome", "unique_id": f"{MAC}_in_02", "disabled_by": None},
    ]
    fake.state_objects = [
        {"entity_id": "light.salon_sufit", "state": "on", "attributes": {}, "last_changed": "t0", "last_updated": "t0"},
        {"entity_id": "event.salon_przycisk", "state": "single", "attributes": {}, "last_changed": "t0", "last_updated": "t0"},
        {"entity_id": "binary_sensor.boneio_r1_in_02", "state": "off", "attributes": {}, "last_changed": "t0", "last_updated": "t0"},
    ]
    return fake


def _io_project() -> dict:
    return {
        "name": "Dom",
        "controllers": [{"id": "r1", "node": "boneio-r1", "name": "boneio-r1", "haEntry": "entry1"}],
        "circuits": [
            {"id": "r1_o01", "ctrl": "r1", "type": "light", "out": "out_01", "name": "Sufit", "area": "salon"},
            {"id": "r1_o02", "ctrl": "r1", "type": "light", "out": "out_02", "name": "Sufit", "area": "kuchnia"},
        ],
        "inputs": [{"ctrl": "r1", "ch": "in_01", "kind": "button", "name": "Salon przycisk", "area": "salon", "toHA": True}],
        "floors": [], "areas": [],
    }


async def _io_client(aiohttp_server, aiohttp_client, settings: Settings, fake: FakeHA):
    srv = await aiohttp_server(fake.app())
    settings.ha_url, settings.ha_token = str(srv.make_url("")).rstrip("/"), "tok"
    return await aiohttp_client(create_app(settings))


async def test_output_test_uses_exact_entity_and_never_guesses(aiohttp_server, aiohttp_client, settings: Settings) -> None:
    fake = _io_fake()
    c = await _io_client(aiohttp_server, aiohttp_client, settings, fake)
    project = _io_project()

    r = await c.post("/api/esphome/test/boneio-r1/output/out_01", json={"circuit_id": "r1_o01", "action": "off", "project": project})
    assert r.status == 200, await r.text()
    body = await r.json()
    assert body["success"] is True and body["entity_id"] == "light.salon_sufit"
    assert fake.service_calls == [("light", "turn_off", {"entity_id": "light.salon_sufit"})]

    # r1_o02 has no entity in HA: honest 404, and no service call (no guessing).
    r = await c.post("/api/esphome/test/boneio-r1/output/out_02", json={"circuit_id": "r1_o02", "action": "on", "project": project})
    assert r.status == 404
    assert len(fake.service_calls) == 1

    # Unavailable entity: 409 and still no service call, never a fake success.
    fake.state_objects[0]["state"] = "unavailable"
    r = await c.post("/api/esphome/test/boneio-r1/output/out_01", json={"circuit_id": "r1_o01", "action": "on", "project": project})
    assert r.status == 409
    assert len(fake.service_calls) == 1


async def test_input_listen_recognises_press(aiohttp_server, aiohttp_client, settings: Settings) -> None:
    fake = _io_fake()
    c = await _io_client(aiohttp_server, aiohttp_client, settings, fake)
    project = _io_project()
    channels = ["in_01", "in_02", "in_03"]

    r = await c.post("/api/esphome/inputs/boneio-r1/listen/start", json={"project": project, "channels": channels})
    assert r.status == 200, await r.text()
    start = await r.json()
    watch = {w["ch"]: w for w in start["watch"]}
    assert watch["in_01"]["entity_id"] == "event.salon_przycisk"
    assert watch["in_02"]["entity_id"] == "binary_sensor.boneio_r1_in_02"
    assert watch["in_03"]["entity_id"] is None
    assert {w["ch"] for w in start["warnings"]} == {"in_03"}

    r = await c.post("/api/esphome/inputs/boneio-r1/listen/poll", json={"project": project, "channels": channels, "snapshot": start["snapshot"]})
    assert (await r.json())["changed"] == []

    # Same event type pressed again: last_changed/last_updated move.
    fake.state_objects[1]["last_changed"] = "t1"
    fake.state_objects[1]["last_updated"] = "t1"
    r = await c.post("/api/esphome/inputs/boneio-r1/listen/poll", json={"project": project, "channels": channels, "snapshot": start["snapshot"]})
    poll = await r.json()
    assert [ch["ch"] for ch in poll["changed"]] == ["in_01"]
    assert poll["changed"][0]["entity_id"] == "event.salon_przycisk"

    # A free input exposed as a diagnostic binary_sensor changes state too.
    fake.state_objects[2]["state"] = "on"
    fake.state_objects[2]["last_updated"] = "t2"
    r = await c.post("/api/esphome/inputs/boneio-r1/listen/poll", json={"project": project, "channels": channels, "snapshot": poll["snapshot"]})
    poll2 = await r.json()
    assert [ch["ch"] for ch in poll2["changed"]] == ["in_02"]


async def test_ha_bindings_exact_entities_and_online(aiohttp_server, aiohttp_client, settings: Settings) -> None:
    fake = _io_fake()
    fake.entities.append({"entity_id": "light.kuchnia_sufit", "device_id": "dev-kuchnia", "platform": "esphome", "unique_id": "u3", "disabled_by": None})
    fake.state_objects.append({"entity_id": "light.kuchnia_sufit", "state": "off", "attributes": {}, "last_changed": "t0", "last_updated": "t0"})
    c = await _io_client(aiohttp_server, aiohttp_client, settings, fake)
    assert (await c.put("/api/project", json=_io_project())).status == 200

    data = await (await c.get("/api/ha/bindings")).json()
    ctrl = data["controllers"][0]
    assert ctrl["node"] == "boneio-r1" and ctrl["online"] is True and ctrl["status"] == "online"
    circuits = {x["circuit_id"]: x for x in ctrl["circuits"]}
    assert circuits["r1_o01"]["entity_id"] == "light.salon_sufit" and circuits["r1_o01"]["state"] == "on"
    assert circuits["r1_o02"]["entity_id"] == "light.kuchnia_sufit" and circuits["r1_o02"]["available"] is True
    inputs = {x["ch"]: x for x in ctrl["inputs"]}
    assert inputs["in_01"]["entity_id"] == "event.salon_przycisk"

    for st in fake.state_objects:
        st["state"] = "unavailable"
    data = await (await c.get("/api/ha/bindings")).json()
    ctrl = data["controllers"][0]
    assert ctrl["online"] is False and ctrl["status"] == "offline"


async def test_ha_bindings_passes_real_event_type_of_event_entity(aiohttp_server, aiohttp_client, settings: Settings) -> None:
    fake = _io_fake()
    # Real HA event entity: state is the last-press timestamp, the press kind
    # (single/double/hold) lives in attributes.event_type.
    fake.state_objects[1] = {
        "entity_id": "event.salon_przycisk", "state": "2026-01-01T10:00:00+00:00",
        "attributes": {"event_type": "double", "device_class": "button"},
        "last_changed": "t0", "last_updated": "t0",
    }
    c = await _io_client(aiohttp_server, aiohttp_client, settings, fake)
    assert (await c.put("/api/project", json=_io_project())).status == 200

    data = await (await c.get("/api/ha/bindings")).json()
    ctrl = data["controllers"][0]
    inputs = {x["ch"]: x for x in ctrl["inputs"]}
    assert inputs["in_01"]["entity_id"] == "event.salon_przycisk"
    assert inputs["in_01"]["event_type"] == "double"
    assert inputs["in_01"]["entities"][0]["event_type"] == "double"
    # Non-event entities do not leak an event_type.
    assert {x["circuit_id"]: x for x in ctrl["circuits"]}["r1_o01"]["entities"][0]["event_type"] is None

    # No event_type attribute (e.g. entity never pressed): null, no crash.
    fake.state_objects[1]["attributes"] = {}
    data = await (await c.get("/api/ha/bindings")).json()
    inputs = {x["ch"]: x for x in data["controllers"][0]["inputs"]}
    assert inputs["in_01"]["event_type"] is None
