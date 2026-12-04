"""第 2 项：数字员工。"""

from __future__ import annotations

import io
import json
from typing import Any
from urllib.error import HTTPError

from fastapi.testclient import TestClient
from awb_common.config import Settings
from awb_cp import models as cm
from awb_cp.app import create_control_plane_app
from awb_cp.team import employees
from sqlalchemy import select
from awb_cp.team import models as tm
from team_harness import TeamHarness


def _space(h: TeamHarness, owner: dict, slug: str = "acme") -> str:
    r = h.client.post("/team/v1/spaces", json={"name": "Acme", "slug": slug}, headers=owner["headers"])
    assert r.status_code == 200, r.text
    return r.json()["result"]["id"]


def _add(h: TeamHarness, actor: dict, space: str, user: dict, role: str = "member") -> None:
    r = h.client.post(f"/team/v1/spaces/{space}/members", json={"user_id": user["id"], "role": role},
                      headers=actor["headers"])
    assert r.status_code == 200, r.text


def _create(h: TeamHarness, actor: dict, space: str, **body: Any) -> Any:
    return h.client.post(f"/team/v1/spaces/{space}/employees", json={"name": "Reviewer", "engine": "claude", "model": "m1", **body},
                         headers=actor["headers"])


def _emp(h: TeamHarness, actor: dict, space: str, **body: Any) -> dict:
    r = _create(h, actor, space, **body)
    assert r.status_code == 200, r.text
    return r.json()["result"]


#: 起草用的模型目录：m1 是表单里选的那个
DRAFT_CATALOG = {"models": [{"id": "m1", "display_name": "Model 1", "default_effort": "high"},
                            {"id": "m2", "display_name": "Model 2", "default_effort": "low"}], "default_model": "m1"}


def _drafting(reply: Any) -> Any:
    """节点桩：team_models 回 DRAFT_CATALOG，其余（team_draft）回 ``{"text": reply()}``。"""
    def handler(node_id: str, method: str, params: dict) -> Any:
        return DRAFT_CATALOG if method == "team_models" else {"text": reply(), "model": params.get("model")}
    return handler


#: 各引擎的模型目录（节点 team_models 的回复）：改模型、换引擎都要落在这份目录里
CATALOGS = {
    "claude": DRAFT_CATALOG,
    "codex": {"models": [{"id": "gpt-x", "display_name": "GPT X", "default_effort": "low"}], "default_model": "gpt-x"},
}


def _catalogs(node_id: str, method: str, params: dict) -> Any:
    return CATALOGS[params["engine"]] if method == "team_models" else {"ok": True}


def _events(h: TeamHarness, user: dict, kind: str) -> list[dict]:
    events = h.events_for(user)
    return [e for e in events if e["type"] == kind]


def test_create_makes_ai_user_on_creators_node_that_cannot_sign_in() -> None:
    h = TeamHarness()
    node_b = h.add_node("node-b")
    alice = h.add_user("alice", node=node_b)
    sid = _space(h, alice)
    emp = _emp(h, alice, sid, name="前端 Reviewer", description="审 PR", instructions="只审不改",
               starters=[{"label": "审查", "prompt": "审查最新的 PR"}], model="m1",
               custom_env={"GITLAB_TOKEN": "glpat-x"}, mcp_config={"x": {"command": "y"}})
    user = h.store.get_user(emp["id"])
    assert user["kind"] == "ai" and user["display_name"] == "前端 Reviewer"
    assert user["username"].startswith("emp-")
    assert h.store.get_user_assignment(emp["id"])["node_id"] == node_b["id"]
    assert [(n, u["id"]) for n, u in h.pushed] == [(node_b["id"], emp["id"])]
    assert emp["owner_id"] == alice["id"] and emp["access"] == "private" and emp["memory_enabled"] is True
    assert emp["max_concurrent"] == 6 and emp["engine"] == "claude" and emp["warnings"] == []
    assert emp["starters"] == [{"label": "审查", "prompt": "审查最新的 PR"}]
    assert emp["custom_env_count"] == 1 and "custom_env" not in emp
    assert emp["mcp_config"] == {"x": {"command": "y"}}
    # 不能登录：账号密码路径拒绝，节点票也进不了 Team 接口
    assert h.store.authenticate_user(user["username"], "anything") is None
    r = h.client.get("/team/v1/events", headers={"Authorization": f"Bearer {h.token_for(emp['id'])}"})
    assert r.status_code == 401
    assert [e["payload"]["employee"]["id"] for e in _events(h, alice, "employee:created")] == [emp["id"]]
    assert _events(h, alice, "employee:created")[0]["payload"]["employee"]["mcp_config"] is None


def test_employee_events_follow_each_members_visibility() -> None:
    h = TeamHarness()
    alice, bob, carol = (h.add_user(name) for name in ("alice", "bob", "carol"))
    sid = _space(h, alice)
    _add(h, alice, sid, bob)
    _add(h, alice, sid, carol)
    employee = _emp(h, alice, sid, access="members", access_members=[bob["id"]], instructions="private instructions")
    assert _events(h, bob, "employee:created")[0]["payload"]["employee"]["instructions"] == "private instructions"
    assert _events(h, carol, "employee:created") == []
    response = h.client.patch(f"/team/v1/employees/{employee['id']}", headers=alice["headers"], json={"access": "private"})
    assert response.status_code == 200, response.text
    assert _events(h, bob, "employee:updated") == []
    assert _events(h, bob, "employee:access_changed")[-1]["payload"] == {}


def test_create_validation() -> None:
    h = TeamHarness()
    alice, outsider = h.add_user("alice"), h.add_user("zed")
    sid = _space(h, alice)

    def code(**body: Any) -> tuple[int, str]:
        r = _create(h, alice, sid, **body)
        return r.status_code, r.json().get("code", "")

    assert code(engine=None) == (400, "team_employee_engine_invalid")
    assert code(model="") == (400, "team_employee_invalid")
    assert code(model=None) == (400, "team_employee_invalid")
    assert code(engine="claude-code") == (400, "team_employee_engine_invalid")
    assert code(name=" ") == (400, "team_employee_invalid")
    assert code(starters=[{"label": "a", "prompt": "b"}] * 4) == (400, "team_employee_invalid")
    assert code(starters=[{"label": "a"}]) == (400, "team_employee_invalid")
    assert code(max_concurrent=0) == (400, "team_employee_invalid")
    assert code(access="members", access_members=[outsider["id"]]) == (400, "team_employee_access_invalid")
    assert code(custom_env={"ANTHROPIC_BASE_URL": "http://evil"}) == (400, "team_employee_env_reserved")
    assert code(custom_env={"PATH": "/x"}) == (400, "team_employee_env_reserved")
    assert code(custom_env={"1BAD": "x"}) == (400, "team_employee_env_invalid")
    assert code(skill_ids=["nope"]) == (400, "team_skill_not_found")
    _emp(h, alice, sid)
    assert code() == (409, "team_employee_name_taken")
    assert _create(h, outsider, sid).status_code == 404
    # 失败的请求不留 AI 用户
    assert sum(1 for u in h.store.list_users() if u["kind"] == "ai") == 1


