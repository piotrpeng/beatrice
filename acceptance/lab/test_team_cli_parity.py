"""Team · 工具对齐 Multica CLI：W-950 ~ W-955、W-1156、W-977、W-1102 ~ W-1110。

用户本人（Solo 会话令牌）和数字员工（运行令牌）各验。工具入口只在节点回环上开放，所以要 docker exec 进节点容器去打，
只在测试机上跑。W-953 要让数字员工在节点上真起一次运行才有运行令牌（[双]：Claude、Codex 各跑）。
"""

from __future__ import annotations

from typing import Any

import pytest

from lab import HAND_IN, TEAM_FAKE_PRELUDE, Cp, Node, acc_name, fake
from test_team_employees import add_member, new_employee, space_with_employees
from test_team_solo import call, code_of, loopback, solo_token
from test_team_tools import ENGINES, must, need_docker, new_issue, run_token, team, tool_via_node, wait_run


def ok(node_id: str, token: str, name: str, **args: Any) -> Any:
    status, body = call(node_id, token, name, **args)
    assert status == 200, f"{name}: {status} {body!r:.400}"
    return body["result"]


def refused(node_id: str, token: str, name: str, status: int, code: str, **args: Any) -> None:
    got, body = call(node_id, token, name, **args)
    assert (got, code_of(body)) == (status, code), f"{name}: {got} {body!r:.400}"


@pytest.mark.case("W-953")
@pytest.mark.parametrize("engine", ENGINES)
def test_employee_space_writes_follow_owner_role_and_mcp_library_is_read_only(cp: Cp, me: Node, tmp_account, engine: str) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    bob_acct, friend = tmp_account(), tmp_account()
    bob = bob_acct.login()
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, bob_acct.user_id)
        # 员工这一轮挂着不结束（运行令牌只在运行期间有效），用例拿它的令牌替它调工具
        sleep = fake(dict(HAND_IN, sleep=120), {"text": "done"})
        mine = new_employee(me, sid, made, engine=engine, access="space", instructions=TEAM_FAKE_PRELUDE)
        theirs = new_employee(bob, sid, made, engine=engine, access="space", instructions=TEAM_FAKE_PRELUDE)
        mine_issue = new_issue(me, sid, assignee_type="employee", assignee_id=mine["id"], description=sleep)
        theirs_issue = new_issue(me, sid, assignee_type="employee", assignee_id=theirs["id"], description=sleep)
        owner_token = run_token(node_id, mine["username"])
        member_token = run_token(node_id, theirs["username"])

        def tool(token: str, tool_name: str, **args: Any) -> tuple[int, dict[str, Any]]:
            return tool_via_node(node_id, token, tool_name, args)

        # 所有者是空间 owner 的员工：能改空间、能拉人（只认 member / admin）
        status, body = tool(owner_token, "space_member_invite", user=friend.username, role="admin")
        assert status == 200 and body["result"]["role"] == "admin", f"{status} {body!r:.300}"
        status, body = tool(owner_token, "space_member_invite", user=friend.username, role="owner")
        assert status == 400, f"{status} {body!r:.300}"
        status, body = tool(owner_token, "space_update", description="acc-by-employee")
        assert status == 200, f"{status} {body!r:.300}"
        # 所有者只是普通成员的员工：同样的写操作被拒
        status, body = tool(member_token, "space_update", description="acc-no")
        assert (status, code_of(body)) == (403, "team_admin_required"), f"{status} {body!r:.300}"
        status, body = tool(member_token, "space_member_invite", user=friend.username)
        assert (status, code_of(body)) == (403, "team_admin_required"), f"{status} {body!r:.300}"
        # MCP 配置库：员工只读，写入口不在它的工具清单里
        for token in (owner_token, member_token):
            assert tool(token, "space_mcp_list")[0] == 200
            for name, args in (("space_mcp_add", {"name": acc_name("mcp"), "config": {"command": "x"}}),
                               ("space_mcp_remove", {"server": "x"}),
                               ("employee_mcp_add", {"employee": mine["id"], "server": "x"})):
                status, body = tool(token, name, **args)
                assert (status, code_of(body)) == (404, "UNKNOWN_TOOL"), f"{name}: {status} {body!r:.300}"
        # 它自己那份 MCP：员工经 my_mcp_* 自己装、自己删，回显不带配置；所有者在详情里看到这一条（ADR-0024 第 10 条）
        own = acc_name("mcp")
        status, body = tool(owner_token, "my_mcp_set", name=own, config={"command": "echo", "env": {"ACC_T": "s3cret"}})
        assert status == 200 and [s["name"] for s in body["result"]["servers"]] == [own], f"{status} {body!r:.300}"
        assert "s3cret" not in repr(body)
        detail = must(team("GET", f"/employees/{mine['id']}", me), "读员工详情")
        assert own in (detail["mcp_config"] or {}).get("mcpServers", {}), f"{detail['mcp_config']!r:.300}"
        status, body = tool(owner_token, "my_mcp_remove", name=own)
        assert status == 200 and body["result"]["servers"] == [], f"{status} {body!r:.300}"
        status, body = tool(owner_token, "my_mcp_remove", name=own)
        assert (status, code_of(body)) == (404, "team_mcp_not_found"), f"{status} {body!r:.300}"
        members = {m["user_id"]: m["role"] for m in must(team("GET", f"/spaces/{sid}/members", me), "列成员")}
        assert members.get(friend.user_id) == "admin"
        wait_run(me, mine_issue["id"])
        wait_run(me, theirs_issue["id"])


# ---------------------------------------------------------------------------
# 第二批：工作流、Solo 里的唤醒 / 视图 / 目标、按次重跑、同名任务、本地 Skill 包
# ---------------------------------------------------------------------------


@pytest.mark.case("W-1110")
@pytest.mark.parametrize("engine", ENGINES)
def test_employee_cannot_create_or_close_goals(cp: Cp, me: Node, engine: str) -> None:
    need_docker()
    node_id = str(me.login["node"]["id"])
    with space_with_employees(cp, me) as (sid, made), solo_token(me) as solo:
        # 员工这一轮挂着不结束（运行令牌只在运行期间有效），用例拿它的令牌替它调工具
        sleep = fake(dict(HAND_IN, sleep=120), {"text": "done"})
        emp = new_employee(me, sid, made, engine=engine, access="space", instructions=TEAM_FAKE_PRELUDE)
        issue = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], description=sleep)
        token = run_token(node_id, emp["username"])
        goal = ok(node_id, solo, "goal_create", space=sid, title=acc_name("goal"), owner=emp["id"], token_budget=10,
                  done_when="acc: the proposer comments `acc-done`")
        try:
            status, body = loopback(node_id, "tools/list", {"token": token, "list": True, "category": "goal"})
            assert status == 200, f"{status} {body!r:.300}"
            names = {t["name"] for t in body["result"]["tools"]}
            assert not names & {"goal_create", "goal_achieve", "goal_cancel", "goal_evaluation_report"}, names
            for name, args in (("goal_create", {"title": acc_name("goal"), "owner": emp["id"], "token_budget": 10,
                                                "done_when": "acc"}),
                               ("goal_achieve", {"goal_id": goal["id"]})):
                status, body = tool_via_node(node_id, token, name, args)
                assert (status, code_of(body)) == (404, "UNKNOWN_TOOL"), f"{name}: {status} {body!r:.300}"
        finally:
            must(team("DELETE", f"/goals/{goal['id']}", me), "删目标")
        wait_run(me, issue["id"])
