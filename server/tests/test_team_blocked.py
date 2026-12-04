"""第 30 项：标阻塞写明等谁、等什么（ADR-0026 第 4 条，契约 9.9）。"""

from __future__ import annotations

from typing import Any

from sqlalchemy import select

from awb_cp.team import models as tm
from test_team_tools import Env as ToolEnv


class Env(ToolEnv):
    def __init__(self) -> None:
        super().__init__()
        r = self.h.client.post(f"/team/v1/spaces/{self.space}/members", json={"user_id": self.bob["id"],
                                                                              "role": "member"},
                               headers=self.alice["headers"])
        assert r.status_code == 200, r.text
        self.helper = self.employee(self.space, "Hank")

    def patch(self, issue_id: str, **body: Any) -> dict:
        r = self.h.client.patch(f"/team/v1/issues/{issue_id}", json=body, headers=self.alice["headers"])
        assert r.status_code == 200, r.text
        return r.json()["result"]

    def get(self, issue_id: str) -> dict:
        return self.h.client.get(f"/team/v1/issues/{issue_id}", headers=self.alice["headers"]).json()["result"]

    def inbox(self, user: dict) -> list[dict]:
        r = self.h.client.get(f"/team/v1/spaces/{self.space}/inbox", headers=user["headers"])
        return r.json()["result"]["items"]

    def runs(self, employee: str, source: str) -> list[tm.TeamRun]:
        with self.h.ctx.session() as s:
            rows = list(s.scalars(select(tm.TeamRun).where(tm.TeamRun.employee_id == employee,
                                                           tm.TeamRun.trigger_source == source)))
            s.expunge_all()
            return rows

    def settle(self) -> None:
        """分配起的排队运行当作已跑完（否则同任务的新入队会合并进它）。"""
        with self.h.ctx.session() as s:
            for run in s.scalars(select(tm.TeamRun).where(tm.TeamRun.status == "queued")):
                run.status = "completed"

    def activities(self, issue_id: str, action: str) -> list[dict]:
        with self.h.ctx.session() as s:
            return [a.details_json for a in s.scalars(select(tm.TeamActivity).where(
                tm.TeamActivity.issue_id == issue_id, tm.TeamActivity.action == action))]


def test_tool_rejects_blocked_without_owner_or_waiting_issue() -> None:
    e = Env()
    issue = e.issue(assignee_type="employee", assignee_id=e.emp)
    token, _ = e.token(issue_id=issue["id"])
    for args in ({}, {"unblock_ask": "need the API key"}, {"unblock_owner_id": "bob"},
                 {"unblock_owner_type": "member", "unblock_ask": "x"}):
        r = e.call(token, "issue_status", {"issue_id": issue["identifier"], "status": "blocked", **args})
        assert r.status_code == 400 and r.json()["code"] == "unblock_required", (args, r.text)
        assert "unblock_owner_id" in r.json()["error"] and "waiting_issue_ids" in r.json()["error"]
    r = e.call(token, "issue_update", {"issue_id": issue["identifier"], "status": "blocked"})
    assert r.json()["code"] == "unblock_required"
    r = e.call(token, "issue_create", {"title": "child", "status": "blocked"})
    assert r.json()["code"] == "unblock_required"
    assert e.get(issue["id"])["status"] == "todo"
    # 负责人必须是本团队空间成员 / 数字员工；小队、外人、自己都不行
    outsider = e.h.add_user("zed")
    for args, code in (({"unblock_owner_id": outsider["id"]}, "INVALID_ARGS"),
                       ({"unblock_owner_id": e.emp}, "team_issue_invalid"),
                       ({"unblock_owner_type": "employee", "unblock_owner_id": "bob"}, "INVALID_ARGS")):
        r = e.call(token, "issue_status", {"issue_id": issue["identifier"], "status": "blocked",
                                           "unblock_ask": "x", **args})
        assert r.status_code == 400 and r.json()["code"] == code, (args, r.text)
    # 工具 schema 写清了
    for name in ("issue_status", "issue_update", "issue_create"):
        spec = e.h.ctx.tools.get(name)
        assert {"unblock_owner_type", "unblock_owner_id", "unblock_ask", "waiting_issue_ids"} <= \
            set(spec.input_schema["properties"])
    assert "unblock_ask" in e.h.ctx.tools.get("issue_status").description