def test_global_instructions_allow_32000_characters_on_create_and_update() -> None:
    h = TeamHarness()
    alice = h.add_user("alice")
    sid = _space(h, alice)
    headers = alice["headers"]
    instructions = "📝" * 32_000
    too_long = instructions + "字"

    rejected = _create(h, alice, sid, instructions=too_long)
    assert (rejected.status_code, rejected.json()["code"]) == (400, "team_employee_invalid")
    emp = _emp(h, alice, sid, instructions=f"\n{instructions}\n")
    assert emp["instructions"] == instructions

    url = f"/team/v1/employees/{emp['id']}"
    updated = "规" * 32_000
    saved = h.client.patch(url, json={"instructions": updated}, headers=headers)
    assert saved.status_code == 200, saved.text
    rejected = h.client.patch(url, json={"instructions": too_long}, headers=headers)
    assert (rejected.status_code, rejected.json()["code"]) == (400, "team_employee_invalid")
    assert h.client.get(url, headers=headers).json()["result"]["instructions"] == updated


def test_create_model_must_be_listed_for_the_owners_engine() -> None:
    h = TeamHarness(node_handler=_catalogs)
    node_b = h.add_node("node-b")
    alice = h.add_user("alice", node=node_b)
    sid = _space(h, alice)

    rejected = _create(h, alice, sid, engine="codex", model="m1")

    assert (rejected.status_code, rejected.json()["code"]) == (400, "team_employee_model_invalid")
    assert h.node_calls == [(node_b["id"], "team_models", {"user_id": alice["id"], "engine": "codex"})]
    assert not h.pushed
    assert all(user["kind"] != "ai" for user in h.store.list_users())
    assert _emp(h, alice, sid, engine="codex", model="gpt-x")["model"] == "gpt-x"


def test_view_manage_invoke_matrix() -> None:
    h = TeamHarness()
    owner, admin, member, listed = (h.add_user(n) for n in ("owner", "admin", "member", "listed"))
    sid = _space(h, owner)
    creator = h.add_user("creator")  # 数字员工所有者，和空间 owner 分开
    _add(h, owner, sid, admin, "admin")
    _add(h, owner, sid, member)
    _add(h, owner, sid, listed)
    _add(h, owner, sid, creator)
    emp = _emp(h, creator, sid)

    def visible(user: dict) -> bool:
        listed_ids = [e["id"] for e in h.client.get(f"/team/v1/spaces/{sid}/employees",
                                                      headers=user["headers"]).json()["result"]]
        got = h.client.get(f"/team/v1/employees/{emp['id']}", headers=user["headers"])
        assert (emp["id"] in listed_ids) == (got.status_code == 200)
        return got.status_code == 200

    def flags(user: dict) -> tuple[bool, bool]:
        v = h.client.get(f"/team/v1/employees/{emp['id']}", headers=user["headers"]).json()["result"]
        return v["can_manage"], v["can_invoke"]

    # private：所有者看得见能用；空间 owner/admin 看得见能管不能用；普通成员看不见
    assert flags(creator) == (True, True)
    assert h.client.get(f"/team/v1/employees/{emp['id']}", headers=creator["headers"]).json()["result"]["is_owner"]
    assert not h.client.get(f"/team/v1/employees/{emp['id']}", headers=owner["headers"]).json()["result"]["is_owner"]
    assert flags(owner) == (True, False) and flags(admin) == (True, False)
    assert not visible(member) and not visible(listed)

    h.client.patch(f"/team/v1/employees/{emp['id']}", json={"access": "members", "access_members": [listed["id"]]},
                   headers=creator["headers"])
    assert visible(listed) and flags(listed) == (False, True)
    assert not visible(member)
    v = h.client.get(f"/team/v1/employees/{emp['id']}", headers=listed["headers"]).json()["result"]
    assert v["mcp_config"] is None  # 非管理者读不到 MCP 配置

    h.client.patch(f"/team/v1/employees/{emp['id']}", json={"access": "space"}, headers=creator["headers"])
    assert visible(member) and flags(member) == (False, True)
    assert h.client.patch(f"/team/v1/employees/{emp['id']}", json={"name": "x"},
                          headers=member["headers"]).status_code == 403
    with h.ctx.session() as session:
        assert session.get(tm.TeamEmployee, emp["id"]).access_members_json == []


def test_only_owner_changes_access_admin_can_edit_rest() -> None:
    h = TeamHarness(node_handler=_catalogs)
    owner, creator = h.add_user("owner"), h.add_user("creator")
    sid = _space(h, owner)
    _add(h, owner, sid, creator)
    emp = _emp(h, creator, sid)
    url = f"/team/v1/employees/{emp['id']}"
    r = h.client.patch(url, json={"access": "space"}, headers=owner["headers"])
    assert r.status_code == 403 and r.json()["code"] == "team_employee_access_owner_only"
    # 原样重交不算改
    assert h.client.patch(url, json={"access": "private", "instructions": "do x"},
                          headers=owner["headers"]).status_code == 200
    r = h.client.patch(url, json={"name": "Renamed", "engine": "codex", "model": "gpt-x", "max_concurrent": 3},
                       headers=owner["headers"]).json()["result"]
    assert (r["name"], r["engine"], r["model"], r["max_concurrent"], r["instructions"]) == (
        "Renamed", "codex", "gpt-x", 3, "do x")
    assert h.store.get_user(emp["id"])["display_name"] == "Renamed"
    assert h.pushed[-1][1]["display_name"] == "Renamed"


def test_transfer_only_changes_owner_and_leaves_trace() -> None:
    h = TeamHarness()
    alice, bob, carol, outsider = (h.add_user(n) for n in ("alice", "bob", "carol", "zed"))
    sid = _space(h, alice)
    _add(h, alice, sid, bob)
    _add(h, alice, sid, carol)
    emp = _emp(h, bob, sid, access="members", access_members=[carol["id"]], custom_env={"GITLAB_TOKEN": "t"})
    url = f"/team/v1/employees/{emp['id']}/transfer"
    assert h.client.post(url, json={"owner_id": bob["id"]}, headers=carol["headers"]).status_code == 403
    assert h.client.post(url, json={"owner_id": outsider["id"]}, headers=bob["headers"]).status_code == 400
    # AI 用户不能当所有者
    assert h.client.post(url, json={"owner_id": emp["id"]}, headers=bob["headers"]).status_code == 400
    # 空间 owner 也能转交
    r = h.client.post(url, json={"owner_id": carol["id"]}, headers=alice["headers"])
    assert r.status_code == 200, r.text
    after = r.json()["result"]
    assert after["owner_id"] == carol["id"]
    assert (after["access"], after["access_members"], after["custom_env_count"]) == ("members", [carol["id"]], 1)
    assert h.store.get_user_assignment(emp["id"])["node_id"] == h.default_node["id"]
    with h.ctx.session() as session:
        acts = session.query(tm.TeamActivity).filter_by(action="employee_owner_transferred").all()
    assert [(a.details_json["from_owner_id"], a.details_json["to_owner_id"]) for a in acts] == \
        [(bob["id"], carol["id"])]


