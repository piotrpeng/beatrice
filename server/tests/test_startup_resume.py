from __future__ import annotations

import json
import os
from pathlib import Path
from types import SimpleNamespace

import pytest

from awb_common.auth import AuthContext
from awb_node.rpc import RpcError, RpcRouter
from awb_node.session.ccmgr import CcMgrError


class Sessions:
    def __init__(self, rows):
        self.rows = rows

    def get_session(self, operator, sid):
        row = self.rows.get(sid)
        return row if row and row.get("owner", "alice") == operator.id else None


class Claude:
    def __init__(self, *, unavailable=False):
        self.unavailable = unavailable

    def request(self, operator, method, params, *, timeout):
        assert operator.id == "alice"
        assert (method, params) == ("session/list", {})
        if self.unavailable:
            raise CcMgrError("unavailable", "ccmgr_request_failed")
        return {
            "sessions": [
                {"sessionId": "desktop-cc-running", "alive": True, "killing": False},
                {"sessionId": "desktop-cc-finished-live", "alive": True, "killing": False},
                {"sessionId": "desktop-cc-interrupted", "alive": False, "killing": False},
            ],
        }


class Codex:
    def request(self, operator, method, params, *, timeout):
        assert operator.id == "alice"
        if method == "thread/loaded/list":
            return {"data": ["x-running", "x-done", "x-paused"]}
        assert method == "thread/read"
        assert params["includeTurns"] is False
        return {"thread": {"status": {"type": "active" if params["threadId"] == "x-running" else "idle"}}}


def context(tmp_path: Path):
    home = tmp_path / "alice" / "home"
    home.mkdir(parents=True)
    operator = SimpleNamespace(
        id="alice", username="alice", home_dir=str(home), personal_root=str(home.parent),
        unix_uid=os.getuid(), unix_gid=os.getgid(),
    )
    return AuthContext(kind="operator", operator=operator), home


def make_row(sid, engine, native_id, **extra):
    return {"id": sid, "title": f"desktop-{sid}", "engine": engine, "resume_id": native_id, **extra}


def write_jsonl(file: Path, rows):
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text("".join(json.dumps(row) + "\n" for row in rows))


def claude_assistant(reason):
    return {"type": "assistant", "message": {"stop_reason": reason}}


def codex_event(kind):
    return {"type": "event_msg", "payload": {"type": kind, "turn_id": "t"}}


def test_startup_candidates_exclude_running_completed_and_other_operator(tmp_path):
    ctx, home = context(tmp_path)
    claude = home / ".xdt-server/v1/claude-home/projects/workspace"
    codex = home / ".xdt-server/v1/codex-home/sessions/2026/11/19"
    write_jsonl(claude / "cc-done.jsonl", [claude_assistant("end_turn")])
    write_jsonl(claude / "cc-interrupted.jsonl", [
        claude_assistant("end_turn"),
        {"type": "user", "message": {"content": "new turn"}},
        {"isSidechain": True, **claude_assistant("end_turn")},
    ])
    write_jsonl(codex / "rollout-x-done.jsonl", [codex_event("task_started"), codex_event("task_complete")])
    write_jsonl(codex / "rollout-x-paused.jsonl", [
        codex_event("task_complete"), codex_event("task_started"), codex_event("turn_aborted"),
    ])
    write_jsonl(codex / "rollout-x-interrupted.jsonl", [codex_event("task_started")])
    rows = {
        sid: make_row(sid, engine, native_id)
        for sid, engine, native_id in [
            ("cc-running", "claude", None),
            ("cc-finished-live", "claude", None),
            ("cc-done", "claude", "cc-done"),
            ("cc-interrupted", "claude", "cc-interrupted"),
            ("x-running", "codex", "x-running"),
            ("x-done", "codex", "x-done"),
            ("x-paused", "codex", "x-paused"),
            ("x-interrupted", "codex", "x-interrupted"),
            ("binding-pending", "claude", None),
            ("history-missing", "codex", "missing-history"),
        ]
    }
    rows["another-user"] = make_row("another-user", "codex", None, owner="bob")
    router = RpcRouter(Sessions(rows), ccmgr=Claude(), codex=Codex(), settings=object())
    result = router.dispatch(ctx, "session_interrupted_resume_candidates", {"session_ids": list(rows) + ["missing"]})
    assert result == {"session_ids": ["cc-interrupted", "x-paused", "x-interrupted"]}


def test_unknown_daemon_state_does_not_become_interruption(tmp_path):
    ctx, _ = context(tmp_path)
    rows = {"possibly-running": make_row("possibly-running", "claude", None)}
    router = RpcRouter(Sessions(rows), ccmgr=Claude(unavailable=True), settings=object())
    with pytest.raises(RpcError) as result:
        router.dispatch(ctx, "session_interrupted_resume_candidates", {"session_ids": list(rows)})
    assert result.value.code == "resume_probe_unavailable"


@pytest.mark.parametrize("ids", [None, [], ["a"] * 101, ["a" * 65], [123], [" "]])
def test_startup_candidates_require_bounded_session_ids(tmp_path, ids):
    ctx, _ = context(tmp_path)
    router = RpcRouter(Sessions({}), settings=object())
    with pytest.raises(RpcError, match="session_ids"):
        router.dispatch(ctx, "session_interrupted_resume_candidates", {"session_ids": ids})
