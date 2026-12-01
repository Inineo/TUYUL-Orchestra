"""All-in-one onboarding, dependency installer, and .env setup wizard for Kibi Orchestra."""

from __future__ import annotations

import argparse
import getpass
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
ENV_EXAMPLE = ROOT_DIR / ".env.example"
ENV_FILE = ROOT_DIR / ".env"


def parse_env_file(path: Path) -> dict[str, str]:
    """Read KEY=VALUE pairs from an existing .env file."""
    values: dict[str, str] = {}
    if not path.exists():
        return values
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        values[key.strip()] = val.strip().strip('"').strip("'")
    return values


def render_env_content(template_text: str, updates: dict[str, str], existing: dict[str, str]) -> str:
    """Apply updated values onto .env.example template while preserving comments and existing keys."""
    merged = {**existing, **{k: v for k, v in updates.items() if v is not None}}
    seen: set[str] = set()
    out_lines: list[str] = []

    for line in template_text.splitlines():
        match = re.match(r"^([A-Z0-9_]+)\s*=\s*(.*)$", line.strip())
        if match:
            key = match.group(1)
            seen.add(key)
            if key in merged:
                val = merged[key].replace('"', '\\"')
                out_lines.append(f'{key}="{val}"')
                continue
        out_lines.append(line)

    extra_keys = [k for k in merged if k not in seen and merged[k] != ""]
    if extra_keys:
        out_lines.append("")
        out_lines.append("# --- EXTRA ---")
        for key in extra_keys:
            val = merged[key].replace('"', '\\"')
            out_lines.append(f'{key}="{val}"')

    return "\n".join(out_lines) + "\n"


def detect_obsidian_candidates() -> list[Path]:
    """Scan common local directories for existing Obsidian vaults."""
    home = Path.home()
    roots = [
        home / "Documents" / "Obsidian",
        home / "Obsidian",
        home / "Documents",
    ]
    if os.name == "nt":
        roots.extend([Path("D:/Obsidian"), Path("C:/Obsidian")])

    found: list[Path] = []
    for base in roots:
        if not base.exists() or not base.is_dir():
            continue
        if (base / ".obsidian").is_dir():
            found.append(base)
        try:
            for child in base.iterdir():
                if child.is_dir() and (child / ".obsidian").is_dir() and child not in found:
                    found.append(child)
        except OSError:
            continue
    return found


