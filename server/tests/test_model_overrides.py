"""Unit tests for admin-configurable model overrides (context window / display name)."""

from __future__ import annotations

import json
import time

import pytest

from awb_common.engine import engine_auth
from awb_common.engine import effort_probe as effort_probe_mod
from awb_common.engine import models as modelsmod
from awb_common.admin import platform_settings as platset
from awb_common.admin.admin_service import AdminService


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
def _configure_store() -> None:
    platset.configure(store=_FakeStore(), settings=None)
    modelsmod.invalidate_gateway_models_cache()
    with engine_auth._lock:
        engine_auth._catalog_cache = None
        engine_auth._catalog_cache_at = 0.0
        engine_auth._catalog_cache_source = "static"
        engine_auth._catalog_last_source = "static"
        engine_auth._catalog_last_error = None


class _Response:
    def __init__(self, payload: object) -> None:
        self._body = json.dumps(payload).encode()

    def __enter__(self) -> "_Response":
        return self

    def __exit__(self, *args: object) -> None:
        return None

    def read(self) -> bytes:
        return self._body



@pytest.mark.parametrize("engine", ["claude", "codex"])
@pytest.mark.parametrize("size", [1, 24])
@pytest.mark.parametrize("path", ["fresh", "cached", "stale"])
def test_list_models_normalizes_override_map_once(monkeypatch, engine, size, path) -> None:
    """真实目录入口只规范化一次覆盖表；目录规模不增加全图扫描次数。"""
    monkeypatch.setattr(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_GATEWAY)
    monkeypatch.setattr(modelsmod, "_gateway_base", lambda *_a, **_k: "https://gateway.example")
    monkeypatch.setattr(modelsmod, "_gateway_key", lambda *_a, **_k: "")
    monkeypatch.setattr(modelsmod, "_codex_bundled_efforts", lambda: {})
    rows = {
        "gw-0": {"display_name": f" {engine} name ", "context_window": "64000",
                 "efforts": ["ultra", "low", "high"]},
        "manual-model": {"manual": True, "display_name": "Manual", "context_window": 32000,
                         "efforts": ["low"]},
        **{f"absent-{i}": {"display_name": f"Absent {i}"} for i in range(6)},
    }
    platset._write(platset.KEY_MODEL_OVERRIDES, {engine: rows}, actor="test")
    items = ["gw-0", *[{"id": f"gw-{i}", "context_window": 128000} for i in range(1, size)]]
    requests = []

    def urlopen(*args, **kwargs):
        requests.append(True)
        if path == "stale":
            raise OSError("offline")
        return _Response({"data": items})

    monkeypatch.setattr(modelsmod.urllib.request, "urlopen", urlopen)
    if path != "fresh":
        modelsmod._gateway_raw_cache = {engine: (time.monotonic(), items)}
    calls = []
    normalized_rows = []
    original = platset.model_overrides
    original_efforts = platset._custom_efforts

    def counted(engine="claude"):
        calls.append(engine)
        return original(engine)

    def counted_efforts(raw, engine):
        normalized_rows.append(engine)
        return original_efforts(raw, engine)

    monkeypatch.setattr(platset, "model_overrides", counted)
    monkeypatch.setattr(platset, "_custom_efforts", counted_efforts)
    catalog = modelsmod.list_models(engine=engine, force_refresh=path != "cached")
    by_id = {entry["id"]: entry for entry in catalog["models"]}
    assert len(by_id) == size + 1
    assert by_id["gw-0"]["name"] == by_id["gw-0"]["display_name"] == f"{engine} name"
    assert by_id["gw-0"]["context_window"] == 64000
    assert by_id["gw-0"]["efforts"] == (["low", "high", "ultra"] if engine == "codex" else ["low", "high"])
    assert by_id["gw-0"]["effort_source"] == {"source": "custom"}
    assert by_id["manual-model"]["manual"] is True
    assert by_id["manual-model"]["context_window"] == 32000
    assert by_id["manual-model"]["efforts"] == ["low"]
    assert catalog["source"] == ("gateway-stale" if path == "stale" else "gateway")
    assert len(requests) == (0 if path == "cached" else 1)
    assert calls == [engine], f"override scans grew with {size} models: {len(calls)}"
    assert normalized_rows == [engine] * len(rows)


@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_empty_override_map_is_shared_and_next_build_reads_updates(monkeypatch, engine) -> None:
    monkeypatch.setattr(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_GATEWAY)
    monkeypatch.setattr(modelsmod, "_codex_bundled_efforts", lambda: {})
    modelsmod._gateway_raw_cache = {engine: (time.monotonic(), ["gw-0", {"id": "gw-1"}])}
    calls = []
    original = platset.model_overrides

    def counted(engine="claude"):
        calls.append(engine)
        return original(engine)

    monkeypatch.setattr(platset, "model_overrides", counted)
    before = modelsmod.list_models(engine=engine)
    assert all(not m["override"] for m in before["models"])
    assert calls == [engine]
    platset.set_model_override("gw-0", engine=engine, display_name="Updated", actor="test")
    calls.clear()
    after = modelsmod.list_models(engine=engine)
    assert after["models"][0]["display_name"] == "Updated"
    assert before["models"][0]["display_name"] == "gw-0"
    assert calls == [engine]
    platset.delete_model_override("gw-0", engine=engine, actor="test")
    calls.clear()
    assert modelsmod.list_models(engine=engine)["models"][0]["display_name"] == "gw-0"
    assert calls == [engine]


@pytest.mark.parametrize("engine", ["claude", "codex"])
@pytest.mark.parametrize("helper", ["entry", "manual", "apply", "fetch"])
def test_standalone_model_helpers_read_overrides_once(monkeypatch, engine, helper) -> None:
    monkeypatch.setattr(modelsmod, "_codex_bundled_efforts", lambda: {})
    platset.set_model_override("manual-model", engine=engine, manual=True, display_name="Manual", actor="test")
    calls = []
    original = platset.model_overrides

    def counted(engine="claude"):
        calls.append(engine)
        return original(engine)

    monkeypatch.setattr(platset, "model_overrides", counted)
    if helper == "entry":
        assert modelsmod._normalize_model_entry("manual-model", engine)["name"] == "Manual"
    elif helper == "manual":
        assert modelsmod._manual_override_models(engine)[0]["name"] == "Manual"
    elif helper == "apply":
        assert modelsmod.apply_admin_overrides([], engine=engine, inject_missing=True)[0]["name"] == "Manual"
    else:
        modelsmod._gateway_raw_cache = {engine: (time.monotonic(), ["manual-model", {"id": "gw-1"}])}
        entries, error = modelsmod._fetch_gateway_models(engine=engine)
        assert entries[0]["name"] == "Manual" and error is None
    assert calls == [engine]


@pytest.mark.parametrize("size", [1, 24])
def test_subscription_list_models_normalizes_override_map_once(monkeypatch, size) -> None:
    monkeypatch.setattr(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_SUBSCRIPTION)
    monkeypatch.setattr(engine_auth, "subscription_catalog_meta", lambda force_refresh=False: {
        "models": [{"id": f"claude-model-{i}", "context_window": 500000} for i in range(size)],
        "source": "anthropic", "error": None,
    })
    monkeypatch.setattr(engine_auth, "status", lambda: type("S", (), {"ready": True, "error": None})())
    platset.set_model_override("claude-model-0", display_name="Custom", context_window=200000,
                              efforts=["low"], actor="test")
    platset.set_model_override("manual-model", manual=True, actor="test")
    calls = []
    original = platset.model_overrides

    def counted(engine="claude"):
        calls.append(engine)
        return original(engine)

    monkeypatch.setattr(platset, "model_overrides", counted)
    catalog = modelsmod.list_models()
    assert len(catalog["models"]) == size
    assert catalog["models"][0]["display_name"] == "Custom"
    assert catalog["models"][0]["efforts"] == ["low"]
    assert all(m["context_window"] == 200000 for m in catalog["models"])
    assert calls == ["claude"]


