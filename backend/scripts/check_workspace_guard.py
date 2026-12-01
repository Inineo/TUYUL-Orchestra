"""Self-check for workspace path guard and safe file operations."""

import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from services.workspace import (  # noqa: E402
    edit_workspace_file,
    list_workspace_files,
    read_workspace_file,
    resolve_safe_path,
    write_workspace_file,
)


def main() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp).resolve()

        # 1. Valid write / read / edit
        write_workspace_file("src/hello.ts", "export const msg = 'hi';\n", workspace_root=root)
        assert "hi" in read_workspace_file("src/hello.ts", workspace_root=root)
        edit_workspace_file("src/hello.ts", "'hi'", "'hello'", workspace_root=root)
        assert "hello" in read_workspace_file("src/hello.ts", workspace_root=root)

        # 2. Listing excludes sensitive files
        (root / ".env").write_text("SECRET=123", encoding="utf-8")
        files = list_workspace_files(workspace_root=root)
        assert "src/hello.ts" in files
        assert ".env" not in files

        # 3. Path traversal blocked
        for bad in ("../outside.txt", ".env", ".git/config", "keys/id.pem", "api_key.txt"):
            blocked = False
            try:
                resolve_safe_path(bad, workspace_root=root)
            except ValueError:
                blocked = True
            assert blocked, f"Expected block for {bad}"

    print("[PASS] workspace guard self-check OK")


if __name__ == "__main__":
    main()
