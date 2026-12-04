"""Unit tests for the per-operator workspace disk quota (quota.py)."""

from __future__ import annotations

import os
import threading
import time
from pathlib import Path
from unittest.mock import patch

import pytest

from awb_common.quota import disk as quota_mod
from awb_common.config import Settings
from awb_common.store.types import Operator

_ENV_KEYS = ("AWB_WORKSPACE_QUOTA_ENABLED", "AWB_WORKSPACE_QUOTA_BYTES")


@pytest.fixture(autouse=True)
def _clean_quota_state():
    """Reset the module usage cache + quota env so tests are hermetic."""
    env_bak = {k: os.environ.get(k) for k in _ENV_KEYS}
    for k in _ENV_KEYS:
        os.environ.pop(k, None)
    quota_mod._reset_for_tests()
    yield
    quota_mod._reset_for_tests()
    for k, v in env_bak.items():
        if v is None:
            os.environ.pop(k, None)
        else:
            os.environ[k] = v


def _op(root: Path, *, quota: int | None = None) -> Operator:
    return Operator(
        id="op_1",
        name="alice",
        display_name="Alice",
        personal_root=str(root),
        created_at="2026-01-01T00:00:00+08:00",
        workspace_quota_bytes=quota,
    )


def test_usage_bytes_counts_files_and_skips_symlink_targets(tmp_path: Path) -> None:
    (tmp_path / "a.txt").write_bytes(b"hello")
    (tmp_path / "sub").mkdir()
    (tmp_path / "sub" / "b.bin").write_bytes(b"x" * 100)
    # 符号链接不跟进：链接自身计入 st_size，目标文件不算。
    try:
        os.symlink(tmp_path / "sub" / "b.bin", tmp_path / "link.bin")
        expect = 5 + 100 + len(os.readlink(tmp_path / "link.bin"))
    except OSError:
        expect = 5 + 100
    assert quota_mod.usage_bytes(tmp_path) == expect
    assert quota_mod.usage_bytes(tmp_path / "missing") == 0


def test_resolved_limit_default_unlimited(tmp_path: Path) -> None:
    assert quota_mod.resolved_limit(_op(tmp_path, quota=None), Settings()) is None


def test_resolved_limit_zero_means_unlimited(tmp_path: Path) -> None:
    assert quota_mod.resolved_limit(_op(tmp_path, quota=0), Settings()) is None


def test_resolved_limit_override_wins(tmp_path: Path) -> None:
    assert quota_mod.resolved_limit(_op(tmp_path, quota=1024), Settings()) == 1024


def test_resolved_limit_global_when_enabled(tmp_path: Path) -> None:
    op = _op(tmp_path, quota=None)
    with (
        patch.object(quota_mod.platset, "workspace_quota_enabled", return_value=True),
        patch.object(quota_mod.platset, "workspace_quota_bytes", return_value=2048),
    ):
        assert quota_mod.resolved_limit(op, Settings()) == 2048


def test_resolved_limit_global_zero_means_unlimited(tmp_path: Path) -> None:
    op = _op(tmp_path, quota=None)
    with (
        patch.object(quota_mod.platset, "workspace_quota_enabled", return_value=True),
        patch.object(quota_mod.platset, "workspace_quota_bytes", return_value=0),
    ):
        assert quota_mod.resolved_limit(op, Settings()) is None
        assert quota_mod.over_quota(op, Settings()) is False


def test_resolved_limit_settings_bootstrap(tmp_path: Path) -> None:
    op = _op(tmp_path, quota=None)
    settings = Settings(workspace_quota_enabled=True, workspace_quota_bytes=4096)
    assert quota_mod.resolved_limit(op, settings) == 4096


