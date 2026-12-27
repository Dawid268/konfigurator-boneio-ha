"""Stage 1: project/ESPHome backups, manifest restore, job timeout/conflicts, HA automation backups."""
from __future__ import annotations

import asyncio
import json
import os
import stat
import sys
import time
from pathlib import Path

import aiohttp
import pytest
from aiohttp import web

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "konfigurator"))
import app.server as server_mod  # noqa: E402
from app.server import Settings, create_app, create_project_backup, get_project_backup  # noqa: E402

GEN = "# Test — wygenerowane przez Konfigurator instalacji.\n"


@pytest.fixture
def settings(tmp_path: Path) -> Settings:
    (tmp_path / "esphome").mkdir()
    return Settings(config_dir=tmp_path, data_dir=tmp_path / "data", esphome_bin=sys.executable)


def _mode(path: Path) -> int:
    return stat.S_IMODE(path.stat().st_mode)


def _write_backup_file(settings: Settings, filename: str, project: dict, reason: str, age_days: float = 0) -> Path:
    settings.project_backup_dir.mkdir(parents=True, exist_ok=True)
    path = settings.project_backup_dir / filename
    data = {**project, "_backup_time": filename[:15], "_backup_reason": reason}
    path.write_text(json.dumps(data), encoding="utf-8")
    if age_days:
        when = time.time() - age_days * 86400
        os.utime(path, (when, when))
    return path


# ---------------------------------------------------------------- project backups: every reason, old names
@pytest.mark.parametrize("reason", ["before-save", "before-deploy", "before-restore", "before-replace", "manual", "auto"])
async def test_every_backup_reason_is_readable_restorable_and_deletable(aiohttp_client, settings: Settings, reason: str) -> None:
    c = await aiohttp_client(create_app(settings))
    project = {"name": f"P-{reason}", "controllers": [{"id": "c1", "node": "boneio-r1"}], "circuits": [], "inputs": []}
    filename = f"20200102-030405-{reason}-abcd1234.json"
    _write_backup_file(settings, filename, project, reason)

    r = await c.get(f"/api/backups/projects/{filename}")
    assert r.status == 200
    assert (await r.json())["name"] == f"P-{reason}"

    r = await c.post(f"/api/backups/projects/{filename}/restore")
    assert r.status == 200, await r.text()
    assert (await (await c.get("/api/project")).json())["name"] == f"P-{reason}"
    # restoring must not delete the source copy (retention + before-restore copy both ran)
    assert (settings.project_backup_dir / filename).exists()

    r = await c.delete(f"/api/backups/projects/{filename}")
    assert r.status == 200
    assert not (settings.project_backup_dir / filename).exists()
    assert (await c.get(f"/api/backups/projects/{filename}")).status == 404


def test_project_backup_name_validation_blocks_traversal(settings: Settings) -> None:
    assert get_project_backup(settings, "../20200102-030405-manual-abcd1234.json") is None
    assert get_project_backup(settings, "20200102-030405-manual-abcd1234.json.bak") is None
    assert get_project_backup(settings, "reczny.json") is None


async def test_two_project_backups_in_same_second_are_unique(settings: Settings) -> None:
    project = {"name": "Dom", "controllers": []}
    first = create_project_backup(settings, project, "before-deploy")
    second = create_project_backup(settings, project, "before-deploy")
    assert first and second and first != second
    assert get_project_backup(settings, first)["name"] == "Dom"
    assert get_project_backup(settings, second)["name"] == "Dom"
    # frequent autosave with identical (newest) content is still deduplicated
    assert create_project_backup(settings, project, "before-save") is None
    # ...but returning to older content after a different newest copy creates a fresh copy
    other = {"name": "Inny", "controllers": []}
    assert create_project_backup(settings, other, "before-save") is not None
    assert create_project_backup(settings, project, "before-save") is not None


def test_project_backup_permissions(settings: Settings) -> None:
    filename = create_project_backup(settings, {"name": "Dom", "controllers": [], "keys": {"n": "klucz"}}, "manual")
    assert filename
    assert _mode(settings.project_backup_dir / filename) == 0o600
    assert _mode(settings.project_backup_dir) == 0o700
    assert _mode(settings.backup_dir) == 0o700


