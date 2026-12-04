"""Team · 标阻塞写明等谁、等什么：W-140 ~ W-144（W-140、W-141 [双]：Claude、Codex 各跑）。

只经控制面 /team/v1 建团队空间、数字员工、任务；W-140 / W-141 等数字员工在节点上真跑完再读回结果，
其余由我经接口改状态，看任务视图、时间线、运行和收件箱。
"""

from __future__ import annotations

import time
from typing import Any

import pytest

from lab import ASSIGNED_ISSUE, Cp, Node, acc_name, delete_operator, fake
from test_team_employees import lab_model
from test_team_spaces import listen
from test_team_tools import ENGINES, by_employee, must, new_issue, runs, team, team_space, wait_run

def issue_get(me: Node, issue_id: str) -> dict[str, Any]:
    return must(team("GET", f"/issues/{issue_id}", me), "读任务")


def activities(me: Node, issue_id: str, action: str) -> list[dict[str, Any]]:
    entries = must(team("GET", f"/issues/{issue_id}/timeline", me), "读时间线")["entries"]
    return [e for e in entries if e["type"] == "activity" and e["action"] == action]


def patch(me: Node, issue_id: str, body: dict[str, Any]) -> dict[str, Any]:
    return must(team("PATCH", f"/issues/{issue_id}", me, body), "改任务")


def runs_from(me: Node, issue_id: str, employee_id: str, source: str) -> list[dict[str, Any]]:
    return [r for r in runs(me, issue_id) if r["employee_id"] == employee_id and r["trigger_source"] == source]


def wait_runs_settle(me: Node, issue_id: str, timeout: float = 60) -> None:
    """把这个任务上已有的排队 / 进行中的运行停掉，免得新入队被合并进它。"""
    deadline = time.time() + timeout
    while time.time() < deadline:
        live = [r for r in runs(me, issue_id) if r["status"] not in ("completed", "failed", "cancelled")]
        if not live:
            return
        for r in live:
            team("POST", f"/runs/{r['id']}/cancel", me)
        time.sleep(2)
    raise AssertionError("任务上的运行停不下来")


@pytest.mark.case("W-140")
@pytest.mark.parametrize("engine", ENGINES)
def test_employee_blocks_and_names_who_must_act(cp: Cp, me: Node, engine: str) -> None:
    my_id = me.login["user"]["id"]
    with team_space(cp, me, engine, fake=True) as (sid, emp), listen(me) as tap:
        issue = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], description=fake(
            {"tool": "issue_status", "input": {"issue_id": ASSIGNED_ISSUE, "status": "blocked", "unblock_owner_type": "member",
                                               "unblock_owner_id": "marcus", "unblock_ask": "provide the deployment token"}},
            {"text": "blocked, waiting on marcus"}))
        run = wait_run(me, issue["id"])
        assert run["status"] == "completed", f"运行没成功: {run.get('failure_reason')} {run.get('error')!r:.800}"
        got = issue_get(me, issue["id"])
        assert got["status"] == "blocked", f"任务没标成 blocked: {got['status']}"
        u = got["unblock"]
        assert u and (u["owner_type"], u["owner_id"]) == ("member", my_id), f"unblock 没指向 marcus: {u!r}"
        assert u["owner_name"] and u["ask"].strip()
        # 看推来的通知：收件箱列表一个任务只给最新一条，运行结束的通知会盖住它
        asks = [e["payload"]["item"] for e in tap.wait(
            lambda e: e["type"] == "inbox:new" and e["payload"]["item"]["type"] == "unblock_request"
            and e["payload"]["item"]["issue_id"] == issue["id"], "unblock_request 通知")]
        assert asks[0]["severity"] == "action_required"
        assert (asks[0]["actor_type"], asks[0]["actor_id"]) == ("employee", emp["id"])
        marks = activities(me, issue["id"], "blocked_on")
        assert marks and (marks[-1]["actor_type"], marks[-1]["actor_id"]) == ("employee", emp["id"])


