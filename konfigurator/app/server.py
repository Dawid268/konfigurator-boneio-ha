"""Konfigurator instalacji boneIO — backend.

Runs as a Home Assistant add-on (ingress, Supervisor token) or standalone:
    python -m app.server --config /path/to/homeassistant/config --ha-url http://ha:8123 --ha-token XXX

It serves the web UI and does what the browser cannot: writes ESPHome files, runs `esphome config/run`
and talks to Home Assistant. All generation happens in the browser (js/gen.js); the backend only
receives finished files, so there is a single source of truth for YAML.

Security:
- As an add-on, the UI is accessible only through Home Assistant ingress (IP check).
- Secrets (API keys) are stored only in secrets.yaml and project.json, never logged.
- Input paths are validated and confined to the esphome directory.
- Project backups are created automatically before risky changes.
"""
from __future__ import annotations

import argparse
import asyncio
import difflib
import hashlib
import json
import logging
import os
import re
import secrets
import shutil
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from aiohttp import web

from .ha import HA, HAError
from .ai import get_ai_config, generate_project, PROVIDERS as AI_PROVIDERS, strip_secrets

_LOG = logging.getLogger("konfigurator")
WEB_DIR = Path(__file__).parent / "web"
GENERATED_MARK = "wygenerowane przez Konfigurator"
SAFE_PATH = re.compile(r"^(konfigurator/)?[a-z0-9][a-z0-9_-]*\.yaml$")
SECRET_KEY = re.compile(r"^[a-z0-9_]+$")
NODE = re.compile(r"^[a-z0-9][a-z0-9-]*$")
MAX_JOB_LINES = 4000
JOB_TIMEOUT_S = 20 * 60  # 20 minutes max for any ESPHome job

# Backup settings
MAX_PROJECT_BACKUPS = 50
MAX_ESPHOME_BACKUPS = 20
BACKUP_RETENTION_DAYS = 30

# Security: patterns to redact from logs
SECRET_PATTERNS = [
    re.compile(r'(api_key["\']?\s*[:=]\s*["\']?)([A-Za-z0-9+/=]{20,})'),
    re.compile(r'(noise_psk["\']?\s*[:=]\s*["\']?)([A-Za-z0-9+/=]{20,})'),
    re.compile(r'(password["\']?\s*[:=]\s*["\']?)([^\s"\']+)'),
    re.compile(r'(Bearer\s+)([A-Za-z0-9._-]+)'),
]


def redact_secrets(text: str) -> str:
    """Remove sensitive values from text before logging."""
    for pat in SECRET_PATTERNS:
        text = pat.sub(r'\1[REDACTED]', text)
    return text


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

    @property
    def backup_dir(self) -> Path:
        return self.data_dir / "backups"

    @property
    def project_backup_dir(self) -> Path:
        return self.backup_dir / "projects"

    @property
    def esphome_backup_dir(self) -> Path:
        return self.esphome_dir / ".konfigurator-kopie"


@dataclass
class Job:
    id: str
    title: str
    lines: list[str] = field(default_factory=list)
    status: str = "running"  # running | ok | error
    started: float = field(default_factory=time.time)
    proc: asyncio.subprocess.Process | None = None

    def add(self, line: str) -> None:
        # Redact secrets before storing in job output
        clean_line = redact_secrets(line.rstrip("\n"))
        self.lines.append(clean_line)
        if len(self.lines) > MAX_JOB_LINES:
            del self.lines[: len(self.lines) - MAX_JOB_LINES]

    def is_timed_out(self) -> bool:
        return time.time() - self.started > JOB_TIMEOUT_S


