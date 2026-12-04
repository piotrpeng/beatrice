"""数字员工的「SSH 工具」开关关着时，不接 SVN 项目的任务（工作副本在远程机上）：派单结果记成 blocked / ssh_disabled，
不起运行。项目里的 SSH 机器只是可以连的资源，开关关着照样派。"""

from __future__ import annotations

import uuid
from typing import Any

from awb_cp.team import models as tm
from awb_cp.team.core import iso
from team_harness import TeamHarness


def _space_with_project(h: TeamHarness, *, resource_kind: str) -> tuple[str, dict[str, Any], str]:
    owner = h.add_user("owner")
    r = h.client.post("/team/v1/spaces", json={"name": "Acme", "slug": "acme"}, headers=owner["headers"])
    assert r.status_code == 200, r.text
    sid = r.json()["result"]["id"]
    project_id = f"tproj_{uuid.uuid4().hex[:12]}"
    with h.ctx.session() as s:
        s.add(tm.TeamProject(id=project_id, space_id=sid, title="板卡验证", created_by=owner["id"],
                             created_at=iso(), updated_at=iso()))
        s.add(tm.TeamProjectResource(id=f"tres_{uuid.uuid4().hex[:12]}", project_id=project_id, space_id=sid,
                                     kind=resource_kind, ref_json={"host_id": "lab-02", "dir": "/srv/board"},
                                     created_by=owner["id"], created_at=iso()))
    return sid, owner, project_id


def _employee(h: TeamHarness, owner: dict, sid: str, *, ssh_enabled: bool) -> str:
    r = h.client.post(f"/team/v1/spaces/{sid}/employees",
                      json={"name": "Reviewer", "engine": "claude", "model": "m1", "access": "space",
                            "ssh_enabled": ssh_enabled}, headers=owner["headers"])
    assert r.status_code == 200, r.text
    return r.json()["result"]["id"]


def _assign(h: TeamHarness, owner: dict, sid: str, project_id: str, employee_id: str) -> dict[str, Any]:
    r = h.client.post(f"/team/v1/spaces/{sid}/issues",
                      json={"title": "装板卡", "project_id": project_id, "assignee_type": "employee",
                            "assignee_id": employee_id}, headers=owner["headers"])
    assert r.status_code == 200, r.text
    return r.json()


def _runs_of(h: TeamHarness, issue_id: str) -> list[tm.TeamRun]:
    with h.ctx.session() as s:
        return list(s.query(tm.TeamRun).filter(tm.TeamRun.issue_id == issue_id).all())


def test_ssh_switch_off_blocks_assignment_on_an_svn_project() -> None:
    h = TeamHarness()
    sid, owner, project_id = _space_with_project(h, resource_kind="svn")
    emp = _employee(h, owner, sid, ssh_enabled=False)
    issue_id = _assign(h, owner, sid, project_id, emp)["result"]["id"]
    assert _runs_of(h, issue_id) == []
    # 派单被拦下，任务时间线留一条 run_blocked，说明没启动的原因
    with h.ctx.session() as s:
        acts = s.query(tm.TeamActivity).filter(tm.TeamActivity.issue_id == issue_id,
                                               tm.TeamActivity.action == "run_blocked").all()
        assert len(acts) == 1 and acts[0].details_json == {"employee_id": emp, "reason": "ssh_disabled"}
    # 派单走的就是这个入口：结果记成 blocked，原因 ssh_disabled，不建运行
    with h.ctx.session() as s:
        result = h.ctx.services["runs"].enqueue(s, employee_id=emp, trigger_source="assign", issue_id=issue_id)
    assert result == {"status": "blocked", "run_id": None, "reason": "ssh_disabled"}
    assert _runs_of(h, issue_id) == []


def test_ssh_switch_on_starts_the_run_and_machine_or_awb_projects_are_not_gated() -> None:
    h = TeamHarness()
    sid, owner, project_id = _space_with_project(h, resource_kind="svn")
    emp_on = _employee(h, owner, sid, ssh_enabled=True)
    issue_on = _assign(h, owner, sid, project_id, emp_on)["result"]["id"]
    assert len(_runs_of(h, issue_on)) == 1

    for kind in ("ssh", "awb"):
        h2 = TeamHarness()
        sid2, owner2, other_project = _space_with_project(h2, resource_kind=kind)
        emp_off = _employee(h2, owner2, sid2, ssh_enabled=False)
        issue = _assign(h2, owner2, sid2, other_project, emp_off)["result"]["id"]
        assert len(_runs_of(h2, issue)) == 1, kind


def test_chat_on_an_svn_project_is_gated_too() -> None:
    h = TeamHarness()
    sid, owner, project_id = _space_with_project(h, resource_kind="svn")
    emp = _employee(h, owner, sid, ssh_enabled=False)
    chat_id = f"tchat_{uuid.uuid4().hex[:12]}"
    with h.ctx.session() as s:
        s.add(tm.TeamChat(id=chat_id, space_id=sid, employee_id=emp, user_id=owner["id"], project_id=project_id,
                          created_at=iso(), updated_at=iso()))
    with h.ctx.session() as s:
        result = h.ctx.services["runs"].enqueue(s, employee_id=emp, kind="chat", chat_id=chat_id,
                                                trigger_source="chat", originator_user_id=owner["id"])
    assert result == {"status": "blocked", "run_id": None, "reason": "ssh_disabled"}
    with h.ctx.session() as s:
        assert s.query(tm.TeamRun).filter(tm.TeamRun.chat_id == chat_id).count() == 0

