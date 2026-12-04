"""第 14 项：小队（CRUD 与权限、归档转交、成员状态、leader 简报、leader 回路、squad_* 工具）。"""

from __future__ import annotations

import base64
import uuid
from typing import Any

from sqlalchemy import select

from awb_cp.team import models as tm
from awb_cp.team.core import iso, iso_after, new_id, new_token, sha256_hex
from awb_cp.team.squads import build_briefing, brief_extension
from team_harness import TeamHarness


class Env:
    def __init__(self) -> None:
        self.h = h = TeamHarness()
        self.alice, self.bob, self.carol = h.add_user("alice"), h.add_user("bob"), h.add_user("carol")
        self.outsider = h.add_user("dave")
        self.space = self.call("POST", "/spaces", json={"name": "Acme", "slug": "acme", "issue_prefix": "ACM"})["id"]
        for user in (self.bob, self.carol):
            self.call("POST", f"/spaces/{self.space}/members", json={"user_id": user["id"], "role": "member"})

    def raw(self, method: str, path: str, user: dict | None = None, **kw: Any) -> Any:
        return self.h.client.request(method, f"/team/v1{path}", headers=(user or self.alice)["headers"], **kw)

    def call(self, method: str, path: str, user: dict | None = None, **kw: Any) -> Any:
        r = self.raw(method, path, user, **kw)
        assert r.status_code == 200, r.text
        return r.json()["result"]

    def employee(self, owner: dict | None = None, *, name: str = "Bot", access: str = "space") -> str:
        ai = self.h.store.create_user(username=f"emp_{uuid.uuid4().hex[:8]}", password="x", kind="ai")
        with self.h.ctx.session() as s:
            s.add(tm.TeamEmployee(model="m", user_id=ai["id"], space_id=self.space, owner_id=(owner or self.alice)["id"],
                                  name=name, avatar="", engine="claude", access=access, access_members_json=[],
                                  starters_json=[], custom_env_json={}, mcp_config_json={},
                                  created_at=iso(), updated_at=iso()))
        return ai["id"]

    def squad(self, leader: str, user: dict | None = None, **body: Any) -> dict:
        return self.call("POST", f"/spaces/{self.space}/squads", user, json={"name": "Delivery", "leader_id": leader,
                                                                              **body})

    def issue(self, user: dict | None = None, **body: Any) -> dict:
        return self.call("POST", f"/spaces/{self.space}/issues", user, json={"title": "T", "allow_duplicate": True, **body})

    def runs_of(self, issue_id: str, **where: Any) -> list[tm.TeamRun]:
        with self.h.ctx.session() as s:
            q = select(tm.TeamRun).where(tm.TeamRun.issue_id == issue_id)
            for k, v in where.items():
                q = q.where(getattr(tm.TeamRun, k) == v)
            rows = list(s.scalars(q.order_by(tm.TeamRun.created_at)))
            s.expunge_all()
            return rows

    def set_runs(self, issue_id: str, status: str) -> None:
        with self.h.ctx.session() as s:
            for run in s.scalars(select(tm.TeamRun).where(tm.TeamRun.issue_id == issue_id)):
                run.status = status

    def run(self, emp: str, issue_id: str, *, leader_of: str | None = None, trigger_comment_id: str | None = None,
            status: str = "running") -> str:
        run_id = f"trun_{uuid.uuid4().hex}"
        with self.h.ctx.session() as s:
            s.add(tm.TeamRun(id=run_id, space_id=self.space, employee_id=emp, kind="issue", issue_id=issue_id,
                             status=status, trigger_source="assign", trigger_comment_id=trigger_comment_id,
                             coalesced_comment_ids_json=[], delivered_comment_ids_json=[], context_json={},
                             issue_snapshot_json={}, engine="claude", is_leader=leader_of is not None,
                             squad_id=leader_of, originator_user_id=self.alice["id"], created_at=iso(),
                             dispatched_at=iso() if status != "queued" else None))
        return run_id

    def token(self, run_id: str, emp: str) -> str:
        token = new_token("trt")
        with self.h.ctx.session() as s:
            s.add(tm.TeamRunToken(token_hash=sha256_hex(token), run_id=run_id, employee_id=emp, space_id=self.space,
                                  expires_at=iso_after(3600), created_at=iso()))
        return token

    def tool(self, token: str, name: str, args: dict) -> Any:
        return self.h.client.post("/team/node/v1/tool", json={"token": token, "name": name, "args": args},
                                  headers=self.h.default_node["headers"])

    def emp_comment(self, issue_id: str, emp: str, content: str, *, run_id: str | None = None,
                    parent_id: str | None = None) -> tuple[str, list[dict]]:
        outcomes: list[dict] = []
        with self.h.ctx.session() as s:
            c = self.h.ctx.services["comments"].create_comment(
                s, self.h.ctx, issue_id=issue_id, actor_type="employee", actor_id=emp, content=content,
                parent_id=parent_id, run_id=run_id, outcomes=outcomes)
            cid = c.id
        return cid, outcomes

    def events(self, prefix: str) -> list[dict]:
        return [ev for ev in self.h.delivered if ev["type"].startswith(prefix)]