def test_retention_keeps_manual_newest_and_just_created(settings: Settings, monkeypatch: pytest.MonkeyPatch) -> None:
    manual_old = _write_backup_file(settings, "20200101-000000-manual-aaaa1111.json", {"name": "Reczna", "controllers": []}, "manual", age_days=60)
    auto_old = _write_backup_file(settings, "20200102-000000-auto-bbbb2222.json", {"name": "Auto", "controllers": []}, "auto", age_days=60)
    monkeypatch.setattr(server_mod, "MAX_PROJECT_BACKUPS", 1)

    filename = create_project_backup(settings, {"name": "Nowy", "controllers": []}, "before-deploy")
    assert filename
    assert manual_old.exists()  # manual copies are never retention-deleted, even when expired
    assert not auto_old.exists()  # expired automatic copy is removed
    assert (settings.project_backup_dir / filename).exists()


# ---------------------------------------------------------------- failed backup blocks the operation
async def test_failed_backup_blocks_changed_save_but_not_unchanged(aiohttp_client, settings: Settings, monkeypatch: pytest.MonkeyPatch) -> None:
    c = await aiohttp_client(create_app(settings))
    v1 = {"name": "V1", "controllers": []}
    assert (await c.put("/api/project", json=v1)).status == 200

    def boom(*_args, **_kwargs):  # noqa: ANN001
        raise OSError("disk full (test)")

    monkeypatch.setattr(server_mod, "create_project_backup", boom)
    r = await c.put("/api/project", json={"name": "V2", "controllers": []})
    assert r.status == 500
    assert "kopii" in await r.text()
    assert (await (await c.get("/api/project")).json())["name"] == "V1"

    # unchanged content: no copy needed, save is not blocked
    assert (await c.put("/api/project", json=v1)).status == 200


async def test_failed_backup_blocks_apply_without_writing(aiohttp_client, settings: Settings, monkeypatch: pytest.MonkeyPatch) -> None:
    c = await aiohttp_client(create_app(settings))
    assert (await c.put("/api/project", json={"name": "Dom", "controllers": []})).status == 200
    esp = settings.esphome_dir
    (esp / "r1.yaml").write_text(GEN + "old: 1\n")

    def boom(*_args, **_kwargs):  # noqa: ANN001
        raise OSError("disk full (test)")

    monkeypatch.setattr(server_mod, "create_project_backup", boom)
    r = await c.post("/api/apply", json={"files": [{"path": "r1.yaml", "content": GEN + "new: 2\n"}], "secrets": {}})
    assert r.status == 500
    assert (esp / "r1.yaml").read_text() == GEN + "old: 1\n"


async def test_before_replace_endpoint(aiohttp_client, settings: Settings) -> None:
    c = await aiohttp_client(create_app(settings))
    r = await c.post("/api/backups/projects/before-replace")
    assert r.status == 200 and (await r.json())["created"] is None

    assert (await c.put("/api/project", json={"name": "Dom", "controllers": []})).status == 200
    r = await c.post("/api/backups/projects/before-replace")
    assert r.status == 200
    created = (await r.json())["created"]
    assert created and "before-replace" in created
    assert (await (await c.get(f"/api/backups/projects/{created}")).json())["name"] == "Dom"
    assert _mode(settings.data_dir / "projekt.json") == 0o600


async def test_before_replace_uses_browser_project(aiohttp_client, settings: Settings) -> None:
    c = await aiohttp_client(create_app(settings))
    assert (await c.put("/api/project", json={"name": "V1-server", "controllers": []})).status == 200
    # browser project (autosave may not have reached the server yet) is what gets backed up
    r = await c.post("/api/backups/projects/before-replace", json={"name": "V2-browser", "controllers": []})
    assert r.status == 200, await r.text()
    created = (await r.json())["created"]
    assert created and "before-replace" in created
    assert (await (await c.get(f"/api/backups/projects/{created}")).json())["name"] == "V2-browser"


