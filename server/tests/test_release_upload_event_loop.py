"""B1b-CP：发版上传写对象存储必须移出事件循环。

审计问题 B1b（perf-20260920）：``client_release.ClientReleaseService.upload``
在 async 路由里逐 chunk 同步写存储——传包那几秒 CP 事件循环被卡，
所有在线用户的流式输出、登录、心跳排队。

机械判据：慢存储时 event-loop ticker 持续推进。把对象存储换成「每读一块睡 50ms」的慢速版，
上传 6 个 chunk 期间用
``asyncio.sleep(0.001)`` 的 ticker 计数：同步实现把循环卡死（ticker ≈ 0），
有界 worker 实现 ticker 至少推进几十次。backpressure 节奏
（``await stream.read(CHUNK_SIZE)``）与写入语义（sha256、size 上限、失败不留对象）一并钉住。
"""

from __future__ import annotations

import asyncio
import hashlib
import io
import time

import pytest

from awb_cp.client_release import ClientReleaseService
from fake_objectstore import FakeObjectStore


CHUNK_BYTES = 64 * 1024
CHUNK_COUNT = 6
WRITE_DELAY_SEC = 0.05
MIN_TICKS = 10


class MemoryStore:
    def __init__(self) -> None:
        self.values: dict[str, object] = {}

    def get_platform_setting(self, key: str):
        return self.values.get(key)

    def set_platform_setting(self, key: str, value: object, *, updated_by: str | None = None):
        self.values[key] = value


class AsyncFile:
    def __init__(self, content: bytes) -> None:
        self.stream = io.BytesIO(content)

    async def read(self, size: int) -> bytes:
        return self.stream.read(size)


class _SlowObjectStore(FakeObjectStore):
    """慢存储：put_stream 每读一块睡固定时长，模拟慢盘 / 慢网络。"""

    def put_stream(self, key, reader, content_type="application/octet-stream", metadata=None):
        class Slow:
            def read(self_inner, n):
                time.sleep(WRITE_DELAY_SEC)
                return reader.read(n)

        super().put_stream(key, Slow(), content_type, metadata)


@pytest.fixture()
def slow_store(monkeypatch: pytest.MonkeyPatch) -> _SlowObjectStore:
    import awb_cp.client_release as cr

    monkeypatch.setattr(cr, "CHUNK_SIZE", CHUNK_BYTES)
    return _SlowObjectStore()


def _service(store) -> ClientReleaseService:
    return ClientReleaseService(MemoryStore(), store, max_upload_bytes=64 * 1024 * 1024)


def test_upload_write_does_not_block_event_loop(slow_store) -> None:
    service = _service(slow_store)
    content = b"x" * (CHUNK_BYTES * CHUNK_COUNT)

    async def run() -> tuple[dict, int]:
        loop = asyncio.get_running_loop()
        ticks = 0

        async def ticker() -> None:
            nonlocal ticks
            while True:
                await asyncio.sleep(0.001)
                ticks += 1

        counter = asyncio.create_task(ticker())
        try:
            asset = await service.upload("1.0.0", "win32-x64", "Kwork.zip", AsyncFile(content))
        finally:
            counter.cancel()
            try:
                await counter
            except asyncio.CancelledError:
                pass
        return asset, ticks

    asset, ticks = asyncio.run(run())

    # 功能语义不变：内容、摘要、大小。
    assert slow_store.get_bytes(service.asset_key(asset["file"])) == content
    assert asset["sha256"] == hashlib.sha256(content).hexdigest()
    assert asset["size"] == len(content)

    # 机械判据：慢存储期间 ticker 持续推进（同步实现 ≈ 0，直接红）。
    assert ticks >= MIN_TICKS, (
        f"写 {CHUNK_COUNT} 个 chunk 期间 event-loop ticker 只推进了 {ticks} 次"
        f"（阈值 {MIN_TICKS}）——写存储仍阻塞事件循环"
    )


def test_upload_failure_cleanup_and_limit_preserved(slow_store) -> None:
    """worker 化后 size 上限与失败清理保持原语义。"""
    from awb_cp.client_release import ClientReleaseError

    small = ClientReleaseService(
        MemoryStore(), slow_store, max_upload_bytes=CHUNK_BYTES + 1
    )
    with pytest.raises(ClientReleaseError) as error:
        asyncio.run(
            small.upload(
                "1.0.0",
                "win32-x64",
                "Kwork.zip",
                AsyncFile(b"y" * (CHUNK_BYTES * 2)),
            )
        )
    assert error.value.code == "file_too_large"
    assert error.value.status == 413
    assert list(slow_store.list_keys("client-releases/")) == []
