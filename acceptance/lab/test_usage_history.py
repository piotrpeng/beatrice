"""用量历史：T-11 每一轮用量记下当时走的是订阅还是网关。"""

from __future__ import annotations

import pytest

from lab import Cp, acc_name
from metering import metered_turn
from test_admin import _wait_settings_applied


def _engine_modes(cp: Cp) -> dict[str, str]:
    engines = (cp.must("admin_platform_settings_get").get("auth") or {}).get("engines") or {}
    return {"claude": engines.get("claude") or "gateway", "codex": engines.get("codex") or "gateway"}


def _task_modes(node) -> dict[str, str | None]:
    data = node.must("operator_usage", {"days": 1, "slim": True, "history": True})
    return {t["session_id"]: t.get("auth_mode") for t in data.get("tasks") or []}


@pytest.mark.case("T-11")
def test_t11_usage_records_auth_mode_per_turn(cp: Cp, tmp_account) -> None:
    node = tmp_account().login()
    ws = acc_name("ws")
    node.must("workspace_create", {"name": ws})
    cc = node.must("session_create", {"workspace": ws, "title": "acc-t11-cc", "engine": "claude"})
    cx = node.must("session_create", {"workspace": ws, "title": "acc-t11-cx", "engine": "codex"})

    cwd = f"{node.must('whoami')['personal_root']}/workspaces/{ws}"
    before = _engine_modes(cp)
    for engine, sess in (("claude", cc), ("codex", cx)):
        metered_turn(node, engine, sess["id"], cwd)
    modes = _task_modes(node)
    assert modes.get(cc["id"]) == before["claude"], f"Claude 会话应记下当时的模式 {before['claude']}：{modes}"
    assert modes.get(cx["id"]) == before["codex"], f"Codex 会话应记下当时的模式 {before['codex']}：{modes}"

    # 只切 Codex：之后的 Codex 轮次记新模式，Claude 不受影响。
    other = "claude_subscription" if before["codex"] == "gateway" else "gateway"
    try:
        cp.must("admin_platform_settings_set", {"codex_auth_mode": other})
        _wait_settings_applied(cp)
        metered_turn(node, "codex", cx["id"], cwd)
        metered_turn(node, "claude", cc["id"], cwd)
        modes = _task_modes(node)
        assert modes.get(cx["id"]) == other, f"切换后 Codex 会话最后一轮应记 {other}：{modes}"
        assert modes.get(cc["id"]) == before["claude"], f"只切了 Codex，Claude 应仍是 {before['claude']}：{modes}"
    finally:
        cp.must("admin_platform_settings_set", {"codex_auth_mode": before["codex"]})
        _wait_settings_applied(cp)
