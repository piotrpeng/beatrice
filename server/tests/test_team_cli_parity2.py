"""Team 工具对齐 Multica CLI 第二批：工作流、Solo 里的唤醒 / 视图 / 目标、按次重跑、同名任务、本地 Skill 包。"""

from __future__ import annotations

import base64
import io
import zipfile
from typing import Any

from awb_cp.team import models as tm
from test_team_cli_parity import Env


def http(e: Env, method: str, path: str, user: dict | None = None, body: Any = None) -> Any:
    r = e.h.client.request(method, f"/team/v1{path}", json=body, headers=(user or e.alice)["headers"])
    assert r.status_code == 200, r.text
    return r.json()["result"]


def code(r: Any) -> tuple[int, str]:
    return r.status_code, r.json().get("code")


def test_workflow_tools_create_handoff_switch_project_and_delete() -> None:
    e = Env()
    token = e.solo_token()
    project = http(e, "POST", f"/spaces/{e.space}/projects", body={"title": "P"})
    issue = e.issue(project_id=project["id"], status="backlog")
    assert [w["name"] for w in e.ok(token, "workflow_list")["workflows"]][0] == "Default"
    made = e.ok(token, "workflow_create", {"name": "Dev", "steps": [
        {"status_key": "todo"},
        {"status_key": "in_progress", "handler": "Eve", "instructions": "build it"},
        {"status_key": "in_review"}, {"status_key": "done"}]})
    step = {s["status_key"]: s for s in made["steps"]}
    assert step["in_progress"]["handler"] == {"type": "employee", "id": e.emp} and made["owner_id"] == e.alice["id"]
    assert e.ok(token, "workflow_get", {"workflow": "dev"})["id"] == made["id"]
    after = e.ok(token, "workflow_handoff_set", {"workflow": "Dev", "status_key": "in_review", "handler": "alice"})
    step = {s["status_key"]: s for s in after["steps"]}
    assert step["in_review"]["handler"] == {"type": "member", "id": e.alice["id"]}
    assert step["in_progress"]["handler"]["id"] == e.emp and step["in_progress"]["instructions"] == "build it"
    # 不写的字段保持不变：只改说明
    again = e.ok(token, "workflow_handoff_set", {"workflow": "Dev", "status_key": "in_progress", "instructions": "v2"})
    step = {s["status_key"]: s for s in again["steps"]}
    assert step["in_progress"]["handler"]["id"] == e.emp and step["in_progress"]["instructions"] == "v2"
    assert e.call(token, "workflow_handoff_set", {"workflow": "Dev", "status_key": "in_progress",
                                                  "handler": "nobody-here"}).status_code == 400
    plan = e.ok(token, "project_workflow_set", {"project": "P", "workflow": "Dev", "dry_run": True})
    assert [r["status_key"] for r in plan["plan"]["required"]] == ["backlog"]
    assert http(e, "GET", f"/issues/{issue['id']}")["status"] == "backlog"
    assert code(e.call(token, "project_workflow_set", {"project": "P", "workflow": "Dev"})) == \
        (409, "workflow_status_mapping_required")
    done = e.ok(token, "project_workflow_set", {"project": "P", "workflow": "Dev", "status_mapping": {"backlog": "todo"}})
    assert done["updated_issues"] == 1 and http(e, "GET", f"/issues/{issue['id']}")["status"] == "todo"
    assert e.ok(token, "project_workflow_get", {"project": "P"})["workflow"]["id"] == made["id"]
    assert code(e.call(token, "workflow_delete", {"workflow": "Dev"})) == (409, "workflow_in_use")
    e.ok(token, "project_workflow_set", {"project": "P", "workflow": "default"})
    assert e.ok(token, "project_workflow_get", {"project": "P"})["workflow"]["is_default"] is True
    assert e.ok(token, "workflow_delete", {"workflow": made["id"]}) == {"deleted": True}