def test_archive_emits_bus_and_restore() -> None:
    h = TeamHarness()
    alice, bob = h.add_user("alice"), h.add_user("bob")
    sid = _space(h, alice)
    _add(h, alice, sid, bob)
    emp = _emp(h, bob, sid, access="space")
    seen: list[tuple[str, str]] = []
    h.ctx.bus.on("employee.archived", lambda session, employee, actor_id, **_: seen.append((employee.user_id, actor_id)))
    r = h.client.post(f"/team/v1/employees/{emp['id']}/archive", headers=alice["headers"]).json()["result"]
    assert r["archived_at"] and r["can_invoke"] is False
    assert seen == [(emp["id"], alice["id"])]
    assert h.client.get(f"/team/v1/spaces/{sid}/employees", headers=bob["headers"]).json()["result"] == []
    assert len(h.client.get(f"/team/v1/spaces/{sid}/employees?include_archived=true",
                            headers=bob["headers"]).json()["result"]) == 1
    assert _events(h, alice, "employee:archived")
    r = h.client.post(f"/team/v1/employees/{emp['id']}/restore", headers=bob["headers"]).json()["result"]
    assert r["archived_at"] is None and r["can_invoke"] is True
    assert _events(h, alice, "employee:restored")


def test_delete_removes_node_account_and_clears_references() -> None:
    """删除：先归档（取消运行），再让节点删 Linux 用户和个人目录，最后清引用、摘节点归属、名字让出来。"""
    h = TeamHarness()
    alice, bob = h.add_user("alice"), h.add_user("bob")
    sid = _space(h, alice)
    _add(h, alice, sid, bob)
    emp = _emp(h, alice, sid, access="space")
    lead = _emp(h, alice, sid, name="Lead", access="space")
    hdr = alice["headers"]
    squad = h.client.post(f"/team/v1/spaces/{sid}/squads", json={"name": "S", "leader_id": lead["id"]},
                          headers=hdr).json()["result"]["id"]
    assert h.client.post(f"/team/v1/squads/{squad}/members", json={"member_type": "employee", "member_id": emp["id"]},
                         headers=hdr).status_code == 200
    todo = h.client.post(f"/team/v1/spaces/{sid}/issues", json={"title": "todo", "assignee_type": "employee",
                                                                "assignee_id": emp["id"]}, headers=hdr).json()["result"]
    done = h.client.post(f"/team/v1/spaces/{sid}/issues", json={"title": "done", "status": "done",
                                                                "assignee_type": "employee", "assignee_id": emp["id"]},
                         headers=hdr).json()["result"]
    with h.ctx.session() as session:
        session.add(tm.TeamAutopilot(id="tap_1", space_id=sid, title="Nightly", assignee_type="employee",
                                     assignee_id=emp["id"], created_by=alice["id"], created_at="t", updated_at="t"))
    archived: list[str] = []
    h.ctx.bus.on("employee.archived", lambda session, employee, **_: archived.append(employee.user_id))

    assert h.client.delete(f"/team/v1/employees/{emp['id']}", headers=bob["headers"]).status_code == 403
    r = h.client.delete(f"/team/v1/employees/{lead['id']}", headers=hdr)
    assert (r.status_code, r.json()["code"]) == (409, "team_employee_leads_squad")

    h.node_calls.clear()
    r = h.client.delete(f"/team/v1/employees/{emp['id']}", headers=hdr)
    assert r.status_code == 200, r.text
    assert archived == [emp["id"]]
    assert h.node_calls == [(h.default_node["id"], "user_delete", {"user_id": emp["id"]})]
    assert h.store.get_user_assignment(emp["id"]) is None
    user = h.store.get_user(emp["id"])
    assert (user["active"], user["lifecycle"], user["display_name"]) == (False, "archived", "Reviewer")
    get = lambda path: h.client.get(f"/team/v1{path}", headers=hdr)  # noqa: E731
    assert [e["id"] for e in get(f"/spaces/{sid}/employees?include_archived=true").json()["result"]] == [lead["id"]]
    assert get(f"/employees/{emp['id']}").status_code == 404
    assert get(f"/issues/{todo['id']}").json()["result"]["assignee_id"] is None
    assert get(f"/issues/{done['id']}").json()["result"]["assignee_id"] == emp["id"]
    with h.ctx.session() as session:
        assert session.get(tm.TeamAutopilot, "tap_1").status == "paused"
        assert session.get(tm.TeamSquadMember, (squad, "employee", emp["id"])) is None
    assert _events(h, alice, "employee:deleted")[0]["payload"] == {"employee_id": emp["id"]}
    assert _create(h, alice, sid).status_code == 200  # 名字让出来了


def test_delete_stops_at_archived_when_node_cleanup_fails() -> None:
    def node(node_id: str, method: str, params: dict) -> Any:
        if method == "user_delete":
            raise RuntimeError("node offline")
        if method == "user_data_size":
            return {"bytes": 2048}
        return TeamHarness.default_node_handler(node_id, method, params)

    h = TeamHarness(node_handler=node)
    alice = h.add_user("alice")
    sid = _space(h, alice)
    emp = _emp(h, alice, sid)
    assert h.client.get(f"/team/v1/employees/{emp['id']}/disk-usage",
                        headers=alice["headers"]).json()["result"] == {"bytes": 2048}
    r = h.client.delete(f"/team/v1/employees/{emp['id']}", headers=alice["headers"])
    assert (r.status_code, r.json()["code"]) == (502, "team_employee_node_cleanup_failed")
    got = h.client.get(f"/team/v1/employees/{emp['id']}", headers=alice["headers"]).json()["result"]
    assert got["archived_at"] and h.store.get_user_assignment(emp["id"]) is not None
    h.node_handler = lambda *_: {"ok": True}
    assert h.client.delete(f"/team/v1/employees/{emp['id']}", headers=alice["headers"]).status_code == 200


def test_disk_usage_is_null_when_node_unreachable() -> None:
    def node(node_id: str, method: str, params: dict) -> Any:
        raise RuntimeError("node offline")

    h = TeamHarness()
    alice = h.add_user("alice")
    sid = _space(h, alice)
    emp = _emp(h, alice, sid)
    h.node_handler = node
    assert h.client.get(f"/team/v1/employees/{emp['id']}/disk-usage",
                        headers=alice["headers"]).json()["result"] == {"bytes": None}


def test_tool_switches_default_on_only_managers_change_them_and_copy_keeps_them() -> None:
    from awb_cp.team.employees import SERVICE_FIELDS

    h = TeamHarness()
    owner, member, admin = h.add_user("owner"), h.add_user("member"), h.add_user("admin")
    sid = _space(h, owner)
    _add(h, owner, sid, member)
    _add(h, owner, sid, admin, role="admin")
    emp = _emp(h, owner, sid)
    assert (emp["ssh_enabled"], emp["docs_enabled"], emp["host_enabled"]) == (True, True, True)
    url = f"/team/v1/employees/{emp['id']}"
    assert h.client.patch(url, json={"host_enabled": False}, headers=member["headers"]).status_code == 403
    r = h.client.patch(url, json={"ssh_enabled": False, "docs_enabled": False, "host_enabled": False}, headers=admin["headers"])
    assert r.status_code == 200, r.text
    assert (r.json()["result"]["ssh_enabled"], r.json()["result"]["docs_enabled"], r.json()["result"]["host_enabled"]) == (False, False, False)
    cp = h.client.post(f"{url}/copy", json={}, headers=owner["headers"]).json()["result"]
    assert (cp["ssh_enabled"], cp["docs_enabled"], cp["host_enabled"]) == (False, False, False)
    # 数字员工自己的工具（employee_update 那条路）不能改自己的开关
    assert not {"ssh_enabled", "docs_enabled", "host_enabled"} & SERVICE_FIELDS


