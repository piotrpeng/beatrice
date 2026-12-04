from __future__ import annotations

import tempfile
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from awb_common.engine import ENGINE_CLAUDE, ENGINE_CODEX
from awb_cp.model_catalog import ModelCatalogSnapshotManager
from test_control_plane import sqlite_control_store


class ModelCatalogSnapshotTests(unittest.TestCase):
    def setUp(self) -> None:
        self.store = sqlite_control_store()
        self.now = datetime(2026, 8, 18, 12, 0, tzinfo=timezone.utc)
        self.calls = 0

    def manager(self, fetch=None) -> ModelCatalogSnapshotManager:
        def default_fetch():
            self.calls += 1
            return {"source": "gateway", "models": [{"id": "model-a"}]}, "node_a"

        return ModelCatalogSnapshotManager(
            self.store,
            fetch or default_fetch,
            ttl_seconds=300,
            now=lambda: self.now,
        )

    @staticmethod
    def _refresh(manager: ModelCatalogSnapshotManager) -> dict:
        """C1 契约：refresh 立即返回 pending，收敛发生在后台；等它落地再读结果。"""
        manager.refresh()
        manager.wait_for_idle(5)
        return manager.get()

    def test_first_get_refreshes_once_and_persists(self) -> None:
        manager = self.manager()
        first = manager.get()
        self.assertIn(first["catalog_meta"]["ready"], (True, False))
        manager.wait_for_idle(2)
        ready = manager.get()
        self.assertTrue(ready["catalog_meta"]["ready"])
        self.assertEqual(ready["catalog"]["models"][0]["id"], "model-a")
        self.assertEqual(self.calls, 1)

        restored = self.manager()
        restored_ready = restored.get()
        self.assertTrue(restored_ready["catalog_meta"]["ready"])
        self.assertEqual(self.calls, 1)

    def test_stale_refresh_failure_keeps_last_success(self) -> None:
        manager = self.manager()
        self._refresh(manager)
        self.now += timedelta(seconds=301)

        def failed_fetch():
            raise RuntimeError("node offline")

        failing = self.manager(failed_fetch)
        stale = failing.get()
        self.assertTrue(stale["catalog_meta"]["ready"])
        self.assertTrue(stale["catalog_meta"]["stale"])
        failing.wait_for_idle(2)
        after = failing.get()
        self.assertEqual(after["catalog"]["models"][0]["id"], "model-a")
        self.assertEqual(after["catalog_meta"]["last_error"], "node offline")

    def test_single_flight_background_refresh(self) -> None:
        def slow_fetch():
            self.calls += 1
            time.sleep(0.05)
            return {"source": "gateway", "auth_mode": "gateway", "models": [{"id": "model-a"}]}, "node_a"

        manager = self.manager(slow_fetch)
        self.assertTrue(manager.refresh_background())
        self.assertFalse(manager.refresh_background())
        manager.wait_for_idle(2)
        self.assertEqual(self.calls, 1)

    def test_unlabeled_catalog_is_not_served_as_current_mode(self) -> None:
        self.store.set_platform_setting(
            "model.catalog.snapshot",
            {
                "by_mode": {
                    "gateway": {
                        "catalog": {"models": [{"id": "claude-sonnet-4-5"}]},
                        "auth_mode": "gateway",
                        "stale": False,
                        "fetched_at": self.now.isoformat(timespec="seconds"),
                        "expires_at": (self.now + timedelta(seconds=300)).isoformat(timespec="seconds"),
                    }
                }
            },
        )
        result = self.manager(lambda: (_ for _ in ()).throw(RuntimeError("do not refresh"))).get()
        ids = [m["id"] for m in (result["catalog"].get("models") or [])]
        self.assertNotIn("claude-sonnet-4-5", ids)
        self.assertFalse(result["catalog_meta"]["ready"])

    def test_unlabeled_refresh_does_not_poison_gateway_after_subscription(self) -> None:
        mode = {"value": "claude_subscription"}

        def fetch():
            self.calls += 1
            if mode["value"] == "claude_subscription":
                return {
                    "source": "anthropic",
                    "auth_mode": "claude_subscription",
                    "models": [{"id": "claude-sonnet-4-5"}],
                }, "node_a"
            return {"models": [{"id": "claude-sonnet-4-5"}]}, "node_a"

        manager = ModelCatalogSnapshotManager(
            self.store,
            fetch,
            ttl_seconds=300,
            now=lambda: self.now,
            current_mode=lambda: mode["value"],
        )
        self._refresh(manager)
        self.assertEqual(manager.get()["catalog"]["models"][0]["id"], "claude-sonnet-4-5")

        mode["value"] = "gateway"
        switched = manager.get()
        ids = [m["id"] for m in (switched["catalog"].get("models") or [])]
        self.assertNotIn("claude-sonnet-4-5", ids)
        self.assertFalse(switched["catalog_meta"]["ready"])

        # get() 发现桶不匹配会顺手起一轮后台刷新;等它落地后再显式刷一轮,
        # 验「未标 source/auth_mode 的目录被拒绝并记 last_error」这一行为本身。
        manager.wait_for_idle(2)
        self._refresh(manager)
        after = manager.get()
        ids = [m["id"] for m in (after["catalog"].get("models") or [])]
        self.assertNotIn("claude-sonnet-4-5", ids)
        self.assertEqual(after["catalog_meta"]["last_error"], "refreshed catalog has no auth_mode or source")

        mode["value"] = "claude_subscription"
        self.assertEqual(manager.get()["catalog"]["models"][0]["id"], "claude-sonnet-4-5")

    def test_secret_fields_are_removed(self) -> None:
        manager = self.manager(lambda: ({
            "models": [{"id": "model-a", "token": "secret"}],
            "api_key": "secret",
            "source": "gateway",
            "auth_mode": "gateway",
        }, "node_a"))
        result = self._refresh(manager)
        self.assertNotIn("api_key", result["catalog"])
        self.assertNotIn("token", result["catalog"]["models"][0])

    def test_mode_switch_does_not_serve_other_catalog(self) -> None:
        mode = {"value": "gateway"}

        def fetch():
            self.calls += 1
            if mode["value"] == "gateway":
                return {"source": "gateway", "auth_mode": "gateway", "models": [{"id": "deepseek-v4-flash"}]}, "node_a"
            return {"source": "anthropic", "auth_mode": "claude_subscription", "models": [{"id": "claude-sonnet-4-5"}]}, "node_a"

        manager = ModelCatalogSnapshotManager(
            self.store,
            fetch,
            ttl_seconds=300,
            now=lambda: self.now,
            current_mode=lambda: mode["value"],
        )
        self._refresh(manager)
        self.assertEqual(manager.get()["catalog"]["models"][0]["id"], "deepseek-v4-flash")

        mode["value"] = "claude_subscription"
        switched = manager.get()
        if switched["catalog"]:
            self.assertEqual(switched["catalog"]["models"][0]["id"], "claude-sonnet-4-5")
        else:
            self.assertFalse(switched["catalog_meta"]["ready"])
            manager.wait_for_idle(2)
            switched = manager.get()
            self.assertEqual(switched["catalog"]["models"][0]["id"], "claude-sonnet-4-5")
        restored = manager.get()
        self.assertEqual(restored["catalog"]["models"][0]["id"], "claude-sonnet-4-5")

        mode["value"] = "gateway"
        back = manager.get()
        self.assertEqual(back["catalog"]["models"][0]["id"], "deepseek-v4-flash")