@pytest.mark.parametrize("legacy", [False, True])
def test_real_gateway_cached_catalog_keeps_engine_overrides_fresh(monkeypatch, legacy) -> None:
    monkeypatch.setattr(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_GATEWAY)
    monkeypatch.setattr(modelsmod, "_codex_bundled_efforts", lambda: {})
    now_t = time.monotonic()
    modelsmod._gateway_raw_cache = {
        "claude": (now_t, [{"id": "shared", "context_window": 128000}]),
        "codex": (now_t, [{"id": "shared", "context_window": 128000}]),
    }
    claude = {"shared": {"display_name": "Claude", "context_window": 64000, "efforts": ["low"]},
              "claude-manual": {"manual": True}}
    codex = {"shared": {"display_name": "Codex", "context_window": 256000, "efforts": ["ultra"]},
             "codex-manual": {"manual": True}}
    platset._write(platset.KEY_MODEL_OVERRIDES,
                  claude if legacy else {"claude": claude, "codex": codex}, actor="test")
    first = {m["id"]: m for m in modelsmod.list_models(engine="claude")["models"]}
    other = {m["id"]: m for m in modelsmod.list_models(engine="codex")["models"]}
    assert first["shared"]["display_name"] == "Claude"
    assert first["shared"]["context_window"] == 64000
    assert first["shared"]["efforts"] == ["low"]
    assert "claude-manual" in first and "codex-manual" not in first
    assert "claude-manual" not in other
    if legacy:
        assert other["shared"]["display_name"] == "shared"
        assert other["shared"]["context_window"] == 128000
        assert not other["shared"]["override"]
    else:
        assert other["shared"]["display_name"] == "Codex"
        assert other["shared"]["context_window"] == 256000
        assert other["shared"]["efforts"] == ["ultra"]
        assert "codex-manual" in other
    platset.set_model_override("shared", display_name="New Claude", actor="test")
    assert modelsmod.list_models(engine="claude")["models"][-1]["display_name"] == "New Claude"
    assert first["shared"]["display_name"] == "Claude"
    assert modelsmod._gateway_raw_cache["claude"][1] == [{"id": "shared", "context_window": 128000}]


@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_explicit_empty_override_snapshot_does_not_read_settings(monkeypatch, engine) -> None:
    monkeypatch.setattr(modelsmod, "_codex_bundled_efforts", lambda: {})
    platset.set_model_override("shared", engine=engine, manual=True, display_name="Live", actor="test")

    def unexpected_read(*args, **kwargs):
        pytest.fail("explicit empty catalog snapshot re-read platform settings")

    monkeypatch.setattr(platset, "model_overrides", unexpected_read)
    entry = modelsmod._normalize_model_entry("shared", engine, overrides={})
    assert entry["display_name"] == "shared" and not entry["override"]
    assert modelsmod._manual_override_models(engine, overrides={}) == []
    assert modelsmod.apply_admin_overrides([entry], engine=engine, inject_missing=True, overrides={}) == [entry]
    modelsmod._gateway_raw_cache = {engine: (time.monotonic(), ["shared"])}
    fetched, error = modelsmod._fetch_gateway_models(engine=engine, overrides={})
    assert fetched == [entry] and error is None


def test_gateway_force_refresh_bypasses_cache_and_keeps_last_known_good(monkeypatch) -> None:
    monkeypatch.setattr(modelsmod, "_gateway_base", lambda *_a, **_k: "https://gateway.example")
    monkeypatch.setattr(modelsmod, "_gateway_key", lambda *_a, **_k: "key")
    payloads: list[object] = [
        {"data": [{"id": "gateway-old"}]},
        {"data": [{"id": "gateway-new"}]},
        RuntimeError("offline"),
    ]

    def urlopen(*args: object, **kwargs: object) -> _Response:
        result = payloads.pop(0)
        if isinstance(result, Exception):
            raise result
        return _Response(result)

    monkeypatch.setattr(modelsmod.urllib.request, "urlopen", urlopen)

    first, err = modelsmod._fetch_gateway_models()
    cached, cached_err = modelsmod._fetch_gateway_models()
    refreshed, refresh_err = modelsmod._fetch_gateway_models(force_refresh=True)
    stale, stale_err = modelsmod._fetch_gateway_models(force_refresh=True)

    assert [m["id"] for m in first] == ["gateway-old"]
    assert cached == first and cached_err is None and err is None
    assert [m["id"] for m in refreshed] == ["gateway-new"]
    assert refresh_err is None
    assert [m["id"] for m in stale] == ["gateway-new"]
    assert stale_err == "gateway probe failed: offline"
    assert payloads == []


def test_gateway_refresh_marks_stale_and_first_failure_falls_back(monkeypatch) -> None:
    monkeypatch.setattr(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_GATEWAY)
    good = modelsmod._normalize_model_entry({"id": "gateway-known"})
    assert good is not None
    # 缓存存的是网关原样条目（不带引擎覆盖），规范化每次现做。
    modelsmod._gateway_raw_cache = {"claude": (time.monotonic(), [{"id": "gateway-known"}])}
    monkeypatch.setattr(modelsmod, "_gateway_base", lambda *_a, **_k: "")

    stale = modelsmod.list_models(force_refresh=True)
    assert stale["source"] == "gateway-stale"
    assert stale["error"] == "ANTHROPIC_BASE_URL not set"
    assert "gateway-known" in {m["id"] for m in stale["models"]}

    # 探测彻底失败且没有 last-known-good:目录就是空的。以前这里会合成一条
    # 「默认模型」顶上 —— 那是个网关供不出来的假条目,模型选择器照样会列它。
    modelsmod.invalidate_gateway_models_cache()
    unavailable = modelsmod.list_models(force_refresh=True)
    assert unavailable["source"] == "unavailable"
    assert unavailable["models"] == []
    assert unavailable["default_model"] is None
    assert unavailable["error"] == "ANTHROPIC_BASE_URL not set"


def test_subscription_force_refresh_uses_last_known_good(monkeypatch) -> None:
    monkeypatch.setattr(engine_auth, "load_oauth", lambda refresh_if_needed=True, account="default": {"accessToken": "x"})
    outcomes = [
        ([{"id": "claude-known", "name": "Known", "context_window": 200_000}], None),
        ([], "anthropic HTTP 503"),
    ]
    monkeypatch.setattr(engine_auth, "_fetch_official_models", lambda oauth: outcomes.pop(0))

    fresh = engine_auth.subscription_catalog_meta(force_refresh=True)
    stale = engine_auth.subscription_catalog_meta(force_refresh=True)

    assert fresh["source"] == "anthropic"
    assert fresh["error"] is None
    assert stale["source"] == "anthropic-stale"
    assert stale["error"] == "anthropic HTTP 503"
    assert [m["id"] for m in stale["models"]] == ["claude-known"]


