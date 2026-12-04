"""Team · 目标：W-155 ~ W-158（ADR-0032、ADR-0036）。只经控制面 /team/v1 对外接口。

目标一建好就推进中，平台很快会给负责人开第一轮运行；这几条只看接口结果，不等运行。说明里写死让负责人什么都不做，
达成条件也是负责人自己做不到的（要人留言），收尾删团队空间时一并取消。
"""

from __future__ import annotations

from typing import Any

import pytest

from lab import Cp, Node, acc_name
from test_team_employees import add_member, must, new_employee, space_with_employees, team

BUDGET = 1_000_000
#: 负责人什么都不做：这几条只验接口，不要它交审计、停下或建任务
HOLD = ("This is an acceptance test fixture. In every iteration do nothing at all: create no issues, change no "
        "files, never call goal_submit, goal_stop, goal_question_ask or goal_escalate. Just end the run.")
#: 负责人自己做不到的达成条件：只有人留言才算
DONE_WHEN = "The proposer has commented exactly `acc-done` on this goal."


def new_goal(node: Node, sid: str, owner_id: str, **body: Any) -> dict[str, Any]:
    return must(team("POST", f"/spaces/{sid}/goals", node, {
        "title": acc_name("goal"), "owner_type": "employee", "owner_id": owner_id, "token_budget": BUDGET,
        "description": HOLD, "done_when": DONE_WHEN, **body}), "建目标")


@pytest.mark.case("W-155")
def test_goal_detail_fields_and_outsider_404(cp: Cp, me: Node, tmp_account) -> None:
    outsider = tmp_account().login()
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")
        sections = {"scope": "acc-scope: only web/**", "constraints": "acc-constraints: no new deps",
                    "done_when": DONE_WHEN, "stop_if": "acc-stop-if: the database schema must change"}
        g = new_goal(me, sid, emp["id"], due_date="2030-01-01", **sections)
        detail = must(team("GET", f"/goals/{g['id']}", me), "读目标")
        # 建好立即推进中，五段原样存下
        assert detail["status"] == "running" and detail["owner_name"] == emp["name"]
        assert detail["proposer_id"] == me.login["user"]["id"]
        assert {k: detail[k] for k in sections} == sections and detail["description"] == HOLD
        assert "stall_threshold" not in detail
        assert (detail["ladder_level"], detail["token_budget"], detail["due_date"]) == (0, BUDGET, "2030-01-01")
        assert detail["usage"]["budget"]["limit"] == BUDGET
        # 还没评估过：详情没有最近一次评估，列表没有满足条数
        assert detail["evaluation"] is None and detail["evaluated"] is None
        assert detail["wait"]["kind"] in ("starting", "iterating"), detail["wait"]
        assert set(detail["ledger"]) == {"milestones", "attempts", "facts"}
        for key in ("issues", "updates", "iterations", "merge_requests", "evaluation_streak"):
            assert key in detail, key
        # 判据那一套和委托单的字段都不在了
        assert not {"checks", "verifier", "verifier_confirmed_at", "verified_at", "protected_paths", "ssh_hosts",
                    "merge_policy", "auto_achieve", "contract_version", "parent_id"} & set(detail), sorted(detail)
        listed = must(team("GET", f"/spaces/{sid}/goals?status=running", me), "列目标")
        assert [x["id"] for x in listed] == [g["id"]] and listed[0]["evaluated"] is None
        assert must(team("GET", f"/spaces/{sid}/goals?status=drafting", me), "按旧状态筛") == []
        # 团队空间外的人：读、列、留言都是 404
        for method, path, body in (("GET", f"/goals/{g['id']}", None), ("GET", f"/spaces/{sid}/goals", None),
                                   ("POST", f"/goals/{g['id']}/comments", {"content": "acc-x"})):
            r = team(method, path, outsider, body)
            assert r.status == 404, (path, r.status, r.body)


