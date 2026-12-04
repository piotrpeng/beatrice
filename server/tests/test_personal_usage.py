"""个人用量：真实 Store 历史保留、HTTP 鉴权与跨节点合并。"""
from __future__ import annotations

import io
import json
import uuid
from datetime import date, datetime, timedelta

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

from awb_common.config import Settings
from awb_common.store.models import UsageDailyRow
from awb_common.store.types import _TZ
from awb_cp.app import create_control_plane_app
from awb_cp.personal_usage import usage_history, usage_task_ranking
from awb_cp.service import ControlPlaneError
from test_mysql_util import store_for_test
from test_operator_migration import _store


def _history(tokens=0, *, title="", when="2026-11-17T10:00:00+08:00"):
    return {"daily_by_engine_model": [{"day": "2026-11-17", "engine": "codex", "model": "gpt-x",
                "input_tokens": tokens, "total_tokens": tokens}],
            "task_daily": [{"day": "2026-11-17", "session_id": "sess_shared", "total_tokens": tokens}],
            "tasks": [{"session_id": "sess_shared", "title": title, "engine": "codex",
                       "model": "gpt-x", "resume_id": None, "auth_mode": "gateway", "last_active_at": when}]}


@pytest.fixture
def personal_app(tmp_path, monkeypatch):
    store = _store()
    monkeypatch.setattr("awb_cp.control_store.ControlStore", lambda *_a, **_k: store)
    app = create_control_plane_app(Settings(role="control-plane", data_dir=tmp_path,
            admin_token="test-admin", control_signing_key_path=tmp_path / "signing.key"))
    service = app.state.control_plane
    a = service.create_node(name="old", public_url="http://old:8787")["node"]["id"]
    b = service.create_node(name="current", public_url="http://current:8787")["node"]["id"]
    user = service.create_user(username="alice", password="test-pass", node_id=b)["user"]
    token, _ = service.signer.issue_access_token(user_id=user["id"], node_id=b,
            assignment_revision=1, session_epoch=user["session_epoch"], ttl_seconds=300)
    return TestClient(app), service, user, a, b, token


@pytest.fixture
def history_store(tmp_path):
    store = store_for_test(tmp_path / "operators")
    summary_id = "personal-history-" + uuid.uuid4().hex
    try:
        yield store, summary_id
    finally:
        with store._session() as s:
            s.execute(text("DELETE FROM usage_daily WHERE id = :id"), {"id": summary_id})


def test_stable_owner_history_survives_cleanup_and_return_migration(history_store):
    store, summary_id = history_store
    user = "user_history_" + uuid.uuid4().hex
    op = store.create_operator(user)
    ws = store.create_workspace(op, "default")
    sessions = []
    for engine, tokens in (("claude", 30), ("codex", 50)):
        sess = store.create_session(op, ws, engine=engine, title="historical-" + engine)
        store.record_usage(op, input_tokens=tokens, session_id=sess["id"], model=engine + "-x")
        sessions.append(sess["id"])
    other = store.create_operator("user_bob")
    other_ws = store.create_workspace(other, "default")
    other_sess = store.create_session(other, other_ws, engine="codex", title="private")
    store.record_usage(other, input_tokens=999, session_id=other_sess["id"], model="gpt-x")
    # 封闭日已经压缩成汇总；删除账号后一样能读到。
    day = (datetime.now(_TZ).date() - timedelta(days=40)).isoformat()
    with store._session() as s:
        s.add(UsageDailyRow(id=summary_id, day=day, operator_id=op.id, engine="codex",
                           model="old-model", input_tokens=20, created_at=day + "T00:00:00+08:00"))
    before = store.operator_usage_history(user, days=280)
    store.delete_operator(op.id, keep_history=True)
    after = store.operator_usage_history(user, days=280)
    assert sum(r["total_tokens"] for r in before["daily_by_engine_model"]) == 100
    sort_key = lambda row: (row["day"], row["engine"], row["model"])
    assert sorted(before["daily_by_engine_model"], key=sort_key) == sorted(after["daily_by_engine_model"], key=sort_key)
    assert sum(r["total_tokens"] for r in after["task_daily"]) == 80
    assert {t["session_id"] for t in after["tasks"]} == set(sessions)
    assert {t["engine"] for t in after["tasks"]} == {"claude", "codex"}
    assert store.operator_history_sessions(user, [other_sess["id"]]) == []
    # 迁回来得到新的节点账号 id；旧稳定 id 与新 id 两份非重复历史要同时展示。
    returned = store.create_operator(user)
    assert returned.id != op.id
    ws = store.create_workspace(returned, "default")
    sess = store.create_session(returned, ws, engine="codex", title="new")
    store.record_usage(returned, input_tokens=7, session_id=sess["id"], model="gpt-new")
    history = store.operator_usage_history(user, days=280)
    assert sum(r["total_tokens"] for r in history["daily_by_engine_model"]) == 107
    assert sum(r["total_tokens"] for r in history["task_daily"]) == 87
    assert store.operator_usage_history("user_unknown", days=280)["tasks"] == []
    today = datetime.now(_TZ).date()
    totals = store.operator_usage_task_totals(user, today, today)
    assert dict(totals["totals"]) == {sessions[0]: 30, sessions[1]: 50, sess["id"]: 7}
    assert totals["first_day"] == today.isoformat()
    assert store.operator_usage_task_totals(user, today, today, session_ids=[sessions[1], other_sess["id"]]) == {
        "totals": [[sessions[1], 50]], "first_day": None,
    }
    assert store.operator_usage_task_totals(user, today, today, session_ids=[other_sess["id"]])["totals"] == []
    yesterday = today - timedelta(days=1)
    assert store.operator_usage_task_totals(user, yesterday, yesterday)["totals"] == []
    metadata = store.operator_usage_task_metadata(user, [sessions[0], sess["id"], other_sess["id"]])
    assert {t["session_id"] for t in metadata["tasks"]} == {sessions[0], sess["id"]}
    assert [t["session_id"] for t in metadata["sessions"]] == [sess["id"]]



