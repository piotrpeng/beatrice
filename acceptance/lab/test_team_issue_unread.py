"""Team · 任务未读（#9759 置顶圆点 / #9842 已读状态筛选）：W-1073 ~ W-1075。

只经控制面 /team/v1 对外接口：数字员工在节点上真跑完任务（假模型脚本回一句），再读置顶、筛选和保存的视图。
"""

from __future__ import annotations

import pytest

from lab import Cp, Node, acc_name, fake
from test_team_employees import add_member
from test_team_tools import must, new_issue, team, team_space, wait_run


#: 任务描述里的假模型脚本：数字员工开场读任务（team_space 的 fake=True），然后回一句就结束。
RUN_OK = fake({"text": "OK"})


def pins(node: Node, sid: str) -> list[dict]:
    return must(team("GET", f"/spaces/{sid}/pins", node), "列置顶")


def issue_pin(node: Node, sid: str, issue_id: str) -> dict:
    return next(p for p in pins(node, sid) if p["item_type"] == "issue" and p["item_id"] == issue_id)


def unread_of(node: Node, sid: str, issue_id: str) -> bool:
    return issue_pin(node, sid, issue_id)["unread"]


def pin_issue(node: Node, sid: str, issue_id: str) -> None:
    must(team("POST", f"/spaces/{sid}/pins", node, {"item_type": "issue", "item_id": issue_id}), "置顶")


def subscribe(me: Node, issue_id: str, user_id: str) -> None:
    must(team("POST", f"/issues/{issue_id}/subscribe", me, {"user_id": user_id}), "订阅")


def list_ids(node: Node, sid: str, query: str) -> set[str]:
    return {i["id"] for i in must(team("GET", f"/spaces/{sid}/issues?{query}", node), "列任务")["issues"]}


@pytest.mark.case("W-1073")
def test_finished_run_marks_subscribed_member_unread(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    b = acct.login()
    with team_space(cp, me, "claude", fake=True) as (sid, emp):
        add_member(me, sid, acct.user_id)
        x = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], description=RUN_OK)
        y = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], description=RUN_OK)
        subscribe(me, x["id"], acct.user_id)
        pin_issue(b, sid, x["id"])
        pin_issue(b, sid, y["id"])
        assert unread_of(b, sid, x["id"]) is False
        run = wait_run(me, x["id"])
        assert run["status"] == "completed"
        wait_run(me, y["id"])
        pinned = issue_pin(b, sid, x["id"])
        assert pinned["unread"] is True and pinned["unread_landing"]["run_id"] == run["id"]
        assert unread_of(b, sid, y["id"]) is False  # 没订阅：不亮


@pytest.mark.case("W-1074")
def test_opening_clears_unread_and_next_run_marks_again(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    b = acct.login()
    outsider = tmp_account().login()
    with team_space(cp, me, "claude", fake=True) as (sid, emp):
        add_member(me, sid, acct.user_id)
        x = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], description=RUN_OK)
        subscribe(me, x["id"], acct.user_id)
        pin_issue(b, sid, x["id"])
        wait_run(me, x["id"])
        assert unread_of(b, sid, x["id"]) is True
        assert must(team("POST", f"/issues/{x['id']}/unread/read", b), "打开任务")["count"] == 1
        cleared = issue_pin(b, sid, x["id"])
        assert cleared["unread"] is False and cleared["unread_landing"] is None
        assert must(team("POST", f"/issues/{x['id']}/unread/read", b), "再打开一次")["count"] == 0
        assert team("POST", f"/issues/{x['id']}/unread/read", outsider).status == 404
        must(team("POST", f"/issues/{x['id']}/rerun", me), "重跑")
        next_run = wait_run(me, x["id"], after=1)
        pinned = issue_pin(b, sid, x["id"])
        assert pinned["unread"] is True and pinned["unread_landing"]["run_id"] == next_run["id"]


@pytest.mark.case("W-1075")
def test_read_state_filter_and_saved_view(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    b = acct.login()
    other = tmp_account()
    c = other.login()
    with team_space(cp, me, "claude", fake=True) as (sid, emp):
        add_member(me, sid, acct.user_id)
        add_member(me, sid, other.user_id)
        x = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], description=RUN_OK)
        y = new_issue(me, sid)
        subscribe(me, x["id"], acct.user_id)
        subscribe(me, y["id"], acct.user_id)
        wait_run(me, x["id"])
        assert list_ids(b, sid, "read_state=unread") == {x["id"]}
        assert list_ids(b, sid, "read_state=read") == {y["id"]}
        assert list_ids(b, sid, "read_state=unread,read") == {x["id"], y["id"]}
        assert team("GET", f"/spaces/{sid}/issues?read_state=bogus", b).status == 400
        assert list_ids(c, sid, "read_state=unread") == set()  # 别人的未读不算我的
        view = must(team("POST", f"/spaces/{sid}/issue-views", b, {
            "name": acc_name("unread-view"), "config": {"scope": "issues", "filters": {"read_state": ["unread"]}}}), "存视图")
        listed = next(v for v in must(team("GET", f"/spaces/{sid}/issue-views", b), "列视图") if v["id"] == view["id"])
        assert listed["config"]["filters"]["read_state"] == ["unread"]