@pytest.mark.case("W-156")
def test_goal_status_flow_and_permissions(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    member = acct.login()
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, acct.user_id)
        emp = new_employee(me, sid, made, access="space")
        gid = new_goal(me, sid, emp["id"])["id"]
        # 非提出人（普通成员）：改、暂停、取消、继续都 403
        assert team("PATCH", f"/goals/{gid}", member, {"title": "acc-hack"}).status == 403
        for action in ("pause", "cancel", "resume"):
            r = team("POST", f"/goals/{gid}/{action}", member)
            assert (r.status, r.code) == (403, "team_goal_forbidden"), (action, r.body)
        # 没暂停不能继续；推进中不能重开
        r = team("POST", f"/goals/{gid}/resume", me)
        assert (r.status, r.code) == (409, "team_goal_not_paused"), r.body
        assert team("POST", f"/goals/{gid}/reopen", me).status == 409
        # 成员可以留言
        must(team("POST", f"/goals/{gid}/comments", member, {"content": "acc-note"}), "留言")
        # 达成只由评估判（ADR-0042）：没有手动标达成的接口
        assert team("POST", f"/goals/{gid}/achieve", me).status == 404
        # 人可以暂停、继续，再取消
        paused = must(team("POST", f"/goals/{gid}/pause", me), "暂停")
        assert (paused["paused"], paused["pause_reason"]) == (True, "manual"), paused
        r = team("POST", f"/goals/{gid}/pause", me)
        assert (r.status, r.code) == (409, "team_goal_already_paused"), r.body
        assert must(team("POST", f"/goals/{gid}/resume", me), "继续")["paused"] is False
        assert must(team("POST", f"/goals/{gid}/cancel", me), "取消")["status"] == "cancelled"
        assert team("POST", f"/goals/{gid}/pause", me).status == 409
        assert team("POST", f"/goals/{gid}/reopen", me).status == 409
        events = [(u["kind"], u["event"]) for u in must(team("GET", f"/goals/{gid}", me), "读目标")["updates"]
                  if u["event"] != "goal_changed"]
        assert events == [("comment", ""), ("system", "paused"), ("system", "resumed"),
                          ("system", "cancelled")], events


@pytest.mark.case("W-157")
def test_issues_attach_to_goal_and_tree(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")
        g = new_goal(me, sid, emp["id"])
        top = must(team("POST", f"/spaces/{sid}/issues", me, {"title": "acc-top", "goal_id": g["id"]}), "建任务")
        assert top["goal"] == {"id": g["id"], "title": g["title"], "status": "running"}
        child = must(team("POST", f"/spaces/{sid}/issues", me, {"title": "acc-child", "parent_id": top["id"]}),
                     "建子任务")
        assert child["goal_id"] == g["id"], "子任务没继承父任务的目标"
        plain = must(team("POST", f"/spaces/{sid}/issues", me, {"title": "acc-plain"}), "建任务")
        assert plain["goal"] is None
        detail = must(team("GET", f"/goals/{g['id']}", me), "读目标")
        assert [(i["title"], i["parent_id"]) for i in detail["issues"]] == [("acc-top", None),
                                                                           ("acc-child", top["id"])]
        assert detail["issues"][0]["creator_type"] == "member" and detail["issue_count"] == 2
        listed = must(team("GET", f"/spaces/{sid}/issues?goal_id={g['id']}", me), "按目标筛")["issues"]
        assert sorted(i["title"] for i in listed) == ["acc-child", "acc-top"]
        assert must(team("PATCH", f"/issues/{top['id']}", me, {"goal_id": None}), "摘掉目标")["goal"] is None
        assert must(team("GET", f"/issues/{child['id']}", me), "读子任务")["goal_id"] == g["id"]


@pytest.mark.case("W-158")
def test_goal_comment_and_delete(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")
        g = new_goal(me, sid, emp["id"])
        must(team("POST", f"/goals/{g['id']}/comments", me, {"content": "acc-comment"}), "留言")
        detail = must(team("GET", f"/goals/{g['id']}", me), "读目标")
        assert [u["content"] for u in detail["updates"] if u["kind"] == "comment"] == ["acc-comment"]
        assert "comment" in detail["pending_reasons"] or detail["iteration_count"] >= 1
        assert not {"parent_id", "sub_goals"} & set(detail), "目标不该再有上级、子目标"
        # 旧接口都没了：计划、阶梯、关键结果，判据、复核、确认判据
        gone = [f"/goals/{g['id']}/{p}" for p in ("confirm-plan", "unstall", "key-results", "checks", "run-checks",
                                                  "confirm-verifier")]
        for path in gone:
            assert team("POST", path, me, {}).status in (404, 405), path
        assert team("PATCH", "/goal-checks/acc-none", me, {"confirmed": True}).status in (404, 405)
        issue = must(team("POST", f"/spaces/{sid}/issues", me, {"title": "acc-t", "goal_id": g["id"]}), "建任务")
        must(team("DELETE", f"/goals/{g['id']}", me), "删目标")
        assert team("GET", f"/goals/{g['id']}", me).status == 404
        assert must(team("GET", f"/issues/{issue['id']}", me), "读任务")["goal"] is None
