"""Unit tests for the per-operator 5h token quota (token_quota.py)."""

from __future__ import annotations

import asyncio
import json
import os
import time
from dataclasses import replace
from datetime import datetime, timedelta
from types import SimpleNamespace
from typing import Any

import pytest

from awb_common.admin import platform_settings as platset
from awb_common.engine import codex_auth
from awb_common.quota import token as token_quota
from awb_node.session.ccmgr import _TOKEN_GATED_METHODS
from awb_common.store.types import Operator


@pytest.fixture(autouse=True)
def _clean_settings_state():
    """全局默认值走 DB/env，测试之间必须互不污染。"""
    env_bak = os.environ.get("AWB_TOKEN_QUOTA_5H")
    os.environ.pop("AWB_TOKEN_QUOTA_5H", None)
    platset.configure(store=None, settings=None)
    codex_auth.clear_usage_cache()
    yield
    platset.configure(store=None, settings=None)
    codex_auth.clear_usage_cache()
    if env_bak is None:
        os.environ.pop("AWB_TOKEN_QUOTA_5H", None)
    else:
        os.environ["AWB_TOKEN_QUOTA_5H"] = env_bak


def _op(
    *, op_id: str = "op_1", name: str = "alice", token_quota_5h: int | None = None, kind: str = "human"
) -> Operator:
    return Operator(
        id=op_id,
        name=name,
        display_name=name.title(),
        personal_root=f"/tmp/{op_id}",
        created_at="2026-01-01T00:00:00+08:00",
        token_quota_5h=token_quota_5h,
        kind=kind,
    )


class _FakeStore:
    """只实现额度判定要用的那一个窗口 SUM（桶冷加载时调用）。"""

    def __init__(self, used: int) -> None:
        self.used = used
        self.calls: list[tuple[str, str]] = []

    def token_usage_since(self, operator_id: str, since_iso: str) -> int:
        self.calls.append((operator_id, since_iso))
        return self.used


class _FakeSettingStore:
    """platset.configure() 用的 platform_settings 假库：字典直存，读写都计数。

    桶状态的读写走 platform_settings 的 set/get（A3 设计），这里让读写都能
    在内存里成立，同时把 SQL 往返次数暴露给断言。
    """

    def __init__(self) -> None:
        self.values: dict[str, Any] = {}
        self.set_calls = 0
        self.get_calls = 0

    def set_platform_setting(self, key: str, value: Any, updated_by: str | None = None) -> None:
        self.set_calls += 1
        self.values[key] = value

    def get_platform_setting(self, key: str) -> Any | None:
        self.get_calls += 1
        return self.values.get(key)


@pytest.fixture(autouse=True)
def _bucket_isolation(monkeypatch):
    monkeypatch.setattr(token_quota.time, "time", lambda: datetime.fromisoformat("2026-11-17T11:00:00+08:00").timestamp())
    """桶的进程内缓存与 DB 状态在用例之间必须互不污染。"""
    from awb_common.quota import token as token_mod

    with token_mod._BUCKET_LOCK:
        token_mod._BUCKETS.clear()
    yield
    with token_mod._BUCKET_LOCK:
        token_mod._BUCKETS.clear()


def _snapshot(resets_in_sec: float) -> dict[str, Any]:
    return {
        "available": True,
        "fiveHour": {"utilization": 10.0, "resetsAt": int(time.time() + resets_in_sec)},
    }


# --- 上限解析 ------------------------------------------------------------- #


def test_no_limit_configured_is_unlimited() -> None:
    assert token_quota.resolved_limit(_op()) is None


def test_personal_override_wins_over_global() -> None:
    os.environ["AWB_TOKEN_QUOTA_5H"] = "1000"
    assert token_quota.resolved_limit(_op(token_quota_5h=50)) == 50


def test_personal_zero_means_unlimited_even_when_global_set() -> None:
    os.environ["AWB_TOKEN_QUOTA_5H"] = "1000"
    assert token_quota.resolved_limit(_op(token_quota_5h=0)) is None


def test_falls_back_to_global_default() -> None:
    os.environ["AWB_TOKEN_QUOTA_5H"] = "1000"
    assert token_quota.resolved_limit(_op()) == 1000


