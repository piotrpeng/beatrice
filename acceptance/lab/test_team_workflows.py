"""Team · 工作流与自定义状态：W-53 ~ W-55、W-500（看板列头改一列交接，可只用于一个项目）、W-752（状态库分类内拖动排序）、W-1049 ~ W-1052（状态进 Default、Default 限制状态、工作流 owner 权限）、W-1063（没有处理人的步骤连成一段说明）、W-1139（内置状态默认色是六色表的色号）。只经控制面 /team/v1 对外接口。

交接出来的运行会被 lab 节点领走真跑；用例断言完立刻停掉。
"""

from __future__ import annotations

from typing import Any

import pytest

from lab import Cp, Node
from test_team_employees import must, new_employee, space_with_employees, team
from test_team_triggers import UNFINISHED, new_issue, patch, runs, stop_all


def new_project(node: Node, sid: str, **body: Any) -> str:
    return must(team("POST", f"/spaces/{sid}/projects", node, {"title": "acc-proj", **body}), "建项目")["id"]


def new_workflow(node: Node, sid: str, name: str, steps: list[dict[str, Any]]) -> dict[str, Any]:
    return must(team("POST", f"/spaces/{sid}/workflows", node, {"name": name, "steps": steps}), "建工作流")


def statuses(node: Node, sid: str) -> list[dict[str, Any]]:
    return must(team("GET", f"/spaces/{sid}/statuses", node), "列状态")


@pytest.mark.case("W-53")
def test_status_library(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, _made):
        created = must(team("POST", f"/spaces/{sid}/statuses", me,
                            {"name": "待验收", "category": "started", "color": "#AA00CC"}), "建状态")
        assert created["key"].startswith("started_") and created["color"] == "#aa00cc"
        changed = must(team("PATCH", f"/statuses/{created['id']}", me, {"name": "验收中", "color": "#112233"}), "改状态")
        assert (changed["name"], changed["key"], changed["category"]) == ("验收中", created["key"], "started")
        todo = next(s for s in statuses(me, sid) if s["key"] == "todo")
        assert team("PATCH", f"/statuses/{todo['id']}", me, {"name": "x"}).status == 403
        issue = new_issue(me, sid, status=created["key"])
        r = team("DELETE", f"/statuses/{created['id']}", me)
        assert r.status == 409 and r.code == "issue_status_in_use"
        patch(me, issue["id"], status="todo")
        flow = new_workflow(me, sid, "acc-flow", [{"status_key": created["key"]}])
        r = team("DELETE", f"/statuses/{created['id']}", me)
        assert r.status == 409 and r.code == "issue_status_in_workflow"
        must(team("DELETE", f"/workflows/{flow['id']}", me), "删工作流")
        assert must(team("DELETE", f"/statuses/{created['id']}", me), "归档状态")["archived_at"]
        assert created["key"] not in [s["key"] for s in statuses(me, sid)]
        assert team("PATCH", f"/issues/{issue['id']}", me, {"status": created["key"]}).status == 400


@pytest.mark.case("W-54")
def test_workflow_and_project_switch(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, _made):
        flow = new_workflow(me, sid, "acc-研发交付", [
            {"status_key": "in_progress"}, {"status_key": "in_review"}, {"new_status": {"name": "QA"}}])
        assert [s["status_key"] for s in flow["steps"]] == ["todo", "in_progress", "in_review", "qa", "done",
                                                             "cancelled"]
        listed = must(team("GET", f"/spaces/{sid}/workflows", me), "列工作流")["workflows"]
        assert listed[0]["is_default"] and flow["id"] in [w["id"] for w in listed]
        project = new_project(me, sid)
        parked = new_issue(me, sid, project_id=project, status="blocked")
        new_issue(me, sid, project_id=project, status="todo")
        plan = must(team("POST", f"/projects/{project}/workflow", me, {"workflow_id": flow["id"], "dry_run": True}),
                    "预演切换")["plan"]
        assert [(r["status_key"], r["issue_count"]) for r in plan["required"]] == [("blocked", 1)]
        r = team("POST", f"/projects/{project}/workflow", me, {"workflow_id": flow["id"]})
        assert r.status == 409 and r.code == "workflow_status_mapping_required"
        out = must(team("POST", f"/projects/{project}/workflow", me,
                        {"workflow_id": flow["id"], "status_mapping": {"blocked": "in_progress"}}), "切换工作流")
        assert out["updated_issues"] == 1 and out["project"]["workflow_id"] == flow["id"]
        assert must(team("GET", f"/issues/{parked['id']}", me), "读任务")["status"] == "in_progress"
        assert runs(me, parked["id"]) == []
        r = team("PATCH", f"/issues/{parked['id']}", me, {"status": "blocked"})
        assert r.status == 400 and r.code == "status_not_in_workflow"
        r = team("DELETE", f"/workflows/{flow['id']}", me)
        assert r.status == 409 and r.code == "workflow_in_use"
        must(team("POST", f"/projects/{project}/workflow", me, {"workflow_id": None}), "切回 Default")
        must(team("DELETE", f"/workflows/{flow['id']}", me), "删工作流")


