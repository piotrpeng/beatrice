"""管理员统一固定窗口：T-22。验证两个真实引擎共用时刻表和记账桶。

边界、最后一档四小时和配置切换由 test_token_quota.py 覆盖。
"""

from __future__ import annotations

from datetime import datetime

import pytest

from bridge import ClaudeBridge, CodexBridge, pick_cheap_model
from lab import Cp, Node, acc_name
from metering import metered_turn

CLAUDE_BIN = "/usr/local/bin/claude"
LIMIT = 1_000_000
WINDOW_SEC = 5 * 3600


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


def _window(node: Node) -> tuple[int | None, int | None, int]:
    status = node.must("quota_status")
    start = status.get("windowStart")
    if isinstance(start, str):
        start = int(datetime.fromisoformat(start).timestamp())
    return start, status.get("resetsAt"), int(status.get("used") or 0)


@pytest.mark.case("T-22")
def test_t22_personal_quota_uses_global_fixed_window(cp: Cp, tmp_account) -> None:
    acct = tmp_account()
    node = acct.login()
    cp.must("admin_operator_node_quota_set", {"user_id": acct.user_id, "token_quota_5h": LIMIT})

    ws = acc_name("ws")
    node.must("workspace_create", {"name": ws})
    cwd = f"{node.must('whoami')['personal_root']}/workspaces/{ws}"
    claude_model = pick_cheap_model(node, "claude-code")
    codex_model = pick_cheap_model(node, "codex")

    # 未使用过也能看到统一时刻表；读接口不会改变边界。
    start1, resets1, used = _window(node)
    assert start1 is not None and resets1 is not None
    assert used == 0
    assert resets1 - start1 in (4 * 3600, WINDOW_SEC), (start1, resets1)
    for _ in range(3):
        assert _window(node) == (start1, resets1, 0)
    _claude_start(node, cwd, claude_model)
    assert _window(node)[:2] == (start1, resets1)

    # Codex 侧开一次新一轮：同一个人同一档，起点和重置时间都不变。
    _codex_thread_start(node, cwd, codex_model)
    start2, resets2, _ = _window(node)
    assert (start2, resets2) == (start1, resets1), f"两个引擎应共用同一档：{(start2, resets2)!r} != {(start1, resets1)!r}"

    # 窗口内再发送：起点和重置时间还是不漂。
    _claude_start(node, cwd, claude_model)
    assert _window(node)[:2] == (start1, resets1)

    # 真实引擎调用入账：已用量跟着涨，窗口不变。
    session = node.must("session_create", {"workspace": ws, "title": "acc-t22", "engine": "codex"})
    metered = metered_turn(node, "codex", session["id"], cwd)
    start3, resets3, used3 = _window(node)
    assert (start3, resets3) == (start1, resets1), "记账不该改窗口"
    assert used3 >= metered, f"窗口内用量应记进这一档：used={used3}"