def test_personal_http_merges_overview_without_querying_tasks(personal_app, monkeypatch):
    client, service, user, a, _, token = personal_app
    seen = []
    service.store.update_node(a, status="disabled")

    def request(req, *, timeout):
        payload = json.loads(req.data)
        seen.append(payload["method"])
        assert payload["params"]["user_id"] == user["id"]
        data = {"daily_by_engine_model": _history(30 if "old" in req.full_url else 20)["daily_by_engine_model"]}
        return io.BytesIO(json.dumps({"result": data}).encode())

    monkeypatch.setattr("awb_cp.app._NODE_DIRECT_OPENER.open", request)
    response = client.post("/me/usage-history", headers={"Authorization": "Bearer " + token}, json={"days": 280})
    assert response.status_code == 200, response.text
    result = response.json()["result"]
    assert set(result) == {"days", "daily_by_engine_model", "errors"}
    assert result["errors"] == []
    assert result["daily_by_engine_model"][0]["total_tokens"] == 50
    assert seen == ["user_usage_history"] * 2


def test_task_ranking_merges_before_cutoff_and_fetches_metadata_for_only_eight(personal_app, monkeypatch):
    client, service, user, a, _, token = personal_app
    service.store.update_node(a, status="disabled")
    headers = {"Authorization": "Bearer " + token}
    seen = []

    def request(req, *, timeout):
        payload = json.loads(req.data)
        params = payload["params"]
        assert params["user_id"] == user["id"]
        old = "old" in req.full_url
        if payload["method"] == "user_usage_task_totals":
            assert params["start_date"] == "2026-11-16"
            assert params["end_date"] == "2026-11-18"
            # Shared session ranks ninth locally on each node, first overall.
            prefix = "a" if old else "b"
            local = [[f"{prefix}{i}", 40] for i in range(8)]
            data = {"totals": [*local, ["sess_shared", 30]], "first_day": "2026-11-17"}
        else:
            assert payload["method"] == "user_usage_task_metadata"
            seen.append(params["session_ids"])
            row = _history(0, when="2026-11-18T10:00:00+08:00" if old else "2026-11-17T10:00:00+08:00")["tasks"][0]
            data = {"tasks": [row], "sessions": [] if old else [
                {"session_id": "sess_shared", "title": "current title", "resume_id": "thread-x"}]}
        return io.BytesIO(json.dumps({"result": data}).encode())

    monkeypatch.setattr("awb_cp.app._NODE_DIRECT_OPENER.open", request)
    response = client.post("/me/usage-task-ranking", headers=headers,
                           json={"start_date": "2026-11-16", "end_date": "2026-11-18"})
    assert response.status_code == 200, response.text
    result = response.json()["result"]
    assert result["errors"] == []
    assert result["coverage_start"] == "2026-11-17"
    assert len(result["tasks"]) == 8
    first = result["tasks"][0]
    assert (first["session_id"], first["total_tokens"]) == ("sess_shared", 60)
    assert (first["title"], first["resume_id"]) == ("current title", "thread-x")
    assert first["last_active_at"] == "2026-11-18T10:00:00+08:00"
    assert seen == [["sess_shared", *[f"a{i}" for i in range(7)]]] * 2


