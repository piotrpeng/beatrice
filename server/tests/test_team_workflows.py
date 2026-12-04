"""第 15 项：工作流与自定义状态。经真实 HTTP 接口驱动，断言状态库、工作流、交接、运行与说明。"""

from __future__ import annotations

import uuid
from typing import Any

import pytest

from sqlalchemy import select

from awb_cp.team import models as tm
from awb_cp.team.core import iso
from awb_cp.team.workflows import derive_key
from team_harness import TeamHarness


class Env:
    def __init__(self) -> None:
        self.h = h = TeamHarness()
        self.alice, self.bob, self.carol = h.add_user("alice"), h.add_user("bob"), h.add_user("carol")
        self.space = self.req("POST", "/spaces", json={"name": "Acme", "slug": "acme"})["id"]
        for user in (self.bob, self.carol):
            self.req("POST", f"/spaces/{self.space}/members", json={"user_id": user["id"], "role": "member"})

    def call(self, method: str, path: str, user: dict | None = None, **kw: Any) -> Any:
        return self.h.client.request(method, f"/team/v1{path}", headers=(user or self.alice)["headers"], **kw)

    def req(self, method: str, path: str, user: dict | None = None, **kw: Any) -> Any:
        r = self.call(method, path, user, **kw)
        assert r.status_code == 200, r.text
        return r.json()["result"]

    def employee(self, name: str = "Bot") -> str:
        ai = self.h.store.create_user(username=f"emp_{uuid.uuid4().hex[:8]}", password="x", kind="ai")
        with self.h.ctx.session() as s:
            s.add(tm.TeamEmployee(model="m", user_id=ai["id"], space_id=self.space, owner_id=self.alice["id"], name=name,
                                  avatar="", engine="claude", access="space", access_members_json=[],
                                  starters_json=[], custom_env_json={}, mcp_config_json={},
                                  created_at=iso(), updated_at=iso()))
        return ai["id"]

    def project(self, **body: Any) -> str:
        return self.req("POST", f"/spaces/{self.space}/projects", json={"title": "Proj", **body})["id"]

    def workflow(self, steps: list[dict], name: str = "Flow") -> dict:
        return self.req("POST", f"/spaces/{self.space}/workflows", json={"name": name, "steps": steps})

    def use(self, project_id: str, workflow_id: str | None, **body: Any) -> dict:
        return self.req("POST", f"/projects/{project_id}/workflow", json={"workflow_id": workflow_id, **body})

    def issue(self, **body: Any) -> dict:
        return self.req("POST", f"/spaces/{self.space}/issues", json={"title": "T", "allow_duplicate": True, **body})

    def patch(self, issue_id: str, user: dict | None = None, **body: Any) -> dict:
        return self.req("PATCH", f"/issues/{issue_id}", user, json=body)

    def runs_of(self, issue_id: str) -> list[tm.TeamRun]:
        with self.h.ctx.session() as s:
            rows = list(s.scalars(select(tm.TeamRun).where(tm.TeamRun.issue_id == issue_id)
                                  .order_by(tm.TeamRun.created_at)))
            s.expunge_all()
            return rows

    def events(self, kind: str) -> list[dict]:
        return [e["payload"] for e in self.h.delivered if e["type"] == kind]

    def emp_status(self, issue_id: str, emp: str, run_id: str, status: str) -> Any:
        with self.h.ctx.session() as s:
            return self.h.ctx.services["issues"].update_issue(
                s, self.h.ctx, issue_id, actor_type="employee", actor_id=emp, fields={"status": status}, run_id=run_id)


def test_derive_key() -> None:
    assert derive_key("Code Review!", "started", set()) == "code_review"
    assert derive_key("Code Review", "started", {"code_review"}) == "code_review_2"
    assert derive_key("待审核", "started", set()) == "started_2"
    assert derive_key("待验收", "started", {"started_2"}) == "started_3"


def test_status_library() -> None:
    e = Env()
    base = f"/spaces/{e.space}/statuses"
    qa = e.req("POST", base, json={"name": "QA", "category": "started", "color": "#AABBCC"})
    assert (qa["key"], qa["color"], qa["is_system"]) == ("qa", "#aabbcc", False)
    zh = e.req("POST", base, json={"name": "待验收", "category": "done", "color": "#22c55e"})
    assert zh["key"] == "done_2"
    # 看板顺序：分类分组保持（qa 排在 blocked 之后、done 之前）
    keys = [s["key"] for s in e.req("GET", base)]
    assert keys.index("blocked") < keys.index("qa") < keys.index("done") < keys.index("done_2") < keys.index("cancelled")
    assert e.call("POST", base, json={"name": "qa", "category": "started", "color": "#000000"}).status_code == 409
    assert e.call("POST", base, json={"name": "X", "category": "bogus", "color": "#000000"}).status_code == 400
    assert e.call("POST", base, json={"name": "X", "category": "started", "color": "#000000"},
                  user=e.bob).status_code == 403
    outsider = e.h.add_user("zed")
    assert e.call("POST", base, json={"name": "X", "category": "started", "color": "#000000"},
                  user=outsider).status_code == 404
    # 改名改色；内置不能改；分类不能改（字段被忽略）
    renamed = e.req("PATCH", f"/statuses/{qa['id']}", json={"name": "QA Check", "color": "#112233",
                                                              "category": "done"})
    assert (renamed["name"], renamed["color"], renamed["category"], renamed["key"]) == \
        ("QA Check", "#112233", "started", "qa")
    todo = next(s for s in e.req("GET", base) if s["key"] == "todo")
    assert e.call("PATCH", f"/statuses/{todo['id']}", json={"name": "Nope"}).status_code == 403
    # 重排：分类内给全
    started = [s for s in e.req("GET", base) if s["category"] == "started"]
    ids = [s["id"] for s in started]
    assert e.call("PATCH", f"{base}/reorder", json={"category": "started", "ids": ids[:1]}).status_code == 409
    reordered = e.req("PATCH", f"{base}/reorder", json={"category": "started", "ids": ids[::-1],
                                                         "include_system": True})
    assert [s["id"] for s in reordered if s["category"] == "started"] == ids[::-1]
    assert e.events("status:changed")
    # 归档：有任务在用拒绝；内置拒绝；空了才行，归档后不能再用
    issue = e.issue(status="qa")
    r = e.call("DELETE", f"/statuses/{qa['id']}")
    assert r.status_code == 409 and r.json()["code"] == "issue_status_in_use"
    assert e.call("DELETE", f"/statuses/{todo['id']}").status_code == 403
    e.patch(issue["id"], status="todo")
    assert e.req("DELETE", f"/statuses/{qa['id']}")["archived_at"]
    assert e.call("PATCH", f"/issues/{issue['id']}", json={"status": "qa"}).status_code == 400
    assert "qa" not in [s["key"] for s in e.req("GET", base)]