def test_blocked_on_member_notifies_inbox_and_view_resolves_name() -> None:
    e = Env()
    issue = e.issue(assignee_type="employee", assignee_id=e.emp)
    token, run_id = e.token(issue_id=issue["id"])
    out = e.ok(token, "issue_status", {"issue_id": issue["identifier"], "status": "blocked",
                                       "unblock_owner_type": "member", "unblock_owner_id": "Bob",
                                       "unblock_ask": "提供测试环境的数据库密码"})
    assert out["status"] == "blocked"
    assert out["unblock"] == {"owner_type": "member", "owner_id": e.bob["id"], "owner_name": "Bob",
                              "ask": "提供测试环境的数据库密码"}
    assert e.get(issue["id"])["unblock"]["owner_name"] == "Bob"
    got = [i for i in e.inbox(e.bob) if i["type"] == "unblock_request"]
    assert len(got) == 1 and got[0]["severity"] == "action_required" and got[0]["issue_id"] == issue["id"]
    assert issue["identifier"] in got[0]["title"] and "数据库密码" in got[0]["title"]
    assert got[0]["body"] == "提供测试环境的数据库密码" and got[0]["actor_id"] == e.emp
    assert e.activities(issue["id"], "blocked_on") == [out["unblock"]]


def test_blocked_on_employee_enqueues_run_with_upstream_originator() -> None:
    e = Env()
    issue = e.issue(assignee_type="employee", assignee_id=e.emp)
    token, run_id = e.token(issue_id=issue["id"])
    out = e.ok(token, "issue_update", {"issue_id": issue["identifier"], "status": "blocked",
                                       "unblock_owner_type": "employee", "unblock_owner_id": "Hank",
                                       "unblock_ask": "把 staging 的证书续上"})
    assert out["unblock"]["owner_id"] == e.helper and out["unblock"]["owner_name"] == "Hank"
    assert {"target_type": "employee", "target_id": e.helper, "status": "queued",
            "reason_code": "unblock_request"} in out["trigger_outcomes"]
    [run] = e.runs(e.helper, "unblock_request")
    assert run.issue_id == issue["id"] and run.originator_user_id == e.alice["id"]
    assert run.delegated_from_run_id == run_id
    assert "把 staging 的证书续上" in run.handoff_note and issue["identifier"] in run.handoff_note
    assert f"mention://employee/{e.emp}" in run.handoff_note


def test_human_sets_blocked_optionally_and_leaving_blocked_clears() -> None:
    e = Env()
    issue = e.issue(assignee_type="employee", assignee_id=e.emp)
    plain = e.patch(issue["id"], status="blocked")  # 人设 blocked 可不填
    assert plain["status"] == "blocked" and plain["unblock"] is None
    filled = e.patch(issue["id"], unblock={"owner_type": "member", "owner_id": e.bob["id"], "ask": "批预算"})
    assert filled["unblock"]["owner_name"] == "Bob"
    assert any(i["type"] == "unblock_request" for i in e.inbox(e.bob))
    # unblock 只在 blocked 时有意义
    r = e.h.client.patch(f"/team/v1/issues/{issue['id']}", headers=e.alice["headers"],
                         json={"status": "todo", "unblock": {"owner_type": "member", "owner_id": e.bob["id"],
                                                             "ask": "x"}})
    assert r.status_code == 400
    cleared = e.patch(issue["id"], status="in_progress")
    assert cleared["unblock"] is None
    with e.h.ctx.session() as s:
        assert s.get(tm.TeamIssue, issue["id"]).unblock_json is None
    # 员工经工具离开 blocked 也清空
    e.patch(issue["id"], status="blocked", unblock={"owner_type": "member", "owner_id": e.bob["id"], "ask": "y"})
    token, _ = e.token(issue_id=issue["id"])
    assert e.ok(token, "issue_status", {"issue_id": issue["identifier"], "status": "in_progress"})["unblock"] is None


def test_waiting_issue_done_wakes_blocked_assignee() -> None:
    e = Env()
    dep = e.issue(title="上游接口")
    issue = e.issue(assignee_type="employee", assignee_id=e.emp)
    e.settle()
    token, run_id = e.token(issue_id=issue["id"])
    r = e.call(token, "issue_status", {"issue_id": issue["identifier"], "status": "blocked",
                                       "waiting_issue_ids": [issue["identifier"]]})
    assert r.status_code == 400  # 不能等自己
    out = e.ok(token, "issue_status", {"issue_id": issue["identifier"], "status": "blocked",
                                       "waiting_issue_ids": [dep["identifier"]]})
    assert out["unblock"] == {"issues": [{"issue_id": dep["id"], "identifier": dep["identifier"],
                                          "title": "上游接口", "status": "todo"}]}
    assert e.runs(e.emp, "unblock_resolved") == []
    e.patch(dep["id"], status="in_review")  # 没结束不提醒
    assert e.runs(e.emp, "unblock_resolved") == []
    e.patch(dep["id"], status="done")
    [run] = e.runs(e.emp, "unblock_resolved")
    assert run.issue_id == issue["id"] and run.originator_user_id == e.alice["id"]
    assert "The last dependency" in run.handoff_note and "(done)" in run.handoff_note
    assert dep["identifier"] not in run.handoff_note
    # 已结束的任务不能再被等
    r = e.h.client.patch(f"/team/v1/issues/{issue['id']}", headers=e.alice["headers"],
                         json={"unblock": {"issue_ids": [dep["id"]]}})
    assert r.status_code == 400


