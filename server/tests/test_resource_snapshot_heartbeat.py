"""C5（冻结决策）CP 侧：资源页自动刷新只读心跳快照，手动采集才直打节点。

心跳每 15 秒把一份资源快照（``metadata.resources``）存进 nodes 行，CP 手里一直有
数据；旧实现却把 ``admin_node_runtime_snapshot`` 无条件透传给节点——管理端开着，
每 5 秒逐节点全量 probe 一轮（含逐 operator 戳 daemon、Codex 逐 thread 连接），
节点侧 2s 缓存必然 miss，等于常驻最重的周期负载。

新契约（``admin_node_runtime_snapshot``）：

- 默认读 CP 已存的心跳快照，不产生任何节点 RPC（60s 自动刷新 node probe 为 0）；
- 快照超过 30 秒陈旧：照读，但标 ``stale``——**不回退自动 probe**；
- ``refresh=True``（手动「立即采集」）才直打节点完整 probe，透传参数不变；
- 前端页面是 node probe 为 0 的唯一断言处（见 admin 侧测试），CP 这里钉 RPC 计数。
"""

from __future__ import annotations

import json
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from unittest.mock import patch

import contextlib

from awb_common.config import Settings
from awb_cp.app import create_control_plane_app
from awb_cp.service import ControlPlaneService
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


def _heartbeat_resources(cached_at: str) -> dict[str, Any]:
    return {
        "cached_at": cached_at,
        "system": {"cpu": {"usage_percent": 7.5}, "memory": {"used_bytes": 40, "total_bytes": 100}},
        "operators": [
            {
                "operator_id": "op_1",
                "display_name": "Alice",
                "claude": {"process_count": 2, "live_sessions": {"available": True, "count": 1, "sessions": []}},
            }
        ],
    }