def test_workflow_crud_and_default() -> None:
    e = Env()
    listed = e.req("GET", f"/spaces/{e.space}/workflows")
    (default,) = listed["workflows"]
    assert default["is_default"] and default["name"] == "Default"
    assert [s["status_key"] for s in default["steps"]] == \
        ["backlog", "todo", "in_progress", "in_review", "blocked", "done", "cancelled"]
    emp = e.employee("Sentinel")
    wf = e.workflow([
        {"status_key": "in_progress"},
        {"status_key": "in_review", "handler": {"type": "employee", "id": emp}, "instructions": "Review it",
         "back_status_key": "in_progress"},
        {"new_status": {"name": "QA"}},
    ], name="Delivery")
    # 固定首尾补齐；新状态建好（started、默认色）
    assert [s["status_key"] for s in wf["steps"]] == ["todo", "in_progress", "in_review", "qa", "done", "cancelled"]
    qa = next(s for s in e.req("GET", f"/spaces/{e.space}/statuses") if s["key"] == "qa")
    assert (qa["category"], qa["color"]) == ("started", "#f59e0b")
    review = next(s for s in wf["steps"] if s["status_key"] == "in_review")
    assert review["handler"] == {"type": "employee", "id": emp} and review["back_status_key"] == "in_progress"
    # 同名模板再用一次复用状态
    again = e.workflow([{"new_status": {"name": "qa"}}], name="Again")
    assert "qa" in [s["status_key"] for s in again["steps"]]
    # Default 快照不含命名工作流新建的状态
    assert "qa" not in [s["status_key"] for s in e.req("GET", f"/workflows/{default['id']}")["steps"]]
    # 校验
    bad = [
        ({"name": "Default", "steps": []}, "invalid_workflow"),
        ({"name": "Delivery", "steps": []}, "workflow_name_taken"),
        ({"name": "X", "steps": [{"status_key": "backlog", "handler": {"type": "member", "id": e.bob["id"]}}]},
         "invalid_workflow"),
        ({"name": "X", "steps": [{"status_key": "in_review", "handler": {"type": "squad", "id": "x"}}]},
         "invalid_handoff"),
        ({"name": "X", "steps": [{"status_key": "in_review", "handler": {"type": "employee"}}]}, "invalid_workflow"),
        ({"name": "X", "steps": [{"status_key": "nope"}]}, "invalid_workflow"),
        ({"name": "X", "steps": [{"status_key": "in_review", "next_status_key": "in_progress"}]}, "invalid_workflow"),
        ({"name": "X", "steps": [{"status_key": "in_review", "handler": {"type": "member", "id": "ghost"}}]},
         "invalid_handoff"),
    ]
    for body, code in bad:
        r = e.call("POST", f"/spaces/{e.space}/workflows", json=body)
        assert r.json().get("code") == code, (body, r.text)
    # 成员可以建工作流（自己成为 owner），但不能借工作流新建状态
    assert e.call("POST", f"/spaces/{e.space}/workflows", json={"name": "Y", "steps": []},
                  user=e.bob).status_code == 200
    assert e.call("POST", f"/spaces/{e.space}/workflows", json={"name": "Z", "steps": [
        {"new_status": {"name": "Member made"}}]}, user=e.bob).status_code == 403
    # 改名、删除；Default 不能删、不能改名
    upd = e.req("PATCH", f"/workflows/{again['id']}", json={"name": "Renamed"})
    assert upd["name"] == "Renamed"
    assert e.req("PATCH", f"/workflows/{default['id']}", json={"name": "Mine"})["name"] == "Default"
    assert e.call("DELETE", f"/workflows/{default['id']}").json()["code"] == "workflow_is_default"
    project = e.project()
    e.use(project, wf["id"])
    r = e.call("DELETE", f"/workflows/{wf['id']}")
    assert r.status_code == 409 and r.json()["code"] == "workflow_in_use"
    assert e.req("DELETE", f"/workflows/{again['id']}") == {"deleted": True}
    assert e.events("workflow:changed")
    # 被命名工作流列着的状态不能归档
    r = e.call("DELETE", f"/statuses/{qa['id']}")
    assert r.status_code == 409 and r.json()["code"] == "issue_status_in_workflow"
    # 列表带 project_ids
    flows = {w["name"]: w for w in e.req("GET", f"/spaces/{e.space}/workflows")["workflows"]}
    assert flows["Delivery"]["project_ids"] == [project]


