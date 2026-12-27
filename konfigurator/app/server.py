"""Konfigurator instalacji boneIO — backend.

Runs as a Home Assistant add-on (ingress, Supervisor token) or standalone:
    python -m app.server --config /path/to/homeassistant/config --ha-url http://ha:8123 --ha-token XXX

It serves the web UI and does what the browser cannot: writes ESPHome files, runs `esphome config/run`
and talks to Home Assistant. All generation happens in the browser (js/gen.js); the backend only
receives finished files, so there is a single source of truth for YAML.
"""
from __future__ import annotations

import argparse
import asyncio
import difflib
import json
import logging
import os
import re
import shutil
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path

from aiohttp import web

from .ha import HA, HAError
from .ai import AIAssistant, AIConfig, AIError, load_ai_config, save_ai_config

_LOG = logging.getLogger("konfigurator")
WEB_DIR = Path(__file__).parent / "web"
GENERATED_MARK = "wygenerowane przez Konfigurator"
SAFE_PATH = re.compile(r"^(konfigurator/)?[a-z0-9][a-z0-9_-]*\.yaml$")
SECRET_KEY = re.compile(r"^[a-z0-9_]+$")
NODE = re.compile(r"^[a-z0-9][a-z0-9-]*$")
MAX_JOB_LINES = 4000


@dataclass
class Settings:
    config_dir: Path
    data_dir: Path
    esphome_bin: str = "esphome"
    ha_url: str | None = None
    ha_token: str | None = None

    @property
    def esphome_dir(self) -> Path:
        return self.config_dir / "esphome"


@dataclass
class Job:
    id: str
    title: str
    lines: list[str] = field(default_factory=list)
    status: str = "running"  # running | ok | error
    started: float = field(default_factory=time.time)
    proc: asyncio.subprocess.Process | None = None

    def add(self, line: str) -> None:
        self.lines.append(line.rstrip("\n"))
        if len(self.lines) > MAX_JOB_LINES:
            del self.lines[: len(self.lines) - MAX_JOB_LINES]


# ---------------------------------------------------------------- files
def safe_target(base: Path, rel: str) -> Path:
    if not SAFE_PATH.match(rel or ""):
        raise web.HTTPBadRequest(text=f"Niedozwolona ścieżka: {rel!r}")
    target = (base / rel).resolve()
    if base.resolve() not in target.parents:
        raise web.HTTPBadRequest(text=f"Niedozwolona ścieżka: {rel!r}")
    return target


def merge_secrets(text: str, values: dict[str, str]) -> tuple[str, list[str]]:
    """Set keys in secrets.yaml text, keeping comments and unrelated keys. Returns new text and changed keys."""
    lines = text.splitlines()
    changed = []
    for key, val in values.items():
        if not SECRET_KEY.match(key):
            raise web.HTTPBadRequest(text=f"Niedozwolona nazwa sekretu: {key!r}")
        new = f'{key}: "{val}"'
        pat = re.compile(rf"^{re.escape(key)}\s*:")
        idx = next((i for i, ln in enumerate(lines) if pat.match(ln)), None)
        if idx is None:
            lines.append(new)
            changed.append(key)
        elif lines[idx].strip() != new:
            lines[idx] = new
            changed.append(key)
    return ("\n".join(lines) + "\n") if lines else "", changed


def plan_files(s: Settings, files: list[dict], secrets: dict[str, str]) -> list[dict]:
    out = []
    for f in files:
        target = safe_target(s.esphome_dir, f["path"])
        old = target.read_text(encoding="utf-8") if target.exists() else None
        status = "new" if old is None else ("same" if old == f["content"] else "changed")
        foreign = old is not None and not f["path"].startswith("konfigurator/") and GENERATED_MARK not in old[:400]
        diff = "" if status != "changed" else "".join(difflib.unified_diff(
            old.splitlines(True), f["content"].splitlines(True), f"obecny/{f['path']}", f"nowy/{f['path']}", n=2))
        out.append({"path": f["path"], "status": status, "foreign": foreign, "diff": diff[:60000]})
    sec_path = s.esphome_dir / "secrets.yaml"
    old = sec_path.read_text(encoding="utf-8") if sec_path.exists() else ""
    _, changed = merge_secrets(old, secrets)
    out.append({"path": "secrets.yaml", "status": "changed" if changed else "same", "foreign": False,
                "diff": "".join(f"~ {k}\n" for k in changed)})  # values never shown
    return out