def test_ensure_can_write_under_and_over(tmp_path: Path) -> None:
    (tmp_path / "f").write_bytes(b"z" * 100)
    op = _op(tmp_path, quota=1000)
    # used=100，delta=899 → 999 未超
    quota_mod.ensure_can_write(op, Settings(), delta=899)
    with pytest.raises(quota_mod.QuotaError) as cm:
        quota_mod.ensure_can_write(op, Settings(), delta=901)
    assert cm.value.code == "workspace_quota_exceeded"


def test_ensure_can_write_unlimited_noop(tmp_path: Path) -> None:
    (tmp_path / "f").write_bytes(b"z" * 10_000_000)
    op = _op(tmp_path, quota=None)
    quota_mod.ensure_can_write(op, Settings(), delta=10_000_000)  # 不抛


def test_over_quota(tmp_path: Path) -> None:
    (tmp_path / "f").write_bytes(b"z" * 500)
    assert quota_mod.over_quota(_op(tmp_path, quota=400), Settings()) is True
    assert quota_mod.over_quota(_op(tmp_path, quota=None), Settings()) is False
    assert quota_mod.over_quota(_op(tmp_path, quota=0), Settings()) is False


def test_quota_status_shape(tmp_path: Path) -> None:
    (tmp_path / "f").write_bytes(b"z" * 250)
    st = quota_mod.quota_status(_op(tmp_path, quota=1000), Settings())
    assert st["workspace_quota_enabled"] is True
    assert st["workspace_quota_limit"] == 1000
    assert st["workspace_usage_bytes"] == 250
    assert st["workspace_quota_used_percent"] == 25.0


def test_cache_invalidate(tmp_path: Path) -> None:
    (tmp_path / "f").write_bytes(b"a" * 10)
    op = _op(tmp_path, quota=None)
    assert quota_mod.cached_usage(op.personal_root) == 10
    (tmp_path / "g").write_bytes(b"b" * 90)
    # 缓存未过期：仍返回旧值
    assert quota_mod.cached_usage(op.personal_root) == 10
    quota_mod.invalidate(op.personal_root)
    assert quota_mod.cached_usage(op.personal_root) == 100


# ---------------------------------------------------------------------------
# B3b：缓存过期那一刻的 walk 风暴与「不确定先重算」。
#
# 旧实现：TTL 过期后第一个写请求同步 walk 整个 personal_root；同一 root 的并发
# 请求各 walk 一遍；写前判额直接用「过期缓存」——那可能是任意旧的值，可能把超额
# 写入放过去。冻结决策：平台写立即记账（invalidate 保留）、平台外改动 ≤30 秒重算、
# 写入前缓存不确定（过期且无平台写入）先同步重算，绝不放行可能超额的写入。
# ---------------------------------------------------------------------------


def _walk_counter(monkeypatch, quota_mod_ref):
    """替换 usage_bytes 为带计数的慢速版本，返回 (调用次数列表, 计时表)。"""
    calls: list[str] = []
    real = quota_mod_ref.usage_bytes

    def counting(root):
        calls.append(str(root))
        time.sleep(0.02)  # 模拟大工作区 walk 秒级耗时（缩小版）
        return real(root)

    monkeypatch.setattr(quota_mod_ref, "usage_bytes", counting)
    return calls