def test_duplicate_default_rows_collapse_to_the_oldest() -> None:
    """两个请求同时第一次用到 Default 时可能各存一行：列表只留最早的那行，项目算在它名下，多余的那行被删掉。"""
    e = Env()
    project = e.project()
    (first,) = e.req("GET", f"/spaces/{e.space}/workflows")["workflows"]
    with e.h.ctx.session() as s:
        row = s.get(tm.TeamWorkflow, first["id"])
        s.add(tm.TeamWorkflow(id="twf_dup", space_id=e.space, name="Default", description="",
                              initial_status_key=row.initial_status_key, steps_json=row.steps_json, is_default=True,
                              created_at="9999-01-01T00:00:00Z", updated_at="9999-01-01T00:00:00Z"))
    defaults = [w for w in e.req("GET", f"/spaces/{e.space}/workflows")["workflows"] if w["is_default"]]
    assert [(w["id"], w["project_ids"]) for w in defaults] == [(first["id"], [project])]
    with e.h.ctx.session() as s:
        assert s.get(tm.TeamWorkflow, "twf_dup") is None


def test_project_switch_mapping_and_edit_mapping() -> None:
    e = Env()
    wf = e.workflow([{"status_key": "in_progress"}], name="Lean")
    project = e.project()
    on_review = e.issue(project_id=project, status="in_review")
    e.issue(project_id=project, status="todo")
    plan = e.use(project, wf["id"], dry_run=True)["plan"]
    assert plan["required"] == [{"status_key": "in_review", "issue_count": 1, "suggested_status_key": "in_progress"}]
    assert plan["unchanged"] == [{"status_key": "todo", "issue_count": 1}] and plan["total_issues"] == 2
    with e.h.ctx.session() as s:
        assert s.get(tm.TeamProject, project).workflow_id is None  # 预演不落库
    r = e.call("POST", f"/projects/{project}/workflow", json={"workflow_id": wf["id"]})
    assert r.status_code == 409 and r.json()["code"] == "workflow_status_mapping_required"
    assert r.json()["data"]["plan"]["required"][0]["status_key"] == "in_review"
    # 普通成员不能切；项目负责人（成员）可以
    assert e.call("POST", f"/projects/{project}/workflow", json={"workflow_id": None}, user=e.bob).status_code == 403
    out = e.use(project, wf["id"], status_mapping={"in_review": "in_progress"})
    assert out["updated_issues"] == 1 and out["project"]["workflow_id"] == wf["id"]
    assert e.req("GET", f"/issues/{on_review['id']}")["status"] == "in_progress"
    assert e.runs_of(on_review["id"]) == []
    # 命名工作流拒绝它没列的状态（同一事务内，任务不变）
    r = e.call("PATCH", f"/issues/{on_review['id']}", json={"status": "in_review"})
    assert r.status_code == 400 and r.json()["code"] == "status_not_in_workflow"
    assert r.json()["data"]["allowed_statuses"] == ["todo", "in_progress", "done", "cancelled"]
    assert e.req("GET", f"/issues/{on_review['id']}")["status"] == "in_progress"
    assert e.call("POST", f"/spaces/{e.space}/issues",
                  json={"title": "x", "project_id": project, "status": "in_review"}).status_code == 400
    # 移进项目：状态不在工作流里换成同分类第一列
    loose = e.issue(status="in_review")
    assert e.patch(loose["id"], project_id=project)["status"] == "in_progress"
    # 编辑工作流去掉一列：要映射；dry_run 不落库
    lead_project = e.project(lead_type="member", lead_id=e.bob["id"])
    assert e.req("POST", f"/projects/{lead_project}/workflow", user=e.bob,
                 json={"workflow_id": wf["id"]})["project"]["workflow_id"] == wf["id"]
    edit = {"steps": [{"status_key": "todo"}]}
    plan = e.req("PATCH", f"/workflows/{wf['id']}", json={**edit, "dry_run": True})["plan"]
    assert plan["required"][0]["status_key"] == "in_progress" and plan["required"][0]["issue_count"] == 2
    r = e.call("PATCH", f"/workflows/{wf['id']}", json=edit)
    assert r.json()["code"] == "workflow_status_mapping_required"
    saved = e.req("PATCH", f"/workflows/{wf['id']}", json={**edit, "status_mapping": {"in_progress": "todo"}})
    assert [s["status_key"] for s in saved["steps"]] == ["todo", "done", "cancelled"]
    assert e.req("GET", f"/issues/{on_review['id']}")["status"] == "todo"
    # 切回 Default：都收
    assert e.use(project, None)["updated_issues"] == 0