def m(kind: str, ident: str, label: str = "x") -> str:
    return f"[@{label}](mention://{kind}/{ident})"


def test_create_permissions_and_leader_membership() -> None:
    e = Env()
    open_ = e.employee(name="Lead")
    private_carol = e.employee(e.carol, access="private", name="Secret")
    # 任何成员可建；leader 自动成为成员 role "leader"
    sq = e.squad(open_, e.bob, description="ships", avatar="🚀")
    assert (sq["leader_id"], sq["creator_id"], sq["member_count"], sq["leader_name"]) == (open_, e.bob["id"], 1, "Lead")
    assert sq["member_preview"][0] | {"created_at": None} == {
        "squad_id": sq["id"], "member_type": "employee", "member_id": open_, "role": "leader", "name": "Lead",
        "created_at": None}
    assert [x["type"] for x in e.events("squad:")] == ["squad:created"]
    # 普通成员不能用自己调用不了的员工当 leader；owner/admin 可以（Multica memberCanWireAgent）
    r = e.raw("POST", f"/spaces/{e.space}/squads", e.bob, json={"name": "X", "leader_id": private_carol})
    assert r.status_code == 403 and r.json()["code"] == "team_squad_employee_forbidden"
    assert e.squad(private_carol)["leader_id"] == private_carol
    for bad in ({"name": "", "leader_id": open_}, {"name": "X"}, {"name": "X", "leader_id": "nope"}):
        assert e.raw("POST", f"/spaces/{e.space}/squads", json=bad).status_code == 400
    # 外人 404；名字不要求唯一
    assert e.raw("GET", f"/spaces/{e.space}/squads", e.outsider).status_code == 404
    assert e.raw("GET", f"/squads/{sq['id']}", e.outsider).status_code == 404
    e.squad(open_, e.carol)
    assert [s["name"] for s in e.call("GET", f"/spaces/{e.space}/squads", e.carol)] == ["Delivery"] * 3


def test_manage_members_and_leader_rules() -> None:
    e = Env()
    lead, other = e.employee(name="Lead"), e.employee(name="Other")
    sq = e.squad(lead, e.bob)["id"]
    # 创建者与 owner/admin 可改，别的成员 403
    assert e.raw("PATCH", f"/squads/{sq}", e.carol, json={"name": "Hack"}).status_code == 403
    assert e.call("PATCH", f"/squads/{sq}", e.bob, json={"instructions": "DB → Other"})["instructions"] == "DB → Other"
    assert e.call("GET", f"/squads/{sq}", e.carol)["can_manage"] is False
    assert e.call("GET", f"/squads/{sq}", e.alice)["can_manage"] is True
    # 加成员（数字员工 / 真人）、重复 409、改角色、不能移除 leader
    added = e.call("POST", f"/squads/{sq}/members", e.bob, json={"member_type": "employee", "member_id": other,
                                                                 "role": "backend"})
    assert (added["role"], added["name"]) == ("backend", "Other")
    e.call("POST", f"/squads/{sq}/members", e.bob, json={"member_type": "member", "member_id": e.carol["id"]})
    assert e.raw("POST", f"/squads/{sq}/members", e.bob, json={"member_type": "member",
                                                              "member_id": e.carol["id"]}).status_code == 409
    assert e.raw("POST", f"/squads/{sq}/members", e.bob, json={"member_type": "member",
                                                              "member_id": e.outsider["id"]}).status_code == 400
    assert e.raw("POST", f"/squads/{sq}/members", e.bob, json={"member_type": "agent",
                                                              "member_id": other}).status_code == 400
    assert e.call("PATCH", f"/squads/{sq}/members/employee/{other}", e.bob, json={"role": "db"})["role"] == "db"
    r = e.raw("DELETE", f"/squads/{sq}/members/employee/{lead}", e.bob)
    assert r.status_code == 400 and r.json()["code"] == "team_squad_remove_leader"
    # 换 leader：新 leader 已是成员保持原角色；不是成员的自动加入（role leader）
    third = e.employee(name="Third")
    assert e.call("PATCH", f"/squads/{sq}", e.bob, json={"leader_id": third})["leader_id"] == third
    members = e.call("GET", f"/squads/{sq}/members", e.carol)
    assert [(x["member_id"], x["role"]) for x in members][:1] == [(third, "leader")]
    assert e.call("DELETE", f"/squads/{sq}/members/employee/{lead}", e.bob) == {"removed": True}
    assert e.raw("DELETE", f"/squads/{sq}/members/employee/{lead}", e.bob).status_code == 404
    assert {x["type"] for x in e.events("squad:")} == {"squad:created", "squad:updated"}


