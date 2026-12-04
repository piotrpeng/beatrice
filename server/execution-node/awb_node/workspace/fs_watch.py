from __future__ import annotations

import asyncio
import concurrent.futures
import os
import stat
import threading
from collections.abc import AsyncIterator, Callable, Iterator
from contextlib import aclosing, closing as _closing_watch
from pathlib import Path
from typing import Any

from fastapi import WebSocket, WebSocketDisconnect
from watchfiles import Change, DefaultFilter, watch


_WATCH_CLOSE_ERROR = 4410
_WATCH_CLOSE_LIMIT = 4429
_MAX_EVENTS_PER_FRAME = 512


class FsWatchError(RuntimeError):
    def __init__(self, message: str, code: str, close_code: int = _WATCH_CLOSE_ERROR) -> None:
        super().__init__(message)
        self.code = code
        self.close_code = close_code


class WorkspaceWatchFilter(DefaultFilter):
    def __init__(self, *, hide_meta_files: bool = True, git_dirs: tuple[Path, ...] = ()) -> None:
        self.git_dirs = git_dirs
        self.ignored_dir_names = {
            ".git",
            ".svn",
            ".hg",
            "node_modules",
            "__pycache__",
            "vendor",
            ".venv",
            ".cache",
            ".vs",
            ".idea",
            ".vscode-test",
            "dist",
            "build",
            "out",
            ".next",
            "target",
            "bin",
            "obj",
            "Library",
            "Temp",
            "Logs",
            "UserSettings",
            "AssetDepotOutput",
            "ChuangXiangEditorCache",
        }
        super().__init__(ignore_dirs=tuple(self.ignored_dir_names))
        self.hide_meta_files = hide_meta_files

    def __call__(self, change: Change, path: str) -> bool:
        if any(_git_metadata_changed(directory, Path(path)) for directory in self.git_dirs):
            return True
        if any(part in self.ignored_dir_names for part in Path(path).parts):
            return False
        if not super().__call__(change, path):
            return False
        name = Path(path).name
        if name in {".DS_Store", "Thumbs.db"} or name.endswith(".xdt-tmp"):
            return False
        if self.hide_meta_files and name.endswith(".meta"):
            return False
        return True


def git_watch_dirs(root: Path, boundary: Path) -> tuple[Path, ...]:
    """Resolve only repository metadata reachable within the authorized workspace."""
    def read_pointer(file: Path) -> str:
        fd = os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                raise ValueError("not a file")
            raw = stream.read(4097)
        if len(raw) > 4096:
            raise ValueError("git pointer too long")
        return raw.decode("utf-8").strip()

    try:
        marker = root / ".git"
        if marker.is_symlink():
            return ()
        if marker.is_dir():
            return (marker,)
        pointer = read_pointer(marker)
        if not pointer.startswith("gitdir: "):
            return ()
        boundary = boundary.resolve(strict=True)
        git_dir = (root / pointer.removeprefix("gitdir: ")).resolve(strict=True)
        if not git_dir.is_relative_to(boundary) or git_dir == boundary or not git_dir.is_dir():
            return ()
        common = (git_dir / read_pointer(git_dir / "commondir")).resolve(strict=True)
        if (not common.is_relative_to(boundary) or not common.is_dir()
                or common.name != ".git" or git_dir.parent != common / "worktrees"):
            return ()
        return tuple(dict.fromkeys((git_dir, common)))
    except (OSError, ValueError, RuntimeError):
        return ()


def _git_metadata_changed(git_dir: Path, path: Path) -> bool:
    try:
        parts = path.relative_to(git_dir).parts
    except ValueError:
        return False
    return (
        not parts
        or parts in (("HEAD",), ("index",), ("packed-refs",), ("config",), ("info", "exclude"))
        or parts[:2] == ("refs", "heads")
    )


def _event_type(change: Change) -> str | None:
    if change is Change.added:
        return "add"
    if change is Change.modified:
        return "change"
    if change is Change.deleted:
        return "unlink"
    return None


def _relative_event(root: Path, change: Change, raw_path: str) -> dict[str, str] | None:
    try:
        root_path = root.resolve()
    except (ValueError, OSError):
        return None
    return _resolved_relative_event(root_path, change, raw_path)


def _resolved_relative_event(root_path: Path, change: Change, raw_path: str) -> dict[str, str] | None:
    try:
        path = Path(raw_path)
        if not path.is_absolute():
            path = root_path / path
        path.resolve().relative_to(root_path)
        relative = path.relative_to(root_path)
        if ".." in relative.parts:
            return None
        rel = relative.as_posix()
    except (ValueError, OSError, RuntimeError):
        return None
    if not rel or rel == "." or rel.startswith("../"):
        return None
    if _git_metadata_changed(root_path / ".git", path):
        return {"type": "git-status", "relPath": ""}
    event_type = _event_type(change)
    if event_type is None:
        return None
    return {"type": event_type, "relPath": rel}