@pytest.mark.parametrize("previous_status", ["queued", "deferred"])
def test_handoff_assigns_and_runs(previous_status: str) -> None:
    e = Env()
    builder, reviewer = e.employee("Builder"), e.employee("Sentinel")
    wf = e.workflow([
        {"status_key": "todo", "handler": {"type": "employee", "id": builder}, "instructions": "Build it"},
        {"status_key": "in_review", "handler": {"type": "employee", "id": reviewer}, "instructions": "Review it",
         "next_status_key": "done", "back_status_key": "todo"},
        {"status_key": "blocked", "handler": {"type": "project_lead"}},
    ], name="Delivery")
    project = e.project(lead_type="member", lead_id=e.bob["id"])
    e.use(project, wf["id"])
    # 新建、无负责人、初始列有交接：立即交给处理人并入队
    created = e.issue(project_id=project)
    assert (created["assignee_type"], created["assignee_id"]) == ("employee", builder)
    assert created["trigger_outcomes"][0]["status"] == "queued"
    (run,) = e.runs_of(created["id"])
    assert (run.employee_id, run.workflow_step) == (builder, "todo")
    # 给了负责人就照用户的
    manual = e.issue(project_id=project, assignee_type="member", assignee_id=e.carol["id"])
    assert manual["assignee_id"] == e.carol["id"]
    with e.h.ctx.session() as session:
        session.get(tm.TeamRun, run.id).status = previous_status
    # 交接预览
    preview = e.req("GET", f"/issues/{created['id']}/workflow-handoff?status=in_review")
    assert preview["handoff"] and (preview["handler_type"], preview["handler_id"]) == ("employee", reviewer)
    assert [r["run_id"] for r in preview["previous_runs"]] == [run.id]
    assert 'You are handling the "In Review" step' in preview["brief"] and "> Review it" in preview["brief"]
    assert e.req("GET", f"/issues/{created['id']}/workflow-handoff?status=done")["handoff"] is False
    # 触发预览也按交接算
    trig = e.req("POST", f"/spaces/{e.space}/issues/trigger-preview",
                 json={"issue_ids": [created["id"]], "status": "in_review"})
    assert trig["triggers"] == [{"issue_id": created["id"], "employee_id": reviewer, "source": "assign"}]
    # 进入有交接的步骤：改负责人、入队、停上一位
    moved = e.patch(created["id"], status="in_review", stop_previous_assignee_runs=True)
    assert (moved["assignee_type"], moved["assignee_id"]) == ("employee", reviewer)
    runs = {r.employee_id: r for r in e.runs_of(created["id"])}
    assert runs[builder].status == "cancelled"
    assert (runs[reviewer].status, runs[reviewer].trigger_source, runs[reviewer].workflow_step) == \
        ("queued", "assign", "in_review")
    with e.h.ctx.session() as s:
        acts = [a.details_json for a in s.scalars(select(tm.TeamActivity).where(
            tm.TeamActivity.issue_id == created["id"], tm.TeamActivity.action == "workflow_handoff"))]
    assert acts == [{"workflow": "Delivery", "status": "in_review", "to_type": "employee", "to_id": reviewer,
                     "run": True}]
    # 项目负责人是成员：只改负责人，不起运行
    blocked = e.patch(created["id"], status="blocked")
    assert (blocked["assignee_type"], blocked["assignee_id"]) == ("member", e.bob["id"])
    assert len(e.runs_of(created["id"])) == 2
    # 显式给负责人的写入不交接
    kept = e.patch(created["id"], status="in_review", assignee_type="member", assignee_id=e.carol["id"])
    assert kept["assignee_id"] == e.carol["id"]
    # 处理人已是负责人再次进入该步骤也起运行（交接算新分配）
    e.patch(created["id"], status="todo", assignee_type="employee", assignee_id=reviewer)
    with e.h.ctx.session() as s:
        e.h.ctx.services["runs"].cancel_for(s, issue_id=created["id"])
    again = e.patch(created["id"], status="in_review")
    assert again["assignee_id"] == reviewer and again["trigger_outcomes"][0]["status"] == "queued"
    assert e.runs_of(created["id"])[-1].status == "queued"


def test_handoff_to_the_same_squad_queues_the_next_step() -> None:
    e = Env()
    leader = e.employee("Lead")
    squad = e.req("POST", f"/spaces/{e.space}/squads", json={"name": "QA", "leader_id": leader})
    handler = {"type": "squad", "id": squad["id"]}
    wf = e.workflow([{"status_key": "todo", "handler": handler, "instructions": "Build"},
                     {"status_key": "in_review", "handler": handler, "instructions": "Review"}])
    project = e.project()
    e.use(project, wf["id"])
    issue = e.issue(project_id=project)
    assert (issue["assignee_type"], issue["assignee_id"]) == ("squad", squad["id"])
    moved = e.patch(issue["id"], status="in_review")
    assert moved["trigger_outcomes"][0]["status"] == "queued"
    runs = e.runs_of(issue["id"])
    assert [(run.employee_id, run.squad_id, run.is_leader, run.workflow_step) for run in runs] == [
        (leader, squad["id"], True, "todo"), (leader, squad["id"], True, "in_review"),
    ]
    with e.h.ctx.session() as s:
        prompt = e.h.ctx.services["prompts"].build(s, s.get(tm.TeamRun, runs[1].id))["prompt"]
    assert 'You are handling the "In Review" step' in prompt and "> Review" in prompt


