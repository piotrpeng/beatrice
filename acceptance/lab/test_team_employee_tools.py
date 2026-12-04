"""Team · 数字员工管理数字员工的工具：W-650 ~ W-652。

W-650 只经控制面 /team/v1 验「允许管理员工」开关（默认关、只有空间 owner / admin 能改、改动有记录）；
W-651 要 docker exec 进节点容器取运行令牌、从节点回环调工具，只在测试机上跑；
W-652 让数字员工在节点上真跑一次 employee_create / employee_archive（[双]：Claude、Codex 各跑）。
"""

from __future__ import annotations

import base64
from typing import Any

import pytest

from lab import ASSIGNED_ISSUE, HAND_IN, TEAM_FAKE_PRELUDE, Cp, Node, acc_name, fake
from test_team_employees import add_member, lab_model, new_employee, space_with_employees
from test_team_tools import (
    ENGINES,
    by_employee,
    must,
    need_docker,
    new_issue,
    run_token,
    team,
    tool_via_node,
    wait_run,
)

#: 1×1 透明 PNG
PNG_BYTES = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==")
SWITCH = "allow_manage_employees"


def get_emp(node: Node, emp_id: str) -> dict[str, Any]:
    return must(team("GET", f"/employees/{emp_id}", node), "读数字员工")


def revisions(node: Node, emp_id: str) -> list[dict[str, Any]]:
    return must(team("GET", f"/employees/{emp_id}/revisions", node), "读改动记录")["revisions"]


def adopt(owner: Node, sid: str, made: list[dict[str, Any]]) -> None:
    """把工具建出来的数字员工记进 made，收尾一起删。"""
    known = {e["id"] for e in made}
    made.extend(e for e in must(team("GET", f"/spaces/{sid}/employees?include_archived=true", owner), "列数字员工")
                if e["id"] not in known)


@pytest.mark.case("W-650")
def test_manage_employees_switch_is_admin_only(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    bob = acct.login()
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, acct.user_id)
        mine = new_employee(me, sid, made, access="space")
        theirs = new_employee(bob, sid, made, access="space")
        assert (mine[SWITCH], theirs[SWITCH]) == (False, False), "新建的数字员工默认应关着"
        # 我是空间 owner：能打开，改动进记录
        got = must(team("PATCH", f"/employees/{mine['id']}", me, {SWITCH: True}), "owner 打开开关")
        assert got[SWITCH] is True and got["is_space_admin"] is True
        rows = [r for r in revisions(me, mine["id"]) if r["field"] == SWITCH]
        assert len(rows) == 1, f"{rows!r:.400}"
        # 普通成员是自己那名数字员工的所有者，也不能动开关；原值再存一次不拦
        r = team("PATCH", f"/employees/{theirs['id']}", bob, {SWITCH: True})
        assert (r.status, r.body.get("code")) == (403, "team_employee_manage_employees_admin_only"), r.body
        r = team("PATCH", f"/employees/{theirs['id']}", bob, {SWITCH: False, "description": "acc 改描述"})
        assert r.ok and r.result[SWITCH] is False and r.result["is_space_admin"] is False, r.body
        # 空间 owner 能替成员的数字员工打开
        assert must(team("PATCH", f"/employees/{theirs['id']}", me, {SWITCH: True}), "owner 替成员打开")[SWITCH] is True
        assert get_emp(bob, theirs["id"])[SWITCH] is True
        # 开关不随复制带走
        copy = must(team("POST", f"/employees/{theirs['id']}/copy", me, {"name": acc_name("copy")}), "复制")
        made.append(copy)
        assert copy[SWITCH] is False, "复制出来的员工开关应关着"


