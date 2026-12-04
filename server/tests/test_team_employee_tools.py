"""数字员工经工具管员工：归档 / 恢复 / 改头像人人可用，新建 / 复制受「允许管理员工」开关控制。"""

from __future__ import annotations

import base64
from typing import Any

from awb_cp.team import models as tm
from test_team_tools import Env

PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32


def _api_employee(e: Env, actor: dict, name: str, **body: Any) -> str:
    r = e.h.client.post(f"/team/v1/spaces/{e.space}/employees", json={"name": name, "engine": "claude", "model": "m1", **body},
                        headers=actor["headers"])
    assert r.status_code == 200, r.text
    return r.json()["result"]["id"]


def _allow(e: Env, employee: str, on: bool = True, actor: dict | None = None) -> Any:
    return e.h.client.patch(f"/team/v1/employees/{employee}", json={"allow_manage_employees": on},
                            headers=(actor or e.alice)["headers"])


def _names(e: Env, token: str) -> set[str]:
    r = e.h.client.post("/team/node/v1/tools/list", json={"token": token, "category": "employee"},
                        headers=e.h.default_node["headers"])
    return {t["name"] for t in r.json()["result"]["tools"]}


def _add_member(e: Env, user: dict) -> None:
    r = e.h.client.post(f"/team/v1/spaces/{e.space}/members", json={"user_id": user["id"], "role": "member"},
                        headers=e.alice["headers"])
    assert r.status_code == 200, r.text


def test_create_and_copy_hidden_until_switch_is_on() -> None:
    e = Env()
    token, _ = e.token()
    assert {"employee_archive", "employee_restore", "employee_avatar"} <= _names(e, token)
    assert not {"employee_create", "employee_copy"} & _names(e, token)
    for name, args in (("employee_create", {"name": "N", "engine": "claude", "model": "m1"}), ("employee_copy", {"employee_id": e.emp})):
        r = e.call(token, name, args)
        assert r.status_code == 404 and r.json()["code"] == "UNKNOWN_TOOL", r.text
        assert name not in r.json()["data"]["available"]
    assert _allow(e, e.emp).status_code == 200
    assert {"employee_create", "employee_copy"} <= _names(e, token)
    assert _allow(e, e.emp, False).status_code == 200
    assert not {"employee_create", "employee_copy"} & _names(e, token)


def test_only_space_admin_changes_the_switch() -> None:
    e = Env()
    bob = e.bob
    _add_member(e, bob)
    mine = _api_employee(e, bob, "Bobs")
    # 员工的所有者不是空间管理员：改不了；原样重交不算改
    r = _allow(e, mine, True, bob)
    assert r.status_code == 403 and r.json()["code"] == "team_employee_manage_employees_admin_only"
    assert _allow(e, mine, False, bob).status_code == 200
    r = _allow(e, mine, True)  # 空间 owner 可以改别人所有的员工
    assert r.status_code == 200 and r.json()["result"]["allow_manage_employees"] is True
    assert r.json()["result"]["is_space_admin"] is True
    revs = e.h.client.get(f"/team/v1/employees/{mine}/revisions", headers=e.alice["headers"]).json()["result"]
    assert [(x["field"], x["old"], x["new"]) for x in revs["revisions"]] == [("allow_manage_employees", False, True)]
    # 数字员工自己经 employee_update 也改不了
    token, _ = e.token(employee=mine)
    r = e.call(token, "employee_update", {"employee_id": mine, "allow_manage_employees": True})
    assert r.status_code == 403 and r.json()["code"] == "team_employee_person_only"


