"""B2：/fs/upload 同目录临时文件流式落盘，不再整文件攒内存。

审计问题 B2（perf-20260920）：``awb_node/app.py`` 的 ``fs_upload`` 把 chunks 攒成
list、``b"".join`` 后交给 ``fs_write_bytes``，后者内部再 ``bytes(data)`` 拷贝一次
——峰值 ≈ 2× 上限（默认 500MB）。

目标结构（执行计划「大文件 I/O」）：request stream → 同目录临时文件 → fsync →
chmod/chown → atomic replace。机械判据：

- 禁止无 size read：``file.read()`` 不带参数一次读全必须被拒绝（假 UploadFile 对
  无 size read 直接抛 ``AssertionError``，路由必须只按固定块读）；
- 内存峰值有界：整条链路对 ``bytes`` 的单次分配有硬上界——旧实现 join + bytes
  拷贝峰值 ≥ 2×payload，新实现用 tracemalloc 卡住上界（单块 + payload/2）；
- 失败原子性：磁盘满 / 读源失败都清理临时文件、原目标文件保持不变；
- 隔离不变量：最终文件显式 chown 到 operator（uid/gid 由 ctx.operator 传入）、
  mode 0o644 与 ``fs_write_bytes`` 现状一致，parent 目录 chown 语义保持，
  uid/gid 为 None 时保持 best-effort no-op；
- quota 增量判定节奏与旧实现一致（每 chunk 前用累计值判一次）。
"""

from __future__ import annotations

import asyncio
import os
import sys
import tracemalloc
from pathlib import Path
from typing import Any, AsyncIterator

import pytest

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_node.workspace import fs as fsmod  # noqa: E402
from awb_common import ownership  # noqa: E402
from awb_node.workspace.fs import (  # noqa: E402
    fs_stream_to_file,
    fs_write_bytes,
)

CHUNK = 256 * 1024
PAYLOAD_CHUNKS = 4
PAYLOAD = bytes(range(256)) * 1024  # 256 KiB deterministic block


class _AsyncUploadFile:
    """模拟 Starlette UploadFile：只暴露 async read(size)。

    ``read()`` 不带 size 时直接失败——新实现必须按固定块读，测试保证这一点。
    """

    def __init__(self, data: bytes) -> None:
        self._buf = memoryview(data)
        self._pos = 0
        self.no_size_reads: list[bool] = []

    async def read(self, size: int = -1) -> bytes:
        if size is None or size < 0:
            self.no_size_reads.append(True)
            raise AssertionError("禁止无 size read：必须按固定块分片读入")
        chunk = bytes(self._buf[self._pos : self._pos + size])
        self._pos += len(chunk)
        return chunk


def test_fs_stream_to_file_writes_exact_bytes(tmp_path: Path) -> None:
    """按块流式写入后最终文件字节与逐块拼接一致。"""
    target = tmp_path / "out.bin"
    chunks = [PAYLOAD] * PAYLOAD_CHUNKS

    async def source() -> AsyncIterator[bytes]:
        for chunk in chunks:
            yield chunk

    written = asyncio.run(
        fs_stream_to_file(tmp_path, "out.bin", source(), owner_uid=None, owner_gid=None)
    )
    assert written == len(PAYLOAD) * PAYLOAD_CHUNKS
    assert target.read_bytes() == b"".join(chunks)


def test_fs_stream_to_file_uses_same_dir_tmp_and_no_leftovers(tmp_path: Path) -> None:
    """临时文件必须建在目标同目录（rename 才是同目录原子操作），成功后无残留。"""
    target = tmp_path / "sub" / "out.bin"

    async def source() -> AsyncIterator[bytes]:
        yield PAYLOAD

    async def run() -> int:
        seen: list[tuple[str, str]] = []
        real_rename = os.rename

        def spy_rename(src: Any, dst: Any, *args: Any, **kwargs: Any) -> None:
            seen.append((str(src), str(dst)))
            real_rename(src, dst, *args, **kwargs)

        with pytest.MonkeyPatch.context() as mp:
            mp.setattr(fsmod.os, "rename", spy_rename)
            written = await fs_stream_to_file(
                tmp_path, "sub/out.bin", source(), owner_uid=None, owner_gid=None
            )
        assert seen, "未走 os.rename 落位"
        assert seen[0][0].startswith(".upload-"), "临时文件名不对"
        assert seen[0][1] == "out.bin", "落位目标不是同一目录里的叶子名"
        return written

    written = asyncio.run(run())
    assert written == len(PAYLOAD)
    assert target.is_file()
    assert not list(target.parent.glob(".upload-*.tmp"))


