"""管理端照顾 Team 模式：账号标注、AI / 真人账号动作分流、团队空间兜底 RPC。"""

from __future__ import annotations

import json
import uuid
from contextlib import ExitStack
from pathlib import Path
from typing import Any
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event, select

from awb_common.config import Settings
from awb_cp.app import create_control_plane_app
from awb_cp.team import models as tm
from awb_cp.team.core import iso
from team_harness import sqlite_control_store


class _NodeResponse:
    def __init__(self, payload: dict) -> None:
        self.payload = payload

    def __enter__(self) -> "_NodeResponse":
        return self

    def __exit__(self, *_: Any) -> None:
        return None

    def read(self) -> bytes:
        return json.dumps(self.payload).encode()


class Cp:
    """真的控制面 app（管理端 /rpc + Team 路由），节点调用记在 ``calls``。"""

    def __init__(self, tmp: Path) -> None:
        self.stack = ExitStack()
        self.store = sqlite_control_store()
        self.calls: list[dict[str, Any]] = []
        self.stack.enter_context(patch("awb_cp.control_store.ControlStore", return_value=self.store))
        self.stack.enter_context(patch("awb_cp.app._NODE_DIRECT_OPENER.open", side_effect=self._node))
        settings = Settings(role="control-plane", data_dir=tmp, admin_token="admin-test",
                            control_signing_key_path=tmp / "signing.key")
        self.client = TestClient(create_control_plane_app(settings))
        self.service = self.client.app.state.control_plane
        self.ctx = self.client.app.state.team
        #: 事务提交后投递给事件中枢的全部事件（按提交顺序）
        self.delivered: list[dict[str, Any]] = []
        deliver = self.ctx.hub.deliver

        def record_and_deliver(events: list[dict[str, Any]]) -> None:
            self.delivered.extend(events)
            deliver(events)

        self.ctx.hub.deliver = record_and_deliver  # type: ignore[method-assign]
        self.node_id = self.service.create_node(name="node-a", public_url="https://node-a.example")["node"]["id"]
        self.admin = {"Authorization": "Bearer admin-test"}

    def _node(self, request: Any, timeout: float = 0) -> _NodeResponse:
        call = json.loads(request.data)
        if call["method"] == "team_models":
            return _NodeResponse({"result": {"models": [{"id": "m1"}], "default_model": "m1"}})
        self.calls.append(call)
        return _NodeResponse({"result": {"ok": True}})

    def node_methods(self) -> list[str]:
        return [c["method"] for c in self.calls]

    def rpc(self, method: str, **params: Any) -> Any:
        return self.client.post("/rpc", headers=self.admin, json={"method": method, "params": params})

    def ok(self, method: str, **params: Any) -> Any:
        r = self.rpc(method, **params)
        assert r.status_code == 200, r.text
        return r.json()["result"]

    def code(self, method: str, **params: Any) -> str:
        r = self.rpc(method, **params)
        assert r.status_code >= 400, r.text
        return r.json().get("code", "")

    def user(self, name: str) -> dict[str, Any]:
        user = self.service.create_user(username=name, password="password-123", node_id=self.node_id)["user"]
        token, _ = self.ctx.signer.issue_access_token(
            user_id=user["id"], node_id=self.node_id, ttl_seconds=3600, assignment_revision=1,
            session_epoch=int(user.get("session_epoch") or 1))
        return {**user, "headers": {"Authorization": f"Bearer {token}"}}

    def space(self, owner: dict, slug: str = "acme") -> str:
        r = self.client.post("/team/v1/spaces", json={"name": slug.title(), "slug": slug}, headers=owner["headers"])
        assert r.status_code == 200, r.text
        return r.json()["result"]["id"]

    def employee(self, owner: dict, space: str, name: str = "Reviewer") -> str:
        r = self.client.post(f"/team/v1/spaces/{space}/employees",
                             json={"name": name, "engine": "claude", "model": "m1"}, headers=owner["headers"])
        assert r.status_code == 200, r.text
        return r.json()["result"]["id"]

    def view(self, owner: dict, employee: str) -> Any:
        return self.client.get(f"/team/v1/employees/{employee}", headers=owner["headers"])

    def run(self, space: str, employee: str, status: str = "running", **fields: Any) -> str:
        run_id = f"trun-{uuid.uuid4().hex}"
        base = dict(trigger_source="assign", coalesced_comment_ids_json=[], delivered_comment_ids_json=[],
                    context_json={}, issue_snapshot_json={}, engine="claude", model="m1", created_at=iso())
        with self.ctx.session() as s:
            s.add(tm.TeamRun(id=run_id, space_id=space, employee_id=employee, kind="quick", status=status,
                             **{**base, **fields}))
        return run_id

    def run_status(self, run_id: str) -> str:
        with self.ctx.session() as s:
            return s.get(tm.TeamRun, run_id).status

    def listed(self) -> dict[str, dict]:
        return {o["id"]: o for o in self.ok("admin_operator_list")["operators"]}

    def close(self) -> None:
        self.stack.close()