class ModelCatalogEngineDimensionTests(unittest.TestCase):
    """engine 维度分桶不能串味:claude / codex 两份目录必须互不可见。"""

    def setUp(self) -> None:
        self.store = sqlite_control_store()
        self.now = datetime(2026, 8, 18, 12, 0, tzinfo=timezone.utc)

    def _manager(self, fetch, *, engine: str) -> ModelCatalogSnapshotManager:
        return ModelCatalogSnapshotManager(
            self.store,
            fetch,
            ttl_seconds=300,
            now=lambda: self.now,
            engine=engine,
        )

    @staticmethod
    def _refresh(manager: ModelCatalogSnapshotManager) -> dict:
        """C1 契约：refresh 立即返回 pending；等后台收敛再读结果。"""
        manager.refresh()
        manager.wait_for_idle(5)
        return manager.get()

    def test_claude_and_codex_share_store_without_leaking_models(self) -> None:
        claude_mgr = self._manager(
            lambda: (
                {"source": "gateway", "auth_mode": "gateway", "engine": "claude", "models": [{"id": "claude-x"}]},
                "node_a",
            ),
            engine=ENGINE_CLAUDE,
        )
        codex_mgr = self._manager(
            lambda: (
                {"source": "gateway", "auth_mode": "gateway", "engine": "codex", "models": [{"id": "codex-y"}]},
                "node_a",
            ),
            engine=ENGINE_CODEX,
        )

        self._refresh(claude_mgr)
        self._refresh(codex_mgr)

        claude_ids = [m["id"] for m in claude_mgr.get()["catalog"]["models"]]
        codex_ids = [m["id"] for m in codex_mgr.get()["catalog"]["models"]]
        self.assertEqual(claude_ids, ["claude-x"])
        self.assertEqual(codex_ids, ["codex-y"])
        self.assertNotIn("codex-y", claude_ids)
        self.assertNotIn("claude-x", codex_ids)

        # 同一份 store 换一个新实例读回来也一样分得开(不是进程内缓存凑巧对了)。
        reread_claude = self._manager(lambda: (_ for _ in ()).throw(RuntimeError("no refetch")), engine=ENGINE_CLAUDE)
        reread_codex = self._manager(lambda: (_ for _ in ()).throw(RuntimeError("no refetch")), engine=ENGINE_CODEX)
        self.assertEqual([m["id"] for m in reread_claude.get()["catalog"]["models"]], ["claude-x"])
        self.assertEqual([m["id"] for m in reread_codex.get()["catalog"]["models"]], ["codex-y"])

    def test_wrong_engine_fetch_is_rejected_not_served(self) -> None:
        # claude 实例的 fetch_catalog 接错了源,返回了 codex 的数据。
        claude_mgr = self._manager(
            lambda: (
                {"source": "gateway", "auth_mode": "gateway", "engine": "codex", "models": [{"id": "codex-y"}]},
                "node_a",
            ),
            engine=ENGINE_CLAUDE,
        )
        self._refresh(claude_mgr)
        result = claude_mgr.get()
        ids = [m["id"] for m in (result["catalog"].get("models") or [])]
        self.assertNotIn("codex-y", ids)
        self.assertFalse(result["catalog_meta"]["ready"])
        self.assertIn("engine=codex", result["catalog_meta"]["last_error"] or "")

    def test_missing_engine_tag_defaults_to_this_instance_engine(self) -> None:
        # 向后兼容:engine 维度上线前写入的数据没有 "engine" 键,按本实例的引擎解释,
        # 不当成"取不到就退回 claude"的运行时兜底 —— codex 实例照样能正常收进自己的桶。
        codex_mgr = self._manager(
            lambda: ({"source": "gateway", "auth_mode": "gateway", "models": [{"id": "legacy-model"}]}, "node_a"),
            engine=ENGINE_CODEX,
        )
        self._refresh(codex_mgr)
        result = codex_mgr.get()
        self.assertTrue(result["catalog_meta"]["ready"])
        self.assertEqual(result["catalog_meta"]["engine"], "codex")
        self.assertEqual(result["catalog"]["models"][0]["id"], "legacy-model")

    def test_default_engine_is_claude(self) -> None:
        # engine kwarg 不传时行为与加入这个维度之前完全一致。
        manager = ModelCatalogSnapshotManager(
            self.store,
            lambda: ({"source": "gateway", "auth_mode": "gateway", "models": [{"id": "model-a"}]}, "node_a"),
            ttl_seconds=300,
            now=lambda: self.now,
        )
        self.assertEqual(manager.engine, ENGINE_CLAUDE)
        self._refresh(manager)
        self.assertEqual(manager.get()["catalog_meta"]["engine"], "claude")