def test_copy_keeps_avatar_reference_even_when_object_is_lost(object_store) -> None:
    """复制照搬头像引用：源员工头像对象丢了，副本不会变成没头像，对象补回来两个都好。"""
    from awb_cp import avatar_store

    png = "data:image/png;base64,iVBORw0KGgo="
    h = TeamHarness()
    owner = h.add_user("owner")
    sid = _space(h, owner)
    src = _emp(h, owner, sid, avatar=png)
    r = h.client.post(f"/team/v1/employees/{src['id']}/copy", json={}, headers=owner["headers"])
    assert r.status_code == 200, r.text
    assert r.json()["result"]["avatar"] == png  # 回包是图，不是 avatar:<sha> 引用

    key = next(k for k in object_store.objects if k.startswith("avatars/"))
    saved = object_store.objects.pop(key)
    avatar_store._load.cache_clear()
    r = h.client.post(f"/team/v1/employees/{src['id']}/copy", json={"name": "second"}, headers=owner["headers"])
    assert r.status_code == 200, r.text
    lost = r.json()["result"]
    assert lost["avatar"] == ""
    object_store.objects[key] = saved
    got = h.client.get(f"/team/v1/employees/{lost['id']}", headers=owner["headers"]).json()["result"]
    assert got["avatar"] == png


def test_copy_creates_new_ai_user_without_secrets() -> None:
    h = TeamHarness()
    alice, bob = h.add_user("alice"), h.add_user("bob")
    sid = _space(h, alice)
    _add(h, alice, sid, bob)
    with h.ctx.session() as session:
        session.add(tm.TeamSkill(id="tsk_1", space_id=sid, name="review", description="", content="x",
                                 config_json={}, created_by=alice["id"], created_at="t", updated_at="t"))
    src = _emp(h, alice, sid, access="space", instructions="do", starters=[{"label": "a", "prompt": "b"}],
               custom_env={"GITLAB_TOKEN": "t"}, mcp_config={"m": {}}, skill_ids=["tsk_1"],
               model="m1", effort="high", max_concurrent=2)
    r = h.client.post(f"/team/v1/employees/{src['id']}/copy", json={}, headers=bob["headers"])
    assert r.status_code == 200, r.text
    cp = r.json()["result"]
    assert cp["id"] != src["id"] and cp["name"] == "Reviewer（副本）" and cp["owner_id"] == bob["id"]
    assert h.store.get_user(cp["id"])["kind"] == "ai"
    assert (cp["instructions"], cp["starters"], cp["model"], cp["effort"], cp["max_concurrent"],
            cp["access"]) == ("do", [{"label": "a", "prompt": "b"}], "m1", "high", 2, "space")
    assert cp["custom_env_count"] == 0 and cp["mcp_config"] == {}
    assert [s["id"] for s in cp["skills"]] == ["tsk_1"]
    nos = h.client.post(f"/team/v1/employees/{src['id']}/copy", json={"name": "Bare", "with_skills": False},
                        headers=bob["headers"]).json()["result"]
    assert nos["skills"] == [] and nos["name"] == "Bare"
    assert h.client.post(f"/team/v1/employees/{src['id']}/copy", json={},
                         headers=bob["headers"]).status_code == 409


def test_member_removed_archives_owned_employees_and_purges_access_lists() -> None:
    """照 Multica revokeAndRemoveMember：他拥有的员工归档，从 Access 名单里去掉他；恢复后能转交给别人。"""
    h = TeamHarness()
    alice, bob, carol = h.add_user("alice"), h.add_user("bob"), h.add_user("carol")
    sid = _space(h, alice)
    _add(h, alice, sid, bob)
    _add(h, alice, sid, carol)
    owned = _emp(h, bob, sid, name="Bobs")
    shared = _emp(h, carol, sid, name="Carols", access="members", access_members=[bob["id"]])
    archived: list[str] = []
    h.ctx.bus.on("employee.archived", lambda session, employee, **_: archived.append(employee.user_id))
    r = h.client.delete(f"/team/v1/spaces/{sid}/members/{bob['id']}", headers=alice["headers"])
    assert r.status_code == 200, r.text
    assert archived == [owned["id"]]
    with h.ctx.session() as session:
        assert session.get(tm.TeamEmployee, owned["id"]).archived_by == alice["id"]
        assert session.get(tm.TeamEmployee, shared["id"]).access_members_json == []
        assert session.get(tm.TeamEmployee, shared["id"]).archived_at is None
    base = f"/team/v1/employees/{owned['id']}"
    assert h.client.post(f"{base}/restore", headers=alice["headers"]).status_code == 200
    got = h.client.post(f"{base}/transfer", json={"owner_id": carol["id"]}, headers=alice["headers"]).json()["result"]
    assert (got["owner_id"], got["archived_at"]) == (carol["id"], None)


def test_space_deleted_archives_employees_and_purges_ai_users(monkeypatch) -> None:
    """删空间：员工归档、AI 用户停用并推给节点；提交后节点删 Linux 用户和工位，再删 AI 账号。"""
    h = TeamHarness()
    alice = h.add_user("alice")
    sid = _space(h, alice)
    emp = _emp(h, alice, sid)
    archived: list[str] = []
    h.ctx.bus.on("employee.archived", lambda session, employee, **_: archived.append(employee.user_id))
    purges: list[tuple] = []
    monkeypatch.setattr(employees, "in_background", lambda fn, *args: purges.append((fn, args)))
    h.pushed.clear()
    assert h.client.delete(f"/team/v1/spaces/{sid}", headers=alice["headers"]).status_code == 200
    assert archived == [emp["id"]]
    user = h.store.get_user(emp["id"])
    assert (user["active"], user["lifecycle"]) == (False, "archived")
    # 提交之后推给节点，推的是停用后的投影
    assert [(u["id"], u["active"]) for _n, u in h.pushed] == [(emp["id"], False)]
    [(fn, args)] = purges
    fn(*args)
    assert (h.default_node["id"], "user_delete", {"user_id": emp["id"]}) in h.node_calls
    assert h.store.get_user(emp["id"]) is None


def test_space_deleted_purge_keeps_ai_user_when_node_fails() -> None:
    """节点清不掉就留着 AI 账号（管理端「遗留员工」里手动删），不先删控制面这行。"""
    def fail(node_id, method, params):
        if method == "user_delete":
            raise RuntimeError("node down")
        return TeamHarness.default_node_handler(node_id, method, params)
    h = TeamHarness(node_handler=fail)
    alice = h.add_user("alice")
    sid = _space(h, alice)
    emp = _emp(h, alice, sid)
    assert h.client.delete(f"/team/v1/spaces/{sid}", headers=alice["headers"]).status_code == 200
    assert h.store.get_user(emp["id"]) is not None and h.store.get_user_assignment(emp["id"]) is not None