def test_archive_transfers_issues_and_autopilots_to_leader() -> None:
    e = Env()
    lead = e.employee(name="Lead")
    sq = e.squad(lead, e.bob)["id"]
    issue = e.issue(assignee_type="squad", assignee_id=sq)
    e.set_runs(issue["id"], "completed")
    ap = new_id("tap")
    with e.h.ctx.session() as s:
        s.add(tm.TeamAutopilot(id=ap, space_id=e.space, title="Nightly", assignee_type="squad", assignee_id=sq,
                               created_by=e.alice["id"], created_at=iso(), updated_at=iso()))
    assert e.raw("DELETE", f"/squads/{sq}", e.carol).status_code == 403
    archived = e.call("DELETE", f"/squads/{sq}", e.bob)
    assert archived["archived_at"] and archived["archived_by"] == e.bob["id"]
    got = e.call("GET", f"/issues/{issue['id']}")
    assert (got["assignee_type"], got["assignee_id"], got["revision"]) == ("employee", lead, issue["revision"] + 1)
    assert len(e.runs_of(issue["id"])) == 1  # 转交不触发运行
    with e.h.ctx.session() as s:
        row = s.get(tm.TeamAutopilot, ap)
        assert (row.assignee_type, row.assignee_id) == ("employee", lead)
    assert e.call("GET", f"/spaces/{e.space}/squads") == []
    assert [x["id"] for x in e.call("GET", f"/spaces/{e.space}/squads?include_archived=true")] == [sq]
    assert e.raw("DELETE", f"/squads/{sq}", e.bob).json()["code"] == "team_squad_archived"
    assert e.raw("PATCH", f"/squads/{sq}", e.bob, json={"name": "x"}).json()["code"] == "team_squad_archived"
    assert e.raw("POST", f"/spaces/{e.space}/issues", json={"title": "x", "assignee_type": "squad",
                                                            "assignee_id": sq}).status_code == 400
    assert "squad:deleted" in [x["type"] for x in e.events("squad:")]


def test_archive_with_archived_leader_unassigns_and_pauses() -> None:
    e = Env()
    lead = e.employee(name="Lead")
    sq = e.squad(lead, e.bob)["id"]
    issue = e.issue(assignee_type="squad", assignee_id=sq)
    e.set_runs(issue["id"], "completed")
    ap = new_id("tap")
    with e.h.ctx.session() as s:
        s.add(tm.TeamAutopilot(id=ap, space_id=e.space, title="Nightly", assignee_type="squad", assignee_id=sq,
                               created_by=e.alice["id"], created_at=iso(), updated_at=iso()))
        s.get(tm.TeamEmployee, lead).archived_at = iso()
    e.call("DELETE", f"/squads/{sq}", e.bob)
    got = e.call("GET", f"/issues/{issue['id']}")
    assert (got["assignee_type"], got["assignee_id"]) == (None, None)
    with e.h.ctx.session() as s:
        row = s.get(tm.TeamAutopilot, ap)
        assert (row.status, row.assignee_id) == ("paused", sq)


def test_archived_squad_id_is_not_found_for_tools_and_leader_cannot_be_archived() -> None:
    e = Env()
    lead = e.employee(name="Lead")
    sq = e.squad(lead, e.bob)["id"]
    token = e.token(e.run(lead, e.issue()["id"]), lead)
    assert e.tool(token, "squad_get", {"squad_id": sq}).status_code == 200
    r = e.raw("POST", f"/employees/{lead}/archive")
    assert r.status_code == 409 and r.json()["code"] == "team_employee_leads_squad"
    e.call("DELETE", f"/squads/{sq}", e.bob)
    assert e.tool(token, "squad_get", {"squad_id": sq}).status_code == 404
    assert e.raw("POST", f"/employees/{lead}/archive").status_code == 200


def test_permanent_delete_hides_squad_even_from_archived_list() -> None:
    e = Env()
    lead = e.employee(name="Lead")
    live = e.squad(lead, e.bob)["id"]
    old = e.squad(lead, e.bob, name="Old")["id"]
    e.call("DELETE", f"/squads/{old}", e.bob)
    assert e.raw("DELETE", f"/squads/{old}?permanent=true", e.carol).status_code == 403
    for sq in (live, old):  # 没归档的先照归档交接再删；已归档的直接删
        assert e.call("DELETE", f"/squads/{sq}?permanent=true", e.bob)["archived_at"]
    assert e.call("GET", f"/spaces/{e.space}/squads?include_archived=true") == []
    assert e.raw("GET", f"/squads/{live}").status_code == 404


