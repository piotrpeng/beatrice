"""Team · 快捷操作：W-56、W-57。只经控制面 /team/v1 对外接口；触发出来的运行断言完立刻停掉。"""

from __future__ import annotations

from typing import Any

import pytest

from lab import Cp, Node, acc_name
from test_team_employees import add_member, must, new_employee, space_with_employees, team
from test_team_squads import runs, stop_all


def new_action(node: Node, sid: str, **body: Any) -> dict[str, Any]:
    return must(team("POST", f"/spaces/{sid}/quick-actions", node,
                     {"name": acc_name("qa")[:32], "prompt": "acc: please review.", **body}), "建快捷操作")


def listed(node: Node, sid: str, archived: bool = False) -> list[str]:
    q = "?include_archived=true" if archived else ""
    return [a["id"] for a in must(team("GET", f"/spaces/{sid}/quick-actions{q}", node), "列快捷操作")]


@pytest.mark.case("W-56")
def test_quick_action_crud_and_visibility(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    member = acct.login()
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, acct.user_id)
        private = new_employee(me, sid, made, access="private")["id"]
        shared = new_employee(me, sid, made, access="space")["id"]
        r = team("POST", f"/spaces/{sid}/quick-actions", member, {"name": "acc-team", "prompt": "x", "visibility": "public"})
        assert (r.status, r.code) == (403, "team_admin_required"), r.body
        mine = new_action(member, sid, visibility="private")
        r = team("POST", f"/spaces/{sid}/quick-actions", me, {"name": "acc-x", "prompt": "x", "target_type": "employee",
                                                              "target_id": private})
        assert r.status == 400, r.body
        team_qa = new_action(me, sid, target_type="employee", target_id=shared)
        assert (team_qa["visibility"], team_qa["target_public"]) == ("public", True)
        for prompt in ("Summarise {{issue.title}}", f"ping [@x](mention://employee/{shared})",
                       f"ping [@x](mention://member/{acct.user_id})"):
            assert team("POST", f"/spaces/{sid}/quick-actions", me, {"name": "acc-x", "prompt": prompt}).status == 400
        linked = new_action(me, sid, prompt="see [acc](mention://issue/whatever)")
        # 别人的私有操作：看不到、改不了、删不了、跑不了
        assert mine["id"] not in listed(me, sid) and mine["id"] in listed(member, sid)
        issue = must(team("POST", f"/spaces/{sid}/issues", me, {"title": "acc-qa"}), "建任务")
        assert team("PATCH", f"/quick-actions/{mine['id']}", me, {"name": "acc-hack"}).status == 404
        assert team("DELETE", f"/quick-actions/{mine['id']}", me).status == 404
        assert team("POST", f"/issues/{issue['id']}/quick-actions/{mine['id']}/run", me).status == 404
        # 归档 / 恢复 / 删除
        must(team("PATCH", f"/quick-actions/{linked['id']}", me, {"status": "archived"}), "归档")
        assert linked["id"] not in listed(me, sid) and linked["id"] in listed(me, sid, archived=True)
        must(team("PATCH", f"/quick-actions/{linked['id']}", me, {"status": "active"}), "恢复")
        assert linked["id"] in listed(me, sid)
        assert must(team("DELETE", f"/quick-actions/{linked['id']}", me), "删除") == {"deleted": True}
        assert linked["id"] not in listed(me, sid, archived=True)


@pytest.mark.case("W-57")
def test_run_quick_action_posts_comment_and_triggers(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    member = acct.login()
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, acct.user_id)
        emp = new_employee(me, sid, made, access="space")
        qa = new_action(me, sid, target_type="employee", target_id=emp["id"], prompt="acc: please review the change.")
        issue = must(team("POST", f"/spaces/{sid}/issues", me, {"title": "acc-qa-run"}), "建任务")
        iid = issue["id"]
        body = f"[@{emp['name']}](mention://employee/{emp['id']})\n\nacc: please review the change."
        try:
            preview = must(team("POST", f"/issues/{iid}/quick-actions/{qa['id']}/render", me), "预览")
            assert preview == {"content": body}
            assert must(team("GET", f"/issues/{iid}/comments", me), "列评论") == []
            res = must(team("POST", f"/issues/{iid}/quick-actions/{qa['id']}/run", me), "运行快捷操作")
            assert (res["content"], res["quick_action_id"], res["author_type"]) == (body, qa["id"], "member")
            assert [(o["target_id"], o["status"]) for o in res["trigger_outcomes"]] == [(emp["id"], "queued")]
            assert [r["employee_id"] for r in runs(me, iid)] == [emp["id"]]
        finally:
            stop_all(me, iid)
        used = [a for a in must(team("GET", f"/spaces/{sid}/quick-actions", me), "列快捷操作") if a["id"] == qa["id"]]
        assert used[0]["use_count"] == 1
        # 无目标：只发提示词，不触发
        plain = new_action(me, sid, prompt="acc: - [ ] tests")
        res = must(team("POST", f"/issues/{iid}/quick-actions/{plain['id']}/run", me), "运行无目标操作")
        assert (res["content"], res["trigger_outcomes"]) == ("acc: - [ ] tests", [])
        # 数字员工改成仅自己后，别人运行 → 403，不发评论
        must(team("PATCH", f"/employees/{emp['id']}", me, {"access": "private"}), "改成仅自己")
        before = len(must(team("GET", f"/issues/{iid}/comments", me), "列评论"))
        r = team("POST", f"/issues/{iid}/quick-actions/{qa['id']}/run", member)
        assert (r.status, r.code) == (403, "invocation_not_allowed"), r.body
        assert len(must(team("GET", f"/issues/{iid}/comments", me), "列评论")) == before
