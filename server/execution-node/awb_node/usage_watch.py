"""Wake metering on changes to engine ledger files, with scans for recovery."""
from __future__ import annotations

import asyncio
import logging
from pathlib import Path
from collections.abc import Callable

from awb_node.usage_meter import LEDGER_NAME
from awb_node.workspace.fs_watch import threaded_awatch

log = logging.getLogger("awb.usage_meter")


class UsageFileWatch:
    def __init__(self, on_activity: Callable[[str], None] | None = None) -> None:
        self._loop = asyncio.get_running_loop()
        self._tasks: dict[tuple[str, Path], asyncio.Task[None]] = {}
        self._pending: set[str] = set()
        self.event = asyncio.Event()
        self._closed = False
        self._on_activity = on_activity

    def attach(self, operator_id: str, root: Path, directory: Path, *, recursive: bool) -> None:
        """Engine hosts call this after the protected daemon directory is ready."""
        if not self._closed:
            self._loop.call_soon_threadsafe(self._start, operator_id, root, directory, recursive)

    def _start(self, operator_id: str, root: Path, directory: Path, recursive: bool) -> None:
        key = operator_id, directory
        if self._closed or key in self._tasks:
            return
        try:
            # Only subscribe to the engine paths inside this operator's own tree.
            if directory.is_symlink() or not directory.is_dir():
                return
            directory.resolve(strict=True).relative_to(root.resolve(strict=True))
        except (OSError, ValueError):
            return
        task = self._loop.create_task(self._watch(operator_id, directory, recursive))
        self._tasks[key] = task
        def done(finished):
            if self._tasks.get(key) is finished:
                self._tasks.pop(key, None)
        task.add_done_callback(done)
        self._mark(operator_id)

    def detach(self, operator_id: str, directory: Path) -> None:
        if not self._closed:
            self._loop.call_soon_threadsafe(self._detach, operator_id, directory)

    def _detach(self, operator_id: str, directory: Path) -> None:
        task = self._tasks.pop((operator_id, directory), None)
        if task is not None:
            task.cancel()
            self._mark(operator_id)

    def _mark(self, operator_id: str) -> None:
        self._pending.add(operator_id)
        self.event.set()
        if self._on_activity is not None:
            self._on_activity(operator_id)

    async def _watch(self, operator_id: str, directory: Path, recursive: bool) -> None:
        def is_ledger(_change: object, path: str) -> bool:
            name = Path(path).name
            return name == LEDGER_NAME if not recursive else name.startswith("rollout-") and name.endswith(".jsonl")

        try:
            async for _ in threaded_awatch(directory, recursive=recursive, watch_filter=is_ledger, debounce=350):
                self._mark(operator_id)
        except OSError:
            log.warning("could not watch an engine ledger for %s", operator_id, exc_info=True)

    def take(self) -> set[str]:
        pending, self._pending = self._pending, set()
        self.event.clear()
        return pending

    async def stop(self) -> None:
        self._closed = True
        tasks = list(self._tasks.values())
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