def test_employee_run_step_moved_and_turn_block() -> None:
    e = Env()
    builder, reviewer = e.employee("Builder"), e.employee("Sentinel")
    wf = e.workflow([
        {"status_key": "in_progress", "handler": {"type": "employee", "id": builder}, "instructions": "Build it"},
        {"status_key": "in_review", "handler": {"type": "employee", "id": reviewer}, "back_status_key": "in_progress"},
    ], name="Delivery")
    project = e.project()
    e.use(project, wf["id"])
    issue = e.issue(project_id=project, assignee_type="employee", assignee_id=builder)
    (run,) = e.runs_of(issue["id"])
    assert run.workflow_step == "todo"
    # 每轮说明：负责人版
    with e.h.ctx.session() as s:
        prompt = e.h.ctx.services["prompts"].build(s, s.get(tm.TeamRun, run.id))["prompt"]
    assert "[Project workflow]\nThis project's workflow — Delivery (Proj)" in prompt
    # Multica #9546：Todo 没有处理人，负责人一直做到下一个交接步骤（In Progress，交给 Builder）
    assert 'Its "Todo" step has no handler, so the work the issue asks for is yours until it reaches the "In Progress" step — hands off to Builder.' in prompt
    assert "never `in_review`" not in prompt
    assert 'call_tool(name=\\"issue_status\\"' in prompt or 'call_tool(name="issue_status"' in prompt
    # 上游 MUL-8145：不再解释「这个工作流没有 blocked 状态」，直接说该按哪条动作走
    assert "Can't proceed  → comment why and leave the status as it is" in prompt
    assert "Your moves:" in prompt and "The system does not advance the status" in prompt
    # 运行自己推进：步骤跟着走，之后还能继续改
    e.emp_status(issue["id"], builder, run.id, "in_progress")
    with e.h.ctx.session() as s:
        assert s.get(tm.TeamRun, run.id).workflow_step == "in_progress"
    # 别人移走后，这次运行再改状态 → 409，任务不变
    e.patch(issue["id"], status="todo", assignee_type="employee", assignee_id=builder)
    with e.h.ctx.session() as s:
        prompt = e.h.ctx.services["prompts"].build(s, s.get(tm.TeamRun, run.id))["prompt"]
    workflow = prompt.split("[Project workflow]", 1)[1]
    assert 'remains bound to "In Progress" (in_progress)' in workflow
    assert f'{issue["identifier"]} is now at "Todo" (todo) (last moved by Alice)' in workflow
    assert "Leave the issue at its current status" in workflow and "Your moves:" not in workflow
    try:
        e.emp_status(issue["id"], builder, run.id, "in_review")
        raise AssertionError("expected workflow_step_moved")
    except Exception as error:  # noqa: BLE001
        assert getattr(error, "code", "") == "workflow_step_moved", error
        assert "Alice moved it to" in str(error) and error.data == {"step": "in_progress", "current_status": "todo"}
    assert e.req("GET", f"/issues/{issue['id']}")["status"] == "todo"
    # 旁观者版（不是负责人的运行）
    with e.h.ctx.session() as s:
        other = e.h.ctx.services["runs"].enqueue(s, employee_id=reviewer, trigger_source="mention",
                                                 issue_id=issue["id"])
    with e.h.ctx.session() as s:
        prompt = e.h.ctx.services["prompts"].build(s, s.get(tm.TeamRun, other["run_id"]))["prompt"]
    assert "is assigned to Builder. You are not its assignee" in prompt
    # 不在项目里 / Default 无交接：不追加
    loose = e.issue(assignee_type="employee", assignee_id=builder)
    (loose_run,) = e.runs_of(loose["id"])
    with e.h.ctx.session() as s:
        assert "[Project workflow]" not in e.h.ctx.services["prompts"].build(s, s.get(tm.TeamRun, loose_run.id))["prompt"]


def test_workflow_prompt_drops_builtin_status_rules() -> None:
    """MUL-8145：有 ``[Project workflow]`` 块时，brief 不再教内置状态（工作流可能不含那两个 key），状态命令也不列 key。

    判据 ``has_project_workflow`` 必须和 ``turn_block`` 渲染的条件完全一致：块在，内置规则整段让位；块不在，一切照旧。
    """
    from awb_cp.team.workflows import has_project_workflow

    e = Env()
    builder = e.employee("Builder")
    # 工作流不含 in_progress / in_review：照内置规则写就会被 check_status 拒掉
    wf = e.workflow([{"status_key": "qa", "new_status": {"name": "QA", "category": "started"}}], name="Review only")
    project = e.project()
    e.use(project, wf["id"])
    issue = e.issue(project_id=project, status="todo", assignee_type="employee", assignee_id=builder)
    (run,) = e.runs_of(issue["id"])

    with e.h.ctx.session() as s:
        runner = s.get(tm.TeamRun, run.id)
        assert has_project_workflow(s, runner) is True
        built = e.h.ctx.services["prompts"].build(s, runner)
    brief, prompt = built["brief"], built["prompt"]
    assert "[Project workflow]" in prompt
    # 内置状态规则整段让位
    for gone in ("set `in_progress` FIRST", "awaits acceptance → `in_review`", "a dispatch turn leaves the parent `in_progress`",
                 "5. Before exiting, confirm the status still matches where things actually stand."):
        assert gone not in brief, gone
    # 换成工作流口径的契约段
    assert "**Issue status — this issue follows its project workflow**" in brief
    assert "Move this issue only with its commands." in brief
    assert "3. Complete the task within your Agent Identity boundaries" in brief
    # 状态命令不再列任何 key（内置和自定义都不列）
    assert "(todo / in_progress / in_review / done / blocked / backlog / cancelled)" not in brief
    assert "Available statuses by lifecycle category" not in brief
    assert "This issue's statuses and commands are in `[Project workflow]`" in brief
    assert brief.count("**Issue status") == 1
    # 提问型回合不写状态的默认还在
    assert "questions, discussion, and acknowledgements never touch status" in brief

    # 同一团队空间里没有工作流的任务：内置规则与 key 列表照旧
    loose = e.issue(assignee_type="employee", assignee_id=builder)
    (loose_run,) = e.runs_of(loose["id"])
    with e.h.ctx.session() as s:
        assert has_project_workflow(s, s.get(tm.TeamRun, loose_run.id)) is False
        plain = e.h.ctx.services["prompts"].build(s, s.get(tm.TeamRun, loose_run.id))["brief"]
    assert "set `in_progress` FIRST" in plain and "awaits acceptance → `in_review`" in plain
    # 这个空间有自定义状态 qa，所以落回「按分类列内置 + 自定义」，而不是那行清单
    assert "Available statuses by lifecycle category" in plain and "`qa` (QA)" in plain
    assert "This issue's statuses and commands are in `[Project workflow]`" not in plain
    assert "follows its project workflow" not in plain


