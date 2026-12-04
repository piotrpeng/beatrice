"""通过引擎桥产生真实调用，并等待节点采集用量。"""
from __future__ import annotations

import secrets
import time

from bridge import ClaudeBridge, CodexBridge, pick_cheap_model, retry_on_disconnect
from lab import Node, fake

#: 节点扫描间隔 10 秒（改名后下一轮才读）+ daemon 落账间隔 20 秒，再留余量。
METER_WAIT = 120.0


def _session_tokens(me: Node, session_id: str) -> int:
    data = me.must("operator_usage", {"days": 1, "slim": True, "history": True})
    return sum(int(r.get("total_tokens") or 0) for r in data.get("task_daily") or [] if r.get("session_id") == session_id)


def _wait_tokens(me: Node, session_id: str, *, above: int = 0, timeout: float = METER_WAIT) -> int:
    deadline = time.monotonic() + timeout
    got = _session_tokens(me, session_id)
    while got <= above and time.monotonic() < deadline:
        time.sleep(5)
        got = _session_tokens(me, session_id)
    return got


def _claude_engine_session_id(b: ClaudeBridge, *, timeout: float = 60.0) -> str:
    """收事件直到 SDK 消息里出现 CLI 的 session uuid（init 消息就带）。"""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        evt = b.next_event(timeout=max(1.0, deadline - time.monotonic()))
        message = evt.get("message") if evt.get("type") == "x-query-event" else None
        if isinstance(message, dict) and isinstance(message.get("session_id"), str) and message["session_id"]:
            return message["session_id"]
    raise AssertionError("Claude 一直没给出 CLI session uuid")


def _new_session(me: Node, workspace: str, engine: str, title: str) -> str:
    return me.must("session_create", {"workspace": workspace, "title": title, "engine": engine})["id"]


def _start_claude(me: Node, session_id: str, cwd: str, prompt: str) -> tuple[ClaudeBridge, str]:
    b = ClaudeBridge(me.url, me.token)
    b.hello()
    b.start(
        session_id=session_id,
        cwd=cwd,
        model=pick_cheap_model(me, "claude-code"),
        permission_mode="bypassPermissions",
        extra_options={"pathToClaudeCodeExecutable": "/usr/local/bin/claude"},
    )
    b.send_text(prompt)
    esid = _claude_engine_session_id(b)
    return b, esid


def _start_codex(me: Node, session_id: str, cwd: str, prompt: str) -> tuple[CodexBridge, str]:
    b = CodexBridge(me.url, me.token)
    b.initialize()
    b.thread_start(awb_session_id=session_id, cwd=cwd, model=pick_cheap_model(me, "codex"), approval_policy="never", sandbox="danger-full-access")
    assert b.thread_id, "thread/start 没给出 threadId"
    b.turn_start(prompt)
    return b, b.thread_id


def _start(me: Node, engine: str, session_id: str, cwd: str, prompt: str):
    return (_start_claude if engine == "claude" else _start_codex)(me, session_id, cwd, prompt)


def metered_turn(me: Node, engine: str, session_id: str, cwd: str) -> int:
    before = _session_tokens(me, session_id)

    def run() -> None:
        # 每次带个不同的暗号：同一会话里连发两次一模一样的脚本，假模型会当成同一条指令，第二次直接回「脚本用完」
        b, _ = _start(me, engine, session_id, cwd, fake({"text": f"OK {secrets.token_hex(3)}"}))
        try:
            b.drain_turn(timeout=120.0)
        finally:
            b.close()

    retry_on_disconnect(run)
    after = _wait_tokens(me, session_id, above=before)
    assert after > before, f"{engine} 会话 {session_id} 的真实调用没有入账：{before} -> {after}"
    return after
