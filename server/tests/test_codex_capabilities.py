"""codex 引擎的 agent_capabilities / list_models —— 与 Claude 分支平行，非 if 分支。

权限档 / effort 档取值断言直接防回归：有人把 codex 的权限档改回 Claude 那
ask/acceptEdits/auto/bypassPermissions 四档，或把 effort 档改回 Claude 的
low/medium/high 三档，这里就会红。
"""

from __future__ import annotations

import json

import pytest

from awb_common.engine import engine_auth
from awb_common.engine import models as modelsmod
from awb_common.admin import platform_settings as platset


class _FakeStore:
    """In-memory platform_settings store (mirrors Store.get/set/delete)."""

    def __init__(self) -> None:
        self._data: dict[str, object] = {}

    def get_platform_setting(self, key: str) -> object | None:
        return self._data.get(key)

    def set_platform_setting(self, key: str, value: object, *, updated_by: str | None = None) -> None:
        self._data[key] = value

    def delete_platform_setting(self, key: str) -> bool:
        return self._data.pop(key, None) is not None


@pytest.fixture(autouse=True)
def _configure(monkeypatch) -> None:
    platset.configure(store=_FakeStore(), settings=None)
    modelsmod.invalidate_gateway_models_cache()
    modelsmod._resolve_absolute_cache.clear()
    modelsmod._codex_version_cache.clear()
    monkeypatch.delenv("AWB_CODEX_BIN", raising=False)
    monkeypatch.setattr(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_GATEWAY)
    # 网关默认不配置：_fetch_gateway_models 直接短路返回空列表，不发真实网络请求。
    # 需要真的有模型条目的用例自行 monkeypatch _gateway_base/_gateway_key + urlopen。
    monkeypatch.setattr(modelsmod, "_gateway_base", lambda *_a, **_k: "")


class _Response:
    def __init__(self, payload: object) -> None:
        self._body = json.dumps(payload).encode()

    def __enter__(self) -> "_Response":
        return self

    def __exit__(self, *args: object) -> None:
        return None

    def read(self) -> bytes:
        return self._body


def test_codex_permission_modes_are_not_claude_four_way() -> None:
    caps = modelsmod.agent_capabilities(agent="codex")
    ids = {p["id"] for p in caps["permissionModes"]}
    assert ids == {"ask", "auto", "bypassPermissions"}
    assert "acceptEdits" not in ids  # codex 没有这一档，混进来就是抄错了 Claude 的表

    claude_caps = modelsmod.agent_capabilities(agent="claude-code")
    claude_ids = {p["id"] for p in claude_caps["permissionModes"]}
    assert claude_ids == {"ask", "acceptEdits", "auto", "bypassPermissions"}


def test_codex_effort_levels_match_client_reality() -> None:
    caps = modelsmod.agent_capabilities(agent="codex")
    ids = [e["id"] for e in caps["effortLevels"]]
    assert ids == ["low", "medium", "high", "xhigh", "max", "ultra"]
    assert "minimal" not in ids  # index.ts 的 CODEX_EFFORTS 本来就不含 minimal


def test_codex_agent_capabilities_returns_bin_and_version() -> None:
    caps = modelsmod.agent_capabilities(agent="codex")
    assert caps["agent"] == "codex"
    assert caps["codex_bin"] == modelsmod.CODEX_DEFAULT_BIN
    assert "codex_version" in caps
    assert "claude_bin" not in caps
    assert "claude_version" not in caps


def test_codex_capabilities_report_proxy_active_for_recovery_rules() -> None:
    """codex_proxy_active 必须存在且是 bool。

    桌面 codex-cc.ts 读这个字段，maker-core 用它开 recoveryRules（encrypted_content
    等三条 strip + 透明重试）。字段缺失时桌面侧 fail-closed 当 false，撞上那类上游
    错误就变成硬失败 —— 而且是静默的：没有报错，只是恢复能力少了一块。所以这条
    断言存在的意义是防止字段被摘掉或改名。
    """
    caps = modelsmod.agent_capabilities(agent="codex")
    assert "codex_proxy_active" in caps
    assert isinstance(caps["codex_proxy_active"], bool)
    # Claude 侧不该长出这个字段（它走自己那套 gateway proxy 判定）。
    assert "codex_proxy_active" not in modelsmod.agent_capabilities(agent="claude-code")


def test_claude_agent_capabilities_unaffected() -> None:
    caps = modelsmod.agent_capabilities(agent="claude-code")
    assert caps["agent"] == "claude-code"
    assert "codex_bin" not in caps
    assert "codex_version" not in caps
    assert caps["claude_bin"]


