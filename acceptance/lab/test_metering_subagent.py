"""Server 计量（Claude · AWB 项目）：T-23 后台子 Agent 还在跑时主线那段先入账，T-24 空闲回收后再发的一轮照常入账。

只经 Claude 桥和 Server 用量接口。假模型脚本代替真模型，子 Agent 用 Claude 的 Agent 工具（run_in_background）。
"""

from __future__ import annotations

import time

import pytest

from lab import Cp, Node, acc_name, fake
from metering import _new_session, _session_tokens, _start_claude, _wait_tokens
from test_admin import _wait_settings_applied
from test_agent_dialog import _cwd_for


def _bg_agent(*sub_steps: dict) -> str:
    """主线起一个后台子 Agent 然后只回「已启动」。子 Agent 的指令走它自己的请求，不算主线的指令来源。"""
    return fake(
        {"tool": "Agent", "input": {"description": "acc-bg", "run_in_background": True,
                                     "prompt": fake(*sub_steps, {"text": "OK"})}},
        {"text": "已启动"},
    )


@pytest.mark.case("T-23")
@pytest.mark.weekly
@pytest.mark.slow(600)
def test_background_subagent_finished_segment_is_metered_while_it_runs(me: Node, workspace: str) -> None:
    sid = _new_session(me, workspace, "claude", acc_name("d57"))
    b, _ = _start_claude(me, sid, _cwd_for(me, workspace), _bg_agent({"bash": "sleep 120 && echo acc-sub-done"}))
    try:
        b.drain_turn(timeout=120.0)  # 主线回复「已启动」，子 Agent 还在睡 120 秒
        started = time.monotonic()
        got = _wait_tokens(me, sid, timeout=60.0)
        assert got > 0, "后台子 Agent 还在跑，已收尾的那一段用量应已记到 Server"
        assert time.monotonic() - started < 110, "用量要等子 Agent 跑完才记上"
    finally:
        b.close()


@pytest.mark.case("T-24")
@pytest.mark.weekly
@pytest.mark.slow(900)
def test_turn_after_idle_reclaim_is_metered(cp: Cp, me: Node, workspace: str) -> None:
    original = cp.must("admin_platform_settings_get")["session_policy"]["idle_ms"]
    cp.must("admin_platform_settings_set", {"sessions_idle_ms": 60_000})
    _wait_settings_applied(cp)
    failure: BaseException | None = None
    try:
        sid = _new_session(me, workspace, "claude", acc_name("d58"))
        cwd = _cwd_for(me, workspace)
        b, _ = _start_claude(me, sid, cwd, fake({"text": "OK"}))
        try:
            b.drain_turn(timeout=120.0)
        finally:
            b.close()
        assert _wait_tokens(me, sid) > 0, "第一轮没有被记上"
        time.sleep(150)  # 闲置 60 秒 + 节点扫描间隔，等它被回收
        before = _session_tokens(me, sid)
        b, _ = _start_claude(me, sid, cwd, fake({"text": "OK2"}))
        try:
            b.drain_turn(timeout=120.0)
        finally:
            b.close()
        after = _wait_tokens(me, sid, above=before)
        assert after > before, f"回收后重起的那一轮没记上用量：{before} -> {after}"
    except BaseException as e:  # noqa: BLE001 —— 要先把平台设置改回去，再把正文失败抛出去
        failure = e
    finally:
        try:
            cp.must("admin_platform_settings_set", {"sessions_idle_ms": original})
            _wait_settings_applied(cp)
        except Exception as e:  # noqa: BLE001
            if failure is None:
                raise
            raise AssertionError(f"用例失败，且回收时长没改回原值: {e}") from failure
    if failure is not None:
        raise failure
