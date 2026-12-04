"""Team · 追加（ADR-0026）· 配置改动记录：W-120 ~ W-124。

只经控制面 /team/v1 改配置、读改动记录；W-122 让数字员工在节点上真跑一次 employee_update（[双]，模型回话是假的）。
"""

from __future__ import annotations

import json
from typing import Any

import pytest

from lab import HAND_IN, TEAM_FAKE_PRELUDE, Cp, Node, acc_name, fake
from test_team_employees import add_member, must, new_employee, space_with_employees, team, view
from test_team_spaces import listen
from test_team_tools import ENGINES, new_issue, wait_run


def revisions(node: Node, emp: dict[str, Any]) -> list[dict[str, Any]]:
    return must(team("GET", f"/employees/{emp['id']}/revisions", node), "读改动记录")["revisions"]


@pytest.mark.case("W-120")
def test_human_changes_are_recorded_with_old_and_new(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, instructions="acc-old rules")
        assert revisions(me, emp) == [], "新建就有改动记录"
        path = f"/employees/{emp['id']}"
        catalog = must(team("GET", f"/spaces/{sid}/models?engine={emp['engine']}&employee_id={emp['id']}", me),
                       "列数字员工可用的模型")["models"]
        model = next((entry["id"] for entry in catalog if entry["id"] != emp["model"]), None)
        assert model, "W-120 需要数字员工至少有两个可用模型"
        update = {"instructions": "acc-new rules", "model": model}
        with listen(me) as tap:
            must(team("PATCH", path, me, update), "改指令和模型")
            must(team("PATCH", path, me, update), "原样再存一次")
            rows = revisions(me, emp)
            tap.wait(lambda e: e["type"] == "employee_revision:created"
                     and e["payload"]["revision"]["employee_id"] == emp["id"], "employee_revision:created")
            pushed_events = tap.settle(1.0)  # 同一次改动的几条记录一起推，等齐
        got = {r["field"]: (r["old"], r["new"]) for r in rows}
        assert len(rows) == 2 and got == {"instructions": ("acc-old rules", "acc-new rules"),
                                          "model": (emp["model"], model)}, f"{rows!r:.600}"
        me_id = me.login["user"]["id"]
        assert all((r["actor_type"], r["actor_id"], r["action"]) == ("member", me_id, "update") for r in rows)
        pushed = [e["payload"]["revision"]["id"] for e in pushed_events if e["type"] == "employee_revision:created"
                  and e["payload"]["revision"]["employee_id"] == emp["id"]]
        assert sorted(pushed) == sorted(r["id"] for r in rows), "实时事件和记录对不上"


@pytest.mark.case("W-121")
def test_env_and_mcp_changes_keep_only_names_and_reads_are_recorded(cp: Cp, me: Node) -> None:
    secret, mcp_secret = acc_name("envval"), acc_name("mcpval")
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, custom_env={"ACC_TOKEN": secret})
        path = f"/employees/{emp['id']}"
        with listen(me) as tap:
            must(team("PUT", f"{path}/env", me, {"env": {"ACC_TOKEN": secret + "2", "ACC_NEW": secret}}), "改环境变量")
            must(team("PATCH", path, me, {"mcp_config": {"acc": {"command": "x", "args": ["--token", mcp_secret],
                                                                 "env": {"T": mcp_secret}}}}), "改 MCP")
            must(view(me, emp), "读详情")  # 只看到变量个数，不算读取
            rows = revisions(me, emp)
            assert [r["action"] for r in rows] == ["update", "update"], f"{rows!r:.600}"
            env = next(r for r in rows if r["field"] == "custom_env")
            assert env["new"] == {"keys": ["ACC_NEW", "ACC_TOKEN"], "added": ["ACC_NEW"], "removed": [],
                                  "changed": ["ACC_TOKEN"]}
            mcp = next(r for r in rows if r["field"] == "mcp_config")
            assert mcp["new"]["added"] == ["acc"]
            assert must(team("GET", f"{path}/env", me), "读环境变量")["env"]["ACC_NEW"] == secret
            rows = revisions(me, emp)
            assert (rows[0]["action"], rows[0]["field"], rows[0]["new"]) == (
                "env_read", "custom_env", {"keys": ["ACC_NEW", "ACC_TOKEN"]}), f"{rows[0]!r:.400}"
            dump = json.dumps(rows) + json.dumps([e for e in tap.settle(1.0) if e["type"] == "employee_revision:created"])
            assert secret not in dump and mcp_secret not in dump, "改动记录里出现了环境变量或 MCP 的值"