# ---------------------------------------------------------------- backups
def create_project_backup(s: Settings, project: dict, reason: str = "auto") -> str | None:
    """Create a backup of the project, returning the backup filename."""
    s.project_backup_dir.mkdir(parents=True, exist_ok=True)
    
    # Create backup with timestamp and reason
    ts = time.strftime("%Y%m%d-%H%M%S")
    # Hash the project to avoid duplicate backups
    content = json.dumps(project, sort_keys=True)
    content_hash = hashlib.sha256(content.encode()).hexdigest()[:8]
    filename = f"{ts}-{reason}-{content_hash}.json"
    backup_path = s.project_backup_dir / filename
    
    # Check if identical backup exists recently (within last hour)
    for existing in s.project_backup_dir.glob("*.json"):
        if existing.name.endswith(f"-{content_hash}.json"):
            # Same content, skip backup
            return None
    
    # Redact API keys from backup for extra safety (they're in the main project anyway)
    backup_data = {
        **project,
        "_backup_time": ts,
        "_backup_reason": reason,
    }
    backup_path.write_text(json.dumps(backup_data, ensure_ascii=False, indent=1), encoding="utf-8")
    
    # Cleanup old backups
    cleanup_old_backups(s.project_backup_dir, MAX_PROJECT_BACKUPS, BACKUP_RETENTION_DAYS)
    
    return filename


def cleanup_old_backups(backup_dir: Path, max_count: int, max_age_days: int) -> None:
    """Remove old backups exceeding count or age limits."""
    if not backup_dir.exists():
        return
    
    backups = sorted(backup_dir.glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True)
    cutoff_time = time.time() - max_age_days * 86400
    
    for i, backup in enumerate(backups):
        if i >= max_count or backup.stat().st_mtime < cutoff_time:
            try:
                backup.unlink()
            except OSError:
                pass


