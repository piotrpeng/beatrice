"""组长报表的 HTTP 权限、统计范围与敏感字段裁剪。"""
import io
import json
import pytest
from awb_cp.node_usage import access, leader_config, read
from awb_cp.team.core import TeamForbidden
from test_personal_usage import personal_app  # noqa: F401


@pytest.fixture(autouse=True)
def report_clock(monkeypatch):
    from datetime import datetime, timezone
    class Fixed(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime(2026, 11, 17, 12, tzinfo=timezone.utc).astimezone(tz)
    monkeypatch.setattr("awb_cp.node_usage.datetime", Fixed)


def quota(uid):
    return {"operators": [{"name": uid, "token_quota_limit": 500, "token_quota_used": 425,
        "token_quota_used_percent": 85, "token_quota_resets_at": 2000000000}]}


def history(uid):
    return {"granularity": "day", "totals": {"total_tokens": 40, "turns": 2},
        "daily": [{"day": "2026-11-17", "total_tokens": 40}], "models": [],
        "daily_by_engine_model": [{"day": "2026-11-17", "engine": "codex", "model": "gpt-x", "input_tokens": 40}],
        "per_operator": [{"operator": uid, "total_tokens": 40, "daily": [], "private_key": "SECRET"}]}


def test_permission_and_migration(personal_app):
    _, svc, user, other, home, _ = personal_app
    assert not access(svc, user)["allowed"]
    leader_config(svc, home, user_id=user["id"], save=True)
    assert access(svc, user)["allowed"]
    svc.store.assign_user(user["id"], other)
    assert not access(svc, user)["allowed"]
    with pytest.raises(TeamForbidden):
        read(svc, user, {"view": "quota"}, lambda *_: pytest.fail("must authenticate first"))
    svc.store.assign_user(user["id"], home)
    assert not access(svc, user)["allowed"], "returning must not restore the old appointment"
    leader_config(svc, home, user_id=None, save=True)
    assert not access(svc, user)["allowed"]


def test_invalid_leader(personal_app):
    _, svc, user, other, home, _ = personal_app
    from awb_cp.service import ValidationError
    for nid, uid in [(other, user["id"]), (home, []), (home, {}), (home, ""), (home, 123)]:
        with pytest.raises(ValidationError):
            leader_config(svc, nid, user_id=uid, save=True)
    svc.store.update_user(user["id"], active=False)
    with pytest.raises(ValidationError):
        leader_config(svc, home, user_id=user["id"], save=True)


def test_quota_scope_and_offline(personal_app):
    _, svc, user, other, home, _ = personal_app
    leader_config(svc, home, user_id=user["id"], save=True)
    outsider = svc.create_user(username="outsider", password="pass-test", node_id=other)["user"]
    def call(nid, method, params):
        assert (nid, method, params) == (home, "user_quota_list", {})
        return {"operators": quota(user["id"])["operators"] + quota(outsider["id"])["operators"]}
    rows = read(svc, user, {"view": "quota"}, call)["members"]
    assert [r["user_id"] for r in rows] == [user["id"]]
    assert rows[0]["token_quota_used"] == 425
    def offline(*_):
        raise TimeoutError()
    row = read(svc, user, {"view": "quota"}, offline)["members"][0]
    assert row["available"] is False and row["token_quota_used"] is None


def test_history_never_discloses_sessions(personal_app):
    _, svc, user, _, home, _ = personal_app
    leader_config(svc, home, user_id=user["id"], save=True)
    def call(nid, method, params):
        assert nid == home
        assert method == "usage_overview"
        return history(user["id"])
    result = read(svc, user, {"view": "history", "start_date": "2026-11-01", "end_date": "2026-11-17"}, call)
    assert "member_history" not in result
    assert result["current"]["members"][0]["user_id"] == user["id"]
    assert result["daily_by_engine_model"][0]["model"] == "gpt-x"
    assert "avatars" not in result
    assert all(s not in json.dumps(result) for s in ["PRIVATE", "SECRET", "session", "resume"])


def test_revocation_during_read(personal_app):
    _, svc, user, _, home, _ = personal_app
    leader_config(svc, home, user_id=user["id"], save=True)
    def call(*_):
        leader_config(svc, home, user_id=None, save=True)
        return quota(user["id"])
    with pytest.raises(TeamForbidden):
        read(svc, user, {"view": "quota"}, call)


def test_http_scope_and_mutation_denied(personal_app, monkeypatch):
    client, svc, user, other, home, token = personal_app
    headers = {"Authorization": "Bearer " + token}
    monkeypatch.setattr("awb_cp.app._NODE_DIRECT_OPENER.open", lambda *_a, **_k: pytest.fail("must authenticate first"))
    assert client.get("/me/node-usage/access", headers=headers).json()["result"]["allowed"] is False
    assert client.post("/me/node-usage", headers=headers, json={"view": "quota"}).status_code == 403
    leader_config(svc, home, user_id=user["id"], save=True)
    for params in [
        {"view": "quota", "node_id": other},
        {"view": "reset"},
        {"view": "history", "start_date": "2026-11-01", "end_date": "2026-11-17", "member_id": user["id"]},
    ]:
        assert client.post("/me/node-usage", headers=headers, json=params).status_code == 422
    assert client.post("/me/node-usage", headers=headers, json={"view": "history", "start_date": "bad", "end_date": "2026-11-17"}).status_code == 400
    assert client.post("/rpc", headers=headers, json={"method": "admin_node_usage_leader_set", "params": {"node_id": home, "user_id": user["id"]}}).status_code in (401, 403)


@pytest.mark.parametrize("view", ["quota", "history"])
def test_http_node_and_epoch(personal_app, monkeypatch, object_store, view):
    from awb_cp import models
    from test_avatar_store import DATA_URL, PNG, SHA
    client, svc, user, other, home, token = personal_app
    outsider = svc.create_user(username="avatar-outsider", password="pass-test", node_id=other)["user"]
    with svc.store._session() as session:
        for user_id in (user["id"], outsider["id"]):
            session.get(models.User, user_id).avatar = DATA_URL
    assert object_store.objects[f"avatars/{SHA}"][0] == PNG
    leader_config(svc, home, user_id=user["id"], save=True)
    def request(req, *, timeout):
        assert "current" in req.full_url
        method = json.loads(req.data)["method"]
        assert method == ("user_quota_list" if view == "quota" else "node_usage_daily")
        uid = user["id"]
        data = quota(uid) if view == "quota" else {
            "daily_by_engine_model": history(uid)["daily_by_engine_model"],
            "per_operator": [
                {"operator": uid, "daily": [{"day": "2026-11-17", "total_tokens": 25}]},
                {"operator": f"op#{uid}", "daily": [{"day": "2026-11-17", "total_tokens": 15}]},
            ],
        }
        return io.BytesIO(json.dumps({"result": data}).encode())
    monkeypatch.setattr("awb_cp.app._NODE_DIRECT_OPENER.open", request)
    params = {"view": view, **({"start_date": "2026-11-01", "end_date": "2026-11-17"} if view == "history" else {})}
    headers = {"Authorization": "Bearer " + token}
    response = client.post("/me/node-usage", headers=headers, json=params)
    assert response.status_code == 200
    if view == "history":
        result = response.json()["result"]
        assert result["avatars"] == {user["id"]: DATA_URL}
        assert result["members"][0]["daily"] == [{"day": "2026-11-17", "total_tokens": 40}]
        assert len(result["members"]) == 1
        assert "current" not in result and "previous" not in result
    svc.store.bump_user_session_epoch(user["id"])
    assert client.post("/me/node-usage", headers=headers, json=params).status_code == 401


def test_tool_discovery_carries_scope_rules():
    import runpy
    from pathlib import Path
    script = Path(__file__).parents[1] / "shared/awb_common/libexec/awb-team-mcp.py"
    namespace = runpy.run_path(str(script))
    fn = namespace["list_tools"]
    fn.__globals__["post"] = lambda *_: {"tools": [{"name": "node_usage_get"}]}
    assert "administrator schedule" in fn({"category": "user"})["rules"]["node-usage"]


def test_member_breakdown_matches_node_ledger_including_internal_calls(tmp_path):
    from test_mysql_util import store_for_test
    from awb_common.store.usage import INTERNAL_ONESHOT_SOURCE
    import uuid
    store = store_for_test(tmp_path / "operators")
    name = "ledger_" + uuid.uuid4().hex
    op = store.create_operator(name)
    ws = store.create_workspace(op, "default")
    sess = store.create_session(op, ws, engine="codex", title="private")
    store.record_usage(op, input_tokens=30, model="gpt-x", session_id=sess["id"])
    store.record_usage(op, input_tokens=70, model="helper", source=INTERNAL_ONESHOT_SOURCE, engine="codex")
    personal = store.operator_usage_history(name, days=30)
    node = store.operator_usage_history(name, days=30, user_only=False)
    assert sum(r["total_tokens"] for r in personal["daily_by_engine_model"]) == 30
    assert sum(r["total_tokens"] for r in node["daily_by_engine_model"]) == 100
    assert node["tasks"] == [] and node["task_daily"] == []
    report = store.usage_overview(days=30, model_days=True)
    assert report["totals"]["total_tokens"] == sum(row["total_tokens"] for row in report["daily_by_engine_model"])
    assert {row["model"] for row in report["daily_by_engine_model"]} == {"gpt-x", "helper"}


def test_returned_account_merges_old_and_new_ledger_rows(personal_app):
    _, svc, user, _, home, _ = personal_app
    leader_config(svc, home, user_id=user["id"], save=True)
    def call(*_):
        result = history(user["id"])
        result["per_operator"][0]["daily"] = [{"day": "2026-11-17", "total_tokens": 40}]
        result["per_operator"].append({"operator": "op#" + user["id"], "total_tokens": 20, "daily": [{"day": "2026-11-17", "total_tokens": 20}]})
        return result
    result = read(svc, user, {"view": "history", "start_date": "2026-11-01", "end_date": "2026-11-17"}, call)
    assert len(result["current"]["members"]) == 1
    assert result["current"]["members"][0]["total_tokens"] == 60
    assert result["current"]["members"][0]["daily"][0]["total_tokens"] == 60