def test_fs_stream_to_file_fsyncs_before_rename(tmp_path: Path, monkeypatch) -> None:
    """rename 前必须 fsync（崩溃时落位后不丢内容）。"""
    events: list[str] = []
    real_rename = os.rename
    real_fsync = os.fsync

    def record_fsync(fd: int) -> None:
        events.append("fsync")
        real_fsync(fd)

    def spy_rename(src: Any, dst: Any, *args: Any, **kwargs: Any) -> None:
        events.append("rename")
        real_rename(src, dst, *args, **kwargs)

    monkeypatch.setattr(fsmod.os, "fsync", record_fsync)
    monkeypatch.setattr(fsmod.os, "rename", spy_rename)

    async def source() -> AsyncIterator[bytes]:
        yield PAYLOAD

    asyncio.run(fs_stream_to_file(tmp_path, "out.bin", source(), owner_uid=None, owner_gid=None))
    assert events == ["fsync", "rename"], f"落位顺序错误：{events}"


def test_fs_stream_to_file_chown_mode_and_parent(tmp_path: Path, monkeypatch) -> None:
    """最终文件显式 chown 0o644；新建父目录也交给 operator（0o755）。"""
    seen: list[tuple[int, int | None, int | None, int | None]] = []

    def fake_chown(fd: int, *, uid: int | None, gid: int | None, mode: int | None = None) -> None:
        seen.append((fd, uid, gid, mode))

    monkeypatch.setattr(fsmod, "chown_fd_to_operator", fake_chown)
    # 新建父目录由 ownership.open_operator_dir 逐级创建并 chown。
    monkeypatch.setattr(ownership, "chown_fd_to_operator", fake_chown)

    async def source() -> AsyncIterator[bytes]:
        for _ in range(2):
            yield PAYLOAD

    asyncio.run(
        fs_stream_to_file(tmp_path, "up/out.bin", source(), owner_uid=30001, owner_gid=30002)
    )

    # 最后一次 chown 是临时文件（即最终文件）的 uid/gid 与 mode 0o644。
    final = [s for s in seen if s[3] == 0o644]
    assert final and final[-1][1] == 30001 and final[-1][2] == 30002
    # 新建的 up 目录交给 operator，语义与 fs_write_bytes 的 parent chown 一致。
    dirs = [s for s in seen if s[3] == 0o755]
    assert dirs and dirs[-1][1] == 30001 and dirs[-1][2] == 30002
    assert not list(tmp_path.glob("up/.upload-*.tmp"))


def test_fs_stream_to_file_uid_none_keeps_best_effort_noop(tmp_path: Path) -> None:
    """uid/gid 为 None 时保持现状：不报错、文件照常落盘（chown 内部 no-op）。"""
    target = tmp_path / "out.bin"

    async def source() -> AsyncIterator[bytes]:
        yield PAYLOAD

    written = asyncio.run(
        fs_stream_to_file(tmp_path, "out.bin", source(), owner_uid=None, owner_gid=None)
    )
    assert written == len(PAYLOAD)
    assert target.is_file()


