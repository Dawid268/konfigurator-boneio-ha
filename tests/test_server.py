"""Backend tests: file planning/writing, secrets merge, job runner, and HA sync against a fake Home Assistant."""
from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest
import aiohttp
from aiohttp import web

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "konfigurator"))
from app.ha import HA  # noqa: E402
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

    def app(self) -> web.Application:
        app = web.Application()
        app.router.add_get("/api/websocket", self.ws)
        app.router.add_get("/api/states", self.states)
        app.router.add_route("*", "/api/config/automation/config/{id}", self.automation)
        app.router.add_post("/api/config/config_entries/flow", self.flow_start)
        app.router.add_post("/api/config/config_entries/flow/{fid}", self.flow_step)
        return app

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
            elif t == "config/device_registry/update":
                d = next(d for d in self.devices if d["id"] == m["device_id"])
                d.update({k: v for k, v in m.items() if k in ("area_id", "labels")})
                res = d
            await ws.send_json({"id": m["id"], "type": "result", "success": True, "result": res})
        return ws

    async def states(self, _: web.Request) -> web.Response:
        return web.json_response([{"entity_id": f"automation.{k}", "attributes": {"id": k}} for k in self.automations])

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


async def test_ha_sync_identically_named_circuits(aiohttp_server, aiohttp_client, settings: Settings) -> None:
    """Test that identically named circuits (like 'Sufit') get assigned to correct areas."""
    # Track device updates
    device_updates = []
    
    class FakeHAWithDevices:
        def __init__(self):
            # Two 'Sufit' devices, both without area yet
            self.devices = [
                {"id": "main", "name": "boneio-r1", "config_entries": ["entry1"], "via_device_id": None, "area_id": None, "labels": []},
                {"id": "dev1", "name": "Sufit", "via_device_id": "main", "area_id": None, "labels": []},
                {"id": "dev2", "name": "Sufit", "via_device_id": "main", "area_id": None, "labels": []},
            ]
        
        def app(self):
            app = web.Application()
            app.router.add_get("/api/websocket", self.ws_handler)
            app.router.add_get("/api/states", self.states)
            return app
        
        async def states(self, request):
            return web.json_response([])
        
        async def ws_handler(self, request):
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            await ws.send_json({"type": "auth_required"})
            await ws.receive_json()
            await ws.send_json({"type": "auth_ok"})
            
            async for msg in ws:
                if msg.type == aiohttp.WSMsgType.TEXT:
                    data = json.loads(msg.data)
                    result = None
                    if data["type"] == "config/floor_registry/list":
                        result = [{"floor_id": "f1", "name": "Parter"}]
                    elif data["type"] == "config/area_registry/list":
                        result = [
                            {"area_id": "salon", "name": "Salon", "floor_id": "f1"},
                            {"area_id": "kuchnia", "name": "Kuchnia", "floor_id": "f1"},
                        ]
                    elif data["type"] == "config/area_registry/create":
                        result = {"area_id": data.get("name", "").lower(), "name": data.get("name")}
                    elif data["type"] == "config/label_registry/list":
                        result = []
                    elif data["type"] == "config/device_registry/list":
                        result = self.devices
                    elif data["type"] == "config/device_registry/update":
                        # Track what areas are being assigned
                        device_updates.append({"device_id": data.get("device_id"), "area_id": data.get("area_id")})
                        result = {}
                    else:
                        result = []
                    await ws.send_json({"id": data["id"], "type": "result", "success": True, "result": result})
            return ws
    
    fake = FakeHAWithDevices()
    srv = await aiohttp_server(fake.app())
    settings.ha_url, settings.ha_token = str(srv.make_url("")).rstrip("/"), "tok"
    c = await aiohttp_client(create_app(settings))
    
    # Send sync request with two 'Sufit' circuits in different areas
    payload = {
        "controllers": [{
            "name": "boneio-r1",
            "node": "boneio-r1",
            "entry": "entry1",
            "children": [
                {"name": "Sufit", "area": "Salon"},
                {"name": "Sufit", "area": "Kuchnia"},
            ]
        }]
    }
    
    r = await c.post("/api/ha/sync", json=payload)
    assert r.status == 200
    
    # Both devices should be updated, with different area_ids
    assert len(device_updates) == 2
    area_ids = {u["area_id"] for u in device_updates}
    assert "salon" in area_ids
    assert "kuchnia" in area_ids
    
    # Each device should get a unique area
    device_ids = [u["device_id"] for u in device_updates]
    assert len(set(device_ids)) == 2  # Two different devices
