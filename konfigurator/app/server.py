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

from .ha import HA, HAError, HAResolveError, valid_automation_backup_name
from .ai import (get_ai_config, generate_project, PROVIDERS as AI_PROVIDERS,
                 strip_secrets, scrub_text, ALLOWED_IMAGE_MIME, MAX_IMAGE_BYTES)
from .esphome_yaml import parse_esphome_yaml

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
# Reasons that always create a fresh, restorable copy (no deduplication):
# a copy of the state before a deploy / restore / replacement, and explicit manual copies.
FORCE_BACKUP_REASONS = {"before-deploy", "before-restore", "before-replace", "manual", "mobile-session"}
# Project backup filenames: <date>-<time>-<reason>-[<hash>-]<suffix>.json. The reason may
# contain hyphens/underscores (before-save, before-deploy, before-restore, before-replace).
PROJECT_BACKUP_RE = re.compile(r"^\d{8}-\d{6}-[A-Za-z0-9][A-Za-z0-9_-]*\.json$")
_PROJECT_REASON_RE = re.compile(r"^[a-z0-9][a-z0-9_-]*$")
# ESPHome backup directory names: old <date>-<time>, new <date>-<time>-<unique suffix>.
ESPHOME_BACKUP_RE = re.compile(r"^\d{8}-\d{6}(?:-[A-Za-z0-9]+)*$")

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

    @property
    def ha_automation_backup_dir(self) -> Path:
        return self.data_dir / "ha-automation-backups"


@dataclass
class Job:
    id: str
    title: str
    node: str | None = None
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
def _ensure_private_dir(path: Path, mode: int = 0o700) -> None:
    """Create a directory (0700 by default) and tighten permissions if it already exists."""
    path.mkdir(parents=True, exist_ok=True)
    try:
        path.chmod(mode)
    except OSError:
        pass


def _atomic_write_bytes(path: Path, data: bytes, mode: int = 0o600) -> None:
    """Write bytes atomically (temp file in the same directory + rename) with fixed permissions."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.parent / f".{path.name}.{uuid.uuid4().hex}.tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    except BaseException:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise


def _atomic_write_text(path: Path, text: str, mode: int = 0o600) -> None:
    _atomic_write_bytes(path, text.encode("utf-8"), mode)


def _project_content_hash(project: dict) -> str:
    return hashlib.sha256(json.dumps(project, sort_keys=True).encode()).hexdigest()[:8]


def _backup_reason_of(path: Path) -> str:
    """Reason recorded in a project backup file, falling back to parsing its filename."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            reason = data.get("_backup_reason")
            if isinstance(reason, str) and reason:
                return reason
    except (OSError, ValueError):
        pass
    parts = path.name[:-5].split("-") if path.name.endswith(".json") else path.name.split("-")
    # <date>-<time>-<reason...>-<hash>[-<suffix>]: drop trailing hex-only hash/suffix segments
    middle = parts[2:]
    while len(middle) > 1 and re.fullmatch(r"[a-f0-9]{6,}", middle[-1]):
        middle.pop()
    return "-".join(middle) if middle else "unknown"


def _valid_project_backup_name(filename: str) -> bool:
    return bool(filename) and "/" not in filename and "\\" not in filename and bool(PROJECT_BACKUP_RE.match(filename))


def _plain_project(data: dict) -> dict:
    # Content view of a project: backup metadata and the server _version
    # counter are not part of the project content (hashes, backups).
    return {k: v for k, v in data.items() if k not in ("_backup_time", "_backup_reason", "_version")}


def _project_version(data: Any) -> int:
    """Server version of a stored project (old files without _version count as 0)."""
    v = data.get("_version") if isinstance(data, dict) else None
    return v if isinstance(v, int) and not isinstance(v, bool) and v >= 0 else 0


# Header sent by our own web UI (api.js). Requests carrying it must include a
# valid _version, so a browser project loaded from localStorage/new-project
# state (no version) can never silently overwrite the server project.
BROWSER_CLIENT_HEADER = "X-Konfigurator-Browser"


_PL_TRANSLATE = str.maketrans("ąćęłńóśźżĄĆĘŁŃÓŚŹŻ", "acelnoszzACELNOSZZ")


def _new_area_id(project: dict, name: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "_", name.translate(_PL_TRANSLATE).lower()).strip("_") or "pokoj"
    existing = {str(a.get("id")) for a in project.get("areas", []) if isinstance(a, dict)}
    candidate, n = slug, 2
    while candidate in existing:
        candidate = f"{slug}_{n}"
        n += 1
    return candidate


def create_project_backup(s: Settings, project: dict, reason: str = "auto", protect: Any = ()) -> str | None:
    """Create a backup of the project, returning the backup filename.

    Important reasons (FORCE_BACKUP_REASONS) always create a new unique copy, even when an
    identical one exists. Other reasons (frequent autosave) are deduplicated against the
    newest existing backup only. Raises OSError/ValueError on failure — callers that require
    the copy must abort their operation then.
    """
    if not _PROJECT_REASON_RE.match(reason or ""):
        raise ValueError(f"Nieprawidłowy powód kopii: {reason!r}")
    _ensure_private_dir(s.backup_dir)
    _ensure_private_dir(s.project_backup_dir)

    plain = _plain_project(project)
    content_hash = _project_content_hash(plain)

    # Frequent-autosave path: skip only when the newest existing backup already
    # holds exactly this content. Important operations always create a fresh copy.
    if reason not in FORCE_BACKUP_REASONS:
        existing = sorted(
            (p for p in s.project_backup_dir.glob("*.json") if p.is_file()),
            key=lambda p: (p.stat().st_mtime, p.name), reverse=True,
        )
        if existing:
            try:
                newest_data = json.loads(existing[0].read_text(encoding="utf-8"))
                if isinstance(newest_data, dict) and _project_content_hash(_plain_project(newest_data)) == content_hash:
                    return None
            except (OSError, ValueError):
                pass

    ts = time.strftime("%Y%m%d-%H%M%S")
    backup_data = {**plain, "_backup_time": ts, "_backup_reason": reason}
    text = json.dumps(backup_data, ensure_ascii=False, indent=1)
    filename = ""
    backup_path = s.project_backup_dir / "placeholder.json"
    for _ in range(100):
        # Unique suffix: two copies in the same second never collide.
        filename = f"{ts}-{reason}-{content_hash}-{secrets.token_hex(3)}.json"
        backup_path = s.project_backup_dir / filename
        if not backup_path.exists():
            break
    else:
        raise OSError("Nie udało się wygenerować unikalnej nazwy kopii projektu")

    _atomic_write_text(backup_path, text, 0o600)

    protected = {filename} | {Path(str(p)).name for p in (protect or ())}
    cleanup_old_backups(s.project_backup_dir, MAX_PROJECT_BACKUPS, BACKUP_RETENTION_DAYS, protected=protected)

    return filename


def cleanup_old_backups(backup_dir: Path, max_count: int, max_age_days: int, protected: Any = None) -> None:
    """Remove old automatic backups exceeding count/age limits.

    Never removes: manual backups, the newest backup, or names in ``protected``
    (e.g. the just-created copy or the copy currently being restored).
    """
    if not backup_dir.exists():
        return
    protected_names = {Path(str(p)).name for p in (protected or ())}
    try:
        backups = sorted(
            (p for p in backup_dir.glob("*.json") if p.is_file()),
            key=lambda p: (p.stat().st_mtime, p.name), reverse=True,
        )
    except OSError:
        return
    if not backups:
        return
    if backups:
        protected_names.add(backups[0].name)  # newest copy is always kept
    eligible = [b for b in backups if b.name not in protected_names and _backup_reason_of(b) != "manual"]
    cutoff_time = time.time() - max_age_days * 86400
    for i, backup in enumerate(eligible):
        try:
            expired = backup.stat().st_mtime < cutoff_time
        except OSError:
            continue
        if i >= max_count or expired:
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
    
    # Newest MAX entries, plus any (retention-protected) manual copies beyond that.
    result = backups[:MAX_PROJECT_BACKUPS]
    seen = {b["filename"] for b in result}
    result.extend(b for b in backups[MAX_PROJECT_BACKUPS:] if b["reason"] == "manual" and b["filename"] not in seen)
    return result


