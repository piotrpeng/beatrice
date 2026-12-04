"""审批：P-01 ~ P-04 [双]。"""

from __future__ import annotations

import os
import time

import pytest

from bridge import BridgeTimeout, ClaudeBridge, CodexBridge, pick_cheap_model, retry_on_disconnect
from lab import Node, acc_name, fake
from test_agent_dialog import CLAUDE_BIN, _cwd_for


@pytest.mark.case("P-01")
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_p01_approve_lets_tool_run(me: Node, workspace: str, engine: str) -> None:
    cwd = _cwd_for(me, workspace)
    sentinel = acc_name("p01").upper()
    fname = f"acc-p01-{engine}.txt"

    if engine == "claude":
        model = pick_cheap_model(me, "claude-code")
        approvals_seen = []

        def approve(params: dict) -> dict:
            approvals_seen.append(params)
            return {"kind": params.get("kind", "permission"), "behavior": "allow"}

        def run() -> dict:
            b = ClaudeBridge(me.url, me.token)
            try:
                b.hello()
                b.set_approval_handler(approve)
                b.start(
                    session_id=acc_name("sess"),
                    cwd=cwd,
                    model=model,
                    permission_mode="default",
                    host_permission_mode="ask",
                    extra_options={"pathToClaudeCodeExecutable": CLAUDE_BIN},
                )
                b.send_text(fake(
                    {"tool": "Write", "input": {"file_path": f"{cwd}/{fname}", "content": f"{sentinel}\n"}},
                    {"text": sentinel},
                ))
                turn = b.drain_turn(timeout=90.0)
                b.close_query()
                return turn
            finally:
                b.close()

        turn = retry_on_disconnect(run)
        assert approvals_seen, "整轮跑完但审批请求一次都没来 —— default 权限档没有触发审批"
        assert sentinel in turn["text"]
    else:
        model = pick_cheap_model(me, "codex")
        approvals_seen = []

        def approve(msg: dict) -> dict:
            approvals_seen.append(msg)
            return {"decision": "accept"}

        def run() -> dict:
            b = CodexBridge(me.url, me.token)
            try:
                b.initialize()
                b.set_approval_handler(approve)
                b.thread_start(cwd=cwd, model=model, approval_policy="untrusted", sandbox="read-only")
                b.turn_start(fake(
                    {"bash": f"printf '%s\\n' {sentinel} > {fname}", "escalate": True},
                    {"text": sentinel},
                ))
                return b.drain_turn(timeout=90.0)
            finally:
                b.close()

        turn = retry_on_disconnect(run)
        assert approvals_seen, "整轮跑完但审批请求一次都没来 —— untrusted 策略没有触发审批"
        assert turn["status"] == "completed", f"轮未正常结束：{turn['raw_turn']!r:.300}"
        assert sentinel in turn["text"]

    content = me.must("fs_read", {"workspace": workspace, "path": fname})
    assert sentinel in content["content"], f"审批通过后文件没有出现在 Server 上：{content!r:.300}"