def test_assign_requires_leader_access() -> None:
    e = Env()
    private = e.employee(access="private")
    sq = e.squad(private)["id"]
    r = e.raw("POST", f"/spaces/{e.space}/issues", e.bob, json={"title": "x", "assignee_type": "squad",
                                                                "assignee_id": sq})
    assert r.status_code == 403 and r.json()["code"] == "team_invoke_forbidden"
    assert e.issue(assignee_type="squad", assignee_id=sq)["assignee_id"] == sq  # 所有者可以
    with e.h.ctx.session() as s:
        s.get(tm.TeamEmployee, private).archived_at = iso()
    r = e.raw("POST", f"/spaces/{e.space}/issues", json={"title": "x", "assignee_type": "squad", "assignee_id": sq})
    assert r.status_code == 400 and "leader is archived" in r.json()["error"]


def test_member_status() -> None:
    e = Env()
    lead, worker, gone = e.employee(name="Lead"), e.employee(name="W"), e.employee(name="Gone")
    sq = e.squad(lead)["id"]
    for emp in (worker, gone):
        e.call("POST", f"/squads/{sq}/members", json={"member_type": "employee", "member_id": emp})
    e.call("POST", f"/squads/{sq}/members", json={"member_type": "member", "member_id": e.bob["id"]})
    busy = e.issue(title="Busy")
    e.run(worker, busy["id"])
    e.run(lead, busy["id"], status="queued")
    with e.h.ctx.session() as s:
        s.get(tm.TeamEmployee, gone).archived_at = iso()
    status = {x["member_id"]: x for x in e.call("GET", f"/squads/{sq}/members/status", e.carol)}
    assert status[worker]["status"] == "working" and status[worker]["last_active_at"]
    assert status[worker]["active_issues"] == [{"issue_id": busy["id"], "identifier": busy["identifier"],
                                                "title": "Busy", "issue_status": "todo"}]
    assert (status[lead]["status"], status[lead]["active_issues"], status[lead]["last_active_at"]) == ("idle", [], None)
    assert status[gone]["status"] == "archived"
    assert (status[e.bob["id"]]["member_type"], status[e.bob["id"]]["status"]) == ("member", None)
    # 空闲成员的「最近活跃」退到最近一次结束的运行
    done = e.run(lead, e.issue(title="Old")["id"], status="completed")
    with e.h.ctx.session() as s:
        s.get(tm.TeamRun, done).completed_at = "2026-10-20T08:00:00Z"
    status = {x["member_id"]: x for x in e.call("GET", f"/squads/{sq}/members/status", e.carol)}
    assert (status[lead]["status"], status[lead]["last_active_at"]) == ("idle", "2026-10-20T08:00:00Z")


def test_leader_briefing_sections_and_roster() -> None:
    e = Env()
    lead, worker, gone = e.employee(name="Lead"), e.employee(name="Worker"), e.employee(name="Gone")
    sq = e.squad(lead, instructions="  DB work goes to Worker.  ")["id"]
    e.call("POST", f"/squads/{sq}/members", json={"member_type": "employee", "member_id": worker, "role": "backend"})
    e.call("POST", f"/squads/{sq}/members", json={"member_type": "employee", "member_id": gone})
    e.call("POST", f"/squads/{sq}/members", json={"member_type": "member", "member_id": e.bob["id"], "role": "PM"})
    with e.h.ctx.session() as s:
        s.get(tm.TeamEmployee, gone).archived_at = iso()
        for name in ("verilog", "lint"):
            sid = new_id("tsk")
            s.add(tm.TeamSkill(id=sid, space_id=e.space, name=name, description="", content="", created_by="",
                               created_at=iso(), updated_at=iso()))
            s.add(tm.TeamEmployeeSkill(employee_id=worker, skill_id=sid, created_at=iso()))
    owned = e.issue(assignee_type="squad", assignee_id=sq)
    guest = e.issue()
    with e.h.ctx.session() as s:
        squad = s.get(tm.TeamSquad, sq)
        text = build_briefing(s, squad, True)
        assert text.startswith("## Squad Operating Protocol\n\n**If you are reading this section")
        assert "6. **Own the parent issue status.**" in text and "`issue_status {issue_id, status: \"in_review\"}`" in text
        assert "`squad_activity {issue_id, outcome, reason: \"<short reason>\"}`" in text
        assert "multica" not in text.lower().replace("kwork", "")
        assert text.split("\n\n## Squad Roster\n\n")[1] == (
            "Leader (you):\n"
            f"- Lead — agent — `[@Lead](mention://employee/{lead})`\n\n"
            "Members:\n"
            f"- Worker — agent, role: \"backend\" — skills: lint, verilog — `[@Worker](mention://employee/{worker})`\n"
            f"- Bob — member (human), role: \"PM\" — `[@Bob](mention://member/{e.bob['id']})`\n\n\n"  # 照 Multica：行尾 \n + 段间 \n\n
            "## Squad Instructions (Delivery)\n\nDB work goes to Worker."
        )
        assert "6. **Do NOT change this issue's status.**" in build_briefing(s, squad, False)
    lead_owned = e.run(lead, owned["id"], leader_of=sq)
    lead_guest = e.run(lead, guest["id"], leader_of=sq)
    plain = e.run(lead, guest["id"])
    with e.h.ctx.session() as s:
        assert "Own the parent issue status" in brief_extension(s, s.get(tm.TeamRun, lead_owned))
        assert "Do NOT change this issue's status" in brief_extension(s, s.get(tm.TeamRun, lead_guest))
        assert brief_extension(s, s.get(tm.TeamRun, plain)) is None
        # 经 prompts.build 进 Agent Identity
        brief = e.h.ctx.services["prompts"].build(s, s.get(tm.TeamRun, lead_owned))["brief"]
        assert "## Agent Identity" in brief and "## Squad Roster" in brief
        # leader 换人：旧 leader 的运行按普通员工跑
        s.get(tm.TeamSquad, sq).leader_id = worker
        assert brief_extension(s, s.get(tm.TeamRun, lead_owned)) is None
    # 只剩 leader 一人
    solo = e.squad(e.employee(name="Solo"))["id"]
    with e.h.ctx.session() as s:
        assert build_briefing(s, s.get(tm.TeamSquad, solo), True).endswith(
            "\nMembers: (none — you are the only member of this squad)\n")