def test_fs_stream_to_file_disk_full_cleans_tmp_keeps_target(
    tmp_path: Path, monkeypatch
) -> None:
    """磁盘满：抛 OSError、临时文件清理、原目标文件保持不变。"""
    target = tmp_path / "out.bin"
    target.write_bytes(b"ORIGINAL-CONTENT")  # 旧文件已存在

    fail_after = CHUNK + 1
    written_total = 0
    real_write = os.write

    def disk_full(fd: int, data: Any) -> int:
        nonlocal written_total
        written_total += len(data)
        if written_total > fail_after:
            raise OSError(28, "No space left on device")
        return real_write(fd, data)

    monkeypatch.setattr(fsmod.os, "write", disk_full)

    chunks = [PAYLOAD] * 4

    async def source() -> AsyncIterator[bytes]:
        for chunk in chunks:
            yield chunk

    with pytest.raises(OSError):
        asyncio.run(
            fs_stream_to_file(tmp_path, "out.bin", source(), owner_uid=None, owner_gid=None)
        )
    assert target.read_bytes() == b"ORIGINAL-CONTENT"
    assert not list(tmp_path.glob(".upload-*.tmp"))


def test_fs_stream_to_file_source_error_cleans_tmp(tmp_path: Path) -> None:
    """读源中途失败（断连 / 客户端取消）：临时文件清理、目标不落地。"""
    target = tmp_path / "out.bin"

    async def source() -> AsyncIterator[bytes]:
        yield PAYLOAD
        raise ConnectionError("client disconnected")

    with pytest.raises(ConnectionError):
        asyncio.run(
            fs_stream_to_file(tmp_path, "out.bin", source(), owner_uid=None, owner_gid=None)
        )
    assert not target.exists()
    assert not list(tmp_path.glob(".upload-*.tmp"))


def _make_operator(tmp_path: Path, *, uid: int | None, gid: int | None):
    from awb_common.store.types import Operator

    return Operator(
        id="op_1",
        name="alice",
        display_name="Alice",
        personal_root=str(tmp_path / "personal"),
        created_at="2026-01-01T00:00:00+08:00",
        unix_uid=uid,
        unix_gid=gid,
    )


def test_fs_upload_route_bounded_memory_and_no_full_read(tmp_path: Path) -> None:
    """路由 helper 整条链路：峰值内存有界、无 size read、结果契约不变。

    旧实现攒 list + join + ``fs_write_bytes`` 内部 ``bytes(data)`` 再拷贝：
    tracemalloc 峰值必然 ≥ 2×payload − chunk。新实现峰值被硬上界
    （单块 + payload/2）卡住，旧实现远超此界，直接红。
    """
    import awb_node.app as node_app

    helper = getattr(node_app, "_fs_upload_stream", None)
    assert helper is not None, "app._fs_upload_stream 未实现"

    ws_root = tmp_path / "personal" / "workspaces" / "proj"
    ws_root.mkdir(parents=True)
    operator = _make_operator(tmp_path, uid=30001, gid=30002)

    payload = PAYLOAD * PAYLOAD_CHUNKS  # 1 MiB
    upload = _AsyncUploadFile(payload)

    async def run_request() -> tuple[dict[str, Any], int]:
        tracemalloc.start()
        try:
            result = await helper(
                upload,
                root=ws_root,
                rel="up/hello.bin",
                operator=operator,
                limit=512 * 1024 * 1024,
                settings=None,
            )
            current, peak = tracemalloc.get_traced_memory()
        finally:
            tracemalloc.stop()
        return result, peak

    result, peak = asyncio.run(run_request())

    assert upload.no_size_reads == [], "出现了无 size read"
    assert result["written"] is True
    assert result["size"] == len(payload)
    assert result["path"] == "up/hello.bin"
    target = ws_root / "up" / "hello.bin"
    assert target.read_bytes() == payload
    assert not list(target.parent.glob(".upload-*.tmp"))

    # 机械判据：峰值不随 payload 线性增长。上界 = 单块 + payload/2。
    bound = CHUNK + len(payload) // 2
    assert peak < bound, (
        f"上传峰值分配 {peak} 字节 ≥ 上界 {bound}——整文件仍在攒内存"
    )