def apply_files(s: Settings, files: list[dict], secrets: dict[str, str], force: list[str]) -> dict:
    plan = {p["path"]: p for p in plan_files(s, files, secrets)}
    blocked = [p for p, v in plan.items() if v["foreign"] and p not in force]
    if blocked:
        raise web.HTTPConflict(text=json.dumps({"blocked": blocked}), content_type="application/json")
    backup = s.esphome_dir / ".konfigurator-kopie" / time.strftime("%Y%m%d-%H%M%S")
    written = []
    for f in files:
        if plan[f["path"]]["status"] == "same":
            continue
        target = safe_target(s.esphome_dir, f["path"])
        target.parent.mkdir(parents=True, exist_ok=True)
        if target.exists():
            (backup / f["path"]).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(target, backup / f["path"])
        target.write_text(f["content"], encoding="utf-8")
        written.append(f["path"])
    sec_path = s.esphome_dir / "secrets.yaml"
    old = sec_path.read_text(encoding="utf-8") if sec_path.exists() else ""
    new, changed = merge_secrets(old, secrets)
    if changed:
        s.esphome_dir.mkdir(parents=True, exist_ok=True)
        if sec_path.exists():
            backup.mkdir(parents=True, exist_ok=True)
            shutil.copy2(sec_path, backup / "secrets.yaml")
        sec_path.write_text(new, encoding="utf-8")
        written.append("secrets.yaml")
    return {"written": written, "backup": str(backup.relative_to(s.config_dir)) if backup.exists() else None}


# ---------------------------------------------------------------- app
INGRESS_IP = "172.30.32.2"