WatchFactory = Callable[..., AsyncIterator[set[tuple[Change, str]]]]


def _event_frames(
    root: Path, changes: set[tuple[Change, str]], stop: Any = None, git_dirs: tuple[Path, ...] = (),
) -> Iterator[list[dict[str, str]]]:
    try:
        root_path = root.resolve()
    except (ValueError, OSError):
        return
    events: list[dict[str, str]] = []
    git_changed = False
    for change, path in sorted(changes, key=lambda row: row[1]):
        if stop is not None and stop.is_set():
            return
        if any(_git_metadata_changed(directory, Path(path)) for directory in git_dirs):
            git_changed = True
            continue
        # Extra watcher roots contribute Git invalidations only.
        if any(Path(path).is_relative_to(directory) for directory in git_dirs):
            continue
        event = _resolved_relative_event(root_path, change, path)
        if event is not None:
            if event["type"] == "git-status":
                git_changed = True
                continue
            events.append(event)
            if len(events) == _MAX_EVENTS_PER_FRAME:
                yield events
                events = []
    if git_changed:
        events.append({"type": "git-status", "relPath": ""})
    if events:
        yield events


_WATCH_QUEUE_FRAMES = 4


async def threaded_awatch(
    *paths: Path | str,
    stop_event: asyncio.Event | None = None,
    _event_root: Path | None = None,
    _git_dirs: tuple[Path, ...] = (),
    **kwargs: Any,
) -> AsyncIterator[Any]:
    """Watch and prepare frames in one dedicated worker with bounded backpressure.

    Raw batches remain available to direct callers. The bridge supplies
    ``_event_root`` so sorting, symlink checks and 512-event framing happen
    before crossing to the loop; no anyio shared worker is held by a watch.
    """
    loop = asyncio.get_running_loop()
    queue: asyncio.Queue[Any] = asyncio.Queue(maxsize=_WATCH_QUEUE_FRAMES)
    stop = stop_event if stop_event is not None else asyncio.Event()
    # Unlike an asyncio.Event, this wakes the blocking watch safely across threads.
    worker_stop = threading.Event()
    done = object()

    def post(item: Any) -> bool:
        if stop.is_set() or worker_stop.is_set():
            return False
        put = queue.put(item)
        try:
            future = asyncio.run_coroutine_threadsafe(put, loop)
        except RuntimeError:
            put.close()
            return False
        while not stop.is_set() and not worker_stop.is_set():
            try:
                future.result(timeout=0.05)
                return True
            except concurrent.futures.TimeoutError:
                continue
            except concurrent.futures.CancelledError:
                return False
        future.cancel()
        return False

    def run() -> None:
        try:
            with _closing_watch(watch(*paths, stop_event=worker_stop, raise_interrupt=False, **kwargs)) as batches:
                for changes in batches:
                    if stop.is_set() or worker_stop.is_set():
                        break
                    frames = (changes,) if _event_root is None else _event_frames(_event_root, changes, worker_stop, _git_dirs)
                    for frame in frames:
                        if not post(frame):
                            return
        except BaseException as error:  # noqa: BLE001 — propagate to the coroutine
            post(error)
        else:
            post(done)

    async def relay_stop() -> None:
        await stop.wait()
        worker_stop.set()
        await queue.put(done)

    stop_task = asyncio.create_task(relay_stop())
    thread = threading.Thread(target=run, name="fs-watch", daemon=True)
    thread.start()
    try:
        while (item := await queue.get()) is not done:
            if isinstance(item, BaseException):
                raise item
            yield item
    finally:
        stop.set()
        worker_stop.set()
        stop_task.cancel()
        # Shield the join from stop_all and the bridge finally cancelling twice.
        joined = asyncio.create_task(asyncio.to_thread(thread.join))
        while not joined.done():
            try:
                await asyncio.shield(joined)
            except asyncio.CancelledError:
                continue
        await joined



