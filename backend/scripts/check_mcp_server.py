"""Self-check for stdio MCP server JSON-RPC handshake and tool registration."""

import json
import subprocess
import sys
from pathlib import Path

MCP_SERVER = Path(__file__).resolve().parent.parent / "mcp_server.py"


def main() -> None:
    requests_payload = "\n".join([
        json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}),
        json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}),
        json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}),
    ]) + "\n"

    proc = subprocess.run(
        [sys.executable, str(MCP_SERVER)],
        input=requests_payload,
        text=True,
        capture_output=True,
        timeout=10,
        check=True,
    )

    lines = [json.loads(line) for line in proc.stdout.strip().splitlines() if line.strip()]
    assert len(lines) == 2, f"Expected 2 responses, got {len(lines)}: {lines}"
    assert lines[0]["result"]["serverInfo"]["name"] == "kibi-orchestra-mcp"
    tool_names = {t["name"] for t in lines[1]["result"]["tools"]}
    assert {"send_to_orchestra_pm", "execute_orchestra_task", "get_orchestra_workspace"} <= tool_names
    print("[PASS] MCP server self-check OK")


if __name__ == "__main__":
    main()