def test_env_read_write_only_for_owner_and_space_admins() -> None:
    h = TeamHarness()
    alice, bob, carol = h.add_user("alice"), h.add_user("bob"), h.add_user("carol")
    sid = _space(h, alice)
    _add(h, alice, sid, bob)
    _add(h, alice, sid, carol)
    emp = _emp(h, bob, sid, access="space", custom_env={"A": "1"})
    url = f"/team/v1/employees/{emp['id']}/env"
    assert h.client.get(url, headers=carol["headers"]).status_code == 403
    assert h.client.put(url, json={"env": {"B": "2"}}, headers=carol["headers"]).status_code == 403
    assert h.client.get(url, headers=bob["headers"]).json()["result"] == {"env": {"A": "1"}}
    assert h.client.put(url, json={"env": {"GITLAB_TOKEN": "x"}}, headers=alice["headers"]).status_code == 200
    assert h.client.get(url, headers=bob["headers"]).json()["result"] == {"env": {"GITLAB_TOKEN": "x"}}
    assert h.client.put(url, json={"env": {"HOME": "/"}}, headers=bob["headers"]).status_code == 400
    detail = h.client.get(f"/team/v1/employees/{emp['id']}", headers=carol["headers"]).json()["result"]
    assert "custom_env" not in json.dumps(detail).replace("custom_env_count", "")
    assert "GITLAB_TOKEN" not in json.dumps(_events(h, carol, "employee:updated"))


def test_draft_goes_through_creators_node_oneshot() -> None:
    reply = 'Sure:\n```json\n{"reply": "先给你一版", "name": "PR 审查", "description": "审前端 PR", "instructions": "只审不改", ' \
            '"starters": [{"label": "审查", "prompt": "审一下"}, {"label": "", "prompt": "x"}]}\n```'
    h = TeamHarness(node_handler=_drafting(lambda: reply))
    alice = h.add_user("alice")
    sid = _space(h, alice)
    url = f"/team/v1/spaces/{sid}/employees/draft"
    r = h.client.post(url, json={"message": "帮我审 PR", "engine": "codex", "model": "m1"}, headers=alice["headers"])
    assert r.status_code == 200, r.text
    out = r.json()["result"]
    assert out["reply"] == "先给你一版" and out["session_id"]
    assert out["patch"] == {"name": "PR 审查", "description": "审前端 PR", "instructions": "只审不改",
                            "starters": [{"label": "审查", "prompt": "审一下"}]}
    node_id, method, params = h.node_calls[-1]
    assert (node_id, method, params["user_id"], params["engine"], params["model"]) == \
        (h.default_node["id"], "team_draft", alice["id"], "codex", "m1")
    assert "帮我审 PR" in params["prompt"] and '"id": "m2"' in params["prompt"]
    assert h.client.post(url, json={"message": "x", "model": "m1"}, headers=alice["headers"]).status_code == 400
    # 模型必填，且只能是我目录里的
    r = h.client.post(url, json={"message": "x", "engine": "claude"}, headers=alice["headers"])
    assert (r.status_code, r.json()["code"]) == (400, "team_employee_invalid")
    r = h.client.post(url, json={"message": "x", "engine": "claude", "model": "nope"}, headers=alice["headers"])
    assert (r.status_code, r.json()["code"]) == (400, "team_employee_model_invalid")

    h.node_handler = _drafting(lambda: "no json here")
    r = h.client.post(url, json={"message": "x", "engine": "claude", "model": "m1"}, headers=alice["headers"])
    assert (r.status_code, r.json()["code"]) == (502, "team_employee_draft_invalid")

    def boom(*_: Any) -> Any:
        raise RuntimeError("execution node returned HTTP 400: oneshot quota exceeded")

    h.node_handler = boom
    r = h.client.post(url, json={"message": "x", "engine": "claude", "model": "m1"}, headers=alice["headers"])
    assert r.status_code == 502 and "quota" in r.json()["error"]
    # 失败的那一句不留下空对话
    assert [r["id"] for r in h.client.get(f"{url}-sessions", headers=alice["headers"]).json()["result"]] == [out["session_id"]]


def test_draft_preserves_long_instructions_and_rejects_oversized_reply() -> None:
    original = ("规📝\n\\" * 8_000)
    updated = "审" + original[1:]
    replies = iter([
        json.dumps({"reply": "已修改", "instructions": updated}, ensure_ascii=False),
        json.dumps({"reply": "超限", "instructions": updated + "字"}, ensure_ascii=False),
    ])
    h = TeamHarness(node_handler=_drafting(lambda: next(replies)))
    alice = h.add_user("alice")
    sid = _space(h, alice)
    url = f"/team/v1/spaces/{sid}/employees/draft"
    headers = alice["headers"]
    body = {"message": "改开头", "engine": "codex", "model": "m1", "draft": {"instructions": original}}

    first = h.client.post(url, json=body, headers=headers)
    assert first.status_code == 200, first.text
    result = first.json()["result"]
    assert result["patch"]["instructions"] == updated
    prompt = h.node_calls[-1][2]["prompt"]
    draft_json = prompt.split("Current draft:\n", 1)[1].split("\n\nAvailable skills:", 1)[0]
    assert json.loads(draft_json)["instructions"] == original

    rejected = h.client.post(url, json={**body, "session_id": result["session_id"]}, headers=headers)
    assert (rejected.status_code, rejected.json().get("code")) == (502, "team_employee_draft_invalid")
    session = h.client.get(f"/team/v1/employee-draft-sessions/{result['session_id']}", headers=headers)
    saved = session.json()["result"]
    assert saved["draft"]["instructions"] == updated
    assert saved["messages"] == result["messages"]


def test_draft_can_pick_model_and_access_only_from_listed_choices() -> None:
    replies = iter([])
    h = TeamHarness(node_handler=_drafting(lambda: next(replies)))
    alice, bob = h.add_user("alice"), h.add_user("bob")
    sid = _space(h, alice)
    _add(h, alice, sid, bob)
    url = f"/team/v1/spaces/{sid}/employees/draft"
    replies = iter([
        # 换模型：思考强度跟着换成那个模型的推荐档；指定成员只认空间里列出来的人（不列所有者自己）
        '{"reply": "好", "model": "m2", "access": "members", "access_members": ["%s", "%s", "ghost"]}' % (bob["id"], alice["id"]),
        # 目录外的模型、不认识的档位都丢掉；不是指定成员时清空成员
        '{"reply": "好", "model": "nope", "access": "space", "access_members": ["%s"]}' % bob["id"],
        '{"reply": "好", "access": "everyone"}',
    ])
    first = h.client.post(url, json={"message": "换 Model 2，只给 bob 用", "engine": "claude", "model": "m1"},
                          headers=alice["headers"]).json()["result"]
    assert first["patch"] == {"model": "m2", "effort": "low", "access": "members", "access_members": [bob["id"]]}
    prompt = h.node_calls[-1][2]["prompt"]
    assert '"name": "Bob"' in prompt and '"name": "Alice"' not in prompt
    again = {"message": "大家都能用", "engine": "claude", "model": "m2", "session_id": first["session_id"]}
    assert h.client.post(url, json=again, headers=alice["headers"]).json()["result"]["patch"] == {"access": "space", "access_members": []}
    assert h.client.post(url, json=again, headers=alice["headers"]).json()["result"]["patch"] == {}
    # 表单里选的模型就是这一轮跑的模型
    assert h.node_calls[-1][2]["model"] == "m2"