def test_squad_leader_in_project_workflow_moves_by_workflow_commands() -> None:
    """MUL-8145：任务在项目工作流里时，leader 的第 6 条改成按 ``[Project workflow]`` 的命令走。

    交接授权与「派发不等于交付」都保留，但不能再点名内置的 ``in_progress`` / ``in_review`` —— 工作流可能不含它们，
    而且进入带交接的步骤会把任务交给别人。没有工作流的小队一切照旧。
    """
    from awb_cp.team.squads import STATUS_OWNED, STATUS_OWNED_WORKFLOW

    e = Env()
    lead = e.employee(name="Lead")
    sq = e.squad(lead)["id"]
    with e.h.ctx.session() as s:
        squad = s.get(tm.TeamSquad, sq)
        workflow_text = build_briefing(s, squad, True, has_project_workflow=True)
        plain_text = build_briefing(s, squad, True)
        guest_text = build_briefing(s, squad, False, has_project_workflow=True)
    for gone in ("move the parent to", "`issue_status {issue_id, status: \"in_review\"}`"):
        assert gone not in workflow_text, gone
    assert "Own the parent issue status — through its project workflow." in workflow_text
    # 授权与派发规则都在
    assert "run that block's Step done command" in workflow_text
    assert "do it even when no comment asked you to" in workflow_text
    flat = " ".join(workflow_text.split())
    assert "The parent stays at its current step while members work" in flat
    # 没工作流 / 只是被 @ 进来的 leader：各自的原样
    assert STATUS_OWNED.splitlines()[0] in plain_text and "in_progress" in plain_text
    assert STATUS_OWNED_WORKFLOW.splitlines()[0] not in plain_text
    assert "Do NOT change this issue's status" in guest_text
    assert "Step done" not in guest_text


def test_assigned_squad_leader_loop() -> None:
    e = Env()
    lead, worker = e.employee(name="Lead"), e.employee(name="Worker")
    sq = e.squad(lead)["id"]
    issue = e.issue(assignee_type="squad", assignee_id=sq)
    (first,) = e.runs_of(issue["id"])
    assert (first.employee_id, first.is_leader, first.squad_id) == (lead, True, sq)
    e.set_runs(issue["id"], "completed")
    # 成员不带 @ 的进展评论唤醒 leader
    w_run = e.run(worker, issue["id"])
    _, out = e.emp_comment(issue["id"], worker, "halfway there", run_id=w_run)
    assert out == [{"target_type": "squad", "target_id": sq, "status": "queued", "reason_code": "queued"}]
    woke = e.runs_of(issue["id"], status="queued")
    assert [(r.employee_id, r.is_leader, r.squad_id, r.trigger_source) for r in woke] == [
        (lead, True, sq, "issue_assignee")]
    e.set_runs(issue["id"], "completed")
    # 只含任务链接照常唤醒
    other = e.issue()
    _, out = e.emp_comment(issue["id"], worker, f"see [ACM-9](mention://issue/{other['id']})", run_id=w_run)
    assert [o["status"] for o in out] == ["queued"]
    e.set_runs(issue["id"], "completed")
    # 通知真人评审的同时，把员工的进展交回给队长。
    _, out = e.emp_comment(issue["id"], worker, f"{m('member', e.bob['id'])} please review", run_id=w_run)
    assert out == [{"target_type": "squad", "target_id": sq, "status": "queued", "reason_code": "queued"}]
    (run,) = e.runs_of(issue["id"], status="queued")
    assert (run.employee_id, run.is_leader, run.squad_id) == (lead, True, sq)
    e.set_runs(issue["id"], "completed")
    # leader 自己的评论（出自 leader 运行）不唤醒自己
    l_run = e.run(lead, issue["id"], leader_of=sq)
    assert e.emp_comment(issue["id"], lead, "delegated", run_id=l_run)[1] == []
    assert e.runs_of(issue["id"], status="queued") == []