@pytest.mark.case("W-122")
@pytest.mark.parametrize("engine", ENGINES)
def test_employee_update_tool_is_recorded_as_employee_with_run(cp: Cp, me: Node, engine: str) -> None:
    secret = acc_name("w122")
    with space_with_employees(cp, me) as (sid, made):
        worker = new_employee(me, sid, made, engine=engine, access="space", instructions=TEAM_FAKE_PRELUDE)
        target = new_employee(me, sid, made, instructions="acc-before")
        issue = new_issue(me, sid, assignee_type="employee", assignee_id=worker["id"], description=fake(
            {"tool": "employee_update", "input": {"employee_id": target["id"], "instructions": secret}},
            HAND_IN, {"text": "updated"}))
        run = wait_run(me, issue["id"])
        assert run["status"] == "completed", f"运行没成功: {run!r:.400}"
        rows = [r for r in revisions(me, target) if r["field"] == "instructions"]
        assert rows, f"没有指令的改动记录: {revisions(me, target)!r:.600}"
        row = rows[0]
        assert (row["actor_type"], row["actor_id"], row["run_id"]) == ("employee", worker["id"], run["id"])
        assert (row["old"], row["new"].strip()) == ("acc-before", secret)
        assert row["run"]["issue_id"] == issue["id"]


@pytest.mark.case("W-123")
def test_who_can_see_and_skill_owner_changes(cp: Cp, me: Node, tmp_account) -> None:
    acct, outsider_acct = tmp_account(), tmp_account()
    member, outsider = acct.login(), outsider_acct.login()
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, acct.user_id)
        emp = new_employee(me, sid, made)
        path = f"/employees/{emp['id']}/revisions"
        assert team("GET", path, member).status == 403, "私有员工的改动记录普通成员看得到"
        assert team("GET", path, outsider).status == 404, "团队空间外的人看得到改动记录"
        skill = must(team("POST", f"/spaces/{sid}/skills", me, {"name": acc_name("skill"), "content": "# acc"}),
                     "建 Skill")
        must(team("POST", f"/employees/{emp['id']}/skills/add", me, {"skill_ids": [skill["id"]]}), "挂 Skill")
        must(team("DELETE", f"/employees/{emp['id']}/skills/{skill['id']}", me), "卸 Skill")
        must(team("PATCH", f"/employees/{emp['id']}", me, {"access": "space"}), "改为整个团队空间")
        must(team("POST", f"/employees/{emp['id']}/transfer", me, {"owner_id": acct.user_id}), "转交")
        rows = revisions(member, emp)
        assert [r["field"] for r in rows] == ["owner", "access", "skills", "skills"], f"{rows!r:.600}"
        assert [[s["name"] for s in r["new"]] for r in rows[2:]] == [[], [skill["name"]]]
        assert rows[0]["users"][acct.user_id] and rows[0]["new"] == acct.user_id
        assert team("GET", path, outsider).status == 404


@pytest.mark.case("W-124")
def test_library_mcp_and_avatar_changes_are_recorded(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made)
        srv = must(team("POST", f"/spaces/{sid}/mcp-servers", me,
                        {"name": acc_name("mcp"), "config": {"command": "x", "env": {"T": "acc-secret"}}}), "建库条目")
        path = f"/employees/{emp['id']}/mcp-servers"
        must(team("POST", path, me, {"server_id": srv["id"]}), "挂到员工")
        must(team("PUT", f"{path}/{srv['id']}/enabled", me, {"enabled": False}), "停用")
        must(team("DELETE", f"{path}/{srv['id']}", me), "解除")
        must(team("DELETE", f"/spaces/{sid}/mcp-servers/{srv['id']}", me), "删库条目")
        must(team("PATCH", f"/employees/{emp['id']}", me, {
            "avatar": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
        }), "换头像")
        rows = revisions(me, emp)
        lib = [r for r in rows if r["field"] == "mcp_library"]
        assert [r["new"] for r in lib] == [[], [{"name": srv["name"], "enabled": False}], [{"name": srv["name"], "enabled": True}]], lib
        avatar = [r for r in rows if r["field"] == "avatar"]
        assert len(avatar) == 1 and "acc-secret" not in json.dumps(rows) and "base64" not in json.dumps(rows)