def test_cancelled_draft_turn_is_dropped_without_touching_the_session() -> None:
    h = TeamHarness(node_handler=_drafting(lambda: '{"reply": "好", "name": "PR 审查"}'))
    alice, bob = h.add_user("alice"), h.add_user("bob")
    sid = _space(h, alice)
    _add(h, alice, sid, bob)
    url = f"/team/v1/spaces/{sid}/employees/draft"
    first = h.client.post(url, json={"message": "审 PR", "engine": "claude", "model": "m1"}, headers=alice["headers"]).json()["result"]

    # 用户点了停止：这一轮跑完也作废，会话里不留这一轮
    cancel = h.client.post(f"{url}/cancel", json={"turn_id": "t-stop"}, headers=alice["headers"])
    assert cancel.status_code == 200 and cancel.json()["result"] == {"cancelled": True}
    r = h.client.post(url, json={"message": "再加一条", "engine": "claude", "model": "m1", "session_id": first["session_id"], "turn_id": "t-stop"},
                      headers=alice["headers"])
    assert (r.status_code, r.json()["code"]) == (409, "team_employee_draft_cancelled")
    got = h.client.get(f"/team/v1/employee-draft-sessions/{first['session_id']}", headers=alice["headers"]).json()["result"]
    assert len(got["messages"]) == 2

    # 首轮被取消：不建会话，草稿列表里还是只有前面那一段
    r = h.client.post(url, json={"message": "x", "engine": "claude", "model": "m1", "turn_id": "t-stop"}, headers=alice["headers"])
    assert r.status_code == 409
    assert [x["id"] for x in h.client.get(f"{url}-sessions", headers=alice["headers"]).json()["result"]] == [first["session_id"]]

    # 取消只对取消的人和那一轮生效：别人同名 turn_id、自己另一轮、不带 turn_id 都照常
    assert h.client.post(url, json={"message": "x", "engine": "claude", "model": "m1", "turn_id": "t-stop"}, headers=bob["headers"]).status_code == 200
    assert h.client.post(url, json={"message": "x", "engine": "claude", "model": "m1", "turn_id": "t-next"}, headers=alice["headers"]).status_code == 200
    assert h.client.post(url, json={"message": "x", "engine": "claude", "model": "m1"}, headers=alice["headers"]).status_code == 200
    # 不是成员、没带 turn_id 的取消都被拒
    carol = h.add_user("carol")
    assert h.client.post(f"{url}/cancel", json={"turn_id": "t"}, headers=carol["headers"]).status_code == 404
    assert h.client.post(f"{url}/cancel", json={}, headers=alice["headers"]).status_code == 400


def test_draft_is_multi_turn_resumable_and_private() -> None:
    replies = iter([])
    h = TeamHarness(node_handler=_drafting(lambda: next(replies)))
    alice, bob = h.add_user("alice"), h.add_user("bob")
    sid = _space(h, alice)
    _add(h, alice, sid, bob)
    skill = h.client.post(f"/team/v1/spaces/{sid}/skills", json={"name": "review", "description": "审代码"},
                          headers=alice["headers"]).json()["result"]
    replies = iter([
        '{"reply": "先问一句：只审不改吗？", "name": "PR 审查", "instructions": "审 PR"}',
        '{"reply": "好，加上 review 技能", "instructions": "只审不改", "skill_ids": ["nope", "%s"]}' % skill["id"],
    ])
    url = f"/team/v1/spaces/{sid}/employees/draft"
    first = h.client.post(url, json={"message": "审 PR 的员工", "engine": "claude", "model": "m1"}, headers=alice["headers"]).json()["result"]
    assert first["patch"] == {"name": "PR 审查", "instructions": "审 PR"}
    # 第二轮：带着用户手改过的草稿 + 历史；AI 只回它改的项，用户改的名字不被盖掉；不存在的 skill 被丢掉
    second = h.client.post(url, json={"message": "只审不改，用上审代码的技能", "engine": "codex", "model": "m1", "session_id": first["session_id"],
                                      "draft": {"name": "我改的名字", "instructions": "审 PR", "avatar": "x"}},
                           headers=alice["headers"]).json()["result"]
    assert second["patch"] == {"instructions": "只审不改", "skill_ids": [skill["id"]]}
    prompt = h.node_calls[-1][2]["prompt"]
    assert "我改的名字" in prompt and "先问一句：只审不改吗？" in prompt and "审代码" in prompt
    assert [m["role"] for m in second["messages"]] == ["user", "assistant", "user", "assistant"]

    # 续接：列出来、取回整段对话和合并后的草稿（头像等 AI 不碰的字段原样在）
    listed = h.client.get(f"{url}-sessions", headers=alice["headers"]).json()["result"]
    assert [(r["id"], r["engine"], r["name"], r["last_message"]) for r in listed] == \
        [(first["session_id"], "codex", "我改的名字", "好，加上 review 技能")]
    got = h.client.get(f"/team/v1/employee-draft-sessions/{first['session_id']}", headers=alice["headers"]).json()["result"]
    assert got["draft"] == {"name": "我改的名字", "instructions": "只审不改", "avatar": "x", "skill_ids": [skill["id"]]}
    assert len(got["messages"]) == 4
    # 表单里继续改的内容自动保存
    saved = h.client.put(f"/team/v1/employee-draft-sessions/{first['session_id']}/draft",
                         json={"draft": {**got["draft"], "description": "新描述"}}, headers=alice["headers"])
    assert saved.status_code == 200
    assert h.client.get(f"/team/v1/employee-draft-sessions/{first['session_id']}",
                        headers=alice["headers"]).json()["result"]["draft"]["description"] == "新描述"

    # 别人的草稿：看不见、改不了、丢不掉；列表里也没有
    other = f"/team/v1/employee-draft-sessions/{first['session_id']}"
    assert h.client.get(other, headers=bob["headers"]).status_code == 404
    assert h.client.put(f"{other}/draft", json={"draft": {}}, headers=bob["headers"]).status_code == 404
    assert h.client.post(url, json={"message": "x", "engine": "claude", "model": "m1", "session_id": first["session_id"]},
                         headers=bob["headers"]).status_code == 404
    h.client.delete(other, headers=bob["headers"])
    assert h.client.get(other, headers=alice["headers"]).status_code == 200
    assert h.client.get(f"{url}-sessions", headers=bob["headers"]).json()["result"] == []

    # 丢弃
    assert h.client.delete(other, headers=alice["headers"]).status_code == 200
    assert h.client.get(other, headers=alice["headers"]).status_code == 404
    assert h.client.get(f"{url}-sessions", headers=alice["headers"]).json()["result"] == []


