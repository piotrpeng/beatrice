"""控制面侧的客户端日志：节点转来的上报、管理端清单 / 单文件下载 / 按天 zip。"""

import base64
import io
import json
import zipfile
from unittest.mock import patch

from awb_common.config import Settings
from awb_common.logging_setup import log_date
from awb_cp.app import create_control_plane_app
from fastapi.testclient import TestClient
from test_control_plane import sqlite_control_store

ADMIN = {"Authorization": "Bearer admin-test"}
DAY = log_date()


def _batch(code="AB23-CD45"):
    meta = {"uploadCode": code, "appVersion": "1.0"}
    logs = [{"ts": "t", "level": "info", "src": "main", "scope": "s", "msg": "hello"}]
    return {"meta": meta, "logs": logs}


def _app(tmp_path):
    settings = Settings(
        role="control-plane", data_dir=tmp_path, admin_token="admin-test",
        control_signing_key_path=tmp_path / "signing.key",
    )
    with patch("awb_cp.control_store.ControlStore", return_value=sqlite_control_store()):
        client = TestClient(create_control_plane_app(settings))
    node = client.app.state.control_plane.create_node(name="node-a", public_url="https://a.example")
    return client, node["node"]["id"], node["credential"]


def _rpc(client, method, **params):
    response = client.post("/rpc", headers=ADMIN, json={"method": method, "params": params})
    assert response.status_code == 200, response.text
    return response.json()["result"]


def test_node_upload_lands_in_object_store_and_shows_in_admin(tmp_path, object_store):
    client, node_id, credential = _app(tmp_path)
    body = {"node_id": node_id, "operator": "u-1", "params": _batch()}

    bad = client.post("/node/client-logs", json=body, headers={"Authorization": "Bearer wrong"})
    assert bad.status_code == 401
    assert not any(k.startswith("client-logs/") for k in object_store.objects)

    ok = client.post("/node/client-logs", json=body, headers={"Authorization": f"Bearer {credential}"})
    assert ok.status_code == 200 and ok.json()["result"] == {"uploadCode": "AB23-CD45", "records": 1, "day": DAY}
    assert not (tmp_path / "client-logs").exists()

    listed = _rpc(client, "admin_client_log_list")
    assert [(u["uploadCode"], u["operator"]) for u in listed["uploads"]] == [("AB23-CD45", "u-1")]

    files = _rpc(client, "admin_log_day_list", date=DAY)["files"]
    clients = [f for f in files if f["kind"] == "client"]
    assert [f["rel"] for f in clients] == ["client/AB23-CD45/logs.jsonl"]
    assert clients[0]["node_id"] == "control-plane"

    got = _rpc(client, "admin_log_file_download", date=DAY, node_id="control-plane", rel=clients[0]["rel"])
    assert got["rel"] == "client/AB23-CD45/logs.jsonl"
    assert [json.loads(line)["msg"] for line in base64.b64decode(got["b64"]).decode().strip().split("\n")] == ["hello"]

    service_files = _rpc(client, "admin_log_day_list", date=DAY, scope="service")["files"]
    assert not [f for f in service_files if f["kind"] == "client"]

    export = client.get(f"/admin/logs/export?date={DAY}", headers=ADMIN)
    archive = zipfile.ZipFile(io.BytesIO(export.content))
    entry = next(n for n in archive.namelist() if n.startswith("control-plane/") and "client-AB23-CD45" in n)
    assert b"hello" in archive.read(entry)


def test_invalid_upload_is_a_400_with_code(tmp_path, object_store):
    client, node_id, credential = _app(tmp_path)
    response = client.post(
        "/node/client-logs",
        json={"node_id": node_id, "operator": "u-1", "params": _batch("../evil")},
        headers={"Authorization": f"Bearer {credential}"},
    )
    assert response.status_code == 400 and response.json()["code"] == "client_log_invalid"