async def test_apply_backup_uses_browser_project(aiohttp_client, settings: Settings) -> None:
    c = await aiohttp_client(create_app(settings))
    assert (await c.put("/api/project", json={"name": "V1-server", "controllers": []})).status == 200
    r = await c.post("/api/apply", json={"files": [], "secrets": {}, "project": {"name": "V2-browser", "controllers": []}})
    assert r.status == 200, await r.text()
    project_backup = (await r.json())["project_backup"]
    assert project_backup and "before-deploy" in project_backup
    assert (await (await c.get(f"/api/backups/projects/{project_backup}")).json())["name"] == "V2-browser"


# ---------------------------------------------------------------- ESPHome backups with manifest
async def test_esphome_manifest_restore_removes_new_files_and_restores_own_yaml(aiohttp_client, settings: Settings) -> None:
    c = await aiohttp_client(create_app(settings))
    assert (await c.put("/api/project", json={"name": "Dom", "controllers": [{"id": "c1", "node": "r1"}]})).status == 200
    esp = settings.esphome_dir
    (esp / "r1.yaml").write_text(GEN + "old: r1\n")
    (esp / "konfigurator").mkdir()
    (esp / "konfigurator" / "r1_wlasne.yaml").write_text("old: wlasne\n")

    files = [
        {"path": "r1.yaml", "content": GEN + "new: r1\n"},
        {"path": "r2.yaml", "content": GEN + "new: r2\n"},
        {"path": "konfigurator/r1_wlasne.yaml", "content": "new: wlasne\n"},
    ]
    r = await c.post("/api/apply", json={"files": files, "secrets": {"r1_api_key": "klucz"}})
    assert r.status == 200, await r.text()
    res = await r.json()
    assert res["backup"] and "before-deploy" in (res["project_backup"] or "")
    assert (esp / "r2.yaml").exists() and (esp / "secrets.yaml").exists()
    assert _mode(esp / "secrets.yaml") == 0o600

    dirname = Path(res["backup"]).name
    backup_path = settings.esphome_backup_dir / dirname
    assert _mode(backup_path) == 0o700
    assert _mode(backup_path / "r1.yaml") == 0o600
    assert not (backup_path / "secrets.yaml").exists()  # did not exist before this write
    manifest = json.loads((backup_path / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["project_backup"] == res["project_backup"]
    assert set(manifest["created"]) == {"r2.yaml", "secrets.yaml"}
    assert "konfigurator/r1_wlasne.yaml" in manifest["files"]

    listed = {b["dirname"]: b for b in await (await c.get("/api/backups/esphome")).json()}
    assert listed[dirname]["project_backup"] == res["project_backup"]
    assert "konfigurator/r1_wlasne.yaml" in listed[dirname]["files"]

    r = await c.post(f"/api/backups/esphome/{dirname}/restore")
    assert r.status == 200, await r.text()
    out = await r.json()
    assert set(out["removed"]) == {"r2.yaml", "secrets.yaml"}
    assert (esp / "r1.yaml").read_text() == GEN + "old: r1\n"
    assert (esp / "konfigurator" / "r1_wlasne.yaml").read_text() == "old: wlasne\n"
    assert not (esp / "r2.yaml").exists()
    assert not (esp / "secrets.yaml").exists()
    assert out["current_backup"]  # pre-restore snapshot was saved

    # restoring the pre-restore snapshot brings back the applied state
    pre = Path(out["current_backup"]).name
    assert (await c.post(f"/api/backups/esphome/{pre}/restore")).status == 200
    assert (esp / "r2.yaml").exists() and (esp / "konfigurator" / "r1_wlasne.yaml").read_text() == "new: wlasne\n"


async def test_esphome_legacy_backup_restore_includes_konfigurator(aiohttp_client, settings: Settings) -> None:
    c = await aiohttp_client(create_app(settings))
    esp = settings.esphome_dir
    legacy = settings.esphome_backup_dir / "20200101-010101"
    (legacy / "konfigurator").mkdir(parents=True)
    (legacy / "r1.yaml").write_text("legacy: r1\n")
    (legacy / "konfigurator" / "x.yaml").write_text("legacy: wlasne\n")
    (esp / "r1.yaml").write_text("current: r1\n")

    r = await c.post("/api/backups/esphome/20200101-010101/restore")
    assert r.status == 200, await r.text()
    assert set((await r.json())["restored"]) == {"r1.yaml", "konfigurator/x.yaml"}
    assert (esp / "r1.yaml").read_text() == "legacy: r1\n"
    assert (esp / "konfigurator" / "x.yaml").read_text() == "legacy: wlasne\n"
    # source backup was not deleted by retention
    assert legacy.exists()


async def test_two_esphome_backups_same_second_are_unique(aiohttp_client, settings: Settings) -> None:
    c = await aiohttp_client(create_app(settings))
    await c.put("/api/project", json={"name": "Dom", "controllers": []})
    dirnames = []
    for value in ("v1", "v2", "v3"):
        r = await c.post("/api/apply", json={"files": [{"path": "r1.yaml", "content": GEN + f"v: {value}\n"}], "secrets": {}})
        assert r.status == 200, await r.text()
        dirnames.append(Path((await r.json())["backup"]).name)
    assert len(set(dirnames)) == 3


def test_esphome_retention_protects_restore_source(settings: Settings) -> None:
    base = settings.esphome_backup_dir
    names = ["20200101-000000-aaaa01", "20200102-000000-bbbb02", "20200103-000000-cccc03", "20200104-000000-dddd04"]
    for name in names:
        d = base / name
        d.mkdir(parents=True)
        (d / "r1.yaml").write_text(GEN + "x: 1\n")
        when = time.time() - 60 * 86400
        os.utime(d, (when, when))
    server_mod.cleanup_esphome_backups(settings, protected={names[1]})
    assert (base / names[1]).exists()  # restore source protected although expired
    assert not (base / names[2]).exists()  # neither newest/oldest nor protected, and expired


# ---------------------------------------------------------------- ESPHome jobs: timeout + conflict
def _sleep_script(tmp_path: Path, seconds: int) -> Path:
    script = tmp_path / "fake-esphome"
    script.write_text(f"#!/bin/sh\nsleep {seconds}\n", encoding="utf-8")
    script.chmod(0o755)
    return script


async def test_job_timeout_kills_silent_process(aiohttp_client, settings: Settings, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    settings.esphome_bin = str(_sleep_script(tmp_path, 60))
    (settings.esphome_dir / "r1.yaml").write_text(GEN)
    monkeypatch.setattr(server_mod, "JOB_TIMEOUT_S", 1)
    c = await aiohttp_client(create_app(settings))
    job = (await (await c.post("/api/esphome/validate/r1")).json())["job"]
    status = "running"
    for _ in range(120):
        st = await (await c.get(f"/api/jobs/{job}")).json()
        status = st["status"]
        if status != "running":
            break
        await asyncio.sleep(0.05)
    assert status == "error"
    assert any("TIMEOUT" in line for line in st["lines"])


async def test_parallel_job_for_same_node_is_rejected(aiohttp_client, settings: Settings, tmp_path: Path) -> None:
    settings.esphome_bin = str(_sleep_script(tmp_path, 30))
    (settings.esphome_dir / "r1.yaml").write_text(GEN)
    (settings.esphome_dir / "r2.yaml").write_text(GEN)
    c = await aiohttp_client(create_app(settings))
    first = await c.post("/api/esphome/validate/r1")
    assert first.status == 200
    first_job = (await first.json())["job"]
    assert (await c.post("/api/esphome/validate/r1")).status == 409
    assert (await c.post("/api/esphome/install/r1", json={"address": "OTA"})).status == 409
    other = await c.post("/api/esphome/validate/r2")
    assert other.status == 200
    other_job = (await other.json())["job"]
    await c.delete(f"/api/jobs/{first_job}")
    await c.delete(f"/api/jobs/{other_job}")


# ---------------------------------------------------------------- HA automation backups
class FakeHA2:
    def __init__(self) -> None:
        self.automations: dict[str, dict] = {
            "ks_old": {"id": "ks_old", "alias": "Stara", "triggers": [], "actions": []},
            "ks_change": {"id": "ks_change", "alias": "Przed", "triggers": [], "actions": []},
            "moja": {"id": "moja", "alias": "Moja", "triggers": [], "actions": []},
        }

    def app(self) -> web.Application:
        app = web.Application()
        app.router.add_get("/api/websocket", self.ws)
        app.router.add_get("/api/states", self.states)
        app.router.add_route("*", "/api/config/automation/config/{id}", self.automation)
        return app

    async def ws(self, request: web.Request) -> web.WebSocketResponse:
        ws = web.WebSocketResponse()
        await ws.prepare(request)
        await ws.send_json({"type": "auth_required"})
        await ws.receive_json()
        await ws.send_json({"type": "auth_ok"})
        async for msg in ws:
            if msg.type != aiohttp.WSMsgType.TEXT:
                continue
            m = json.loads(msg.data)
            res: list = []
            await ws.send_json({"id": m["id"], "type": "result", "success": True, "result": res})
        return ws

    async def states(self, _: web.Request) -> web.Response:
        return web.json_response([{"entity_id": f"automation.{k}", "attributes": {"id": k}} for k in self.automations])

    async def automation(self, request: web.Request) -> web.Response:
        aid = request.match_info["id"]
        if request.method == "POST":
            self.automations[aid] = await request.json()
            return web.json_response({"result": "ok"})
        if request.method == "DELETE":
            self.automations.pop(aid, None)
            return web.json_response({"result": "ok"})
        return web.json_response(self.automations.get(aid, {}))


async def test_ha_automation_backup_before_sync_and_restore(aiohttp_server, aiohttp_client, settings: Settings) -> None:
    fake = FakeHA2()
    srv = await aiohttp_server(fake.app())
    settings.ha_url, settings.ha_token = str(srv.make_url("")).rstrip("/"), "tok"
    c = await aiohttp_client(create_app(settings))
    payload = {"floors": [], "areas": [], "labels": [], "controllers": [],
               "automations": "- id: ks_change\n  alias: Po\n  triggers: []\n  actions: []\n- id: ks_new\n  alias: Nowa\n  triggers: []\n  actions: []\n"}
    r = await c.post("/api/ha/sync", json=payload)
    assert r.status == 200, await r.text()
    # without confirmation the stale ks_old is kept (and therefore not backed up as deleted)
    assert set(fake.automations) == {"ks_change", "ks_new", "ks_old", "moja"}
    assert fake.automations["ks_change"]["alias"] == "Po"

    r = await c.post("/api/ha/sync", json={**payload, "confirm_delete_stale": True})
    assert r.status == 200, await r.text()
    assert set(fake.automations) == {"ks_change", "ks_new", "moja"}

    backups = await (await c.get("/api/ha/automation-backups")).json()
    assert len(backups) == 2
    assert set(backups[0]["ids"]) == {"ks_old"}  # confirmed deletion
    assert set(backups[1]["ids"]) == {"ks_change"}  # only changed/deleted ks_ ones
    assert _mode(settings.ha_automation_backup_dir / backups[0]["filename"]) == 0o600

    r = await c.post(f"/api/ha/automation-backups/{backups[0]['filename']}/restore")
    assert r.status == 200, await r.text()
    r = await c.post(f"/api/ha/automation-backups/{backups[1]['filename']}/restore")
    assert r.status == 200, await r.text()
    assert fake.automations["ks_old"]["alias"] == "Stara"
    assert fake.automations["ks_change"]["alias"] == "Przed"
    assert fake.automations["moja"]["alias"] == "Moja"
    assert (await c.post("/api/ha/automation-backups/../x.json/restore")).status in (400, 404, 405)


async def test_ha_automations_endpoint_is_readonly(aiohttp_server, aiohttp_client, settings: Settings) -> None:
    fake = FakeHA2()
    srv = await aiohttp_server(fake.app())
    settings.ha_url, settings.ha_token = str(srv.make_url("")).rstrip("/"), "tok"
    c = await aiohttp_client(create_app(settings))
    r = await c.get("/api/ha/automations")
    assert r.status == 200, await r.text()
    assert {a["id"] for a in await r.json()} == {"ks_old", "ks_change"}  # only ks_, user's own excluded
    assert set(fake.automations) == {"ks_old", "ks_change", "moja"}  # nothing written/deleted
