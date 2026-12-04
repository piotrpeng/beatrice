"""A3：Node 唯一 quota tracker（内存态桶 + singleflight 冷加载，零 MySQL 依赖）。

判定稳态只读进程内桶做比较（零 SQL）；冷加载（桶缺失 / 窗口过期 / 订阅翻档）
才做一次窗口 SUM；记账提交后 ``record()`` 增量并入。桶状态经
``platform_settings``（``usage.send_bucket.<operator_id>``）写穿持久化，
重启 / 迁移走冷加载重建。
"""

from __future__ import annotations

import sys
import threading
import time
from pathlib import Path
from typing import Any

import pytest

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_common.admin import platform_settings as platset  # noqa: E402
from awb_common.quota import token as token_mod  # noqa: E402
from awb_common.store.types import Operator  # noqa: E402


class _FakeSettingStore:
    """platform_settings 假库：字典直存，读写都计数。"""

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


class _FakeUsageStore:
    """窗口 SUM 假库：返回设定值，调用全记账。可让第 N 次起返回不同值。"""

    def __init__(self, *used_seq: int) -> None:
        self.used_seq = list(used_seq)
        self.calls: list[tuple[str, str]] = []

    def token_usage_since(self, operator_id: str, since_iso: str) -> int:
        self.calls.append((operator_id, since_iso))
        idx = min(len(self.calls) - 1, len(self.used_seq) - 1)
        return self.used_seq[idx]


def _op(op_id: str = "op_1", token_quota_5h: int | None = 1000) -> Operator:
    return Operator(
        id=op_id,
        name=op_id,
        display_name=op_id.title(),
        personal_root=f"/tmp/{op_id}",
        created_at="2026-01-01T00:00:00+08:00",
        token_quota_5h=token_quota_5h,
    )


@pytest.fixture(autouse=True)
def _isolated_tracker():
    """桶的进程内缓存与 platset 全局配置在用例之间必须互不污染。"""
    platset.configure(store=_FakeSettingStore(), settings=None)
    with token_mod._BUCKET_LOCK:
        token_mod._BUCKETS.clear()
    yield
    platset.configure(store=None, settings=None)
    with token_mod._BUCKET_LOCK:
        token_mod._BUCKETS.clear()