def test_workflow_tools_pick_squads_and_set_custom_status_icons() -> None:
    e = Env()
    alice = e.solo_token()
    bob = e.solo_token(e.bob)
    squad = http(e, "POST", f"/spaces/{e.space}/squads", body={"name": "Support", "leader_id": e.emp})
    wf = e.ok(alice, "workflow_create", {"name": "Review", "steps": [
        {"new_status": {"name": "QA", "icon": "half"}, "handler": "Support"},
    ]})
    qa = next(row for row in http(e, "GET", f"/spaces/{e.space}/statuses") if row["key"] == "qa")
    assert qa["icon"] == "half"
    assert next(row["handler"] for row in wf["steps"] if row["status_key"] == "qa") == {
        "type": "squad", "id": squad["id"],
    }
    args = {"status_key": "qa", "icon": "check"}
    assert code(e.call(bob, "workflow_status_set_icon", args)) == (403, "team_admin_required")
    assert e.ok(alice, "workflow_status_set_icon", args)["icon"] == "check"
    assert e.ok(alice, "workflow_status_set_icon", {**args, "icon": ""})["icon"] == ""


def test_issue_status_tools_share_the_desktop_catalog_and_archive_guards() -> None:
    e = Env()
    token = e.solo_token()
    assert {"issue_status_list", "issue_status_get", "issue_status_create", "issue_status_update",
            "issue_status_archive"} <= {tool["name"] for tool in e.list_tools(token, "workflow")["tools"]}
    e.ok(token, "workflow_get", {"workflow": "default"})
    attributes = {"name": "QA Review", "category": "started", "color": "#ABCDEF", "icon": "three_quarters"}
    made = e.ok(token, "issue_status_create", {**attributes, "key": "qa_review_gate"})
    assert (made["key"], made["color"], made["icon"], made["space_id"]) == (
        "qa_review_gate", "#abcdef", "three_quarters", e.space,
    )
    assert made["created_at"] and made["updated_at"]
    for ref in (made["id"], " QA_REVIEW_GATE ", "qa REVIEW"):
        assert e.ok(token, "issue_status_get", {"status": ref}) == made
    assert made["key"] in {step["status_key"] for step in
                          e.ok(token, "workflow_get", {"workflow": "default"})["steps"]}

    update = {"status": made["key"], "name": "QA Check", "description": "Review the output",
              "icon": "", "position": -6}
    saved = e.ok(token, "issue_status_update", update)
    assert (saved["name"], saved["description"], saved["icon"], saved["position"], saved["color"]) == (
        "QA Check", "Review the output", "", -6.0, "#abcdef",
    )
    path = f"/spaces/{e.space}/statuses"
    listed = e.ok(token, "issue_status_list")["statuses"]
    assert listed == http(e, "GET", path)
    assert [s["key"] for s in listed] == [s["key"] for s in e.ok(token, "space_get")["statuses"]]
    order = {status["key"]: index for index, status in enumerate(listed)}
    assert order["todo"] < order[made["key"]] < order["in_progress"]
    e.fail(token, "issue_status_update", {"status": made["id"], "position": 10 ** 400},
           400, "team_status_invalid")
    e.fail(token, "issue_status_update", {"status": made["id"]}, 400, "INVALID_ARGS")
    e.fail(token, "issue_status_update", {"status": made["id"], "category": "done"}, 400, "INVALID_ARGS")
    e.fail(token, "issue_status_archive", {"status": "todo"}, 403, "team_status_builtin")
    e.fail(token, "issue_status_create", {**attributes, "color": "   "}, 400, "INVALID_ARGS")

    issue = e.issue(status=made["key"])
    e.fail(token, "issue_status_archive", {"status": "QA Check"}, 409, "issue_status_in_use")
    http(e, "PATCH", f"/issues/{issue['id']}", body={"status": "todo"})
    flow = e.ok(token, "workflow_create", {"name": "Review flow", "steps": [{"status_key": made["key"]}]})
    e.fail(token, "issue_status_archive", {"status": made["id"]}, 409, "issue_status_in_workflow")
    e.ok(token, "workflow_delete", {"workflow": flow["id"]})
    archived = e.ok(token, "issue_status_archive", {"status": made["id"]})
    assert archived["archived_at"]
    assert e.ok(token, "issue_status_archive", {"status": made["id"]}) == archived
    e.fail(token, "issue_status_update", {"status": made["id"], "icon": "check"}, 409, "team_status_archived")

    again = e.ok(token, "issue_status_create", {**attributes, "name": "QA Check"})
    assert e.ok(token, "issue_status_get", {"status": "qa check"})["id"] == again["id"]
    e.ok(token, "issue_status_archive", {"status": "QA Check"})
    e.fail(token, "issue_status_get", {"status": "QA Check"}, 400, "team_status_ambiguous")
    assert not {made["id"], again["id"]} & {status["id"] for status in e.ok(token, "issue_status_list")["statuses"]}
    assert {made["id"], again["id"]} <= {status["id"] for status in
           e.ok(token, "issue_status_list", {"include_archived": True})["statuses"]}
    assert e.ok(token, "issue_status_get", {"status": made["key"]}) == archived