def create_app(s: Settings, ingress_only: bool = False) -> web.Application:
    @web.middleware
    async def only_ingress(request: web.Request, handler):  # type: ignore[no-untyped-def]
        # As an add-on the UI is reachable only through HA ingress, which already checked who the user is.
        if ingress_only and request.remote != INGRESS_IP:
            raise web.HTTPForbidden(text="Dostęp tylko przez panel Home Assistant")
        return await handler(request)

    app = web.Application(client_max_size=8 * 1024 * 1024, middlewares=[only_ingress])
    jobs: dict[str, Job] = {}
    ha = HA(s.ha_url, s.ha_token, s.config_dir)
    routes = web.RouteTableDef()
    project_file = s.data_dir / "projekt.json"

    async def body(request: web.Request) -> dict:
        try:
            return await request.json()
        except ValueError as e:
            raise web.HTTPBadRequest(text="Niepoprawny JSON") from e

    # ---- AI assistant
    ai_config = load_ai_config(s.data_dir)
    ai = AIAssistant(ai_config)

    @routes.get("/api/status")
    async def status(_: web.Request) -> web.Response:
        return web.json_response({
            "mode": "server", "ha": ha.available, "esphome": shutil.which(s.esphome_bin) is not None,
            "esphome_dir": str(s.esphome_dir), "has_project": project_file.exists(),
            "esphome_dir_exists": s.esphome_dir.is_dir(),
            "ai": ai_config.to_safe_dict(),
        })

    @routes.get("/api/project")
    async def get_project(_: web.Request) -> web.Response:
        if not project_file.exists():
            return web.json_response(None)
        return web.Response(text=project_file.read_text(encoding="utf-8"), content_type="application/json")

    @routes.put("/api/project")
    async def put_project(request: web.Request) -> web.Response:
        data = await body(request)
        if not isinstance(data, dict) or "controllers" not in data:
            raise web.HTTPBadRequest(text="To nie jest projekt")
        s.data_dir.mkdir(parents=True, exist_ok=True)
        tmp = project_file.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
        tmp.replace(project_file)
        return web.json_response({"ok": True, "saved": time.time()})

    @routes.post("/api/plan")
    async def plan(request: web.Request) -> web.Response:
        d = await body(request)
        return web.json_response(plan_files(s, d.get("files", []), d.get("secrets", {})))

    @routes.post("/api/apply")
    async def apply(request: web.Request) -> web.Response:
        d = await body(request)
        return web.json_response(apply_files(s, d.get("files", []), d.get("secrets", {}), d.get("force", [])))

    # ---- ESPHome jobs
    async def run_job(job: Job, *args: str) -> None:
        job.add("$ esphome " + " ".join(args))
        try:
            job.proc = await asyncio.create_subprocess_exec(
                s.esphome_bin, *args, cwd=s.esphome_dir, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
                env={**os.environ, "PYTHONUNBUFFERED": "1", "ESPHOME_NO_COLOR": "1"})
            assert job.proc.stdout
            async for raw in job.proc.stdout:
                job.add(re.sub(r"\x1b\[[0-9;]*m", "", raw.decode("utf-8", "replace")))
            rc = await job.proc.wait()
            job.status = "ok" if rc == 0 else "error"
            job.add(f"[koniec, kod {rc}]")
        except FileNotFoundError:
            job.status = "error"
            job.add("Nie znaleziono programu esphome w tym kontenerze.")
        except Exception as e:  # noqa: BLE001 - reported to the user
            job.status = "error"
            job.add(f"Błąd: {e}")

    def start(title: str, *args: str) -> web.Response:
        job = Job(uuid.uuid4().hex[:12], title)
        jobs[job.id] = job
        asyncio.get_running_loop().create_task(run_job(job, *args))
        return web.json_response({"job": job.id})

    def node_file(request: web.Request) -> str:
        node = request.match_info["node"]
        if not NODE.match(node) or not (s.esphome_dir / f"{node}.yaml").exists():
            raise web.HTTPNotFound(text=f"Brak pliku {node}.yaml — najpierw zapisz pliki")
        return f"{node}.yaml"

    @routes.post("/api/esphome/validate/{node}")
    async def validate(request: web.Request) -> web.Response:
        return start(f"Sprawdzenie {request.match_info['node']}", "config", node_file(request))

    @routes.post("/api/esphome/install/{node}")
    async def install(request: web.Request) -> web.Response:
        f = node_file(request)
        d = await body(request) if request.can_read_body else {}
        device = str(d.get("address") or "OTA")
        if not re.match(r"^[A-Za-z0-9_.:-]+$", device):
            raise web.HTTPBadRequest(text="Niepoprawny adres")
        return start(f"Wgrywanie {request.match_info['node']}", "run", f, "--no-logs", "--device", device)

    @routes.get("/api/jobs/{id}")
    async def job_get(request: web.Request) -> web.Response:
        job = jobs.get(request.match_info["id"])
        if not job:
            raise web.HTTPNotFound()
        since = int(request.query.get("since", 0))
        return web.json_response({"status": job.status, "title": job.title, "lines": job.lines[since:], "next": len(job.lines)})

    @routes.delete("/api/jobs/{id}")
    async def job_stop(request: web.Request) -> web.Response:
        job = jobs.get(request.match_info["id"])
        if job and job.proc and job.status == "running":
            job.proc.terminate()
        return web.json_response({"ok": True})

    # ---- Home Assistant
    def need_ha() -> None:
        if not ha.available:
            raise web.HTTPServiceUnavailable(text="Brak połączenia z Home Assistant (uruchom jako dodatek albo podaj --ha-url i --ha-token)")

    @routes.get("/api/ha/devices")
    async def ha_devices(_: web.Request) -> web.Response:
        return web.json_response(ha.esphome_devices())

    @routes.get("/api/ha/key/{entry}")
    async def ha_key(request: web.Request) -> web.Response:
        # Lets the user keep a controller's existing API key instead of re-keying it.
        return web.json_response({"key": ha.esphome_key(request.match_info["entry"])})

    @routes.post("/api/ha/sync")
    async def ha_sync(request: web.Request) -> web.Response:
        need_ha()
        try:
            return web.json_response({"log": await ha.sync(await body(request))})
        except HAError as e:
            raise web.HTTPBadGateway(text=str(e)) from e

    @routes.post("/api/ha/add")
    async def ha_add(request: web.Request) -> web.Response:
        need_ha()
        d = await body(request)
        try:
            return web.json_response({"result": await ha.add_esphome(str(d["host"]), str(d["key"]), int(d.get("port", 6053)))})
        except HAError as e:
            raise web.HTTPBadGateway(text=str(e)) from e

    # ---- AI assistant endpoints
    @routes.get("/api/ai/config")
    async def ai_config_get(_: web.Request) -> web.Response:
        return web.json_response(ai_config.to_safe_dict())

    @routes.put("/api/ai/config")
    async def ai_config_put(request: web.Request) -> web.Response:
        nonlocal ai_config, ai
        d = await body(request)
        ai_config = AIConfig(
            provider=d.get("provider", "meta"),
            api_key=d.get("api_key", ai_config.api_key),  # Keep old key if not provided
            model=d.get("model", ""),
            base_url=d.get("base_url", ""),
            max_tokens=d.get("max_tokens", 8192),
            temperature=d.get("temperature", 0.3),
        )
        save_ai_config(s.data_dir, ai_config)
        ai = AIAssistant(ai_config)
        return web.json_response({"ok": True, "config": ai_config.to_safe_dict()})

    @routes.post("/api/ai/generate")
    async def ai_generate(request: web.Request) -> web.Response:
        if not ai.available:
            raise web.HTTPServiceUnavailable(text="Asystent AI nie jest skonfigurowany — dodaj klucz API w ustawieniach")
        d = await body(request)
        description = d.get("description", "")
        if not description.strip():
            raise web.HTTPBadRequest(text="Podaj opis domu")
        current_project = d.get("project")
        try:
            project = await ai.generate_project(description, current_project)
            return web.json_response({"project": project})
        except AIError as e:
            raise web.HTTPBadRequest(text=str(e)) from e

    @routes.post("/api/ai/suggest")
    async def ai_suggest(request: web.Request) -> web.Response:
        if not ai.available:
            return web.json_response({"suggestions": []})
        d = await body(request)
        project = d.get("project")
        if not project:
            raise web.HTTPBadRequest(text="Brak projektu")
        suggestions = await ai.suggest_improvements(project)
        return web.json_response({"suggestions": suggestions})

    @routes.get("/")
    async def index(_: web.Request) -> web.FileResponse:
        return web.FileResponse(WEB_DIR / "index.html")

    app.add_routes(routes)
    app.router.add_static("/", WEB_DIR, show_index=False)
    return app