def test_workflow_prompt_gate_matches_turn_block() -> None:
    """判据与渲染块同生共死：Default 且全程不交接 → 既没有块，也不改 brief；只要出了一次交接就两者都有。"""
    from awb_cp.team.workflows import has_project_workflow, turn_block

    e = Env()
    emp = e.employee("Sentinel")
    emp2 = e.employee("Other")
    # 两个项目各自一份工作流状态，互不影响：plain 用 Default（无交接），handed 用带交接的命名工作流
    plain_project, handoff_project = e.project(), e.project(title="Handoff")
    plain = e.issue(project_id=plain_project, assignee_type="employee", assignee_id=emp)
    handoff = e.workflow([{"status_key": "in_review", "handler": {"type": "employee", "id": emp2}}], name="Handoff")
    e.use(handoff_project, handoff["id"])
    handed = e.issue(project_id=handoff_project, assignee_type="employee", assignee_id=emp)

    with e.h.ctx.session() as s:
        for issue, want in ((plain, False), (handed, True)):
            runner = s.get(tm.TeamRun, e.runs_of(issue["id"])[0].id)
            assert has_project_workflow(s, runner) is want, issue["id"]
            # 判据与渲染块必须一致
            assert want is (turn_block(s, runner) is not None), issue["id"]


def test_brief_preview() -> None:
    e = Env()
    emp = e.employee("Sentinel")
    wf = e.workflow([{"status_key": "in_review"}], name="Flow")
    project = e.project()
    out = e.req("POST", f"/workflows/{wf['id']}/brief", json={
        "status_key": "in_review", "handler": {"type": "employee", "id": emp}, "instructions": "Check\nthe tests",
        "project_id": project})
    text = out["brief"]
    assert text.startswith("This project's workflow — Flow (Proj)\n")
    assert "> Check\n> the tests\n" in text and "- `in_review` In Review — hands off to Sentinel   ← current" in text
    assert e.call("POST", f"/workflows/{wf['id']}/brief", json={"status_key": "qa"}).status_code == 400


def test_handlerless_steps_brief_one_span_to_the_next_handoff() -> None:
    """Multica #9546（MUL-8231）：连续没有处理人的步骤是负责人的一段工作，经过 in_progress、做到下一个交接步骤为止；
    一路到交付态（in_review）时 done 留给人。预览接口和执行时的说明同一个函数。"""
    e = Env()
    emp = e.employee("Eve")
    span = e.workflow([{"status_key": "in_progress"},
                       {"status_key": "in_review", "handler": {"type": "employee", "id": emp}}], name="Span")

    def preview(workflow: dict, key: str) -> str:
        return e.req("POST", f"/workflows/{workflow['id']}/brief", json={"status_key": key})["brief"]

    text = preview(span, "todo")
    assert ('is yours until it reaches the "In Review" step — hands off to Eve.\n') in text
    assert 'Starting work  → `call_tool(name="issue_status", args={' in text and '"status": "in_progress"})`\n' in text
    assert '"status": "in_review"})` — hands off to Eve\n' in text
    assert "Steps without a handler hand nothing off and start no run: finish all of the issue's work" in text
    stop = e.workflow([{"status_key": "in_progress"}, {"status_key": "in_review"}], name="Stop")
    text = preview(stop, "todo")
    assert "to finish.\n" in text and '"status": "in_review"})`\n' in text and "hands off" not in text.split("Your moves")[1]
    text = preview(stop, "in_review")
    assert "to finish.\n" in text and "Starting work" not in text
    assert "Step done      → leave the issue at `in_review`; `done` is set by a human\n" in text


def test_column_handoff_saves_on_workflow_or_project_copy() -> None:
    """照 Multica SetIssueWorkflowHandoff：看板列头改一列的交接；共用的命名工作流可只改给一个项目（复制一份）。"""
    e = Env()
    emp = e.employee("Sentinel")
    wf = e.workflow([{"status_key": "in_progress"}, {"status_key": "in_review"}], name="Flow")
    a, b = e.project(title="Alpha"), e.project(title="Beta")
    e.use(a, wf["id"])
    e.use(b, wf["id"])
    body = {"handler": {"type": "employee", "id": emp}, "instructions": "Review it"}
    saved = e.req("PUT", f"/workflows/{wf['id']}/handoffs/in_review", json=body)
    step = next(s for s in saved["steps"] if s["status_key"] == "in_review")
    assert step["handler"] == {"type": "employee", "id": emp} and step["instructions"] == "Review it"
    assert sorted(saved["project_ids"]) == sorted([a, b])
    # 只用于 Beta：原工作流不动，Beta 改用「Flow (Beta)」
    copy = e.req("PUT", f"/workflows/{wf['id']}/handoffs/in_progress",
                 json={"handler": {"type": "project_lead"}, "copy_for_project_id": b})
    assert copy["name"] == "Flow (Beta)" and copy["project_ids"] == [b] and copy["id"] != wf["id"]
    assert next(s for s in copy["steps"] if s["status_key"] == "in_progress")["handler"] == {"type": "project_lead"}
    original = e.req("GET", f"/workflows/{wf['id']}")
    assert original["project_ids"] == [a]
    assert next(s for s in original["steps"] if s["status_key"] == "in_progress")["handler"] == {"type": "none"}
    # 再复制一次重名就编号；项目没用这个工作流 → 409；Default 不能复制；不交接的列 → 400；成员 → 403
    e.use(b, wf["id"])
    again = e.req("PUT", f"/workflows/{wf['id']}/handoffs/in_progress",
                  json={"handler": {"type": "none"}, "copy_for_project_id": b})
    assert again["name"] == "Flow (Beta 2)"
    assert e.call("PUT", f"/workflows/{wf['id']}/handoffs/in_progress",
                  json={"handler": {"type": "none"}, "copy_for_project_id": b}).status_code == 409
    default = next(w for w in e.req("GET", f"/spaces/{e.space}/workflows")["workflows"] if w["is_default"])
    assert e.call("PUT", f"/workflows/{default['id']}/handoffs/todo",
                  json={"handler": {"type": "none"}, "copy_for_project_id": b}).status_code == 400
    assert e.call("PUT", f"/workflows/{wf['id']}/handoffs/done", json=body).status_code == 400
    assert e.call("PUT", f"/workflows/{wf['id']}/handoffs/in_review", e.bob, json=body).status_code == 403
    # Default 也能直接改一列
    out = e.req("PUT", f"/workflows/{default['id']}/handoffs/todo", json={"handler": {"type": "project_lead"}})
    assert next(s for s in out["steps"] if s["status_key"] == "todo")["handler"] == {"type": "project_lead"}