def test_gateway_settings_invalidate_before_probe_and_stop_daemon(monkeypatch) -> None:
    service = AdminService(_FakeStore())  # type: ignore[arg-type]
    events: list[str] = []
    def stop_all() -> int:
        events.append("stop")
        return 1

    service.ccmgr = type("CcMgr", (), {"stop_all": lambda self: stop_all()})()
    monkeypatch.setattr(service, "_restart_gateway_proxy", lambda: "proxy")
    monkeypatch.setattr(service, "platform_settings_get", lambda: {})
    monkeypatch.setattr(modelsmod, "invalidate_gateway_models_cache", lambda: events.append("invalidate"))
    monkeypatch.setattr(
        service,
        "_probe_gateway",
        lambda *, force_refresh=False: events.append(f"probe:{force_refresh}") or {"ok": True},
    )

    result = service.platform_settings_set(
        {"gateway_base_url": "https://new.example", "gateway_api_key": "new-key"}
    )

    assert events == ["stop", "invalidate", "probe:True"]
    assert result["probe"] == {"ok": True}
    assert result["daemons_stopped"] == 1


def test_model_overrides_roundtrip() -> None:
    platset.set_model_override("deepseek-v4-flash", context_window=1_000_000, actor="test")
    ov = platset.model_overrides()
    assert ov == {"deepseek-v4-flash": {"context_window": 1_000_000}}

    platset.set_model_override("deepseek-v4-flash", display_name="DeepSeek Flash", actor="test")
    ov = platset.model_overrides()
    assert ov == {
        "deepseek-v4-flash": {
            "context_window": 1_000_000,
            "display_name": "DeepSeek Flash",
        }
    }

    assert platset.delete_model_override("deepseek-v4-flash", actor="test") is True
    assert platset.model_overrides() == {}
    assert platset.delete_model_override("deepseek-v4-flash", actor="test") is False


def test_claude_context_window_snaps_to_official_tiers() -> None:
    assert platset.normalize_context_window("claude-sonnet-4-5", 500_000) == 200_000
    assert platset.normalize_context_window("claude-opus-4-6", 999_999) == 200_000
    assert platset.normalize_context_window("claude-sonnet-4-5", 1_000_000) == 1_000_000
    assert platset.normalize_context_window("deepseek-v4-flash", 500_000) == 500_000
    assert platset.is_claude_model_id("claude-sonnet-4-5[1m]") is True
    assert platset.is_claude_model_id("deepseek-v4-flash") is False

    platset.set_model_override("claude-sonnet-4-5", context_window=500_000, actor="test")
    assert platset.model_overrides()["claude-sonnet-4-5"]["context_window"] == 200_000
    assert modelsmod.resolved_context_window("claude-sonnet-4-5") == 200_000
    assert modelsmod.claude_runtime_model_id("claude-sonnet-4-5") == "claude-sonnet-4-5"

    platset.set_model_override("claude-sonnet-4-5", context_window=1_000_000, actor="test")
    assert modelsmod.resolved_context_window("claude-sonnet-4-5") == 1_000_000
    assert modelsmod.claude_runtime_model_id("claude-sonnet-4-5") == "claude-sonnet-4-5[1m]"


def test_subscription_catalog_applies_admin_overrides(monkeypatch) -> None:
    monkeypatch.setattr(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_SUBSCRIPTION)
    monkeypatch.setattr(
        engine_auth,
        "subscription_catalog_meta",
        lambda force_refresh=False: {
            "models": [
                {
                    "id": "claude-sonnet-4-5",
                    "name": "Claude Sonnet 4.5",
                    "display_name": "Claude Sonnet 4.5",
                    "context_window": 200_000,
                    "mode": "chat",
                }
            ],
            "default_model": "claude-sonnet-4-5",
            "source": "anthropic",
            "error": None,
        },
    )
    monkeypatch.setattr(engine_auth, "status", lambda engine="claude": type("S", (), {"ready": True, "error": None})())
    platset.set_model_override("claude-sonnet-4-5", context_window=500_000, actor="test")

    catalog = modelsmod.list_models()
    entry = next(m for m in catalog["models"] if m["id"] == "claude-sonnet-4-5")
    assert entry["context_window"] == 200_000
    assert entry["override"] is True

    platset.set_model_override("claude-sonnet-4-5", context_window=1_000_000, actor="test")
    catalog = modelsmod.list_models()
    entry = next(m for m in catalog["models"] if m["id"] == "claude-sonnet-4-5")
    assert entry["context_window"] == 1_000_000


def test_model_override_rejects_bad_window() -> None:
    with pytest.raises(ValueError):
        platset.set_model_override("m1", context_window=100, actor="test")
    with pytest.raises(ValueError):
        platset.set_model_override("m1", context_window=99_000_000, actor="test")
    with pytest.raises(ValueError):
        platset.set_model_override("bad id!", actor="test")


def test_resolved_context_window_override_wins() -> None:
    # known table: deepseek-v4-flash -> 1M
    assert modelsmod.resolved_context_window("deepseek-v4-flash") == 1_000_000
    # unknown -> None (falls back to default elsewhere)
    assert modelsmod.resolved_context_window("custom-model") is None

    platset.set_model_override("deepseek-v4-flash", context_window=200_000, actor="test")
    assert modelsmod.resolved_context_window("deepseek-v4-flash") == 200_000

    platset.set_model_override("custom-model", context_window=1_000_000, actor="test")
    assert modelsmod.resolved_context_window("custom-model") == 1_000_000


def test_normalize_entry_applies_override() -> None:
    entry = modelsmod._normalize_model_entry("custom-model")
    assert entry["context_window"] == modelsmod.DEFAULT_CONTEXT_WINDOW

    platset.set_model_override(
        "custom-model", context_window=1_000_000, display_name="Custom", actor="test"
    )
    entry = modelsmod._normalize_model_entry("custom-model")
    assert entry["context_window"] == 1_000_000
    assert entry["display_name"] == "Custom"
    assert entry["override"] is True


def test_unknown_model_defaults_to_one_million(monkeypatch) -> None:
    """网关没上报窗口、已知表里也没有 → 兜底 1M，不是 128k。

    网关名录不带 context_window（lab 网关实测只有 id/object/created/owned_by/
    supported_endpoint_types），所以所有非 Claude 系模型都走这个兜底。按 128k 算会
    让圆环按小窗口画、auto-compact 提前触发。
    """
    assert modelsmod.DEFAULT_CONTEXT_WINDOW == 1_000_000
    entry = modelsmod._normalize_model_entry("gpt-9-unlisted")
    assert entry["context_window"] == 1_000_000

    # agent_capabilities 也走同一个兜底，不另写一个 128k 字面量。
    monkeypatch.setattr(
        modelsmod,
        "_fetch_gateway_models",
        lambda timeout_sec=5.0, force_refresh=False, engine="claude", overrides=None: (
            [{"id": "gpt-9-unlisted", "name": "GPT-9"}],
            None,
        ),
    )
    caps = modelsmod.agent_capabilities()
    unknown = next((m for m in caps["availableModels"] if m["id"] == "gpt-9-unlisted"), None)
    assert unknown is not None
    assert unknown["contextWindow"] == 1_000_000


def test_known_window_table_still_wins_over_default() -> None:
    """已知表 / 管理员覆盖优先于兜底值——1M 默认不是「一切都变 1M」。"""
    entry = modelsmod._normalize_model_entry("claude-sonnet-4-5")
    assert entry["context_window"] == 200_000

    platset.set_model_override("claude-sonnet-4-5", context_window=200_000, actor="test")
    assert modelsmod.resolved_context_window("claude-sonnet-4-5") == 200_000


