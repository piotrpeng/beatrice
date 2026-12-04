"""Read Claude Code workflow progress records (wf_*.json) for AWB operators.

Claude Code writes per-agent workflow trees to:

    $CLAUDE_CONFIG_DIR/projects/<slug>/<sdkSessionId>/workflows/wf_*.json

On AWB the config dir is operator-owned:

    <home_dir>/.xdt-server/v1/claude-home

Layout, slug rules and schema are Claude internals (no public contract).
Every lookup is defensive: missing dir / bad JSON / schema drift → None.
"""

from __future__ import annotations

import json
import math
import re
from pathlib import Path
from typing import Any

from awb_common import json_codec


REMOTE_CLAUDE_CONFIG_SEGMENTS = (".xdt-server", "v1", "claude-home")
CROSS_SESSION_SCAN_MAX_DIRS = 200

_SLUG_RE = re.compile(r"[^a-zA-Z0-9]")

#: sdk_session_id 是 Claude session 的 UUID，形状固定。拿它原样拼路径前必须校验，
#: 否则 '../' 会被当作合法字符一路拼进 Path，落到 config_dir 树外。
SDK_SESSION_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")


def is_valid_sdk_session_id(value: str) -> bool:
    return bool(SDK_SESSION_ID_RE.match(value))


def _resolve_within(path: Path, root: Path) -> Path | None:
    """path 解析后必须落在 root 内（跟随 symlink 之后一起算），否则返回 None。"""
    try:
        resolved = path.resolve()
    except OSError:
        return None
    try:
        resolved.relative_to(root)
    except ValueError:
        return None
    return resolved


def resolve_claude_config_dir(home_dir: str | Path | None) -> Path | None:
    if home_dir is None:
        return None
    home = str(home_dir).strip()
    if not home:
        return None
    return Path(home).joinpath(*REMOTE_CLAUDE_CONFIG_SEGMENTS)


def project_slug(working_dir: str) -> str:
    return _SLUG_RE.sub("-", working_dir)


def derive_project_dir(config_dir: Path, working_dir: str) -> Path:
    return config_dir / "projects" / project_slug(working_dir)


def derive_workflows_dir(config_dir: Path, working_dir: str, sdk_session_id: str) -> Path:
    return derive_project_dir(config_dir, working_dir) / sdk_session_id / "workflows"


def _as_string(value: Any) -> str | None:
    return value if isinstance(value, str) and value else None


def _as_number(value: Any) -> float | int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if isinstance(value, float) and not math.isfinite(value):
        return None
    return value


def _as_truncated(value: Any, max_len: int) -> str | None:
    text = _as_string(value)
    if text is None:
        return None
    return text if len(text) <= max_len else f"{text[: max_len - 1]}…"