def test_employee_has_no_quota_of_its_own() -> None:
    """数字员工的用量记在叫它干活的人头上，它自己不限额：全局默认值、账号上残留的旧上限都不管。"""
    os.environ["AWB_TOKEN_QUOTA_5H"] = "1000"
    assert token_quota.resolved_limit(_op(kind="ai")) is None
    assert token_quota.resolved_limit(_op(kind="ai", token_quota_5h=50)) is None
    assert token_quota.resolved_limit(_op()) == 1000


# --- 窗口 ----------------------------------------------------------------- #

# 固定时刻表：首次使用和读取状态都落在管理员统一配置的当前档。

_iso = token_quota._iso


def test_first_use_uses_global_window() -> None:
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    token_quota.ensure_can_send(op, _FakeStore(0))
    got = token_quota.status(op, _FakeStore(0))
    assert got["windowStart"] == "2026-11-17T09:00:00+08:00"
    assert got["resetsAt"] == int(datetime.fromisoformat("2026-11-17T14:00:00+08:00").timestamp())
    assert got["used"] == 0 and got["limit"] == 1000


def test_unused_account_reports_fixed_window_and_loads_usage_once() -> None:
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    store = _FakeStore(777)
    for _ in range(3):
        got = token_quota.status(op, store)
        assert got["windowStart"] == "2026-11-17T09:00:00+08:00"
        assert got["used"] == 777
    assert len(store.calls) == 1


def test_usage_inside_window_accumulates_into_one_bucket() -> None:
    """窗口内多次使用都记进同一档，累计到上限就拒。"""
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    store = _FakeStore(0)
    token_quota.ensure_can_send(op, store)
    start = token_quota.status(op, store)["windowStart"]
    resets_at = token_quota.status(op, store)["resetsAt"]

    for _ in range(3):
        token_quota.record(op, tokens=300)
        token_quota.ensure_can_send(op, store)  # 每次都在同一档
    got = token_quota.status(op, store)
    assert got["used"] == 900
    assert got["windowStart"] == start and got["resetsAt"] == resets_at
    token_quota.record(op, tokens=200)
    with pytest.raises(token_quota.TokenQuotaError):
        token_quota.ensure_can_send(op, store)


def test_idle_past_expiry_reports_current_fixed_window(monkeypatch) -> None:
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    store = _FakeStore(0)
    token_quota.ensure_can_send(op, store)
    token_quota.record(op, tokens=1000)
    monkeypatch.setattr(token_quota.time, "time", lambda: datetime.fromisoformat("2026-11-18T06:00:00+08:00").timestamp())
    got = token_quota.status(op, store)
    assert got["windowStart"] == "2026-11-18T05:00:00+08:00"
    assert got["resetsAt"] == int(datetime.fromisoformat("2026-11-18T09:00:00+08:00").timestamp())
    assert got["used"] == 0


def test_next_use_after_expiry_starts_a_fresh_window() -> None:
    """窗口过期后的下一次使用从那一刻重开 5 小时，旧档用量不带过来。"""
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    store = _FakeStore(0)
    token_quota.ensure_can_send(op, store)
    token_quota.record(op, tokens=999)

    from awb_common.quota.token import _BUCKET_LOCK, _BUCKETS, _Bucket

    stale = _Bucket(window_start=_iso(time.time() - token_quota.WINDOW_SEC - 60), used=999, limit_ref=1000)
    platset._write(token_quota.bucket_key(op.id), dict(stale.__dict__), actor="test")
    with _BUCKET_LOCK:
        _BUCKETS[op.id] = stale

    token_quota.ensure_can_send(op, store)  # 旧档过期，放行并开新档
    got = token_quota.status(op, store)
    assert got["used"] == 0 and got["resetsAt"] is not None


def test_window_survives_restart() -> None:
    """桶落 platform_settings：节点重启后（进程内缓存清空）沿用同一档，起点不漂。"""
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    store = _FakeStore(0)
    token_quota.ensure_can_send(op, store)
    token_quota.record(op, tokens=400)
    before = token_quota.status(op, store)

    from awb_common.quota.token import _BUCKET_LOCK, _BUCKETS

    with _BUCKET_LOCK:
        _BUCKETS.clear()

    after = token_quota.status(op, store)
    assert after["windowStart"] == before["windowStart"]
    assert after["resetsAt"] == before["resetsAt"]
    assert after["used"] == 400