def test_list_models_merges_manual_overrides(monkeypatch) -> None:
    # Simulate a gateway that returns one model, plus one admin-only model.
    monkeypatch.setattr(
        modelsmod,
        "_fetch_gateway_models",
        lambda timeout_sec=5.0, force_refresh=False, engine="claude", overrides=None: (
            [{"id": "gw-model", "name": "GW", "context_window": 64_000}],
            None,
        ),
    )
    platset.set_model_override("manual-model", context_window=1_000_000, manual=True, actor="test")
    platset.set_model_override("gw-model", context_window=200_000, actor="test")

    catalog = modelsmod.list_models()
    ids = {m["id"]: m for m in catalog["models"]}
    assert "manual-model" in ids
    assert ids["manual-model"]["context_window"] == 1_000_000
    assert ids["manual-model"]["override"] is True
    # admin override wins over gateway-reported 64K
    assert ids["gw-model"]["context_window"] == 200_000
    assert ids["gw-model"]["override"] is True
    assert catalog["source"] == "gateway"


def test_subscription_catalog_does_not_inject_gateway_overrides(monkeypatch) -> None:
    monkeypatch.setattr(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_SUBSCRIPTION)
    monkeypatch.setattr(
        engine_auth,
        "subscription_catalog_meta",
        lambda force_refresh=False: {
            "models": [
                {
                    "id": "claude-sonnet-4-5",
                    "name": "Claude Sonnet 4.5",
                    "display_name": "Claude Sonnet 4.5",
                    "context_window": 200_000,
                    "mode": "chat",
                }
            ],
            "default_model": "claude-sonnet-4-5",
            "source": "anthropic",
            "error": None,
        },
    )
    monkeypatch.setattr(engine_auth, "status", lambda engine="claude": type("S", (), {"ready": True, "error": None})())
    platset.set_model_override("deepseek-v4-flash", context_window=1_000_000, actor="test")
    platset.set_model_override("claude-sonnet-4-5", display_name="Sonnet", actor="test")

    catalog = modelsmod.list_models()
    ids = {m["id"]: m for m in catalog["models"]}
    assert "deepseek-v4-flash" not in ids
    assert ids["claude-sonnet-4-5"]["display_name"] == "Sonnet"
    assert catalog["auth_mode"] == engine_auth.MODE_SUBSCRIPTION


def test_gateway_catalog_injects_admin_overrides(monkeypatch) -> None:
    monkeypatch.setattr(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_GATEWAY)
    platset.set_model_override("manual-model", context_window=1_000_000, manual=True, actor="test")
    monkeypatch.setattr(
        modelsmod,
        "_fetch_gateway_models",
        lambda timeout_sec=5.0, force_refresh=False, engine="claude", overrides=None: (
            [{"id": "deepseek-v4-flash", "name": "DS", "context_window": 1_000_000}],
            None,
        ),
    )

    catalog = modelsmod.list_models()
    ids = {m["id"] for m in catalog["models"]}
    assert "deepseek-v4-flash" in ids
    assert "manual-model" in ids
    assert catalog["auth_mode"] == engine_auth.MODE_GATEWAY


def test_engine_auth_set_invalidates_both_catalogs(monkeypatch) -> None:
    events: list[str] = []
    service = AdminService(_FakeStore())  # type: ignore[arg-type]
    service.settings.isolation_gateway_proxy = False
    monkeypatch.setattr(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_SUBSCRIPTION)
    monkeypatch.setattr(engine_auth, "set_mode", lambda mode, engine="claude", actor="admin": mode)
    monkeypatch.setattr(modelsmod, "invalidate_model_catalogs", lambda: events.append("invalidate"))
    monkeypatch.setattr(
        engine_auth,
        "status",
        lambda engine="claude": type(
            "S",
            (),
            {
                "to_public": staticmethod(
                    lambda: {
                        "mode": engine_auth.MODE_GATEWAY,
                        "ready": True,
                        "status": "ok",
                    }
                )
            },
        )(),
    )

    result = service.engine_auth_set(engine_auth.MODE_GATEWAY, engine="claude")

    assert events == ["invalidate"]
    assert result["mode"] == engine_auth.MODE_GATEWAY


def test_sdk_model_string_uses_override_window() -> None:
    # known 1M model stays 1M-suffixed by default
    assert modelsmod.claude_runtime_model_id("deepseek-v4-flash") == "deepseek-v4-flash[1m]"
    # unknown model without override: no suffix
    assert modelsmod.claude_runtime_model_id("custom-model") == "custom-model"

    # admin demotes deepseek to 200K -> suffix must disappear
    platset.set_model_override("deepseek-v4-flash", context_window=200_000, actor="test")
    assert modelsmod.claude_runtime_model_id("deepseek-v4-flash") == "deepseek-v4-flash"

    # admin promotes an unknown model to 1M -> suffix must appear
    platset.set_model_override("custom-model", context_window=1_000_000, actor="test")
    assert modelsmod.claude_runtime_model_id("custom-model") == "custom-model[1m]"


def test_apply_patch_model_overrides() -> None:
    platset.apply_patch(
        {"model_overrides": {"a": {"context_window": 128_000}, "b": {"display_name": "B"}}},
        actor="test",
    )
    ov = platset.model_overrides()
    assert ov["a"] == {"context_window": 128_000}
    assert ov["b"] == {"display_name": "B"}

    platset.apply_patch({"model_overrides": {}}, actor="test")
    assert platset.model_overrides() == {}


def test_custom_efforts_roundtrip_per_engine() -> None:
    """自定义档位按引擎合法集过滤、按档位顺序存；空列表清掉；旧 default_effort 忽略。"""
    platset.set_model_override("gw-flash", efforts=["high", "low"], actor="test")
    assert platset.model_overrides()["gw-flash"] == {"efforts": ["low", "high"]}
    with pytest.raises(ValueError):
        platset.set_model_override("gw-flash", efforts=["ultra"], actor="test")
    platset.set_model_override("gw-flash", efforts=[], display_name="F", actor="test")
    assert platset.model_overrides()["gw-flash"] == {"display_name": "F"}

    # CP 推下来的线格式：Claude 没有 ultra，Codex 有；default_effort 不再生效。
    platset.apply_patch(
        {"model_overrides": {
            "claude": {"m": {"efforts": ["ultra", "max", "low"], "default_effort": "max"}},
            "codex": {"m": {"efforts": ["ultra", "low"]}},
        }},
        actor="test",
    )
    assert platset.model_overrides("claude")["m"] == {"efforts": ["low", "max"]}
    assert platset.model_overrides("codex")["m"] == {"efforts": ["low", "ultra"]}


def test_node_admin_override_set_accepts_efforts(monkeypatch) -> None:
    """节点本地管理 RPC 带 efforts 写入（此前把已删的参数传下去，一调就 TypeError）。"""
    service = AdminService(_FakeStore())  # type: ignore[arg-type]
    monkeypatch.setattr(service, "platform_settings_get", lambda: {})
    out = service.model_override_set({"engine": "claude", "model_id": "gw-flash", "efforts": ["low", "medium"]})
    assert out["model_overrides"]["claude"]["gw-flash"] == {"efforts": ["low", "medium"]}