def test_fs_upload_route_over_limit_413_keeps_target(tmp_path: Path) -> None:
    """超限：抛 _StagedUploadTooLarge（路由转 413）、原目标不变、无临时残留。"""
    import awb_node.app as node_app

    ws_root = tmp_path / "personal" / "workspaces" / "proj"
    ws_root.mkdir(parents=True)
    operator = _make_operator(tmp_path, uid=30001, gid=30002)

    payload = PAYLOAD * 2
    upload = _AsyncUploadFile(payload)
    helper = getattr(node_app, "_fs_upload_stream", None)
    assert helper is not None

    async def run() -> None:
        await helper(
            upload,
            root=ws_root,
            rel="up/hello.bin",
            operator=operator,
            limit=CHUNK + 1,
            settings=None,
        )

    with pytest.raises(node_app._StagedUploadTooLarge) as excinfo:
        asyncio.run(run())
    assert excinfo.value.max_bytes == CHUNK + 1
    assert not (ws_root / "up" / "hello.bin").exists()
    assert not list(ws_root.glob("**/.upload-*.tmp"))


def test_fs_upload_quota_delta_rhythm_matches_legacy(tmp_path: Path, monkeypatch) -> None:
    """quota 增量节奏：每 chunk 前用累计值判一次（与旧实现语义一致）。"""
    import awb_common.quota.disk as quota_disk

    operator = _make_operator(tmp_path, uid=None, gid=None)
    ws_root = tmp_path / "personal" / "workspaces" / "proj"
    ws_root.mkdir(parents=True)

    deltas: list[int] = []

    def spy_ensure(op: Any, settings: Any, delta: int = 0) -> None:
        deltas.append(delta)

    monkeypatch.setattr(quota_disk, "ensure_can_write", spy_ensure)

    payload = PAYLOAD * 3
    upload = _AsyncUploadFile(payload)
    import awb_node.app as node_app

    helper = getattr(node_app, "_fs_upload_stream", None)
    assert helper is not None

    asyncio.run(
        helper(
            upload,
            root=ws_root,
            rel="up/hello.bin",
            operator=operator,
            limit=512 * 1024 * 1024,
            settings=None,
        )
    )
    # 每块读入后、写盘前用累计值判一次——delta=total 的节奏与旧实现逐点一致
    # （quota 判定发生在块写进临时文件之前，超限即停，不落超额数据）。
    assert deltas == [len(PAYLOAD), len(PAYLOAD) * 2, len(PAYLOAD) * 3]


# fs_write_bytes 仍保留给小文件调用方：确认符号仍在、行为未变（防回归）。
def test_fs_write_bytes_still_available_for_small_callers(tmp_path: Path) -> None:
    target = tmp_path / "small.bin"
    result = fs_write_bytes(target.parent, "small.bin", b"tiny")
    assert result["written"] is True and result["size"] == 4
    assert target.read_bytes() == b"tiny"


def test_fs_upload_quota_wait_does_not_block_event_loop(tmp_path: Path, monkeypatch) -> None:
    """配额重算要等（最长 10s）：等待必须在线程里，事件循环照常调度别的协程。"""
    import time

    import awb_common.quota.disk as quota_disk
    import awb_node.app as node_app

    operator = _make_operator(tmp_path, uid=None, gid=None)
    ws_root = tmp_path / "personal" / "workspaces" / "proj"
    ws_root.mkdir(parents=True)
    monkeypatch.setattr(quota_disk, "ensure_can_write", lambda *a, **k: time.sleep(0.3))

    async def run() -> int:
        ticks = 0

        async def ticker() -> None:
            nonlocal ticks
            while True:
                await asyncio.sleep(0.01)
                ticks += 1

        task = asyncio.create_task(ticker())
        await node_app._fs_upload_stream(
            _AsyncUploadFile(PAYLOAD),
            root=ws_root,
            rel="up/hello.bin",
            operator=operator,
            limit=512 * 1024 * 1024,
            settings=None,
        )
        task.cancel()
        return ticks

    assert asyncio.run(run()) >= 10