@pytest.mark.case("P-02")
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_p02_deny_blocks_tool_and_session_still_usable(me: Node, workspace: str, engine: str) -> None:
    cwd = _cwd_for(me, workspace)
    sentinel = acc_name("p02").upper()
    fname = f"acc-p02-{engine}.txt"

    if engine == "claude":
        model = pick_cheap_model(me, "claude-code")

        def deny(params: dict) -> dict:
            return {"kind": params.get("kind", "permission"), "behavior": "deny", "reason": "acceptance test denies"}

        def run() -> tuple[dict, dict]:
            b = ClaudeBridge(me.url, me.token)
            try:
                b.hello()
                b.set_approval_handler(deny)
                b.start(
                    session_id=acc_name("sess"),
                    cwd=cwd,
                    model=model,
                    permission_mode="default",
                    host_permission_mode="ask",
                    extra_options={"pathToClaudeCodeExecutable": CLAUDE_BIN},
                )
                b.send_text(fake(
                    {"tool": "Write", "input": {"file_path": f"{cwd}/{fname}", "content": f"{sentinel}\n"}},
                    {"text": "DENIED"},
                ))
                turn1 = b.drain_turn(timeout=90.0)
                # 会话还能继续发。
                b.send_text(fake({"text": "PONG"}))
                turn2 = b.drain_turn(timeout=60.0)
                b.close_query()
                return turn1, turn2
            finally:
                b.close()

        turn1, turn2 = retry_on_disconnect(run)
        assert "PONG" in turn2["text"], f"拒绝之后会话发不出新一轮：{turn2['text']!r:.300}"
    else:
        model = pick_cheap_model(me, "codex")

        def deny(msg: dict) -> dict:
            return {"decision": "reject"}

        def run() -> tuple[dict, dict]:
            b = CodexBridge(me.url, me.token)
            try:
                b.initialize()
                b.set_approval_handler(deny)
                b.thread_start(cwd=cwd, model=model, approval_policy="untrusted", sandbox="read-only")
                b.turn_start(fake(
                    {"bash": f"printf '%s\\n' {sentinel} > {fname}", "escalate": True},
                    {"text": "DONE"},
                ))
                turn1 = b.drain_turn(timeout=150.0)
                b.turn_start(fake({"text": "PONG"}))
                turn2 = b.drain_turn(timeout=60.0)
                return turn1, turn2
            finally:
                b.close()

        turn1, turn2 = retry_on_disconnect(run)
        assert turn2["status"] == "completed", f"拒绝之后新一轮未正常结束：{turn2['raw_turn']!r:.300}"
        assert "PONG" in turn2["text"], f"拒绝之后会话发不出新一轮：{turn2['text']!r:.300}"

    resp = me.rpc("fs_read", {"workspace": workspace, "path": fname})
    assert not resp.ok, f"拒绝之后文件竟然出现在 Server 上：{resp.body!r:.300}"


@pytest.mark.case("P-03")
def test_p03_switch_to_ask_mode_mid_run_pops_approval_on_next_tool_call(me: Node, workspace: str) -> None:
    """只验 Claude；Codex 切档由 D-14 覆盖。"""
    cwd = _cwd_for(me, workspace)
    model = pick_cheap_model(me, "claude-code")
    approvals_seen = []

    def allow(params: dict) -> dict:
        approvals_seen.append(params)
        return {"kind": params.get("kind", "permission"), "behavior": "allow"}

    def run() -> None:
        b = ClaudeBridge(me.url, me.token)
        try:
            b.hello()
            b.set_approval_handler(allow)
            b.start(
                session_id=acc_name("sess"),
                cwd=cwd,
                model=model,
                permission_mode="bypassPermissions",
                extra_options={"pathToClaudeCodeExecutable": CLAUDE_BIN},
            )
            b.send_text(fake({"text": "OK"}))
            b.drain_turn(timeout=60.0)
            assert not approvals_seen, "bypassPermissions 档下不该弹审批"

            # 运行中切到「需审批」。
            b.set_permission_mode("default", "ask")
            b.send_text(fake(
                {"tool": "Write", "input": {"file_path": f"{cwd}/acc-p03.txt", "content": "hi\n"}},
                {"text": "DONE"},
            ))
            b.drain_turn(timeout=60.0)
            b.close_query()
        finally:
            b.close()

    retry_on_disconnect(run)
    assert approvals_seen, "切到需审批后，下一次工具调用没有弹审批"


#: 低于这个等待值就认定是「开发阶段验流程」，不强求等到真的被收口 —— 产品的
#: 审批超时是 29~30 分钟档，任何明显更短的 ``ACC_P04_WAIT_SEC`` 都不可能等到那条
#: deny，只用来证明「审批请求真的来了、而且没有被提前收口」。
_P04_REAL_THRESHOLD_SEC = 25 * 60