class CatalogDegradedReadGuardTests(unittest.TestCase):
    """读不到上游时目录刷新必须按失败处理，不能当成「上游把模型都下架了」。

    这条链原先会清空分组：网关挂掉 → 刷新拿到空目录 → 空目录与上次目录的差集是
    全集 → 分组绑定被全删；网关恢复后再刷新也没有任何回补依据（绑定行里没记它原
    来属于哪个分组）。所以判据落在「降级产物不覆盖上次成功目录」这一条上。
    """

    def setUp(self) -> None:
        self.store = sqlite_control_store()
        self.now = datetime(2026, 8, 18, 12, 0, tzinfo=timezone.utc)

    def _manager(self, fetch) -> ModelCatalogSnapshotManager:
        return ModelCatalogSnapshotManager(
            self.store,
            fetch,
            ttl_seconds=300,
            now=lambda: self.now,
            current_mode=lambda: "gateway",
            engine=ENGINE_CLAUDE,
        )

    @staticmethod
    def _refresh(manager: ModelCatalogSnapshotManager) -> dict:
        """C1 契约：refresh 立即返回 pending；等后台收敛再读结果。"""
        manager.refresh()
        manager.wait_for_idle(5)
        return manager.get()

    def _seed_good_catalog(self) -> None:
        good = self._manager(
            lambda: (
                {
                    "source": "gateway",
                    "auth_mode": "gateway",
                    "engine": "claude",
                    "models": [{"id": "a"}, {"id": "b"}, {"id": "c"}],
                },
                "n",
            )
        )
        self._refresh(good)

    def _refresh_with(self, payload: dict) -> dict:
        return self._refresh(self._manager(lambda: (payload, "n")))

    def test_gateway_unavailable_keeps_last_success_catalog(self) -> None:
        """网关不可达时目录保持上一次成功那份，并标 stale + 记原因。"""
        self._seed_good_catalog()
        resp = self._refresh_with(
            {
                "source": "unavailable",
                "auth_mode": "gateway",
                "engine": "claude",
                "error": "gateway probe failed: timed out",
                "models": [],
            }
        )
        self.assertEqual(
            [m["id"] for m in resp["catalog"]["models"]], ["a", "b", "c"]
        )
        self.assertTrue(resp["catalog_meta"]["stale"])
        self.assertIn("degraded catalog", resp["catalog_meta"]["last_error"])
        self.assertIn("timed out", resp["catalog_meta"]["last_error"])

    def test_stale_cache_catalog_does_not_overwrite(self) -> None:
        """``*-stale``（拿旧缓存顶上）同样不该被当成新目录。"""
        self._seed_good_catalog()
        resp = self._refresh_with(
            {
                "source": "gateway-stale",
                "auth_mode": "gateway",
                "engine": "claude",
                "error": "gateway HTTP 503",
                "models": [{"id": "a"}],
            }
        )
        self.assertEqual(
            [m["id"] for m in resp["catalog"]["models"]], ["a", "b", "c"]
        )
        self.assertTrue(resp["catalog_meta"]["stale"])

    def test_subscription_static_fallback_does_not_overwrite(self) -> None:
        """订阅模式官方目录拉不到、回落内置静态列表时，真实订阅目录不能被换掉。"""
        store = self.store
        now = self.now
        sub = ModelCatalogSnapshotManager(
            store,
            lambda: (
                {
                    "source": "anthropic",
                    "auth_mode": "claude_subscription",
                    "engine": "claude",
                    "models": [{"id": "claude-sonnet-4-5"}, {"id": "claude-opus-4-1"}],
                },
                "n",
            ),
            ttl_seconds=300,
            now=lambda: now,
            current_mode=lambda: "claude_subscription",
            engine=ENGINE_CLAUDE,
        )
        self._refresh(sub)
        resp = ModelCatalogSnapshotManager(
            store,
            lambda: (
                {
                    "source": "static:no_oauth",
                    "auth_mode": "claude_subscription",
                    "engine": "claude",
                    "models": [{"id": "claude-sonnet-4-5"}],
                },
                "n",
            ),
            ttl_seconds=300,
            now=lambda: now,
            current_mode=lambda: "claude_subscription",
            engine=ENGINE_CLAUDE,
        )
        resp = self._refresh(resp)
        self.assertTrue(resp["catalog_meta"]["stale"])

    def test_codex_subscription_official_catalog_is_stored(self) -> None:
        """Codex 订阅的官方目录（chatgpt）当新目录存；拿旧缓存顶上的（chatgpt-stale）不覆盖。"""
        def manager(source: str, ids: list[str]) -> ModelCatalogSnapshotManager:
            return ModelCatalogSnapshotManager(
                self.store,
                lambda: (
                    {
                        "source": source,
                        "auth_mode": "claude_subscription",
                        "engine": "codex",
                        "models": [{"id": i} for i in ids],
                    },
                    "n",
                ),
                ttl_seconds=300,
                now=lambda: self.now,
                current_mode=lambda: "claude_subscription",
                engine=ENGINE_CODEX,
            )

        resp = self._refresh(manager("chatgpt", ["gpt-a", "gpt-b"]))
        self.assertEqual([m["id"] for m in resp["catalog"]["models"]], ["gpt-a", "gpt-b"])
        self.assertFalse(resp["catalog_meta"]["stale"])
        resp = self._refresh(manager("chatgpt-stale", ["gpt-a"]))
        self.assertEqual([m["id"] for m in resp["catalog"]["models"]], ["gpt-a", "gpt-b"])
        self.assertTrue(resp["catalog_meta"]["stale"])

    def test_authoritative_refresh_does_replace_catalog(self) -> None:
        """对照：真读到上游时照常替换（否则上面的测试只是「什么都不更新」的空转）。"""
        self._seed_good_catalog()
        resp = self._refresh_with(
            {
                "source": "gateway",
                "auth_mode": "gateway",
                "engine": "claude",
                "models": [{"id": "a"}, {"id": "b"}],
            }
        )
        self.assertEqual([m["id"] for m in resp["catalog"]["models"]], ["a", "b"])
        self.assertFalse(resp["catalog_meta"]["stale"])
        self.assertIsNone(resp["catalog_meta"]["last_error"])

    def test_degraded_refresh_does_not_mutate_group_bindings(self) -> None:
        """端到端：网关挂掉再恢复，分组绑定必须一个不少（就是这次报的现象）。"""
        store = self.store
        group = store.create_model_group(name="g")
        store.set_model_group_models(
            group["id"], {"claude": ["a", "b", "c"]}
        )
        upstream = {"up": True}

        def fetch():
            if upstream["up"]:
                return {
                    "source": "gateway",
                    "auth_mode": "gateway",
                    "engine": "claude",
                    "models": [{"id": "a"}, {"id": "b"}, {"id": "c"}],
                }, "n"
            return {
                "source": "unavailable",
                "auth_mode": "gateway",
                "engine": "claude",
                "error": "connection refused",
                "models": [],
            }, "n"

        mgr = ModelCatalogSnapshotManager(
            store,
            fetch,
            ttl_seconds=0,
            now=lambda: self.now,
            current_mode=lambda: "gateway",
            engine=ENGINE_CLAUDE,
        )
        self._refresh(mgr)
        upstream["up"] = False
        self._refresh(mgr)
        upstream["up"] = True
        self._refresh(mgr)
        after = store.get_model_group(group["id"])
        self.assertIsNotNone(after)
        self.assertEqual(after["model_ids"], {"claude": ["a", "b", "c"]})


if __name__ == "__main__":
    unittest.main()