@pytest.mark.case("W-651")
@pytest.mark.parametrize("engine", ENGINES)
def test_tools_follow_switch_and_manage_permission(cp: Cp, me: Node, engine: str) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, engine=engine, access="space", instructions=TEAM_FAKE_PRELUDE)
        target = new_employee(me, sid, made, access="space")
        # 回话前先拖 150 秒占住运行，测试在这段时间里从节点回环调工具
        issue = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"],
                          description=fake({"sleep": 150, "text": "stopped"}))
        token = run_token(node_id, emp["username"])
        # 开关关着：新建、复制不在工具里，直接调也是 unknown tool
        for name, args in (("employee_create", {"name": acc_name("t"), "engine": "claude", "model": lab_model(me, sid, "claude")}),
                           ("employee_copy", {"employee_id": target["id"]})):
            status, body = tool_via_node(node_id, token, name, args)
            assert status == 404, f"开关关着 {name} 还能调: {status} {body!r:.300}"
        # 归档 / 恢复 / 改头像不受开关限制，按「令牌所属的人能不能管目标」
        status, body = tool_via_node(node_id, token, "employee_archive", {"employee_id": target["id"]})
        assert status == 200 and body["result"]["archived_at"], f"{status} {body!r:.300}"
        status, body = tool_via_node(node_id, token, "employee_archive", {"employee_id": target["id"]})
        assert status != 200, "已归档的再归档应报冲突"
        status, body = tool_via_node(node_id, token, "employee_restore", {"employee_id": target["id"]})
        assert status == 200 and not body["result"]["archived_at"], f"{status} {body!r:.300}"
        status, body = tool_via_node(node_id, token, "employee_avatar", {
            "employee_id": target["id"], "content_base64": base64.b64encode(PNG_BYTES).decode()})
        assert status == 200, f"{status} {body!r:.300}"
        assert get_emp(me, target["id"])["avatar"].startswith("data:image/png;base64,")
        status, body = tool_via_node(node_id, token, "employee_avatar", {
            "employee_id": target["id"], "content_base64": base64.b64encode(b"not an image").decode()})
        assert status == 400, f"不是图片也收了: {status} {body!r:.300}"
        # 空间 owner 打开开关：马上能建、能复制；新员工归我、私有、开关关着
        must(team("PATCH", f"/employees/{emp['id']}", me, {SWITCH: True}), "打开开关")
        name = acc_name("tool")
        status, body = tool_via_node(node_id, token, "employee_create", {"name": name, "engine": "codex", "model": lab_model(me, sid, "codex")})
        assert status == 200, f"{status} {body!r:.300}"
        created = body["result"]
        assert (created["name"], created["engine"], created["access"], created[SWITCH]) == (name, "codex", "private", False)
        assert created["owner_id"] == me.login["user"]["id"]
        status, body = tool_via_node(node_id, token, "employee_copy", {
            "employee_id": target["id"], "name": acc_name("copy")})
        assert status == 200 and body["result"][SWITCH] is False, f"{status} {body!r:.300}"
        adopt(me, sid, made)
        # 关回去又不见了
        must(team("PATCH", f"/employees/{emp['id']}", me, {SWITCH: False}), "关掉开关")
        status, _ = tool_via_node(node_id, token, "employee_create", {"name": acc_name("t"), "engine": "claude", "model": lab_model(me, sid, "claude")})
        assert status == 404, "关掉开关后 employee_create 还在"
        wait_run(me, issue["id"])


@pytest.mark.case("W-652")
@pytest.mark.parametrize("engine", ENGINES)
def test_employee_creates_and_archives_employee_in_run(cp: Cp, me: Node, engine: str) -> None:
    secret, name = acc_name("w652"), acc_name("born")
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, engine=engine, access="space", instructions=TEAM_FAKE_PRELUDE)
        must(team("PATCH", f"/employees/{emp['id']}", me, {SWITCH: True}), "打开开关")
        # 归档按名字找（employee_id 接受 id 或名字），不用上一步返回的 id
        issue = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], description=fake(
            {"tool": "employee_create", "input": {"name": name, "engine": "claude", "model": lab_model(me, sid, "claude")}},
            {"tool": "employee_archive", "input": {"employee_id": name}},
            {"tool": "issue_comment_add", "input": {"issue_id": ASSIGNED_ISSUE, "content": secret}},
            HAND_IN, {"text": "done"}))
        run = wait_run(me, issue["id"])
        assert run["status"] == "completed", f"运行没成功: {run!r:.400}"
        adopt(me, sid, made)
        born = [e for e in made if e["name"] == name]
        assert len(born) == 1, f"没建出 {name}: {[e['name'] for e in made]}"
        got = get_emp(me, born[0]["id"])
        assert got["archived_at"], "建出来的员工没被归档"
        assert (got["owner_id"], got["access"], got[SWITCH]) == (me.login["user"]["id"], "private", False)
        assert any(secret in c["content"] for c in by_employee(me, issue["id"], emp)), "它没留言"