def test_guest_squad_leader_loop() -> None:
    e = Env()
    owner_emp, lead, worker = e.employee(name="Owner"), e.employee(name="Lead"), e.employee(name="Worker")
    sq = e.squad(lead)["id"]
    issue = e.issue(assignee_type="employee", assignee_id=owner_emp)
    e.set_runs(issue["id"], "completed")
    # 有人 @小队 → leader 以 guest 身份派活
    l_run = e.run(lead, issue["id"], leader_of=sq)
    delegation, _ = e.emp_comment(issue["id"], lead, f"{m('employee', worker)} take this", run_id=l_run)
    e.set_runs(issue["id"], "completed")
    # worker 在派活评论下回复（它的运行由这条派活评论触发）→ 唤醒那个 leader，带小队
    w_run = e.run(worker, issue["id"], trigger_comment_id=delegation)
    _, out = e.emp_comment(issue["id"], worker, "done", run_id=w_run, parent_id=delegation)
    assert out == [{"target_type": "squad", "target_id": sq, "status": "queued", "reason_code": "queued"}]
    (run,) = e.runs_of(issue["id"], status="queued")
    assert (run.employee_id, run.is_leader, run.squad_id, run.trigger_source) == (lead, True, sq, "thread_parent")
    e.set_runs(issue["id"], "completed")
    # 顶层评论（不是回复派活）不走 guest，负责人不是小队 → 谁也不唤醒
    assert e.emp_comment(issue["id"], worker, "fyi", run_id=w_run)[1] == []
    # 小队归档后，认出是 guest 派活也不再唤醒
    e.call("DELETE", f"/squads/{sq}")
    assert e.emp_comment(issue["id"], worker, "again", run_id=w_run, parent_id=delegation)[1] == []


def test_squad_activity_tool() -> None:
    e = Env()
    lead, worker = e.employee(name="Lead"), e.employee(name="Worker")
    sq = e.squad(lead)["id"]
    issue = e.issue(assignee_type="squad", assignee_id=sq)
    other = e.issue()
    l_run = e.run(lead, issue["id"], leader_of=sq)
    token = e.token(l_run, lead)
    r = e.tool(token, "squad_activity", {"issue_id": issue["identifier"], "outcome": "no_action", "reason": "fyi"})
    assert r.status_code == 200, r.text
    with e.h.ctx.session() as s:
        act = s.scalar(select(tm.TeamActivity).where(tm.TeamActivity.action == "squad_leader_evaluated"))
        assert (act.actor_type, act.actor_id, act.issue_id) == ("employee", lead, issue["id"])
        assert act.details_json == {"squad_id": sq, "run_id": l_run, "outcome": "no_action", "reason": "fyi"}
        assert s.get(tm.TeamRun, l_run).context_json["squad_no_action"] is True
    assert e.tool(token, "squad_activity", {"issue_id": issue["id"], "outcome": "maybe"}).status_code == 400
    wrong = e.tool(token, "squad_activity", {"issue_id": other["id"], "outcome": "action"})
    assert wrong.status_code == 400 and issue["id"] in wrong.json()["error"]
    w_token = e.token(e.run(worker, issue["id"]), worker)
    assert "not a squad leader task" in e.tool(w_token, "squad_activity",
                                               {"issue_id": issue["id"], "outcome": "action"}).json()["error"]
    with e.h.ctx.session() as s:
        s.get(tm.TeamSquad, sq).leader_id = worker
    assert e.tool(token, "squad_activity", {"issue_id": issue["id"], "outcome": "action"}).status_code == 403


def test_squad_read_and_manage_tools() -> None:
    e = Env()
    lead, worker = e.employee(name="Lead"), e.employee(name="Worker")
    token = e.token(e.run(lead, e.issue()["id"]), lead)  # 员工所有者是 alice（owner）

    def ok(name: str, args: dict) -> Any:
        r = e.tool(token, name, args)
        assert r.status_code == 200, r.text
        return r.json()["result"]

    created = ok("squad_create", {"name": "Core", "leader": "Lead"})
    assert created["creator_id"] == e.alice["id"]
    assert [s["name"] for s in ok("squad_list", {})["squads"]] == ["Core"]
    ok("squad_member_add", {"squad_id": "Core", "member_id": worker, "type": "employee", "role": "fe"})
    assert ok("squad_member_set_role", {"squad_id": created["id"], "member_id": worker, "member_type": "employee",
                                        "role": "be"})["role"] == "be"
    got = ok("squad_get", {"squad_id": created["id"]})
    assert [(x["member_id"], x["role"]) for x in got["members"]] == [(lead, "leader"), (worker, "be")]
    assert [x["member_id"] for x in ok("squad_member_list", {"squad_id": "core"})["members"]] == [lead, worker]
    assert ok("squad_update", {"squad_id": "Core", "instructions": "be terse"})["instructions"] == "be terse"
    assert e.tool(token, "squad_member_remove", {"squad_id": "Core", "member_id": lead,
                                                 "type": "employee"}).status_code == 400
    ok("squad_member_remove", {"squad_id": "Core", "member_id": worker, "type": "employee"})
    assert ok("squad_delete", {"squad_id": "Core"})["archived_at"]
    assert e.tool(token, "squad_get", {"squad_id": "nope"}).status_code == 404