def settings_from_env(argv: list[str] | None = None) -> tuple[Settings, str, int]:
    p = argparse.ArgumentParser(description="Konfigurator instalacji boneIO")
    p.add_argument("--config", default=os.environ.get("KS_CONFIG_DIR"), help="katalog konfiguracji Home Assistant (z podkatalogiem esphome/)")
    p.add_argument("--data", default=os.environ.get("KS_DATA_DIR"), help="gdzie trzymać projekt (domyślnie <config>/konfigurator)")
    p.add_argument("--ha-url", default=os.environ.get("KS_HA_URL"))
    p.add_argument("--ha-token", default=os.environ.get("KS_HA_TOKEN"))
    p.add_argument("--esphome", default=os.environ.get("KS_ESPHOME", "esphome"))
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=8099)
    a = p.parse_args(argv)
    sup = os.environ.get("SUPERVISOR_TOKEN")
    config = Path(a.config or ("/homeassistant" if Path("/homeassistant").is_dir() else "/config"))
    # ESPHome compiles in the add-on container; keep its build cache in /data so it survives restarts
    data = Path(a.data or ("/data" if sup else config / "konfigurator"))
    s = Settings(config_dir=config, data_dir=data, esphome_bin=a.esphome,
                 ha_url=a.ha_url or ("http://supervisor/core" if sup else None), ha_token=a.ha_token or sup)
    host = "0.0.0.0" if sup else a.host
    return s, host, a.port


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    s, host, port = settings_from_env()
    _LOG.info("ESPHome: %s, HA: %s", s.esphome_dir, s.ha_url or "brak")
    web.run_app(create_app(s, ingress_only=bool(os.environ.get("SUPERVISOR_TOKEN"))), host=host, port=port, print=None)


if __name__ == "__main__":
    main()