@pytest.fixture
def cp(tmp_path: Path):
    c = Cp(tmp_path)
    yield c
    c.close()


def test_accounts_are_annotated_with_team_info(cp: Cp) -> None:
    alice, bob = cp.user("alice"), cp.user("bob")
    sid = cp.space(alice)
    emp = cp.employee(alice, sid)
    cp.run(sid, emp, "running")
    cp.run(sid, emp, "completed")
    rows = cp.listed()
    e = rows[emp]["employee"]
    assert (e["name"], e["space_id"], e["space_name"], e["owner_id"], e["owner_name"]) == (
        "Reviewer", sid, "Acme", alice["id"], alice["display_name"])
    assert (e["owner_ok"], e["engine"], e["model"], e["access"], e["state"], e["active_runs"]) == (
        True, "claude", "m1", "private", "active", 1)
    assert e["archived_at"] is None and e["last_run_at"]
    team = rows[alice["id"]]["team"]
    assert team["spaces"] == [{"id": sid, "name": "Acme", "role": "owner", "sole_owner": True}]
    assert team["employees"] == [{"id": emp, "name": "Reviewer", "space_id": sid, "space_name": "Acme"}]
    assert rows[bob["id"]]["team"] == {"spaces": [], "employees": []}
    assert "employee" not in rows[alice["id"]]
    # 所有者停用后 owner_ok 为假
    cp.store.update_user(alice["id"], active=False)
    assert cp.listed()[emp]["employee"]["owner_ok"] is False
    assert cp.ok("admin_operator_get", user_id=emp)["employee"]["owner_ok"] is False


def test_sole_owner_suspended_is_rescued_by_promoting_member(cp: Cp) -> None:
    alice, bob = cp.user("alice"), cp.user("bob")
    sid = cp.space(alice)
    cp.ok("admin_team_member_set", space_id=sid, user_id=bob["id"], role="member")
    emp = cp.employee(alice, sid)
    summary = lambda: cp.ok("admin_team_space_list")["spaces"][0]  # noqa: E731
    assert summary()["no_active_owner"] is False and summary()["stuck_employee_count"] == 0

    cp.ok("admin_operator_suspend", user_id=alice["id"])
    assert summary()["no_active_owner"] is True and summary()["stuck_employee_count"] == 1

    cp.ok("admin_team_member_set", space_id=sid, user_id=bob["id"], role="owner")
    assert summary()["no_active_owner"] is False

    cp.ok("admin_team_employee_transfer", employee_id=emp, owner_id=bob["id"])
    assert summary()["stuck_employee_count"] == 0

    cp.ok("admin_operator_delete", user_id=alice["id"])
    assert cp.store.get_user(alice["id"]) is None
    members = cp.ok("admin_team_space_get", space_id=sid)["members"]
    assert alice["id"] not in [m["user_id"] for m in members]