def test_squad_issue_created_active_queues_leader_now() -> None:
    """非 backlog 的任务一建好就指派给小队，leader 立刻入队；backlog 不入队；suppress_run（演示数据）也不入队。"""
    e = Env()
    lead = e.employee(name="Lead")
    sq = e.squad(lead)["id"]
    for status in ("todo", "in_progress"):
        issue = e.issue(assignee_type="squad", assignee_id=sq, status=status)
        (run,) = e.runs_of(issue["id"])
        assert (run.employee_id, run.is_leader, run.squad_id, run.status) == (lead, True, sq, "queued")
    assert e.runs_of(e.issue(assignee_type="squad", assignee_id=sq, status="backlog")["id"]) == []
    assert e.runs_of(e.issue(assignee_type="squad", assignee_id=sq, suppress_run=True)["id"]) == []


def test_squad_prompts_leader_delivers_members_leave_status() -> None:
    e = Env()
    lead, worker = e.employee(name="Lead"), e.employee(name="Worker")
    sq = e.squad(lead)["id"]
    e.call("POST", f"/squads/{sq}/members", json={"member_type": "employee", "member_id": worker})
    owned = e.issue(assignee_type="squad", assignee_id=sq, suppress_run=True)
    plain = e.issue(suppress_run=True)
    lead_run = e.run(lead, owned["id"], leader_of=sq)
    worker_run = e.run(worker, owned["id"])
    plain_run = e.run(worker, plain["id"])
    with e.h.ctx.session() as s:
        build = e.h.ctx.services["prompts"].build
        brief = build(s, s.get(tm.TeamRun, lead_run))["brief"]
        # 评论里写界面上的状态名，不露 in_review 这种键；收尾 @ 验收人
        assert "待验收" in brief and "Status keys belong only in `issue_status` calls." in brief
        assert "@mentions the issue's reporter for acceptance" in brief
        prompt = build(s, s.get(tm.TeamRun, lead_run))["prompt"]
        assert f"[Squad delivery]\nReporter to @mention for acceptance in the comment that moves this issue to " \
            f"`in_review`: `[@Alice](mention://member/{e.alice['id']})`" in prompt
        assert "[Squad-owned issue]" not in prompt
        # 成员：状态归 leader，不自己推 in_review
        prompt = build(s, s.get(tm.TeamRun, worker_run))["prompt"]
        assert "[Squad-owned issue]\nThis issue is assigned to the squad **Delivery**; its leader Lead owns the " \
            "issue status. Do not call `issue_status` on this issue" in prompt
        assert "[Squad delivery]" not in prompt
        assert "[Squad" not in build(s, s.get(tm.TeamRun, plain_run))["prompt"]