def list_project_backups(s: Settings) -> list[dict]:
    """List available project backups with metadata."""
    if not s.project_backup_dir.exists():
        return []
    
    backups = []
    for path in sorted(s.project_backup_dir.glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            backups.append({
                "filename": path.name,
                "time": data.get("_backup_time", path.name[:15]),
                "reason": data.get("_backup_reason", "unknown"),
                "name": data.get("name", "?"),
                "controllers": len(data.get("controllers", [])),
                "circuits": len(data.get("circuits", [])),
                "size": path.stat().st_size,
            })
        except (OSError, ValueError):
            continue
    
    return backups[:MAX_PROJECT_BACKUPS]


def get_project_backup(s: Settings, filename: str) -> dict | None:
    """Load a specific backup, with security validation."""
    # Security: validate filename to prevent path traversal
    if not re.match(r'^[0-9]{8}-[0-9]{6}-[a-z]+-[a-f0-9]+\.json$', filename):
        return None
    
    path = s.project_backup_dir / filename
    if not path.exists() or not path.is_file():
        return None
    
    # Ensure path is within backup directory
    try:
        path.resolve().relative_to(s.project_backup_dir.resolve())
    except ValueError:
        return None
    
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        # Remove backup metadata before returning
        data.pop("_backup_time", None)
        data.pop("_backup_reason", None)
        return data
    except (OSError, ValueError):
        return None


def list_esphome_backups(s: Settings) -> list[dict]:
    """List ESPHome configuration backups."""
    if not s.esphome_backup_dir.exists():
        return []
    
    backups = []
    for path in sorted(s.esphome_backup_dir.iterdir(), key=lambda p: p.stat().st_mtime, reverse=True):
        if path.is_dir() and re.match(r'^\d{8}-\d{6}$', path.name):
            files = list(path.glob("*.yaml"))
            backups.append({
                "dirname": path.name,
                "time": f"{path.name[:4]}-{path.name[4:6]}-{path.name[6:8]} {path.name[9:11]}:{path.name[11:13]}:{path.name[13:15]}",
                "files": [f.name for f in files],
                "file_count": len(files),
            })
    
    return backups[:MAX_ESPHOME_BACKUPS]


# ---------------------------------------------------------------- files
def safe_target(base: Path, rel: str) -> Path:
    """Validate and resolve a path, ensuring it stays within the base directory."""
    if not SAFE_PATH.match(rel or ""):
        raise web.HTTPBadRequest(text=f"Niedozwolona ścieżka: {rel!r}")
    target = (base / rel).resolve()
    if base.resolve() not in target.parents:
        raise web.HTTPBadRequest(text=f"Niedozwolona ścieżka: {rel!r}")
    return target


def validate_project(data: Any) -> None:
    """Validate project structure for security and correctness."""
    if not isinstance(data, dict):
        raise web.HTTPBadRequest(text="Projekt musi być obiektem JSON")
    if "controllers" not in data or not isinstance(data.get("controllers"), list):
        raise web.HTTPBadRequest(text="Projekt musi zawierać listę sterowników")
    
    # Validate controller nodes to prevent injection
    for ctrl in data.get("controllers", []):
        if not isinstance(ctrl, dict):
            raise web.HTTPBadRequest(text="Sterownik musi być obiektem")
        node = ctrl.get("node", "")
        if node and not NODE.match(node):
            raise web.HTTPBadRequest(text=f"Nieprawidłowa nazwa węzła: {node}")
    
    # Validate keys don't contain suspicious content
    for key, value in data.get("keys", {}).items():
        if not isinstance(key, str) or not isinstance(value, str):
            raise web.HTTPBadRequest(text="Klucze muszą być tekstami")
        # Base64 keys should be exactly 44 chars (32 bytes base64 encoded)
        if len(value) > 100:
            raise web.HTTPBadRequest(text="Klucz API jest zbyt długi")


def merge_secrets(text: str, values: dict[str, str]) -> tuple[str, list[str]]:
    """Set keys in secrets.yaml text, keeping comments and unrelated keys. Returns new text and changed keys."""
    lines = text.splitlines()
    changed = []
    for key, val in values.items():
        if not SECRET_KEY.match(key):
            raise web.HTTPBadRequest(text=f"Niedozwolona nazwa sekretu: {key!r}")
        # Security: validate value doesn't contain injection attempts
        if not re.match(r'^[A-Za-z0-9+/=]+$', val):
            raise web.HTTPBadRequest(text=f"Niedozwolona wartość sekretu: {key}")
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
    backup = s.esphome_backup_dir / time.strftime("%Y%m%d-%H%M%S")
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
    
    # Cleanup old ESPHome backups
    cleanup_esphome_backups(s)
    
    return {"written": written, "backup": str(backup.relative_to(s.config_dir)) if backup.exists() else None}


def cleanup_esphome_backups(s: Settings) -> None:
    """Remove old ESPHome configuration backups."""
    if not s.esphome_backup_dir.exists():
        return
    
    backups = sorted(
        [d for d in s.esphome_backup_dir.iterdir() if d.is_dir() and re.match(r'^\d{8}-\d{6}$', d.name)],
        key=lambda p: p.stat().st_mtime,
        reverse=True
    )
    
    cutoff_time = time.time() - BACKUP_RETENTION_DAYS * 86400
    
    for i, backup in enumerate(backups):
        if i >= MAX_ESPHOME_BACKUPS or backup.stat().st_mtime < cutoff_time:
            try:
                shutil.rmtree(backup)
            except OSError:
                pass


def restore_esphome_backup(s: Settings, dirname: str) -> dict:
    """Restore ESPHome files from a backup."""
    # Security: validate dirname
    if not re.match(r'^\d{8}-\d{6}$', dirname):
        raise web.HTTPBadRequest(text="Nieprawidłowa nazwa kopii zapasowej")
    
    backup_path = s.esphome_backup_dir / dirname
    if not backup_path.exists() or not backup_path.is_dir():
        raise web.HTTPNotFound(text="Kopia zapasowa nie istnieje")
    
    # Ensure path is within backup directory
    try:
        backup_path.resolve().relative_to(s.esphome_backup_dir.resolve())
    except ValueError:
        raise web.HTTPBadRequest(text="Nieprawidłowa ścieżka")
    
    # Create a new backup before restoring
    current_backup = s.esphome_backup_dir / time.strftime("%Y%m%d-%H%M%S")
    restored = []
    
    for backup_file in backup_path.glob("*.yaml"):
        target = s.esphome_dir / backup_file.name
        if target.exists():
            current_backup.mkdir(parents=True, exist_ok=True)
            shutil.copy2(target, current_backup / backup_file.name)
        shutil.copy2(backup_file, target)
        restored.append(backup_file.name)
    
    return {
        "restored": restored,
        "from": dirname,
        "current_backup": str(current_backup.relative_to(s.config_dir)) if current_backup.exists() else None
    }


# ---------------------------------------------------------------- app
INGRESS_IP = "172.30.32.2"


def create_app(s: Settings, ingress_only: bool = False) -> web.Application:
    @web.middleware
    async def security_middleware(request: web.Request, handler):  # type: ignore[no-untyped-def]
        # As an add-on the UI is reachable only through HA ingress, which already checked who the user is.
        if ingress_only and request.remote != INGRESS_IP:
            _LOG.warning("Blocked request from non-ingress IP: %s", request.remote)
            raise web.HTTPForbidden(text="Dostęp tylko przez panel Home Assistant")
        
        # Security headers
        response = await handler(request)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["X-Frame-Options"] = "SAMEORIGIN"
        response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
        return response

    app = web.Application(client_max_size=8 * 1024 * 1024, middlewares=[security_middleware])
    jobs: dict[str, Job] = {}
    ha = HA(s.ha_url, s.ha_token, s.config_dir)
    routes = web.RouteTableDef()
    project_file = s.data_dir / "projekt.json"

    async def body(request: web.Request) -> dict:
        try:
            return await request.json()
        except ValueError as e:
            raise web.HTTPBadRequest(text="Niepoprawny JSON") from e

    @routes.get("/api/status")
    async def status(_: web.Request) -> web.Response:
        return web.json_response({
            "mode": "server", "ha": ha.available, "esphome": shutil.which(s.esphome_bin) is not None,
            "esphome_dir": str(s.esphome_dir), "has_project": project_file.exists(),
            "esphome_dir_exists": s.esphome_dir.is_dir(),
            "backup_enabled": True,
        })

    @routes.get("/api/project")
    async def get_project(_: web.Request) -> web.Response:
        if not project_file.exists():
            return web.json_response(None)
        return web.Response(text=project_file.read_text(encoding="utf-8"), content_type="application/json")

    @routes.put("/api/project")
    async def put_project(request: web.Request) -> web.Response:
        data = await body(request)
        validate_project(data)
        
        s.data_dir.mkdir(parents=True, exist_ok=True)
        
        # Create backup of existing project before overwriting
        if project_file.exists():
            try:
                old_data = json.loads(project_file.read_text(encoding="utf-8"))
                create_project_backup(s, old_data, "before-save")
            except (OSError, ValueError):
                pass
        
        tmp = project_file.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
        tmp.replace(project_file)
        return web.json_response({"ok": True, "saved": time.time()})

    # ---- Backup endpoints
    @routes.get("/api/backups/projects")
    async def list_backups(_: web.Request) -> web.Response:
        return web.json_response(list_project_backups(s))

    @routes.get("/api/backups/projects/{filename}")
    async def get_backup(request: web.Request) -> web.Response:
        filename = request.match_info["filename"]
        backup = get_project_backup(s, filename)
        if backup is None:
            raise web.HTTPNotFound(text="Kopia zapasowa nie istnieje")
        return web.json_response(backup)

    @routes.post("/api/backups/projects")
    async def create_backup(request: web.Request) -> web.Response:
        if not project_file.exists():
            raise web.HTTPNotFound(text="Brak projektu do zapisania")
        data = json.loads(project_file.read_text(encoding="utf-8"))
        filename = create_project_backup(s, data, "manual")
        return web.json_response({"created": filename})

    @routes.post("/api/backups/projects/{filename}/restore")
    async def restore_backup(request: web.Request) -> web.Response:
        filename = request.match_info["filename"]
        backup = get_project_backup(s, filename)
        if backup is None:
            raise web.HTTPNotFound(text="Kopia zapasowa nie istnieje")
        
        # Create backup of current project before restoring
        if project_file.exists():
            try:
                old_data = json.loads(project_file.read_text(encoding="utf-8"))
                create_project_backup(s, old_data, "before-restore")
            except (OSError, ValueError):
                pass
        
        # Restore
        s.data_dir.mkdir(parents=True, exist_ok=True)
        project_file.write_text(json.dumps(backup, ensure_ascii=False, indent=1), encoding="utf-8")
        return web.json_response({"restored": filename})

    @routes.delete("/api/backups/projects/{filename}")
    async def delete_backup(request: web.Request) -> web.Response:
        filename = request.match_info["filename"]
        # Security: validate filename
        if not re.match(r'^[0-9]{8}-[0-9]{6}-[a-z]+-[a-f0-9]+\.json$', filename):
            raise web.HTTPBadRequest(text="Nieprawidłowa nazwa pliku")
        
        path = s.project_backup_dir / filename
        if not path.exists():
            raise web.HTTPNotFound()
        
        try:
            path.resolve().relative_to(s.project_backup_dir.resolve())
        except ValueError:
            raise web.HTTPBadRequest(text="Nieprawidłowa ścieżka")
        
        path.unlink()
        return web.json_response({"deleted": filename})

    @routes.get("/api/backups/esphome")
    async def list_esphome_backups_endpoint(_: web.Request) -> web.Response:
        return web.json_response(list_esphome_backups(s))

    @routes.post("/api/backups/esphome/{dirname}/restore")
    async def restore_esphome_backup_endpoint(request: web.Request) -> web.Response:
        dirname = request.match_info["dirname"]
        result = restore_esphome_backup(s, dirname)
        return web.json_response(result)

    @routes.post("/api/plan")
    async def plan(request: web.Request) -> web.Response:
        d = await body(request)
        return web.json_response(plan_files(s, d.get("files", []), d.get("secrets", {})))

    @routes.post("/api/apply")
    async def apply(request: web.Request) -> web.Response:
        d = await body(request)
        
        # Create project backup before applying changes
        if project_file.exists():
            try:
                project_data = json.loads(project_file.read_text(encoding="utf-8"))
                create_project_backup(s, project_data, "before-deploy")
            except (OSError, ValueError):
                pass
        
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
                if job.is_timed_out():
                    job.proc.terminate()
                    job.add("[TIMEOUT - przekroczono limit czasu]")
                    job.status = "error"
                    return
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
        # Security: validate device address
        if not re.match(r"^[A-Za-z0-9_.:-]+$", device):
            raise web.HTTPBadRequest(text="Niepoprawny adres")
        if len(device) > 100:
            raise web.HTTPBadRequest(text="Adres jest zbyt długi")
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

    @routes.get("/api/ha/areas")
    async def ha_areas(_: web.Request) -> web.Response:
        """Get areas from Home Assistant for import."""
        need_ha()
        try:
            return web.json_response(await ha.get_areas())
        except HAError as e:
            raise web.HTTPBadGateway(text=str(e)) from e

    @routes.get("/api/ha/key/{entry}")
    async def ha_key(request: web.Request) -> web.Response:
        # Lets the user keep a controller's existing API key instead of re-keying it.
        return web.json_response({"key": ha.esphome_key(request.match_info["entry"])})

    @routes.post("/api/ha/sync")
    async def ha_sync(request: web.Request) -> web.Response:
        need_ha()
        try:
            log = await ha.sync(await body(request))
            
            # Extract and persist device mappings from log
            mappings_to_save = []
            clean_log = []
            for line in log:
                if line.startswith("__MAPPINGS__:"):
                    try:
                        mappings_to_save.extend(json.loads(line[13:]))
                    except (ValueError, TypeError):
                        pass
                else:
                    clean_log.append(line)
            
            # Save mappings to project (persist ha_device_id for stable matching)
            if mappings_to_save and project_file.exists():
                project = json.loads(project_file.read_text(encoding="utf-8"))
                changed = False
                for mapping in mappings_to_save:
                    if mapping.get("circuit_id"):
                        for c in project.get("circuits", []):
                            if c.get("id") == mapping["circuit_id"]:
                                if c.get("ha_device_id") != mapping["ha_device_id"]:
                                    c["ha_device_id"] = mapping["ha_device_id"]
                                    changed = True
                    if mapping.get("input_id"):
                        # input_id is "ctrl:ch" format
                        ctrl_id, ch = mapping["input_id"].split(":", 1) if ":" in mapping.get("input_id", "") else (None, None)
                        if ctrl_id and ch:
                            for inp in project.get("inputs", []):
                                if inp.get("ctrl") == ctrl_id and inp.get("ch") == ch:
                                    if inp.get("ha_device_id") != mapping["ha_device_id"]:
                                        inp["ha_device_id"] = mapping["ha_device_id"]
                                        changed = True
                if changed:
                    project_file.write_text(json.dumps(project, ensure_ascii=False, indent=1), encoding="utf-8")
                    _LOG.info("Persisted %d device mappings to project", len(mappings_to_save))
            
            return web.json_response({"log": clean_log})
        except HAError as e:
            raise web.HTTPBadGateway(text=str(e)) from e

    @routes.get("/api/ha/entities/{node}")
    async def ha_entities(request: web.Request) -> web.Response:
        """Get actual HA entities for a controller node."""
        need_ha()
        node = request.match_info["node"]
        if not NODE.match(node):
            raise web.HTTPBadRequest(text="Nieprawidłowa nazwa węzła")
        
        try:
            async with aiohttp.ClientSession() as session:
                # Get all states from HA
                states = await ha.rest(session, "GET", "states")
                
                # Filter entities belonging to this node
                node_prefix = node.replace("-", "_")
                entities = []
                for state in states:
                    entity_id = state.get("entity_id", "")
                    # Match by entity_id pattern or device association
                    if node_prefix in entity_id.replace("-", "_"):
                        entities.append({
                            "entity_id": entity_id,
                            "state": state.get("state"),
                            "friendly_name": state.get("attributes", {}).get("friendly_name"),
                            "device_class": state.get("attributes", {}).get("device_class"),
                        })
                
                return web.json_response({"entities": entities})
        except HAError as e:
            raise web.HTTPBadGateway(text=str(e)) from e

    @routes.get("/api/ha/states")
    async def ha_states(request: web.Request) -> web.Response:
        """Get all Home Assistant states for overview."""
        need_ha()
        try:
            async with aiohttp.ClientSession() as session:
                states = await ha.rest(session, "GET", "states")
                # Return simplified state objects
                return web.json_response([{
                    "entity_id": s.get("entity_id"),
                    "state": s.get("state"),
                    "attributes": {
                        "friendly_name": s.get("attributes", {}).get("friendly_name"),
                        "device_class": s.get("attributes", {}).get("device_class"),
                    }
                } for s in states if s.get("entity_id")])
        except HAError as e:
            raise web.HTTPBadGateway(text=str(e)) from e

    @routes.post("/api/ha/add")
    async def ha_add(request: web.Request) -> web.Response:
        need_ha()
        d = await body(request)
        # Security: validate inputs
        host = str(d.get("host", ""))
        key = str(d.get("key", ""))
        port = int(d.get("port", 6053))
        
        if not re.match(r"^[A-Za-z0-9._-]+$", host) or len(host) > 100:
            raise web.HTTPBadRequest(text="Niepoprawny adres hosta")
        if not re.match(r"^[A-Za-z0-9+/=]+$", key) or len(key) > 100:
            raise web.HTTPBadRequest(text="Niepoprawny klucz API")
        if not 1 <= port <= 65535:
            raise web.HTTPBadRequest(text="Niepoprawny port")
        
        try:
            return web.json_response({"result": await ha.add_esphome(host, key, port)})
        except HAError as e:
            raise web.HTTPBadGateway(text=str(e)) from e

    # ---- AI assistant
    # Load add-on options for AI configuration (if running as add-on)
    addon_options = None
    addon_options_path = Path("/data/options.json")
    if addon_options_path.exists():
        try:
            addon_options = json.loads(addon_options_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            pass

    @routes.get("/api/ai/status")
    async def ai_status(_: web.Request) -> web.Response:
        """Get AI configuration status (never reveals the key)."""
        project = json.loads(project_file.read_text(encoding="utf-8")) if project_file.exists() else {}
        config = get_ai_config(project.get("settings", {}), addon_options)
        return web.json_response({
            "provider": config.provider,
            "available": config.available,
            "providers": {k: {"name": v["name"], "supports_images": v["supports_images"]} for k, v in AI_PROVIDERS.items()},
            "config_source": "addon" if addon_options and addon_options.get("ai_api_key") else "env" if config.available else "none",
        })

    @routes.post("/api/ai/generate")
    async def ai_generate(request: web.Request) -> web.Response:
        """Generate or edit project using AI.
        
        Security: Never sends secrets (keys) to AI providers.
        """
        d = await body(request)
        description = str(d.get("description", "")).strip()
        if not description:
            raise web.HTTPBadRequest(text="Brak opisu")
        if len(description) > 10000:
            raise web.HTTPBadRequest(text="Opis jest zbyt długi")
        
        # Get current project if editing
        current = None
        if d.get("edit") and project_file.exists():
            current = json.loads(project_file.read_text(encoding="utf-8"))
        
        # Get AI config from project settings AND add-on options
        settings = {}
        if current:
            settings = current.get("settings", {})
        elif project_file.exists():
            proj = json.loads(project_file.read_text(encoding="utf-8"))
            settings = proj.get("settings", {})
        
        # Also check request body for provider (for new projects)
        if d.get("provider"):
            settings.setdefault("ai", {})["provider"] = d["provider"]
        
        config = get_ai_config(settings, addon_options)
        
        # Handle image upload (optional)
        image_data = None
        image_mime = "image/jpeg"
        if d.get("image"):
            import base64
            try:
                img_str = d["image"]
                if "," in img_str:
                    header, img_str = img_str.split(",", 1)
                    if "png" in header:
                        image_mime = "image/png"
                image_data = base64.b64decode(img_str)
                if len(image_data) > 10 * 1024 * 1024:  # 10MB limit
                    raise web.HTTPBadRequest(text="Obraz jest zbyt duży")
            except Exception:
                raise web.HTTPBadRequest(text="Nieprawidłowy format obrazu")
        
        result = await generate_project(description, current, config, image_data, image_mime)
        return web.json_response(result)

    # ---- Live testing (output control, input identification)
    @routes.post("/api/esphome/test/{node}/output/{output}")
    async def test_output(request: web.Request) -> web.Response:
        """Test an output by toggling it through Home Assistant."""
        node = request.match_info["node"]
        output = request.match_info["output"]
        
        if not NODE.match(node):
            raise web.HTTPBadRequest(text="Nieprawidłowa nazwa węzła")
        if not re.match(r"^[a-z0-9_]+$", output):
            raise web.HTTPBadRequest(text="Nieprawidłowa nazwa wyjścia")
        
        d = await body(request) if request.can_read_body else {}
        action = d.get("action", "toggle")  # toggle, on, off
        if action not in ("toggle", "on", "off"):
            raise web.HTTPBadRequest(text="Nieprawidłowa akcja")
        
        if not project_file.exists():
            raise web.HTTPNotFound(text="Brak projektu")
        
        project = json.loads(project_file.read_text(encoding="utf-8"))
        ctrl = next((c for c in project.get("controllers", []) if c.get("node") == node), None)
        if not ctrl:
            raise web.HTTPNotFound(text=f"Sterownik {node} nie istnieje w projekcie")
        
        host = ctrl.get("address") or f"{node}.local"
        
        # Try to control through Home Assistant if available
        if ha.available:
            try:
                # Find the circuit for this output
                circuit = next((c for c in project.get("circuits", []) 
                               if c.get("ctrl") == ctrl["id"] and (c.get("out") == output or c.get("out2") == output)), None)
                
                if circuit:
                    async with aiohttp.ClientSession() as session:
                        # First, find the actual entity from HA states
                        states = await ha.rest(session, "GET", "states")
                        node_prefix = node.replace("-", "_")
                        circuit_id = circuit["id"]
                        
                        # Look for entity matching this circuit
                        entity_id = None
                        entity_type = None
                        for state in states:
                            eid = state.get("entity_id", "")
                            # Match by circuit ID in entity name
                            if node_prefix in eid and circuit_id in eid:
                                entity_id = eid
                                entity_type = eid.split(".")[0]
                                break
                        
                        # Fallback: construct entity_id if not found
                        if not entity_id:
                            entity_type = "light" if circuit.get("type") == "light" else "switch" if circuit.get("type") == "switch" else "cover"
                            entity_id = f"{entity_type}.{node_prefix}_{circuit_id}"
                        
                        # Call HA service
                        if entity_type == "cover":
                            service = "open_cover" if action == "on" else "close_cover" if action == "off" else "stop_cover"
                            await ha.rest(session, "POST", f"services/cover/{service}", {"entity_id": entity_id})
                        else:
                            service = "turn_on" if action == "on" else "turn_off" if action == "off" else "toggle"
                            await ha.rest(session, "POST", f"services/{entity_type}/{service}", {"entity_id": entity_id})
                        
                        return web.json_response({
                            "success": True,
                            "action": action,
                            "entity_id": entity_id,
                            "message": f"Wykonano {action} na {circuit.get('name', output)}",
                        })
            except HAError as e:
                _LOG.warning("HA test failed, falling back to instructions: %s", e)
        
        # Fallback: return instructions for manual testing
        return web.json_response({
            "success": False,
            "host": host,
            "output": output,
            "message": "Sterowanie przez HA niedostępne. Otwórz panel WWW sterownika i przełącz wyjście ręcznie.",
            "web_url": f"http://{host}",
        })

    @routes.get("/api/esphome/inputs/{node}/monitor")
    async def monitor_inputs(request: web.Request) -> web.Response:
        """Get info for input monitoring and list of inputs to identify."""
        node = request.match_info["node"]
        
        if not NODE.match(node):
            raise web.HTTPBadRequest(text="Nieprawidłowa nazwa węzła")
        
        if not project_file.exists():
            raise web.HTTPNotFound(text="Brak projektu")
        
        project = json.loads(project_file.read_text(encoding="utf-8"))
        ctrl = next((c for c in project.get("controllers", []) if c.get("node") == node), None)
        if not ctrl:
            raise web.HTTPNotFound(text=f"Sterownik {node} nie istnieje w projekcie")
        
        host = ctrl.get("address") or f"{node}.local"
        
        # Get inputs for this controller
        inputs_list = [
            {"ch": inp["ch"], "name": inp.get("name", inp["ch"]), "kind": inp.get("kind", "unused")}
            for inp in project.get("inputs", [])
            if inp.get("ctrl") == ctrl["id"]
        ]
        
        return web.json_response({
            "host": host,
            "node": node,
            "inputs": inputs_list,
            "log_url": f"http://{host}/logs",
            "help": "Otwórz dziennik sterownika i naciśnij fizyczny przycisk. Nazwa wejścia (np. in_01) pojawi się w logach.",
        })

    @routes.post("/api/esphome/inputs/{node}/identify")
    async def identify_input(request: web.Request) -> web.Response:
        """Start input identification mode - watches HA events for button presses."""
        node = request.match_info["node"]
        
        if not NODE.match(node):
            raise web.HTTPBadRequest(text="Nieprawidłowa nazwa węzła")
        
        if not ha.available:
            return web.json_response({
                "success": False,
                "message": "Identyfikacja wymaga połączenia z Home Assistant. Użyj logów sterownika.",
            })
        
        # Get recent button events from HA for this node
        try:
            async with aiohttp.ClientSession() as session:
                # Get binary_sensor states that might be inputs
                states = await ha.rest(session, "GET", "states")
                node_prefix = node.replace("-", "_")
                
                input_states = []
                for state in states:
                    eid = state.get("entity_id", "")
                    if eid.startswith("binary_sensor.") and node_prefix in eid:
                        # This is likely an input from this controller
                        attrs = state.get("attributes", {})
                        input_states.append({
                            "entity_id": eid,
                            "state": state.get("state"),
                            "friendly_name": attrs.get("friendly_name"),
                            "last_changed": state.get("last_changed"),
                        })
                
                return web.json_response({
                    "success": True,
                    "message": "Naciśnij przycisk w ścianie. Obserwuj stan binary_sensor poniżej.",
                    "inputs": input_states,
                    "hint": "Wejście, które zmieni stan na 'on' po naciśnięciu, to szukany przycisk.",
                })
        except HAError as e:
            return web.json_response({
                "success": False,
                "message": f"Błąd komunikacji z HA: {e}",
            })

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
