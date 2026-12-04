"""BEAT-2：数字员工不能把任务置为已完成类状态，交付后停在待验收由人确认（CONTEXT.md「done 留给人确认」，IS-05）。"""

from __future__ import annotations

from sqlalchemy import select

from awb_cp.team import models as tm
from awb_cp.team.core import ACTOR_SYSTEM
from awb_cp.team.issues import update_issue
from test_team_tools import Env as ToolEnv


class Env(ToolEnv):
    def patch(self, issue_id: str, **body) -> dict:
        r = self.h.client.patch(f"/team/v1/issues/{issue_id}", json=body, headers=self.alice["headers"])
        assert r.status_code == 200, r.text
        return r.json()["result"]

    def get(self, issue_id: str) -> dict:
        return self.h.client.get(f"/team/v1/issues/{issue_id}", headers=self.alice["headers"]).json()["result"]

    def add_status(self, name: str, category: str) -> str:
        r = self.h.client.post(f"/team/v1/spaces/{self.space}/statuses",
                               json={"name": name, "category": category, "color": "#22c55e"},
                               headers=self.alice["headers"])
        assert r.status_code == 200, r.text
        return r.json()["result"]["key"]


def test_employee_cannot_set_done_via_issue_status_or_update() -> None:
    e = Env()
    issue = e.issue(assignee_type="employee", assignee_id=e.emp, status="in_progress")
    token, _ = e.token(issue_id=issue["id"])
    for tool in ("issue_status", "issue_update"):
        r = e.call(token, tool, {"issue_id": issue["identifier"], "status": "done"})
        assert r.status_code == 403 and r.json()["code"] == "team_issue_done_requires_human", (tool, r.text)
    assert e.get(issue["id"])["status"] == "in_progress"
    # 员工仍可把任务交到待验收
    e.ok(token, "issue_status", {"issue_id": issue["identifier"], "status": "in_review"})
    assert e.get(issue["id"])["status"] == "in_review"


def test_employee_cannot_create_done_issue_or_move_to_custom_done_status() -> None:
    e = Env()
    issue = e.issue(assignee_type="employee", assignee_id=e.emp)
    token, _ = e.token(issue_id=issue["id"])
    r = e.call(token, "issue_create", {"title": "child", "status": "done"})
    assert r.status_code == 403 and r.json()["code"] == "team_issue_done_requires_human", r.text
    # 自定义的完成类状态也挡（按分类判，不按 key）
    shipped = e.add_status("Shipped", "done")
    r = e.call(token, "issue_status", {"issue_id": issue["identifier"], "status": shipped})
    assert r.status_code == 403 and r.json()["code"] == "team_issue_done_requires_human", r.text
    assert e.get(issue["id"])["status"] == "todo"
    # 自定义的进行中状态照常可以
    review = e.add_status("QA", "started")
    e.ok(token, "issue_status", {"issue_id": issue["identifier"], "status": review})
    assert e.get(issue["id"])["status"] == review


def test_member_can_set_done_and_system_path_is_not_blocked() -> None:
    e = Env()
    issue = e.issue(assignee_type="employee", assignee_id=e.emp, status="in_review")
    done = e.patch(issue["id"], status="done")
    assert done["status"] == "done"
    other = e.issue(assignee_type="employee", assignee_id=e.emp, status="in_review")
    with e.h.ctx.session() as s:
        update_issue(s, e.h.ctx, other["id"], actor_type=ACTOR_SYSTEM, actor_id="", fields={"status": "done"})
        s.commit()
    with e.h.ctx.session() as s:
        row = s.scalar(select(tm.TeamIssue).where(tm.TeamIssue.id == other["id"]))
        assert row.status == "done"