def extract_workflow_progress(record: Any) -> dict[str, Any] | None:
    """Parse one wf_*.json object into the desktop WorkflowProgress shape."""
    if not isinstance(record, dict):
        return None
    run_id = _as_string(record.get("runId"))
    if not run_id:
        return None

    phases: list[dict[str, Any]] = []
    agents: list[dict[str, Any]] = []
    progress = record.get("workflowProgress")
    if isinstance(progress, list):
        for raw in progress:
            if not isinstance(raw, dict):
                continue
            kind = raw.get("type")
            if kind == "workflow_phase":
                title = _as_string(raw.get("title"))
                index = _as_number(raw.get("index"))
                if title and index is not None:
                    phases.append({"index": index, "title": title})
            elif kind == "workflow_agent":
                agent_id = _as_string(raw.get("agentId"))
                state = _as_string(raw.get("state"))
                label = _as_string(raw.get("label")) or agent_id
                if not label or not state:
                    continue
                agent: dict[str, Any] = {"label": label, "state": state}
                if agent_id:
                    agent["agentId"] = agent_id
                model = _as_string(raw.get("model"))
                if model:
                    agent["model"] = model
                phase_title = _as_string(raw.get("phaseTitle"))
                if phase_title:
                    agent["phaseTitle"] = phase_title
                phase_index = _as_number(raw.get("phaseIndex"))
                if phase_index is not None:
                    agent["phaseIndex"] = phase_index
                attempt = _as_number(raw.get("attempt"))
                if attempt is not None:
                    agent["attempt"] = attempt
                last_tool = _as_truncated(raw.get("lastToolName"), 200)
                if last_tool:
                    agent["lastToolName"] = last_tool
                last_summary = _as_truncated(raw.get("lastToolSummary"), 160)
                if last_summary:
                    agent["lastToolSummary"] = last_summary
                preview = _as_truncated(raw.get("resultPreview"), 300)
                if preview:
                    agent["resultPreview"] = preview
                duration = _as_number(raw.get("durationMs"))
                if duration is not None:
                    agent["durationMs"] = duration
                error = _as_truncated(raw.get("error"), 300)
                if error:
                    agent["error"] = error
                agents.append(agent)

    raw_phases = record.get("phases")
    if not phases and isinstance(raw_phases, list):
        for i, item in enumerate(raw_phases):
            if isinstance(item, dict):
                title = _as_string(item.get("title"))
                if title:
                    phases.append({"index": i + 1, "title": title})

    if phases and isinstance(raw_phases, list):
        detail_by_title: dict[str, str] = {}
        for item in raw_phases:
            if not isinstance(item, dict):
                continue
            title = _as_string(item.get("title"))
            detail = _as_truncated(item.get("detail"), 200)
            if title and detail and title not in detail_by_title:
                detail_by_title[title] = detail
        for phase in phases:
            detail = detail_by_title.get(phase["title"])
            if detail:
                phase["detail"] = detail

    logs: list[str] = []
    raw_logs = record.get("logs")
    if isinstance(raw_logs, list):
        for item in raw_logs:
            if isinstance(item, str) and item:
                logs.append(item)
        logs = [_as_truncated(item, 300) or item for item in logs[-50:]]

    out: dict[str, Any] = {
        "runId": run_id,
        "status": _as_string(record.get("status")) or "running",
        "phases": phases,
        "agents": agents,
    }
    workflow_name = _as_string(record.get("workflowName"))
    if workflow_name:
        out["workflowName"] = workflow_name
    agent_count = _as_number(record.get("agentCount"))
    if agent_count is not None:
        out["agentCount"] = agent_count
    total_tokens = _as_number(record.get("totalTokens"))
    if total_tokens is not None:
        out["totalTokens"] = total_tokens
    total_tool_calls = _as_number(record.get("totalToolCalls"))
    if total_tool_calls is not None:
        out["totalToolCalls"] = total_tool_calls
    duration_ms = _as_number(record.get("durationMs"))
    if duration_ms is not None:
        out["durationMs"] = duration_ms
    if logs:
        out["logs"] = logs
    return out


def read_workflow_progress_by_task_id(workflows_dir: Path, task_id: str) -> dict[str, Any] | None:
    if not task_id:
        return None
    try:
        entries = list(workflows_dir.iterdir())
    except OSError:
        return None
    for entry in entries:
        name = entry.name
        if not (name.startswith("wf_") and name.endswith(".json") and entry.is_file()):
            continue
        try:
            record = json_codec.loads(entry.read_text(encoding="utf-8"))
        except (OSError, UnicodeError, json.JSONDecodeError):
            continue
        if isinstance(record, dict) and record.get("taskId") == task_id:
            parsed = extract_workflow_progress(record)
            if parsed is not None:
                return parsed
    return None


def read_workflow_progress_for_session(
    config_dir: Path,
    working_dir: str,
    sdk_session_id: str | None,
    task_id: str,
) -> dict[str, Any] | None:
    if not task_id or not working_dir:
        return None
    try:
        config_root = config_dir.resolve()
    except OSError:
        return None

    if sdk_session_id:
        workflows_dir = derive_workflows_dir(config_dir, working_dir, sdk_session_id)
        if _resolve_within(workflows_dir, config_root) is not None:
            exact = read_workflow_progress_by_task_id(workflows_dir, task_id)
            if exact is not None:
                return exact

    project_dir = derive_project_dir(config_dir, working_dir)
    try:
        project_entries = list(project_dir.iterdir())
    except OSError:
        return None

    scanned = 0
    for ent in project_entries:
        if not ent.is_dir():
            continue
        if sdk_session_id and ent.name == sdk_session_id:
            continue
        if scanned >= CROSS_SESSION_SCAN_MAX_DIRS:
            break
        scanned += 1
        workflows_dir = ent / "workflows"
        if _resolve_within(workflows_dir, config_root) is None:
            continue
        progress = read_workflow_progress_by_task_id(workflows_dir, task_id)
        if progress is not None:
            return progress
    return None
