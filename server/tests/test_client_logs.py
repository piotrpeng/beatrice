"""client_logs：形状校验、分批存入对象存储、体量闸、保留期清理、清单与下载；节点转发与旧数据搬迁。"""

import base64
import json
from unittest.mock import MagicMock

import pytest
from awb_common.admin import client_logs
from awb_common.logging_setup import log_date

DAY = log_date()


def _meta(code="AB23-CD45", **extra):
    base = {
        "uploadCode": code,
        "deviceId": "dev-1",
        "appVersion": "0.3.0",
        "platform": "win32",
        "reason": "manual",
    }
    base.update(extra)
    return base


def _logs(n=2, start=0):
    return [
        {"ts": "2026-09-01T10:00:0%d+08:00" % i, "level": "info", "src": "main", "scope": "s", "msg": "m%d" % i}
        for i in range(start, start + n)
    ]


def _keys(store, prefix="client-logs/"):
    return sorted(k for k in store.objects if k.startswith(prefix))


def _body(store, code="AB23-CD45", day=DAY):
    item = next(i for i in client_logs.day_files(store, date=day) if i["rel"] == f"client/{code}/logs.jsonl")
    return client_logs.read_body(store, day, item).decode()


def test_writes_meta_and_one_object_per_batch(object_store):
    stored = client_logs.store_batch(object_store, "marcus", {"meta": _meta(), "logs": _logs()})
    assert stored.records == 2
    meta = json.loads(object_store.objects[f"client-logs/{DAY}/AB23-CD45/meta.json"][0])
    assert meta["operator"] == "marcus"
    assert meta["uploadCode"] == "AB23-CD45"
    lines = _body(object_store).strip().split("\n")
    assert [json.loads(line)["msg"] for line in lines] == ["m0", "m1"]


def test_batches_keep_arrival_order_and_do_not_rewrite_earlier_ones(object_store):
    client_logs.store_batch(object_store, "marcus", {"meta": _meta(), "logs": _logs(2)}, now=1_800_000_000.0)
    first = {k: v for k, v in object_store.objects.items() if "logs-" in k}
    client_logs.store_batch(object_store, "marcus", {"meta": _meta(), "logs": _logs(3, 2)}, now=1_800_000_001.0)
    day = log_date(1_800_000_000.0)
    assert all(object_store.objects[k] == v for k, v in first.items())
    msgs = [json.loads(line)["msg"] for line in _body(object_store, day=day).strip().split("\n")]
    assert msgs == ["m0", "m1", "m2", "m3", "m4"]
    assert len([k for k in object_store.objects if "logs-" in k]) == 2


def test_rejects_bad_upload_code(object_store):
    # 路径穿越与形状不合的编号都必须在写入前被挡掉。
    for bad in ("../../etc", "AB23CD45", "ab23-cd45!", "", "AB2O-CD45"):
        with pytest.raises(client_logs.ClientLogError):
            client_logs.store_batch(object_store, "marcus", {"meta": _meta(bad), "logs": _logs()})
    assert _keys(object_store) == []


def test_rejects_empty_and_oversized(object_store):
    with pytest.raises(client_logs.ClientLogError):
        client_logs.store_batch(object_store, "marcus", {"meta": _meta(), "logs": []})
    too_many = [{"ts": "t", "level": "info", "src": "main", "scope": "s", "msg": "x"}] * (
        client_logs.MAX_LOGS_PER_BATCH + 1
    )
    with pytest.raises(client_logs.ClientLogError):
        client_logs.store_batch(object_store, "marcus", {"meta": _meta(), "logs": too_many})


def test_per_upload_cap_counts_all_earlier_batches(object_store, monkeypatch):
    client_logs.store_batch(object_store, "marcus", {"meta": _meta(), "logs": _logs()})
    used = sum(len(v[0]) for k, v in object_store.objects.items() if "logs-" in k)
    monkeypatch.setattr(client_logs, "MAX_BYTES_PER_UPLOAD", used + 10)
    with pytest.raises(client_logs.ClientLogError) as caught:
        client_logs.store_batch(object_store, "marcus", {"meta": _meta(), "logs": _logs()})
    assert caught.value.code == "client_log_too_large"


def test_drops_unknown_fields(object_store):
    client_logs.store_batch(
        object_store,
        "marcus",
        {
            "meta": _meta(secret="should-not-land"),
            "logs": [{"ts": "t", "level": "info", "src": "main", "scope": "s", "msg": "m", "extra": "nope"}],
        },
    )
    blob = b"".join(v[0] for k, v in object_store.objects.items() if k.startswith("client-logs/"))
    assert b"should-not-land" not in blob and b"nope" not in blob


