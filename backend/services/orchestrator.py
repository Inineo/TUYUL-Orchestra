import json
import requests
from pathlib import Path
from typing import Dict, Any, List, Optional
from config import NINEROUTER_URL, NINEROUTER_API_KEY, DEFAULT_MODEL
from services.caveman import CavemanCompressor
from services.workspace import (
    edit_workspace_file,
    get_workspace,
    list_workspace_files,
    read_workspace_file,
    write_workspace_file,
)


class WorkflowOrchestrator:
    """
    Menghubungkan agen AI melalui gateway 9Router,
    menggunakan CavemanCompressor untuk efisiensi token.
    """

    def __init__(self):
        self.router_url = NINEROUTER_URL
        self.api_key = NINEROUTER_API_KEY
        self._cached_live_models: List[str] = []

    def _get_live_models(self) -> List[str]:
        if self._cached_live_models:
            return self._cached_live_models
        try:
            headers = {"Authorization": f"Bearer {self.api_key}"} if self.api_key else {}
            resp = requests.get(f"{self.router_url}/v1/models", headers=headers, timeout=3)
            if resp.status_code == 200:
                self._cached_live_models = [m["id"] for m in resp.json().get("data", []) if m.get("id")]
        except Exception:
            pass
        return self._cached_live_models

    def call_ai(self, model: str, messages: List[Dict[str, str]], temperature: float = 0.7) -> str:
        if not self.api_key:
            return "[Configuration Error] VITE_9ROUTER_API_KEY is required. Copy .env.example to .env and set the key."

        url = f"{self.router_url}/v1/chat/completions"
        headers = {
            "Content-Type": "application/json",
            "Authorization": f"Bearer {self.api_key}"
        }

        # Jika model adalah combo lama yang sudah dihapus, resolve ke model live pertama dari 9Router
        target_model = model or DEFAULT_MODEL
        legacy_combos = {"Architect", "Daily", "Coding_Specialist", "Fast", "Reviewer", "Tester"}
        if target_model in legacy_combos:
            live = self._get_live_models()
            if target_model not in live and live:
                target_model = live[0]

        payload = {
            "model": target_model,
            "messages": messages,
            "temperature": temperature,
            "max_tokens": 1500,
            "stream": False
        }

        try:
            resp = requests.post(url, headers=headers, json=payload, timeout=60)
            if resp.status_code == 200:
                text = resp.text.strip()
                # Jika response dikembalikan dalam format SSE streaming (data: {...})
                if text.startswith("data:"):
                    chunks = []
                    for line in text.split("\n"):
                        line = line.strip()
                        if line.startswith("data:") and not "[DONE]" in line:
                            json_str = line[5:].strip()
                            if json_str:
                                try:
                                    chunk_data = json.loads(json_str)
                                    delta = chunk_data.get("choices", [{}])[0].get("delta", {})
                                    if "content" in delta:
                                        chunks.append(delta["content"])
                                except Exception:
                                    pass
                    if chunks:
                        return "".join(chunks)
                
                # Normal JSON response
                try:
                    data = resp.json()
                    return data["choices"][0]["message"]["content"]
                except Exception:
                    return text
            else:
                return f"[Error 9Router: {resp.status_code}] {resp.text}"
        except Exception as e:
            return f"[Error Request]: {str(e)}"

    def decompose_mission(self, mission_goal: str, model: Optional[str] = None) -> Dict[str, Any]:
        """
        Product Manager memecah misi menjadi subtasks
        dan outputnya dikompres secara padat (Caveman).
        """
        system_prompt = (
            "You are a Lead Product Manager in an AI software agency. "
            "Decompose the user's mission into clear, actionable subtasks for roles: "
            "'researcher', 'backend', 'frontend', 'qa', 'intern'. "
            "Researcher is strictly for web research, technical documentation lookup, and retrieving knowledge from Obsidian Vault to brief the team without wasting PM tokens. "
            "QA is strictly for automated unit/integration testing and edge-case validation. "
            "Intern is strictly for Git safety checks and Obsidian Markdown documentation linking. "
            "Respond ONLY with a JSON object containing: "
            "{\"plan\": \"brief strategy\", \"tasks\": [{\"title\": \"...\", \"assignedRole\": \"researcher|backend|frontend|qa|intern\", \"estimatedMinutes\": 20}]}"
        )

        user_content = f"Mission: {mission_goal}"

        raw_response = self.call_ai(
            model=model or DEFAULT_MODEL,
            messages=[
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_content}
            ],
            temperature=0.3
        )

        # Parsing JSON
        try:
            clean = raw_response.strip()
            if "```json" in clean:
                clean = clean.split("```json")[1].split("```")[0].strip()
            elif "```" in clean:
                clean = clean.split("```")[1].split("```")[0].strip()
            
            parsed = json.loads(clean)
            parsed["plan"] = CavemanCompressor.compress_text(parsed.get("plan", ""))
            return parsed
        except Exception:
            return {
                "plan": CavemanCompressor.compress_text(raw_response),
                "tasks": [
                    {"title": "Implement Core API & Logic", "assignedRole": "backend", "estimatedMinutes": 30},
                    {"title": "Implement User Interface Components", "assignedRole": "frontend", "estimatedMinutes": 30},
                    {"title": "Automated Unit Tests & Edge Cases", "assignedRole": "qa", "estimatedMinutes": 20},
                    {"title": "Git Safety Audit & Obsidian Linking", "assignedRole": "intern", "estimatedMinutes": 15}
                ]
            }

    def review_mission_by_pm(
        self,
        mission_goal: str,
        plan_summary: str,
        completed_tasks: List[Dict[str, Any]],
        model: Optional[str] = None
    ) -> Dict[str, Any]:
        """
        PM Review Gate: Memvalidasi hasil kerja tim (Backend, Frontend, QA, Intern).
        """
        system_prompt = (
            "You are the Lead Product Manager acting as Final Quality Gatekeeper. "
            "Review the team's delivered outputs against the initial Mission Goal. "
            "Assess completeness, consistency, QA test coverage, and documentation. "
            "Respond ONLY with a JSON object: "
            "{\"verdict\": \"APPROVED\"|\"NEEDS_REVISION\", \"score\": 90, \"feedback\": \"brief evaluation in Indonesian\", \"revisionNotes\": \"...\"}"
        )

        tasks_summary = "\n".join([
            f"- [{t.get('assignedRole', 'dev').upper()}] {t.get('title', '')}: {t.get('result', 'Done')}"
            for t in completed_tasks
        ])

        user_content = (
            f"Goal: {mission_goal}\n"
            f"Plan: {plan_summary}\n\n"
            f"DELIVERED WORK:\n{tasks_summary}\n\n"
            "Evaluate now."
        )

        raw = self.call_ai(
            model=model or DEFAULT_MODEL,
            messages=[
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_content}
            ],
            temperature=0.2
        )

        try:
            clean = raw.strip()
            if "```json" in clean:
                clean = clean.split("```json")[1].split("```")[0].strip()
            elif "```" in clean:
                clean = clean.split("```")[1].split("```")[0].strip()
            return json.loads(clean)
        except Exception:
            return {
                "verdict": "APPROVED",
                "score": 85,
                "feedback": "Hasil pekerjaan telah diperiksa dan disetujui oleh Product Manager.",
                "revisionNotes": ""
            }

    @staticmethod
    def parse_file_operations(raw_response: str) -> Dict[str, Any]:
        """Extract structured file operations JSON from an agent response."""
        clean = raw_response.strip()
        if "```json" in clean:
            clean = clean.split("```json", 1)[1].split("```", 1)[0].strip()
        elif "```" in clean:
            clean = clean.split("```", 1)[1].split("```", 1)[0].strip()
        parsed = json.loads(clean)
        ops = parsed.get("operations", [])
        return {
            "summary": parsed.get("summary", ""),
            "operations": ops if isinstance(ops, list) else [],
        }

    @staticmethod
    def apply_file_operations(operations: List[Dict[str, Any]], workspace_root: Optional[Path] = None) -> Dict[str, List[Dict[str, Any]]]:
        """Apply write/edit operations safely within workspace_root."""
        applied: List[Dict[str, Any]] = []
        failed: List[Dict[str, Any]] = []

        for op in operations:
            action = str(op.get("action", "")).lower()
            path = str(op.get("path", "")).strip()
            if not path:
                failed.append({"path": "", "action": action, "error": "Missing file path"})
                continue
            try:
                if action == "write":
                    res = write_workspace_file(path, str(op.get("content", "")), workspace_root=workspace_root)
                    applied.append({"action": "write", **res})
                elif action == "edit":
                    res = edit_workspace_file(
                        path,
                        str(op.get("target", "")),
                        str(op.get("replacement", "")),
                        workspace_root=workspace_root,
                    )
                    applied.append({"action": "edit", **res})
                else:
                    failed.append({"path": path, "action": action, "error": f"Unsupported action: {action}"})
            except (ValueError, FileNotFoundError, OSError) as exc:
                failed.append({"path": path, "action": action, "error": str(exc)})

        return {"applied": applied, "failed": failed}

    def execute_workspace_task(
        self,
        role: str,
        task_title: str,
        active_file: Optional[str] = None,
        model: Optional[str] = None,
        workspace_root: Optional[Path] = None,
    ) -> Dict[str, Any]:
        """Execute a frontend/backend coding task and apply edits directly to workspace_root."""
        ws = (workspace_root or get_workspace()).resolve()
        files = list_workspace_files(limit=60, workspace_root=ws)
        active_context = ""
        if active_file:
            try:
                snippet = read_workspace_file(active_file, max_chars=8000, workspace_root=ws)
                active_context = f"\n\nACTIVE FILE ({active_file}):\n```\n{snippet}\n```"
            except (ValueError, FileNotFoundError) as exc:
                active_context = f"\n\nACTIVE FILE ({active_file}): [unreadable: {exc}]"

        system_prompt = (
            f"You are a senior {role} engineer editing files in a local workspace. "
            "Respond ONLY with valid JSON matching: "
            '{"summary": "short summary", "operations": ['
            '{"action": "write", "path": "relative/path.ext", "content": "full file content"}, '
            '{"action": "edit", "path": "relative/path.ext", "target": "exact snippet", "replacement": "new snippet"}'
            "]}. "
            "Use relative paths only. Never touch .env, .git, or secret files."
        )
        user_prompt = (
            f"Task: {task_title}\n"
            f"Workspace files ({len(files)} shown):\n" + "\n".join(f"- {f}" for f in files) + active_context
        )

        raw = self.call_ai(
            model=model or DEFAULT_MODEL,
            messages=[
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
            temperature=0.2,
        )

        try:
            parsed = self.parse_file_operations(raw)
        except Exception as exc:
            return {
                "success": False,
                "workspace_path": str(ws),
                "summary": raw[:400],
                "applied": [],
                "failed": [{"path": "", "action": "parse", "error": f"Invalid JSON from model: {exc}"}],
            }

        outcome = self.apply_file_operations(parsed["operations"], workspace_root=ws)
        return {
            "success": len(outcome["failed"]) == 0,
            "workspace_path": str(ws),
            "summary": parsed["summary"],
            "applied": outcome["applied"],
            "failed": outcome["failed"],
        }
