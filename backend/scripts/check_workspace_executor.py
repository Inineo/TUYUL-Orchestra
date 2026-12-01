"""Self-check for WorkflowOrchestrator workspace file executor (mocked AI response)."""

import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from services.orchestrator import WorkflowOrchestrator  # noqa: E402


def main() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp).resolve()
        (root / "src").mkdir()
        (root / "src" / "app.ts").write_text("export const version = 1;\n", encoding="utf-8")

        orch = WorkflowOrchestrator()
        orch.call_ai = lambda **kwargs: json.dumps({
            "summary": "Updated app.ts and created button.tsx, skipped invalid path",
            "operations": [
                {"action": "edit", "path": "src/app.ts", "target": "version = 1", "replacement": "version = 2"},
                {"action": "write", "path": "src/button.tsx", "content": "export const Btn = () => null;\n"},
                {"action": "write", "path": "../escape.txt", "content": "bad"},
            ],
        })

        res = orch.execute_workspace_task(
            role="frontend",
            task_title="Bump version and add Btn",
            active_file="src/app.ts",
            workspace_root=root,
        )

        assert len(res["applied"]) == 2, f"Expected 2 applied, got {res['applied']}"
        assert len(res["failed"]) == 1, f"Expected 1 blocked, got {res['failed']}"
        assert "version = 2" in (root / "src" / "app.ts").read_text(encoding="utf-8")
        assert (root / "src" / "button.tsx").exists()

    print("[PASS] workspace executor self-check OK")


if __name__ == "__main__":
    main()
