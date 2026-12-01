"""Lightweight stdio MCP Server bridging Antigravity (AGY) chat to Kibi Orchestra."""

from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.request
from typing import Any, Dict

BACKEND_URL = os.getenv("ORCHESTRA_BACKEND_URL", "http://localhost:8000").rstrip("/")
PROTOCOL_VERSION = "2024-11-05"

TOOLS = [
    {
        "name": "send_to_orchestra_pm",
        "description": "Send a mission/prompt from AGY chat to Kibi Orchestra PM with the active workspace folder and open file.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "goal": {"type": "string", "description": "Mission or feature prompt for the Orchestra PM"},
                "workspace_path": {"type": "string", "description": "Absolute path to the workspace folder open in AGY"},
                "active_file": {"type": "string", "description": "Relative or absolute path of the currently open file in AGY"},
                "auto_execute": {"type": "boolean", "description": "If true, immediately execute frontend/backend subtasks on workspace"},
            },
            "required": ["goal"],
        },
    },
    {
        "name": "execute_orchestra_task",
        "description": "Dispatch a coding task directly to Orchestra Frontend or Backend agent to edit files in the AGY workspace.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "role": {"type": "string", "enum": ["frontend", "backend"], "description": "Target agent role"},
                "task_title": {"type": "string", "description": "Specific coding task to execute"},
                "workspace_path": {"type": "string", "description": "Absolute path to the workspace folder"},
                "active_file": {"type": "string", "description": "Currently open file for context"},
                "model": {"type": "string", "description": "Optional 9Router model override"},
            },
            "required": ["role", "task_title"],
        },
    },
    {
        "name": "get_orchestra_workspace",
        "description": "Get the active workspace folder and sample files currently connected to Kibi Orchestra.",
        "inputSchema": {"type": "object", "properties": {}},
    },
]


def http_json(method: str, path: str, body: Dict[str, Any] | None = None) -> Dict[str, Any]:
    """Call Kibi Orchestra FastAPI backend using stdlib urllib."""
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(
        f"{BACKEND_URL}{path}",
        data=data,
        method=method,
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=90) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")
        return {"success": False, "error": f"HTTP {exc.code}: {detail}"}
    except Exception as exc:
        return {"success": False, "error": f"Backend unreachable at {BACKEND_URL}: {exc}"}


def handle_tool_call(name: str, args: Dict[str, Any]) -> Dict[str, Any]:
    """Dispatch MCP tool call to Kibi Orchestra REST API."""
    if name == "get_orchestra_workspace":
        return http_json("GET", "/api/workspace")

    if name == "execute_orchestra_task":
        return http_json("POST", "/api/tasks/execute-workspace", {
            "role": args.get("role", "frontend"),
            "task_title": args["task_title"],
            "workspace_path": args.get("workspace_path"),
            "active_file": args.get("active_file"),
            "model": args.get("model"),
        })

    if name == "send_to_orchestra_pm":
        ws = args.get("workspace_path")
        if ws:
            ws_res = http_json("POST", "/api/workspace", {"workspace_path": ws})
            if not ws_res.get("success", True) and "error" in ws_res:
                return ws_res

        active_file = args.get("active_file")
        goal = args["goal"]
        if active_file:
            goal = f"{goal}\n[Active AGY File: {active_file}]"

        decomposed = http_json("POST", "/api/missions/decompose", {"goal": goal, "save_to_obsidian": True})
        if not args.get("auto_execute"):
            return decomposed

        executions = []
        for task in decomposed.get("tasks", []):
            role = str(task.get("assignedRole", "")).lower()
            if role in ("frontend", "backend"):
                executions.append({
                    "role": role,
                    "title": task.get("title", ""),
                    "result": http_json("POST", "/api/tasks/execute-workspace", {
                        "role": role,
                        "task_title": task.get("title", ""),
                        "active_file": active_file,
                        "workspace_path": ws,
                        "task_id": task.get("id"),
                    }),
                })
        return {"mission": decomposed, "executions": executions}

    return {"success": False, "error": f"Unknown tool: {name}"}


def handle_request(msg: Dict[str, Any]) -> Dict[str, Any] | None:
    """Process one JSON-RPC 2.0 MCP message."""
    method = msg.get("method", "")
    req_id = msg.get("id")
    params = msg.get("params") or {}

    if req_id is None:
        return None  # Notification (e.g. notifications/initialized)

    if method == "initialize":
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "kibi-orchestra-mcp", "version": "1.0.0"},
            },
        }

    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": req_id, "result": {"tools": TOOLS}}

    if method == "tools/call":
        tool_name = params.get("name", "")
        tool_args = params.get("arguments") or {}
        result = handle_tool_call(tool_name, tool_args)
        is_error = bool(isinstance(result, dict) and result.get("error"))
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "content": [{"type": "text", "text": json.dumps(result, indent=2)}],
                "isError": is_error,
            },
        }

    return {
        "jsonrpc": "2.0",
        "id": req_id,
        "error": {"code": -32601, "message": f"Method not found: {method}"},
    }


def main() -> None:
    for line in sys.stdin:
        raw = line.strip()
        if not raw:
            continue
        try:
            msg = json.loads(raw)
            resp = handle_request(msg)
            if resp is not None:
                sys.stdout.write(json.dumps(resp) + "\n")
                sys.stdout.flush()
        except Exception as exc:
            err = {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": str(exc)}}
            sys.stdout.write(json.dumps(err) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()
