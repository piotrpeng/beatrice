"""C1（冻结决策）管理端 HTTP 面：目录刷新 RPC 立即返回 pending，后台收敛。

旧实现把「等节点回报 applied（0.5s 轮询，最长 30s）+ 逐节点串行 RPC」全放在请求
线程里，最坏 45s+，点什么卡什么。新契约：

- 刷新 RPC 立即返回（pending/loading 标志在 catalog_meta 里）；
- 探节点 + 收敛在后台 singleflight 里跑，同引擎并发刷新去重；
- 120 秒未收敛由看门狗记明确失败（last_error），last-good 目录原样保留；
- 两引擎各写各的存储 key，绝不在同一个 JSON 上做 read-modify-write。
"""

from __future__ import annotations

import json
import tempfile
import threading
import time
import unittest
from pathlib import Path
from typing import Any
from unittest.mock import patch

from awb_common.config import Settings
from awb_cp.app import create_control_plane_app
from awb_cp.model_catalog import MODEL_CATALOG_REFRESH_TIMEOUT_SEC
from test_control_plane import sqlite_control_store


class _NodeResponse:
    def __init__(self, payload: dict) -> None:
        self.payload = payload

    def __enter__(self) -> "_NodeResponse":
        return self

    def __exit__(self, *_: object) -> None:
        return None

    def read(self) -> bytes:
        return json.dumps(self.payload).encode("utf-8")


def _catalog_result(
    model_id: str = "claude-sonnet-4-5",
    *,
    source: str = "gateway",
    auth_mode: str = "gateway",
    engine: str | None = None,
    error: str | None = None,
) -> dict:
    catalog = {
        "source": source,
        "auth_mode": auth_mode,
        "models": [] if not model_id else [{"id": model_id}],
    }
    if engine is not None:
        catalog["engine"] = engine
    if error is not None:
        catalog["error"] = error
    return {"result": {"catalog": catalog}}