def test_issue_status_tools_follow_member_permissions_and_space_scope() -> None:
    e = Env()
    write = {"name": "Ready for review", "category": "started", "color": "#123456"}
    token = e.solo_token()
    made = e.ok(token, "issue_status_create", write)
    bob = e.solo_token(e.bob)
    bob_employee, _ = e.token(employee=e.bob_emp)
    for reader in (bob, bob_employee):
        assert e.ok(reader, "issue_status_get", {"status": made["id"]})["name"] == write["name"]
        e.fail(reader, "issue_status_create", {**write, "name": "Other"}, 403, "team_admin_required")
        e.fail(reader, "issue_status_update", {"status": made["key"], "icon": "check"}, 403, "team_admin_required")
        e.fail(reader, "issue_status_archive", {"status": made["key"]}, 403, "team_admin_required")

    owner_employee, _ = e.token()
    assert e.ok(owner_employee, "issue_status_update", {"status": made["key"], "icon": "check"})["icon"] == "check"
    other = e.new_space("Other", "other", "OTH")
    foreign = e.ok(token, "issue_status_create", {**write, "name": "Other status", "space": other})
    for name, args in (("issue_status_get", {}), ("issue_status_update", {"icon": "check"}),
                       ("issue_status_archive", {})):
        e.fail(owner_employee, name, {"status": foreign["id"], **args}, 404, "team_status_not_found")


def test_workflow_tools_follow_the_persons_role() -> None:
    e = Env()
    alice = e.solo_token()
    e.ok(alice, "workflow_create", {"name": "Owned", "steps": [{"status_key": "todo"}]})
    http(e, "POST", f"/spaces/{e.space}/projects", body={"title": "P"})
    bob = e.solo_token(e.bob)
    assert code(e.call(bob, "workflow_update", {"workflow": "Owned", "description": "x"})) == \
        (403, "workflow_owner_required")
    assert code(e.call(bob, "project_workflow_set", {"project": "P", "workflow": "Owned"})) == (403, "team_admin_required")
    assert code(e.call(bob, "workflow_create", {"name": "New", "steps": [{"new_status": {"name": "QA"}}]})) == \
        (403, "status_create_forbidden")
    mine = e.ok(bob, "workflow_create", {"name": "Bobs", "steps": [{"status_key": "in_review"}]})
    assert e.ok(bob, "workflow_update", {"workflow": "Bobs", "description": "mine"})["description"] == "mine"
    # 数字员工按所有者判：bob 的员工改 alice 的工作流同样被拒
    token, _ = e.token(employee=e.bob_emp)
    assert code(e.call(token, "workflow_update", {"workflow": "Owned", "description": "x"})) == \
        (403, "workflow_owner_required")
    assert e.ok(token, "workflow_get", {"workflow": mine["id"]})["owner_id"] == e.bob["id"]


def test_issue_list_matches_the_my_work_and_working_builtin_views() -> None:
    e = Env()
    token = e.solo_token()
    own = e.issue(title="Assigned to my employee", assignee_type="employee", assignee_id=e.emp)
    e.issue(title="I only created it")
    employee_token, _ = e.token(issue_id=own["id"])
    for viewer in (token, employee_token):
        assert [row["id"] for row in e.ok(viewer, "issue_list", {"my_work": True})["issues"]] == [own["id"]]
        assert [row["id"] for row in e.ok(viewer, "issue_list", {"working": True})["issues"]] == [own["id"]]