def test_prune_removes_expired_days_only(object_store):
    object_store.put_bytes("client-logs/2020-01-01/AB23-CD45/meta.json", b"{}")
    object_store.put_bytes("client-logs/2020-01-01/AB23-CD45/logs-0000000000001-aaaaaaaa.jsonl", b"{}\n")
    object_store.put_bytes(f"client-logs/{DAY}/AB23-CD45/meta.json", b"{}")
    assert client_logs.prune(object_store) == 1
    assert _keys(object_store) == [f"client-logs/{DAY}/AB23-CD45/meta.json"]


def test_new_upload_triggers_prune_but_append_does_not(object_store):
    object_store.put_bytes("client-logs/2020-01-01/AB23-CD45/meta.json", b"{}")
    client_logs.store_batch(object_store, "marcus", {"meta": _meta("EF67-GH89"), "logs": _logs()})
    assert not any("2020-01-01" in k for k in object_store.objects)


def _seed(store):
    for day, code, op, ts in (
        ("2026-08-30", "AB23-CD45", "marcus", 100),
        ("2026-09-01", "EF67-GH89", "marcus", 300),
        ("2026-09-01", "JK23-MN45", "alice", 200),
    ):
        prefix = f"client-logs/{day}/{code}/"
        store.put_bytes(prefix + "meta.json", json.dumps({"uploadCode": code, "operator": op, "receivedAt": ts}).encode())
        store.put_bytes(prefix + "logs-0000000000100-aaaaaaaa.jsonl", ('{"msg":"%s"}\n' % code).encode())


def test_lists_newest_first(object_store):
    _seed(object_store)
    rows = client_logs.list_uploads(object_store)
    assert [r["uploadCode"] for r in rows][0:2] == ["JK23-MN45", "EF67-GH89"]
    assert len(rows) == 3 and all(r["bytes"] > 0 for r in rows)


def test_filter_by_operator(object_store):
    _seed(object_store)
    assert [r["uploadCode"] for r in client_logs.list_uploads(object_store, operator="alice")] == ["JK23-MN45"]


def test_code_filter_tolerates_case_and_missing_dash(object_store):
    # 编号是用户**口述**给管理员的,不该要求一字不差地敲回来。
    _seed(object_store)
    for query in ("ef67-gh89", "EF67GH89", "ef67gh89", "EF67"):
        rows = client_logs.list_uploads(object_store, code=query)
        assert [r["uploadCode"] for r in rows] == ["EF67-GH89"], query


def test_entry_without_body_is_not_listed(object_store):
    _seed(object_store)
    object_store.delete("client-logs/2026-09-01/EF67-GH89/logs-0000000000100-aaaaaaaa.jsonl")
    assert "EF67-GH89" not in [r["uploadCode"] for r in client_logs.list_uploads(object_store)]


def test_broken_meta_still_lists_the_body(object_store):
    # meta 坏了不该让整条记录消失 —— 正文才是排障要的东西。
    _seed(object_store)
    object_store.put_bytes("client-logs/2026-09-01/EF67-GH89/meta.json", b"{bad")
    assert "EF67-GH89" in [r["uploadCode"] for r in client_logs.list_uploads(object_store)]


def test_list_on_empty_store(object_store):
    assert client_logs.list_uploads(object_store) == []


def test_day_files_use_canonical_name_and_filter_by_user_id(object_store):
    _seed(object_store)
    rows = client_logs.day_files(
        object_store, date="2026-09-01", operator_ids=frozenset({"alice"}), user_names={"alice": "Alice"}
    )
    assert [r["rel"] for r in rows] == ["client/JK23-MN45/logs.jsonl"]
    assert rows[0]["name"] == "Alice-client-JK23-MN45-2026-09-01.jsonl"
    assert (rows[0]["owner"], rows[0]["kind"]) == ("Alice", "client")
    assert len(client_logs.day_files(object_store, date="2026-09-01")) == 2
    assert client_logs.day_files(object_store, date="2026-09-01", operator_ids=frozenset()) == []


def test_unknown_uploader_falls_back_to_id_and_is_still_downloadable(object_store):
    _seed(object_store)
    got = client_logs.read_day_file(
        object_store, date="2026-09-01", rel="client/JK23-MN45/logs.jsonl", operator_ids=frozenset({"alice"})
    )
    assert got["name"] == "alice-client-JK23-MN45-2026-09-01.jsonl"
    assert b"JK23-MN45" in base64.b64decode(got["b64"])