def test_custom_efforts_win_over_reported_and_probe(monkeypatch) -> None:
    monkeypatch.setattr(
        modelsmod,
        "_fetch_gateway_models",
        lambda timeout_sec=5.0, force_refresh=False, engine="claude", overrides=None: (
            [modelsmod._normalize_model_entry(
                {"id": "gw-opus", "name": "GW Opus", "capabilities": {"efforts": ["low", "high", "max"]}}
            )],
            None,
        ),
    )
    platset.set_effort_probes(
        "claude",
        {"gw-opus": {"efforts": ["low", "high"], "default_effort": "high", "confidence": "high",
                     "probe_version": effort_probe_mod.PROBE_VERSION}},
        actor="test",
    )
    platset.set_model_override("gw-opus", efforts=["low", "medium"], actor="test")
    entry = modelsmod.list_models()["models"][0]
    assert entry["efforts"] == ["low", "medium"]
    # 探测给的默认档 high 不在自定义里，默认档在勾选的档里自动取。
    assert entry["default_effort"] == "medium"
    assert entry["effort_source"] == {"source": "custom"}


def test_cp_overlay_applies_and_reverts_custom_efforts() -> None:
    """控制面展示：存了自定义立刻盖上；节点快照还带着已清掉的自定义时退回基线。"""
    catalog = {"models": [
        {"id": "gw-flash", "efforts": ["low", "medium", "high"], "effort_source": {"source": "heuristic"}},
        {"id": "gw-opus", "efforts": ["high"], "default_effort": "high", "effort_source": {"source": "custom"}},
    ]}
    modelsmod.apply_effort_probe_overlay(
        catalog, {}, engine="claude", overrides={"gw-flash": {"efforts": ["low"]}}
    )
    flash, opus = catalog["models"]
    assert (flash["efforts"], flash["default_effort"], flash["effort_source"]) == (
        ["low"], "low", {"source": "custom"}
    )
    assert opus["efforts"] == ["low", "medium", "high", "xhigh", "max"]
    assert opus["default_effort"] == "high"
    assert opus["effort_source"] == {"source": "heuristic"}


def test_effort_heuristics_and_gateway_capabilities(monkeypatch) -> None:
    # 轻量模型 → 三段；旗舰 → 五段
    assert modelsmod._heuristic_efforts("deepseek-v4-flash") == ["low", "medium", "high"]
    assert modelsmod._heuristic_efforts("claude-opus-4-6") == [
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
    ]
    # 网关 capabilities.efforts（复数数组）被解析
    assert modelsmod._efforts_from_gateway_entry(
        {"id": "m1", "capabilities": {"efforts": ["low", "high"]}}
    ) == ["low", "high"]
    assert modelsmod._efforts_from_gateway_entry(
        {"id": "m1", "capabilities": {"effort_levels": ["high", "max"]}}
    ) == ["high", "max"]
    disabled = {"id": "m1", "capabilities": {"effort": {"supported": False}}}
    assert modelsmod._effective_efforts("claude-opus-4-6", disabled) == []
    assert modelsmod._effort_source("claude-opus-4-6", disabled) == {"source": "reported"}
    # 官方 /v1/models 的 capabilities.effort（单数对象，low/high/... 各带 supported）
    assert modelsmod._efforts_from_gateway_entry(
        {
            "id": "m1",
            "capabilities": {
                "effort": {
                    "supported": True,
                    "low": {"supported": True},
                    "medium": {"supported": True},
                    "high": {"supported": True},
                    "max": {"supported": False},
                    "xhigh": None,
                }
            },
        }
    ) == ["low", "medium", "high"]
    # 非法值过滤 + 去重 + 按引擎过滤（Claude 不收 ultra）
    assert modelsmod._valid_efforts(["low", "bogus", "low", "max"]) == ["low", "max"]
    assert modelsmod._valid_efforts(["low", "ultra"], engine="claude") == ["low"]
    assert modelsmod._valid_efforts(["low", "ultra"], engine="codex") == ["low", "ultra"]

    # _normalize_model_entry：capabilities.efforts 落进条目
    entry = modelsmod._normalize_model_entry(
        {"id": "gw-opus", "name": "GW Opus", "capabilities": {"efforts": ["low", "high", "max"]}}
    )
    assert entry["efforts"] == ["low", "high", "max"]
    assert entry["default_effort"] == "high"
    assert entry["effort_source"]["source"] == "reported"
    # 无能力 → 启发式
    entry = modelsmod._normalize_model_entry({"id": "gw-flash", "name": "GW Flash"})
    assert entry["efforts"] == ["low", "medium", "high"]
    assert entry["effort_source"]["source"] == "heuristic"

    # 优先级：探测 > 网关上报 > 启发式（mock 返回归一化后的真实形状）
    monkeypatch.setattr(
        modelsmod,
        "_fetch_gateway_models",
        lambda timeout_sec=5.0, force_refresh=False, engine="claude", overrides=None: (
            [
                modelsmod._normalize_model_entry(
                    {"id": "gw-flash", "name": "GW Flash", "capabilities": {"efforts": ["low", "medium"]}}
                ),
                modelsmod._normalize_model_entry({"id": "gw-opus", "name": "GW Opus"}),
            ],
            None,
        ),
    )
    catalog = modelsmod.list_models()
    ids = {m["id"]: m for m in catalog["models"]}
    assert ids["gw-flash"]["efforts"] == ["low", "medium"]
    assert ids["gw-opus"]["efforts"] == ["low", "medium", "high", "xhigh", "max"]

    # 探测结果：网关没上报能力时（网关模式常态）由它给出真值。
    monkeypatch.setattr(
        modelsmod,
        "_fetch_gateway_models",
        lambda timeout_sec=5.0, force_refresh=False, engine="claude", overrides=None: (
            [
                modelsmod._normalize_model_entry({"id": "gw-flash", "name": "GW Flash"}),
            ],
            None,
        ),
    )
    catalog = modelsmod.list_models()
    ids = {m["id"]: m for m in catalog["models"]}
    # 无上报、无探测 → 启发式
    assert ids["gw-flash"]["efforts"] == ["low", "medium", "high"]
    assert ids["gw-flash"]["effort_source"]["source"] == "heuristic"

    platset.set_effort_probes(
        "claude",
        {"gw-flash": {"efforts": ["low", "high"], "default_effort": "high", "confidence": "high",
                      "probe_version": effort_probe_mod.PROBE_VERSION}},
        actor="test",
    )
    catalog = modelsmod.list_models()
    ids = {m["id"]: m for m in catalog["models"]}
    assert ids["gw-flash"]["efforts"] == ["low", "high"]
    assert ids["gw-flash"]["default_effort"] == "high"
    assert ids["gw-flash"]["effort_source"]["source"] == "probe"
    assert ids["gw-flash"]["effort_source"]["confidence"] == "high"

    # 目录自身上报排第一：换模式后官方目录的能力必须压过照网关量的探测结果，
    # 否则订阅模式的权威数据会被网关的旧答案盖掉。
    monkeypatch.setattr(
        modelsmod,
        "_fetch_gateway_models",
        lambda timeout_sec=5.0, force_refresh=False, engine="claude", overrides=None: (
            [
                modelsmod._normalize_model_entry(
                    {"id": "gw-flash", "name": "GW Flash", "capabilities": {"effort_levels": ["low", "medium", "high", "max"]}}
                ),
            ],
            None,
        ),
    )
    catalog = modelsmod.list_models()
    ids = {m["id"]: m for m in catalog["models"]}
    assert ids["gw-flash"]["efforts"] == ["low", "medium", "high", "max"]
    assert ids["gw-flash"]["effort_source"]["source"] == "reported"