def test_employee_changes_access_only_for_its_owners_employees() -> None:
    """照 Multica UpdateAgent：任务令牌按运行时所有者判，Access 只有员工的所有者能改；所有者是空间 owner 也改不了别人的。"""
    e = Env()
    bob = e.bob
    _add_member(e, bob)
    theirs = _api_employee(e, bob, "Bobs")
    token, _ = e.token(employee=theirs)  # 所有者是 bob
    assert e.ok(token, "employee_update", {"employee_id": theirs, "access": "space"})["access"] == "space"
    admin_token, _ = e.token()  # 所有者是空间 owner alice
    r = e.call(admin_token, "employee_update", {"employee_id": theirs, "access": "private"})
    assert r.status_code == 403 and r.json()["code"] == "team_employee_access_owner_only", r.text
    assert e.ok(admin_token, "employee_update", {"employee_id": theirs, "access": "space"})["access"] == "space"  # 原样不算改
    # 所有者改别人员工的非 Access 字段照常成功，读回 access 不变、description 变了
    e.ok(admin_token, "employee_update", {"employee_id": theirs, "description": "acc-by-owner"})
    got = e.h.client.get(f"/team/v1/employees/{theirs}", headers=e.alice["headers"]).json()["result"]
    assert (got["access"], got["description"]) == ("space", "acc-by-owner")


def test_create_tool_makes_private_employee_owned_by_my_owner() -> None:
    e = Env()
    assert _allow(e, e.emp).status_code == 200
    token, _ = e.token()
    before = len(e.h.pushed)
    made = e.ok(token, "employee_create", {"name": "Helper", "engine": "codex", "model": "gpt-x", "instructions": "do it",
                                           "conversation_starters": [{"label": "a", "prompt": "b"}],
                                           "max_concurrent_tasks": 2})
    assert (made["owner_id"], made["access"], made["engine"], made["max_concurrent"]) == (e.alice["id"], "private",
                                                                                          "codex", 2)
    assert made["allow_manage_employees"] is False and made["instructions"] == "do it"
    assert len(e.h.pushed) == before + 1 and e.h.pushed[-1][1]["id"] == made["id"]
    assert e.h.store.get_user(made["id"])["kind"] == "ai"
    assert e.call(token, "employee_create", {"name": "Helper", "engine": "claude", "model": "m1"}).json()["code"] == \
        "team_employee_name_taken"
    # 环境变量、MCP、Access 留给人
    for extra in ({"custom_env": {"A": "b"}}, {"mcp_config": {}}, {"access": "space"}):
        assert e.call(token, "employee_create", {"name": "X", "engine": "claude", "model": "m1", **extra}).status_code == 400
    # 新员工自己没开关，看不到新建
    t2, _ = e.token(employee=made["id"])
    assert "employee_create" not in _names(e, t2)


def test_employee_tools_accept_long_instructions_from_team_and_solo() -> None:
    from test_team_solo_tools import SoloEnv

    e = SoloEnv()
    assert _allow(e, e.emp).status_code == 200
    team_token, _ = e.token()
    solo_token = e.solo_token()
    assert solo_token
    draft = {"name": "Reviewer", "engine": "claude", "model": "m1", "instructions": "📝" * 32_000}
    employee = e.ok(team_token, "employee_create", draft)
    assert employee["instructions"] == draft["instructions"]
    update = {"space": e.space, "employee_id": employee["id"], "instructions": "规" * 32_000}
    assert e.ok(solo_token, "employee_update", update)["instructions"] == update["instructions"]

    invalid = {**update, "instructions": update["instructions"] + "字"}
    rejected = e.call(solo_token, "employee_update", invalid)
    assert (rejected.status_code, rejected.json()["code"]) == (400, "team_employee_invalid")
    saved = e.ok(team_token, "employee_get", {"employee_id": employee["id"]})
    assert saved["instructions"] == update["instructions"]
    for token in (team_token, solo_token):
        tools = {t["name"]: t for t in e.list_tools(token, "employee")["tools"]}
        for name in ("employee_create", "employee_update"):
            field = tools[name]["input_schema"]["properties"]["instructions"]
            assert field["type"] == "string" and "32,000" in field["description"]


