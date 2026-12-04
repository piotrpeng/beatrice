"""C1 存储分桶（冻结决策）：两个引擎的目录绝不能共用一个 JSON 做 read-modify-write。

旧实现里 Claude 与 Codex 的快照都写进 ``model.catalog.snapshot`` 这一个 platform
setting：两个引擎的后台刷新线程各自「读整份 → 改自己那桶 → 写回整份」，谁后写谁
赢——并发时 Claude 的目录能被 Codex 的回写抹掉（另一桶回到旧值），反之亦然。
新契约：每个引擎一个独立的 setting key，写路径互不相交。
"""

from __future__ import annotations

import threading
import time
import unittest
from datetime import datetime, timezone
from typing import Any

from awb_common.engine import ENGINE_CLAUDE, ENGINE_CODEX
from awb_cp.model_catalog import (
    MODEL_CATALOG_SNAPSHOT_KEY_PREFIX,
    ModelCatalogSnapshotManager,
)
from test_control_plane import sqlite_control_store


class _KeyedStore:
    """记录每次写的 key，让测试能断言「两引擎写的是不同 key」。"""

    def __init__(self) -> None:
        self.store = sqlite_control_store()
        self.written_keys: list[str] = []
        self.lock = threading.Lock()

    def get_platform_setting(self, key: str) -> Any | None:
        return self.store.get_platform_setting(key)

    def set_platform_setting(self, key: str, value: Any, *, updated_by: str | None = None) -> None:
        with self.lock:
            self.written_keys.append(key)
        self.store.set_platform_setting(key, value, updated_by=updated_by)


def _catalog(engine: str, model_id: str) -> tuple[dict, str]:
    return (
        {"source": "gateway", "auth_mode": "gateway", "engine": engine, "models": [{"id": model_id}]},
        "node_a",
    )


class EngineScopedStorageTests(unittest.TestCase):
    def setUp(self) -> None:
        self.store = _KeyedStore()
        self.now = datetime(2026, 8, 18, 12, 0, tzinfo=timezone.utc)

    def _manager(self, engine: str, model_id: str) -> ModelCatalogSnapshotManager:
        return ModelCatalogSnapshotManager(
            self.store,
            lambda: _catalog(engine, model_id),
            ttl_seconds=300,
            now=lambda: self.now,
            engine=engine,
        )

    def test_engines_write_distinct_keys(self) -> None:
        claude = self._manager(ENGINE_CLAUDE, "claude-x")
        codex = self._manager(ENGINE_CODEX, "codex-y")
        claude.refresh()
        codex.refresh()
        claude.wait_for_idle(5)
        codex.wait_for_idle(5)
        self.assertEqual(
            sorted(self.store.written_keys),
            sorted(
                {
                    f"{MODEL_CATALOG_SNAPSHOT_KEY_PREFIX}.{ENGINE_CLAUDE}",
                    f"{MODEL_CATALOG_SNAPSHOT_KEY_PREFIX}.{ENGINE_CODEX}",
                }
            ),
        )

    def test_engine_refresh_does_not_touch_other_engine_bucket(self) -> None:
        """Codex 刷新必须原样保留 Claude 的桶——旧实现整份回写会把它抹回旧值。"""
        claude = self._manager(ENGINE_CLAUDE, "claude-v1")
        codex = self._manager(ENGINE_CODEX, "codex-v1")
        # refresh() 只起后台线程就返回，每步都要等落地：不等的话 claude 的 v1 线程可能
        # 晚于 claude2 的 v2 写入，codex 的第二次刷新也可能被 singleflight 吞掉。
        for manager in (claude, codex):
            manager.refresh()
            manager.wait_for_idle(5)

        # claude 换了目录（v2），随后 codex 再刷一次。
        claude2 = ModelCatalogSnapshotManager(
            self.store,
            lambda: _catalog(ENGINE_CLAUDE, "claude-v2"),
            ttl_seconds=300,
            now=lambda: self.now,
            engine=ENGINE_CLAUDE,
        )
        for manager in (claude2, codex):
            manager.refresh()
            manager.wait_for_idle(5)

        reread_claude = ModelCatalogSnapshotManager(
            self.store,
            lambda: (_ for _ in ()).throw(AssertionError("must not refetch")),
            ttl_seconds=300,
            now=lambda: self.now,
            engine=ENGINE_CLAUDE,
        )
        self.assertEqual(
            [m["id"] for m in reread_claude.get()["catalog"]["models"]],
            ["claude-v2"],
            "codex 的刷新把 claude 的目录抹回了旧值——存储没有按引擎分 key",
        )

    def test_key_scoping_survives_manager_recreation(self) -> None:
        manager = self._manager(ENGINE_CLAUDE, "claude-x")
        manager.refresh()
        manager.wait_for_idle(5)
        self.assertIsNotNone(
            self.store.get_platform_setting(
                f"{MODEL_CATALOG_SNAPSHOT_KEY_PREFIX}.{ENGINE_CLAUDE}"
            )
        )


if __name__ == "__main__":
    unittest.main()