@pytest.mark.case("W-141")
@pytest.mark.weekly
@pytest.mark.slow(600)
@pytest.mark.parametrize("engine", ENGINES)
def test_employee_blocked_without_owner_is_rejected(cp: Cp, me: Node, engine: str) -> None:
    with team_space(cp, me, engine) as (sid, emp):
        issue = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], description=(
            "This is a tool check. Use the kwork_team tools: call issue_status with this issue's id and "
            "status=blocked, and pass none of the unblock_* or waiting_issue_ids arguments. It will fail. Post a comment on this issue containing the "
            "exact error code from the failure, then stop. Do not retry and do not change the status in any other way."))
        run = wait_run(me, issue["id"])
        assert run["status"] == "completed", f"运行没成功: {run!r:.400}"
        # 要验的是回写工具拒绝了只带状态的 blocked：看执行日志里的工具返回；模型照错误提示补齐后再标，评论里就未必有错误码
        log = must(team("GET", f"/runs/{run['id']}/messages", me), "读执行日志")
        rejected = [m for m in log if "unblock_required" in (m.get("output") or "") + (m.get("content") or "")]
        said = [c for c in by_employee(me, issue["id"], emp) if "unblock_required" in c["content"]]
        assert rejected or said, f"执行日志和评论里都没有 unblock_required: {log!r:.800}"


def second_employee(cp: Cp, me: Node, sid: str, engine: str) -> dict[str, Any]:
    return must(team("POST", f"/spaces/{sid}/employees", me,
                     {"name": acc_name("helper"), "engine": engine, "access": "space",
                      "model": lab_model(me, sid, engine)}), "建第二个数字员工")


@pytest.mark.case("W-142")
def test_human_blocks_on_employee_enqueues_and_clears(cp: Cp, me: Node) -> None:
    with team_space(cp, me, "claude") as (sid, emp):
        helper = second_employee(cp, me, sid, "claude")
        try:
            issue = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], status="backlog")
            out = patch(me, issue["id"], {"status": "blocked", "unblock": {
                "owner_type": "employee", "owner_id": helper["id"], "ask": "acc-续证书"}})
            assert out["unblock"] == {"owner_type": "employee", "owner_id": helper["id"],
                                      "owner_name": helper["name"], "ask": "acc-续证书"}
            assert runs_from(me, issue["id"], helper["id"], "unblock_request"), "B 没有排上 unblock_request 运行"
            assert activities(me, issue["id"], "blocked_on")
            wait_runs_settle(me, issue["id"])
            assert patch(me, issue["id"], {"status": "in_progress"})["unblock"] is None
            assert issue_get(me, issue["id"])["unblock"] is None
        finally:
            delete_operator(cp, helper["username"])


@pytest.mark.case("W-143")
def test_waiting_issue_done_wakes_assignee(cp: Cp, me: Node) -> None:
    with team_space(cp, me, "claude") as (sid, emp):
        dep = new_issue(me, sid, status="backlog")
        final = new_issue(me, sid, status="backlog")
        issue = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], status="backlog")
        out = patch(me, issue["id"], {"status": "blocked", "unblock": {"issue_ids": [dep["id"], final["id"]]}})
        assert [(row["identifier"], row["title"]) for row in out["unblock"]["issues"]] == [
            (dep["identifier"], dep["title"]), (final["identifier"], final["title"]),
        ]
        wait_runs_settle(me, issue["id"])
        patch(me, dep["id"], {"status": "in_review"})
        assert runs_from(me, issue["id"], emp["id"], "unblock_resolved") == []
        patch(me, dep["id"], {"status": "done"})
        assert runs_from(me, issue["id"], emp["id"], "unblock_resolved") == []
        assert [row["issue_id"] for row in issue_get(me, issue["id"])["unblock"]["issues"]] == [final["id"]]
        patch(me, final["id"], {"status": "done"})
        assert len(runs_from(me, issue["id"], emp["id"], "unblock_resolved")) == 1
        wait_runs_settle(me, issue["id"])


@pytest.mark.case("W-144")
def test_unblock_validation(cp: Cp, me: Node) -> None:
    my_id = me.login["user"]["id"]
    with team_space(cp, me, "claude") as (sid, _emp):
        done = new_issue(me, sid, status="done")
        issue = new_issue(me, sid, status="backlog")
        plain = patch(me, issue["id"], {"status": "blocked"})
        assert plain["status"] == "blocked" and plain["unblock"] is None
        bad = [
            {"unblock": {"owner_type": "member", "owner_id": "acc-nobody", "ask": "x"}},
            {"unblock": {"owner_type": "squad", "owner_id": "acc-squad", "ask": "x"}},
            {"unblock": {"issue_ids": [issue["id"]]}},
            {"unblock": {"issue_ids": [done["id"]]}},
            {"status": "todo", "unblock": {"owner_type": "member", "owner_id": my_id, "ask": "x"}},
        ]
        for body in bad:
            r = team("PATCH", f"/issues/{issue['id']}", me, body)
            assert r.status == 400, f"{body} 应 400: {r.status} {r.body!r:.300}"
        got = issue_get(me, issue["id"])
        assert (got["status"], got["unblock"], got["revision"]) == ("blocked", None, plain["revision"])