@pytest.mark.case("P-04")
@pytest.mark.weekly
@pytest.mark.slow(2400)  # 要等产品的 30 分钟审批超时
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_p04_unanswered_approval_denied_after_timeout_then_session_usable(me: Node, workspace: str, engine: str) -> None:
    """审批一直不处理 → 30 分钟后按拒绝收口，会话还能继续。

    正式档等满 30 分钟（``ACC_P04_WAIT_SEC`` 未设时的默认值）。开发验证阶段传更短的
    值走通流程：只断言「审批请求真的来了、且没有在这段短时间内被提前收口」，不强求
    等到真的 deny（那需要真等 29~30 分钟，见 ``_P04_REAL_THRESHOLD_SEC``）。
    """
    wait_sec = float(os.environ.get("ACC_P04_WAIT_SEC", str(30 * 60)))
    is_real_run = wait_sec >= _P04_REAL_THRESHOLD_SEC
    cwd = _cwd_for(me, workspace)

    if engine == "claude":
        model = pick_cheap_model(me, "claude-code")

        def run() -> None:
            b = ClaudeBridge(me.url, me.token)
            try:
                b.hello()
                # 不装 approval handler：反向请求进 x-approval-request-unhandled，故意不回。
                b.start(
                    session_id=acc_name("sess"),
                    cwd=cwd,
                    model=model,
                    permission_mode="default",
                    host_permission_mode="ask",
                    extra_options={"pathToClaudeCodeExecutable": CLAUDE_BIN},
                )
                b.send_text(fake(
                    {"tool": "Write", "input": {"file_path": f"{cwd}/acc-p04.txt", "content": "hi\n"}},
                    {"text": "DENIED"},
                ))

                seen_at = None
                deadline = time.monotonic() + wait_sec + (90.0 if is_real_run else 60.0)
                denied_at = None
                while time.monotonic() < deadline:
                    try:
                        evt = b.next_event(timeout=min(30.0, deadline - time.monotonic()))
                    except BridgeTimeout:
                        continue
                    if evt.get("type") == "x-approval-request-unhandled" and seen_at is None:
                        seen_at = time.monotonic()
                    message = evt.get("message")
                    if isinstance(message, dict) and message.get("type") == "result":
                        denied_at = time.monotonic()
                        break
                assert seen_at is not None, "从没见到审批请求 —— default+ask 档没有触发审批，或者根本没调工具"

                if not is_real_run:
                    assert denied_at is None, (
                        f"短等待（{wait_sec:.0f}s）内就被收口了 —— 审批超时比预期短很多，"
                        f"值得怀疑产品行为退化了"
                    )
                    b.interrupt(timeout=15.0)
                    b.close_query()
                    return

                assert denied_at is not None, f"等了 {wait_sec + 90:.0f}s 也没等到超时收口"
                elapsed = denied_at - seen_at
                assert elapsed >= wait_sec, f"审批在 {elapsed:.0f}s 就被收口了，没有撑到 {wait_sec:.0f}s"

                # 会话还能继续发。
                b.send_text(fake({"text": "PONG"}))
                turn2 = b.drain_turn(timeout=60.0)
                assert "PONG" in turn2["text"], f"超时收口后会话发不出新一轮：{turn2['text']!r:.300}"
                b.close_query()
            finally:
                b.close()

        retry_on_disconnect(run)
    else:
        model = pick_cheap_model(me, "codex")

        def run() -> None:
            b = CodexBridge(me.url, me.token)
            try:
                b.initialize()
                # 不装 approval handler。
                b.thread_start(cwd=cwd, model=model, approval_policy="untrusted", sandbox="read-only")
                b.turn_start(fake(
                    {"bash": "printf '%s\\n' hi > acc-p04.txt"},
                    {"text": "DENIED"},
                ))

                seen_at = None
                deadline = time.monotonic() + wait_sec + (90.0 if is_real_run else 60.0)
                completed_at = None
                while time.monotonic() < deadline:
                    try:
                        n = b.next_notification(timeout=min(30.0, deadline - time.monotonic()))
                    except BridgeTimeout:
                        continue
                    if n.get("method") == "x-approval-request-unhandled" and seen_at is None:
                        seen_at = time.monotonic()
                    if n.get("method") == "turn/completed":
                        completed_at = time.monotonic()
                        break
                assert seen_at is not None, "从没见到审批请求 —— untrusted 策略没有触发审批，或者根本没调工具"

                if not is_real_run:
                    assert completed_at is None, (
                        f"短等待（{wait_sec:.0f}s）内就收口了 —— 审批超时比预期短很多，"
                        f"值得怀疑产品行为退化了"
                    )
                    b.close()
                    return

                assert completed_at is not None, f"等了 {wait_sec + 90:.0f}s 也没等到超时收口"
                elapsed = completed_at - seen_at
                assert elapsed >= wait_sec, f"审批在 {elapsed:.0f}s 就被收口了，没有撑到 {wait_sec:.0f}s"

                b.turn_start(fake({"text": "PONG"}))
                turn2 = b.drain_turn(timeout=60.0)
                assert turn2["status"] == "completed"
                assert "PONG" in turn2["text"], f"超时收口后会话发不出新一轮：{turn2['text']!r:.300}"
            finally:
                b.close()

        retry_on_disconnect(run)