def test_waiting_issue_cancelled_also_wakes_and_unrelated_issue_does_not() -> None:
    e = Env()
    dep, other = e.issue(title="dep"), e.issue(title="other")
    issue = e.issue(assignee_type="employee", assignee_id=e.emp)
    e.settle()
    e.patch(issue["id"], status="blocked", unblock={"issue_ids": [dep["id"]]})
    e.patch(other["id"], status="done")
    assert e.runs(e.emp, "unblock_resolved") == []
    e.patch(dep["id"], status="cancelled")
    assert len(e.runs(e.emp, "unblock_resolved")) == 1


def test_deleting_awaited_issue_clears_unblock_and_wakes_assignee() -> None:
    e = Env()
    dep = e.issue(title="dep")
    issue = e.issue(assignee_type="employee", assignee_id=e.emp)
    e.settle()
    e.patch(issue["id"], status="blocked", unblock={"issue_ids": [dep["id"]]})
    r = e.h.client.delete(f"/team/v1/issues/{dep['id']}", headers=e.alice["headers"])
    assert r.status_code == 200, r.text
    assert e.get(issue["id"])["unblock"] is None
    [run] = e.runs(e.emp, "unblock_resolved")
    assert run.issue_id == issue["id"] and "deleted" in run.handoff_note


def test_subscriber_asked_to_unblock_in_the_same_call_sees_the_request() -> None:
    """一次 issue_status 里同时标 blocked 并点名要 Bob 做事，Bob 又订阅着这个任务：收件箱里这一组显示的是解阻请求，
    不被同一次改动产生的「状态变更」盖住。"""
    e = Env()
    issue = e.issue(assignee_type="employee", assignee_id=e.emp)
    r = e.h.client.post(f"/team/v1/issues/{issue['id']}/subscribe", headers=e.bob["headers"])
    assert r.status_code == 200, r.text
    token, _ = e.token(issue_id=issue["id"])
    e.ok(token, "issue_status", {"issue_id": issue["identifier"], "status": "blocked",
                                 "unblock_owner_type": "member", "unblock_owner_id": "Bob", "unblock_ask": "批预算"})
    group = [i for i in e.inbox(e.bob) if i["issue_id"] == issue["id"]]
    assert [i["type"] for i in group] == ["unblock_request"], group


def test_multiple_blockers_wake_once_after_the_last_dependency() -> None:
    e = Env()
    first, second = e.issue(title="First"), e.issue(title="Second")
    issue = e.issue(assignee_type="employee", assignee_id=e.emp)
    e.settle()
    got = e.patch(issue["id"], status="blocked", unblock={"issue_ids": [first["id"], second["id"]]})
    assert [row["issue_id"] for row in got["unblock"]["issues"]] == [first["id"], second["id"]]
    cyclic = e.h.client.patch(f"/team/v1/issues/{first['id']}", headers=e.alice["headers"],
                                 json={"status": "blocked", "unblock": {"issue_ids": [issue["id"]]}})
    assert cyclic.status_code == 400
    e.patch(first["id"], status="done")
    assert not e.runs(e.emp, "unblock_resolved")
    assert [row["issue_id"] for row in e.get(issue["id"])["unblock"]["issues"]] == [second["id"]]
    e.patch(second["id"], status="cancelled")
    assert len(e.runs(e.emp, "unblock_resolved")) == 1
    assert e.get(issue["id"])["unblock"] is None
    e.patch(first["id"], status="in_progress")
    e.patch(first["id"], status="done")
    assert len(e.runs(e.emp, "unblock_resolved")) == 1


