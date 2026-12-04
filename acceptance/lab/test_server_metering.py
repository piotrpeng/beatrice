"""Server 自己记账：T-14 ~ T-17。

会话归属由 Server 在执行入口确认，用量从引擎调用记录入账；账号订阅收到入账通知后能读到用量。
"""

from __future__ import annotations

import time

import pytest

from bridge import retry_on_disconnect
from lab import Node, acc_name, fake
from test_agent_dialog import _cwd_for
from test_team_spaces import listen

from metering import METER_WAIT, _session_tokens, _wait_tokens, _new_session, _start, _start_claude


# =============================================================================
# T-14 [快][双] —— 开一轮就断开、全程不上报，Server 照样把这一轮记上。
# =============================================================================


@pytest.mark.case("T-14")
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_t14_turn_finished_after_disconnect_is_metered(me: Node, workspace: str, engine: str) -> None:
    sid = _new_session(me, workspace, engine, "acc-t14")
    cwd = _cwd_for(me, workspace)

    def run() -> None:
        b, _ = _start(me, engine, sid, cwd, fake({"text": "OK"}))
        b.close()  # 不等这一轮结束

    with listen(me) as tap:
        retry_on_disconnect(run)
        def metered(event: dict) -> bool:
            return event["type"] == "personal_usage:changed" and _session_tokens(me, sid) > 0

        assert tap.wait(metered, f"{engine} 断开后该会话入账的通知", timeout=METER_WAIT)


# =============================================================================
# T-15 [周][双] —— 一轮还没结束，前面几次调用的用量已经入账。
# =============================================================================


@pytest.mark.case("T-15")
@pytest.mark.weekly
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_t15_long_turn_is_metered_before_it_ends(me: Node, workspace: str, engine: str) -> None:
    sid = _new_session(me, workspace, engine, "acc-t15")
    cwd = _cwd_for(me, workspace)
    prompt = fake({"bash": "sleep 40"}, {"bash": "sleep 40"}, {"text": "DONE"})
    b, _ = _start(me, engine, sid, cwd, prompt)
    try:
        started = time.monotonic()
        got = _wait_tokens(me, sid, timeout=70.0)
        metered_at = time.monotonic() - started
        assert got > 0, f"{engine} 这一轮开始 {metered_at:.0f}s 后会话 {sid} 还没有任何用量"
        # 两条 sleep 40 跑完这一轮至少 80 秒：比记上用量的时刻晚，说明记账发生在轮内。
        b.drain_turn(timeout=180.0)
        took = time.monotonic() - started
        assert took >= 80.0, f"{engine} 这一轮只跑了 {took:.0f}s，agent 没照做两条 sleep，这次不能说明轮内入账"
    finally:
        b.close()


# =============================================================================
# T-16 [快][双] —— 节点拒绝客户端提供的 token，绑定与否都不能写账。
# =============================================================================


# =============================================================================
# T-17 [周] —— 手动压缩那次调用的用量也记上（只验 Claude，见清单）。
# =============================================================================


@pytest.mark.case("T-17")
@pytest.mark.weekly
def test_t17_manual_compact_usage_is_metered(me: Node, workspace: str) -> None:
    sid = _new_session(me, workspace, "claude", "acc-t17")
    cwd = _cwd_for(me, workspace)
    b, _ = _start_claude(me, sid, cwd, f"Remember the code word {acc_name('w')}. " + fake({"text": "OK"}))
    try:
        b.drain_turn(timeout=120.0)
        before = _wait_tokens(me, sid)
        assert before > 0, "第一轮没有被 Server 记上"
        time.sleep(45)
        before = _session_tokens(me, sid)
        b.send_text("/compact")
        assert b.drain_turn(timeout=240.0).get("result") is not None, "/compact 没有正常结束"
    finally:
        b.close()
    after = _wait_tokens(me, sid, above=before)
    assert after > before, f"/compact 之后会话用量没有增加：{before} -> {after}"


# =============================================================================
# T-21 [快][双] —— 会话行停在旧引擎时，按实际引擎跑一轮照样记得上账。
# =============================================================================