@pytest.mark.parametrize("old_available", [True, False])
def test_task_totals_queries_only_requested_sessions_cross_node(personal_app, monkeypatch, old_available):
    client, service, user, old_node, _, token = personal_app
    service.store.update_node(old_node, status="disabled")

    def request(req, *, timeout):
        payload = json.loads(req.data)
        assert payload == {"method": "user_usage_task_totals", "params": {
            "user_id": user["id"], "start_date": "2026-11-16", "end_date": "2026-11-18",
            "session_ids": ["sess_shared", "sess_empty"],
        }}
        old = "old" in req.full_url
        if old and not old_available:
            raise TimeoutError("unreachable")
        tokens = 30 if old else 40
        return io.BytesIO(json.dumps({"result": {"totals": [["sess_shared", tokens]]}}).encode())

    monkeypatch.setattr("awb_cp.app._NODE_DIRECT_OPENER.open", request)
    response = client.post("/me/usage-task-totals", headers={"Authorization": "Bearer " + token},
                           json={"session_ids": ["sess_shared", "sess_empty"], "start_date": "2026-11-16", "end_date": "2026-11-18"})
    assert response.status_code == 200, response.text
    assert response.json()["result"] == {
        "totals": {"sess_shared": 70 if old_available else 40, "sess_empty": 0},
        "errors": [] if old_available else [{"node_id": old_node, "code": "history_unavailable"}],
    }


@pytest.mark.parametrize("mode", ["one_offline", "all_offline", "metadata_offline"])
def test_partial_history_never_claims_completeness(personal_app, mode):
    _, service, user, a, b, _ = personal_app

    def history(nid, *_args):
        if mode == "all_offline" or mode == "one_offline" and nid == a:
            raise TimeoutError("unreachable")
        return _history(20)

    def totals(nid, *_args):
        history(nid)
        return {"totals": [["sess_shared", 20]], "first_day": "2026-11-17"}

    def metadata(nid, *_args):
        if mode == "metadata_offline" and nid == b:
            raise TimeoutError("unreachable")
        return {"tasks": _history(20)["tasks"], "sessions": []}

    today = date(2026, 11, 17)
    if mode == "all_offline":
        with pytest.raises(ControlPlaneError):
            usage_history(service, user, 280, history)
        with pytest.raises(ControlPlaneError):
            usage_task_ranking(service, user, today, today, totals, metadata)
    else:
        result = usage_history(service, user, 280, history)
        ranking = usage_task_ranking(service, user, today, today, totals, metadata)
        assert result["daily_by_engine_model"][0]["total_tokens"] == (20 if mode == "one_offline" else 40)
        assert ranking["tasks"][0]["total_tokens"] == (20 if mode == "one_offline" else 40)
        assert ranking["errors"] == [{"node_id": a if mode == "one_offline" else b, "code": "history_unavailable"}]


@pytest.mark.parametrize("kind", ["missing", "tampered", "expired", "admin", "workspace", "revoked", "disabled"])
def test_personal_history_rejects_invalid_login(personal_app, monkeypatch, kind):
    client, service, user, a, b, token = personal_app
    if kind == "tampered":
        token = token[:-8] + "INVALID!"
    elif kind == "expired":
        token, _ = service.signer.issue_access_token(user_id=user["id"], node_id=b,
                assignment_revision=1, session_epoch=user["session_epoch"], ttl_seconds=1, now=int(__import__("time").time()) - 300)
    elif kind == "admin":
        token, _ = service.signer.issue_admin_token(node_id=b, ttl_seconds=300)
    elif kind == "workspace":
        token, _ = service.signer.issue_workspace_token(user_id=user["id"], actor_id="another",
                node_id=b, assignment_revision=1, session_epoch=user["session_epoch"], ttl_seconds=300)
    elif kind == "revoked":
        service.store.bump_user_session_epoch(user["id"])
    elif kind == "disabled":
        service.store.update_user(user["id"], active=False)
    monkeypatch.setattr("awb_cp.app._NODE_DIRECT_OPENER.open", lambda *_a, **_k: pytest.fail("must authenticate before contacting a node"))
    headers = {} if kind == "missing" else {"Authorization": "Bearer " + token}
    result = client.post("/me/usage-history", headers=headers, json={"days": 280})
    assert result.status_code == 401, result.text
    ranking = client.post("/me/usage-task-ranking", headers=headers,
                          json={"start_date": "2026-11-17", "end_date": "2026-11-17"})
    assert ranking.status_code == 401, ranking.text
    total = client.post("/me/usage-task-totals", headers=headers,
                        json={"session_ids": ["sess_shared"], "start_date": "2026-11-17", "end_date": "2026-11-17"})
    assert total.status_code == 401, total.text