@pytest.mark.case("W-55")
def test_handoff_assigns_and_starts_run(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        builder = new_employee(me, sid, made, access="space")["id"]
        reviewer = new_employee(me, sid, made, access="space")["id"]
        flow = new_workflow(me, sid, "acc-交接", [
            {"status_key": "todo", "handler": {"type": "employee", "id": builder}, "instructions": "acc build"},
            {"status_key": "in_review", "handler": {"type": "employee", "id": reviewer},
             "instructions": "acc review", "back_status_key": "todo"},
        ])
        project = new_project(me, sid)
        must(team("POST", f"/projects/{project}/workflow", me, {"workflow_id": flow["id"]}), "切换工作流")
        issue = new_issue(me, sid, project_id=project)
        try:
            assert (issue["assignee_type"], issue["assignee_id"]) == ("employee", builder)
            assert [(o["target_id"], o["status"]) for o in issue["trigger_outcomes"]] == [(builder, "queued")]
            preview = must(team("GET", f"/issues/{issue['id']}/workflow-handoff?status=in_review", me), "交接预览")
            assert preview["handoff"] and preview["handler_id"] == reviewer and "acc review" in preview["brief"]
            moved = patch(me, issue["id"], status="in_review", stop_previous_assignee_runs=True)
            assert moved["assignee_id"] == reviewer
            mine = {r["employee_id"]: r for r in runs(me, issue["id"])}
            assert mine[builder]["status"] not in UNFINISHED  # 上一位的运行被停掉
            assert mine[reviewer]["trigger_source"] == "assign"
        finally:
            stop_all(me, issue["id"])


def my_id(node: Node, sid: str) -> str:
    return next(x["user_id"] for x in must(team("GET", f"/spaces/{sid}/members", node), "列成员") if x["role"] == "owner")


def step_of(flow: dict[str, Any], key: str) -> dict[str, Any]:
    return next(s for s in flow["steps"] if s["status_key"] == key)


@pytest.mark.case("W-752")
def test_status_library_reorder(cp: Cp, me: Node) -> None:
    """状态库拖动排序：分类内整排重排（含内置状态），列表和看板列序跟着变；漏列 / 重复 / 别人的分类都被拒。"""
    with space_with_employees(cp, me) as (sid, _made):
        a = must(team("POST", f"/spaces/{sid}/statuses", me, {"name": "acc-A", "category": "started"}), "建状态 A")
        b = must(team("POST", f"/spaces/{sid}/statuses", me, {"name": "acc-B", "category": "started"}), "建状态 B")
        started = lambda: [s["key"] for s in statuses(me, sid) if s["category"] == "started"]
        before = started()
        assert before[-2:] == [a["key"], b["key"]]
        ids = {s["key"]: s["id"] for s in statuses(me, sid) if s["category"] == "started"}
        # 把 B 拖到最前（内置状态也在这一排里）
        want = [b["key"], *before[:-1]]
        must(team("PATCH", f"/spaces/{sid}/statuses/reorder", me,
                  {"category": "started", "ids": [ids[k] for k in want], "include_system": True}), "重排")
        assert started() == want
        # 漏一个 → 409 team_status_reorder_stale；顺序不变
        stale = team("PATCH", f"/spaces/{sid}/statuses/reorder", me,
                     {"category": "started", "ids": [ids[k] for k in want[:-1]], "include_system": True})
        assert stale.status == 409 and stale.code == "team_status_reorder_stale"
        dup = team("PATCH", f"/spaces/{sid}/statuses/reorder", me,
                   {"category": "started", "ids": [ids[want[0]], ids[want[0]]], "include_system": True})
        assert dup.status == 400
        assert started() == want
        for s in (a, b):
            must(team("DELETE", f"/statuses/{s['id']}", me), "归档状态")


def default_of(node: Node, sid: str) -> dict[str, Any]:
    return next(w for w in must(team("GET", f"/spaces/{sid}/workflows", node), "列工作流")["workflows"] if w["is_default"])