def test_copy_tool_copies_config_but_not_secrets() -> None:
    e = Env()
    src = _api_employee(e, e.alice, "Src", instructions="be nice", custom_env={"K": "v"}, mcp_config={"m": {"command": "x"}})
    assert _allow(e, e.emp).status_code == 200
    token, _ = e.token()
    copy = e.ok(token, "employee_copy", {"employee_id": src, "name": "Src2"})
    assert (copy["name"], copy["instructions"], copy["owner_id"]) == ("Src2", "be nice", e.alice["id"])
    assert copy["custom_env_count"] == 0 and not copy["mcp_config_redacted"] and copy["allow_manage_employees"] is False
    assert e.ok(token, "employee_copy", {"employee_id": "Src"})["name"] == "Src（副本）"
    # 复制者的所有者看不到的员工当不存在
    _add_member(e, e.bob)
    bobbot = _api_employee(e, e.bob, "BobBot")
    assert _allow(e, bobbot).status_code == 200
    t_bob, _ = e.token(employee=bobbot)
    assert e.call(t_bob, "employee_copy", {"employee_id": src}).status_code == 404  # alice 的私有员工
    assert e.ok(t_bob, "employee_copy", {"employee_id": e.emp})["owner_id"] == e.bob["id"]  # space 档可见


def test_archive_restore_follow_manage_permission() -> None:
    e = Env()
    _add_member(e, e.bob)
    bobbot = _api_employee(e, e.bob, "BobBot")
    t_bob, _ = e.token(employee=bobbot)
    # 所有者是普通成员：别人的员工管不了，自己名下的可以
    r = e.call(t_bob, "employee_archive", {"employee_id": e.emp})
    assert r.status_code == 403 and r.json()["code"] == "team_employee_manage_forbidden"
    mine = _api_employee(e, e.bob, "BobSecond")
    assert e.ok(t_bob, "employee_archive", {"employee_id": "BobSecond"})["archived_at"]
    assert e.call(t_bob, "employee_archive", {"employee_id": mine}).json()["code"] == "team_employee_already_archived"
    assert e.ok(t_bob, "employee_restore", {"employee_id": mine})["archived_at"] is None
    assert e.call(t_bob, "employee_restore", {"employee_id": mine}).json()["code"] == "team_employee_not_archived"
    # 空间 owner 名下的员工能管空间里所有员工；归档会取消它的运行
    t_alice, _ = e.token()
    victim_run, _ = e.token(employee=bobbot)
    assert e.ok(t_alice, "employee_archive", {"employee_id": bobbot})["archived_at"]
    with e.h.ctx.session() as s:
        assert {r.status for r in s.query(tm.TeamRun).filter(tm.TeamRun.employee_id == bobbot)} == {"cancelled"}
    assert victim_run and e.ok(t_alice, "employee_restore", {"employee_id": bobbot})["archived_at"] is None


def test_avatar_from_image_bytes() -> None:
    e = Env()
    token, _ = e.token()
    b64 = base64.b64encode(PNG).decode()
    out = e.ok(token, "employee_avatar", {"employee_id": e.emp, "content_base64": b64})
    assert out["avatar"] == f"data:image/png;base64,{b64}"
    with e.h.ctx.session() as s:
        assert s.get(tm.TeamEmployee, e.emp).avatar == out["avatar"]
    bad = {"employee_id": e.emp}
    assert e.call(token, "employee_avatar", {**bad, "content_base64": base64.b64encode(b"hello").decode()}) \
        .json()["code"] == "INVALID_ARGS"
    big = base64.b64encode(PNG + b"\x00" * (256 * 1024)).decode()
    assert e.call(token, "employee_avatar", {**bad, "content_base64": big}).json()["code"] == "TOO_LARGE"
    assert e.call(token, "employee_avatar", {**bad, "path": "a.png"}).json()["code"] == "INVALID_ARGS"
    assert e.call(token, "employee_avatar", bad).status_code == 400