def test_disabled_account_cannot_be_promoted_but_can_be_demoted(cp: Cp) -> None:
    alice, bob = cp.user("alice"), cp.user("bob")
    sid = cp.space(alice)
    cp.ok("admin_team_member_set", space_id=sid, user_id=bob["id"], role="member")
    cp.store.update_user(bob["id"], active=False)
    assert cp.code("admin_team_member_set", space_id=sid, user_id=bob["id"], role="admin") == "team_user_not_found"
    assert cp.code("admin_team_member_set", space_id=sid, user_id=bob["id"], role="owner") == "team_user_not_found"

    cp.store.update_user(bob["id"], active=True)
    cp.ok("admin_team_member_set", space_id=sid, user_id=bob["id"], role="owner")
    cp.store.update_user(bob["id"], active=False)
    # 已经在空间里的人，降级不要求启用
    assert cp.ok("admin_team_member_set", space_id=sid, user_id=bob["id"], role="admin")["role"] == "admin"
    assert cp.ok("admin_team_member_set", space_id=sid, user_id=bob["id"], role="member")["role"] == "member"


def test_member_role_change_records_space_activity_as_system(cp: Cp) -> None:
    alice, bob = cp.user("alice"), cp.user("bob")
    sid = cp.space(alice)
    cp.ok("admin_team_member_set", space_id=sid, user_id=bob["id"], role="member")
    cp.ok("admin_team_member_set", space_id=sid, user_id=bob["id"], role="admin")
    with cp.ctx.session() as s:
        acts = list(s.scalars(select(tm.TeamActivity).where(tm.TeamActivity.action == "member_role_changed")))
    assert [(a.space_id, a.issue_id, a.actor_type, a.actor_id, a.details_json) for a in acts] == [
        (sid, None, "system", "", {"user_id": bob["id"], "from_role": "member", "to_role": "admin"})]


def test_sole_owner_ignores_inactive_co_owner(cp: Cp) -> None:
    alice, bob = cp.user("alice"), cp.user("bob")
    sid = cp.space(alice)
    cp.ok("admin_team_member_set", space_id=sid, user_id=bob["id"], role="owner")
    assert cp.listed()[alice["id"]]["team"]["spaces"][0]["sole_owner"] is False
    cp.store.update_user(bob["id"], active=False)
    assert cp.listed()[alice["id"]]["team"]["spaces"][0]["sole_owner"] is True


def test_deleted_employee_tombstone_hidden_orphan_is_null(cp: Cp) -> None:
    alice = cp.user("alice")
    sid = cp.space(alice)
    gone, orphan = cp.employee(alice, sid, "Gone"), cp.employee(alice, sid, "Orphan")
    assert cp.ok("admin_team_employee_delete", employee_id=gone) == {"id": gone, "deleted": True}
    assert gone not in cp.listed()
    assert cp.rpc("admin_operator_get", user_id=gone).status_code == 404
    with cp.ctx.session() as s:
        s.delete(s.get(tm.TeamEmployee, orphan))
    assert cp.listed()[orphan]["employee"] is None
    for method in ("admin_operator_suspend", "admin_operator_archive", "admin_operator_resume"):
        assert cp.code(method, user_id=orphan) == "team_employee_orphan"
    assert cp.code("admin_operator_set_active", user_id=orphan, active=False) == "team_employee_orphan"
    # 遗留账号只能删除：走原删号流程（节点 user_delete + 删 users 行）
    cp.calls.clear()
    cp.ok("admin_operator_delete", user_id=orphan)
    assert "user_delete" in cp.node_methods() and cp.store.get_user(orphan) is None