def test_并发首次判定只做一次冷加载() -> None:
    """A3 mutation 判据：多次 send 只初始化一次 DB（singleflight 冷加载）。

    N 个线程同时首次判定：窗口 SUM 只执行一次（旧实现是每次判定各 SUM 一次），
    桶落库一次。
    """
    settings_store = _FakeSettingStore()
    platset.configure(store=settings_store, settings=None)
    usage = _FakeUsageStore(500)
    op = _op()

    barrier = threading.Barrier(8)
    errors: list[Exception] = []

    def _judge():
        barrier.wait()
        try:
            token_mod.ensure_can_send(op, usage)
        except Exception as exc:  # noqa: BLE001
            errors.append(exc)

    threads = [threading.Thread(target=_judge) for _ in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert not errors
    assert len(usage.calls) == 1, f"并发冷加载应只 SUM 一次，实际 {len(usage.calls)}"
    assert settings_store.set_calls == 1, f"桶只落库一次，实际 {settings_store.set_calls}"
    # 后续稳态判定零 SUM。
    for _ in range(5):
        token_mod.ensure_can_send(op, usage)
    assert len(usage.calls) == 1


def _stale_window(op: Operator, *, used: int) -> Any:
    """把持久层与内存里的桶都换成已经过期的一档（模拟闲置跨过重置点）。"""
    import time

    from awb_common.quota.token import _BUCKET_LOCK, _BUCKETS, _Bucket

    stale = _Bucket(
        window_start=token_mod._iso(time.time() - token_mod.WINDOW_SEC - 60),
        used=used,
        limit_ref=1000,
    )
    platset._write(token_mod.bucket_key(op.id), dict(stale.__dict__), actor="test")
    with _BUCKET_LOCK:
        _BUCKETS[op.id] = stale
    return stale


def test_提交后下一判定即拒绝() -> None:
    """A3 mutation 判据：提交后下一 send 即拒绝。

    record() 把增量并入桶，下一判定读内存直接拒——拒绝路径零窗口 SUM。
    """
    usage = _FakeUsageStore(0)
    op = _op()

    token_mod.ensure_can_send(op, usage)  # 冷加载 used=0
    assert len(usage.calls) == 1

    token_mod.record(op, tokens=1000)

    calls_before = len(usage.calls)
    with pytest.raises(token_mod.TokenQuotaError) as err:
        token_mod.ensure_can_send(op, usage)
    assert err.value.code == "token_quota_exceeded"
    assert len(usage.calls) == calls_before, "拒绝路径不得再做窗口 SUM"

    # 桶换成过期窗口后记账丢弃（下一判定按统一时刻表加载当前档，不双算）。
    _stale_window(op, used=0)
    token_mod.record(op, tokens=999999)
    assert token_mod._read_bucket(op.id, time.time()) is None


def test_窗口过期后重新SUM() -> None:
    """桶记旧窗口：过期后（结束点已过）旧桶作废，按统一时刻表加载当前档并 SUM 一次。"""
    usage_old = _FakeUsageStore(999)
    op = _op()
    token_mod.ensure_can_send(op, usage_old)  # 旧窗口桶建立
    assert len(usage_old.calls) == 1

    stale = _stale_window(op, used=999)

    usage_new = _FakeUsageStore(42)
    token_mod.ensure_can_send(op, usage_new)
    assert len(usage_new.calls) == 1, "过期后对新窗口重新 SUM 恰一次"
    rebuilt = token_mod._load_bucket(op.id)
    assert rebuilt is not None
    assert rebuilt.window_start != stale.window_start
    assert rebuilt.used == 42


def test_额度修改后保留窗口与用量() -> None:
    """上限被改时**不**重建窗口：起点和已用量都留着，只换基准。

    改额度不是新一档；把起点推到现在会让用户已经烧掉的用量凭空清零。
    """
    usage = _FakeUsageStore(500)
    op = _op()
    token_mod.ensure_can_send(op, usage)  # limit=1000 桶建立
    before = token_mod._load_bucket(op.id)

    op_limited = _op(token_quota_5h=600)
    token_mod.ensure_can_send(op_limited, usage)
    assert len(usage.calls) == 1, "改上限不该再 SUM 一次"
    rebuilt = token_mod._load_bucket(op.id)
    assert rebuilt is not None
    assert rebuilt.limit_ref == 600
    assert rebuilt.window_start == before.window_start  # type: ignore[union-attr]
    assert rebuilt.used == 500


def test_无上限账号零查询() -> None:
    usage = _FakeUsageStore(10**12)
    token_mod.ensure_can_send(_op(token_quota_5h=0), usage)
    assert usage.calls == []


def test_桶状态写穿platform_settings可重建() -> None:
    """桶状态持久化在 ``usage.send_bucket.<operator_id>``：新进程（缓存清空后）
    从 platform_settings 读回，不再 SUM。"""
    usage = _FakeUsageStore(300)
    op = _op()
    token_mod.ensure_can_send(op, usage)
    assert len(usage.calls) == 1

    # 模拟重启：清空进程内缓存。
    with token_mod._BUCKET_LOCK:
        token_mod._BUCKETS.clear()

    token_mod.ensure_can_send(op, usage)
    assert len(usage.calls) == 1, "重启后从持久层读桶，不再 SUM"
    assert token_mod._load_bucket(op.id).used == 300  # type: ignore[union-attr]


def test_record_无桶时安全_no_op() -> None:
    """记账先于判定到达（无桶）：丢弃增量，**不建窗**；下次判定加载当前固定档。"""
    usage = _FakeUsageStore(0)
    op = _op()
    token_mod.record(op, tokens=500)
    assert usage.calls == []
    assert token_mod._read_bucket(op.id, time.time()) is None
    # 随后的判定正常冷加载：SUM 里包含那轮用量（假库返回 0 简化），放行。
    token_mod.ensure_can_send(op, usage)
    assert len(usage.calls) == 1


def test_真实存储并发冷加载只SUM一次() -> None:
    """F3 回归：窗口 SUM 是真实 I/O（毫秒级）时，并发首次判定仍只做一次。

    旧实现把「SUM + 落库」放在 ``_BUCKET_LOCK`` 之外，只护住字典查询——假库瞬时返回
    时侥幸串行，真实 MySQL I/O 下 N 个并发判定就各 SUM 一次，singleflight 名存实亡。
    这里用 sleep 让出 GIL 复现真实 I/O 的窗口。
    """
    import time

    settings_store = _FakeSettingStore()
    platset.configure(store=settings_store, settings=None)
    with token_mod._BUCKET_LOCK:
        token_mod._BUCKETS.clear()

    class _SlowUsageStore:
        def __init__(self) -> None:
            self.calls: list[str] = []

        def token_usage_since(self, operator_id: str, since_iso: str) -> int:
            self.calls.append(operator_id)
            time.sleep(0.02)
            return 0

    usage = _SlowUsageStore()
    op = _op()
    barrier = threading.Barrier(8)
    errors: list[Exception] = []

    def _judge() -> None:
        barrier.wait()
        try:
            token_mod.ensure_can_send(op, usage)
        except Exception as exc:  # noqa: BLE001
            errors.append(exc)

    threads = [threading.Thread(target=_judge) for _ in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert not errors
    assert len(usage.calls) == 1, f"真实 I/O 下并发冷加载应只 SUM 一次，实际 {len(usage.calls)}"
    assert settings_store.set_calls == 1


def test_并发记账不丢增量() -> None:
    """F3 回归：多轮同时收尾时，record 的读-改-写必须串行，否则丢增量。

    竞争窗口在「读旧值」与「落库」之间：真实 MySQL 写会释放 GIL，期间另一个线程
    读到的是同一个旧值，两边各写回 used+tokens，先写的那笔被覆盖。这里让假库的写
    睡一下，把这个窗口稳定打开。
    """
    import time

    class _SlowSettingStore(_FakeSettingStore):
        def set_platform_setting(self, key, value, updated_by=None):
            time.sleep(0.01)
            super().set_platform_setting(key, value, updated_by)

    platset.configure(store=_SlowSettingStore(), settings=None)
    with token_mod._BUCKET_LOCK:
        token_mod._BUCKETS.clear()
    usage = _FakeUsageStore(0)
    op = _op()
    token_mod.ensure_can_send(op, usage)  # 建桶 used=0

    def _commit() -> None:
        token_mod.record(op, tokens=100)

    threads = [threading.Thread(target=_commit) for _ in range(20)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    bucket = token_mod._load_bucket(op.id)
    assert bucket is not None
    assert bucket.used == 20 * 100, f"20 次并发记账应累加到 2000，实际 {bucket.used}"