def test_agent_capabilities_per_model_efforts(monkeypatch) -> None:
    monkeypatch.setattr(
        modelsmod,
        "_fetch_gateway_models",
        lambda timeout_sec=5.0, force_refresh=False, engine="claude", overrides=None: (
            [
                modelsmod._normalize_model_entry(
                    {"id": "gw-opus", "name": "GW Opus", "capabilities": {"efforts": ["low", "high", "max"]}}
                ),
                modelsmod._normalize_model_entry({"id": "gw-flash", "name": "GW Flash"}),
            ],
            None,
        ),
    )
    caps = modelsmod.agent_capabilities()
    by_id = {m["id"]: m for m in caps["availableModels"]}
    assert by_id["gw-opus"]["efforts"] == ["low", "high", "max"]
    assert by_id["gw-opus"]["defaultEffort"] == "high"
    # flash 无能力 → 启发式三段
    assert by_id["gw-flash"]["efforts"] == ["low", "medium", "high"]
    assert by_id["gw-flash"]["defaultEffort"] == "high"
    # 全局 effortLevels 只列实际出现的档位（含 max，无 xhigh）
    level_ids = {e["id"] for e in caps["effortLevels"]}
    assert "max" in level_ids
    assert "xhigh" not in level_ids


def _stub_gateway(monkeypatch, ids=("gw-opus", "gw-flash")) -> None:
    monkeypatch.setattr(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_GATEWAY)
    monkeypatch.setattr(
        modelsmod,
        "_fetch_gateway_models",
        lambda timeout_sec=5.0, force_refresh=False, engine="claude", overrides=None: (
            [modelsmod._normalize_model_entry({"id": mid, "name": mid}, engine) for mid in ids],
            None,
        ),
    )


class _Op:
    """够 allowed_model_ids 用的最小 operator。"""

    def __init__(self, model_group_id=None, op_id="user_alice") -> None:
        self.id = op_id
        self.model_group_id = model_group_id


def test_model_group_filters_client_catalog(monkeypatch) -> None:
    """分组：挂组的人只看得到组里的模型；管理端目录不传 operator，拿全量。"""
    _stub_gateway(monkeypatch)
    platset.apply_patch({"model_groups": {"mgrp_basic": {"claude": ["gw-flash"]}}}, actor="test")

    assert {m["id"] for m in modelsmod.list_models()["models"]} == {"gw-opus", "gw-flash"}
    grouped = modelsmod.list_models(operator=_Op("mgrp_basic"))
    assert {m["id"] for m in grouped["models"]} == {"gw-flash"}
    caps = modelsmod.agent_capabilities(operator=_Op("mgrp_basic"))
    assert {m["id"] for m in caps["availableModels"]} == {"gw-flash"}

    # 没挂组 = 全放行
    assert {m["id"] for m in modelsmod.list_models(operator=_Op(None))["models"]} == {
        "gw-opus",
        "gw-flash",
    }
    # 挂了个还没推下来的组 = 全放行，不能让全员断供
    assert {m["id"] for m in modelsmod.list_models(operator=_Op("mgrp_unknown"))["models"]} == {
        "gw-opus",
        "gw-flash",
    }


def test_model_group_empty_list_means_nothing(monkeypatch) -> None:
    """显式配成空清单的分组是管理员的选择，不是没配。"""
    _stub_gateway(monkeypatch)
    platset.apply_patch({"model_groups": {"mgrp_none": {"claude": []}}}, actor="test")
    assert modelsmod.list_models(operator=_Op("mgrp_none"))["models"] == []


def test_model_group_does_not_touch_alias_routing(monkeypatch) -> None:
    """别名路由 / 辅助模型是平台内部碎活，不跟分组走 —— 否则子代理都起不来。"""
    _stub_gateway(monkeypatch)
    platset.apply_patch({"model_groups": {"mgrp_basic": {"claude": ["gw-flash"]}}}, actor="test")
    assert modelsmod.gateway_model_ids() == ["gw-opus", "gw-flash"]
    assert set(modelsmod.alias_models().values()) == {"gw-opus", "gw-flash"}


def test_model_group_subscription_mode(monkeypatch) -> None:
    """订阅模式走同一条过滤：分组绑的是模型 id，与认证模式无关。"""
    monkeypatch.setattr(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_SUBSCRIPTION)
    monkeypatch.setattr(
        engine_auth,
        "subscription_catalog_meta",
        lambda force_refresh=False: {
            "models": [
                {"id": "claude-opus-4-6", "name": "Opus"},
                {"id": "claude-haiku-4-5", "name": "Haiku"},
            ],
            "source": "subscription",
            "error": None,
        },
    )
    monkeypatch.setattr(
        engine_auth,
        "status",
        lambda engine="claude": type("S", (), {"ready": True, "error": None})(),
    )
    platset.apply_patch({"model_groups": {"mgrp_lite": {"claude": ["claude-haiku-4-5"]}}}, actor="test")
    grouped = modelsmod.list_models(operator=_Op("mgrp_lite"))
    assert {m["id"] for m in grouped["models"]} == {"claude-haiku-4-5"}
    assert {m["id"] for m in modelsmod.list_models()["models"]} == {
        "claude-opus-4-6",
        "claude-haiku-4-5",
    }


def test_default_model_group_catches_ungrouped(monkeypatch) -> None:
    """没挂组的账号落到默认分组；不设默认分组时仍是全放行。"""
    _stub_gateway(monkeypatch)
    platset.apply_patch({"model_groups": {"mgrp_basic": {"claude": ["gw-flash"]}}}, actor="test")

    # 没设默认分组：没挂组 = 全放行
    assert {m["id"] for m in modelsmod.list_models(operator=_Op(None))["models"]} == {
        "gw-opus",
        "gw-flash",
    }

    platset.apply_patch({"default_model_group_id": "mgrp_basic"}, actor="test")
    assert {m["id"] for m in modelsmod.list_models(operator=_Op(None))["models"]} == {"gw-flash"}
    # 账号自己挂的组优先于默认分组
    platset.apply_patch({"model_groups": {
        "mgrp_basic": {"claude": ["gw-flash"]}, "mgrp_full": {"claude": ["gw-opus", "gw-flash"]},
    }}, actor="test")
    assert {m["id"] for m in modelsmod.list_models(operator=_Op("mgrp_full"))["models"]} == {
        "gw-opus",
        "gw-flash",
    }
    # 清掉默认分组后回到全放行
    platset.apply_patch({"default_model_group_id": ""}, actor="test")
    assert {m["id"] for m in modelsmod.list_models(operator=_Op(None))["models"]} == {
        "gw-opus",
        "gw-flash",
    }


# --- model_overrides：属性与派生的 override 线格式 ---


def _mem_store():
    from test_control_plane import sqlite_control_store

    # 不再有登记表可播种：目录里有什么由上游回答，覆盖表按 (engine, model_id) 独立存在。
    return sqlite_control_store()


def test_model_attributes_partial_write_keeps_others() -> None:
    """只发一个字段不该清掉别的覆盖 —— 「设为辅助模型」是最常见的单字段调用。"""
    store = _mem_store()
    store.set_model_attributes("gw-opus", display_name_override="定制名", context_window=200_000)
    store.set_model_attributes("gw-opus", is_oneshot=True)
    assert store.model_override_map()["gw-opus"] == {
        "display_name": "定制名",
        "context_window": 200_000,
        "oneshot": True,
    }


def test_model_oneshot_is_exclusive() -> None:
    store = _mem_store()
    store.set_model_attributes("gw-opus", is_oneshot=True)
    store.set_model_attributes("gw-flash", is_oneshot=True)
    flagged = [mid for mid, ov in store.model_override_map().items() if ov.get("oneshot")]
    assert flagged == ["gw-flash"]


