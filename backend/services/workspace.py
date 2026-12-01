"""Safe workspace context & file operations with path-traversal and secret guards."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Optional

_DEFAULT_WORKSPACE = Path(__file__).resolve().parent.parent.parent
_ACTIVE_WORKSPACE: Path = Path(os.getenv("WORKSPACE_PATH", str(_DEFAULT_WORKSPACE))).resolve()

_IGNORED_DIRS = {".git", "node_modules", "__pycache__", "dist", "build", ".venv", "venv"}
_SENSITIVE_FILENAMES = {".env", "credentials.json", "auth.json", "session.json"}
_SENSITIVE_SUBSTRINGS = ("secret", "token", "password", "private_key", "apikey", "api_key", "api-key")
_SENSITIVE_EXTENSIONS = {".key", ".pem", ".p12", ".pfx", ".cer", ".crt"}


def get_workspace() -> Path:
    """Return the active workspace root directory."""
    return _ACTIVE_WORKSPACE


def set_workspace(path_str: str) -> Path:
    """Validate and switch the active workspace root directory."""
    global _ACTIVE_WORKSPACE
    candidate = Path(path_str).expanduser().resolve()
    if not candidate.exists() or not candidate.is_dir():
        raise ValueError(f"Workspace path tidak ditemukan atau bukan direktori: {candidate}")
    _ACTIVE_WORKSPACE = candidate
    return _ACTIVE_WORKSPACE


def _is_sensitive_path(rel_path: Path) -> bool:
    """Block access to .env, .git internals, keys, and credential files."""
    parts_lower = [p.lower() for p in rel_path.parts]
    if ".git" in parts_lower:
        return True
    name_lower = rel_path.name.lower()
    if name_lower in _SENSITIVE_FILENAMES or name_lower.startswith(".env."):
        return True
    if rel_path.suffix.lower() in _SENSITIVE_EXTENSIONS:
        return True
    return any(tok in name_lower for tok in _SENSITIVE_SUBSTRINGS)


def resolve_safe_path(target_path: str, workspace_root: Optional[Path] = None, allow_dir: bool = False) -> Path:
    """Resolve a path inside workspace_root, rejecting traversal and sensitive files."""
    root = (workspace_root or get_workspace()).resolve()
    raw = Path(target_path)
    resolved = raw.resolve() if raw.is_absolute() else (root / raw).resolve()

    try:
        rel = resolved.relative_to(root)
    except ValueError as exc:
        raise ValueError(f"Akses ditolak: path di luar workspace ({target_path})") from exc

    if not allow_dir and (rel == Path(".") or _is_sensitive_path(rel)):
        raise ValueError(f"Akses ditolak: file sensitif atau tidak valid ({rel})")
    if allow_dir and ".git" in [p.lower() for p in rel.parts]:
        raise ValueError("Akses ditolak: direktori .git")

    return resolved


def list_workspace_files(rel_dir: str = ".", limit: int = 120, workspace_root: Optional[Path] = None) -> list[str]:
    """List non-ignored relative file paths inside the workspace."""
    root = (workspace_root or get_workspace()).resolve()
    base = resolve_safe_path(rel_dir, workspace_root=root, allow_dir=True) if rel_dir != "." else root
    if not base.is_dir():
        return []

    results: list[str] = []
    for current_root, dirs, files in os.walk(base):
        dirs[:] = sorted(d for d in dirs if d not in _IGNORED_DIRS)
        for fname in sorted(files):
            full = Path(current_root) / fname
            rel = full.relative_to(root)
            if _is_sensitive_path(rel):
                continue
            results.append(rel.as_posix())
            if len(results) >= limit:
                return results
    return results


def read_workspace_file(target_path: str, max_chars: int = 16000, workspace_root: Optional[Path] = None) -> str:
    """Read a UTF-8 text file inside the workspace."""
    resolved = resolve_safe_path(target_path, workspace_root=workspace_root)
    if not resolved.is_file():
        raise FileNotFoundError(f"File tidak ditemukan: {target_path}")
    text = resolved.read_text(encoding="utf-8", errors="replace")
    return text[:max_chars]


def write_workspace_file(target_path: str, content: str, workspace_root: Optional[Path] = None) -> dict:
    """Create or overwrite a file inside the workspace."""
    root = (workspace_root or get_workspace()).resolve()
    resolved = resolve_safe_path(target_path, workspace_root=root)
    resolved.parent.mkdir(parents=True, exist_ok=True)
    resolved.write_text(content, encoding="utf-8")
    return {"path": resolved.relative_to(root).as_posix(), "bytes": len(content.encode("utf-8"))}


def edit_workspace_file(target_path: str, target: str, replacement: str, workspace_root: Optional[Path] = None) -> dict:
    """Replace an exact snippet in an existing workspace file."""
    root = (workspace_root or get_workspace()).resolve()
    resolved = resolve_safe_path(target_path, workspace_root=root)
    if not resolved.is_file():
        raise FileNotFoundError(f"File tidak ditemukan: {target_path}")
    content = resolved.read_text(encoding="utf-8")
    if target not in content:
        raise ValueError(f"Target snippet tidak ditemukan di {target_path}")
    updated = content.replace(target, replacement, 1)
    resolved.write_text(updated, encoding="utf-8")
    return {"path": resolved.relative_to(root).as_posix(), "bytes": len(updated.encode("utf-8"))}