def test_list_statement_count_does_not_grow_with_accounts(cp: Cp) -> None:
    alice = cp.user("alice")
    sid = cp.space(alice)
    cp.employee(alice, sid, "E0")
    counter = {"n": 0}
    event.listen(cp.store.engine, "before_cursor_execute", lambda *a: counter.__setitem__("n", counter["n"] + 1))
    cp.ok("admin_operator_list")  # 预热
    counter["n"] = 0
    cp.ok("admin_operator_list")
    small = counter["n"]
    for i in range(1, 8):
        user = cp.user(f"u{i}")
        cp.ok("admin_team_member_set", space_id=sid, user_id=user["id"], role="member")
        cp.run(sid, cp.employee(user, sid, f"E{i}"), "queued")
    counter["n"] = 0
    assert len(cp.ok("admin_operator_list")["operators"]) == 16
    assert counter["n"] == small


def test_live_ai_cannot_be_suspended_archived_or_deleted_from_accounts(cp: Cp) -> None:
    """账号管理里不能直接停用、归档、删除团队里还在的数字员工（到团队空间操作）；恢复照常走团队恢复。"""
    alice = cp.user("alice")
    sid = cp.space(alice)
    emp = cp.employee(alice, sid)
    queued = cp.run(sid, emp, "queued")
    for method in ("admin_operator_suspend", "admin_operator_archive"):
        assert cp.code(method, user_id=emp) == "team_employee_managed_in_team"
    assert cp.code("admin_operator_set_active", user_id=emp, active=False) == "team_employee_managed_in_team"
    assert cp.code("admin_operator_delete", user_id=emp) == "team_employee_managed_in_team"
    assert cp.run_status(queued) == "queued" and not cp.view(alice, emp).json()["result"]["archived_at"]
    assert cp.ok("admin_team_employee_archive", employee_id=emp)["state"] == "archived"  # 团队空间页照常能归档
    assert cp.ok("admin_operator_resume", user_id=emp)["operator"]["employee"]["state"] == "active"
    assert not cp.view(alice, emp).json()["result"]["archived_at"]
    cp.ok("admin_team_employee_archive", employee_id=emp)
    assert cp.ok("admin_operator_set_active", user_id=emp, active=True)["operator"]["employee"]["state"] == "active"
    with cp.ctx.session() as s:
        assert s.get(tm.TeamEmployee, emp).deleted_at is None


def test_ai_resume_reactivates_legacy_inactive_user(cp: Cp) -> None:
    alice = cp.user("alice")
    emp = cp.employee(alice, cp.space(alice))
    cp.ok("admin_team_employee_archive", employee_id=emp)
    cp.store.update_user(emp, active=False)
    out = cp.ok("admin_operator_resume", user_id=emp)
    assert out["operator"]["active"] is True and out["operator"]["employee"]["state"] == "active"


def test_ai_has_no_password_or_workspace(cp: Cp) -> None:
    alice = cp.user("alice")
    emp = cp.employee(alice, cp.space(alice))
    assert cp.code("admin_operator_reset_password", user_id=emp) == "operator_is_ai"
    assert cp.code("admin_operator_node_workspace_create", user_id=emp, name="x") == "operator_is_ai"
    assert "user_workspace_create" not in cp.node_methods()
    assert cp.view(alice, emp).json()["result"]["archived_at"] is None
    assert cp.listed()[emp]["employee"]["state"] == "active"


def test_runtime_stop_cancels_runs_first(cp: Cp) -> None:
    alice = cp.user("alice")
    sid = cp.space(alice)
    emp = cp.employee(alice, sid)
    run = cp.run(sid, emp, "running")
    cp.calls.clear()
    cp.ok("admin_operator_node_runtime_stop", user_id=emp)
    assert cp.run_status(run) == "cancelled" and cp.node_methods() == ["user_runtime_stop"]