class HeartbeatSnapshotRpcTests(unittest.TestCase):
    def setUp(self) -> None:
        self.store = sqlite_control_store()
        self.utcnow = datetime(2026, 8, 18, 12, 0, tzinfo=timezone.utc)

    @contextlib.contextmanager
    def _app_client(self, urlopen):
        tmp = tempfile.TemporaryDirectory()
        try:
            settings = Settings(
                role="control-plane",
                data_dir=Path(tmp.name),
                admin_token="admin-test",
                control_signing_key_path=Path(tmp.name) / "signing.key",
            )
            with patch("awb_cp.control_store.ControlStore", return_value=self.store), patch(
                "awb_cp.app._NODE_DIRECT_OPENER.open", side_effect=urlopen
            ):
                app = create_control_plane_app(settings)
                from fastapi.testclient import TestClient

                client = TestClient(app)
                yield client, app.state.control_plane
        finally:
            tmp.cleanup()

    def _setup_node(self, service: ControlPlaneService, *, cached_at: str) -> dict:
        created = service.create_node(name="node-a", public_url="https://node-a.example")
        credential = created["credential"]
        service.heartbeat_node(
            node_id=created["node"]["id"],
            credential=credential,
            metadata={"resources": _heartbeat_resources(cached_at)},
        )
        return created["node"]

    def test_snapshot_read_returns_cached_payload(self) -> None:
        """心跳快照原样返回：cached_at/system/operators 逐字段一致。"""
        cached_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
        requests: list[dict] = []

        def urlopen(request, timeout=None):  # pragma: no cover - 不应被调用
            requests.append(json.loads(request.data))
            raise AssertionError("auto refresh must not call the node")

        with self._app_client(urlopen) as (client, service):
            node = self._setup_node(service, cached_at=cached_at)
            response = client.post(
                "/rpc",
                headers={"Authorization": "Bearer admin-test"},
                json={"method": "admin_node_runtime_snapshot", "params": {"node_id": node["id"]}},
            )
            self.assertEqual(response.status_code, 200, response.text)
            result = response.json()["result"]
            self.assertEqual(result["cached_at"], cached_at)
            self.assertEqual(result["system"]["cpu"]["usage_percent"], 7.5)
            self.assertEqual(result["operators"][0]["operator_id"], "op_1")
            self.assertFalse(result.get("stale", False))
            self.assertIn("snapshot_source", result)
            self.assertEqual(requests, [])

    def test_fresh_snapshot_within_30s_not_stale(self) -> None:
        """心跳快照 ≤30 秒：不标 stale。"""
        fresh = (datetime.now(timezone.utc) - timedelta(seconds=5)).isoformat(timespec="seconds")

        def urlopen(request, timeout=None):  # pragma: no cover
            raise AssertionError("must not call node")

        with self._app_client(urlopen) as (client, service):
            node = self._setup_node(service, cached_at=fresh)
            response = client.post(
                "/rpc",
                headers={"Authorization": "Bearer admin-test"},
                json={"method": "admin_node_runtime_snapshot", "params": {"node_id": node["id"]}},
            )
            result = response.json()["result"]
            self.assertEqual(response.status_code, 200, response.text)
            self.assertFalse(result["stale"])

    def test_snapshot_older_than_30s_marked_stale_no_auto_probe(self) -> None:
        """快照过 30 秒：标 stale，仍返回数据——绝不回退成自动 probe。"""
        stale_time = (datetime.now(timezone.utc) - timedelta(seconds=75)).isoformat(timespec="seconds")
        requests: list[dict] = []

        def urlopen(request, timeout=None):
            requests.append(json.loads(request.data))
            raise AssertionError("stale snapshot must not fall back to auto probe")

        with self._app_client(urlopen) as (client, service):
            node = self._setup_node(service, cached_at=stale_time)
            response = client.post(
                "/rpc",
                headers={"Authorization": "Bearer admin-test"},
                json={"method": "admin_node_runtime_snapshot", "params": {"node_id": node["id"]}},
            )
            self.assertEqual(response.status_code, 200, response.text)
            result = response.json()["result"]
            self.assertTrue(result["stale"])
            self.assertEqual(result["cached_at"], stale_time)
            self.assertEqual(requests, [])

    def test_manual_refresh_true_probes_node_exactly_once(self) -> None:
        """手动「立即采集」（refresh=True）：直打节点完整 probe，每节点恰一次。"""
        cached_at = (datetime.now(timezone.utc) - timedelta(seconds=75)).isoformat(timespec="seconds")
        requests: list[dict] = []

        def urlopen(request, timeout=None):
            requests.append(json.loads(request.data))
            return _NodeResponse({
                "result": {
                    "cached_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                    "system": {"cpu": {"usage_percent": 55.0}},
                    "operators": [],
                }
            })

        with self._app_client(urlopen) as (client, service):
            node = self._setup_node(service, cached_at=cached_at)
            response = client.post(
                "/rpc",
                headers={"Authorization": "Bearer admin-test"},
                json={
                    "method": "admin_node_runtime_snapshot",
                    "params": {"node_id": node["id"], "refresh": True},
                },
            )
            self.assertEqual(response.status_code, 200, response.text)
            result = response.json()["result"]
            self.assertEqual(result["system"]["cpu"]["usage_percent"], 55.0)
            self.assertFalse(result["stale"])
            self.assertEqual([row["method"] for row in requests], ["resource_snapshot"])
            self.assertIs(requests[0]["params"].get("refresh"), True)

    def test_no_heartbeat_snapshot_yet_returns_empty_not_error(self) -> None:
        """节点还没报过心跳：返回空快照，不报错、不打节点。"""

        def urlopen(request, timeout=None):  # pragma: no cover
            raise AssertionError("must not call node")

        with self._app_client(urlopen) as (client, service):
            created = service.create_node(name="quiet", public_url="https://quiet.example")
            response = client.post(
                "/rpc",
                headers={"Authorization": "Bearer admin-test"},
                json={"method": "admin_node_runtime_snapshot", "params": {"node_id": created["node"]["id"]}},
            )
            self.assertEqual(response.status_code, 200, response.text)
            result = response.json()["result"]
            self.assertTrue(result["stale"])
            self.assertEqual(result.get("operators") or [], [])


if __name__ == "__main__":
    unittest.main()
