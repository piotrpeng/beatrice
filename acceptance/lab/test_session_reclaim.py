"""会话回收不杀还有后台活的会话：T-18。

只验 Claude：Claude CLI 在后台任务结束时自己把 agent 叫起来，桌面不在也一样；
Codex 后台命令的续跑由桌面发起，桌面不在时不会醒（见清单）。
"""

from __future__ import annotations

import time

import pytest

from bridge import ClaudeBridge, pick_cheap_model
from lab import Cp, Node, acc_name, fake
from test_admin import _wait_settings_applied
from test_agent_dialog import CLAUDE_BIN, _cwd_for


def _attach_texts(me: Node, session_id: str) -> tuple[bool, str]:
    """重连到 daemon 里的这个会话，回放全部事件；返回 (会话还活着, assistant 文本)。"""
    b = ClaudeBridge(me.url, me.token)
    try:
        b.hello()
        sessions = (b.request("session/list", {}) or {}).get("sessions") or []
        row = next((s for s in sessions if s.get("sessionId") == session_id), None)
        if not row or not row.get("alive"):
            return False, ""
        b.request("session/attach", {"sessionId": session_id, "sinceSeq": 0})
        texts: list[str] = []
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            try:
                evt = b.next_event(timeout=3.0)
            except Exception:  # noqa: BLE001 — 回放放完就没有新事件了
                break
            message = evt.get("message") if evt.get("type") == "x-query-event" else None
            if isinstance(message, dict) and message.get("type") == "assistant":
                for block in (message.get("message") or {}).get("content") or []:
                    if isinstance(block, dict) and block.get("type") == "text":
                        texts.append(block.get("text") or "")
        return True, "".join(texts)
    finally:
        b.close()


@pytest.mark.case("T-18")
@pytest.mark.weekly
def test_t18_session_with_background_task_survives_reclaim_and_wakes(cp: Cp, me: Node, workspace: str) -> None:
    original_idle = cp.must("admin_platform_settings_get")["session_policy"]["idle_ms"]
    cp.must("admin_platform_settings_set", {"sessions_idle_ms": 60_000})
    _wait_settings_applied(cp)
    sid = acc_name("t18")
    woke = acc_name("woke").upper()
    try:
        b = ClaudeBridge(me.url, me.token)
        try:
            b.hello()
            b.start(
                session_id=sid,
                cwd=_cwd_for(me, workspace),
                model=pick_cheap_model(me, "claude-code"),
                permission_mode="bypassPermissions",
                extra_options={"pathToClaudeCodeExecutable": CLAUDE_BIN},
            )
            # 第三步是后台命令结束、CLI 自己叫起 agent 的那一轮（脚本接着往下走）。
            b.send_text(fake(
                {"tool": "Bash", "input": {"command": "sleep 150 && echo acc-bg-done", "run_in_background": True}},
                {"text": "STARTED"},
                {"text": woke},
            ))
            first = b.drain_turn(timeout=120.0)
            assert "STARTED" in first["text"], f"agent 没按要求先收尾：{first['text']!r:.300}"
        finally:
            b.close()  # 桌面走了：不连着也要能醒

        # 空闲回收 1 分钟、每 20 秒扫一次；后台命令要睡 150 秒。
        time.sleep(100)
        alive, _ = _attach_texts(me, sid)
        assert alive, "后台命令还在跑，会话不该被当成空闲回收掉"

        deadline = time.monotonic() + 180
        text = ""
        while time.monotonic() < deadline and woke not in text:
            time.sleep(15)
            _, text = _attach_texts(me, sid)
        assert woke in text, f"后台命令结束后 agent 没有自己醒来接着回复：{text[-500:]!r}"
    finally:
        killer = ClaudeBridge(me.url, me.token)
        try:
            killer.hello()
            killer.request("session/kill", {"sessionId": sid})
        except Exception:  # noqa: BLE001 — 已经被回收 / 已结束都算收尾完成
            pass
        finally:
            killer.close()
        cp.must("admin_platform_settings_set", {"sessions_idle_ms": original_idle})
        _wait_settings_applied(cp)