def test_ssh_host_tools_manage_the_employees_own_hosts() -> None:
    """员工的 SSH 主机经工具增删改测：落到员工自己身上的 team_ssh_host_*，参数改名对齐节点，权限同 employee_update。"""
    e = Env()
    token, _ = e.token()
    target = e.employee(e.space, "Ops")
    e.h.node_calls.clear()
    e.h.node_handler = lambda _n, method, _p: {"hosts": [{"id": "web"}]} if method.endswith("_list") else {"ok": True}
    conn = {"host": "192.0.2.227", "port": 13002, "user": "dev", "auth": "password"}
    e.ok(token, "employee_ssh_host_add", {"employee_id": target, "host_id": "web", **conn, "secret": "pw"})
    e.ok(token, "employee_ssh_host_test", {"employee_id": target, "host_id": "web"})
    e.ok(token, "employee_ssh_host_update", {"employee_id": target, "host_id": "web", "new_host_id": "web2", **conn})
    assert e.ok(token, "employee_ssh_host_list", {"employee_id": "Ops"}) == {"hosts": [{"id": "web"}]}
    e.ok(token, "employee_ssh_host_remove", {"employee_id": target, "host_id": "web2"})
    calls = [(m, p) for _n, m, p in e.h.node_calls]
    assert [m for m, _p in calls] == ["team_ssh_host_add", "team_ssh_host_test", "team_ssh_host_update",
                                      "team_ssh_host_list", "team_ssh_host_remove"]
    assert calls[0][1] == {"id": "web", **conn, "secret": "pw", "user_id": target}
    assert calls[2][1] == {"id": "web", "new_id": "web2", **conn, "user_id": target}
    assert calls[4][1] == {"id": "web2", "user_id": target}

    # 所有者 bob 不能管 alice 的员工：节点一次都不调
    _add_member(e, e.bob)
    e.h.node_handler = e.h.default_node_handler
    bobs_token, _ = e.token(employee=_api_employee(e, e.bob, "Bobs"))
    e.h.node_calls.clear()
    r = e.call(bobs_token, "employee_ssh_host_list", {"employee_id": target})
    assert r.status_code == 403 and r.json()["code"] == "team_employee_manage_forbidden", r.text
    assert e.h.node_calls == []


def test_tool_switches_only_for_a_person() -> None:
    from test_team_solo_tools import SoloEnv

    e = SoloEnv()
    token, _ = e.token()
    r = e.call(token, "employee_update", {"employee_id": e.emp, "ssh_enabled": False})
    assert r.status_code == 403 and r.json()["code"] == "team_employee_person_only", r.text
    solo = e.solo_token()
    view = e.ok(solo, "employee_update", {"space": e.space, "employee_id": e.emp, "ssh_enabled": False,
                                          "docs_enabled": False, "memory_enabled": False})
    assert (view["ssh_enabled"], view["docs_enabled"], view["memory_enabled"]) == (False, False, False)
    names = {t["name"] for t in e.list_tools(solo, "employee")["tools"]}
    assert {"employee_ssh_host_list", "employee_ssh_host_add", "employee_ssh_host_test", "employee_ssh_host_update",
            "employee_ssh_host_remove"} <= names


PERSON_ONLY = {"employee_transfer", "employee_delete", "employee_own_mcp_set", "employee_own_mcp_remove"}
NEW_TOOLS = PERSON_ONLY | {
    "employee_disk_usage", "employee_cancel_runs", "employee_usage", "employee_revisions",
    "employee_skill_enable", "employee_skill_disable", "employee_local_skill_list", "employee_local_skill_enable",
    "employee_local_skill_disable", "employee_channel_list", "employee_channel_connect", "employee_channel_disconnect",
    "employee_own_mcp_list", "employee_local_mcp_list"}


def _all_names(e: Env, token: str) -> set[str]:
    names: set[str] = set()
    for category in ("employee", "mcp"):
        r = e.h.client.post("/team/node/v1/tools/list", json={"token": token, "category": category},
                            headers=e.h.default_node["headers"])
        names |= {t["name"] for t in r.json()["result"]["tools"]}
    return names