def test_manual_model_is_a_flag_not_a_registry_row() -> None:
    """手工添加的模型靠 is_manual 标记表达，不再落登记表；分组能直接绑它。"""
    store = _mem_store()
    store.set_model_attributes("hand-added", context_window=128_000, is_manual=True)
    assert store.model_override_map()["hand-added"] == {
        "context_window": 128_000,
        "manual": True,
    }
    group = store.create_model_group(name="g")
    # 绑定不校验模型是否存在（目录是上游的事），手工项也一样能绑。
    assert store.set_model_group_models(
        group["id"], {"claude": ["hand-added"]}
    )["model_ids"] == {"claude": ["hand-added"]}


def test_clear_attributes_removes_the_row() -> None:
    """删配置 = 删掉这个模型在该引擎下的整行管理配置（没有登记表要顾）。"""
    store = _mem_store()
    store.set_model_attributes("gw-opus", display_name_override="定制名")
    store.set_model_attributes("hand-added", context_window=128_000, is_manual=True)

    assert store.clear_model_attributes("hand-added") is True
    assert "hand-added" not in store.model_override_map()

    assert store.clear_model_attributes("gw-opus") is True
    assert store.model_override_map() == {}


def test_updating_attributes_never_touches_other_models() -> None:
    """写一个模型的覆盖不碰别的模型（覆盖表就是唯一事实源，没有登记表会被顺带改）。"""
    store = _mem_store()
    store.set_model_attributes("gw-opus", display_name_override="定制名")
    store.set_model_attributes("gw-new", context_window=64_000)
    assert store.model_override_map()["gw-opus"]["display_name"] == "定制名"
    assert "gw-opus" not in {m for m in store.model_override_map() if m == "gw-new"}


def test_legacy_override_import_is_idempotent() -> None:
    """v4→v5 搬迁：从 runtime.config 读旧 JSON 补进表，重复跑不覆盖已有值。"""
    from test_control_plane import sqlite_control_store

    store = sqlite_control_store()
    store.set_platform_setting("runtime.config", {"settings": {"model_overrides": {
        "gw-opus": {"display_name": "旧名", "context_window": 200_000},
        "hand-added": {"context_window": 128_000, "oneshot": True},
    }}})

    store._import_legacy_model_overrides()
    assert store.model_override_map() == {
        "gw-opus": {"display_name": "旧名", "context_window": 200_000},
        "hand-added": {"context_window": 128_000, "oneshot": True},
    }

    # 再跑一次不覆盖：先改掉一个值，搬迁不应把它改回去
    store.set_model_attributes("gw-opus", display_name_override="新名")
    store._import_legacy_model_overrides()
    assert store.model_override_map()["gw-opus"]["display_name"] == "新名"


# --- 引擎维度：两个引擎的覆盖 / 分组互不串味 ---


def test_overrides_are_scoped_per_engine() -> None:
    """同一个 model id 在两个引擎下各存一份覆盖，互不覆盖。

    网关模式下两个引擎探到的是同一份 id 清单，所以这是引擎维度必须存在的理由：
    以前给 Claude 改上下文窗口会连带改掉 Codex 的。
    """
    store = _mem_store()
    store.set_model_attributes("gw-opus", engine="claude", display_name_override="Claude 名", context_window=200_000)
    store.set_model_attributes("gw-opus", engine="codex", display_name_override="Codex 名", context_window=1_000_000)

    assert store.model_override_map(engine="claude")["gw-opus"] == {
        "display_name": "Claude 名",
        "context_window": 200_000,
    }
    assert store.model_override_map(engine="codex")["gw-opus"] == {
        "display_name": "Codex 名",
        "context_window": 1_000_000,
    }


def test_oneshot_is_exclusive_per_engine() -> None:
    """辅助模型每个引擎各一个，Claude 换辅助模型不该把 Codex 的顶掉。"""
    store = _mem_store()
    store.set_model_attributes("gw-opus", engine="claude", is_oneshot=True)
    store.set_model_attributes("gw-flash", engine="codex", is_oneshot=True)
    store.set_model_attributes("gw-mini", engine="codex", is_oneshot=True)

    claude_flagged = [mid for mid, ov in store.model_override_map(engine="claude").items() if ov.get("oneshot")]
    codex_flagged = [mid for mid, ov in store.model_override_map(engine="codex").items() if ov.get("oneshot")]
    assert claude_flagged == ["gw-opus"]
    assert codex_flagged == ["gw-mini"]


def test_clearing_one_engine_keeps_the_other() -> None:
    """清掉一个引擎的覆盖，另一个引擎那份不动。"""
    store = _mem_store()
    store.set_model_attributes("hand-added", engine="claude", context_window=128_000, is_manual=True)
    store.set_model_attributes("hand-added", engine="codex", context_window=200_000, is_manual=True)

    assert store.clear_model_attributes("hand-added", engine="claude") is True
    assert store.model_override_map(engine="claude") == {}
    assert store.model_override_map(engine="codex")["hand-added"]["context_window"] == 200_000
    # Codex 那份还在（手工标记也在）
    assert store.model_override_map(engine="codex")["hand-added"]["manual"] is True

    assert store.clear_model_attributes("hand-added", engine="codex") is True
    assert store.model_override_map(engine="codex") == {}


def test_list_models_does_not_mix_engine_overrides(monkeypatch) -> None:
    """目录侧：给 Claude 配的覆盖不能漏进 Codex 目录，反之亦然。"""
    _stub_gateway(monkeypatch, ids=("gw-opus", "gw-flash"))
    platset.apply_patch(
        {"model_overrides": {"claude": {"gw-opus": {"context_window": 200_000}}}},
        actor="test",
    )
    claude = {m["id"]: m for m in modelsmod.list_models(engine="claude")["models"]}
    codex = {m["id"]: m for m in modelsmod.list_models(engine="codex")["models"]}
    assert claude["gw-opus"]["context_window"] == 200_000
    assert claude["gw-opus"]["override"] is True
    # Codex 目录没被写进 Claude 那份覆盖
    assert codex["gw-opus"].get("override") is not True


def test_manual_model_injection_is_per_engine(monkeypatch) -> None:
    """手工添加的模型只进它所属引擎的目录。"""
    _stub_gateway(monkeypatch, ids=("gw-opus",))
    platset.apply_patch(
        {"model_overrides": {"codex": {"hand-codex": {"context_window": 128_000, "manual": True}}}},
        actor="test",
    )
    codex_ids = {m["id"] for m in modelsmod.list_models(engine="codex")["models"]}
    claude_ids = {m["id"] for m in modelsmod.list_models(engine="claude")["models"]}
    assert "hand-codex" in codex_ids
    assert "hand-codex" not in claude_ids


def test_non_manual_override_does_not_inject_model(monkeypatch) -> None:
    """只有 manual 标记才把模型拉进目录；普通覆盖不注入（否则下架模型会被救回来）。"""
    _stub_gateway(monkeypatch, ids=("gw-opus",))
    platset.apply_patch(
        {"model_overrides": {"claude": {"ghost-model": {"context_window": 200_000}}}},
        actor="test",
    )
    ids = {m["id"] for m in modelsmod.list_models(engine="claude")["models"]}
    assert "ghost-model" not in ids
    assert ids == {"gw-opus"}


