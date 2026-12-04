#!/usr/bin/env python3
"""Unit tests: Claude wf_*.json reader + AWB CLAUDE_CONFIG_DIR layout."""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_node.session.workflow_progress import (  # noqa: E402
    derive_project_dir,
    derive_workflows_dir,
    extract_workflow_progress,
    is_valid_sdk_session_id,
    read_workflow_progress_for_session,
    resolve_claude_config_dir,
)


REAL_RECORD = {
    "runId": "wf_fe3a6ac8-543",
    "taskId": "wmowi77vg",
    "workflowName": "parallel-news-scan",
    "status": "completed",
    "agentCount": 2,
    "totalTokens": 12345,
    "totalToolCalls": 7,
    "durationMs": 9045,
    "logs": ["共 2 条结果,验证后全部保留"],
    "phases": [{"title": "Search", "detail": "2 个并行搜索维度:AI 技术 / 财经"}],
    "workflowProgress": [
        {"type": "workflow_phase", "index": 1, "title": "Search"},
        {
            "type": "workflow_agent",
            "index": 1,
            "label": "search:ai-tech",
            "phaseIndex": 1,
            "phaseTitle": "Search",
            "agentId": "a88d563bf7405b73c",
            "model": "claude-opus-4-8[1m]",
            "state": "done",
            "attempt": 1,
            "lastToolName": "StructuredOutput",
            "lastToolSummary": "核心断言全部实测确认",
            "resultPreview": '{"findings":[{"title":"AI 技术要点"}]}',
            "promptPreview": "ignored",
            "durationMs": 1999,
        },
        {
            "type": "workflow_agent",
            "index": 2,
            "label": "search:finance",
            "phaseIndex": 1,
            "phaseTitle": "Search",
            "agentId": "a4435b452d12607d4",
            "model": "claude-opus-4-8[1m]",
            "state": "running",
            "attempt": 1,
        },
    ],
}


def test_resolve_claude_config_dir() -> None:
    assert resolve_claude_config_dir("/data/operators/bob/home") == Path(
        "/data/operators/bob/home/.xdt-server/v1/claude-home"
    )
    assert resolve_claude_config_dir("") is None
    assert resolve_claude_config_dir(None) is None


def test_derive_workflows_dir_slug() -> None:
    config = Path("/data/operators/bob/home/.xdt-server/v1/claude-home")
    cwd = "/data/operators/bob/workspaces/default"
    sid = "3b40bd67-e21e-40f9-8321-c231ffd6ef15"
    assert derive_workflows_dir(config, cwd, sid) == (
        config
        / "projects"
        / "-data-operators-bob-workspaces-default"
        / sid
        / "workflows"
    )


def test_extract_workflow_progress() -> None:
    parsed = extract_workflow_progress(REAL_RECORD)
    assert parsed is not None
    assert parsed["runId"] == "wf_fe3a6ac8-543"
    assert parsed["workflowName"] == "parallel-news-scan"
    assert parsed["status"] == "completed"
    assert parsed["agentCount"] == 2
    assert parsed["phases"][0]["title"] == "Search"
    assert parsed["phases"][0]["detail"] == "2 个并行搜索维度:AI 技术 / 财经"
    assert parsed["agents"][0]["label"] == "search:ai-tech"
    assert parsed["agents"][0]["lastToolName"] == "StructuredOutput"
    assert parsed["logs"] == ["共 2 条结果,验证后全部保留"]
    assert extract_workflow_progress({}) is None
    assert extract_workflow_progress(None) is None


def test_read_exact_then_cross_session(tmp_path: Path) -> None:
    home = tmp_path / "home"
    config = resolve_claude_config_dir(home)
    assert config is not None
    cwd = "/data/operators/bob/workspaces/default"
    old_sid = "11111111-1111-1111-1111-111111111111"
    new_sid = "22222222-2222-2222-2222-222222222222"
    wf_dir = derive_workflows_dir(config, cwd, old_sid)
    wf_dir.mkdir(parents=True)
    (wf_dir / "wf_fe3a6ac8-543.json").write_text(
        json.dumps(REAL_RECORD), encoding="utf-8"
    )

    exact = read_workflow_progress_for_session(config, cwd, old_sid, "wmowi77vg")
    assert exact is not None
    assert exact["runId"] == "wf_fe3a6ac8-543"

    crossed = read_workflow_progress_for_session(config, cwd, new_sid, "wmowi77vg")
    assert crossed is not None
    assert crossed["runId"] == "wf_fe3a6ac8-543"

    missing = read_workflow_progress_for_session(config, cwd, new_sid, "no-such-task")
    assert missing is None


def test_is_valid_sdk_session_id() -> None:
    assert is_valid_sdk_session_id("3b40bd67-e21e-40f9-8321-c231ffd6ef15")
    assert not is_valid_sdk_session_id("../../etc/passwd")
    assert not is_valid_sdk_session_id("/etc/passwd")
    assert not is_valid_sdk_session_id("")


def test_read_workflow_progress_rejects_traversal_sdk_session_id(tmp_path: Path) -> None:
    """sdk_session_id 拼出的路径解析后落到 config_dir 树外时不读。"""
    home = tmp_path / "home"
    config = resolve_claude_config_dir(home)
    assert config is not None
    cwd = "/data/operators/bob/workspaces/default"
    project_dir = derive_project_dir(config, cwd)
    project_dir.mkdir(parents=True)

    # 树外放一份「别的 operator」的 workflow 记录。
    outside = tmp_path / "outside"
    (outside / "workflows").mkdir(parents=True)
    (outside / "workflows" / "wf_secret.json").write_text(
        json.dumps({**REAL_RECORD, "taskId": "leak"}), encoding="utf-8"
    )

    traversal_sid = os.path.relpath(outside, project_dir)
    assert not is_valid_sdk_session_id(traversal_sid)  # rpc.py 会先按这条拒掉

    # 就算校验被绕过，读取函数自己也不能顺着 '../' 跳出 config_dir。
    result = read_workflow_progress_for_session(config, cwd, traversal_sid, "leak")
    assert result is None


def test_read_workflow_progress_skips_symlink_escaping_project_dir(tmp_path: Path) -> None:
    """跨会话扫描遇到指向树外的 symlink 目录时跳过，不读。"""
    if os.name != "posix":
        return
    home = tmp_path / "home"
    config = resolve_claude_config_dir(home)
    assert config is not None
    cwd = "/data/operators/bob/workspaces/default"
    project_dir = derive_project_dir(config, cwd)
    project_dir.mkdir(parents=True)

    outside = tmp_path / "outside-session"
    (outside / "workflows").mkdir(parents=True)
    (outside / "workflows" / "wf_secret.json").write_text(
        json.dumps({**REAL_RECORD, "taskId": "leak"}), encoding="utf-8"
    )
    (project_dir / "evil-sid").symlink_to(outside, target_is_directory=True)

    result = read_workflow_progress_for_session(config, cwd, None, "leak")
    assert result is None