def test_person_can_do_everything_the_employee_page_does() -> None:
    from test_team_solo_tools import SoloEnv

    e = SoloEnv()
    assert NEW_TOOLS <= _all_names(e, e.solo_token())
    token, _ = e.token()
    assert not PERSON_ONLY & _all_names(e, token)  # 数字员工看不到删除、转交、改别人那份 MCP
    assert (NEW_TOOLS - PERSON_ONLY) <= _all_names(e, token)
    r = e.call(token, "employee_delete", {"employee_id": e.emp})
    assert r.status_code == 404 and r.json()["code"] == "UNKNOWN_TOOL"


def test_engine_and_allow_manage_through_update() -> None:
    from test_team_solo_tools import SoloEnv

    e = SoloEnv()
    prev = e.h.node_handler  # codex 的模型目录：换引擎时新模型要在里面
    e.h.node_handler = lambda node_id, method, params: (
        {"models": [{"id": "gpt-x"}], "default_model": "gpt-x"}
        if method == "team_models" and params["engine"] == "codex" else prev(node_id, method, params))
    solo, sp = e.solo_token(), {"space": e.space, "employee_id": e.emp}
    r = e.call(solo, "employee_update", {**sp, "engine": "codex"})
    assert r.status_code == 400 and r.json()["code"] == "team_employee_invalid"  # 换引擎要带模型
    view = e.ok(solo, "employee_update", {**sp, "engine": "codex", "model": "gpt-x", "allow_manage_employees": True})
    assert (view["engine"], view["model"], view["allow_manage_employees"]) == ("codex", "gpt-x", True)
    # 不是空间 owner / admin 的人改不了「允许管理员工」
    _add_member(e, e.bob)
    bobs = _api_employee(e, e.bob, "Bobs")
    r = e.call(e.solo_token(e.bob), "employee_update", {"space": e.space, "employee_id": bobs,
                                                        "allow_manage_employees": True})
    assert r.status_code == 403 and r.json()["code"] == "team_employee_manage_employees_admin_only", r.text


def test_transfer_then_delete() -> None:
    from test_team_solo_tools import SoloEnv

    e = SoloEnv()
    _add_member(e, e.bob)
    solo = e.solo_token()
    r = e.call(solo, "employee_transfer", {"space": e.space, "employee_id": e.emp, "to": "Eve"})
    assert r.status_code == 400, r.text  # Eve 是数字员工，不是成员
    assert e.ok(solo, "employee_transfer", {"space": e.space, "employee_id": e.emp, "to": "bob"})["owner_id"] == e.bob["id"]
    other = e.employee(e.space, "Gone")
    assert e.ok(solo, "employee_disk_usage", {"space": e.space, "employee_id": other}) == {"bytes": None}
    assert e.ok(solo, "employee_delete", {"space": e.space, "employee_id": other}) == {"id": other, "deleted": True}
    assert "user_delete" in [m for _n, m, _p in e.h.node_calls]
    r = e.call(solo, "employee_get", {"space": e.space, "employee_id": other})
    assert r.status_code == 404, r.text


def test_reads_and_cancel() -> None:
    e = Env()
    e.h.node_handler = lambda _n, _method, _p: {"ok": True}
    token, _ = e.token()
    usage = e.ok(token, "employee_usage", {"employee_id": e.emp, "days": 7})
    assert usage["days"] == 7 and usage["employee_id"] == e.emp
    e.ok(token, "employee_update", {"employee_id": e.emp, "description": "new"})
    revs = e.ok(token, "employee_revisions", {"employee_id": e.emp, "limit": 5})["revisions"]
    assert [r["field"] for r in revs] == ["description"]
    assert e.ok(token, "employee_cancel_runs", {"employee_id": e.emp}) == {"cancelled": 1}  # 就是这次运行自己


