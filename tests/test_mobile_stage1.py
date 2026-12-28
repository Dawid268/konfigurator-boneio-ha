"""Mobile stage 1: circuit labels, HA label sync (fake HA), project versioning,
session backups. The fake HA speaks the same WebSocket registry protocol as
tests.test_server.FakeHA but also handles name_by_user device/entity updates
and can be switched into a failing mode."""
from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest
from aiohttp import web

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "konfigurator"))
from app.ha import fnv1a_32bit_hash  # noqa: E402
from app.server import Settings, create_app  # noqa: E402

MAC = "aa:bb:cc:dd:ee:ff"


def _esp_ident(subdevice_id: str) -> list:
    return ["esphome", f"{MAC}_{fnv1a_32bit_hash(subdevice_id)}"]


class FakeLabelHA:
    def __init__(self) -> None:
        self.floors: list[dict] = [{"floor_id": "parter", "name": "Parter", "level": 0}]
        self.areas: list[dict] = [{"area_id": "salon", "name": "Salon", "floor_id": "parter"}]
        self.labels: list[dict] = []
        self.devices: list[dict] = [
            {"id": "main", "name": "boneio-r1", "name_by_user": None, "config_entries": ["entry1"],
             "connections": [["mac", MAC]], "labels": [], "area_id": None},
            {"id": "dev1", "name": "Wyjście 01", "name_by_user": None, "via_device_id": "main",
             "identifiers": [_esp_ident("dev_r1_o01")], "labels": [], "area_id": None},
        ]
        self.entities: list[dict] = [
            {"entity_id": "light.wyjscie_01", "device_id": "dev1", "platform": "esphome",
             "unique_id": "u1", "disabled_by": None, "name_by_user": "Wyjście 01"},
        ]
        self.fail_updates = False

    def app(self) -> web.Application:
        app = web.Application()
        app.router.add_get("/api/websocket", self.ws)
        app.router.add_get("/api/states", self.states)
        return app

    async def states(self, _: web.Request) -> web.Response:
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
                res = {"floor_id": m["name"].lower(), "name": m["name"], "level": m.get("level", 0)}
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
            elif t in ("config/device_registry/update", "config/entity_registry/update"):
                if self.fail_updates:
                    await ws.send_json({"id": m["id"], "type": "result", "success": False,
                                        "error": {"message": "HA odrzuciło aktualizację (test)"}})
                    continue
                if t == "config/device_registry/update":
                    res = next(d for d in self.devices if d["id"] == m["device_id"])
                    res.update({k: v for k, v in m.items() if k in ("area_id", "labels", "name_by_user")})
                else:
                    res = next(e for e in self.entities if e["entity_id"] == m["entity_id"])
                    if "name_by_user" in m:
                        res["name_by_user"] = m["name_by_user"]
            await ws.send_json({"id": m["id"], "type": "result", "success": True, "result": res})
        return ws


@pytest.fixture
def settings(tmp_path: Path) -> Settings:
    (tmp_path / "esphome").mkdir()
    return Settings(config_dir=tmp_path, data_dir=tmp_path / "data", esphome_bin=sys.executable)


def _project() -> dict:
    return {
        "name": "Dom", "schema": 1,
        "floors": [{"id": "parter", "name": "Parter", "level": 0}],
        "areas": [{"id": "salon", "name": "Salon", "floor": "parter"}],
        "controllers": [{"id": "r1", "node": "boneio-r1", "name": "Rozdzielnica R1",
                         "profile": "boneio-gen1-v07", "haEntry": "entry1"}],
        "circuits": [{"id": "r1_o01", "ctrl": "r1", "type": "light", "out": "out_01",
                      "name": "Wyjście 01", "area": "", "labels": ["oświetlenie"],
                      "restore": "ALWAYS_OFF", "unassigned": True}],
        "inputs": [], "keys": {},
    }


async def _client(aiohttp_server, aiohttp_client, settings: Settings, fake: FakeLabelHA | None = None):
    if fake is not None:
        srv = await aiohttp_server(fake.app())
        settings.ha_url, settings.ha_token = str(srv.make_url("")).rstrip("/"), "tok"
    return await aiohttp_client(create_app(settings))


async def _circuit(c, circuit_id: str = "r1_o01") -> dict:
    project = await (await c.get("/api/project")).json()
    return next(x for x in project["circuits"] if x["id"] == circuit_id)


