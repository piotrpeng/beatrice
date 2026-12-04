"""文件监听跑在自己的线程里：收得到变化、不占 anyio 公共池、关掉后线程退出。"""

from __future__ import annotations

import asyncio
import threading
from pathlib import Path

import anyio.to_thread

from awb_node.workspace.fs_watch import threaded_awatch
from awb_node.workspace.fs_watch import WorkspaceWatchHost
from watchfiles import Change


def test_watch_bridge_prepares_sorted_frames_on_worker_once_per_root(monkeypatch, tmp_path):
    from awb_node.workspace import fs_watch
    loop_thread = threading.get_ident()
    calls = []
    original = Path.resolve
    root = tmp_path.resolve()
    paths = { (Change.modified, str(root / f"{i:04d}.txt")) for i in range(1300) }
    # Resolve the escape as a symlink target; Windows does not grant symlink creation here.
    outside = tmp_path.parent / "watch-outside.txt"
    link = root / "escape"
    paths.add((Change.added, str(link)))
    stopped = threading.Event()

    def resolve(path, *args, **kwargs):
        calls.append((path, threading.get_ident()))
        return outside if path == link else original(path, *args, **kwargs)

    def watch(*args, stop_event, **kwargs):
        try:
            yield paths
            while not stop_event.is_set():
                threading.Event().wait(0.01)
        finally:
            stopped.set()

    class Socket:
        def __init__(self):
            self.frames = []
            self.disconnect = asyncio.Event()
        async def accept(self): pass
        async def send_json(self, frame):
            self.frames.append(frame)
            if len([f for f in self.frames if f["type"] == "events"]) == 3:
                self.disconnect.set()
        async def receive(self):
            await self.disconnect.wait()
            return {"type": "websocket.disconnect"}
        async def close(self, **kwargs): self.disconnect.set()

    monkeypatch.setattr(Path, "resolve", resolve)
    monkeypatch.setattr(fs_watch, "watch", watch)
    ws = Socket()
    asyncio.run(asyncio.wait_for(WorkspaceWatchHost().bridge_websocket(ws, operator_id="op", root=root), 5))
    frames = [f["events"] for f in ws.frames if f["type"] == "events"]
    assert [len(f) for f in frames] == [512, 512, 276]
    assert [e["relPath"] for f in frames for e in f] == [f"{i:04d}.txt" for i in range(1300)]
    assert all(thread != loop_thread for _, thread in calls), "排序前的路径验证不能占事件循环"
    assert sum(path == root for path, _ in calls) == 1, "root 每个原始批次只能 resolve 一次"
    assert stopped.is_set(), "disconnect 返回时监听线程必须已退出"
    assert not any(t.name == "fs-watch" for t in threading.enumerate())


def test_threaded_watch_backpressure_is_bounded_and_close_cancels_worker(monkeypatch, tmp_path):
    from awb_node.workspace import fs_watch
    produced = []
    finished = threading.Event()

    def watch(*args, stop_event, **kwargs):
        try:
            for i in range(100):
                if stop_event.is_set():
                    break
                produced.append(i)
                yield {(Change.added, str(tmp_path / f"{i}.txt"))}
        finally:
            finished.set()

    monkeypatch.setattr(fs_watch, "watch", watch)

    async def run():
        gen = threaded_awatch(tmp_path)
        await asyncio.wait_for(gen.__anext__(), 2)
        await asyncio.sleep(0.1)
        assert len(produced) <= 6, "慢消费者应阻塞 worker，不能排队全部文件事件"
        await asyncio.wait_for(gen.aclose(), 2)
        assert finished.is_set(), "close 必须取消被背压阻塞的 worker 并等待退出"
        assert not any(t.name == "fs-watch" for t in threading.enumerate())

    asyncio.run(run())


def test_threaded_watch_backpressure_preserves_every_batch(monkeypatch, tmp_path):
    from awb_node.workspace import fs_watch
    batches = [{(Change.added, str(tmp_path / f"{i}.txt"))} for i in range(50)]

    def watch(*args, **kwargs):
        yield from batches

    monkeypatch.setattr(fs_watch, "watch", watch)

    async def run():
        received = []
        async for batch in threaded_awatch(tmp_path):
            received.append(batch)
            await asyncio.sleep(0.001)
        assert received == batches
        assert not any(t.name == "fs-watch" for t in threading.enumerate())

    asyncio.run(run())