def test_skill_switches_and_local_skills() -> None:
    e = Env()
    e.h.node_handler = lambda _n, method, _p: {"skills": [{"name": "mine"}]} if method == "team_skill_list_local" else {}
    with e.h.ctx.session() as s:
        s.add(tm.TeamSkill(id="tsk_1", space_id=e.space, name="review", description="", content="x", config_json={},
                           created_by=e.alice["id"], created_at="t", updated_at="t"))
    token, _ = e.token()
    e.ok(token, "employee_skills_add", {"employee_id": e.emp, "skill_ids": ["review"]})
    skills = e.ok(token, "employee_skill_disable", {"employee_id": e.emp, "skill_id": "review"})["skills"]
    assert [(x["name"], x["enabled"]) for x in skills] == [("review", False)]
    skills = e.ok(token, "employee_skill_enable", {"employee_id": e.emp, "skill_id": "review"})["skills"]
    assert [(x["name"], x["enabled"]) for x in skills] == [("review", True)]
    assert e.ok(token, "employee_local_skill_disable", {"employee_id": e.emp, "name": "mine"}) == \
        {"disabled_runtime_skills": ["mine"]}
    assert e.ok(token, "employee_local_skill_list", {"employee_id": e.emp})["skills"] == [{"name": "mine", "disabled": True}]
    e.ok(token, "employee_local_skill_enable", {"employee_id": e.emp, "name": "mine"})
    assert e.ok(token, "employee_local_skill_list", {"employee_id": e.emp})["skills"] == [{"name": "mine", "disabled": False}]


def test_own_and_local_mcp() -> None:
    from test_team_solo_tools import SoloEnv

    e = SoloEnv()
    e.h.node_handler = lambda _n, method, p: {"servers": [{"name": "cli", "engine": p["engine"]}]}
    solo, sp = e.solo_token(), {"space": e.space, "employee": e.emp}
    servers = e.ok(solo, "employee_own_mcp_set", {**sp, "name": "acc", "config": {"command": "npx", "env": {"T": "s"}}})
    assert [x["name"] for x in servers["servers"]] == ["acc"] and "npx" not in str(servers)
    assert [x["name"] for x in e.ok(solo, "employee_own_mcp_list", sp)["servers"]] == ["acc"]
    assert e.ok(solo, "employee_own_mcp_remove", {**sp, "name": "acc"}) == {"servers": []}
    assert e.ok(solo, "employee_local_mcp_list", sp) == {"servers": [{"name": "cli", "engine": "claude"}]}


def test_mcp_servers_is_a_reserved_name_and_never_wipes_the_others() -> None:
    """条目名叫 mcpServers 会被当成整个容器删掉，连同别的条目和凭证：服务端直接拒绝这个名字。"""
    from test_team_solo_tools import SoloEnv

    e = SoloEnv()
    solo, sp = e.solo_token(), {"space": e.space, "employee": e.emp}
    e.ok(solo, "employee_own_mcp_set", {**sp, "name": "keep", "config": {"command": "npx", "env": {"TOKEN": "s"}}})
    r = e.call(solo, "employee_own_mcp_set", {**sp, "name": "mcpServers", "config": {"command": "x"}})
    assert r.status_code == 400 and r.json()["code"] == "team_mcp_invalid"
    assert [x["name"] for x in e.ok(solo, "employee_own_mcp_list", sp)["servers"]] == ["keep"]


def test_disabled_own_mcp_is_not_loaded_into_runs() -> None:
    """自己那份里标了停用的 MCP：列表里显示停用，派发时也真的不加载（同名的库条目也不顶上）。"""
    from awb_cp.team.mcp import employee_mcp_servers

    from test_team_solo_tools import SoloEnv

    e = SoloEnv()
    with e.h.ctx.session() as s:
        emp = s.get(tm.TeamEmployee, e.emp)
        emp.mcp_config_json = {"mcpServers": {"on": {"command": "a"}, "off": {"command": "b", "disabled": True},
                                              "off2": {"url": "https://x", "enabled": False}}}
        s.flush()
        assert sorted(employee_mcp_servers(s, emp)) == ["on"]
