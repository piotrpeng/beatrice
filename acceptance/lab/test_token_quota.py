"""个人 5 小时 token 额度：T-10 [双][临时号]。

两个引擎烧同一份每人额度：引擎实际用量超过上限后，Claude 和 Codex
都开不了新一轮，个人额度卡片的接口显示已超额。只走到「开新一轮」的闸门，通过真实调用产生用量。
"""

from __future__ import annotations

import pytest

from bridge import BridgeError, ClaudeBridge, CodexBridge, pick_cheap_model
from lab import Cp, Node, acc_name
from metering import metered_turn

CLAUDE_BIN = "/usr/local/bin/claude"
LIMIT = 1_000


def _claude_start(node: Node, cwd: str, model: str) -> None:
    b = ClaudeBridge(node.url, node.token)
    try:
        b.hello()
        b.start(
            session_id=acc_name("sess"),
            cwd=cwd,
            model=model,
            permission_mode="bypassPermissions",
            extra_options={"pathToClaudeCodeExecutable": CLAUDE_BIN},
            timeout=60.0,
        )
        b.close_query()
    finally:
        b.close()


def _codex_thread_start(node: Node, cwd: str, model: str) -> None:
    b = CodexBridge(node.url, node.token)
    try:
        b.initialize()
        b.thread_start(cwd=cwd, model=model, approval_policy="never", sandbox="danger-full-access", timeout=60.0)
    finally:
        b.close()


@pytest.mark.case("T-10")
def test_t10_personal_token_quota_blocks_both_engines(cp: Cp, tmp_account) -> None:
    acct = tmp_account()
    node = acct.login()
    cp.must("admin_operator_node_quota_set", {"user_id": acct.user_id, "token_quota_5h": 1_000_000})

    ws = acc_name("ws")
    node.must("workspace_create", {"name": ws})
    cwd = f"{node.must('whoami')['personal_root']}/workspaces/{ws}"
    claude_model = pick_cheap_model(node, "claude-code")
    codex_model = pick_cheap_model(node, "codex")

    # 额度没用完：两个引擎都能开新会话。
    _claude_start(node, cwd, claude_model)
    _codex_thread_start(node, cwd, codex_model)

    session = node.must("session_create", {"workspace": ws, "title": "acc-t10", "engine": "codex"})
    used = metered_turn(node, "codex", session["id"], cwd)
    limit = min(LIMIT, used - 1)
    cp.must("admin_operator_node_quota_set", {"user_id": acct.user_id, "token_quota_5h": limit})

    with pytest.raises(BridgeError) as claude_err:
        _claude_start(node, cwd, claude_model)
    assert claude_err.value.code == "QUOTA_EXCEEDED", f"Claude 超额后应被额度闸拦下：{claude_err.value.raw!r:.300}"
    assert "额度" in str(claude_err.value), f"拒发提示应说明额度用完：{claude_err.value}"

    with pytest.raises(BridgeError) as codex_err:
        _codex_thread_start(node, cwd, codex_model)
    raw = codex_err.value.raw if isinstance(codex_err.value.raw, dict) else {}
    assert (raw.get("data") or {}).get("code") == "codex_quota_exceeded", f"Codex 超额后应被额度闸拦下：{raw!r:.300}"
    assert str(raw.get("message") or "").startswith("[QUOTA_EXCEEDED] "), f"桌面靠这个前缀识别额度拒发：{raw!r:.300}"

    for method in ("claude_subscription_usage", "codex_subscription_usage"):
        my = node.must(method).get("myQuota") or {}
        assert my.get("limit") == limit and int(my.get("used") or 0) >= used, f"{method} 的个人额度不对：{my!r}"