@pytest.mark.parametrize("body", [{"days": 0}, {"days": 281}, {}, {"days": 30, "user_id": "another"}])
def test_personal_history_rejects_other_users_and_invalid_range(personal_app, body):
    client, _, _, _, _, token = personal_app
    result = client.post("/me/usage-history", headers={"Authorization": "Bearer " + token}, json=body)
    assert result.status_code == 422, result.text


@pytest.mark.parametrize("params", [{}, {"user_id": "u"}, {"user_id": "u", "days": 281}])
def test_node_history_requires_an_explicit_valid_range(history_store, params):
    from awb_common.node_ops import NodeOperations, NodeOpsError
    store, _ = history_store
    ops = NodeOperations.__new__(NodeOperations)
    ops.store = store
    from awb_common.admin.admin_service import AdminService
    ops.admin = AdminService(store)
    with pytest.raises(NodeOpsError):
        ops.dispatch("user_usage_history", params)


def test_node_history_reads_even_without_a_projected_account(history_store):
    from awb_common.node_ops import NodeOperations
    store, _ = history_store
    ops = NodeOperations.__new__(NodeOperations)
    ops.store = store
    from awb_common.admin.admin_service import AdminService
    ops.admin = AdminService(store)
    result = ops.dispatch("user_usage_history", {"user_id": "never-projected", "days": 280})
    assert result["daily_by_engine_model"] == []
    assert set(result) == {"daily_by_engine_model"}


@pytest.mark.parametrize("body", [
    {},
    {"start_date": "2026-02-30", "end_date": "2026-03-01"},
    {"start_date": "2026-03-01", "end_date": "2026-02-28"},
    {"start_date": "2025-01-01", "end_date": "2026-11-17"},
    {"start_date": "2026-11-17", "end_date": "2026-11-17", "user_id": "another"},
])
def test_task_ranking_rejects_invalid_ranges_and_other_accounts(personal_app, body):
    client, _, _, _, _, token = personal_app
    response = client.post("/me/usage-task-ranking", headers={"Authorization": "Bearer " + token}, json=body)
    assert response.status_code == 422, response.text


def test_node_usage_notice_only_reaches_assigned_humans_and_current_leader(personal_app, monkeypatch):
    client, service, user, old, current, _token = personal_app
    from awb_cp.node_usage import leader_key

    leader = service.create_user(username="leader", password="test-pass", node_id=current)["user"]
    moved = service.create_user(username="moved", password="test-pass", node_id=old)["user"]
    service.store.set_platform_setting(leader_key(current), leader["id"])
    monkeypatch.setattr(service.store, "authenticate_node_credential",
                        lambda node_id, credential: (node_id, credential) == (current, "node-proof"))
    frames = []
    monkeypatch.setattr(client.app.state.team.hub, "deliver", frames.extend)
    headers = {"X-Node-Id": current, "Authorization": "Bearer node-proof"}
    path = "/team/node/v1/usage-changed"
    body = {"user_ids": [user["id"], moved["id"]]}
    assert client.post(path, json=body).status_code == 401
    assert client.post(path, json=body, headers=headers).status_code == 200
    assert {(frame["type"], frame["user_id"]) for frame in frames} == {
        ("personal_usage:changed", user["id"]), ("node_usage:changed", leader["id"]),
    }
    assert all(not frame.get("payload") and not frame.get("space_id") for frame in frames)


def test_logout_only_notifies_current_user(personal_app, monkeypatch):
    client, service, user, _old, _current, token = personal_app
    monkeypatch.setattr(service, "push_projection", None)
    frames = []
    monkeypatch.setattr(client.app.state.team.hub, "deliver", frames.extend)
    assert client.post("/auth/logout", headers={"Authorization": f"Bearer {token}"}).status_code == 200
    assert frames == [{"type": "session:revoked", "user_id": user["id"]}]