async def test_label_saves_locally_and_syncs_ha_with_new_room(aiohttp_server, aiohttp_client, settings: Settings) -> None:
    fake = FakeLabelHA()
    c = await _client(aiohttp_server, aiohttp_client, settings, fake)
    r = await c.put("/api/project", json=_project())
    assert r.status == 200, await r.text()
    assert (await r.json())["version"] == 1

    r = await c.post("/api/circuits/r1_o01/label", json={"name": "Sufit", "area": "Kuchnia"})
    assert r.status == 200, await r.text()
    body = await r.json()
    assert body["sync"] == "synced" and body["room_created"] is True
    assert body["circuit_id"] == "r1_o01"  # circuit id preserved

    circuit = await _circuit(c)
    assert circuit["name"] == "Sufit" and circuit["area"] == "kuchnia"
    assert "unassigned" not in circuit
    assert circuit["labelSync"]["status"] == "synced"
    assert circuit["ha_device_id"] == "dev1"

    project = await (await c.get("/api/project")).json()
    kuchnia = next(a for a in project["areas"] if a["name"] == "Kuchnia")
    assert kuchnia["ha_id"] == "kuchnia"  # HA area id persisted back
    assert kuchnia["floor"] == "parter"

    dev = next(d for d in fake.devices if d["id"] == "dev1")
    assert dev["name_by_user"] == "Sufit" and dev["area_id"] == "kuchnia"
    assert {a["name"] for a in fake.areas} == {"Salon", "Kuchnia"}
    # Masking entity name follows; entity_id (automations) unchanged.
    assert fake.entities[0]["entity_id"] == "light.wyjscie_01"
    assert fake.entities[0]["name_by_user"] == "Sufit"

    # Existing room by name: no duplicate area in project or HA.
    r = await c.post("/api/circuits/r1_o01/label", json={"name": "Kinkiety", "area": "Salon"})
    assert r.status == 200, await r.text()
    body = await r.json()
    assert body["sync"] == "synced" and body["room_created"] is False
    assert [a["name"] for a in fake.areas].count("Salon") == 1
    assert dev["area_id"] == "salon" and dev["name_by_user"] == "Kinkiety"
    assert fake.entities[0]["name_by_user"] == "Kinkiety"


async def test_label_ha_failure_keeps_label_and_retry_succeeds(aiohttp_server, aiohttp_client, settings: Settings) -> None:
    fake = FakeLabelHA()
    c = await _client(aiohttp_server, aiohttp_client, settings, fake)
    assert (await c.put("/api/project", json=_project())).status == 200

    fake.fail_updates = True
    r = await c.post("/api/circuits/r1_o01/label", json={"name": "Sufit", "area": "Salon"})
    assert r.status == 200, await r.text()  # label saved; HA failure reported, not fatal
    body = await r.json()
    assert body["sync"] == "error" and body["error"]
    circuit = await _circuit(c)
    assert circuit["name"] == "Sufit" and circuit["area"] == "salon"  # local label kept
    assert circuit["labelSync"]["status"] == "error"
    dev = fake.devices[1]
    assert dev["name_by_user"] is None  # HA untouched

    fake.fail_updates = False
    r = await c.post("/api/circuits/r1_o01/label/retry", json={})
    assert r.status == 200, await r.text()
    assert (await r.json())["sync"] == "synced"
    assert dev["name_by_user"] == "Sufit" and dev["area_id"] == "salon"
    assert (await _circuit(c))["labelSync"]["status"] == "synced"

    r = await c.post("/api/circuits/r1_o01/label/retry", json={})
    body = await r.json()
    assert body["sync"] == "synced" and body.get("already") is True  # idempotent


async def test_label_undo_restores_previous_and_resyncs_ha(aiohttp_server, aiohttp_client, settings: Settings) -> None:
    fake = FakeLabelHA()
    c = await _client(aiohttp_server, aiohttp_client, settings, fake)
    assert (await c.put("/api/project", json=_project())).status == 200
    assert (await c.post("/api/circuits/r1_o01/label", json={"name": "Sufit", "area": "Salon"})).status == 200
    assert (await c.post("/api/circuits/r1_o01/label", json={"name": "Kinkiet", "area": "Kuchnia"})).status == 200

    r = await c.post("/api/circuits/r1_o01/label/undo", json={})
    assert r.status == 200, await r.text()
    body = await r.json()
    assert body["undone"] is True and body["name"] == "Sufit" and body["area"] == "salon"
    dev = fake.devices[1]
    assert dev["name_by_user"] == "Sufit" and dev["area_id"] == "salon"
    assert fake.entities[0]["name_by_user"] == "Sufit"

    # Undo again redoes (prev tracks the toggle).
    r = await c.post("/api/circuits/r1_o01/label/undo", json={})
    assert (await r.json())["name"] == "Kinkiet"