def test_group_filter_is_per_engine(monkeypatch) -> None:
    """分组绑定按引擎生效：同一个模型可以只给 Codex 放行。"""
    _stub_gateway(monkeypatch, ids=("gw-opus", "gw-flash"))
    platset.apply_patch(
        {"model_groups": {"mgrp_codex_only": {"codex": ["gw-flash"]}}},
        actor="test",
    )
    op = _Op("mgrp_codex_only")
    assert {m["id"] for m in modelsmod.list_models(operator=op, engine="codex")["models"]} == {"gw-flash"}
    # Claude 侧这个分组是空清单 = 该引擎下没有模型可用
    assert modelsmod.list_models(operator=op, engine="claude")["models"] == []


def test_legacy_flat_override_payload_is_read_as_claude() -> None:
    """旧格式（不分引擎的扁平字典）按 claude 读，不能报错或丢数据。"""
    from awb_common.admin import platform_settings as ps

    ps._write(ps.KEY_MODEL_OVERRIDES, {"lite-a": {"context_window": 128_000}}, actor="test")
    assert ps.model_overrides("claude") == {"lite-a": {"context_window": 128_000}}
    assert ps.model_overrides("codex") == {}


def test_legacy_flat_group_rows_are_upgraded_at_startup() -> None:
    """旧格式分组（{gid: [id]}）在节点启动迁移时补成两个引擎都有。

    旧格式时期两套目录共享同一份 id 清单与同一套分组，所以补成两个引擎等价于升级前的语义。
    """
    from awb_common.admin import platform_settings as ps

    ps._write(ps.KEY_MODEL_GROUPS, {"mgrp_x": ["gw-opus"]}, actor="test")
    assert ps.migrate_stored_rows() == [ps.KEY_MODEL_GROUPS]
    groups = ps.model_groups()
    assert groups["mgrp_x"]["claude"] == ["gw-opus"]
    assert groups["mgrp_x"]["codex"] == ["gw-opus"]


def test_effort_probe_overlay_fills_stale_catalog() -> None:
    """控制面展示时用自己持有的探测结果覆盖节点目录（探测后即时生效、不被旧快照锁死）。

    节点目录是探测前构建的（``heuristic``）；控制面已探到档位。覆盖后该条目应变成
    ``probe`` 且带真实档位——这正是管理端「点探测没生效」那个 bug 的修法。

    ``probes`` 由调用方（CP）传入自己那份 runtime.config 结果，**不能**让 overlay 去读
    ``models.effort_probes``——那个键只有节点有，控制面上是空的。
    """
    probes = {
        "gw-flash": {"efforts": ["low", "high"], "default_effort": "high", "confidence": "high",
                     "method": "self_report", "protocol": "responses",
                     "native_protocol": "responses", "native_effort_effective": True},
    }
    catalog = {
        "engine": "codex",
        "source": "gateway",
        "models": [
            {"id": "gw-flash", "name": "GW Flash",
             "efforts": ["low", "medium", "high"], "default_effort": "high",
             "effort_source": {"source": "heuristic"}},
            {"id": "gw-opus", "name": "GW Opus",
             "efforts": ["low", "medium", "high"], "default_effort": "high",
             "effort_source": {"source": "heuristic"}},
        ],
    }
    modelsmod.apply_effort_probe_overlay(catalog, probes, engine="codex")
    ids = {m["id"]: m for m in catalog["models"]}
    assert ids["gw-flash"]["efforts"] == ["low", "high"]
    assert ids["gw-flash"]["effort_source"]["source"] == "probe"
    assert ids["gw-flash"]["effort_source"]["native_effort_effective"] is True
    # 没探到的条目保持原样。
    assert ids["gw-opus"]["effort_source"]["source"] == "heuristic"


def test_effort_probe_overlay_carries_baseline_and_rejected() -> None:
    """overlay 必须把「基线 / 被拒档」带到管理端，否则看不出档位是怎么减出来的。"""
    probes = {
        "gw-flash": {
            "efforts": ["low", "medium", "high"], "default_effort": "high",
            "confidence": "high", "method": "subtract", "protocol": "messages",
            "native_protocol": "messages", "native_effort_effective": True,
            "baseline_efforts": ["low", "medium", "high", "xhigh", "max"],
            "baseline_source": "heuristic", "rejected": ["xhigh", "max"],
        },
    }
    catalog = {
        "engine": "claude",
        "source": "gateway",
        "models": [
            {"id": "gw-flash", "name": "GW Flash", "efforts": ["low", "medium", "high"],
             "default_effort": "high", "effort_source": {"source": "heuristic"}},
        ],
    }
    modelsmod.apply_effort_probe_overlay(catalog, probes, engine="claude")
    source = catalog["models"][0]["effort_source"]
    assert source["baseline_efforts"] == ["low", "medium", "high", "xhigh", "max"]
    assert source["baseline_source"] == "heuristic"
    assert source["rejected"] == ["xhigh", "max"]


def test_effort_probe_overlay_does_not_override_reported() -> None:
    """订阅模式官方目录上报（reported）是权威，照网关量的探测不能盖掉它。"""
    probes = {"opus": {"efforts": ["low", "high"], "default_effort": "high", "confidence": "high"}}
    catalog = {
        "engine": "claude",
        "source": "anthropic",
        "models": [
            {"id": "opus", "name": "Opus",
             "efforts": ["low", "medium", "high", "xhigh", "max"], "default_effort": "high",
             "effort_source": {"source": "reported"}},
        ],
    }
    modelsmod.apply_effort_probe_overlay(catalog, probes, engine="claude")
    entry = catalog["models"][0]
    assert entry["effort_source"]["source"] == "reported"
    assert entry["efforts"] == ["low", "medium", "high", "xhigh", "max"]


def test_cp_custom_efforts_validated_and_pushed() -> None:
    """控制面：自定义档位校验引擎合法集、按顺序入表，并随 override 线格式下发。"""
    from awb_cp.service import ControlPlaneError, _custom_efforts

    assert _custom_efforts(["max", "low"], "claude") == ["low", "max"]
    assert _custom_efforts([], "claude") is None
    assert _custom_efforts(["ultra"], "codex") == ["ultra"]
    with pytest.raises(ControlPlaneError):
        _custom_efforts(["ultra"], "claude")

    store = _mem_store()
    store.set_model_attributes("gw-opus", custom_efforts=["low", "max"])
    assert store.model_override_map()["gw-opus"] == {"efforts": ["low", "max"]}
    store.set_model_attributes("gw-opus", custom_efforts=None, display_name_override="O")
    assert store.model_override_map()["gw-opus"] == {"display_name": "O"}


def test_cp_schema_upgrade_adds_custom_efforts_column() -> None:
    """v11 → v12：老库补上 custom_efforts 列（SQLite 走同一条启动迁移）。"""
    from sqlalchemy import create_engine, inspect, text
    from awb_cp.control_store import ControlStore, SCHEMA_VERSION

    engine = create_engine("sqlite://", future=True)
    ControlStore(engine=engine)
    with engine.begin() as conn:
        conn.execute(text("ALTER TABLE model_overrides DROP COLUMN custom_efforts"))
        conn.execute(text("UPDATE schema_meta SET version = 11 WHERE component = 'control-plane'"))

    store = ControlStore(engine=engine)
    columns = {col["name"] for col in inspect(engine).get_columns("model_overrides")}
    assert "custom_efforts" in columns
    with engine.connect() as conn:
        assert conn.scalar(text("SELECT version FROM schema_meta")) == SCHEMA_VERSION == 14
    store.set_model_attributes("m", custom_efforts=["low"])
    assert store.model_override_map() == {"m": {"efforts": ["low"]}}