class ModelCatalogRefreshRpcTests(unittest.TestCase):
    def _app_client(self, store, urlopen) -> _PatchedClient:
        """在 patch 生效期内建 TestClient。"""
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        settings = Settings(
            role="control-plane",
            data_dir=Path(tmp.name),
            admin_token="admin-test",
            control_signing_key_path=Path(tmp.name) / "signing.key",
        )
        with patch("awb_cp.control_store.ControlStore", return_value=store):
            app = create_control_plane_app(settings)
        return _PatchedClient(app, urlopen)

    def _applied_node(self, service, store, name: str) -> dict:
        node = service.create_node(name=name, public_url=f"https://{name}.example")["node"]
        revision = int(service.runtime_config()["revision"])
        store.update_node(
            node["id"],
            status="online",
            desired_config_revision=revision,
            applied_config_revision=revision,
            config_sync_status="applied",
        )
        return node

    def test_refresh_rpc_returns_immediately_with_pending(self) -> None:
        """点刷新：RPC 在节点还在慢慢回答时就返回，目录位先给 pending。"""
        store = sqlite_control_store()
        requests: list[dict] = []
        release = threading.Event()

        def urlopen(request, timeout=None):
            body = json.loads(request.data)
            requests.append(body)
            # 节点 3 秒后才回答——旧实现在请求线程里等它，这条断言立刻红。
            release.wait(3)
            return _NodeResponse(_catalog_result())

        with self._app_client(store, urlopen) as (client, service):
            self._applied_node(service, store, "slow-node")
            headers = {"Authorization": "Bearer admin-test"}
            started = time.monotonic()
            response = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_global_model_catalog_refresh", "params": {}},
            )
            elapsed = time.monotonic() - started
            release.set()

            self.assertEqual(response.status_code, 200, response.text)
            self.assertLess(elapsed, 1.0, f"刷新 RPC 耗时 {elapsed:.2f}s——还在请求线程里等节点")
            result = response.json()["result"]
            self.assertTrue(result["catalog_meta"]["loading"])
            self.assertTrue(result["catalog_meta"]["pending"])

            # 后台收敛：singleflight 等它落地，然后设置里能看到目录。
            client.app.state.model_catalog_snapshots.wait_for_idle(5)
            settings = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_platform_settings_get", "params": {}},
            ).json()["result"]
            self.assertEqual(settings["catalog"]["source"], "gateway")
            self.assertTrue(settings["catalog_meta"]["ready"])
            self.assertFalse(settings["catalog_meta"]["loading"])

    def test_concurrent_refresh_rpcs_singleflight_one_node_call(self) -> None:
        """同引擎并发刷新去重：两个管理员同时点，节点只被探一次。"""
        store = sqlite_control_store()
        requests: list[dict] = []
        release = threading.Event()

        def urlopen(request, timeout=None):
            body = json.loads(request.data)
            requests.append(body)
            release.wait(3)
            return _NodeResponse(_catalog_result())

        with self._app_client(store, urlopen) as (client, service):
            self._applied_node(service, store, "dedup-node")
            headers = {"Authorization": "Bearer admin-test"}
            # 两连击都落在第一轮还在跑的窗口里（release 未 set）：
            # 第二发必须命中 singleflight，节点只被探一次。
            first = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_global_model_catalog_refresh", "params": {}},
            )
            second = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_global_model_catalog_refresh", "params": {}},
            )
            release.set()
            client.app.state.model_catalog_snapshots.wait_for_idle(5)
            self.assertEqual(first.status_code, 200, first.text)
            self.assertEqual(second.status_code, 200, second.text)
            # 只数 claude 引擎的刷新：codex 空桶在 settings_get 里会自己起后台刷新，
            # 那是另一条链路的合法调用，与「claude 并发刷新去重」无关。
            catalog_refreshes = [
                row for row in requests
                if row["method"] == "model_catalog_refresh"
                and not (row.get("params") or {}).get("engine")
            ]
            self.assertEqual(len(catalog_refreshes), 1)

    def test_pending_node_converges_in_background(self) -> None:
        """节点还没回报 applied：RPC 先回 pending，后台等它应用完再收敛。

        旧契约是「请求线程里等节点」，这里改判：请求立刻回来，收敛发生在后台。
        """
        store = sqlite_control_store()

        def urlopen(request, timeout=None):
            return _NodeResponse(_catalog_result())

        with self._app_client(store, urlopen) as (client, service):
            revision = int(service.runtime_config()["revision"])
            node = service.create_node(name="late", public_url="https://late.example")["node"]
            store.update_node(
                node["id"],
                status="online",
                desired_config_revision=revision,
                applied_config_revision=0,
                config_sync_status="pending",
            )

            def apply_soon() -> None:
                time.sleep(0.3)
                store.update_node(
                    node["id"],
                    status="online",
                    desired_config_revision=revision,
                    applied_config_revision=revision,
                    config_sync_status="applied",
                )

            threading.Thread(target=apply_soon, daemon=True).start()
            headers = {"Authorization": "Bearer admin-test"}
            response = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_global_model_catalog_refresh", "params": {}},
            )
            self.assertEqual(response.status_code, 200, response.text)
            self.assertTrue(response.json()["result"]["catalog_meta"]["loading"])

            client.app.state.model_catalog_snapshots.wait_for_idle(10)
            settings = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_platform_settings_get", "params": {}},
            ).json()["result"]
            self.assertEqual(settings["catalog"]["source"], "gateway")

    def test_failed_node_reports_error_in_meta_not_http(self) -> None:
        """没有节点应用了当前配置：不再是 HTTP 400，而是 pending + 后台记 last_error。"""
        store = sqlite_control_store()

        def urlopen(request, timeout=None):  # pragma: no cover - 不应被调用
            raise AssertionError("no node applied; node RPC must not fire")

        with self._app_client(store, urlopen) as (client, service):
            revision = int(service.runtime_config()["revision"])
            node = service.create_node(name="broken", public_url="https://broken.example")["node"]
            store.update_node(
                node["id"],
                status="online",
                desired_config_revision=revision,
                applied_config_revision=0,
                config_sync_status="failed",
            )
            headers = {"Authorization": "Bearer admin-test"}
            started = time.monotonic()
            response = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_global_model_catalog_refresh", "params": {}},
            )
            self.assertLess(time.monotonic() - started, 1.0)
            self.assertEqual(response.status_code, 200, response.text)
            result = response.json()["result"]
            self.assertFalse(result["catalog_meta"]["ready"])

            client.app.state.model_catalog_snapshots.wait_for_idle(5)
            settings = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_platform_settings_get", "params": {}},
            ).json()["result"]
            self.assertIn(
                "applied the current runtime config", settings["catalog_meta"]["last_error"]
            )
            self.assertTrue(settings["catalog_meta"]["stale"])

    def test_subscription_refresh_fails_over_expired_node(self) -> None:
        store = sqlite_control_store()
        claude_requests: list[dict] = []
        degraded_url = ""

        def urlopen(request, timeout=None):
            body = json.loads(request.data)
            if (body.get("params") or {}).get("engine") == "codex":
                return _NodeResponse(_catalog_result("codex-model", engine="codex"))
            claude_requests.append(body)
            if request.full_url.startswith(degraded_url):
                return _NodeResponse(_catalog_result(
                    source="static:anthropic HTTP 401",
                    auth_mode="claude_subscription",
                    error="anthropic HTTP 401",
                ))
            return _NodeResponse(_catalog_result(
                "claude-opus-4-1",
                source="anthropic",
                auth_mode="claude_subscription",
            ))

        with self._app_client(store, urlopen) as (client, service):
            service.update_runtime_settings({"auth_mode": "claude_subscription"})
            nodes = [
                self._applied_node(service, store, "subscription-a"),
                self._applied_node(service, store, "subscription-b"),
            ]
            ordered_nodes = sorted(nodes, key=lambda node: node["id"])
            degraded_url = ordered_nodes[0]["public_url"]
            expected_node_id = ordered_nodes[1]["id"]
            headers = {"Authorization": "Bearer admin-test"}

            response = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_global_model_catalog_refresh", "params": {}},
            )
            self.assertEqual(response.status_code, 200, response.text)
            client.app.state.model_catalog_snapshots.wait_for_idle(5)

            settings = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_platform_settings_get", "params": {}},
            ).json()["result"]
            self.assertGreaterEqual(len(claude_requests), 2)
            self.assertTrue(all(request["params"] == {} for request in claude_requests))
            self.assertEqual(settings["catalog"]["source"], "anthropic")
            self.assertEqual(settings["catalog"]["models"], [{"id": "claude-opus-4-1"}])
            self.assertEqual(settings["catalog_meta"]["node_id"], expected_node_id)
            self.assertFalse(settings["catalog_meta"]["stale"])
            self.assertIsNone(settings["catalog_meta"]["last_error"])

    def test_codex_refresh_fails_over_degraded_node(self) -> None:
        store = sqlite_control_store()
        codex_requests: list[dict] = []
        degraded_url = ""

        def urlopen(request, timeout=None):
            body = json.loads(request.data)
            if (body.get("params") or {}).get("engine") != "codex":
                return _NodeResponse(_catalog_result())
            codex_requests.append(body)
            if request.full_url.startswith(degraded_url):
                return _NodeResponse(_catalog_result(
                    source="gateway-stale",
                    engine="codex",
                    error="gateway unavailable",
                ))
            return _NodeResponse(_catalog_result("gpt-5.6", engine="codex"))

        with self._app_client(store, urlopen) as (client, service):
            nodes = [
                self._applied_node(service, store, "codex-a"),
                self._applied_node(service, store, "codex-b"),
            ]
            ordered_nodes = sorted(nodes, key=lambda node: node["id"])
            degraded_url = ordered_nodes[0]["public_url"]
            expected_node_id = ordered_nodes[1]["id"]
            headers = {"Authorization": "Bearer admin-test"}

            response = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_global_codex_model_catalog_refresh", "params": {}},
            )
            self.assertEqual(response.status_code, 200, response.text)
            client.app.state.codex_model_catalog_snapshots.wait_for_idle(5)

            settings = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_platform_settings_get", "params": {}},
            ).json()["result"]
            self.assertGreaterEqual(len(codex_requests), 2)
            self.assertTrue(
                all(request["params"] == {"engine": "codex"} for request in codex_requests)
            )
            self.assertEqual(settings["codex_catalog"]["models"], [{"id": "gpt-5.6"}])
            self.assertEqual(settings["codex_catalog_meta"]["node_id"], expected_node_id)
            self.assertFalse(settings["codex_catalog_meta"]["stale"])

    def test_all_degraded_nodes_keep_last_good_catalog(self) -> None:
        store = sqlite_control_store()
        phase = "seed"
        degraded_calls: list[str] = []

        def urlopen(request, timeout=None):
            body = json.loads(request.data)
            if (body.get("params") or {}).get("engine") == "codex":
                return _NodeResponse(_catalog_result("codex-model", engine="codex"))
            if phase == "seed":
                return _NodeResponse(_catalog_result("model-from-last-good"))
            degraded_calls.append(request.full_url)
            return _NodeResponse(_catalog_result(
                "stale-node-copy",
                source="gateway-stale",
                error="gateway unavailable",
            ))

        with self._app_client(store, urlopen) as (client, service):
            nodes = [
                self._applied_node(service, store, "degraded-a"),
                self._applied_node(service, store, "degraded-b"),
            ]
            headers = {"Authorization": "Bearer admin-test"}
            first = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_global_model_catalog_refresh", "params": {}},
            )
            self.assertEqual(first.status_code, 200, first.text)
            client.app.state.model_catalog_snapshots.wait_for_idle(5)

            phase = "degraded"
            second = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_global_model_catalog_refresh", "params": {}},
            )
            self.assertEqual(second.status_code, 200, second.text)
            client.app.state.model_catalog_snapshots.wait_for_idle(5)
            self.assertGreaterEqual(len(degraded_calls), 2)

            settings = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_platform_settings_get", "params": {}},
            ).json()["result"]
            self.assertEqual(settings["catalog"]["models"], [{"id": "model-from-last-good"}])
            self.assertTrue(settings["catalog_meta"]["stale"])
            for node in nodes:
                self.assertIn(node["id"], settings["catalog_meta"]["last_error"])

    def test_authoritative_empty_catalog_does_not_fail_over(self) -> None:
        store = sqlite_control_store()
        claude_calls = 0

        def urlopen(request, timeout=None):
            nonlocal claude_calls
            body = json.loads(request.data)
            if (body.get("params") or {}).get("engine") == "codex":
                return _NodeResponse(_catalog_result("codex-model", engine="codex"))
            # opener 是模块级 patch：别的用例没收尾的后台刷新线程也会打进来，只数本用例的节点。
            if "//empty-" in request.full_url:
                claude_calls += 1
            return _NodeResponse(_catalog_result(""))

        with self._app_client(store, urlopen) as (client, service):
            nodes = [
                self._applied_node(service, store, "empty-a"),
                self._applied_node(service, store, "empty-b"),
            ]
            expected_node_id = sorted(nodes, key=lambda node: node["id"])[0]["id"]
            headers = {"Authorization": "Bearer admin-test"}
            response = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_global_model_catalog_refresh", "params": {}},
            )
            self.assertEqual(response.status_code, 200, response.text)
            client.app.state.model_catalog_snapshots.wait_for_idle(5)

            snapshot = client.app.state.model_catalog_snapshots.get()
            self.assertEqual(claude_calls, 1)
            self.assertEqual(snapshot["catalog"]["models"], [])
            self.assertEqual(snapshot["catalog_meta"]["node_id"], expected_node_id)
            self.assertFalse(snapshot["catalog_meta"]["stale"])

    def test_refresh_deadline_is_120_seconds(self) -> None:
        with self._app_client(sqlite_control_store(), lambda *a, **k: None) as (client, _service):
            self.assertEqual(
                client.app.state.model_catalog_snapshots.refresh_timeout_seconds,
                MODEL_CATALOG_REFRESH_TIMEOUT_SEC,
            )
            self.assertEqual(MODEL_CATALOG_REFRESH_TIMEOUT_SEC, 120.0)
            self.assertEqual(
                client.app.state.codex_model_catalog_snapshots.refresh_timeout_seconds,
                MODEL_CATALOG_REFRESH_TIMEOUT_SEC,
            )

    def test_codex_refresh_rpc_returns_immediately(self) -> None:
        store = sqlite_control_store()
        requests: list[dict] = []
        release = threading.Event()

        def urlopen(request, timeout=None):
            body = json.loads(request.data)
            requests.append(body)
            release.wait(3)
            payload = _catalog_result("codex-model")
            payload["result"]["catalog"]["engine"] = "codex"
            return _NodeResponse(payload)

        with self._app_client(store, urlopen) as (client, service):
            self._applied_node(service, store, "codex-node")
            headers = {"Authorization": "Bearer admin-test"}
            started = time.monotonic()
            response = client.post(
                "/rpc", headers=headers,
                json={"method": "admin_global_codex_model_catalog_refresh", "params": {}},
            )
            elapsed = time.monotonic() - started
            release.set()
            self.assertEqual(response.status_code, 200, response.text)
            self.assertLess(elapsed, 1.0)
            self.assertTrue(response.json()["result"]["codex_catalog_meta"]["loading"])
            client.app.state.codex_model_catalog_snapshots.wait_for_idle(5)


class _PatchedClient:
    """TestClient + urlopen patch 的组合：patch 要覆盖请求全程，不能只罩住建 app。"""

    def __init__(self, app, urlopen) -> None:
        from fastapi.testclient import TestClient

        self._patcher = patch("awb_cp.app._NODE_DIRECT_OPENER.open", side_effect=urlopen)
        self._client = TestClient(app)

    def __enter__(self) -> tuple[Any, Any]:
        self._patcher.start()
        return self, self._client.app.state.control_plane

    def __exit__(self, *_: object) -> None:
        self._patcher.stop()

    def post(self, *args: Any, **kwargs: Any):
        return self._client.post(*args, **kwargs)

    @property
    def app(self):
        return self._client.app


if __name__ == "__main__":
    unittest.main()
