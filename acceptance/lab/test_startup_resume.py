"""T-25: candidacy follows the engine, even when desktop markers have not caught up."""

from __future__ import annotations

import time

import pytest

from bridge import ClaudeBridge, CodexBridge, pick_cheap_model
from lab import Node, acc_name, fake
from test_agent_dialog import CLAUDE_BIN, _cwd_for, _wait_resume_id


def _candidates(me: Node, sid: str) -> list[str]:
    return me.must("session_interrupted_resume_candidates", {"session_ids": [sid]})["session_ids"]


def _wait_for_candidate(me: Node, sid: str) -> None:
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        if _candidates(me, sid) == [sid]:
            return
        time.sleep(0.25)
    pytest.fail("引擎已中断，但执行会话没有出现在续跑候选中")


def _wait_for_started_turn(me: Node, workspace: str) -> None:
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        response = me.rpc("fs_read", {"workspace": workspace, "path": "acc-startup-running"})
        if (response.result or {}).get("content") == "started":
            return
        time.sleep(0.25)
    pytest.fail("等待引擎执行第二轮的第一个工具超时")


@pytest.mark.case("T-25")
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_t25_startup_resume_uses_engine_state(me: Node, workspace: str, engine: str) -> None:
    desktop_id = acc_name("startup-resume")
    sid = me.must("session_create", {"workspace": workspace, "title": desktop_id, "engine": engine})["id"]
    cwd = _cwd_for(me, workspace)
    unfinished = fake({"bash": "printf started > acc-startup-running"}, {"sleep": 45, "text": "NOT COMPLETED"})
    if engine == "claude":
        b = ClaudeBridge(me.url, me.token)
        try:
            b.hello()
            b.session_id = desktop_id
            b.request("query/start", {
                "sessionId": desktop_id, "awbSessionId": sid, "cwd": cwd,
                "model": pick_cheap_model(me, "claude-code"), "env": {},
                "permissionMode": "bypassPermissions",
                "extraOptions": {"pathToClaudeCodeExecutable": CLAUDE_BIN},
            })
            b.send_text(fake({"text": "FIRST TURN COMPLETE"}))
            first = b.drain_turn(timeout=45)
            assert "FIRST TURN COMPLETE" in first["text"]
            resume_id = next(
                message["session_id"] for message in first["messages"]
                if message.get("type") == "system" and message.get("subtype") == "init"
            )
            _wait_resume_id(me, sid, resume_id)
            assert _candidates(me, sid) == []
            b.send_text(unfinished)
            _wait_for_started_turn(me, workspace)
            assert _candidates(me, sid) == []
            b.request("query/close", {"sessionId": desktop_id})
            _wait_for_candidate(me, sid)
        finally:
            try:
                b.close_query()
            finally:
                b.close()
    else:
        b = CodexBridge(me.url, me.token)
        try:
            b.initialize()
            b.thread_start(cwd=cwd, model=pick_cheap_model(me, "codex"), awb_session_id=sid)
            b.turn_start(fake({"text": "FIRST TURN COMPLETE"}))
            assert b.drain_turn(timeout=45)["status"] == "completed"
            assert _candidates(me, sid) == []
            previous_turn = b.turn_id
            b.turn_start(fake({"sleep": 45, "text": "NOT COMPLETED"}))
            deadline = time.monotonic() + 15
            while not b.turn_id or b.turn_id == previous_turn:
                b.next_notification(timeout=max(0.1, deadline - time.monotonic()))
                if time.monotonic() >= deadline:
                    pytest.fail("等待 Codex 第二轮启动事件超时")
            assert _candidates(me, sid) == []
            b.turn_interrupt()
            assert b.drain_turn(timeout=30)["status"] == "interrupted"
            _wait_for_candidate(me, sid)
        finally:
            try:
                if b.thread_id:
                    b.request("thread/archive", {"threadId": b.thread_id})
            finally:
                b.close()