def test_assign_and_migrate_refused_while_runs_active(cp: Cp) -> None:
    alice = cp.user("alice")
    sid = cp.space(alice)
    emp = cp.employee(alice, sid)
    other = cp.service.create_node(name="node-b", public_url="https://node-b.example")["node"]["id"]
    run = cp.run(sid, emp, "queued")
    assert cp.code("admin_operator_assign", user_id=emp, home_node_id=other) == "team_employee_busy"
    assert cp.code("admin_operator_migrate", user_id=emp, target_node_id=other) == "team_employee_busy"
    cp.ok("admin_team_employee_archive", employee_id=emp)
    assert cp.run_status(run) == "cancelled"
    assert cp.ok("admin_operator_assign", user_id=emp, home_node_id=other)["operator"]["home_node_id"] == other


def test_human_delete_blocked_by_sole_owner_and_employees(cp: Cp) -> None:
    alice, bob = cp.user("alice"), cp.user("bob")
    sid = cp.space(alice)
    emp = cp.employee(alice, sid)
    cp.ok("admin_team_member_set", space_id=sid, user_id=bob["id"], role="member")
    cp.calls.clear()
    assert cp.code("admin_operator_delete", user_id=alice["id"]) == "team_sole_owner"
    cp.ok("admin_team_member_set", space_id=sid, user_id=bob["id"], role="owner")
    assert cp.code("admin_operator_delete", user_id=alice["id"]) == "team_owns_employees"
    assert cp.calls == [] and cp.store.get_user(alice["id"]) is not None  # 没碰节点
    cp.ok("admin_team_employee_transfer", employee_id=emp, owner_id=bob["id"])
    cp.ok("admin_operator_delete", user_id=alice["id"])
    assert cp.store.get_user(alice["id"]) is None
    with cp.ctx.session() as s:
        assert s.get(tm.TeamMember, (sid, alice["id"])) is None
        assert s.get(tm.TeamMember, (sid, bob["id"])).role == "owner"
    assert cp.listed()[emp]["employee"]["owner_id"] == bob["id"]


def test_last_owner_counts_only_active_owners(cp: Cp) -> None:
    alice, bob = cp.user("alice"), cp.user("bob")
    sid = cp.space(alice)
    cp.ok("admin_team_member_set", space_id=sid, user_id=bob["id"], role="owner")
    cp.store.update_user(bob["id"], active=False)
    assert cp.code("admin_team_member_set", space_id=sid, user_id=alice["id"], role="member") == "team_last_owner"
    # 停用的 owner 可以被降下来；不能把停用的人提成 owner
    carol = cp.user("carol")
    cp.ok("admin_team_member_set", space_id=sid, user_id=carol["id"], role="member")
    cp.ok("admin_team_member_set", space_id=sid, user_id=bob["id"], role="member")
    cp.store.update_user(carol["id"], active=False)
    assert cp.code("admin_team_member_set", space_id=sid, user_id=carol["id"], role="owner") == "team_user_not_found"
    assert cp.code("admin_team_member_set", space_id=sid, user_id=alice["id"], role="bogus") == "team_role_invalid"


def test_space_list_and_get_expose_metadata_only(cp: Cp) -> None:
    alice, bob = cp.user("alice"), cp.user("bob")
    sid = cp.space(alice)
    cp.ok("admin_team_member_set", space_id=sid, user_id=bob["id"], role="member")
    e1, e2 = cp.employee(bob, sid, "E1"), cp.employee(alice, sid, "E2")
    cp.run(sid, e1, "completed", input_tokens=1000, output_tokens=500)
    cp.run(sid, e1, "failed", model="m2")
    cp.ok("admin_team_employee_archive", employee_id=e2)
    cp.store.update_user(bob["id"], active=False)
    summary = cp.ok("admin_team_space_list")["spaces"][0]
    assert (summary["id"], summary["name"], summary["member_count"]) == (sid, "Acme", 2)
    assert (summary["employee_count"], summary["archived_employee_count"]) == (1, 1)
    assert (summary["runs_7d"], summary["failed_runs_7d"], summary["tokens_7d"]) == (2, 1, 1500)
    assert summary["no_active_owner"] is False and summary["stuck_employee_count"] == 1
    assert summary["owners"] == [{"user_id": alice["id"], "name": alice["display_name"], "active": True}]
    detail = cp.ok("admin_team_space_get", space_id=sid)
    assert detail["space"]["description"] == "" and detail["space"]["id"] == sid
    assert {m["user_id"]: m["role"] for m in detail["members"]} == {alice["id"]: "owner", bob["id"]: "member"}
    emps = {e["id"]: e for e in detail["employees"]}
    assert emps[e1]["owner_ok"] is False and emps[e1]["runs_30d"] == 2 and emps[e2]["state"] == "archived"
    assert emps[e1]["home_node_id"] == cp.node_id and emps[e1]["home_node_name"] == "node-a"
    assert not {"instructions", "custom_env", "mcp_config"} & set(emps[e1])
    cp.store.update_user(alice["id"], active=False)
    assert cp.ok("admin_team_space_list")["spaces"][0]["no_active_owner"] is True