def test_record_outside_any_window_is_dropped_not_recreated() -> None:
    """记账不建窗：没有记账桶（这一轮没走发送闸）时增量丢弃，不凭空开一档。"""
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    store = _FakeStore(0)
    token_quota.record(op, tokens=500)
    assert token_quota._read_bucket(op.id, time.time()) is None
    assert store.calls == []


def test_record_after_expiry_does_not_open_the_next_window() -> None:
    """跑过窗口边界的那一轮不顶上新区：过期后记账直接丢弃。"""
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    store = _FakeStore(0)
    token_quota.ensure_can_send(op, store)

    from awb_common.quota.token import _BUCKET_LOCK, _BUCKETS, _Bucket

    stale = _Bucket(window_start=_iso(time.time() - token_quota.WINDOW_SEC - 60), used=100, limit_ref=1000)
    platset._write(token_quota.bucket_key(op.id), dict(stale.__dict__), actor="test")
    with _BUCKET_LOCK:
        _BUCKETS[op.id] = stale
    token_quota.record(op, tokens=10_000)
    assert token_quota._read_bucket(op.id, time.time()) is None


# 平台窗口独立于订阅余量。


def test_subscription_snapshots_do_not_control_personal_window() -> None:
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    _cache_codex_usage(3600)
    got = token_quota.status(op, _FakeStore(500))
    assert got["windowStart"] == "2026-11-17T09:00:00+08:00"
    assert got["resetsAt"] == int(datetime.fromisoformat("2026-11-17T14:00:00+08:00").timestamp())


@pytest.mark.parametrize("at,start,end", [
    ("2026-11-17T08:59:59+08:00", "2026-11-17T05:00:00+08:00", "2026-11-17T09:00:00+08:00"),
    ("2026-11-17T09:00:00+08:00", "2026-11-17T09:00:00+08:00", "2026-11-17T14:00:00+08:00"),
    ("2026-11-17T14:00:00+08:00", "2026-11-17T14:00:00+08:00", "2026-11-17T19:00:00+08:00"),
    ("2026-11-17T23:59:59+08:00", "2026-11-17T19:00:00+08:00", "2026-11-18T00:00:00+08:00"),
    ("2026-11-18T00:00:00+08:00", "2026-11-18T00:00:00+08:00", "2026-11-18T05:00:00+08:00"),
    ("2026-11-18T05:00:00+08:00", "2026-11-18T05:00:00+08:00", "2026-11-18T09:00:00+08:00"),
])
def test_schedule_boundaries(at, start, end, monkeypatch) -> None:
    platset.configure(store=_FakeSettingStore(), settings=None)
    monkeypatch.setattr(token_quota.time, "time", lambda: datetime.fromisoformat(at).timestamp())
    got = token_quota.status(_op(token_quota_5h=1000), _FakeStore(25))
    assert got["windowStart"] == start
    assert got["resetsAt"] == int(datetime.fromisoformat(end).timestamp())
    assert got["used"] == 25


def test_same_bucket_shared_by_both_engines() -> None:
    """两个引擎烧同一份预算：一个引擎记的用量，另一个引擎的判定也看得见。"""
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    store = _FakeStore(0)
    token_quota.ensure_can_send(op, store)  # Claude 侧发消息开窗
    token_quota.record(op, tokens=1000)
    # Codex 侧下一次判定（同一个 operator 同一个桶）立刻被拒。
    with pytest.raises(token_quota.TokenQuotaError):
        token_quota.ensure_can_send(op, store)


def test_account_pool_uses_global_fixed_window() -> None:
    """账号池同样使用管理员统一时刻表。"""
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    store = _FakeStore(0)
    token_quota.ensure_can_send(op, store)
    got = token_quota.status(op, store)
    assert got["windowStart"] is not None and got["resetsAt"] is not None