def test_watch_disconnect_and_stop_all_reclaim_worker_under_send_backpressure(monkeypatch, tmp_path):
    from awb_node.workspace import fs_watch

    for shutdown in ("disconnect", "stop_all"):
        stopped = threading.Event()
        batches = []

        def watch(*args, stop_event, **kwargs):
            try:
                for i in range(100):
                    if stop_event.is_set():
                        break
                    batches.append(i)
                    yield {(Change.added, str(tmp_path / f"{i}.txt"))}
            finally:
                stopped.set()

        monkeypatch.setattr(fs_watch, "watch", watch)

        async def run():
            class Socket:
                def __init__(self):
                    self.sending = asyncio.Event()
                    self.disconnect = asyncio.Event()
                async def accept(self): pass
                async def send_json(self, frame):
                    if frame["type"] == "events":
                        self.sending.set()
                        await asyncio.Event().wait()
                async def receive(self):
                    await self.disconnect.wait()
                    return {"type": "websocket.disconnect"}
                async def close(self, **kwargs): self.disconnect.set()

            ws = Socket()
            host = WorkspaceWatchHost()
            bridge = asyncio.create_task(host.bridge_websocket(ws, operator_id="op", root=tmp_path))
            await asyncio.wait_for(ws.sending.wait(), 2)
            await asyncio.sleep(0.1)
            assert len(batches) <= 6
            if shutdown == "stop_all":
                await asyncio.wait_for(host.stop_all(), 2)
            else:
                ws.disconnect.set()
            await asyncio.wait_for(bridge, 2)
            assert stopped.is_set()
            assert not any(t.name == "fs-watch" for t in threading.enumerate())
            assert not host._active and not host._tasks and not host._sockets

        asyncio.run(run())


def test_threaded_watch_external_stop_event_ends_idle_worker(monkeypatch, tmp_path):
    from awb_node.workspace import fs_watch
    stopped = threading.Event()

    def watch(*args, stop_event, **kwargs):
        stop_event.wait(2)
        stopped.set()
        if False:
            yield set()

    monkeypatch.setattr(fs_watch, "watch", watch)

    async def run():
        stop = asyncio.Event()
        async def consume():
            async for _ in threaded_awatch(tmp_path, stop_event=stop):
                raise AssertionError("idle watcher must not emit changes")
        task = asyncio.create_task(consume())
        await asyncio.sleep(0)
        stop.set()
        await asyncio.wait_for(task, 1)
        assert stopped.is_set()
        assert not any(t.name == "fs-watch" for t in threading.enumerate())

    asyncio.run(run())


def test_threaded_awatch_yields_changes_without_anyio_tokens(tmp_path: Path) -> None:
    async def run() -> None:
        limiter = anyio.to_thread.current_default_thread_limiter()
        gen = threaded_awatch(tmp_path, debounce=50, step=10, rust_timeout=200)
        first = asyncio.ensure_future(gen.__anext__())
        await asyncio.sleep(0.5)  # 等 watcher 起来
        assert limiter.borrowed_tokens == 0
        (tmp_path / "a.txt").write_text("x")
        changes = await asyncio.wait_for(first, 5)
        assert any(path.endswith("a.txt") for _, path in changes)
        await gen.aclose()

    asyncio.run(run())
    for _ in range(50):  # rust_timeout 200ms 内应察觉 stop 退出
        if not any(t.name == "fs-watch" for t in threading.enumerate()):
            break
        threading.Event().wait(0.1)
    assert not any(t.name == "fs-watch" for t in threading.enumerate())


def test_threaded_awatch_raises_watch_errors(tmp_path: Path) -> None:
    async def run() -> None:
        async for _ in threaded_awatch(tmp_path / "missing", rust_timeout=200):
            pass

    try:
        asyncio.run(run())
    except FileNotFoundError:
        return
    raise AssertionError("监听不存在的目录应把错误抛给协程侧")