def test_concurrent_same_root_walks_once(tmp_path: Path, monkeypatch) -> None:
    """100 并发同 root：只 walk 一次（per-root singleflight），其余等同一份结果。"""
    (tmp_path / "f").write_bytes(b"z" * 100)
    op = _op(tmp_path, quota=1000)
    calls = _walk_counter(monkeypatch, quota_mod)
    errors: list[str] = []

    def worker():
        try:
            assert quota_mod.cached_usage(op.personal_root) == 100
        except Exception as e:  # noqa: BLE001
            errors.append(repr(e))

    threads = [threading.Thread(target=worker) for _ in range(100)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(10)
    assert not errors, errors[:3]
    assert len(calls) == 1, f"并发同 root walk 了 {len(calls)} 次"


def test_concurrent_different_roots_walk_bounded(tmp_path: Path, monkeypatch) -> None:
    """100 个不同 root 并发：并发 walk 数不超过全局有界 executor 的上限。"""
    roots: list[Operator] = []
    for i in range(100):
        r = tmp_path / f"op{i}"
        r.mkdir()
        (r / "f").write_bytes(b"z" * 10)
        roots.append(
            Operator(
                id=f"op_{i}",
                name=f"user{i}",
                display_name=f"User{i}",
                personal_root=str(r),
                created_at="2026-01-01T00:00:00+08:00",
                workspace_quota_bytes=1000,
            )
        )
    walked: list[str] = []
    concurrent_peak = {"n": 0, "max": 0}
    lock = threading.Lock()

    def slow_counting(root):
        with lock:
            walked.append(str(root))
            concurrent_peak["n"] += 1
            concurrent_peak["max"] = max(concurrent_peak["max"], concurrent_peak["n"])
        try:
            time.sleep(0.05)  # 拉长每个 walk,让并发重叠可见
            return 10
        finally:
            with lock:
                concurrent_peak["n"] -= 1

    monkeypatch.setattr(quota_mod, "usage_bytes", slow_counting)

    def worker(op: Operator):
        quota_mod.cached_usage(op.personal_root)

    threads = [threading.Thread(target=worker, args=(op,)) for op in roots]
    for t in threads:
        t.start()
    for t in threads:
        t.join(60)
    assert concurrent_peak["max"] > 1, "全局 executor 完全串行，有界并发没生效"
    assert (
        concurrent_peak["max"] <= quota_mod.WALK_MAX_CONCURRENCY
    ), f"并发 walk 峰值 {concurrent_peak['max']} 超过上限 {quota_mod.WALK_MAX_CONCURRENCY}"
    # 全局有界 → 排队执行,最终每个 root 都要 walk 到（可能分多批）。
    assert len(walked) == 100, f"只 walk 了 {len(walked)} 个 root"


def test_ensure_can_write_recomputes_before_deciding_on_stale_cache(
    tmp_path: Path, monkeypatch
) -> None:
    """写入前缓存不确定（过期且无平台写入记录）先重算再判：过期缓存绝不直接放行。"""
    (tmp_path / "f").write_bytes(b"z" * 900)
    op = _op(tmp_path, quota=1000)
    # 灌一份过期缓存：值 0（平台外改动把用量涨到 900，缓存里的还是旧值 0）
    quota_mod._usage_cache[str(Path(op.personal_root).resolve())] = (
        time.monotonic() - quota_mod.CACHE_MAX_AGE_SEC - 1,
        0,
    )
    # 平台没有写入记录（没有 invalidate），缓存又是过期的 → 判额前必须重算。
    # 真算出来 used=900，delta=200 会超 1000，必须拒绝。
    calls = _walk_counter(monkeypatch, quota_mod)
    with pytest.raises(quota_mod.QuotaError) as cm:
        quota_mod.ensure_can_write(op, Settings(), delta=200)
    assert cm.value.code == "workspace_quota_exceeded"
    assert len(calls) == 1, "写前判定没有重算，用了过期的缓存值"


def test_ensure_can_write_fresh_cache_no_rewalk(tmp_path: Path, monkeypatch) -> None:
    """新鲜缓存（平台写入后 invalidate→重算过）直接判，不重复 walk。"""
    (tmp_path / "f").write_bytes(b"z" * 100)
    op = _op(tmp_path, quota=1000)
    calls = _walk_counter(monkeypatch, quota_mod)
    assert quota_mod.cached_usage(op.personal_root) == 100  # 首次 walk 灌缓存
    assert len(calls) == 1
    # delta 在新鲜缓存下不会超：不再 walk。
    quota_mod.ensure_can_write(op, Settings(), delta=800)
    assert len(calls) == 1


def test_ensure_can_write_unlimited_skips_recompute(tmp_path: Path, monkeypatch) -> None:
    """无限额不重算：没必要为不限额的账号付 walk 成本。"""
    (tmp_path / "f").write_bytes(b"z" * 100)
    op = _op(tmp_path, quota=None)
    calls = _walk_counter(monkeypatch, quota_mod)
    quota_mod.ensure_can_write(op, Settings(), delta=10**9)
    assert calls == []


def test_over_quota_recomputes_when_uncertain(tmp_path: Path, monkeypatch) -> None:
    """over_quota 同样遵守「不确定先重算」：L2/L3 的闸不能拿过期缓存放行。"""
    (tmp_path / "f").write_bytes(b"z" * 900)
    op = _op(tmp_path, quota=1000)
    quota_mod._usage_cache[str(Path(op.personal_root).resolve())] = (
        time.monotonic() - quota_mod.CACHE_MAX_AGE_SEC - 1,
        0,
    )
    calls = _walk_counter(monkeypatch, quota_mod)
    assert quota_mod.over_quota(op, Settings()) is False
    assert len(calls) == 1
    # 900 < 1000 未超；再涨就真超：
    (tmp_path / "g").write_bytes(b"z" * 200)
    quota_mod.invalidate(op.personal_root)
    assert quota_mod.over_quota(op, Settings()) is True


def test_platform_write_invalidate_still_prevents_stale_walk(tmp_path: Path) -> None:
    """平台写立即记账：invalidate 后缓存清空，下次判定走重算（即时记账语义保留）。"""
    (tmp_path / "f").write_bytes(b"a" * 10)
    op = _op(tmp_path, quota=1000)
    assert quota_mod.cached_usage(op.personal_root) == 10
    (tmp_path / "g").write_bytes(b"b" * 90)
    quota_mod.invalidate(op.personal_root)  # 平台写路径的既有记账
    # invalidate 清了缓存 → 下次判定立即看到 100（这就是「平台写立即记账」）。
    assert quota_mod.cached_usage(op.personal_root) == 100


def test_cached_usage_does_not_deadlock_when_walk_finishes_immediately(tmp_path: Path) -> None:
    """walk 在注册完成回调前就跑完（小工作区很常见），回调当场执行也不能自锁死。"""
    from concurrent.futures import Future

    class ImmediateExecutor:
        def submit(self, fn, *args):  # noqa: ANN001, ANN002
            future: Future[int] = Future()
            future.set_result(fn(*args))
            return future

    result: list[int] = []
    with patch.object(quota_mod, "_executor", ImmediateExecutor()):
        worker = threading.Thread(target=lambda: result.append(quota_mod.cached_usage(tmp_path, max_age=0)), daemon=True)
        worker.start()
        worker.join(5)
    assert not worker.is_alive(), "cached_usage deadlocked on _inflight_lock"
    assert result == [0]
    assert str(tmp_path.resolve()) not in quota_mod._inflight


def test_employee_quota_includes_scoped_history_and_shared_packs_once(tmp_path):
    from awb_common.team_runtime import employee_published_root, employee_runtime_root

    personal = tmp_path / "employee"
    personal.mkdir()
    employee = _op(personal, quota=100)
    employee.kind = "ai"
    settings = Settings(data_dir=tmp_path / "data")
    runtime = employee_runtime_root(settings.data_dir, employee.id)
    runtime.mkdir(parents=True)
    (runtime / "history").write_bytes(b"h" * 25)
    published = employee_published_root(settings.data_dir, employee.id)
    snapshot = published / "snapshots" / "generation"
    snapshot.mkdir(parents=True)
    pack = snapshot / "pack"
    pack.write_bytes(b"g" * 77)
    views = published / "views"
    views.mkdir()
    os.link(pack, views / "first")
    os.link(pack, views / "second")
    assert quota_mod.quota_status(employee, settings, refresh=True)["workspace_usage_bytes"] == 102
    with pytest.raises(quota_mod.QuotaError):
        quota_mod.ensure_can_write(employee, settings)
