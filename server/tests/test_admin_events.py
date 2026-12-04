"""管理端只收到已提交的失效通知，升级执行器按入队信号领单。"""

import asyncio
import json
import pytest
from fastapi.testclient import TestClient

from awb_common.config import Settings
from awb_cp.admin_events import AdminEvents
from awb_cp.app import create_control_plane_app
from test_control_plane import sqlite_control_store


def test_admin_stream_rejects_non_admin_credentials(tmp_path, monkeypatch):
    store = sqlite_control_store()
    monkeypatch.setattr("awb_cp.control_store.ControlStore", lambda _: store)
    client = TestClient(create_control_plane_app(Settings(
        role="control-plane", data_dir=tmp_path, admin_token="admin-test",
        control_signing_key_path=tmp_path / "signing.key",
    )))
    assert client.get("/admin/events").status_code == 401
    assert client.get("/admin/events", headers={"Authorization": "Bearer unrelated-token"}).status_code == 401


def test_committed_order_invalidates_only_its_id():
    store = sqlite_control_store()
    events = AdminEvents()
    store.bind_admin_events(events)

    class Connected:
        async def is_disconnected(self):
            return False

    async def verify():
        response = events.response(Connected(), lambda _: None, "admin-test")
        frames = response.body_iterator
        try:
            first = await anext(frames)
            assert json.loads(first[6:]) == {"type": "ready"}

            with pytest.raises(RuntimeError):
                with store._session() as session:
                    from awb_cp.admin_events import track
                    track(session, "space-orders", "rolled-back")
                    raise RuntimeError("rollback")
            assert events.version("space-orders") == 0

            store.create_space_order(id="acc-order", source="manual", rule_id=None, targets=[], client_ip=None)
            store.update_space_order("acc-order", status="succeeded")
            found = []
            for _ in range(2):
                frame = await asyncio.wait_for(anext(frames), 1)
                found.append(json.loads(frame[6:]))
            assert [frame["id"] for frame in found] == ["acc-order", "acc-order"]
            assert all(frame["topic"] == "space-orders" for frame in found)
        finally:
            await frames.aclose()

    asyncio.run(verify())


def test_compliance_notice_requires_node_credential_and_deduplicates(tmp_path, monkeypatch):
    store = sqlite_control_store()
    monkeypatch.setattr("awb_cp.control_store.ControlStore", lambda _: store)
    client = TestClient(create_control_plane_app(Settings(
        role="control-plane", data_dir=tmp_path, admin_token="admin-test",
        control_signing_key_path=tmp_path / "signing.key",
    )))
    node, credential = store.create_node(name="acc-node", public_url="https://acc-node.example")
    payload = {"node_id": node["id"], "revision": "a" * 32}
    assert client.post("/node/compliance-changed", json=payload).status_code == 401
    auth = {"Authorization": f"Bearer {credential}"}
    assert client.post("/node/compliance-changed", json=payload, headers=auth).status_code == 200
    assert client.post("/node/compliance-changed", json=payload, headers=auth).status_code == 200
    assert client.app.state.admin_events.version("compliance") == 1