def test_models_and_ssh_hosts_proxy_to_the_employee_node() -> None:
    h = TeamHarness()
    node_b = h.add_node("node-b")
    alice, bob = h.add_user("alice"), h.add_user("bob", node=node_b)
    sid = _space(h, alice)
    _add(h, alice, sid, bob)
    emp = _emp(h, bob, sid, access="space")
    h.node_calls.clear()
    h.client.get(f"/team/v1/spaces/{sid}/models?engine=codex", headers=alice["headers"])
    h.client.get(f"/team/v1/spaces/{sid}/models?engine=claude&employee_id={emp['id']}", headers=alice["headers"])
    assert [(n, m, p) for n, m, p in h.node_calls] == [
        (h.default_node["id"], "team_models", {"engine": "codex", "user_id": alice["id"]}),
        (node_b["id"], "team_models", {"engine": "claude", "user_id": emp["id"]}),
    ]
    assert h.client.get(f"/team/v1/spaces/{sid}/models", headers=alice["headers"]).status_code == 400

    h.node_calls.clear()
    base = f"/team/v1/employees/{emp['id']}/ssh-hosts"
    host = {"id": "web", "host": "10.0.0.1", "port": 22, "user": "emp", "auth": "password", "secret": "s", "x": 1}
    assert h.client.post(base, json=host, headers=bob["headers"]).status_code == 200
    h.client.post(f"{base}/test", json=host, headers=bob["headers"])
    h.client.put(f"{base}/web", json={**host, "new_id": "web2"}, headers=bob["headers"])
    h.client.get(base, headers=alice["headers"])  # 空间 owner 也能管
    h.client.delete(f"{base}/web2", headers=bob["headers"])
    assert [m for _n, m, _p in h.node_calls] == ["team_ssh_host_add", "team_ssh_host_test", "team_ssh_host_update",
                                                 "team_ssh_host_list", "team_ssh_host_remove"]
    assert all(n == node_b["id"] and p["user_id"] == emp["id"] and "x" not in p for n, _m, p in h.node_calls)
    assert h.node_calls[2][2]["id"] == "web" and h.node_calls[2][2]["new_id"] == "web2"
    assert h.node_calls[4][2] == {"id": "web2", "user_id": emp["id"]}

    carol = h.add_user("carol")
    _add(h, alice, sid, carol)
    assert h.client.get(base, headers=carol["headers"]).status_code == 403  # 看得见但不能管
    with h.ctx.session() as session:
        assert session.get(cm.User, emp["id"]).kind == "ai"


def test_ssh_probe_keeps_the_node_host_key_diagnostic(monkeypatch, tmp_path) -> None:
    h = TeamHarness()
    owner = h.add_user("alice")
    employee = _emp(h, owner, _space(h, owner))

    def node_response(request, timeout=None):
        payload = json.loads(request.data)
        if payload["method"] == "team_ssh_host_test":
            assert payload["params"] == {"id": "web", "user_id": employee["id"]}
            raise HTTPError(
                request.full_url,
                400,
                "SSH probe failed",
                {},
                io.BytesIO(b'{"error":"host key changed","code":"host_key_unverified"}'),
            )
        return io.BytesIO(b'{"result":{"ok":true}}')

    monkeypatch.setattr("awb_cp.control_store.ControlStore", lambda *args, **kwargs: h.store)
    monkeypatch.setattr("awb_cp.app._NODE_DIRECT_OPENER.open", node_response)
    client = TestClient(create_control_plane_app(Settings(
        role="control-plane",
        data_dir=tmp_path,
        admin_token="admin-test",
        control_signing_key_path=tmp_path / "signing.key",
    )))
    login = client.post("/auth/login", json={"username": "alice", "password": "pw-alice"})
    assert login.status_code == 200, login.text
    token = login.json()["result"]["node_token"]
    response = client.post(
        f"/team/v1/employees/{employee['id']}/ssh-hosts/test",
        json={"id": "web"},
        headers={"Authorization": f"Bearer {token}"},
    )
    assert response.status_code == 502, response.text
    assert response.json()["code"] == "host_key_unverified"
    assert response.json()["error"] == "host key changed"


def test_admin_operator_list_carries_kind() -> None:
    h = TeamHarness()
    alice = h.add_user("alice")
    emp = _emp(h, alice, _space(h, alice))
    kinds = {row["id"]: row["kind"] for row in h.service.list_operators()}
    assert (kinds[emp["id"]], kinds[alice["id"]]) == ("ai", "human")


def test_update_employee_service_for_tools() -> None:
    import pytest

    from awb_cp.team.core import TeamError

    h = TeamHarness()
    alice = h.add_user("alice")
    emp = _emp(h, alice, _space(h, alice))
    svc = h.ctx.services["employees"]
    h.pushed.clear()
    with h.ctx.session() as session:
        row = svc.update_employee(session, h.ctx, emp["id"], actor_user_id=alice["id"],
                                  fields={"name": "Renamed", "instructions": "x", "max_concurrent": 2})
        assert svc.employee_view(session, row)["mcp_config"] is None  # 不带 viewer 就是脱敏版
        with pytest.raises(TeamError):  # MCP 配置留给人
            svc.update_employee(session, h.ctx, emp["id"], actor_user_id=alice["id"], fields={"mcp_config": {}})
        with pytest.raises(TeamError) as denied:  # Access 只有所有者能改（Multica UpdateAgent）
            svc.update_employee(session, h.ctx, emp["id"], actor_user_id="someone-else", fields={"access": "space"})
        assert denied.value.code == "team_employee_access_owner_only"
        svc.update_employee(session, h.ctx, emp["id"], actor_user_id=alice["id"], fields={"access": "space"})
    view = h.client.get(f"/team/v1/employees/{emp['id']}", headers=alice["headers"]).json()["result"]
    assert (view["name"], view["instructions"], view["max_concurrent"], view["access"]) == ("Renamed", "x", 2, "space")
    assert h.store.get_user(emp["id"])["display_name"] == "Renamed"
    assert [u["display_name"] for _n, u in h.pushed] == ["Renamed"]  # 提交后推投影


def test_model_is_required_on_update_and_engine_switch() -> None:
    h = TeamHarness(node_handler=_catalogs)
    alice = h.add_user("alice")
    sid = _space(h, alice)
    emp = _emp(h, alice, sid, effort="high")
    url = f"/team/v1/employees/{emp['id']}"

    def patch(**body: Any) -> Any:
        return h.client.patch(url, json=body, headers=alice["headers"])

    assert patch(model="").status_code == 400
    r = patch(engine="codex")
    assert r.status_code == 400 and r.json()["code"] == "team_employee_invalid"
    after = patch(engine="codex", model="gpt-x", effort="low").json()["result"]
    assert (after["engine"], after["model"], after["effort"]) == ("codex", "gpt-x", "low")
    after = patch(engine="claude", model="m2").json()["result"]
    assert (after["engine"], after["model"], after["effort"]) == ("claude", "m2", "")


def test_update_model_must_be_in_the_catalog_of_the_engine() -> None:
    import pytest

    from awb_cp.team.core import TeamError

    h = TeamHarness(node_handler=_catalogs)
    alice = h.add_user("alice")
    sid = _space(h, alice)
    emp = _emp(h, alice, sid)
    url = f"/team/v1/employees/{emp['id']}"

    def patch(**body: Any) -> Any:
        return h.client.patch(url, json=body, headers=alice["headers"])

    r = patch(model="nope")
    assert (r.status_code, r.json()["code"]) == (400, "team_employee_model_invalid")
    assert patch(model="m2").json()["result"]["model"] == "m2"
    # 换引擎：按变更后的引擎查目录，m2 不在 codex 的目录里
    r = patch(engine="codex", model="m2")
    assert (r.status_code, r.json()["code"]) == (400, "team_employee_model_invalid")
    after = patch(engine="codex", model="gpt-x").json()["result"]
    assert (after["engine"], after["model"]) == ("codex", "gpt-x")
    assert patch(model="m1").json()["code"] == "team_employee_model_invalid"
    # MCP 工具走的服务函数同样校验
    svc = h.ctx.services["employees"]
    with pytest.raises(TeamError) as err:
        with h.ctx.session() as session:
            svc.update_employee(session, h.ctx, emp["id"], actor_user_id=alice["id"], fields={"model": "nope"})
    assert err.value.code == "team_employee_model_invalid"