def get_project_backup(s: Settings, filename: str) -> dict | None:
    """Load a specific backup, with security validation."""
    # Security: validate filename to prevent path traversal. Reasons may contain
    # hyphens (before-save/-deploy/-restore/-replace); all existing copies stay readable.
    if not _valid_project_backup_name(filename):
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


def _esphome_backup_dirs(s: Settings) -> list[Path]:
    """All ESPHome backup directories (old and new naming), newest first."""
    if not s.esphome_backup_dir.exists():
        return []
    try:
        dirs = [d for d in s.esphome_backup_dir.iterdir() if d.is_dir() and ESPHOME_BACKUP_RE.match(d.name)]
    except OSError:
        return []
    return sorted(dirs, key=lambda p: (p.stat().st_mtime, p.name), reverse=True)


def _backup_yaml_files(backup_path: Path) -> list[str]:
    """YAML files stored in a backup, as paths relative to the backup dir (incl. konfigurator/)."""
    out = []
    for f in backup_path.rglob("*.yaml"):
        if f.is_file():
            out.append(f.relative_to(backup_path).as_posix())
    return sorted(out)


def _read_esphome_manifest(backup_path: Path) -> dict | None:
    manifest = backup_path / "manifest.json"
    if not manifest.is_file():
        return None
    try:
        data = json.loads(manifest.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _protected_esphome_backups(s: Settings, dirs_desc: list[Path] | None = None) -> set[str]:
    """Dirnames retention must never delete: the newest, the oldest (first copies of
    hand-written files usually live there), and the earliest backup holding each
    hand-written (non-generated, non-konfigurator) file."""
    dirs = dirs_desc if dirs_desc is not None else _esphome_backup_dirs(s)
    if not dirs:
        return set()
    protected = {dirs[0].name, dirs[-1].name}
    seen_hand: set[str] = set()
    for path in reversed(dirs):  # oldest first
        for rel in _backup_yaml_files(path):
            if rel in seen_hand or rel.startswith("konfigurator/"):
                continue
            try:
                head = (path / rel).read_text(encoding="utf-8", errors="replace")[:400]
            except OSError:
                continue
            if GENERATED_MARK not in head:
                seen_hand.add(rel)
                protected.add(path.name)
    return protected


def _snapshot_esphome_files(s: Settings, rel_paths: list[str], project_backup: str | None = None) -> tuple[str, list[str], list[str]]:
    """Copy the current state of ``rel_paths`` into a new unique backup directory.

    Returns (dirname, existed, missing) and writes manifest.json describing the pre-state:
    ``files`` existed and were copied; ``created`` did not exist (an operation creates them).
    Raises OSError after removing the partial backup.
    """
    _ensure_private_dir(s.esphome_backup_dir)
    dirname = ""
    backup_path = s.esphome_backup_dir / "placeholder"
    for _ in range(100):
        dirname = f"{time.strftime('%Y%m%d-%H%M%S')}-{secrets.token_hex(3)}"
        backup_path = s.esphome_backup_dir / dirname
        if not backup_path.exists():
            break
    else:
        raise OSError("Nie udało się wygenerować unikalnej nazwy kopii ESPHome")
    existed: list[str] = []
    missing: list[str] = []
    try:
        _ensure_private_dir(backup_path)
        for rel in rel_paths:
            if not SAFE_PATH.match(rel):
                raise web.HTTPBadRequest(text=f"Niedozwolona ścieżka: {rel!r}")
            src = s.esphome_dir / rel
            if src.is_file():
                dst = backup_path / rel
                _ensure_private_dir(dst.parent)
                shutil.copy2(src, dst)
                try:
                    dst.chmod(0o600)
                except OSError:
                    pass
                existed.append(rel)
            else:
                missing.append(rel)
        manifest = {
            "version": 1,
            "time": dirname,
            "files": existed,
            "created": missing,
            "project_backup": project_backup,
        }
        _atomic_write_text(backup_path / "manifest.json", json.dumps(manifest, ensure_ascii=False, indent=1), 0o600)
    except BaseException:
        shutil.rmtree(backup_path, ignore_errors=True)
        raise
    return dirname, existed, missing


def _esphome_backup_relpath(s: Settings, dirname: str) -> str:
    return str((s.esphome_backup_dir / dirname).relative_to(s.config_dir))


def list_esphome_backups(s: Settings) -> list[dict]:
    """List ESPHome configuration backups (old and new names, incl. konfigurator/*.yaml)."""
    backups = []
    for path in _esphome_backup_dirs(s):
        files = _backup_yaml_files(path)
        manifest = _read_esphome_manifest(path)
        backups.append({
            "dirname": path.name,
            "time": f"{path.name[:4]}-{path.name[4:6]}-{path.name[6:8]} {path.name[9:11]}:{path.name[11:13]}:{path.name[13:15]}",
            "files": files,
            "file_count": len(files),
            "has_manifest": manifest is not None,
            "created": manifest.get("created", []) if manifest else [],
            "project_backup": manifest.get("project_backup") if manifest else None,
        })
    result = backups[:MAX_ESPHOME_BACKUPS]
    seen = {b["dirname"] for b in result}
    protected = _protected_esphome_backups(s)
    result.extend(b for b in backups[MAX_ESPHOME_BACKUPS:] if b["dirname"] in protected and b["dirname"] not in seen)
    return result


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


def apply_files(s: Settings, files: list[dict], secrets: dict[str, str], force: list[str], project_backup: str | None = None) -> dict:
    plan = {p["path"]: p for p in plan_files(s, files, secrets)}
    blocked = [p for p, v in plan.items() if v["foreign"] and p not in force]
    if blocked:
        raise web.HTTPConflict(text=json.dumps({"blocked": blocked}), content_type="application/json")

    sec_path = s.esphome_dir / "secrets.yaml"
    old_sec = sec_path.read_text(encoding="utf-8") if sec_path.exists() else ""
    new_sec, sec_changed = merge_secrets(old_sec, secrets)

    targets = [f["path"] for f in files if plan[f["path"]]["status"] != "same"]
    rel_paths = targets + (["secrets.yaml"] if sec_changed else [])

    backup_dirname: str | None = None
    if rel_paths:
        # Snapshot the full pre-state first; if that fails nothing is written.
        try:
            backup_dirname, _, _ = _snapshot_esphome_files(s, rel_paths, project_backup=project_backup)
        except web.HTTPException:
            raise
        except OSError as e:
            raise web.HTTPInternalServerError(
                text=f"Nie udało się utworzyć kopii zapasowej plików ESPHome — zapis przerwany, pliki bez zmian ({e})") from e

    written = []
    content_by_path = {f["path"]: f["content"] for f in files}
    for rel in targets:
        target = safe_target(s.esphome_dir, rel)
        try:
            mode = target.stat().st_mode & 0o777 if target.exists() else 0o644
        except OSError:
            mode = 0o644
        _atomic_write_text(target, content_by_path[rel], mode)
        written.append(rel)
    if sec_changed:
        _atomic_write_text(sec_path, new_sec, 0o600)
        written.append("secrets.yaml")

    if backup_dirname:
        cleanup_esphome_backups(s, protected={backup_dirname})

    return {
        "written": written,
        "backup": _esphome_backup_relpath(s, backup_dirname) if backup_dirname else None,
        "project_backup": project_backup,
    }


def cleanup_esphome_backups(s: Settings, protected: Any = None) -> None:
    """Remove old ESPHome backups, keeping the newest, the just-created/source copies
    named in ``protected``, and the earliest copies of hand-written files."""
    if not s.esphome_backup_dir.exists():
        return
    backups = _esphome_backup_dirs(s)
    keep = _protected_esphome_backups(s, backups) | {Path(str(p)).name for p in (protected or ())}
    eligible = [b for b in backups if b.name not in keep]
    cutoff_time = time.time() - BACKUP_RETENTION_DAYS * 86400
    for i, backup in enumerate(eligible):
        try:
            expired = backup.stat().st_mtime < cutoff_time
        except OSError:
            continue
        if i >= MAX_ESPHOME_BACKUPS or expired:
            try:
                shutil.rmtree(backup)
            except OSError:
                pass


def restore_esphome_backup(s: Settings, dirname: str) -> dict:
    """Restore ESPHome files from a backup (old or new naming, incl. konfigurator/*.yaml).

    With a manifest (new backups) files created by the original write are removed and the
    previous contents restored. Without one (legacy backups) stored YAML files are copied back.
    A snapshot of the current state is taken first; if it fails, nothing is changed.
    Restoring files does not upload firmware to any controller.
    """
    if not ESPHOME_BACKUP_RE.match(dirname or "") or "/" in dirname or "\\" in dirname:
        raise web.HTTPBadRequest(text="Nieprawidłowa nazwa kopii zapasowej")

    backup_path = s.esphome_backup_dir / dirname
    if not backup_path.exists() or not backup_path.is_dir():
        raise web.HTTPNotFound(text="Kopia zapasowa nie istnieje")

    try:
        backup_path.resolve().relative_to(s.esphome_backup_dir.resolve())
    except ValueError:
        raise web.HTTPBadRequest(text="Nieprawidłowa ścieżka")

    manifest = _read_esphome_manifest(backup_path)
    stored = [rel for rel in _backup_yaml_files(backup_path) if SAFE_PATH.match(rel)]
    manifest_files = [p for p in (manifest.get("files", []) if manifest else []) if isinstance(p, str) and SAFE_PATH.match(p)]
    manifest_created = [p for p in (manifest.get("created", []) if manifest else []) if isinstance(p, str) and SAFE_PATH.match(p)]
    affected = sorted(set(stored) | set(manifest_files) | set(manifest_created))

    current_backup: str | None = None
    if affected:
        try:
            current_backup, _, _ = _snapshot_esphome_files(
                s, affected, project_backup=(manifest.get("project_backup") if manifest else None))
        except web.HTTPException:
            raise
        except OSError as e:
            raise web.HTTPInternalServerError(
                text=f"Nie udało się utworzyć kopii bieżących plików przed przywróceniem — przywracanie przerwane ({e})") from e

    removed: list[str] = []
    for rel in manifest_created:
        target = safe_target(s.esphome_dir, rel)
        if target.is_file():
            target.unlink()
            removed.append(rel)

    restored: list[str] = []
    for rel in stored:
        target = safe_target(s.esphome_dir, rel)
        data = (backup_path / rel).read_bytes()
        _atomic_write_bytes(target, data, 0o600 if rel == "secrets.yaml" else 0o644)
        restored.append(rel)

    if current_backup:
        cleanup_esphome_backups(s, protected={dirname, current_backup})

    return {
        "restored": restored,
        "removed": removed,
        "from": dirname,
        "current_backup": _esphome_backup_relpath(s, current_backup) if current_backup else None,
        "project_backup": manifest.get("project_backup") if manifest else None,
    }


# ---------------------------------------------------------------- ESPHome file scan / import (read-only)
_ESPHOME_EXCLUDED_DIRS = {".konfigurator-kopie", ".esphome", "__pycache__", "konfigurator", "packages"}
_ESPHOME_MAX_FILES = 200


def _esphome_yaml_files(s: Settings) -> list[Path]:
    """Existing YAML files in the ESPHome directory for import.

    Read-only scan: secrets.yaml is never listed, backup copies under
    .konfigurator-kopie (and other hidden/internal dirs) are skipped, as are
    the konfigurator/ package files (they are attached to their device file
    automatically instead of being imported as standalone devices).
    """
    root = s.esphome_dir
    if not root.is_dir():
        return []
    out: list[Path] = []
    for path in sorted(root.rglob("*")):
        if len(out) >= _ESPHOME_MAX_FILES:
            break
        rel_parts = path.relative_to(root).parts
        if any(p in _ESPHOME_EXCLUDED_DIRS or p.startswith(".") for p in rel_parts[:-1]):
            continue
        if path.name.startswith(".") or path.name == "secrets.yaml":
            continue
        if not path.is_file() or path.suffix.lower() not in (".yaml", ".yml"):
            continue
        try:
            path.resolve().relative_to(root.resolve())
        except (ValueError, OSError):
            continue
        out.append(path)
    return out


def _safe_esphome_file(s: Settings, rel: str) -> Path:
    """Resolve one ESPHome YAML file for reading, confined to the ESPHome directory."""
    rel = (rel or "").replace("\\", "/")
    parts = [p for p in rel.split("/") if p not in ("", ".")]
    if not parts or ".." in parts or parts[-1] == "secrets.yaml" or parts[-1].startswith("."):
        raise web.HTTPBadRequest(text="Niedozwolona ścieżka pliku")
    if any(p in _ESPHOME_EXCLUDED_DIRS or p.startswith(".") for p in parts[:-1]):
        raise web.HTTPBadRequest(text="Niedozwolona ścieżka pliku")
    if not parts[-1].lower().endswith((".yaml", ".yml")):
        raise web.HTTPBadRequest(text="Dozwolone są tylko pliki YAML")
    target = (s.esphome_dir / "/".join(parts)).resolve()
    try:
        target.relative_to(s.esphome_dir.resolve())
    except ValueError:
        raise web.HTTPBadRequest(text="Niedozwolona ścieżka pliku") from None
    if not target.is_file():
        raise web.HTTPNotFound(text="Plik ESPHome nie istnieje")
    return target


def _read_wlasne_package(s: Settings, text: str) -> tuple[str | None, str | None]:
    """Content of the konfigurator/<node>_wlasne.yaml package included by a device file, if present."""
    m = re.search(r"!include\s+([^\s#]*wlasne[^\s#]*\.yaml)", text)
    if not m:
        return None, None
    rel = m.group(1).strip("\"'")
    try:
        path = (s.esphome_dir / rel).resolve()
        path.relative_to(s.esphome_dir.resolve())
    except ValueError:
        return None, None
    if path.name == "secrets.yaml" or not path.is_file() or path.stat().st_size > 1_048_576:
        return None, rel
    try:
        content = path.read_text(encoding="utf-8")
    except OSError:
        return None, rel
    lines = content.splitlines()
    if lines and lines[0].startswith("# Własny YAML"):
        content = "\n".join(lines[1:]).lstrip("\n")
    return content, rel


def list_esphome_files(s: Settings) -> list[dict]:
    """List ESPHome YAML files with their parsed import shape (never raw secrets)."""
    out = []
    for path in _esphome_yaml_files(s):
        rel = path.relative_to(s.esphome_dir).as_posix()
        try:
            size = path.stat().st_size
            if size > 1_048_576:
                out.append({"path": rel, "size": size, "parsed": {"error": "Plik za duży (limit 1 MB)",
                                                                    "outputs": [], "inputs": [], "warnings": [], "areas": []}})
                continue
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        extra_text, extra_path = _read_wlasne_package(s, text)
        parsed = parse_esphome_yaml(text, extra_text, extra_path)
        out.append({"path": rel, "size": size, "parsed": parsed})
    return out


def read_esphome_file(s: Settings, rel: str) -> dict:
    """Return one ESPHome YAML file (raw text + parsed shape). Content is never logged."""
    path = _safe_esphome_file(s, rel)
    if path.stat().st_size > 1_048_576:
        raise web.HTTPBadRequest(text="Plik jest za duży (limit 1 MB)")
    text = path.read_text(encoding="utf-8", errors="replace")
    extra_text, extra_path = _read_wlasne_package(s, text)
    parsed = parse_esphome_yaml(text, extra_text, extra_path)
    return {"path": path.relative_to(s.esphome_dir).as_posix(), "content": text, "parsed": parsed}


def _apply_sync_mappings(project: dict, mappings: list[dict],
                         floor_mappings: list[dict], area_mappings: list[dict]) -> bool:
    """Persist HA ids returned by a sync into a project dict. Returns True when anything changed."""
    changed = False
    for mapping in mappings or []:
        if not isinstance(mapping, dict) or not mapping.get("ha_device_id"):
            continue
        if mapping.get("circuit_id"):
            for c in project.get("circuits", []):
                if c.get("id") == mapping["circuit_id"] and c.get("ha_device_id") != mapping["ha_device_id"]:
                    c["ha_device_id"] = mapping["ha_device_id"]
                    changed = True
                if c.get("id") == mapping["circuit_id"] and mapping.get("label_synced"):
                    ls = c.get("labelSync") if isinstance(c.get("labelSync"), dict) else {}
                    if ls.get("status") != "synced":
                        c["labelSync"] = {k: v for k, v in ls.items() if k != "error"} | {"status": "synced"}
                        changed = True
        if mapping.get("input_id"):
            raw = str(mapping["input_id"])
            if ":" in raw:
                ctrl_id, ch = raw.split(":", 1)
                for inp in project.get("inputs", []):
                    if inp.get("ctrl") == ctrl_id and inp.get("ch") == ch and inp.get("ha_device_id") != mapping["ha_device_id"]:
                        inp["ha_device_id"] = mapping["ha_device_id"]
                        changed = True
    for m in floor_mappings or []:
        if isinstance(m, dict) and m.get("floor_id") and m.get("ha_id"):
            for f in project.get("floors", []):
                if f.get("id") == m["floor_id"] and f.get("ha_id") != m["ha_id"]:
                    f["ha_id"] = m["ha_id"]
                    changed = True
    for m in area_mappings or []:
        if isinstance(m, dict) and m.get("area_id") and m.get("ha_id"):
            for a in project.get("areas", []):
                if a.get("id") == m["area_id"] and a.get("ha_id") != m["ha_id"]:
                    a["ha_id"] = m["ha_id"]
                    changed = True
    return changed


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
    ha = HA(s.ha_url, s.ha_token, s.config_dir, automation_backup_dir=s.ha_automation_backup_dir)
    routes = web.RouteTableDef()
    project_file = s.data_dir / "projekt.json"

    async def body(request: web.Request) -> dict:
        try:
            return await request.json()
        except ValueError as e:
            raise web.HTTPBadRequest(text="Niepoprawny JSON") from e

    def require_project_backup(reason: str, protect: Any = (), when: str = "operacji") -> str | None:
        """Create a required backup of the current project file.

        Returns the backup filename, or None when there is no project yet.
        Raises a readable 500 (and callers must not change any data) if the
        current project cannot be read or the backup cannot be written.
        """
        if not project_file.exists():
            return None
        try:
            current = json.loads(project_file.read_text(encoding="utf-8"))
            return create_project_backup(s, current, reason, protect=protect)
        except (OSError, ValueError) as e:
            _LOG.error("Backup %s failed before %s: %s", reason, when, e)
            raise web.HTTPInternalServerError(
                text=f"Nie udało się utworzyć kopii zapasowej projektu przed {when} — operacja przerwana, dane bez zmian ({e})") from e

    def write_project_file(data: dict) -> None:
        s.data_dir.mkdir(parents=True, exist_ok=True)
        _atomic_write_text(project_file, json.dumps(data, ensure_ascii=False, indent=1), 0o600)

    def load_server_project() -> dict:
        if not project_file.exists():
            raise web.HTTPNotFound(text="Brak projektu na serwerze — najpierw zapisz projekt")
        try:
            data = json.loads(project_file.read_text(encoding="utf-8"))
        except (OSError, ValueError) as e:
            raise web.HTTPInternalServerError(text=f"Nie udało się odczytać projektu ({e})") from e
        if not isinstance(data, dict):
            raise web.HTTPInternalServerError(text="Uszkodzony plik projektu")
        return data

    def save_server_project(project: dict) -> int:
        """Write the project file with the next _version; returns the new version."""
        project["_version"] = _project_version(project) + 1
        try:
            write_project_file(project)
        except OSError as e:
            raise web.HTTPInternalServerError(text=f"Nie udało się zapisać projektu ({e})") from e
        return project["_version"]

    def _requires_project_version(request: web.Request) -> bool:
        return request.headers.get(BROWSER_CLIENT_HEADER) == "1"

    def check_project_version(browser_project: Any, *, require_version: bool = False) -> None:
        """Reject whole-project writes/deploys carrying a stale _version.

        Legacy clients without _version are accepted (old projects stay
        compatible); identical content is always accepted so retries and
        sync-mapping applies do not loop on version alone. Browser requests
        (BROWSER_CLIENT_HEADER) must carry a valid _version when a server
        project already exists: a versionless body would otherwise overwrite
        labels saved meanwhile from another device.
        """
        if not isinstance(browser_project, dict):
            return
        if not project_file.exists():
            return
        try:
            current = json.loads(project_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        if not isinstance(current, dict):
            return
        client_version = browser_project.get("_version")
        has_version = isinstance(client_version, int) and not isinstance(client_version, bool)
        if _project_content_hash(_plain_project(current)) == _project_content_hash(_plain_project(browser_project)):
            return
        if has_version and client_version == _project_version(current):
            return
        if not has_version and not require_version:
            return
        raise web.HTTPConflict(
            text=json.dumps({
                "error": "Projekt na serwerze został zmieniony w międzyczasie (np. etykieta zapisana "
                         "z telefonu). Pobierz aktualne dane — zmiany zostaną połączone.",
                "code": "project_conflict",
                "version": _project_version(current),
            }, ensure_ascii=False),
            content_type="application/json")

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
        text = project_file.read_text(encoding="utf-8")
        # Old project files carry no _version: present them as version 0 so
        # clients can always compare versions after loading.
        try:
            data = json.loads(text)
            if isinstance(data, dict) and data.get("_version") is None:
                data["_version"] = 0
                text = json.dumps(data, ensure_ascii=False, indent=1)
        except ValueError:
            pass
        return web.Response(text=text, content_type="application/json")

    @routes.put("/api/project")
    async def put_project(request: web.Request) -> web.Response:
        data = await body(request)
        validate_project(data)

        s.data_dir.mkdir(parents=True, exist_ok=True)

        old_version = 0
        if project_file.exists():
            # Unchanged content needs no new copy and must never block the save.
            try:
                old_data = json.loads(project_file.read_text(encoding="utf-8"))
            except (OSError, ValueError) as e:
                raise web.HTTPInternalServerError(
                    text=f"Nie udało się odczytać obecnego projektu przed zapisem — zapis przerwany, dane bez zmian ({e})") from e
            if isinstance(old_data, dict):
                old_version = _project_version(old_data)
                unchanged = _project_content_hash(_plain_project(old_data)) == _project_content_hash(_plain_project(data))
            else:
                unchanged = False
            if unchanged:
                return web.json_response({"ok": True, "saved": time.time(), "version": old_version})
            # Version-aware clients (the web UI) must base their save on the
            # current server version, so a stale autosave can never overwrite
            # labels saved meanwhile from a phone. Legacy bodies without
            # _version keep working unchanged; browser requests must carry
            # a version (see BROWSER_CLIENT_HEADER).
            check_project_version(data, require_version=_requires_project_version(request))
            # A failed required backup aborts the save; the project stays untouched.
            require_project_backup("before-save", when="zapisem projektu")

        to_write = {**_plain_project(data), "_version": old_version + 1}
        try:
            write_project_file(to_write)
        except OSError as e:
            raise web.HTTPInternalServerError(text=f"Nie udało się zapisać projektu ({e})") from e
        return web.json_response({"ok": True, "saved": time.time(), "version": old_version + 1})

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
        filename = require_project_backup("manual", when="utworzeniem kopii ręcznej")
        return web.json_response({"created": filename})

    @routes.post("/api/backups/projects/mobile-session")
    async def backup_mobile_session(_: web.Request) -> web.Response:
        """Restorable copy taken when a phone recognition/label session starts.

        Label saves afterwards create no backups of their own, so this copy
        (subject only to the usual 50-copy retention) survives the session.
        """
        filename = require_project_backup("mobile-session", when="rozpoczęciem sesji rozpoznawania")
        return web.json_response({"created": filename, "exists": project_file.exists()})

    @routes.post("/api/backups/projects/before-replace")
    async def backup_before_replace(request: web.Request) -> web.Response:
        """Copy the current project before the UI replaces it (auto setup / AI / wizard).

        The browser sends its current project in the body: autosave is debounced,
        so the server file may lag behind the browser."""
        data: Any = {}
        if request.content_length:
            try:
                data = await request.json()
            except ValueError:
                data = {}
        if isinstance(data, dict) and isinstance(data.get("controllers"), list):
            validate_project(data)
            check_project_version(data, require_version=_requires_project_version(request))
            try:
                filename = create_project_backup(s, data, "before-replace")
            except (OSError, ValueError) as e:
                _LOG.error("Backup before-replace (browser project) failed: %s", e)
                raise web.HTTPInternalServerError(
                    text=f"Nie udało się utworzyć kopii zapasowej projektu przed zastąpieniem — operacja przerwana, dane bez zmian ({e})") from e
            return web.json_response({"created": filename, "exists": True})
        filename = require_project_backup("before-replace", when="zastąpieniem projektu")
        return web.json_response({"created": filename, "exists": project_file.exists()})

    @routes.post("/api/backups/projects/{filename}/restore")
    async def restore_backup(request: web.Request) -> web.Response:
        filename = request.match_info["filename"]
        backup = get_project_backup(s, filename)
        if backup is None:
            raise web.HTTPNotFound(text="Kopia zapasowa nie istnieje")
        
        # Copy the current project first (never deleting the copy we restore from);
        # if that fails, abort without touching the project.
        require_project_backup("before-restore", protect={filename}, when="przywróceniem kopii")

        current_version = 0
        if project_file.exists():
            try:
                current_version = _project_version(json.loads(project_file.read_text(encoding="utf-8")))
            except (OSError, ValueError):
                current_version = 0
        backup = {**_plain_project(backup), "_version": current_version + 1}
        try:
            write_project_file(backup)
        except OSError as e:
            raise web.HTTPInternalServerError(text=f"Nie udało się przywrócić kopii projektu ({e})") from e
        return web.json_response({"restored": filename, "version": current_version + 1})

    @routes.delete("/api/backups/projects/{filename}")
    async def delete_backup(request: web.Request) -> web.Response:
        filename = request.match_info["filename"]
        # Security: validate filename (hyphenated reasons such as before-save are valid)
        if not _valid_project_backup_name(filename):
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

        # Guaranteed project copy before deploying; linked from the ESPHome backup manifest.
        # If it fails, nothing is written. Prefer the browser's current project
        # (sent with the payload) over the possibly autosave-lagging server file.
        browser_project = d.get("project")
        if isinstance(browser_project, dict) and isinstance(browser_project.get("controllers"), list):
            validate_project(browser_project)
            # Deploying a stale browser copy must not bake pre-label names into
            # firmware or a backup: the client merges with the server first.
            check_project_version(browser_project, require_version=_requires_project_version(request))
            try:
                project_backup = create_project_backup(s, browser_project, "before-deploy")
            except (OSError, ValueError) as e:
                _LOG.error("Backup before-deploy (browser project) failed: %s", e)
                raise web.HTTPInternalServerError(
                    text=f"Nie udało się utworzyć kopii zapasowej projektu przed wdrożeniem plików — operacja przerwana, dane bez zmian ({e})") from e
        else:
            project_backup = require_project_backup("before-deploy", when="wdrożeniem plików")

        return web.json_response(apply_files(
            s, d.get("files", []), d.get("secrets", {}), d.get("force", []), project_backup=project_backup))

    # ---- ESPHome jobs
    async def _terminate_proc(proc: asyncio.subprocess.Process) -> None:
        if proc.returncode is not None:
            return
        try:
            proc.terminate()
        except ProcessLookupError:
            return
        try:
            await asyncio.wait_for(proc.wait(), timeout=5)
        except (asyncio.TimeoutError, TimeoutError):
            try:
                proc.kill()
            except ProcessLookupError:
                pass
            await proc.wait()

    async def run_job(job: Job, *args: str) -> None:
        job.add("$ esphome " + " ".join(args))
        deadline = job.started + JOB_TIMEOUT_S
        try:
            job.proc = await asyncio.create_subprocess_exec(
                s.esphome_bin, *args, cwd=s.esphome_dir, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
                env={**os.environ, "PYTHONUNBUFFERED": "1", "ESPHOME_NO_COLOR": "1"})
            assert job.proc.stdout
            while True:
                remaining = deadline - time.time()
                if remaining <= 0:
                    await _terminate_proc(job.proc)
                    job.add("[TIMEOUT - przekroczono limit czasu]")
                    job.status = "error"
                    return
                try:
                    # Independent of output: a silent process is timed out at the deadline.
                    raw = await asyncio.wait_for(job.proc.stdout.readline(), timeout=remaining)
                except (asyncio.TimeoutError, TimeoutError):
                    await _terminate_proc(job.proc)
                    job.add("[TIMEOUT - przekroczono limit czasu]")
                    job.status = "error"
                    return
                if not raw:
                    break
                job.add(re.sub(r"\x1b\[[0-9;]*m", "", raw.decode("utf-8", "replace")))
            try:
                rc = await asyncio.wait_for(job.proc.wait(), timeout=max(0.1, deadline - time.time() + 5))
            except (asyncio.TimeoutError, TimeoutError):
                await _terminate_proc(job.proc)
                job.add("[TIMEOUT - przekroczono limit czasu]")
                job.status = "error"
                return
            job.status = "ok" if rc == 0 else "error"
            job.add(f"[koniec, kod {rc}]")
        except FileNotFoundError:
            job.status = "error"
            job.add("Nie znaleziono programu esphome w tym kontenerze.")
        except Exception as e:  # noqa: BLE001 - reported to the user
            job.status = "error"
            job.add(f"Błąd: {e}")

    def start(title: str, *args: str, node: str | None = None) -> web.Response:
        if node and any(j.node == node and j.status == "running" for j in jobs.values()):
            raise web.HTTPConflict(text=f"Zadanie dla sterownika {node} już trwa — poczekaj na jego zakończenie")
        job = Job(uuid.uuid4().hex[:12], title, node=node)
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
        node = request.match_info["node"]
        return start(f"Sprawdzenie {node}", "config", node_file(request), node=node)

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
        return start(f"Wgrywanie {request.match_info['node']}", "run", f, "--no-logs", "--device", device, node=request.match_info["node"])

    @routes.get("/api/jobs/{id}")
    async def job_get(request: web.Request) -> web.Response:
        job = jobs.get(request.match_info["id"])
        if not job:
            raise web.HTTPNotFound()
        since = int(request.query.get("since", 0))
        return web.json_response({"status": job.status, "title": job.title, "node": job.node, "lines": job.lines[since:], "next": len(job.lines)})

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
        """Get areas from Home Assistant for import (with real floor names)."""
        need_ha()
        try:
            return web.json_response(await ha.get_areas())
        except HAError as e:
            raise web.HTTPBadGateway(text=str(e)) from e

    @routes.get("/api/ha/floors")
    async def ha_floors(_: web.Request) -> web.Response:
        """Get floors from Home Assistant for import."""
        need_ha()
        try:
            return web.json_response(await ha.get_floors())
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
            result = await ha.sync(await body(request))
        except HAError as e:
            raise web.HTTPBadGateway(text=str(e)) from e
        if isinstance(result, dict):
            log = result.get("log", [])
            mappings = result.get("mappings", [])
            warnings = result.get("warnings", [])
            floor_mappings = result.get("floor_mappings", [])
            area_mappings = result.get("area_mappings", [])
        else:  # legacy list-with-__MAPPINGS__ shape, kept for safety
            log, mappings, warnings = [], [], []
            floor_mappings, area_mappings = [], []
            for line in result or []:
                if isinstance(line, str) and line.startswith("__MAPPINGS__:"):
                    try:
                        mappings.extend(json.loads(line[13:]))
                    except (ValueError, TypeError):
                        pass
                else:
                    log.append(line)
        # Persist into the server project file as well; the browser applies the
        # same mappings to its current project so autosave cannot overwrite them.
        # This is a project write like any other: it takes the next _version.
        server_version: int | None = None
        try:
            if project_file.exists():
                project = json.loads(project_file.read_text(encoding="utf-8"))
                if isinstance(project, dict):
                    server_version = _project_version(project)
                    if (mappings or floor_mappings or area_mappings) and _apply_sync_mappings(
                            project, mappings, floor_mappings, area_mappings):
                        server_version = save_server_project(project)
                        _LOG.info("Persisted %d HA mappings to project", len(mappings) + len(floor_mappings) + len(area_mappings))
        except (OSError, ValueError, web.HTTPException) as e:
            _LOG.warning("Could not persist HA mappings to the project file (browser still receives them): %s", e)
        return web.json_response({"log": log, "mappings": mappings, "warnings": warnings,
                                  "floor_mappings": floor_mappings, "area_mappings": area_mappings,
                                  "version": server_version})

    # ---- Circuit labels (phone recognition): local save first, HA sync second
    # One lock per circuit serializes its label operations end to end: a slow
    # HA sync of an older label can never finish after (and overwrite in HA) a
    # newer label saved meanwhile for the same circuit.
    _label_locks: dict[str, asyncio.Lock] = {}

    def _label_lock(circuit_id: str) -> asyncio.Lock:
        lock = _label_locks.get(circuit_id)
        if lock is None:
            lock = _label_locks[circuit_id] = asyncio.Lock()
        return lock

    def _find_project_circuit(project: dict, circuit_id: str) -> dict:
        circuit = next((c for c in project.get("circuits", [])
                        if isinstance(c, dict) and c.get("id") == circuit_id), None)
        if circuit is None:
            raise web.HTTPNotFound(text=f"Brak obwodu {circuit_id} w projekcie")
        return circuit

    def _resolve_label_area(project: dict, payload: dict) -> tuple[str, bool]:
        """Room for a label: existing project area (by id or name) or a new one."""
        areas = project.get("areas")
        if not isinstance(areas, list):
            areas = project["areas"] = []
        area_id = payload.get("area_id")
        if area_id:
            if not any(isinstance(a, dict) and a.get("id") == area_id for a in areas):
                raise web.HTTPBadRequest(text=f"Nieznany pokój: {area_id!r}")
            return str(area_id), False
        name = str(payload.get("area") or "").strip()
        if not name:
            return "", False
        if len(name) > 100:
            raise web.HTTPBadRequest(text="Nazwa pokoju jest zbyt długa")
        hit = next((a for a in areas if isinstance(a, dict) and str(a.get("name") or "") == name), None) \
            or next((a for a in areas if isinstance(a, dict) and str(a.get("name") or "").lower() == name.lower()), None)
        if hit is not None:
            return str(hit["id"]), False
        floors = project.get("floors") if isinstance(project.get("floors"), list) else []
        floor_ref = payload.get("floor_id") or payload.get("floor")
        floor_id = ""
        if floor_ref:
            frec = next((f for f in floors if isinstance(f, dict)
                         and (f.get("id") == floor_ref or str(f.get("name") or "") == str(floor_ref))), None)
            if frec is not None:
                floor_id = str(frec.get("id") or "")
        if not floor_id and floors:
            floor_id = str(floors[0].get("id") or "")
        if not floor_id:
            floor_id = "parter"
            if not any(isinstance(f, dict) and f.get("id") == floor_id for f in floors):
                project.setdefault("floors", []).append({"id": floor_id, "name": "Parter", "level": 0})
        new_id = _new_area_id(project, name)
        areas.append({"id": new_id, "name": name, "floor": floor_id})
        return new_id, True

    def _label_response(project: dict, circuit: dict, sync_status: str, error: str | None,
                        version: int, room_created: bool = False, **extra: Any) -> web.Response:
        area_name = ""
        for a in project.get("areas", []) or []:
            if isinstance(a, dict) and a.get("id") == circuit.get("area"):
                area_name = str(a.get("name") or "")
                break
        out: dict[str, Any] = {
            "ok": True, "circuit_id": circuit.get("id"), "name": circuit.get("name"),
            "area": circuit.get("area") or "", "area_name": area_name,
            "room_created": room_created, "sync": sync_status, "error": error,
            "version": version, "labelSync": circuit.get("labelSync"),
            "unassigned": bool(circuit.get("unassigned")),
        }
        out.update(extra)
        return web.json_response(out)

    async def _try_sync_label(project: dict, circuit: dict) -> tuple[str, str | None, dict]:
        """Push the circuit's current label to HA; update labelSync in-memory.

        Returns (status, error, ha_result). Status stays "saved" when HA is not
        configured; becomes "error" (with message) when the HA update fails.
        The caller persists the project — the local label is never rolled back.
        """
        ls = dict(circuit.get("labelSync")) if isinstance(circuit.get("labelSync"), dict) else {}
        if not ha.available:
            return "saved", "Home Assistant jest niedostępny — etykieta zapisana lokalnie", {}
        try:
            result = await ha.sync_circuit_label(project, circuit)
        except (HAError, HAResolveError) as e:
            ls["status"] = "error"
            ls["error"] = str(e)
            circuit["labelSync"] = ls
            _LOG.warning("HA label sync failed for circuit %s: %s", circuit.get("id"), e)
            return "error", str(e), {}
        if result.get("ha_device_id"):
            circuit["ha_device_id"] = result["ha_device_id"]
        if result.get("area_id") and circuit.get("area"):
            for a in project.get("areas", []) or []:
                if isinstance(a, dict) and a.get("id") == circuit.get("area"):
                    a["ha_id"] = result["area_id"]
        ls.pop("error", None)
        ls["status"] = "synced"
        circuit["labelSync"] = ls
        return "synced", None, result

    async def _sync_label_and_persist(project: dict, circuit: dict) -> tuple[dict, dict, str, str | None, dict, int]:
        """Sync the label to HA, then persist only the sync outcome.

        ``project``/``circuit`` are the snapshot taken before the HA await;
        writing them back afterwards would silently drop changes saved
        meanwhile by another device. So the current project is reloaded and
        only the sync result (labelSync, HA device id, area ha_id) is applied
        — and only when the circuit's name/room still match the synced label.
        Returns (project, circuit, status, error, ha_result, version) with
        the freshest project/circuit objects.
        """
        intended_name = circuit.get("name") or ""
        intended_area = circuit.get("area") or ""
        sync_status, error, result = await _try_sync_label(project, circuit)
        if sync_status == "saved":
            return project, circuit, sync_status, error, result, _project_version(project)
        synced_ls = dict(circuit["labelSync"]) if isinstance(circuit.get("labelSync"), dict) else {}
        synced_device_id = circuit.get("ha_device_id")
        synced_area_ha_id = None
        if result.get("area_id") and intended_area:
            for a in project.get("areas", []) or []:
                if isinstance(a, dict) and a.get("id") == intended_area:
                    synced_area_ha_id = a.get("ha_id") or result["area_id"]
                    break
        fresh = load_server_project()
        fresh_circuit = _find_project_circuit(fresh, str(circuit.get("id")))
        if (fresh_circuit.get("name") or "") != intended_name or (fresh_circuit.get("area") or "") != intended_area:
            # The label changed elsewhere during the HA sync: keep that newer
            # label (and its labelSync) untouched instead of overwriting it
            # with this sync's outcome.
            _LOG.info("Label sync for circuit %s superseded meanwhile — result not persisted",
                      circuit.get("id"))
            return fresh, fresh_circuit, sync_status, error, result, _project_version(fresh)
        fresh_circuit["labelSync"] = synced_ls
        if synced_device_id:
            fresh_circuit["ha_device_id"] = synced_device_id
        if synced_area_ha_id:
            for a in fresh.get("areas", []) or []:
                if isinstance(a, dict) and a.get("id") == intended_area:
                    a["ha_id"] = synced_area_ha_id
                    break
        return fresh, fresh_circuit, sync_status, error, result, save_server_project(fresh)

    def _apply_label(project: dict, circuit: dict, name: str, area_id: str,
                     unassigned: bool = False) -> None:
        prev = {"name": circuit.get("name") or "", "area": circuit.get("area") or "",
                "unassigned": bool(circuit.get("unassigned"))}
        circuit["name"] = name
        circuit["area"] = area_id
        if unassigned:
            circuit["unassigned"] = True
        else:
            circuit.pop("unassigned", None)
        circuit["labelSync"] = {"status": "saved", "at": int(time.time()), "prev": prev}

    @routes.post("/api/circuits/{circuit_id}/label")
    async def circuit_label(request: web.Request) -> web.Response:
        """Save a circuit's name+room on the server first, then update HA exactly.

        The label stays saved even when HA fails; the response (and the stored
        labelSync) reports sync = saved | synced | error for a later retry.
        """
        d = await body(request)
        name = str(d.get("name") or "").strip()
        if not name:
            raise web.HTTPBadRequest(text="Brak nazwy obwodu")
        if len(name) > 100:
            raise web.HTTPBadRequest(text="Nazwa obwodu jest zbyt długa")
        circuit_id = request.match_info["circuit_id"]
        async with _label_lock(circuit_id):
            project = load_server_project()
            circuit = _find_project_circuit(project, circuit_id)
            area_id, room_created = _resolve_label_area(project, d)
            _apply_label(project, circuit, name, area_id)
            save_server_project(project)
            project, circuit, sync_status, error, result, version = await _sync_label_and_persist(project, circuit)
            return _label_response(project, circuit, sync_status, error, version,
                                   room_created=room_created or bool(result.get("room_created")))

    @routes.post("/api/circuits/{circuit_id}/label/retry")
    async def circuit_label_retry(request: web.Request) -> web.Response:
        """Retry the HA sync of one circuit's already-saved label."""
        async with _label_lock(request.match_info["circuit_id"]):
            project = load_server_project()
            circuit = _find_project_circuit(project, request.match_info["circuit_id"])
            ls = circuit.get("labelSync") if isinstance(circuit.get("labelSync"), dict) else {}
            if ls.get("status") == "synced":
                return _label_response(project, circuit, "synced", None,
                                       _project_version(project), already=True)
            if not isinstance(circuit.get("labelSync"), dict):
                circuit["labelSync"] = {"status": "saved", "at": int(time.time())}
            project, circuit, sync_status, error, result, version = await _sync_label_and_persist(project, circuit)
            return _label_response(project, circuit, sync_status, error, version,
                                   room_created=bool(result.get("room_created")))

    @routes.post("/api/circuits/{circuit_id}/label/undo")
    async def circuit_label_undo(request: web.Request) -> web.Response:
        """Undo the last label change of one circuit (name/room), then re-sync HA.

        The undone label becomes the new "prev", so undoing again redoes it.
        """
        async with _label_lock(request.match_info["circuit_id"]):
            project = load_server_project()
            circuit = _find_project_circuit(project, request.match_info["circuit_id"])
            ls = circuit.get("labelSync") if isinstance(circuit.get("labelSync"), dict) else {}
            prev = ls.get("prev") if isinstance(ls.get("prev"), dict) else None
            if not prev or not str(prev.get("name") or "").strip():
                raise web.HTTPConflict(text="Brak poprzedniej etykiety do cofnięcia")
            area_ids = {str(a.get("id")) for a in project.get("areas", []) or [] if isinstance(a, dict)}
            area_id = str(prev.get("area") or "") if str(prev.get("area") or "") in area_ids else ""
            _apply_label(project, circuit, str(prev["name"]).strip(), area_id,
                         unassigned=bool(prev.get("unassigned")))
            save_server_project(project)
            project, circuit, sync_status, error, result, version = await _sync_label_and_persist(project, circuit)
            return _label_response(project, circuit, sync_status, error, version,
                                   room_created=bool(result.get("room_created")), undone=True)

    @routes.get("/api/ha/automations")
    async def ha_automations(_: web.Request) -> web.Response:
        """Read-only ks_ automation configs from HA (legacy import reconstruction)."""
        need_ha()
        try:
            return web.json_response(await ha.get_ks_automations())
        except HAError as e:
            raise web.HTTPBadGateway(text=str(e)) from e

    @routes.get("/api/ha/automation-backups")
    async def ha_automation_backups(_: web.Request) -> web.Response:
        return web.json_response(ha.list_automation_backups())

    @routes.post("/api/ha/automation-backups/{filename}/restore")
    async def ha_automation_backup_restore(request: web.Request) -> web.Response:
        need_ha()
        filename = request.match_info["filename"]
        if not valid_automation_backup_name(filename):
            raise web.HTTPBadRequest(text="Nieprawidłowa nazwa kopii automatyzacji")
        try:
            restored = await ha.restore_automation_backup(filename)
        except FileNotFoundError as e:
            raise web.HTTPNotFound(text="Kopia automatyzacji nie istnieje") from e
        except HAError as e:
            raise web.HTTPBadGateway(text=str(e)) from e
        return web.json_response({"restored": restored, "from": filename})

    def io_project(d: dict) -> dict:
        """Project for IO tests: the browser's fresh copy when sent, else the server file."""
        proj = d.get("project") if isinstance(d, dict) else None
        if isinstance(proj, dict) and isinstance(proj.get("controllers"), list):
            validate_project(proj)
            return proj
        if not project_file.exists():
            raise web.HTTPNotFound(text="Brak projektu — najpierw zapisz projekt")
        try:
            data = json.loads(project_file.read_text(encoding="utf-8"))
        except (OSError, ValueError) as e:
            raise web.HTTPInternalServerError(text=f"Nie udało się odczytać projektu ({e})") from e
        if not isinstance(data, dict):
            raise web.HTTPInternalServerError(text="Uszkodzony plik projektu")
        return data

    @routes.get("/api/ha/bindings")
    async def ha_bindings(_: web.Request) -> web.Response:
        """Exact circuit/input -> HA entity bindings with states and controller availability."""
        need_ha()
        try:
            return web.json_response(await ha.bindings(io_project({})))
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
    async def ai_status(request: web.Request) -> web.Response:
        """Get AI configuration status (never reveals the key).

        ``?provider=`` lets the UI ask about the provider currently picked
        in the form, so changing the selection refreshes the view instantly.
        """
        override = request.query.get("provider", "")
        if override in AI_PROVIDERS:
            settings: dict = {"ai": {"provider": override}}
        else:
            settings = {}
            if project_file.exists():
                try:
                    stored = json.loads(project_file.read_text(encoding="utf-8"))
                    if isinstance(stored, dict) and isinstance(stored.get("settings"), dict):
                        settings = stored["settings"]
                except (OSError, ValueError):
                    settings = {}
        config = get_ai_config(settings, addon_options)
        return web.json_response({
            "provider": config.provider,
            "available": config.available,
            "providers": {k: {"name": v["name"], "supports_images": v["supports_images"],
                              "env_keys": v["env_keys"]} for k, v in AI_PROVIDERS.items()},
            "config_source": "addon" if addon_options and addon_options.get("ai_api_key") else "env" if config.available else "none",
        })

    @routes.post("/api/ai/generate")
    async def ai_generate(request: web.Request) -> web.Response:
        """Generate or edit project using AI.
        
        Security: Never sends secrets (keys) to AI providers.
        """
        d = await body(request)
        description = scrub_text(str(d.get("description", "")).strip())
        if not description:
            raise web.HTTPBadRequest(text="Brak opisu")
        if len(description) > 10000:
            raise web.HTTPBadRequest(text="Opis jest zbyt długi")

        # Editing merges the proposal with the project the browser shows
        # (autosave may lag behind it on the server); fall back to the
        # stored project when the browser did not send one.
        current = None
        if d.get("edit"):
            candidate = d.get("project")
            if isinstance(candidate, dict) and isinstance(candidate.get("controllers"), list):
                validate_project(candidate)
                current = candidate
            elif project_file.exists():
                try:
                    current = json.loads(project_file.read_text(encoding="utf-8"))
                except (OSError, ValueError) as e:
                    raise web.HTTPInternalServerError(
                        text=f"Nie udało się odczytać obecnego projektu ({e})") from e

        # Get AI config from project settings AND add-on options (on a copy —
        # never mutate the project the user is editing).
        settings: dict = {}
        if current and isinstance(current.get("settings"), dict):
            settings = json.loads(json.dumps(current["settings"]))
        elif project_file.exists():
            try:
                proj = json.loads(project_file.read_text(encoding="utf-8"))
                if isinstance(proj, dict) and isinstance(proj.get("settings"), dict):
                    settings = proj["settings"]
            except (OSError, ValueError):
                settings = {}

        provider_req = d.get("provider")
        if provider_req:
            if provider_req not in AI_PROVIDERS:
                raise web.HTTPBadRequest(text=f"Nieznany dostawca AI: {provider_req}")
            settings.setdefault("ai", {})["provider"] = provider_req

        config = get_ai_config(settings, addon_options)

        # Optional image upload (photo of the cabinet / plan): type + size capped.
        image_data = None
        image_mime = "image/jpeg"
        if d.get("image"):
            import base64
            img_str = d["image"]
            if not isinstance(img_str, str) or not img_str.strip():
                raise web.HTTPBadRequest(text="Nieprawidłowy format obrazu")
            payload = img_str.strip()
            if payload.startswith("data:"):
                header, sep, payload = payload.partition(",")
                if not sep:
                    raise web.HTTPBadRequest(text="Nieprawidłowy format obrazu")
                image_mime = header[len("data:"):].split(";")[0].strip().lower()
                if image_mime not in ALLOWED_IMAGE_MIME:
                    raise web.HTTPBadRequest(text="Dozwolony format obrazu to JPEG, PNG albo WebP")
            try:
                image_data = base64.b64decode(payload, validate=True)
            except ValueError:
                raise web.HTTPBadRequest(text="Nieprawidłowy format obrazu (uszkodzony plik)") from None
            if not image_data:
                raise web.HTTPBadRequest(text="Nieprawidłowy format obrazu (pusty plik)")
            if len(image_data) > MAX_IMAGE_BYTES:
                raise web.HTTPBadRequest(text="Obraz jest zbyt duży — maksymalny rozmiar to 5 MB")
        
        result = await generate_project(description, current, config, image_data, image_mime)
        return web.json_response(result)

    # ---- ESPHome files scan / import (read-only; secrets.yaml is never exposed)
    @routes.get("/api/esphome/files")
    async def esphome_files(_: web.Request) -> web.Response:
        return web.json_response(list_esphome_files(s))

    @routes.get("/api/esphome/files/{path:.*}")
    async def esphome_file(request: web.Request) -> web.Response:
        return web.json_response(read_esphome_file(s, request.match_info["path"]))

    @routes.post("/api/esphome/parse")
    async def esphome_parse(request: web.Request) -> web.Response:
        d = await body(request)
        content = d.get("content")
        if not isinstance(content, str) or not content.strip():
            raise web.HTTPBadRequest(text="Brak treści YAML do analizy")
        # The pasted content is never logged (it may contain references to secrets).
        return web.json_response(parse_esphome_yaml(content))

    # ---- Live testing (output control through the exact HA entity, input recognition by listening)
    _RESOLVE_STATUS = {"not_found": 404, "ambiguous": 409, "unavailable": 409, "bad_request": 400}

    @routes.post("/api/esphome/test/{node}/output/{output}")
    async def test_output(request: web.Request) -> web.Response:
        """Test one circuit output through its exact entity from the HA registries.

        Never guesses an entity_id and never reports success when the entity
        does not exist or is unavailable.
        """
        need_ha()
        node = request.match_info["node"]
        output = request.match_info["output"]
        if not NODE.match(node):
            raise web.HTTPBadRequest(text="Nieprawidłowa nazwa węzła")
        if not re.match(r"^[a-z0-9_]+$", output):
            raise web.HTTPBadRequest(text="Nieprawidłowa nazwa wyjścia")
        d = await body(request) if request.can_read_body else {}
        action = d.get("action", "toggle")
        if action not in ("toggle", "on", "off"):
            raise web.HTTPBadRequest(text="Nieprawidłowa akcja")
        project = io_project(d)
        ctrl = next((c for c in project.get("controllers", []) if c.get("node") == node), None)
        if not ctrl:
            raise web.HTTPNotFound(text=f"Sterownik {node} nie istnieje w projekcie")
        circuit = None
        if d.get("circuit_id"):
            circuit = next((c for c in project.get("circuits", [])
                            if c.get("id") == d["circuit_id"] and c.get("ctrl") == ctrl["id"]), None)
        if circuit is None:
            circuit = next((c for c in project.get("circuits", [])
                            if c.get("ctrl") == ctrl["id"] and (c.get("out") == output or c.get("out2") == output)), None)
        if circuit is None:
            raise web.HTTPNotFound(text=f"Brak obwodu na wyjściu {output} sterownika {node}")
        try:
            return web.json_response(await ha.set_circuit_output(project, circuit, action))
        except HAResolveError as e:
            exc_cls = {400: web.HTTPBadRequest, 404: web.HTTPNotFound, 409: web.HTTPConflict}.get(
                _RESOLVE_STATUS.get(e.code, 404), web.HTTPNotFound)
            raise exc_cls(text=str(e)) from e
        except HAError as e:
            raise web.HTTPBadGateway(text=str(e)) from e

    def _listen_channels(d: dict) -> list[str]:
        raw = d.get("channels")
        if not isinstance(raw, list):
            return []
        return [str(c) for c in raw if isinstance(c, str) and re.match(r"^[a-z0-9_]+$", c)][:200]

    @routes.post("/api/esphome/inputs/{node}/listen/start")
    async def listen_start(request: web.Request) -> web.Response:
        """Start recognition: snapshot the observable input entities of one controller.

        The browser polls listen/poll with this snapshot; whichever input's
        event/binary_sensor changes after the snapshot is the pressed button.
        """
        need_ha()
        node = request.match_info["node"]
        if not NODE.match(node):
            raise web.HTTPBadRequest(text="Nieprawidłowa nazwa węzła")
        d = await body(request) if request.can_read_body else {}
        project = io_project(d)
        if not any(c.get("node") == node for c in project.get("controllers", [])):
            raise web.HTTPNotFound(text=f"Sterownik {node} nie istnieje w projekcie")
        try:
            return web.json_response(await ha.listen_start(project, node, _listen_channels(d)))
        except HAError as e:
            raise web.HTTPBadGateway(text=str(e)) from e

    @routes.post("/api/esphome/inputs/{node}/listen/poll")
    async def listen_poll(request: web.Request) -> web.Response:
        """Report inputs whose HA entity changed since the snapshot from listen/start."""
        need_ha()
        node = request.match_info["node"]
        if not NODE.match(node):
            raise web.HTTPBadRequest(text="Nieprawidłowa nazwa węzła")
        d = await body(request) if request.can_read_body else {}
        project = io_project(d)
        if not any(c.get("node") == node for c in project.get("controllers", [])):
            raise web.HTTPNotFound(text=f"Sterownik {node} nie istnieje w projekcie")
        snapshot = d.get("snapshot")
        if snapshot is not None and not isinstance(snapshot, dict):
            raise web.HTTPBadRequest(text="Nieprawidłowa migawka nasłuchu")
        try:
            return web.json_response(await ha.listen_poll(project, node, _listen_channels(d), snapshot or {}))
        except HAError as e:
            raise web.HTTPBadGateway(text=str(e)) from e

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
