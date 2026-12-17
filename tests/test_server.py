"""Backend tests: file planning/writing, secrets merge, job runner, and HA sync against a fake Home Assistant."""
from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest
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
    assert set(fake.automations) == {"ks_a1", "moja"}  # stale generated one removed, user's own kept
    # second run changes nothing
    await c.post("/api/ha/sync", json=payload)
    assert len(fake.areas) == 2 and len(fake.labels) == 1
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