def test_read_day_file_only_serves_listed_files(object_store):
    _seed(object_store)
    for rel in ("../../etc/passwd", "client/ZZ99-ZZ99/logs.jsonl", "client/AB23-CD45/logs.jsonl"):
        assert client_logs.read_day_file(object_store, date="2026-09-01", rel=rel) is None, rel
    # 别人的上报在账号范围之外也取不到。
    assert client_logs.read_day_file(
        object_store, date="2026-09-01", rel="client/JK23-MN45/logs.jsonl", operator_ids=frozenset({"marcus"})
    ) is None


def test_oversized_file_is_refused(object_store, monkeypatch):
    _seed(object_store)
    monkeypatch.setattr(client_logs, "EXPORT_MAX_BYTES_PER_FILE", 3)
    assert client_logs.read_day_file(object_store, date="2026-09-01", rel="client/JK23-MN45/logs.jsonl") is None


# --- 节点转发 ---


@pytest.fixture
def router(tmp_path, monkeypatch):
    from awb_common.config import Settings
    from awb_common.store.types import AuthContext, Operator
    from awb_node import agent as agentmod
    from awb_node.rpc import RpcRouter

    sent = []

    def fake_post(url, payload, credential, *, timeout=10.0):
        sent.append((url, payload, credential))
        return {"result": {"uploadCode": payload["params"]["meta"]["uploadCode"], "records": 2, "day": DAY}}

    monkeypatch.setattr(agentmod, "post_json", fake_post)
    settings = Settings(
        data_dir=tmp_path, control_plane_url="https://cp.example", node_id="node-1", node_credential="cred-1"
    )
    ctx = AuthContext(
        kind="operator",
        operator=Operator(
            id="op-1", name="marcus", display_name="Marcus", personal_root="/operators/marcus",
            created_at="2026-09-01T00:00:00Z",
        ),
    )
    return RpcRouter(MagicMock(), settings=settings), ctx, sent, settings


def test_node_forwards_upload_to_control_plane_and_writes_nothing_locally(router):
    r, ctx, sent, settings = router
    result = r.dispatch(ctx, "client_log_upload", {"meta": _meta(), "logs": _logs()})
    assert result == {"uploadCode": "AB23-CD45", "records": 2, "day": DAY}
    url, payload, credential = sent[0]
    assert url == "https://cp.example/node/client-logs" and credential == "cred-1"
    assert payload["node_id"] == "node-1" and payload["operator"] == "marcus"
    assert not (settings.data_dir / "client-logs").exists()


def test_admin_context_is_rejected(router):
    # 上报是 operator 行为；admin token 不该能借这条路径往库里写。
    from awb_common.store.types import AuthContext
    from fastapi import HTTPException

    r, _, sent, _ = router
    with pytest.raises(HTTPException):
        r.dispatch(AuthContext(kind="admin", operator=None), "client_log_upload", {"meta": _meta(), "logs": _logs()})
    assert sent == []


def test_validation_error_from_control_plane_keeps_its_code(router, monkeypatch):
    from awb_node import agent as agentmod
    from awb_node.rpc import RpcError

    def reject(url, payload, credential, *, timeout=10.0):
        error = agentmod.NodeAgentError("control plane returned HTTP 400")
        error.status, error.code, error.detail = 400, "client_log_too_large", "batch too big"
        raise error

    monkeypatch.setattr(agentmod, "post_json", reject)
    r, ctx, _, _ = router
    with pytest.raises(RpcError) as caught:
        r.dispatch(ctx, "client_log_upload", {"meta": _meta(), "logs": _logs()})
    assert (caught.value.http_status, caught.value.code) == (400, "client_log_too_large")


def test_control_plane_down_is_a_retryable_503(router, monkeypatch):
    from awb_node import agent as agentmod
    from awb_node.rpc import RpcError

    def down(url, payload, credential, *, timeout=10.0):
        raise agentmod.NodeAgentError("control plane unavailable: refused")

    monkeypatch.setattr(agentmod, "post_json", down)
    r, ctx, _, _ = router
    with pytest.raises(RpcError) as caught:
        r.dispatch(ctx, "client_log_upload", {"meta": _meta(), "logs": _logs()})
    assert (caught.value.http_status, caught.value.code) == (503, "client_log_unavailable")


# --- 旧数据搬迁（节点盘上 -> 对象存储）---