def ping_9router(url: str, timeout: float = 2.0) -> tuple[bool, list[str]]:
    """Check if 9Router gateway is reachable and return up to 5 model IDs."""
    endpoint = f"{url.rstrip('/')}/v1/models"
    req = urllib.request.Request(endpoint, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            if resp.status != 200:
                return False, []
            payload = json.loads(resp.read().decode("utf-8"))
            models = [m.get("id", "") for m in payload.get("data", []) if m.get("id")]
            return True, models[:5]
    except (urllib.error.URLError, TimeoutError, ValueError, OSError):
        return False, []


def prompt_text(label: str, default: str = "", secret: bool = False) -> str:
    """Prompt user with a default value; empty input keeps default."""
    if secret:
        hint = " [tersimpan, Enter untuk pertahankan]" if default else ""
        val = getpass.getpass(f"{label}{hint}: ").strip()
        return val if val else default
    hint = f" [{default}]" if default else ""
    val = input(f"{label}{hint}: ").strip()
    return val if val else default


def prompt_yes_no(label: str, default: bool = True) -> bool:
    """Prompt yes/no question with default."""
    suffix = "[Y/n]" if default else "[y/N]"
    raw = input(f"{label} {suffix}: ").strip().lower()
    if not raw:
        return default
    return raw in {"y", "yes", "ya"}


def find_tool(name: str) -> str | None:
    """Resolve executable path across platforms."""
    return shutil.which(name)


def run_cmd(cmd: list[str], cwd: Path = ROOT_DIR) -> bool:
    """Run subprocess command with shell=True on Windows for .cmd/.ps1 wrappers."""
    try:
        res = subprocess.run(cmd, cwd=str(cwd), shell=(os.name == "nt"))
        return res.returncode == 0
    except OSError as exc:
        print(f"   [ERR] Gagal menjalankan {' '.join(cmd)}: {exc}", file=sys.stderr)
        return False


def check_and_install_dependencies(non_interactive: bool = False, skip_install: bool = False) -> bool:
    """Verify system tools and optionally install 9Router, npm, and pip dependencies."""
    print("\n--- Tahap 1: Cek Tools & Dependencies ---")
    required = ("node", "npm", "python", "git")
    missing = [tool for tool in required if not find_tool(tool)]
    if missing:
        print(f"[ERR] Tool wajib belum terpasang di PATH: {', '.join(missing)}", file=sys.stderr)
        return False
    print("[OK] node, npm, python, git tersedia.")

    if find_tool("gh"):
        print("[OK] GitHub CLI (gh) tersedia.")
    else:
        print("[WARN] GitHub CLI (gh) belum terpasang (opsional, dibutuhkan untuk fitur GitHub Issue/PR).")

    if skip_install:
        print("[i] --skip-install aktif: melewati instalasi 9Router/npm/pip.")
        return True

    if not find_tool("9router"):
        print("[WARN] 9router belum terpasang di PATH.")
        do_9router = True if non_interactive else prompt_yes_no("Install 9router global (`npm install -g 9router`)?", default=True)
        if do_9router:
            if run_cmd(["npm", "install", "-g", "9router"]):
                print("[OK] 9router berhasil diinstall.")
            else:
                print("[WARN] Instalasi 9router gagal; bisa dipasang manual dengan `npm install -g 9router`.")
    else:
        print("[OK] 9router sudah terpasang.")

    do_deps = True if non_interactive else prompt_yes_no("Install/update dependency frontend (npm) & backend (pip)?", default=True)
    if do_deps:
        print("[*] Menjalankan `npm install`...")
        if not run_cmd(["npm", "install"]):
            print("[ERR] `npm install` gagal.", file=sys.stderr)
            return False
        req_file = ROOT_DIR / "backend" / "requirements.txt"
        if req_file.exists():
            print("[*] Menjalankan `pip install -r backend/requirements.txt`...")
            if not run_cmd([sys.executable, "-m", "pip", "install", "-r", str(req_file)]):
                print("[ERR] `pip install` gagal.", file=sys.stderr)
                return False
        print("[*] Mendaftarkan perintah terminal `kibi-orchestra` (`npm link`)...")
        if run_cmd(["npm", "link"]):
            print("[OK] Perintah `kibi-orchestra` aktif di terminal PATH.")
        else:
            print("[WARN] `npm link` gagal; Anda tetap bisa menjalankan via `npm run dev`.")
        print("[OK] Semua dependency frontend & backend terpasang.")

    return True


def run_wizard(non_interactive: bool = False, skip_install: bool = False) -> int:
    """Execute full onboarding installer and write .env."""
    if not ENV_EXAMPLE.exists():
        print(f"[ERR] Template tidak ditemukan: {ENV_EXAMPLE}", file=sys.stderr)
        return 1

    print("=== Kibi Orchestra All-in-One Setup ===")
    if not check_and_install_dependencies(non_interactive=non_interactive, skip_install=skip_install):
        return 1

    print("\n--- Tahap 2: Konfigurasi Environment (.env) & Obsidian ---")
    existing = parse_env_file(ENV_FILE)
    template_text = ENV_EXAMPLE.read_text(encoding="utf-8")

    if ENV_FILE.exists():
        print(f"[i] .env ditemukan ({ENV_FILE}); nilai lama dipakai sebagai default.")

    default_url = existing.get("VITE_9ROUTER_URL", "http://localhost:20128")
    router_url = default_url if non_interactive else prompt_text("1. 9Router Gateway URL", default_url)

    reachable, sample_models = ping_9router(router_url)
    if reachable:
        print(f"   [OK] 9Router online ({len(sample_models)}+ model terdeteksi, contoh: {', '.join(sample_models[:3])})")
    else:
        print(f"   [WARN] 9Router belum merespons di {router_url} (jalankan `9router` di terminal terpisah).")

    default_key = existing.get("VITE_9ROUTER_API_KEY", "")
    router_key = default_key if non_interactive else prompt_text("2. 9Router API Key (opsional)", default_key, secret=True)

    default_model = existing.get("DEFAULT_AI_MODEL", sample_models[0] if sample_models else "openai/gpt-4o-mini")
    ai_model = default_model if non_interactive else prompt_text("3. Default AI Model", default_model)

    candidates = detect_obsidian_candidates()
    fallback_obsidian = str(
        (candidates[0] / "antigravity") if candidates else (Path.home() / "Documents" / "Obsidian" / "antigravity")
    )
    default_obsidian = existing.get("OBSIDIAN_ANTIGRAVITY_PATH") or fallback_obsidian
    if candidates and not non_interactive:
        print(f"   [i] Obsidian vault terdeteksi: {', '.join(str(c) for c in candidates[:3])}")
    obsidian_path_str = default_obsidian if non_interactive else prompt_text("4. Path Obsidian Antigravity", default_obsidian)

    default_proj = existing.get("CURRENT_PROJECT_NAME", "Kibi-Orchestra")
    project_name = default_proj if non_interactive else prompt_text("5. Nama Project (CURRENT_PROJECT_NAME)", default_proj)

    obsidian_path = Path(obsidian_path_str).expanduser()
    default_kb = existing.get(
        "OBSIDIAN_KNOWLEDGE_BUG_PATH",
        str(obsidian_path.parent / "Knowledge Bug" if obsidian_path.name == "antigravity" else obsidian_path / "Knowledge Bug"),
    )
    kb_path_str = default_kb if non_interactive else prompt_text("6. Path Global Knowledge Bug", default_kb)

    updates = {
        "VITE_9ROUTER_URL": router_url,
        "VITE_9ROUTER_API_KEY": router_key,
        "DEFAULT_AI_MODEL": ai_model,
        "OBSIDIAN_ANTIGRAVITY_PATH": str(obsidian_path),
        "CURRENT_PROJECT_NAME": project_name,
        "OBSIDIAN_KNOWLEDGE_BUG_PATH": str(Path(kb_path_str).expanduser()),
    }

    ENV_FILE.write_text(render_env_content(template_text, updates, existing), encoding="utf-8")
    print(f"[OK] Konfigurasi tersimpan ke {ENV_FILE}")

    project_dir = obsidian_path / project_name
    for sub in ("plan", "conversation", "docs/features", "docs/postmortems"):
        (project_dir / sub).mkdir(parents=True, exist_ok=True)
    Path(kb_path_str).expanduser().mkdir(parents=True, exist_ok=True)
    print(f"[OK] Folder Obsidian siap di {project_dir}")

    vault_script = ROOT_DIR / "backend" / "scripts" / "setup_obsidian_vault.py"
    if not non_interactive and vault_script.exists() and (obsidian_path.parent / ".obsidian").is_dir():
        if prompt_yes_no("Jalankan setup visual Obsidian (CSS glow & graph palette)?", default=False):
            subprocess.run([sys.executable, str(vault_script)], check=False)

    print("\nSelesai! Jalankan `kibi-orchestra` di terminal (atau frontend: `npm run dev` | backend: `python backend/main.py`)")
    return 0


def run_self_check() -> None:
    """Verify env parsing, rendering, tool detection, and path detection without modifying workspace .env."""
    sample_tpl = 'VITE_9ROUTER_URL="http://localhost:20128"\nOBSIDIAN_ANTIGRAVITY_PATH=""\n'
    rendered = render_env_content(
        sample_tpl,
        {"VITE_9ROUTER_URL": "http://localhost:20128", "OBSIDIAN_ANTIGRAVITY_PATH": "D:/Obsidian/antigravity"},
        {"CUSTOM_FLAG": "1"},
    )
    assert 'OBSIDIAN_ANTIGRAVITY_PATH="D:/Obsidian/antigravity"' in rendered
    assert 'CUSTOM_FLAG="1"' in rendered
    assert isinstance(detect_obsidian_candidates(), list)
    assert find_tool("python") is not None
    print("[PASS] setup.py self-check OK")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Kibi Orchestra all-in-one onboarding setup wizard")
    parser.add_argument("--yes", action="store_true", help="Non-interactive mode using detected/default values")
    parser.add_argument("--skip-install", action="store_true", help="Skip 9Router, npm, and pip installation steps")
    parser.add_argument("--check", action="store_true", help="Run internal self-check without writing .env")
    args = parser.parse_args()

    if args.check:
        run_self_check()
        sys.exit(0)

    sys.exit(run_wizard(non_interactive=args.yes, skip_install=args.skip_install))