def test_squad_avatar_emoji_and_preset_pass_but_images_and_links_are_checked() -> None:
    e = Env()
    open_ = e.employee(name="Lead")
    assert e.squad(open_, e.bob, avatar="🚀")["avatar"] == "🚀"
    assert e.squad(open_, e.bob, name="Preset", avatar="preset:steins-gate/08-moeka")["avatar"] == "preset:steins-gate/08-moeka"
    png = "data:image/png;base64," + base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"x" * 32).decode()
    assert e.squad(open_, e.bob, name="Pic", avatar=png)["avatar"] == png
    too_big = "data:image/png;base64," + "A" * (256 * 1024 * 4 // 3 + 8)
    for bad, code in (("https://evil.example/a.png", "team_avatar_invalid"),
                      ("data:image/svg+xml;base64,PHN2Zz4=", "team_avatar_invalid"),
                      (too_big, "team_avatar_too_large")):
        r = e.raw("POST", f"/spaces/{e.space}/squads", e.bob, json={"name": "Bad", "leader_id": open_, "avatar": bad})
        assert (r.status_code, r.json().get("code")) == (400, code), bad[:40]


def test_direct_handoff_routes_to_member_then_returns_to_leader() -> None:
    e = Env()
    lead, first, second = e.employee(name="Lead"), e.employee(name="First"), e.employee(name="Second")
    squad = e.squad(lead, collaboration_mode="direct")
    assert squad["collaboration_mode"] == "direct"
    for emp in (first, second):
        e.call("POST", f"/squads/{squad['id']}/members", json={"member_type": "employee", "member_id": emp})
    issue_id = e.issue(assignee_type="squad", assignee_id=squad["id"])["id"]
    e.set_runs(issue_id, "completed")
    start = e.run(first, issue_id)
    _, outcomes = e.emp_comment(issue_id, first, m("employee", second), run_id=start)
    assert [row["target_id"] for row in outcomes] == [second]
    [second_run] = [row for row in e.runs_of(issue_id, status="queued") if row.employee_id == second]
    assert second_run.trigger_source == "squad_handoff_direct"
    with e.h.ctx.session() as session:
        from awb_cp.team.squads import brief_extension

        brief = brief_extension(session, session.get(tm.TeamRun, second_run.id))
        assert "[Squad member brief]" in brief and "First" in brief
    e.set_runs(issue_id, "completed")
    start = e.run(second, issue_id)
    _, outcomes = e.emp_comment(issue_id, second, "finished", run_id=start)
    assert [row["target_id"] for row in outcomes] == [squad["id"]]
    [back] = e.runs_of(issue_id, status="queued")
    assert back.employee_id == lead and back.trigger_source == "squad_handoff_return"


def test_direct_member_failure_returns_only_to_the_leader() -> None:
    e = Env()
    lead, first, second = e.employee(name="Lead"), e.employee(name="First"), e.employee(name="Second")
    squad = e.squad(lead, collaboration_mode="direct")
    for emp in (first, second):
        e.call("POST", f"/squads/{squad['id']}/members", json={"member_type": "employee", "member_id": emp})
    issue_id = e.issue(assignee_type="squad", assignee_id=squad["id"])["id"]
    e.set_runs(issue_id, "completed")
    first_run = e.run(first, issue_id)
    e.emp_comment(issue_id, first, m("employee", second), run_id=first_run)
    [second_run] = [row for row in e.runs_of(issue_id, status="queued") if row.employee_id == second]
    with e.h.ctx.session() as session:
        run = session.get(tm.TeamRun, second_run.id)
        run.status = "running"
        run.max_attempts = 1
        e.h.ctx.services["runs"].fail(session, run, "agent_error.engine_auth", "fixture failure")
    assert [(row.employee_id, row.trigger_source) for row in e.runs_of(issue_id, status="queued")] == [
        (lead, "squad_handoff_return"),
    ]


def test_adding_employee_mention_by_edit_obeys_the_daily_handoff_limit() -> None:
    e = Env()
    lead, first, second = e.employee(name="Lead"), e.employee(name="First"), e.employee(name="Second")
    squad = e.squad(lead, collaboration_mode="direct")
    for emp in (first, second):
        e.call("POST", f"/squads/{squad['id']}/members", json={"member_type": "employee", "member_id": emp})
    issue_id = e.issue(assignee_type="squad", assignee_id=squad["id"])["id"]
    e.set_runs(issue_id, "completed")
    with e.h.ctx.session() as session:
        from awb_cp.team.core import record_activity

        for _ in range(20):
            record_activity(session, space_id=e.space, issue_id=issue_id, actor_type="employee", actor_id=first,
                            action="squad_member_handoff",
                            details={"squad_id": squad["id"], "to": second, "reason": "direct"})
    run_id = e.run(first, issue_id)
    comment, _ = e.emp_comment(issue_id, first, m("member", e.bob["id"]), run_id=run_id)
    out = e.tool(e.token(run_id, first), "issue_comment_update",
                 {"comment_id": comment, "content": f"{m('member', e.bob['id'])} {m('employee', second)}"})
    assert out.status_code == 200, out.text
    assert [(row.employee_id, row.trigger_source) for row in e.runs_of(issue_id, status="queued")] == [
        (lead, "squad_handoff_return"),
    ]


def test_member_brief_preview_matches_both_collaboration_modes() -> None:
    e = Env()
    lead, member = e.employee(name="Lead"), e.employee(name="Reviewer")
    squad = e.squad(lead, instructions="Run the checks.")
    path = f"/squads/{squad['id']}"
    e.call("POST", f"{path}/members", json={"member_type": "employee", "member_id": member, "role": "QA"})
    issue = e.issue(assignee_type="squad", assignee_id=squad["id"])
    run_id = e.run(member, issue["id"])
    preview_path = f"{path}/members/{member}/brief"
    for mode in ("leader", "direct"):
        e.call("PATCH", path, json={"collaboration_mode": mode})
        with e.h.ctx.session() as session:
            runtime = brief_extension(session, session.get(tm.TeamRun, run_id))
        preview = e.call("GET", preview_path)["brief"]
        assert preview == runtime
        assert "Your role: QA" in preview and "Run the checks." in preview
        assert f"mention://employee/{member}" not in preview
        if mode == "direct":
            assert "3 rounds" in preview and "20 direct handoffs" in preview
        else:
            assert "the leader can decide" in preview
    assert e.raw("GET", preview_path, e.bob).status_code == 403