def test_solo_wakeup_defaults_to_the_assigned_employee() -> None:
    e = Env()
    token = e.solo_token()
    assigned = e.issue(assignee_type="employee", assignee_id=e.emp)
    w = e.ok(token, "issue_wakeup_create", {"issue_id": assigned["identifier"], "instruction": "check back",
                                            "kind": "at", "after": "1h"})
    assert w["employee_id"] == e.emp
    listed = e.ok(token, "issue_wakeup_list", {"issue_id": assigned["identifier"]})
    assert [(x["id"], x["created_by"]) for x in listed] == [(w["id"], e.alice["id"])]
    e.ok(token, "issue_wakeup_delete", {"issue_id": assigned["identifier"], "wakeup_id": w["id"]})
    assert e.ok(token, "issue_wakeup_list", {"issue_id": assigned["identifier"]}) == []
    plain = e.issue()
    r = e.call(token, "issue_wakeup_create", {"issue_id": plain["identifier"], "instruction": "x", "kind": "at",
                                              "after": "1h"})
    assert code(r) == (400, "INVALID_ARGS") and "employee_id" in r.json()["error"]
    named = e.ok(token, "issue_wakeup_create", {"issue_id": plain["identifier"], "instruction": "x", "kind": "at",
                                                "after": "1h", "employee_id": "Eve"})
    assert named["employee_id"] == e.emp


def test_rerun_task_repeats_a_cancelled_run_once() -> None:
    e = Env()
    token = e.solo_token()
    issue = e.ok(token, "issue_create", {"title": "rerun me", "assignee": "Eve"})
    run_id = e.ok(token, "issue_runs", {"issue_id": issue["identifier"]})["runs"][0]["id"]
    e.ok(token, "issue_cancel_task", {"run_id": run_id})
    again = e.ok(token, "issue_rerun_task", {"run_id": run_id})
    with e.h.ctx.session() as s:
        new = s.get(tm.TeamRun, again["run_id"])
        assert (new.rerun_of_run_id, new.employee_id) == (run_id, e.emp)
    assert e.ok(token, "issue_rerun_task", {"run_id": run_id}) == \
        {"status": "coalesced", "run_id": again["run_id"], "reason": "already_retried"}
    assert code(e.call(token, "issue_rerun_task", {"run_id": again["run_id"]})) == (400, "team_run_not_retryable")


def test_duplicate_titles_are_refused_until_allowed_or_finished() -> None:
    e = Env()
    project = http(e, "POST", f"/spaces/{e.space}/projects", body={"title": "P"})

    def create(title: str, **body: Any) -> Any:
        return e.h.client.post(f"/team/v1/spaces/{e.space}/issues", json={"title": title, "project_id": project["id"],
                                                                         **body}, headers=e.alice["headers"])

    first = create("Same X").json()["result"]
    r = create("  same   x ")
    assert code(r) == (409, "active_duplicate_issue")
    assert r.json()["data"]["issue"] == {"id": first["id"], "identifier": first["identifier"], "title": "Same X",
                                         "status": "todo"}
    assert create("same x", allow_duplicate=True).status_code == 200
    assert create("Same X", allow_duplicate="yes").status_code == 400
    assert create("Same X", parent_id=first["id"]).status_code == 200  # 换了父任务
    assert e.h.client.post(f"/team/v1/spaces/{e.space}/issues", json={"title": "Same X"},
                           headers=e.alice["headers"]).status_code == 200  # 不在这个项目里
    others = [i for i in http(e, "GET", f"/spaces/{e.space}/issues?project={project['id']}")["issues"]
              if i["title"].lower().strip() == "same x" and not i["parent_id"]]
    for i in others:
        http(e, "PATCH", f"/issues/{i['id']}", body={"status": "done"})
    assert create("Same X").status_code == 200
    # 工具里一样拦，allow_duplicate 放行
    token = e.solo_token()
    e.ok(token, "issue_create", {"title": "Tool Y"})
    r = e.call(token, "issue_create", {"title": "tool y"})
    assert code(r) == (409, "active_duplicate_issue") and r.json()["data"]["issue"]["title"] == "Tool Y"
    assert e.ok(token, "issue_create", {"title": "tool y", "allow_duplicate": True})["title"] == "tool y"