def test_last_private_blocker_does_not_leak_into_the_resumed_run() -> None:
    e = Env()
    private = e.h.client.post(f"/team/v1/spaces/{e.space}/projects", headers=e.alice["headers"],
                              json={"title": "Private", "visibility": "private"}).json()["result"]
    blocker = e.issue(title="Confidential deployment", project_id=private["id"])
    waiting = e.issue(assignee_type="employee", assignee_id=e.emp)
    e.settle()
    with e.h.ctx.session() as session:
        session.get(tm.TeamEmployee, e.emp).owner_id = e.bob["id"]
    e.patch(waiting["id"], status="blocked", unblock={"issue_ids": [blocker["id"]]})
    e.patch(blocker["id"], status="done")
    [run] = e.runs(e.emp, "unblock_resolved")
    assert run.issue_id == waiting["id"]
    assert "The last dependency" in run.handoff_note
    assert blocker["identifier"] not in run.handoff_note
    assert "Confidential deployment" not in run.handoff_note


def test_editing_visible_blockers_preserves_a_private_dependency() -> None:
    e = Env()
    private = e.h.client.post(f"/team/v1/spaces/{e.space}/projects", headers=e.alice["headers"],
                              json={"title": "Private", "visibility": "private"}).json()["result"]
    hidden = e.issue(title="Hidden dependency", project_id=private["id"])
    first, second = e.issue(title="First public dependency"), e.issue(title="Second public dependency")
    waiting = e.issue()
    e.patch(waiting["id"], status="blocked", unblock={"issue_ids": [hidden["id"], first["id"]]})
    response = e.h.client.patch(f"/team/v1/issues/{waiting['id']}", headers=e.bob["headers"],
                                json={"unblock": {"issue_ids": [first["id"], second["id"]]}})
    assert response.status_code == 200
    assert {row["issue_id"] for row in response.json()["result"]["unblock"]["issues"]} == {first["id"], second["id"]}
    assert {row["issue_id"] for row in e.get(waiting["id"])["unblock"]["issues"]} == {
        hidden["id"], first["id"], second["id"],
    }


def test_assignment_waits_for_all_dependencies_and_informs_human() -> None:
    e = Env()
    first, last = e.issue(), e.issue()
    blocked = {"status": "blocked", "unblock": {"issue_ids": [first["id"], last["id"]]}}
    waiting = e.issue(assignee_type="employee", assignee_id=e.emp, **blocked)
    human = e.issue(assignee_type="member", assignee_id=e.bob["id"], **blocked)
    assert not [r for r in e.runs(e.emp, "assign") if r.issue_id == waiting["id"]]

    preview = e.h.client.post(f"/team/v1/spaces/{e.space}/issues/trigger-preview", headers=e.alice["headers"],
                              json={"issue_ids": [waiting["id"]], "assignee_type": "employee", "assignee_id": e.helper})
    assert preview.status_code == 200 and preview.json()["result"]["total_count"] == 0

    def notices():
        response = e.inbox(e.bob)
        return [item for group in response for item in (group.get("items") or [group])
                if item.get("type") == "unblock_resolved" and item["issue_id"] == human["id"]]

    e.patch(first["id"], status="done")
    assert not e.runs(e.emp, "unblock_resolved")
    assert not notices()
    finished = e.h.client.patch(f"/team/v1/issues/{last['id']}", json={"status": "done"}, headers=e.bob["headers"])
    assert finished.status_code == 200, finished.text
    assert [r.issue_id for r in e.runs(e.emp, "unblock_resolved")] == [waiting["id"]]
    assert len(notices()) == 1
    e.patch(last["id"], status="done")
    assert len(notices()) == 1


def test_removing_last_dependency_releases_waiting_assignment() -> None:
    e = Env()
    prerequisite = e.issue()
    blocked = e.issue(assignee_type="employee", assignee_id=e.emp, status="blocked",
                      unblock={"issue_ids": [prerequisite["id"]]})
    assert not e.runs(e.emp, "assign")
    e.patch(blocked["id"], status="todo")
    assert [run.issue_id for run in e.runs(e.emp, "unblock_resolved")] == [blocked["id"]]


def test_employee_releasing_own_dependency_does_not_enqueue_itself() -> None:
    e = Env()
    prerequisite = e.issue()
    blocked = e.issue(assignee_type="employee", assignee_id=e.emp, status="blocked",
                      unblock={"issue_ids": [prerequisite["id"]]})
    token, _ = e.token(issue_id=blocked["id"])
    result = e.call(token, "issue_status", {"issue_id": blocked["id"], "status": "todo"})
    assert result.status_code == 200, result.text
    assert not e.runs(e.emp, "unblock_resolved")
