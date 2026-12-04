"""账号额度用完时 Server 叫停正在跑的 agent：T-19 [双][临时号]。

临时号的 5 小时额度设成 100 tokens，执行入口确认会话归属，节点按调用记账，
开一轮要跑好几分钟的活（假模型每次回话固定 120 tokens，第一次模型调用就会超额）：
节点入账（10 秒一轮，Claude daemon 20 秒落一次账）后叫停这一轮，并在流里留一条带
重置时刻的额度错误——桌面据此显示提示、额度恢复后自动续跑。
"""

from __future__ import annotations

import time

import pytest

from bridge import ClaudeBridge, CodexBridge, pick_cheap_model
from lab import Node, acc_name, fake
from metering import _claude_engine_session_id

CLAUDE_BIN = "/usr/local/bin/claude"
LIMIT = 100
#: 入账 + 叫停最多等这么久（daemon 落账 20 秒 + 节点扫描 10 秒，再留余量）。
STOP_WAIT = 150.0
LONG_TASK = fake(*([{"bash": "sleep 20"}] * 6), {"text": "DONE"})


def _setup(cp, tmp_account) -> tuple[Node, str, str]:
    acct = tmp_account()
    node = acct.login()
    cp.must("admin_operator_node_quota_set", {"user_id": acct.user_id, "token_quota_5h": LIMIT})
    ws = acc_name("ws")
    node.must("workspace_create", {"name": ws})
    cwd = f"{node.must('whoami')['personal_root']}/workspaces/{ws}"
    return node, ws, cwd


def _assert_quota_status(node: Node) -> None:
    status = node.must("quota_status")
    assert status.get("limit") == LIMIT and status.get("exceeded") is True, f"额度状态应显示已用完：{status!r}"


@pytest.mark.case("T-19")
def test_t19_claude_turn_stopped_when_quota_runs_out(cp, tmp_account) -> None:
    node, ws, cwd = _setup(cp, tmp_account)
    sid = node.must("session_create", {"workspace": ws, "title": "acc-t19", "engine": "claude"})["id"]
    b = ClaudeBridge(node.url, node.token)
    try:
        b.hello()
        b.start(session_id=sid, cwd=cwd, model=pick_cheap_model(node, "claude-code"),
                permission_mode="bypassPermissions", extra_options={"pathToClaudeCodeExecutable": CLAUDE_BIN})
        b.send_text(LONG_TASK)
        started = time.monotonic()
        turn = b.drain_turn(timeout=STOP_WAIT)
        took = time.monotonic() - started
    finally:
        b.close()

    stops = [m for m in turn["messages"] if m.get("type") == "assistant" and m.get("error") == "awb_quota_exceeded"]
    assert stops, f"这一轮跑了 {took:.0f}s 才结束，没有收到额度叫停：{turn['messages'][-3:]!r:.600}"
    marker = stops[-1].get("awb_quota") or {}
    assert marker.get("code") == "QUOTA_EXCEEDED" and "resetAt" in marker, f"额度标记不对：{marker!r}"
    text = "".join(blk.get("text", "") for blk in (stops[-1].get("message") or {}).get("content") or [])
    assert "额度" in text, f"额度说明应写明额度用完：{text!r}"
    result = turn["result"] or {}
    assert result.get("is_error") is True, f"被叫停的一轮应以出错收尾：{result!r:.300}"
    assert "DONE" not in turn["text"], "这一轮没被叫停，agent 把六条 sleep 都跑完了"
    _assert_quota_status(node)


@pytest.mark.case("T-19")
def test_t19_codex_turn_stopped_when_quota_runs_out(cp, tmp_account) -> None:
    node, ws, cwd = _setup(cp, tmp_account)
    sid = node.must("session_create", {"workspace": ws, "title": "acc-t19", "engine": "codex"})["id"]
    b = CodexBridge(node.url, node.token)
    try:
        b.initialize()
        b.thread_start(awb_session_id=sid, cwd=cwd, model=pick_cheap_model(node, "codex"), approval_policy="never",
                       sandbox="danger-full-access")
        b.turn_start(LONG_TASK)
        deadline = time.monotonic() + STOP_WAIT
        stop_error: dict | None = None
        status = None
        while time.monotonic() < deadline:
            n = b.next_notification(timeout=max(1.0, deadline - time.monotonic()))
            method = n.get("method")
            params = n.get("params") or {}
            if method == "error" and ((params.get("error") or {}).get("awbQuota") or {}).get("code"):
                stop_error = params
            elif method == "turn/completed":
                status = (params.get("turn") or {}).get("status")
                break
    finally:
        b.close()

    assert stop_error is not None, f"{STOP_WAIT:.0f}s 内没有收到额度叫停的 error 通知（这一轮状态 {status!r}）"
    marker = stop_error["error"]["awbQuota"]
    assert marker.get("code") == "QUOTA_EXCEEDED" and "resetAt" in marker, f"额度标记不对：{marker!r}"
    assert "额度" in str(stop_error["error"].get("message")), f"额度说明应写明额度用完：{stop_error!r}"
    assert stop_error.get("threadId") == b.thread_id and stop_error.get("willRetry") is False
    assert status == "interrupted", f"被叫停的一轮应是 interrupted，实际 {status!r}"
    _assert_quota_status(node)
