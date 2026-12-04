#!/usr/bin/env python3
"""带引擎维度的 RPC 必须要求调用方点名引擎，不给默认值。

这几个 RPC 的服务端实现都曾经写死 Claude（或缺省成 Claude）：``skill_list`` 只扫
``.claude``、``transcript_*`` 只读 ``claude-home``、``agent_capabilities`` 缺省
``claude-code``。它们的共同失败方式不是报错，而是**返回一份看起来正常但属于另一个
引擎的结果**：codex 会话看到跑不了的 Claude 命令、技能用量恒为 0、模型表里全是
codex 那边不存在的模型。所以缺省值本身就是 bug，这组用例把它钉死。
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_common.store.types import AuthContext, Operator  # noqa: E402
from awb_node.rpc import AGENT_KINDS, RpcError, RpcRouter  # noqa: E402


def _ctx(root: Path) -> AuthContext:
    operator = Operator(
        id="op_1",
        name="alice",
        display_name="Alice",
        personal_root=str(root),
        created_at="2026-01-01T00:00:00+08:00",
        active=True,
        home_dir=str(root / "home"),
    )
    return AuthContext(kind="operator", operator=operator)


@pytest.fixture()
def router() -> RpcRouter:
    return RpcRouter.__new__(RpcRouter)


_AGENT_ERROR_CODE = {
    "skill_list": "skill_agent_invalid",
    "transcript_list": "transcript_agent_invalid",
    "agent_capabilities": "bad_params",
}


@pytest.mark.parametrize("method", list(_AGENT_ERROR_CODE))
@pytest.mark.parametrize("params", [{}, {"agent": ""}, {"agent": "claude"}, {"agent": "pi"}])
def test_missing_or_unknown_agent_is_rejected(
    router: RpcRouter, method: str, params: dict, tmp_path: Path
) -> None:
    (tmp_path / "home").mkdir()
    with pytest.raises(RpcError) as ei:
        getattr(router, method)(_ctx(tmp_path), dict(params))
    assert ei.value.code == _AGENT_ERROR_CODE[method]


def test_transcript_read_rejects_missing_agent(router: RpcRouter, tmp_path: Path) -> None:
    (tmp_path / "home").mkdir()
    with pytest.raises(RpcError):
        router.transcript_read(_ctx(tmp_path), {"path": "/x/y.jsonl"})


# ── 辅助调用（model_oneshot）────────────────────────────────────────────────


@pytest.mark.parametrize("params", [{}, {"agent": ""}, {"agent_kind": "codex"}])
def test_model_oneshot_requires_agent(router: RpcRouter, params: dict) -> None:
    with pytest.raises(RpcError) as ei:
        router._resolve_oneshot_engine(dict(params))
    assert ei.value.code == "bad_params"


def test_model_oneshot_maps_agent_to_engine(router: RpcRouter) -> None:
    assert router._resolve_oneshot_engine({"agent": "codex"}) == "codex"
    assert router._resolve_oneshot_engine({"agent": "claude-code"}) == "claude"


@pytest.mark.parametrize("agent", ["pi", "claude", "gemini", "CODEX"])
def test_model_oneshot_rejects_unknown_agent(router: RpcRouter, agent: str) -> None:
    """pi 不是平台引擎；不静默纠正成 claude，否则 Codex 会话会花掉 Claude 凭证。"""
    with pytest.raises(RpcError) as ei:
        router._resolve_oneshot_engine({"agent": agent})
    assert ei.value.code == "bad_params"


@pytest.mark.parametrize("agent", AGENT_KINDS)
def test_skill_list_and_transcript_list_accept_both_agents(
    router: RpcRouter, agent: str, tmp_path: Path
) -> None:
    """两个引擎都能查，而且各查各的目录（空目录返回空结果，不是报错）。"""
    (tmp_path / "home").mkdir()
    assert router.skill_list(_ctx(tmp_path), {"agent": agent})["skills"] == []
    assert router.transcript_list(_ctx(tmp_path), {"agent": agent})["files"] == []


# ── 插件接口：agent 同样必填 ────────────────────────────────────────────────


@pytest.mark.parametrize("method", ["plugin_list", "plugin_install_package", "plugin_uninstall", "plugin_set_enabled"])
@pytest.mark.parametrize("params", [{}, {"agent": ""}])
def test_plugin_rpcs_require_agent(
    router: RpcRouter, method: str, params: dict, tmp_path: Path
) -> None:
    (tmp_path / "home").mkdir()
    with pytest.raises(RpcError) as ei:
        getattr(router, method)(_ctx(tmp_path), {**params, "name": "whatever"})
    assert ei.value.code == "bad_params"


@pytest.mark.parametrize("method", ["plugin_list", "plugin_uninstall", "plugin_set_enabled"])
def test_plugin_rpcs_reject_unknown_agent(router: RpcRouter, method: str, tmp_path: Path) -> None:
    (tmp_path / "home").mkdir()
    params: dict = {"agent": "pi"}
    if method != "plugin_list":
        params["name"] = "whatever"
    with pytest.raises(RpcError) as ei:
        getattr(router, method)(_ctx(tmp_path), params)
    assert ei.value.code == "bad_params"


def test_plugin_list_dispatches_to_the_matching_engine(router: RpcRouter, tmp_path: Path) -> None:
    """agent 必须真的路由到对应引擎的落盘位置，不能读错目录——这是这组接口
    唯一带引擎分叉的地方，其余装/卸载/启停逻辑已经在 fs 层测过。"""
    home = tmp_path / "home"
    claude_plugin = home / ".claude" / "plugins" / "claude-only"
    claude_plugin.mkdir(parents=True)
    (claude_plugin / "plugin.json").write_text(
        json.dumps({"name": "claude-only", "description": "d"}), encoding="utf-8"
    )
    codex_version_dir = (
        home / ".codex" / "plugins" / "cache" / "kwork-local" / "codex-only" / "local"
    )
    (codex_version_dir / ".codex-plugin").mkdir(parents=True)
    (codex_version_dir / ".codex-plugin" / "plugin.json").write_text(
        json.dumps({"name": "codex-only", "description": "d"}), encoding="utf-8"
    )

    claude_names = {
        p["name"] for p in router.plugin_list(_ctx(tmp_path), {"agent": "claude-code"})["plugins"]
    }
    codex_names = {
        p["name"] for p in router.plugin_list(_ctx(tmp_path), {"agent": "codex"})["plugins"]
    }
    assert claude_names == {"claude-only"}
    assert codex_names == {"codex-only"}