def test_input_validation_and_archive_cleanup_and_remap_unblock() -> None:
    e = Env()
    base = f"/spaces/{e.space}/statuses"
    ids = [s["id"] for s in e.req("GET", base) if s["category"] == "started"]
    for bad in ([], [1], [ids[0], ids[0]], "x", [[ids[0]]]):
        r = e.call("PATCH", f"{base}/reorder", json={"category": "started", "ids": bad})
        assert r.status_code == 400, (bad, r.text)
    wf = e.workflow([{"status_key": "in_progress"}], name="Lean")
    project = e.project()
    assert e.call("POST", f"/projects/{project}/workflow", json={"workflow_id": ["x"]}).status_code == 400
    assert e.call("POST", f"/workflows/{wf['id']}/brief",
                  json={"status_key": "in_progress", "project_id": {"a": 1}}).status_code == 400

    # 归档状态：Default 里别的步骤不再指向它
    qa = e.req("POST", base, json={"name": "QA", "category": "started", "color": "#AABBCC"})
    with e.h.ctx.session() as s:
        default = s.scalar(select(tm.TeamWorkflow).where(tm.TeamWorkflow.space_id == e.space,
                                                         tm.TeamWorkflow.is_default.is_(True)))
        default.steps_json = [{**st, "next_status_key": "qa"} if st["status_key"] == "todo" else st
                              for st in default.steps_json] + [{"status_key": "qa", "handler": {"type": "none"}}]
    e.req("DELETE", f"/statuses/{qa['id']}")
    with e.h.ctx.session() as s:
        default = s.scalar(select(tm.TeamWorkflow).where(tm.TeamWorkflow.space_id == e.space,
                                                         tm.TeamWorkflow.is_default.is_(True)))
        assert all(st.get("next_status_key") != "qa" and st["status_key"] != "qa" for st in default.steps_json)

    # 管理性移动到非 blocked 的状态：unblock 一并清掉
    issue = e.issue(project_id=project, status="blocked")
    e.patch(issue["id"], unblock={"owner_type": "member", "owner_id": e.bob["id"], "ask": "批预算"})
    out = e.use(project, wf["id"], status_mapping={"blocked": "in_progress"})
    assert out["updated_issues"] == 1
    moved = e.req("GET", f"/issues/{issue['id']}")
    assert moved["status"] == "in_progress" and moved["unblock"] is None


def _default_keys(e: Env) -> list[str]:
    default = next(w for w in e.req("GET", f"/spaces/{e.space}/workflows")["workflows"] if w["is_default"])
    return [s["status_key"] for s in default["steps"]]


def test_status_from_settings_joins_default_but_workflow_editor_status_does_not() -> None:
    """设置里新建的状态进已存的 Default；工作流编辑器里新建的不进（照上游 AddToDefault）。"""
    e = Env()
    e.req("GET", f"/spaces/{e.space}/workflows")  # 存下 Default
    parked = e.req("POST", f"/spaces/{e.space}/statuses", json={"name": "Parked", "category": "unstarted",
                                                                  "color": "#123456"})
    assert parked["key"] in _default_keys(e)
    assert e.issue(status=parked["key"])["status"] == parked["key"]  # 没项目的任务能用
    e.workflow([{"new_status": {"name": "Only here"}}], name="Named")
    assert "only_here" not in _default_keys(e)


def test_default_limits_statuses_in_and_outside_projects_but_keeps_current_status() -> None:
    e = Env()
    e.req("GET", f"/spaces/{e.space}/workflows")
    wf = e.workflow([{"status_key": "in_progress"}, {"new_status": {"name": "Shipping"}}], name="Ship")
    shipping = next(s["status_key"] for s in wf["steps"] if s["status_key"] not in ("todo", "done", "cancelled", "in_progress"))
    assert shipping not in _default_keys(e)
    # 没项目的任务、用 Default 的项目都只收 Default 的状态
    r = e.call("POST", f"/spaces/{e.space}/issues", json={"title": "T", "status": shipping})
    assert r.status_code == 400 and r.json()["code"] == "status_not_in_workflow"
    assert e.issue(status="in_progress")["status"] == "in_progress"
    plain = e.project()
    assert e.call("POST", f"/spaces/{e.space}/issues", json={"title": "T", "project_id": plain,
                                                             "status": shipping}).status_code == 400
    # 已在 Shipping 的任务移出命名工作流项目后，只改标题照常保存（保持当前状态不被拒）
    ship_proj = e.project(title="Shipper")
    e.use(ship_proj, wf["id"])
    kept = e.issue(project_id=ship_proj, status=shipping)
    moved = e.req("PATCH", f"/issues/{kept['id']}", json={"project_id": None})
    assert moved["project_id"] is None and moved["status"] == shipping
    e.patch(kept["id"], title="renamed", status=shipping)
    assert e.call("PATCH", f"/issues/{kept['id']}", json={"status": "todo"}).status_code == 200
    r = e.call("PATCH", f"/issues/{kept['id']}", json={"status": shipping})
    assert (r.status_code, r.json()["code"]) == (400, "status_not_in_workflow")