def test_codex_plan_mode_and_manual_compaction_supported() -> None:
    """AWB/SSH 侧 Codex 的能力位。

    计划模式是引擎能力（app-server collaborationMode + plan_review，经双向 WS 桥
    透传），早已在 maker-core 落地，这里必须如实报 supported —— 报 False 会让桌面
    把入口整个藏掉，codex 会话永远用不了计划模式。

    手动压缩走原生 thread/compact/start。fork 入口仍由对应引擎独立接线。
    """
    caps = modelsmod.agent_capabilities(agent="codex")
    assert caps["planMode"] == {"supported": True}
    assert caps["fork"] == {"supported": False, "reason": "not-implemented"}
    assert caps["manualCompact"] == {"supported": True}
    # rewind 已接：对话 thread/rollback + 节点侧 savepoint。
    assert caps["rewind"] == {"supported": True}


def test_list_models_engine_dimension_tags_output_and_does_not_mix() -> None:
    def urlopen(*args: object, **kwargs: object) -> _Response:
        return _Response({"data": [{"id": "shared-gateway-model"}]})

    import pytest as _pytest  # local import keeps this test self-contained

    mp = _pytest.MonkeyPatch()
    try:
        mp.setattr(modelsmod, "_gateway_base", lambda engine="claude": f"https://{engine}-gw.example")
        mp.setattr(modelsmod, "_gateway_key", lambda engine="claude": f"key-{engine}")
        mp.setattr(modelsmod.urllib.request, "urlopen", urlopen)

        codex_catalog = modelsmod.list_models(engine="codex")
        assert codex_catalog["engine"] == "codex"
        assert codex_catalog["gateway_base"] == "https://codex-gw.example"
        assert codex_catalog["permission_modes"] == modelsmod.CODEX_PERMISSION_MODES
        assert codex_catalog["effort_levels"] == modelsmod.CODEX_EFFORTS

        claude_catalog = modelsmod.list_models()
        assert claude_catalog["engine"] == "claude"
        assert claude_catalog["gateway_base"] == "https://claude-gw.example"
        assert claude_catalog["permission_modes"] == modelsmod.CLAUDE_PERMISSION_MODES
        assert claude_catalog["effort_levels"] == modelsmod.CLAUDE_EFFORTS
    finally:
        mp.undo()


def test_codex_subscription_mode_returns_explicit_error_not_claude_fallback(monkeypatch) -> None:
    monkeypatch.setattr(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_SUBSCRIPTION)
    catalog = modelsmod.list_models(engine="codex")
    assert catalog["models"] == []
    assert catalog["engine"] == "codex"
    assert catalog["error"]
    assert catalog["permission_modes"] == modelsmod.CODEX_PERMISSION_MODES


def test_gateway_type_model_tag_does_not_hide_chat_models(monkeypatch) -> None:
    """NewAPI / OneAPI / Anthropic 风格 ``/v1/models`` 带 ``"type": "model"`` 时不能原样当成
    ``mode="model"`` 下发，否则桌面端 ``isChatEligible`` 会把整份对话模型过滤空；未报显式能力
    ``mode`` 的生图/向量模型则按 ID 归为非对话 mode。
    """
    payload = {
        "data": [
            {"id": "codex-auto-review", "object": "model", "type": "model", "display_name": "Codex Auto Review"},
            {"id": "gpt-6-astra", "object": "model", "type": "model", "display_name": "GPT-6 Astra"},
            {"id": "gpt-image-2", "object": "model", "type": "model", "display_name": "GPT Image 2"},
            {"id": "text-embedding-3-large", "object": "model", "type": "model"},
            {"id": "custom-responses-only", "object": "model", "type": "model", "mode": "responses"},
            {"id": "custom-typed-embed", "object": "model", "type": "embedding"},
        ]
    }
    monkeypatch.setattr(modelsmod, "_gateway_base", lambda engine="claude": f"https://{engine}-gw.example")
    monkeypatch.setattr(modelsmod, "_gateway_key", lambda engine="claude": f"key-{engine}")
    monkeypatch.setattr(modelsmod.urllib.request, "urlopen", lambda *_a, **_k: _Response(payload))

    for agent in ("codex", "claude-code"):
        caps = modelsmod.agent_capabilities(agent=agent)
        by_id = {m["id"]: m["mode"] for m in caps["availableModels"]}
        assert by_id["codex-auto-review"] == "chat"
        assert by_id["gpt-6-astra"] == "chat"
        assert by_id["gpt-image-2"] == "image_generation"
        assert by_id["text-embedding-3-large"] == "embedding"
        assert by_id["custom-responses-only"] == "responses"
        assert by_id["custom-typed-embed"] == "embedding"