def test_window_ignores_reset_time_outside_the_window() -> None:
    """订阅重置点不影响平台固定窗口。"""
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    store = _FakeStore(0)
    token_quota.ensure_can_send(op, store)
    got = token_quota.status(op, store)
    assert got["resetsAt"] is not None
    assert got["resetsAt"] < time.time() + token_quota.WINDOW_SEC + 60


def _cache_codex_usage(resets_in_sec: float, *, window_sec: int = 18000) -> int:
    """往 Codex 订阅余量缓存里塞一份 rateLimits，返回主窗口的重置时刻。"""
    resets_at = int(time.time() + resets_in_sec)
    codex_auth._store_usage(
        {
            "rateLimits": {
                "primary": {"usedPercent": 12, "windowDurationMins": window_sec // 60, "resetsAt": resets_at},
                "secondary": {"usedPercent": 3, "windowDurationMins": 10080, "resetsAt": resets_at + 86400},
            }
        }
    )
    return resets_at


def test_schedule_change_recounts_usage_without_erasing_history() -> None:
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    store = _FakeStore(500)
    token_quota.ensure_can_send(op, store)
    platset.apply_patch({"token_quota_day_start": "10:30", "token_quota_timezone": "UTC"})
    store.used = 200
    got = token_quota.status(op, store)
    assert got["windowStart"] == "2026-11-17T09:30:00+08:00"
    assert got["used"] == 200
    assert len(store.calls) == 2


def test_different_users_share_reset_time_but_not_usage() -> None:
    platset.configure(store=_FakeSettingStore(), settings=None)
    a = token_quota.status(_op(op_id="a", token_quota_5h=1000), _FakeStore(100))
    b = token_quota.status(_op(op_id="b", token_quota_5h=2000), _FakeStore(800))
    assert a["windowStart"] == b["windowStart"] and a["resetsAt"] == b["resetsAt"]
    assert (a["used"], b["used"], a["limit"], b["limit"]) == (100, 800, 1000, 2000)


def test_upgrade_rebuilds_activity_bucket_from_actual_fixed_window_usage() -> None:
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    old = token_quota._Bucket(window_start=_iso(time.time() - 600), used=900, limit_ref=1000)
    token_quota._save_bucket(op.id, old)
    store = _FakeStore(950)
    got = token_quota.status(op, store)
    assert got["used"] == 950
    assert store.calls == [(op.id, "2026-11-17T09:00:00+08:00")]


def test_window_ignores_codex_window_that_is_not_5h() -> None:
    _cache_codex_usage(3600, window_sec=7 * 86400)
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    store = _FakeStore(0)
    token_quota.ensure_can_send(op, store)
    # 上游七天窗口不改变平台时刻表。
    got = token_quota.status(op, store)
    assert got["resetsAt"] is not None and got["resetsAt"] < time.time() + token_quota.WINDOW_SEC + 60


def test_codex_mode_switch_drops_cached_window(monkeypatch: pytest.MonkeyPatch) -> None:
    from awb_common.engine import ENGINE_CODEX, engine_auth

    class _ModeStore:
        def __init__(self) -> None:
            self.rows: dict[str, Any] = {}

        def get_platform_setting(self, key: str) -> Any:
            return self.rows.get(key)

        def set_platform_setting(self, key: str, value: Any, *, updated_by: str | None = None) -> None:
            self.rows[key] = value

    _cache_codex_usage(3600)
    monkeypatch.setattr(engine_auth, "_store", _ModeStore())
    engine_auth.set_mode("gateway", engine=ENGINE_CODEX)
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    got = token_quota.status(op, _FakeStore(0))
    # 切换认证模式后，平台仍使用同一固定时刻表。
    assert got["resetsAt"] == token_quota._fixed_window(time.time())[1]



# --- 拦截 ----------------------------------------------------------------- #


def test_under_limit_passes() -> None:
    platset.configure(store=_FakeSettingStore(), settings=None)
    store = _FakeStore(999)
    token_quota.ensure_can_send(_op(token_quota_5h=1000), store)


def test_at_limit_is_rejected() -> None:
    platset.configure(store=_FakeSettingStore(), settings=None)
    with pytest.raises(token_quota.TokenQuotaError) as err:
        token_quota.ensure_can_send(_op(token_quota_5h=1000), _FakeStore(1000))
    assert err.value.code == "token_quota_exceeded"
    # 用户看得懂：带用量、上限，不是一个裸错误码。
    assert "1,000" in err.value.message


def test_冷加载只做一次窗口SUM_稳态零SQL() -> None:
    """A3 mutation 判据：多次 send 只初始化一次 DB。

    旧实现每次 send 都 SUM（quota/token.py 的 token_usage_since 直打 MySQL）；
    新机制下只有首次判定冷加载做一次 SUM，之后稳态判定读内存桶，零 SQL。
    """
    settings_store = _FakeSettingStore()
    platset.configure(store=settings_store, settings=None)
    store = _FakeStore(500)
    op = _op(token_quota_5h=1000)

    token_quota.ensure_can_send(op, store)
    first_calls = list(store.calls)
    assert len(first_calls) == 1

    for _ in range(5):
        token_quota.ensure_can_send(op, store)
    assert store.calls == first_calls, "稳态判定不得再碰窗口 SUM"

    # 桶状态落了库（重启后冷加载有据可依），且只写一次。
    assert settings_store.set_calls == 1
    raw = settings_store.values[token_quota.bucket_key("op_1")]
    assert raw["value"]["used"] == 500
    assert raw["value"]["limit_ref"] == 1000


def test_record后桶用量并入_下一判定即拒绝() -> None:
    """A3 mutation 判据：提交后下一 send 即拒绝。

    旧实现里用量要等下一次 SUM 才可见；新机制下 record() 把增量并入桶，
    下一判定直接读内存就拒——不再有任何 SQL。"""
    settings_store = _FakeSettingStore()
    platset.configure(store=settings_store, settings=None)
    store = _FakeStore(0)
    op = _op(token_quota_5h=1000)

    token_quota.ensure_can_send(op, store)  # 冷加载 used=0
    token_quota.record(op, tokens=1000)

    sum_calls = list(store.calls)
    with pytest.raises(token_quota.TokenQuotaError) as err:
        token_quota.ensure_can_send(op, store)
    assert err.value.code == "token_quota_exceeded"
    # record 之后判定的拒绝路径没有再做窗口 SUM。
    assert store.calls == sum_calls


def test_窗口过期后重新开档并重新SUM() -> None:
    """旧桶过期：按当前固定窗口重新 SUM 一次。"""
    settings_store = _FakeSettingStore()
    platset.configure(store=settings_store, settings=None)
    op = _op(token_quota_5h=1000)

    store_old = _FakeStore(999)
    token_quota.ensure_can_send(op, store_old)  # 旧窗口：used=999，未超，桶建立
    assert len(store_old.calls) == 1

    from awb_common.quota.token import _BUCKET_LOCK, _BUCKETS, _Bucket, _load_bucket

    stale = _Bucket(window_start=_iso(time.time() - token_quota.WINDOW_SEC - 60), used=1000, limit_ref=1000)
    platset._write(token_quota.bucket_key(op.id), dict(stale.__dict__), actor="test")
    with _BUCKET_LOCK:
        _BUCKETS[op.id] = stale
    assert _load_bucket(op.id) == stale

    store_new = _FakeStore(42)
    token_quota.ensure_can_send(op, store_new)  # 应当放行：新窗口只用了 42
    assert len(store_new.calls) == 1, "过期后对新窗口重新 SUM 一次"
    rebuilt = _load_bucket(op.id)
    assert rebuilt is not None and rebuilt.used == 42
    assert rebuilt.window_start != stale.window_start


def test_unlimited_operator_never_queries_usage() -> None:
    store = _FakeStore(10**12)
    token_quota.ensure_can_send(_op(), store)
    assert store.calls == []


def test_status_reports_percent_and_window() -> None:
    platset.configure(store=_FakeSettingStore(), settings=None)
    got = token_quota.status(_op(token_quota_5h=200), _FakeStore(50))
    assert got["limit"] == 200
    assert got["used"] == 50
    assert got["utilization"] == 25.0
    assert got["resetsAt"] == token_quota._fixed_window(time.time())[1]
    assert got["exceeded"] is False


# --- 管理端额度总表 ------------------------------------------------------- #


def test_list_operator_quotas_reads_each_operators_own_window() -> None:
    """管理端总表：三种上限来源各自算对，有上限账号共用时间。"""
    from awb_common.admin.admin_service import AdminService

    os.environ["AWB_TOKEN_QUOTA_5H"] = "1000"

    class _BulkStore:
        def list_operators(self) -> list[Operator]:
            return [
                _op(),  # 跟随默认 1000
                _op(op_id="op_2", name="bob", token_quota_5h=200),  # 自定义
                _op(op_id="op_3", name="carol", token_quota_5h=0),  # 不限
            ]

        def token_usage_since(self, operator_id: str, since_iso: str) -> int:
            return {"op_1": 500, "op_3": 10**9}.get(operator_id, 0)

    platset.configure(store=_FakeSettingStore(), settings=None)
    admin = AdminService.__new__(AdminService)
    admin.store = _BulkStore()  # type: ignore[assignment]
    result = admin.list_operator_quotas()

    assert "resets_at" not in result, "接口仍按行返回重置点"
    assert result["default_limit"] == 1000
    rows = {row["name"]: row for row in result["operators"]}
    assert rows["alice"]["token_quota_limit"] == 1000
    assert rows["bob"]["token_quota_limit"] == 200
    assert rows["carol"]["token_quota_limit"] is None
    assert rows["carol"]["token_quota_used_percent"] is None
    assert rows["alice"]["token_quota_used"] == 500
    assert rows["bob"]["token_quota_used"] == 0
    assert rows["alice"]["token_quota_window_start"] == rows["bob"]["token_quota_window_start"] == "2026-11-17T09:00:00+08:00"
    assert rows["carol"]["token_quota_window_start"] is None


# --- 桥上的闸 ------------------------------------------------------------- #


def test_only_token_burning_methods_are_gated() -> None:
    """审批回包 / 中断 / 取上下文用量不该被额度拦住。"""
    assert set(_TOKEN_GATED_METHODS) == {"query/start", "query/send"}


@pytest.mark.skipif(
    not hasattr(asyncio, "open_unix_connection"),
    reason="cc-mgr 桥只跑在 unix socket 上；Windows 开发机没有这个 API",
)
def test_bridge_rejects_gated_request_and_passes_the_rest() -> None:
    from awb_node.session import ccmgr

    forwarded: list[bytes] = []
    sent_back: list[bytes] = []

    class _Writer:
        def write(self, data: bytes) -> None:
            forwarded.append(data)

        async def drain(self) -> None:
            return None

        def close(self) -> None:
            return None

        async def wait_closed(self) -> None:
            return None

    class _Reader:
        async def read(self, _n: int) -> bytes:
            return b""

    class _WebSocket:
        def __init__(self, lines: list[bytes]) -> None:
            self._lines = list(lines)

        async def accept(self) -> None:
            return None

        async def receive(self) -> dict[str, Any]:
            if self._lines:
                return {"type": "websocket.receive", "bytes": self._lines.pop(0)}
            return {"type": "websocket.disconnect"}

        async def send_bytes(self, data: bytes) -> None:
            sent_back.append(data)

        async def close(self) -> None:
            return None

    lines = [
        json.dumps({"type": "request", "id": 1, "method": "query/send", "params": {}}).encode()
        + b"\n",
        json.dumps({"type": "request", "id": 2, "method": "query/interrupt", "params": {}}).encode()
        + b"\n",
    ]
    host = ccmgr.CcMgrHost.__new__(ccmgr.CcMgrHost)
    host.ensure_daemon = lambda _op, **_kw: "/tmp/fake.sock"  # type: ignore[method-assign]

    async def fake_open_unix_connection(_path: str):
        return _Reader(), _Writer()

    async def gate() -> str:
        return "额度用完了"

    original = asyncio.open_unix_connection
    asyncio.open_unix_connection = fake_open_unix_connection  # type: ignore[assignment]
    try:
        asyncio.run(host.bridge_websocket(_WebSocket(lines), _op(), send_gate=gate))
    finally:
        asyncio.open_unix_connection = original  # type: ignore[assignment]

    # 被拦的那条没有转发给 daemon，客户端收到 protocol.ts 的 RpcResponse 形状。
    assert forwarded == [lines[1]]
    assert len(sent_back) == 1
    error = json.loads(sent_back[0])
    assert error["type"] == "response"
    assert error["id"] == 1
    assert error["error"]["code"] == "QUOTA_EXCEEDED"
    assert error["error"]["message"] == "额度用完了"


def test_error_code_matches_protocol_ts() -> None:
    """错误码是跨语言常量：桌面按 protocol.ts 的字符串枚举解析。"""
    from pathlib import Path

    from awb_node.session.ccmgr import _QUOTA_ERROR_CODE

    protocol = (
        Path(__file__).resolve().parents[2]
        / "client/packages/maker-cc-manager/src/protocol.ts"
    )
    assert f"| '{_QUOTA_ERROR_CODE}'" in protocol.read_text(encoding="utf-8")


# --- 管理员重置本档用量 ---------------------------------------------------- #

def test_reset_clears_usage_but_keeps_window() -> None:
    """重置：已用量清零、能再发；窗口起点和重置时间不动；重启后用量也不回来。"""
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    store = _FakeStore(0)
    token_quota.ensure_can_send(op, store)
    token_quota.record(op, tokens=1200)
    before = token_quota.status(op, store)
    with pytest.raises(token_quota.TokenQuotaError):
        token_quota.ensure_can_send(op, store)

    done = token_quota.reset(op)
    assert done == {"used_before": 1200, "limit": 1000,
                    "window_start": before["windowStart"], "resets_at": before["resetsAt"]}
    token_quota.ensure_can_send(op, store)
    after = token_quota.status(op, store)
    assert (after["used"], after["windowStart"], after["resetsAt"]) == (0, before["windowStart"], before["resetsAt"])

    token_quota.record(op, tokens=50)
    with token_quota._BUCKET_LOCK:
        token_quota._BUCKETS.clear()
    assert token_quota.status(op, store)["used"] == 50


def test_team_quota_check_reads_live_usage_for_the_projected_user(tmp_path, monkeypatch) -> None:
    from awb_common.node_ops import NodeOperations

    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(op_id="op_projected", name="usr_payer", token_quota_5h=1000)
    store = _FakeStore(1200)
    monkeypatch.setattr(store, "get_operator_by_name", lambda name: op if name == op.name else None, raising=False)
    ops = NodeOperations(store, projections=None, resources=None, ccmgr=None, codex=None,
                         settings=SimpleNamespace(data_dir=tmp_path))
    params = {"user_ids": ["usr_payer", "usr_not_projected"]}
    assert ops.dispatch("user_token_quota_status", params) == {
        "usr_payer": {"limit": 1000, "used": 1200, "exceeded": True}
    }
    op = replace(op, token_quota_5h=1500)
    assert ops.dispatch("user_token_quota_status", params)["usr_payer"] == {
        "limit": 1500, "used": 1200, "exceeded": False
    }
    token_quota.reset(op)
    assert ops.dispatch("user_token_quota_status", params)["usr_payer"]["used"] == 0


def test_reset_without_window_changes_nothing() -> None:
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    done = token_quota.reset(op)
    assert done == {"used_before": 0, "limit": 1000, "window_start": None, "resets_at": None}
    assert token_quota._read_bucket(op.id, time.time()) is None


def test_rebuilt_bucket_after_reset_only_counts_turns_since_reset() -> None:
    """调整时刻表后重建桶：重新 SUM 从管理员清零时刻算。"""
    platset.configure(store=_FakeSettingStore(), settings=None)
    op = _op(token_quota_5h=1000)
    store = _FakeStore(900)
    token_quota.status(op, store)
    token_quota.reset(op)
    counted_from = token_quota._load_bucket(op.id).counted_from

    platset.apply_patch({"token_quota_day_start": "08:00"})
    store.used = 30
    token_quota.status(op, store)
    assert store.calls[-1] == (op.id, counted_from)