def _get(h: TeamHarness, actor: dict, employee_id: str) -> dict:
    r = h.client.get(f"/team/v1/employees/{employee_id}", headers=actor["headers"])
    assert r.status_code == 200, r.text
    return r.json()["result"]


def test_mcp_names_checked_and_copy_takes_only_enabled_skills() -> None:
    h = TeamHarness()
    alice = h.add_user("alice")
    sid = _space(h, alice)
    for config in ({"bad name": {"command": "x"}}, {"mcpServers": {"a/b": {"command": "x"}}}):
        r = _create(h, alice, sid, mcp_config=config)
        assert (r.status_code, r.json()["code"]) == (400, "team_employee_invalid")
    with h.ctx.session() as session:
        for sk in ("tsk_on", "tsk_off"):
            session.add(tm.TeamSkill(id=sk, space_id=sid, name=sk, description="", content="x", config_json={},
                                     created_by=alice["id"], created_at="t", updated_at="t"))
    src = _emp(h, alice, sid, mcp_config={"mcpServers": {"ok-1_x": {"command": "x"}}}, skill_ids=["tsk_on", "tsk_off"])
    with h.ctx.session() as session:
        session.get(tm.TeamEmployeeSkill, (src["id"], "tsk_off")).enabled = False
    cp = h.client.post(f"/team/v1/employees/{src['id']}/copy", json={}, headers=alice["headers"]).json()["result"]
    assert [s["id"] for s in cp["skills"]] == ["tsk_on"]
    assert all(s["enabled"] for s in cp["skills"])


def test_delete_clears_project_lead_and_update_rejects_deleted() -> None:
    import pytest

    from awb_cp.team.core import TeamNotFound

    h = TeamHarness()
    alice = h.add_user("alice")
    sid = _space(h, alice)
    emp = _emp(h, alice, sid)
    with h.ctx.session() as session:
        session.add(tm.TeamProject(id="tpj_1", space_id=sid, title="P", lead_type="employee", lead_id=emp["id"],
                                   created_by=alice["id"], created_at="t", updated_at="t"))
    assert h.client.delete(f"/team/v1/employees/{emp['id']}", headers=alice["headers"]).status_code == 200
    with h.ctx.session() as session:
        project = session.get(tm.TeamProject, "tpj_1")
        assert (project.lead_type, project.lead_id) == (None, None)
        with pytest.raises(TeamNotFound):
            h.ctx.services["employees"].update_employee(session, h.ctx, emp["id"], actor_user_id=alice["id"],
                                                        fields={"name": "Zombie"})


def test_draft_turn_appends_to_latest_history() -> None:
    """模型回来前对话里已多出别的一轮：这一轮接在最新历史后面，不把它覆盖掉。"""
    def handler(node_id: str, method: str, params: dict) -> dict:
        if method == "team_models":
            return DRAFT_CATALOG
        with h.ctx.session() as session:
            row = session.get(tm.TeamEmployeeDraftSession, sid_holder["id"])
            row.messages_json = [*row.messages_json, {"role": "user", "text": "并发的一轮", "at": "t"}]
        return {"text": '{"reply": "好"}'}

    sid_holder: dict[str, str] = {}
    h = TeamHarness(node_handler=handler)
    alice = h.add_user("alice")
    sid = _space(h, alice)
    url = f"/team/v1/spaces/{sid}/employees/draft"
    with h.ctx.session() as session:
        session.add(tm.TeamEmployeeDraftSession(id="tds_1", space_id=sid, user_id=alice["id"], engine="claude",
                                                messages_json=[{"role": "user", "text": "第一轮", "at": "t"}],
                                                draft_json={}, created_at="t", updated_at="t"))
    sid_holder["id"] = "tds_1"
    got = h.client.post(url, json={"message": "第二轮", "engine": "claude", "model": "m1", "session_id": "tds_1"},
                        headers=alice["headers"]).json()["result"]
    assert [m["text"] for m in got["messages"]] == ["第一轮", "并发的一轮", "第二轮", "好"]


def test_employee_number_is_sequential_per_space_and_never_reused() -> None:
    """工号：空间内顺序发、改名不变、删掉后不回收；存量员工按建档时间补号。"""
    h = TeamHarness()
    alice = h.add_user("alice")
    sid, other = _space(h, alice), _space(h, alice, slug="other")
    a = _emp(h, alice, sid, name="代码审查员")
    b = _emp(h, alice, sid, name="B")
    c = _emp(h, alice, other, name="C")
    assert b["number"] == a["number"] + 1 and c["number"] >= 1
    r = h.client.patch(f"/team/v1/employees/{a['id']}", json={"name": "改名了"}, headers=alice["headers"])
    assert r.status_code == 200 and r.json()["result"]["number"] == a["number"]
    assert h.client.delete(f"/team/v1/employees/{b['id']}", headers=alice["headers"]).status_code == 200
    assert _emp(h, alice, sid, name="D")["number"] == b["number"] + 1

    with h.ctx.session() as s:
        for row in s.scalars(select(tm.TeamEmployee)):
            row.number = 0
        s.get(tm.TeamSpace, sid).employee_counter = 0
    h.store._backfill_employee_numbers()
    with h.ctx.session() as s:
        rows = s.scalars(select(tm.TeamEmployee).where(tm.TeamEmployee.space_id == sid)
                         .order_by(tm.TeamEmployee.created_at, tm.TeamEmployee.user_id)).all()
        assert [r.number for r in rows] == list(range(1, len(rows) + 1))
        assert s.get(tm.TeamSpace, sid).employee_counter == len(rows)


def test_deleted_employee_stays_in_dictionary_by_id_with_name() -> None:
    """BEAT-27：删员工后，团队字典（list 带 include_deleted）仍能按 id 拿到名字并标「已删除」；普通列表不再出现。"""
    h = TeamHarness()
    alice = h.add_user("alice")
    sid = _space(h, alice)
    emp = _emp(h, alice, sid, name="Reviewer", access="space")
    hdr = alice["headers"]
    assert h.client.delete(f"/team/v1/employees/{emp['id']}", headers=hdr).status_code == 200
    plain = h.client.get(f"/team/v1/spaces/{sid}/employees?include_archived=true", headers=hdr).json()["result"]
    assert emp["id"] not in [e["id"] for e in plain]
    dictionary = h.client.get(f"/team/v1/spaces/{sid}/employees?include_archived=true&include_deleted=true",
                              headers=hdr).json()["result"]
    row = next(e for e in dictionary if e["id"] == emp["id"])
    assert row["name"] == "Reviewer" and row["deleted_at"]