async def test_full_sync_pushes_pending_label_instead_of_old_ha_name(aiohttp_server, aiohttp_client, settings: Settings) -> None:
    fake = FakeLabelHA()
    c = await _client(aiohttp_server, aiohttp_client, settings, fake)
    assert (await c.put("/api/project", json=_project())).status == 200
    fake.fail_updates = True
    r = await c.post("/api/circuits/r1_o01/label", json={"name": "Nowy sufit", "area": "Salon"})
    assert (await r.json())["sync"] == "error"
    fake.fail_updates = False

    payload = {
        "floors": [{"id": "parter", "name": "Parter", "level": 0, "ha_id": "parter"}],
        "areas": [{"id": "salon", "name": "Salon", "floor": "Parter", "floor_ref": "parter", "ha_id": "salon"}],
        "labels": [],
        "controllers": [{"id": "r1", "node": "boneio-r1", "name": "Rozdzielnica R1", "entry": "entry1",
                         "children": [{"name": "Nowy sufit", "area": "Salon", "labels": [],
                                       "circuit_id": "r1_o01", "esphome_device_id": "dev_r1_o01",
                                       "ha_device_id": "dev1", "label_sync": "error"}]}],
        "automations": "",
    }
    r = await c.post("/api/ha/sync", json=payload)
    assert r.status == 200, await r.text()
    resp = await r.json()
    assert resp["mappings"][0]["label_synced"] is True
    dev = fake.devices[1]
    assert dev["name_by_user"] == "Nowy sufit"  # old HA name "Wyjście 01" not restored
    assert fake.entities[0]["name_by_user"] == "Nowy sufit"
    assert (await _circuit(c))["labelSync"]["status"] == "synced"  # persisted server-side


async def test_stale_browser_put_conflicts_after_phone_label(aiohttp_client, settings: Settings) -> None:
    c = await aiohttp_client(create_app(settings))  # no HA configured: label sync stays "saved"
    r = await c.put("/api/project", json=_project())
    assert (await r.json())["version"] == 1
    laptop_view = await (await c.get("/api/project")).json()  # laptop loaded _version 1

    r = await c.post("/api/circuits/r1_o01/label", json={"name": "Sufit z telefonu", "area": "Salon"})
    assert r.status == 200, await r.text()
    assert (await r.json())["sync"] == "saved"

    stale = json.loads(json.dumps(laptop_view))
    stale["circuits"][0]["name"] = "Stara nazwa z laptopa"
    r = await c.put("/api/project", json=stale)
    assert r.status == 409, await r.text()
    assert "project_conflict" in await r.text()
    assert (await _circuit(c))["name"] == "Sufit z telefonu"  # phone label preserved

    # A save based on the current version goes through and keeps the label.
    current = await (await c.get("/api/project")).json()
    current["name"] = "Dom po remoncie"
    r = await c.put("/api/project", json=current)
    assert r.status == 200, await r.text()
    assert (await _circuit(c))["name"] == "Sufit z telefonu"
    assert (await (await c.get("/api/project")).json())["name"] == "Dom po remoncie"

    # Legacy clients without _version keep working (old projects/clients).
    legacy = {k: v for k, v in current.items() if k != "_version"}
    legacy["name"] = "Dom (stary klient)"
    assert (await c.put("/api/project", json=legacy)).status == 200


async def test_session_backup_survives_following_labels(aiohttp_client, settings: Settings) -> None:
    c = await aiohttp_client(create_app(settings))
    assert (await c.put("/api/project", json=_project())).status == 200
    r = await c.post("/api/backups/projects/mobile-session", json={})
    assert r.status == 200, await r.text()
    created = (await r.json())["created"]
    assert created and "mobile-session" in created

    for name in ("Sufit", "Kinkiet", "Lampa"):
        assert (await c.post("/api/circuits/r1_o01/label", json={"name": name, "area": "Salon"})).status == 200

    assert (settings.project_backup_dir / created).exists()  # labels did not wipe it
    backup = await (await c.get(f"/api/backups/projects/{created}")).json()
    assert backup["circuits"][0]["name"] == "Wyjście 01"  # restorable pre-session state


async def test_label_endpoint_validation(aiohttp_client, settings: Settings) -> None:
    c = await aiohttp_client(create_app(settings))
    assert (await c.post("/api/circuits/r1_o01/label", json={"name": "X"})).status == 404  # no project yet
    assert (await c.put("/api/project", json=_project())).status == 200
    assert (await c.post("/api/circuits/nie_ma/label", json={"name": "X"})).status == 404
    assert (await c.post("/api/circuits/r1_o01/label", json={"name": "  "})).status == 400
    assert (await c.post("/api/circuits/r1_o01/label", json={"name": "X", "area_id": "brak"})).status == 400
    assert (await c.post("/api/circuits/r1_o01/label/retry", json={})).status == 200  # saved (no HA)
    assert (await c.post("/api/circuits/r1_o01/label/undo", json={})).status == 409  # no prev label