class WorkspaceWatchHost:
    def __init__(
        self,
        *,
        max_per_operator: int = 16,
        watch_factory: WatchFactory = threaded_awatch,
    ) -> None:
        self.max_per_operator = max(1, max_per_operator)
        self._watch_factory = watch_factory
        self._active: dict[str, set[asyncio.Event]] = {}
        self._sockets: dict[asyncio.Event, WebSocket] = {}
        self._tasks: set[asyncio.Task[None]] = set()
        self._lock = asyncio.Lock()

    async def _reserve(self, operator_id: str) -> asyncio.Event:
        async with self._lock:
            active = self._active.setdefault(operator_id, set())
            if len(active) >= self.max_per_operator:
                raise FsWatchError("too many filesystem watches", "fs_watch_limit", _WATCH_CLOSE_LIMIT)
            stop_event = asyncio.Event()
            active.add(stop_event)
            return stop_event

    async def _release(self, operator_id: str, stop_event: asyncio.Event) -> None:
        async with self._lock:
            active = self._active.get(operator_id)
            if not active:
                return
            active.discard(stop_event)
            if not active:
                self._active.pop(operator_id, None)

    async def bridge_websocket(
        self,
        websocket: WebSocket,
        *,
        operator_id: str,
        root: Path,
        hide_meta_files: bool = True,
        workspace_root: Path | None = None,
    ) -> None:
        try:
            stop_event = await self._reserve(operator_id)
        except FsWatchError as error:
            await websocket.accept()
            await websocket.send_json({"type": "error", "code": error.code, "error": str(error)})
            await websocket.close(code=error.close_code)
            return
        await websocket.accept()
        git_dirs = await asyncio.to_thread(git_watch_dirs, root, workspace_root or root)
        watched = (root, *(p for p in git_dirs if not p.is_relative_to(root)))
        producer: asyncio.Task[None] | None = None
        consumer: asyncio.Task[None] | None = None
        try:
            async def produce() -> None:
                prepared = self._watch_factory is threaded_awatch
                extra = {"_event_root": root, "_git_dirs": git_dirs} if prepared else {}
                source = self._watch_factory(
                    *watched,
                    watch_filter=WorkspaceWatchFilter(
                        hide_meta_files=hide_meta_files, git_dirs=git_dirs,
                    ),
                    debounce=100,
                    step=50,
                    stop_event=stop_event,
                    rust_timeout=500,
                    recursive=True,
                    ignore_permission_denied=True,
                    **extra,
                )
                async with aclosing(source):
                    async for changes in source:
                        if prepared:
                            frames = (changes,)
                        else:
                            # Custom factories keep their raw-batch contract. Default
                            # production watches do this in their dedicated worker.
                            frames = await asyncio.to_thread(lambda: list(_event_frames(root, changes, stop_event, git_dirs)))
                        for events in frames:
                            await websocket.send_json({"type": "events", "events": events})

            async def consume() -> None:
                while True:
                    message = await websocket.receive()
                    if message.get("type") == "websocket.disconnect":
                        return

            producer = asyncio.create_task(produce())
            consumer = asyncio.create_task(consume())
            self._tasks.update({producer, consumer})
            self._sockets[stop_event] = websocket
            await asyncio.sleep(0)
            ready: dict[str, Any] = {"type": "ready", "protocol": 1}
            if git_dirs:
                ready["git_status"] = True
            await websocket.send_json(ready)
            done, pending = await asyncio.wait(
                {producer, consumer},
                return_when=asyncio.FIRST_COMPLETED,
            )
            for task in pending:
                task.cancel()
            await asyncio.gather(*pending, return_exceptions=True)
            for task in done:
                if task.cancelled():
                    continue
                error = task.exception()
                if error is None or isinstance(error, WebSocketDisconnect):
                    continue
                if isinstance(error, asyncio.CancelledError):
                    continue
                if isinstance(error, FsWatchError):
                    raise error
                try:
                    await websocket.send_json(
                        {"type": "error", "code": "fs_watch_failed", "error": str(error)}
                    )
                finally:
                    await websocket.close(code=_WATCH_CLOSE_ERROR)
        except WebSocketDisconnect:
            pass
        except FsWatchError as error:
            try:
                await websocket.send_json({"type": "error", "code": error.code, "error": str(error)})
                await websocket.close(code=error.close_code)
            except Exception:
                pass
        finally:
            stop_event.set()
            for task in (producer, consumer):
                if task is not None:
                    task.cancel()
                    self._tasks.discard(task)
            await asyncio.gather(*(task for task in (producer, consumer) if task is not None), return_exceptions=True)
            self._sockets.pop(stop_event, None)
            await self._release(operator_id, stop_event)

    async def stop_all(self) -> None:
        async with self._lock:
            events = [event for active in self._active.values() for event in active]
            tasks = list(self._tasks)
        for event in events:
            event.set()
            websocket = self._sockets.get(event)
            if websocket is not None:
                try:
                    await websocket.close(code=1001)
                except Exception:
                    pass
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        async with self._lock:
            self._tasks.clear()
            self._active.clear()


__all__ = ["FsWatchError", "WorkspaceWatchFilter", "WorkspaceWatchHost", "_relative_event"]