def test_transfer_and_archive_restore_delete_record_system_actor(cp: Cp) -> None:
    alice, bob, eve = cp.user("alice"), cp.user("bob"), cp.user("eve")
    sid = cp.space(alice)
    cp.ok("admin_team_member_set", space_id=sid, user_id=bob["id"], role="member")
    emp = cp.employee(alice, sid)
    assert cp.code("admin_team_employee_transfer", employee_id=emp, owner_id=eve["id"]) == "team_employee_owner_invalid"
    assert cp.ok("admin_team_employee_transfer", employee_id=emp, owner_id=bob["id"])["owner_id"] == bob["id"]
    assert cp.ok("admin_team_employee_archive", employee_id=emp)["state"] == "archived"
    assert cp.ok("admin_team_employee_restore", employee_id=emp)["state"] == "active"
    cp.ok("admin_team_employee_delete", employee_id=emp)
    with cp.ctx.session() as s:
        acts = list(s.scalars(select(tm.TeamActivity).where(tm.TeamActivity.action == "employee_owner_transferred")))
    events = [e for e in cp.delivered if e["type"] in ("employee:updated", "employee:deleted")]
    assert acts and all((a.actor_type, a.actor_id) == ("system", "") for a in acts)
    assert any(e["type"] == "employee:deleted" and (e["actor_type"], e["actor_id"]) == ("system", "") for e in events)


def test_delete_employee_flow_errors_are_coded(cp: Cp) -> None:
    alice = cp.user("alice")
    sid = cp.space(alice)
    emp = cp.employee(alice, sid)
    r = cp.client.post(f"/team/v1/spaces/{sid}/squads", json={"name": "S", "leader_id": emp},
                       headers=alice["headers"])
    assert r.status_code == 200, r.text
    assert cp.code("admin_team_employee_delete", employee_id=emp) == "team_employee_leads_squad"
    assert cp.listed()[emp]["employee"]["state"] == "active"
    assert cp.code("admin_team_employee_delete", employee_id="nope") == "team_employee_not_found"


def test_space_delete_shares_team_flow(cp: Cp) -> None:
    alice = cp.user("alice")
    sid = cp.space(alice)
    emp = cp.employee(alice, sid)
    cp.run(sid, emp, "running")
    assert cp.ok("admin_team_space_delete", space_id=sid) == {"deleted": True}
    assert cp.ok("admin_team_space_list") == {"spaces": []}
    with cp.ctx.session() as s:
        assert s.get(tm.TeamSpace, sid) is None and s.get(tm.TeamEmployee, emp) is None
    assert cp.store.get_user(emp) is None, "删空间后员工的 AI 账号没被清掉"
    assert emp not in cp.listed()
    assert cp.code("admin_team_space_delete", space_id=sid) == "team_space_not_found"


def test_new_rpcs_require_params(cp: Cp) -> None:
    assert cp.rpc("admin_team_space_get").status_code == 400
    assert cp.rpc("admin_team_member_set", space_id="x", user_id="y").status_code == 400
    assert cp.rpc("admin_team_employee_transfer", employee_id="x").status_code == 400