def test_unstored_default_does_not_limit() -> None:
    """没存过 Default 的空间（从没用过工作流）不限制状态。"""
    e = Env()
    created = e.req("POST", f"/spaces/{e.space}/statuses", json={"name": "Early", "category": "started",
                                                                  "color": "#123456"})
    with e.h.ctx.session() as s:
        assert s.scalar(select(tm.TeamWorkflow).where(tm.TeamWorkflow.space_id == e.space)) is None
    assert e.issue(status=created["key"])["status"] == created["key"]


def test_workflow_owner_permissions() -> None:
    e = Env()
    e.req("GET", f"/spaces/{e.space}/workflows")
    mine = e.req("POST", f"/spaces/{e.space}/workflows", user=e.bob,
                 json={"name": "Bobs", "steps": [{"status_key": "in_progress"}]})
    assert mine["owner_id"] == e.bob["id"]
    wf = f"/workflows/{mine['id']}"
    # 其他成员读得到、改不了、删不了、改不了交接
    assert e.call("GET", wf, user=e.carol).status_code == 200
    r = e.call("PATCH", wf, user=e.carol, json={"name": "Taken"})
    assert r.status_code == 403 and r.json()["code"] == "workflow_owner_required"
    r = e.call("PUT", f"{wf}/handoffs/in_progress", user=e.carol, json={"handler": {"type": "none"}})
    assert r.status_code == 403 and r.json()["code"] == "workflow_owner_required"
    assert e.call("DELETE", wf, user=e.carol).status_code == 403
    # owner 能改、能删；空间 owner 也能改别人的
    assert e.call("PATCH", wf, user=e.bob, json={"name": "Bobs v2"}).status_code == 200
    assert e.call("PUT", f"{wf}/handoffs/in_progress", user=e.bob,
                  json={"handler": {"type": "none"}}).status_code == 200
    assert e.call("PATCH", wf, json={"name": "Alice fixed"}).status_code == 200
    assert e.call("DELETE", wf, user=e.bob).status_code == 200
    # Default 没有 owner：成员不能改，owner/admin 能改
    default = next(w for w in e.req("GET", f"/spaces/{e.space}/workflows")["workflows"] if w["is_default"])
    assert default["owner_id"] is None
    r = e.call("PATCH", f"/workflows/{default['id']}", user=e.bob, json={"description": "x"})
    assert r.status_code == 403 and r.json()["code"] == "team_admin_required"
    assert e.call("PATCH", f"/workflows/{default['id']}", json={"description": "x"}).status_code == 200


def test_member_copy_for_project_needs_project_management() -> None:
    e = Env()
    e.req("GET", f"/spaces/{e.space}/workflows")
    mine = e.req("POST", f"/spaces/{e.space}/workflows", user=e.bob,
                 json={"name": "Bobs flow", "steps": [{"status_key": "in_progress"}]})
    project = e.project(title="Bob's")
    e.req("POST", f"/projects/{project}/workflow", user=e.alice, json={"workflow_id": mine["id"]})
    body = {"handler": {"type": "none"}, "copy_for_project_id": project}
    # bob 是 owner 但不是这个项目的负责人 → 不能为它复制
    assert e.call("PUT", f"/workflows/{mine['id']}/handoffs/in_progress", user=e.bob,
                  json=body).status_code == 403
    with e.h.ctx.session() as s:
        row = s.get(tm.TeamProject, project)
        row.lead_type, row.lead_id = "member", e.bob["id"]
    copy = e.req("PUT", f"/workflows/{mine['id']}/handoffs/in_progress", user=e.bob, json=body)
    assert copy["owner_id"] == e.bob["id"] and copy["project_ids"] == [project]
    # 成员用已有状态名建工作流是复用，允许；建新状态名被拒，状态列表不增
    e.req("POST", f"/spaces/{e.space}/statuses", json={"name": "Shared QA", "category": "started"})
    reuse = e.req("POST", f"/spaces/{e.space}/workflows", user=e.bob,
                  json={"name": "Bobs reuse", "steps": [{"new_status": {"name": "shared qa"}}]})
    assert reuse["owner_id"] == e.bob["id"]
    denied = e.call("POST", f"/spaces/{e.space}/workflows", user=e.bob,
                    json={"name": "Bobs new", "steps": [{"new_status": {"name": "Brand new QA"}}]})
    assert denied.status_code == 403 and denied.json()["code"] == "status_create_forbidden"
    assert "Brand new QA" not in [x["name"] for x in e.req("GET", f"/spaces/{e.space}/statuses")]


def test_owner_column_upgrade_backfills_earliest_admin() -> None:
    """旧库没有 owner_id：补列后，存量命名工作流归到空间最早的 owner / admin；Default 为空。"""
    from sqlalchemy import text

    e = Env()
    default_id = e.req("GET", f"/spaces/{e.space}/workflows")["workflows"][0]["id"]
    wf = e.workflow([{"status_key": "in_progress"}], name="Old")
    with e.h.store.engine.begin() as conn:
        conn.execute(text("ALTER TABLE team_workflows DROP COLUMN owner_id"))
    e.h.store._init_schema()
    with e.h.store.engine.connect() as conn:
        owners = dict(conn.execute(text("SELECT id, owner_id FROM team_workflows")).all())
    assert owners[wf["id"]] == e.alice["id"]
    assert owners[default_id] is None