def _skill_zip(name: str) -> str:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr(f"{name}/SKILL.md", f"---\nname: {name}\ndescription: zipped\n---\nbody\n")
        zf.writestr(f"{name}/scripts/run.sh", "echo hi\n")
    return base64.b64encode(buf.getvalue()).decode("ascii")


def test_skill_import_from_a_local_archive() -> None:
    e = Env()
    token = e.solo_token()
    e.ok(token, "skill_import", {"content_base64": _skill_zip("zipped"), "filename": "zipped.zip"})
    skill = e.ok(token, "skill_get", {"skill_id": "zipped"})
    assert skill["description"] == "zipped" and [f["path"] for f in skill["files"]] == ["scripts/run.sh"]
    for args in ({}, {"url": "https://github.com/x/y", "content_base64": _skill_zip("a")}, {"path": "a.zip"}):
        assert code(e.call(token, "skill_import", args)) == (400, "INVALID_ARGS"), args
    assert e.call(token, "skill_import", {"content_base64": base64.b64encode(b"not a zip").decode()}).status_code == 400


def test_solo_manages_goals_and_employees_cannot() -> None:
    e = Env()
    token = e.solo_token()
    assert code(e.call(token, "goal_create", {"title": "Ship it", "owner": "Eve", "token_budget": 1000})) == \
        (400, "INVALID_ARGS")  # 达成条件必填
    goal = e.ok(token, "goal_create", {"title": "Ship it", "owner": "Eve", "token_budget": 1000,
                                       "done_when": "the release tag exists", "constraints": "no scripts"})
    assert (goal["status"], goal["proposer_id"], goal["constraints"]) == ("running", e.alice["id"], "no scripts")
    assert goal["id"] in [g["id"] for g in e.ok(token, "goal_list")["goals"]]
    assert e.ok(token, "goal_get", {"goal_id": goal["id"]})["title"] == "Ship it"
    assert code(e.call(token, "goal_confirm_verifier", {"goal_id": goal["id"]})) == (404, "UNKNOWN_TOOL")
    note = e.ok(token, "goal_comment", {"goal_id": goal["id"], "content": "go"})
    assert (note["author_type"], note["author_id"]) == ("member", e.alice["id"])
    assert e.ok(token, "goal_pause", {"goal_id": goal["id"]})["pause_reason"] == "manual"
    assert e.ok(token, "goal_resume", {"goal_id": goal["id"]})["paused"] is False
    assert code(e.call(token, "goal_achieve", {"goal_id": goal["id"]})) == (404, "UNKNOWN_TOOL")
    for gone in ("goal_verifier_propose", "goal_checks_run"):  # 判据那一套的工具没了
        assert code(e.call(token, gone, {"goal_id": goal["id"]})) == (404, "UNKNOWN_TOOL")
    other = e.ok(token, "goal_create", {"title": "Other", "owner": "Eve", "done_when": "x"})
    assert other["token_budget"] is None  # 不给额度就是不限
    assert e.ok(token, "goal_cancel", {"goal_id": other["id"]})["status"] == "cancelled"
    assert e.call(token, "goal_reopen", {"goal_id": other["id"]}).status_code == 409
    # bob 不是提出人也不是管理员
    assert code(e.call(e.solo_token(e.bob), "goal_cancel", {"goal_id": goal["id"]})) == (403, "team_goal_forbidden")
    # 数字员工：建目标和放行类工具、评估交结论都看不见（评估只在评估运行里出现）
    run_token, _ = e.token()
    names = {t["name"] for t in e.list_tools(run_token, "goal")["tools"]}
    assert not names & {"goal_create", "goal_pause", "goal_cancel", "goal_comment",
                        "goal_evaluation_report"}
    assert "goal_get" in names
    # 普通员工运行可以读取目标，只有目标自己的负责人运行才可以交审计或暂停。
    assert not names & {"goal_submit", "goal_stop"}
    for hidden in ("goal_create", "goal_pause", "goal_submit", "goal_stop"):
        assert code(e.call(run_token, hidden, {"goal_id": goal["id"]})) == (404, "UNKNOWN_TOOL")
