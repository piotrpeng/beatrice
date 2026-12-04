"""按 operator 分的 daemon 启动锁，cc-mgr / codex / ssh helper 共用。

同一 operator 的并发调用共用一把锁，防止两条连接都判定「没在跑」各自 spawn、
抢同一个 socket 路径；不同 operator 互不排队——A 冷启动要等 15s，不该让 B 的
健康 daemon 也跟着等。
"""

from __future__ import annotations

import contextlib
import threading
from collections.abc import Iterable, Iterator


class OperatorSpawnLocks:
    def __init__(self) -> None:
        self._locks: dict[str, threading.Lock] = {}
        self._guard = threading.Lock()

    def lock(self, operator_id: str) -> threading.Lock:
        with self._guard:
            return self._locks.setdefault(operator_id, threading.Lock())

    @contextlib.contextmanager
    def all(self, operator_ids: Iterable[str]) -> Iterator[None]:
        """一次拿齐多个 operator 的锁（升级停机用），排序后依次拿，不会死锁。"""
        with contextlib.ExitStack() as stack:
            for operator_id in sorted(set(operator_ids)):
                stack.enter_context(self.lock(operator_id))
            yield
