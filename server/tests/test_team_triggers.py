"""第 9 项：触发与路由。经真实的 issues / comments HTTP 接口驱动，断言入队的运行与 trigger_outcomes。"""

from __future__ import annotations

import uuid
from types import SimpleNamespace
from typing import Any

from sqlalchemy import select

from awb_cp.team import models as tm
from awb_cp.team.core import iso, iso_after, new_id, new_token, sha256_hex
from team_harness import TeamHarness


class Env:
    def __init__(self, harness: TeamHarness | None = None) -> None:
        self.h = h = harness or TeamHarness()
        self.alice, self.bob, self.carol = h.add_user("alice"), h.add_user("bob"), h.add_user("carol")
        self.space = h.client.post("/team/v1/spaces", json={"name": "Acme", "slug": "acme"},
                                   headers=self.alice["headers"]).json()["result"]["id"]
        for user in (self.bob, self.carol):
            h.client.post(f"/team/v1/spaces/{self.space}/members", json={"user_id": user["id"], "role": "member"},
                          headers=self.alice["headers"])
        self.runs = h.ctx.services["runs"]

    def req(self, method: str, path: str, user: dict | None = None, **kw: Any) -> Any:
        r = self.h.client.request(method, f"/team/v1{path}", headers=(user or self.alice)["headers"], **kw)
        assert r.status_code == 200, r.text
        return r.json()["result"]

    def employee(self, owner: dict | None = None, *, access: str = "space", members: list[str] | None = None,
                 name: str = "Bot") -> str:
        ai = self.h.store.create_user(username=f"emp_{uuid.uuid4().hex[:8]}", password="x", kind="ai")
        with self.h.ctx.session() as s:
            s.add(tm.TeamEmployee(model="m", user_id=ai["id"], space_id=self.space, owner_id=(owner or self.alice)["id"],
                                  name=name, avatar="", engine="claude", access=access,
                                  access_members_json=members or [], starters_json=[], custom_env_json={},
                                  mcp_config_json={}, created_at=iso(), updated_at=iso()))
        return ai["id"]

    def squad(self, leader: str) -> str:
        sid = new_id("tsq")
        with self.h.ctx.session() as s:
            s.add(tm.TeamSquad(id=sid, space_id=self.space, name="Sq", leader_id=leader, creator_id=self.alice["id"],
                               created_at=iso(), updated_at=iso()))
        return sid

    def issue(self, user: dict | None = None, **body: Any) -> dict:
        return self.req("POST", f"/spaces/{self.space}/issues", user, json={"title": "T", "allow_duplicate": True, **body})

    def patch(self, issue_id: str, user: dict | None = None, **body: Any) -> dict:
        return self.req("PATCH", f"/issues/{issue_id}", user, json=body)

    def comment(self, issue_id: str, content: str, user: dict | None = None, **body: Any) -> dict:
        return self.req("POST", f"/issues/{issue_id}/comments", user, json={"content": content, **body})

    def emp_comment(self, issue_id: str, emp: str, content: str, *, run_id: str | None = None,
                    parent_id: str | None = None) -> list[dict]:
        outcomes: list[dict] = []
        with self.h.ctx.session() as s:
            self.h.ctx.services["comments"].create_comment(
                s, self.h.ctx, issue_id=issue_id, actor_type="employee", actor_id=emp, content=content,
                parent_id=parent_id, run_id=run_id, outcomes=outcomes)
        return outcomes

    def runs_of(self, issue_id: str, **where: Any) -> list[tm.TeamRun]:
        with self.h.ctx.session() as s:
            q = select(tm.TeamRun).where(tm.TeamRun.issue_id == issue_id)
            for k, v in where.items():
                q = q.where(getattr(tm.TeamRun, k) == v)
            rows = list(s.scalars(q.order_by(tm.TeamRun.created_at)))
            s.expunge_all()
            return rows

    def queued(self, issue_id: str) -> list[tm.TeamRun]:
        """还排着队的运行（去重看的是这个，不是历史条数）。"""
        return self.runs_of(issue_id, status="queued")

    def cancel_all(self, issue_id: str) -> None:
        with self.h.ctx.session() as s:
            self.runs.cancel_for(s, issue_id=issue_id)

    def set_run(self, run_id: str, **fields: Any) -> None:
        with self.h.ctx.session() as s:
            run = s.get(tm.TeamRun, run_id)
            for k, v in fields.items():
                setattr(run, k, v)

    def fake_run(self, emp: str, issue_id: str, originator: str | None, status: str = "running") -> str:
        with self.h.ctx.session() as s:
            res = self.runs.enqueue(s, employee_id=emp, trigger_source="assign", issue_id=issue_id,
                                    originator_user_id=originator)
            s.get(tm.TeamRun, res["run_id"]).status = status
        return res["run_id"]

    def edit_via_run(self, run_id: str, comment_id: str, content: str) -> dict:
        token = new_token("trt")
        with self.h.ctx.session() as session:
            run = session.get(tm.TeamRun, run_id)
            session.add(tm.TeamRunToken(token_hash=sha256_hex(token), run_id=run.id, employee_id=run.employee_id,
                                        space_id=run.space_id, expires_at=iso_after(60), created_at=iso()))
        response = self.h.client.post("/team/node/v1/tool", headers=self.h.default_node["headers"], json={
            "token": token, "name": "issue_comment_update", "args": {"comment_id": comment_id, "content": content},
        })
        assert response.status_code == 200, response.text
        return response.json()["result"]


def m(kind: str, ident: str, label: str = "x") -> str:
    return f"[@{label}](mention://{kind}/{ident})"


def test_assignment_triggers_and_backlog_parks(caplog) -> None:
    e = Env()
    emp, emp2 = e.employee(), e.employee()
    a = e.issue(assignee_type="employee", assignee_id=emp)
    assert a["trigger_outcomes"] == [{"target_type": "employee", "target_id": emp, "status": "queued",
                                      "reason_code": "queued"}]
    (run,) = e.runs_of(a["id"])
    assert (run.employee_id, run.trigger_source, run.originator_user_id) == (emp, "assign", e.alice["id"])
    # backlog：分配不触发；移到非终态才触发；直接从 backlog 到 done 不触发
    with caplog.at_level("DEBUG", logger="awb_cp.team.triggers"):
        b = e.issue(assignee_type="employee", assignee_id=emp, status="backlog")
    assert f"issue_id={b['id']} target_type=employee target_id={emp} reason=issue_in_backlog" in caplog.text
    assert b["trigger_outcomes"] == [{"target_type": "employee", "target_id": emp, "status": "deferred",
                                      "reason_code": "issue_in_backlog"}]
    assert e.runs_of(b["id"]) == []
    assert e.patch(b["id"], status="done")["trigger_outcomes"] == []
    c = e.issue(assignee_type="employee", assignee_id=emp, status="backlog")
    assert e.patch(c["id"], status="todo")["trigger_outcomes"][0]["status"] == "queued"
    assert e.runs_of(c["id"])[0].trigger_source == "status"
    # 换负责人：新负责人入队，旧运行不取消
    assert e.patch(a["id"], assignee_type="employee", assignee_id=emp2)["trigger_outcomes"][0]["target_id"] == emp2
    assert [(r.employee_id, r.status) for r in e.runs_of(a["id"])] == [(emp, "queued"), (emp2, "queued")]
    # 负责人是人：不起运行
    d = e.issue(assignee_type="member", assignee_id=e.bob["id"])
    assert d["trigger_outcomes"] == [] and e.runs_of(d["id"]) == []


def test_dont_start_yet_and_self_loop() -> None:
    e = Env()
    emp = e.employee()
    a = e.issue(assignee_type="employee", assignee_id=emp, suppress_run=True)
    paused = [{"target_type": "employee", "target_id": emp, "status": "deferred", "reason_code": "run_suppressed"}]
    assert a["trigger_outcomes"] == paused and e.runs_of(a["id"]) == []
    b = e.issue(assignee_type="employee", assignee_id=emp, status="backlog")
    assert e.patch(b["id"], status="todo", suppress_run=True)["trigger_outcomes"] == paused
    assert e.runs_of(b["id"]) == []
    # 数字员工把自己正在跑的任务移出 backlog：自循环，不再入队
    c = e.issue(assignee_type="employee", assignee_id=emp, status="backlog")
    run = e.fake_run(emp, c["id"], e.alice["id"])
    outcomes: list[dict] = []
    with e.h.ctx.session() as s:
        e.h.ctx.services["issues"].update_issue(s, e.h.ctx, c["id"], actor_type="employee", actor_id=emp,
                                                fields={"status": "in_progress"}, run_id=run, outcomes=outcomes)
    assert outcomes == [{"target_type": "employee", "target_id": emp, "status": "deferred",
                         "reason_code": "already_active"}]
    assert [r.id for r in e.runs_of(c["id"])] == [run]
    other = e.employee()
    d = e.issue(assignee_type="squad", assignee_id=e.squad(other), status="backlog")
    run = e.fake_run(emp, d["id"], e.alice["id"])
    with e.h.ctx.session() as s:
        e.h.ctx.services["issues"].update_issue(s, e.h.ctx, d["id"], actor_type="employee", actor_id=emp,
                                                fields={"status": "in_progress"}, run_id=run)
    assert [(r.employee_id, r.is_leader, r.trigger_source) for r in e.queued(d["id"])] == [(other, True, "status")]


def test_squad_assignee_runs_leader() -> None:
    e = Env()
    leader = e.employee()
    sq = e.squad(leader)
    a = e.issue(assignee_type="squad", assignee_id=sq)
    assert a["trigger_outcomes"] == [{"target_type": "squad", "target_id": sq, "status": "queued",
                                      "reason_code": "queued"}]
    (run,) = e.runs_of(a["id"])
    assert (run.employee_id, run.is_leader, run.squad_id) == (leader, True, sq)
    # 顶层评论兜底给小队 leader
    e.cancel_all(a["id"])
    e.comment(a["id"], "status?")
    assert e.runs_of(a["id"], status="queued")[0].trigger_source == "issue_assignee"


    # 线程里的普通排队运行升级成当前小队的队长运行。
    b = e.issue()
    root = e.comment(b["id"], m("employee", leader))
    (ordinary,) = e.queued(b["id"])
    assert not ordinary.is_leader
    e.patch(b["id"], assignee_type="squad", assignee_id=sq, suppress_run=True)
    out = e.comment(b["id"], m("employee", leader), parent_id=root["id"])["trigger_outcomes"]
    assert out == [{"target_type": "employee", "target_id": leader, "status": "coalesced",
                    "reason_code": "coalesced"}]
    (promoted,) = e.queued(b["id"])
    assert (promoted.id, promoted.is_leader, promoted.squad_id) == (ordinary.id, True, sq)


def test_access_tiers_and_upstream_human() -> None:
    e = Env()
    private = e.employee(access="private")
    listed = e.employee(access="members", members=[e.bob["id"]])
    open_ = e.employee(access="space")
    issue = e.issue()
    out = e.comment(issue["id"], f"{m('employee', private)} {m('employee', listed)} {m('employee', open_)}",
                    e.bob)["trigger_outcomes"]
    assert {(o["target_id"], o["status"], o.get("reason_code")) for o in out} == {
        (private, "blocked", "invocation_not_allowed"), (listed, "queued", "queued"), (open_, "queued", "queued")}
    out = e.comment(issue["id"], m("employee", listed), e.carol)["trigger_outcomes"]
    assert out == [{"target_type": "employee", "target_id": listed, "status": "blocked",
                    "reason_code": "invocation_not_allowed"}]
    # 小队 leader 是 alice 的私有员工：bob 不能分配给小队（validate_assignee）；已是小队的任务被 bob 移出 backlog 时触发被挡
    sq = e.squad(private)
    r = e.h.client.post(f"/team/v1/spaces/{e.space}/issues", headers=e.bob["headers"],
                        json={"title": "T", "assignee_type": "squad", "assignee_id": sq})
    assert r.status_code == 403 and r.json()["code"] == "team_invoke_forbidden"
    parked = e.issue(assignee_type="squad", assignee_id=sq, status="backlog")
    out = e.patch(parked["id"], e.bob, status="todo")["trigger_outcomes"]
    assert out == [{"target_type": "squad", "target_id": sq, "status": "blocked",
                    "reason_code": "invocation_not_allowed"}]
    # 数字员工 @ 别的员工：按它这次运行最上游的人校验
    other = e.issue()
    by_bob = e.fake_run(open_, other["id"], e.bob["id"])
    assert e.emp_comment(other["id"], open_, m("employee", private), run_id=by_bob)[0]["reason_code"] == \
        "invocation_not_allowed"
    by_alice = e.fake_run(open_, issue["id"], e.alice["id"])
    assert e.emp_comment(other["id"], open_, m("employee", private), run_id=by_alice)[0]["status"] == "queued"
    run = e.runs_of(other["id"], employee_id=private)[0]
    assert run.originator_user_id == e.alice["id"] and run.trigger_source == "mention"
    # 别的团队空间的员工 id、归档的员工
    assert e.comment(issue["id"], m("employee", "nobody"))["trigger_outcomes"][0]["reason_code"] == \
        "invocation_not_allowed"
    with e.h.ctx.session() as s:
        s.get(tm.TeamEmployee, open_).archived_at = iso()
    assert e.comment(issue["id"], m("employee", open_))["trigger_outcomes"][0]["reason_code"] == "target_unavailable"
    with e.h.ctx.session() as s:
        s.get(tm.TeamEmployee, private).archived_at = iso()
    assert e.comment(issue["id"], m("employee", private), e.bob)["trigger_outcomes"][0]["reason_code"] == \
        "invocation_not_allowed"


def test_note_all_and_member_mentions_close_implicit_routing() -> None:
    e = Env()
    emp, other = e.employee(), e.employee()
    issue = e.issue(assignee_type="employee", assignee_id=emp)
    e.cancel_all(issue["id"])
    assert e.comment(issue["id"], f"/note {m('employee', other)} remember")["trigger_outcomes"] == []
    assert e.comment(issue["id"], f"{m('all', 'all', 'all')} heads up")["trigger_outcomes"] == []
    assert e.comment(issue["id"], f"{m('member', e.bob['id'])} can you look")["trigger_outcomes"] == []
    assert e.runs_of(issue["id"], status="queued") == []
    # @all 不吞显式 @员工
    out = e.comment(issue["id"], f"{m('all', 'all', 'all')} {m('employee', other)}")["trigger_outcomes"]
    assert [o["target_id"] for o in out] == [other]
    # 不带提及的顶层评论 → 负责人
    e.comment(issue["id"], "please continue")
    assert {r.employee_id for r in e.runs_of(issue["id"], status="queued")} == {emp, other}
    assert e.runs_of(issue["id"], employee_id=emp, status="queued")[0].trigger_source == "issue_assignee"


def test_reply_routing_thread_continuation_and_fallback() -> None:
    e = Env()
    owner, helper, third = e.employee(), e.employee(), e.employee()
    issue = e.issue(assignee_type="employee", assignee_id=owner)
    e.cancel_all(issue["id"])
    # 回复数字员工的评论 → 交给那个员工（不是负责人）
    e.emp_comment(issue["id"], helper, "I did part of it")
    with e.h.ctx.session() as s:
        helper_comment = s.scalars(select(tm.TeamComment).where(tm.TeamComment.author_id == helper)).one().id
    out = e.comment(issue["id"], "thanks, also X", parent_id=helper_comment)["trigger_outcomes"]
    assert [(o["target_id"], o["status"]) for o in out] == [(helper, "queued")]
    assert e.runs_of(issue["id"], employee_id=helper)[0].trigger_source == "thread_parent"
    e.cancel_all(issue["id"])
    # 根评论显式 @ 了某员工：线程里的回复继续交给它
    root = e.comment(issue["id"], f"{m('employee', third)} investigate")
    e.cancel_all(issue["id"])
    out = e.comment(issue["id"], "one more detail", e.bob, parent_id=root["id"])["trigger_outcomes"]
    assert [o["target_id"] for o in out] == [third]
    assert e.runs_of(issue["id"], status="queued")[0].trigger_source == "conversation_continuation"
    e.cancel_all(issue["id"])
    # 根评论没有 @，但负责人曾以它为触发跑过：回复交给负责人
    plain = e.comment(issue["id"], "what is the status")
    assert e.runs_of(issue["id"], status="queued")[0].trigger_comment_id == plain["id"]
    e.cancel_all(issue["id"])
    out = e.comment(issue["id"], "and the ETA?", e.bob, parent_id=plain["id"])["trigger_outcomes"]
    assert [o["target_id"] for o in out] == [owner]
    e.cancel_all(issue["id"])
    # 人与人之间的回复（线程里没有数字员工）不走负责人兜底
    with e.h.ctx.session() as s:
        cid = new_id("tcm")
        s.add(tm.TeamComment(id=cid, issue_id=issue["id"], space_id=e.space, author_type="member",
                             author_id=e.bob["id"], content="side note", thread_root_id=cid,
                             suppressed_employee_ids_json=[], created_at=iso(), updated_at=iso()))
    assert e.comment(issue["id"], "agreed", parent_id=cid)["trigger_outcomes"] == []
    assert e.runs_of(issue["id"], status="queued") == []
    # suppress_employee_ids：作者取消勾选的员工不触发
    assert e.comment(issue["id"], "go", suppress_employee_ids=[owner])["trigger_outcomes"] == []


def test_employee_comment_only_explicit_mentions_and_dedupe() -> None:
    e = Env()
    emp, other = e.employee(), e.employee()
    issue = e.issue(assignee_type="employee", assignee_id=emp)
    e.cancel_all(issue["id"])
    assert e.emp_comment(issue["id"], other, "progress update") == []
    assert e.runs_of(issue["id"], status="queued") == []
    assert [o["target_id"] for o in e.emp_comment(issue["id"], other, f"{m('employee', emp)} your turn")] == [emp]
    e.cancel_all(issue["id"])
    # 同一员工多次指到只跑一次；@小队 把普通 @ 升级成 leader 运行，两个目标各一条 outcome
    sq = e.squad(other)
    out = e.comment(issue["id"], f"{m('employee', other)} {m('squad', sq)} {m('employee', other, 'again')}")
    assert [(o["target_type"], o["status"]) for o in out["trigger_outcomes"]] == [("employee", "queued"),
                                                                                  ("squad", "queued")]
    (run,) = e.runs_of(issue["id"], status="queued")
    assert (run.employee_id, run.is_leader, run.squad_id, run.trigger_source) == (other, True, sq,
                                                                                   "mention_squad_leader")
    # leader @ 自己的小队不再唤醒自己
    e.cancel_all(issue["id"])
    assert e.emp_comment(issue["id"], other, m("squad", sq)) == [
        {"target_type": "squad", "target_id": sq, "status": "blocked", "reason_code": "self_trigger_suppressed"}]


def test_self_mention_keeps_cross_issue_dispatch() -> None:
    e = Env()
    employee = e.employee()
    issue = e.issue()
    peer_issue = e.issue()
    run_id = e.fake_run(employee, issue["id"], e.alice["id"])
    args = m("employee", employee)
    assert e.emp_comment(issue["id"], employee, args, run_id=run_id)[0]["reason_code"] == "already_active"
    e.set_run(run_id, status="completed")
    assert e.emp_comment(issue["id"], employee, args, run_id=run_id)[0]["reason_code"] == "self_trigger_suppressed"
    assert [r.id for r in e.runs_of(issue["id"])] == [run_id]
    assert e.emp_comment(peer_issue["id"], employee, args, run_id=run_id)[0]["status"] == "queued"


def test_edit_only_triggers_newly_added_mentions() -> None:
    e = Env()
    a, b = e.employee(), e.employee()
    issue = e.issue()
    c = e.comment(issue["id"], f"{m('employee', a)} please")
    e.cancel_all(issue["id"])
    out = e.req("PATCH", f"/comments/{c['id']}", json={"content": f"{m('employee', a)} please, typo fixed"})
    assert out["trigger_outcomes"] == [] and e.runs_of(issue["id"], status="queued") == []
    out = e.req("PATCH", f"/comments/{c['id']}", json={"content": f"{m('employee', a)} {m('employee', b)} please"})
    assert [o["target_id"] for o in out["trigger_outcomes"]] == [b]
    assert [r.employee_id for r in e.runs_of(issue["id"], status="queued")] == [b]


def test_employee_edit_suppresses_same_issue_self_mention_using_its_own_permissions() -> None:
    e = Env()
    employee, private = e.employee(), e.employee(access="private")
    issue, other = e.issue()["id"], e.issue()["id"]
    original = e.fake_run(employee, other, e.alice["id"], status="completed")
    e.emp_comment(issue, employee, "before editing", run_id=original)
    with e.h.ctx.session() as session:
        comment_id = session.scalar(select(tm.TeamComment.id).where(tm.TeamComment.source_run_id == original))
    editor = e.fake_run(employee, issue, e.bob["id"])

    edited = e.edit_via_run(editor, comment_id, f"{m('employee', employee)} {m('employee', private)}")

    assert edited["source_run_id"] == original
    assert {o["target_id"]: (o["status"], o["reason_code"]) for o in edited["trigger_outcomes"]} == {
        employee: ("deferred", "already_active"), private: ("blocked", "invocation_not_allowed"),
    }
    assert [r.id for r in e.runs_of(issue)] == [editor]


def test_cross_issue_employee_edit_delegates_as_the_editor_run() -> None:
    e = Env()
    employee, private = e.employee(), e.employee(access="private")
    issue, other = e.issue()["id"], e.issue()["id"]
    original = e.fake_run(employee, issue, e.bob["id"], status="completed")
    e.emp_comment(issue, employee, "before editing", run_id=original)
    with e.h.ctx.session() as session:
        comment_id = session.scalar(select(tm.TeamComment.id).where(tm.TeamComment.source_run_id == original))
    editor = e.fake_run(employee, other, e.alice["id"])

    edited = e.edit_via_run(editor, comment_id, f"{m('employee', employee)} {m('employee', private)}")

    assert edited["source_run_id"] == original
    assert {(o["target_id"], o["status"]) for o in edited["trigger_outcomes"]} == {(employee, "queued"), (private, "queued")}
    queued = e.queued(issue)
    assert {r.employee_id for r in queued} == {employee, private}
    assert {(r.originator_user_id, r.delegated_from_run_id) for r in queued} == {(e.alice["id"], editor)}


def test_edit_suppress_replaces_the_comment_skip_list() -> None:
    e = Env()
    a, b = e.employee(), e.employee()
    issue = e.issue()
    c = e.comment(issue["id"], "draft")
    out = e.req("PATCH", f"/comments/{c['id']}", json={
        "content": f"{m('employee', a)} {m('employee', b)} draft", "suppress_employee_ids": [b]})
    assert [o["target_id"] for o in out["trigger_outcomes"]] == [a]
    assert out["suppressed_employee_ids"] == [b]
    # 不传就沿用记着的名单
    out = e.req("PATCH", f"/comments/{c['id']}", json={"content": f"{m('employee', a)} {m('employee', b)} final"})
    assert out["trigger_outcomes"] == [] and out["suppressed_employee_ids"] == [b]


def test_project_mention_is_a_link_not_a_trigger() -> None:
    e = Env()
    emp = e.employee()
    project = e.req("POST", f"/spaces/{e.space}/projects", json={"title": "Apollo"})
    ref = f"[Apollo](mention://project/{project['id']})"
    loose = e.issue()
    assert e.comment(loose["id"], f"see {ref}")["trigger_outcomes"] == [] and e.runs_of(loose["id"]) == []
    preview = e.req("POST", f"/issues/{loose['id']}/comments/trigger-preview", json={"content": f"see {ref}"})
    assert preview == {"employees": [], "blocked": []}
    # 和任务提及一样不挡默认路由：负责人照常被叫醒
    owned = e.issue(assignee_type="employee", assignee_id=emp, suppress_run=True)
    out = e.comment(owned["id"], f"see {ref}")["trigger_outcomes"]
    assert [(o["target_id"], o["status"]) for o in out] == [(emp, "queued")]


def test_restart_is_stop_then_comment() -> None:
    """「停止并重新开始」照 Multica 由客户端先停运行再发评论：停掉后这条评论直接起一次新运行，不排在旧的后面。"""
    e = Env()
    emp = e.employee()
    issue = e.issue(assignee_type="employee", assignee_id=emp)
    (run,) = e.runs_of(issue["id"])
    e.set_run(run.id, status="running")
    e.req("POST", f"/runs/{run.id}/cancel", e.bob)
    out = e.comment(issue["id"], "start over with this", e.bob)["trigger_outcomes"]
    assert out == [{"target_type": "employee", "target_id": emp, "status": "queued", "reason_code": "queued"}]
    assert [r.status for r in e.runs_of(issue["id"])] == ["cancelled", "queued"]


def test_steer_into_running_turn() -> None:
    e = Env()
    emp = e.employee()
    issue = e.issue(assignee_type="employee", assignee_id=emp)
    (run,) = e.runs_of(issue["id"])
    e.set_run(run.id, status="running")
    out = e.comment(issue["id"], "also handle Y", e.bob, steer_run_ids=[run.id])["trigger_outcomes"]
    assert out == [{"target_type": "employee", "target_id": emp, "status": "steered", "reason_code": "steered"}]
    with e.h.ctx.session() as s:
        sup = s.scalars(select(tm.TeamRunSupplement)).one()
        assert (sup.run_id, sup.author_id, sup.status) == (run.id, e.bob["id"], "pending")
    assert len(e.runs_of(issue["id"])) == 1
    # 运行已结束：不插话，照常入队
    e.set_run(run.id, status="completed")
    assert e.comment(issue["id"], "and Z", steer_run_ids=[run.id])["trigger_outcomes"][0]["status"] == "queued"



def test_pending_dedup_keys_on_review_head_sha() -> None:
    """TEN-356：待处理运行的合并键带上「当前在评审的提交」。

    同一个 SHA 上重复触发仍合并；HEAD 前进后新一轮评审照常入队。没有关联 PR 的任务退回 (issue, employee)。
    """
    e = Env()
    emp = e.employee()
    issue = e.issue(assignee_type="employee", assignee_id=emp)
    e.cancel_all(issue["id"])

    def add_pr(sha: str, number: int, state: str = "open", updated_at: str = "2026-10-01T00:00:00Z") -> None:
        with e.h.ctx.session() as s:
            s.add(tm.TeamPullRequest(id=f"tpr_{number}", space_id=e.space, connection_id="tvcs", repo="r/r",
                                     number=number, title="MR", body="", state=state,
                                     html_url=f"https://git.example/r/r/-/merge_requests/{number}",
                                     branch="b", head_sha=sha, author_login="bot", ci_state="", ci_url="",
                                     ci_sha="", pr_updated_at=updated_at,
                                     created_at="2026-10-01T00:00:00Z", updated_at="2026-10-01T00:00:00Z"))
            s.add(tm.TeamIssuePullRequest(issue_id=issue["id"], pull_request_id=f"tpr_{number}",
                                          linked_by_type="system", linked_by_id="", close_intent=False,
                                          excluded=False, linked_at="2026-10-01T00:00:00Z"))
            s.flush()

    def from_backlog(**body: Any) -> None:
        """状态触发只在「上一状态是 backlog」时发生（停放后的放行）。"""
        e.patch(issue["id"], status="backlog")
        e.patch(issue["id"], **body)

    # 没有 PR：状态触发照 (issue, employee) 合并
    from_backlog(status="todo")
    assert [r.trigger_source for r in e.queued(issue["id"])] == ["status"]
    from_backlog(status="todo")
    assert len(e.queued(issue["id"])) == 1  # 还排着队，不重复入队

    # 加上 PR aaaa：评审目标从「没有」变成 aaaa，旧的无 SHA 排队任务不再是同一目标 → 照常入队
    add_pr("aaaa", 1)
    from_backlog(status="todo")
    assert len(e.queued(issue["id"])) == 2
    assert e.queued(issue["id"])[-1].context_json == {"head_sha": "aaaa"}
    # 同一个 SHA 上再触发仍合并：这条已经是针对 aaaa 的排队任务
    from_backlog(status="todo")
    assert len(e.queued(issue["id"])) == 2

    # HEAD 前进到 bbbb：新一轮评审照常入队，旧提交那次不再挡路
    add_pr("bbbb", 2)
    from_backlog(status="todo")
    assert len(e.queued(issue["id"])) == 3
    assert e.queued(issue["id"])[-1].context_json == {"head_sha": "bbbb"}


def test_pending_wakeup_run_does_not_block_status_trigger() -> None:
    """唤醒自己的排队任务不该挡住状态 / 交接触发：它只是一条补齐任务，不是这一轮的评审。"""
    e = Env()
    emp = e.employee()
    issue = e.issue(assignee_type="employee", assignee_id=emp)
    e.cancel_all(issue["id"])
    e.patch(issue["id"], status="backlog")

    # 一条带 wakeup_id 的排队运行
    with e.h.ctx.session() as s:
        e.runs.enqueue(s, employee_id=emp, trigger_source="wakeup", issue_id=issue["id"],
                       context={"wakeup_id": "twu_1"})
    e.patch(issue["id"], status="todo")
    # wakeup 那条不算「待处理评审」，状态触发照常入队
    assert [r.trigger_source for r in e.queued(issue["id"])] == ["wakeup", "status"]


def test_child_done_wakes_parent_assignee_per_stage_once() -> None:
    e = Env()
    emp = e.employee()
    parent = e.issue(assignee_type="employee", assignee_id=emp)
    s1a = e.issue(parent_id=parent["id"], stage=1)
    s1b = e.issue(parent_id=parent["id"], stage=1)
    s2 = e.issue(parent_id=parent["id"], stage=2, status="backlog")
    e.cancel_all(parent["id"])

    def wakes() -> list[tm.TeamRun]:
        return e.runs_of(parent["id"], trigger_source="child_done")

    e.patch(s1a["id"], status="done")
    assert wakes() == []
    e.patch(s1b["id"], status="cancelled")
    (w1,) = wakes()
    assert w1.context_json["wakeup_system"] == "child_done" and w1.context_json["fingerprint"] == "stage:1"
    assert w1.handoff_note.startswith("Wakeup ") and "这条任务的子任务已经结束" in w1.handoff_note
    assert '"next_stage":2' in w1.handoff_note
    # 同一状态不重复唤醒
    e.patch(s1b["id"], status="done")
    e.patch(s1a["id"], title="renamed")
    assert len(wakes()) == 1
    e.cancel_all(parent["id"])
    e.patch(s2["id"], status="done")
    assert [r.context_json["fingerprint"] for r in wakes()] == ["stage:1", "all"]
    with e.h.ctx.session() as s:
        rule = s.scalars(select(tm.TeamWakeup).where(tm.TeamWakeup.issue_id == parent["id"])).one()
        assert (rule.system_rule, rule.condition_state, rule.fire_count) == ("child_done", "all", 2)
    # 重开再关：指纹先清空，再关上时重新唤醒
    e.cancel_all(parent["id"])
    e.patch(s2["id"], status="todo")
    e.patch(s2["id"], status="done")
    assert len(wakes()) == 3


def test_child_done_updates_progress_without_waking_when_adding_or_reopening() -> None:
    e = Env()
    employee = e.employee()
    parent = e.issue(assignee_type="employee", assignee_id=employee)
    phase1 = e.issue(parent_id=parent["id"], stage=1)
    e.cancel_all(parent["id"])

    def wakes() -> list[str]:
        return [r.context_json["fingerprint"] for r in e.runs_of(parent["id"], trigger_source="child_done")]

    e.patch(phase1["id"], status="done")
    assert wakes() == ["all"]
    e.cancel_all(parent["id"])

    phase2 = e.issue(parent_id=parent["id"], stage=2, status="backlog")
    assert wakes() == ["all"]
    e.patch(phase2["id"], status="done")
    assert wakes() == ["all", "all"]
    e.cancel_all(parent["id"])

    e.patch(phase2["id"], status="todo")
    assert wakes() == ["all", "all"]
    e.patch(phase2["id"], status="done")
    assert wakes() == ["all", "all", "all"]
    e.cancel_all(parent["id"])

    phase3 = e.issue(status="backlog")
    e.patch(phase3["id"], parent_id=parent["id"], stage=3)
    assert wakes() == ["all", "all", "all"]
    e.patch(phase3["id"], parent_id=None)
    assert wakes() == ["all", "all", "all", "all"]


def test_child_done_backlog_hold_disable_squad_and_member() -> None:
    e = Env()
    emp = e.employee()
    # 父任务在 backlog：攒着，离开 backlog 时唤醒
    parent = e.issue(assignee_type="employee", assignee_id=emp, status="backlog")
    child = e.issue(parent_id=parent["id"])
    e.patch(child["id"], status="done")
    assert e.runs_of(parent["id"]) == []
    e.patch(parent["id"], status="todo", suppress_run=True)
    assert [r.trigger_source for r in e.runs_of(parent["id"])] == ["child_done"]
    # 团队空间关掉规则；自定义指令
    with e.h.ctx.session() as s:
        s.get(tm.TeamSpace, e.space).settings_json = {"system_wakeup_child_done": False}
    p2 = e.issue(assignee_type="employee", assignee_id=emp, suppress_run=True)
    c2 = e.issue(parent_id=p2["id"])
    e.patch(c2["id"], status="done")
    assert e.runs_of(p2["id"]) == []
    with e.h.ctx.session() as s:
        s.get(tm.TeamSpace, e.space).settings_json = {"system_wakeup_child_done_instruction": "Merge the results."}
    sq = e.squad(emp)
    p3 = e.issue(assignee_type="squad", assignee_id=sq, suppress_run=True)
    c3 = e.issue(parent_id=p3["id"])
    e.patch(c3["id"], status="done")
    (run,) = e.runs_of(p3["id"])
    assert (run.is_leader, run.squad_id) == (True, sq) and "Instruction:\nMerge the results.\n" in run.handoff_note
    # 负责人是人 → 收件箱
    notes: list[dict] = []
    e.h.ctx.services["inbox"] = SimpleNamespace(notify=lambda s, **kw: notes.append(kw))
    p4 = e.issue(assignee_type="member", assignee_id=e.bob["id"])
    c4 = e.issue(parent_id=p4["id"], stage=1)
    e.patch(c4["id"], status="done")
    assert notes and notes[0]["type"] == "children_done" and notes[0]["recipient_id"] == e.bob["id"]


def test_previews_match_real_paths() -> None:
    e = Env()
    emp, private = e.employee(name="Eve"), e.employee(access="private")
    issue = e.issue(assignee_type="employee", assignee_id=emp, suppress_run=True)

    def preview(content: str, user: dict | None = None, **body: Any) -> dict:
        return e.req("POST", f"/issues/{issue['id']}/comments/trigger-preview", user,
                     json={"content": content, **body})

    p = preview("hello")
    assert p["employees"] == [{"id": emp, "name": "Eve", "source": "issue_assignee",
                               "reason": "Current issue assignment will trigger this employee."}]
    assert preview("/note hello")["employees"] == [] and preview("")["employees"] == []
    p = preview(f"{m('employee', private)} {m('employee', emp)}", e.bob)
    assert [x["id"] for x in p["employees"]] == [emp]
    assert p["blocked"] == [{"target_type": "employee", "target_id": private, "status": "blocked",
                             "reason_code": "invocation_not_allowed"}]
    # 与真实发评论一致；预览无副作用
    assert e.runs_of(issue["id"]) == []
    real = e.comment(issue["id"], f"{m('employee', private)} {m('employee', emp)}", e.bob)["trigger_outcomes"]
    assert [(o["target_id"], o["status"]) for o in real] == [(private, "blocked"), (emp, "queued")]
    # 编辑预览只算新增提及
    c = e.comment(issue["id"], f"{m('employee', emp)} x")
    assert preview(f"{m('employee', emp)} y", editing_comment_id=c["id"])["employees"] == []
    # 任务预览：分配 / 移出 backlog / 新建，与真实写入一致
    other = e.employee()
    t = e.req("POST", f"/spaces/{e.space}/issues/trigger-preview",
              json={"issue_ids": [issue["id"]], "assignee_type": "employee", "assignee_id": other})
    assert t == {"triggers": [{"issue_id": issue["id"], "employee_id": other, "source": "assign"}], "total_count": 1}
    assert e.req("POST", f"/spaces/{e.space}/issues/trigger-preview",
                 json={"issue_ids": [issue["id"]], "assignee_type": "employee", "assignee_id": private},
                 user=e.bob)["total_count"] == 0
    parked = e.issue(assignee_type="employee", assignee_id=emp, status="backlog")
    t = e.req("POST", f"/spaces/{e.space}/issues/trigger-preview", json={"issue_ids": [parked["id"]], "status": "todo"})
    assert t["triggers"][0]["source"] == "status"
    assert e.req("POST", f"/spaces/{e.space}/issues/trigger-preview",
                 json={"issue_ids": [parked["id"]], "status": "done"})["total_count"] == 0
    t = e.req("POST", f"/spaces/{e.space}/issues/trigger-preview",
              json={"is_create": True, "assignee_type": "employee", "assignee_id": emp})
    assert t["total_count"] == 1 and t["triggers"][0]["issue_id"] == ""
    assert e.req("POST", f"/spaces/{e.space}/issues/trigger-preview",
                 json={"is_create": True, "assignee_type": "employee", "assignee_id": emp,
                       "status": "backlog"})["total_count"] == 0
    before = len(e.runs_of(parked["id"]))
    assert e.patch(parked["id"], status="todo")["trigger_outcomes"][0]["status"] == "queued"
    assert len(e.runs_of(parked["id"])) == before + 1
    # 外人 404
    outsider = e.h.add_user("mallory")
    r = e.h.client.post(f"/team/v1/issues/{issue['id']}/comments/trigger-preview", json={"content": "x"},
                        headers=outsider["headers"])
    assert r.status_code == 404


def replies(e: Env, parent_id: str) -> list[tm.TeamComment]:
    with e.h.ctx.session() as s:
        rows = list(s.scalars(select(tm.TeamComment).where(tm.TeamComment.parent_id == parent_id)))
        s.expunge_all()
        return rows


def test_root_folded_into_queued_run_keeps_thread_owner() -> None:
    """MUL-8416：根评论被合并进排队运行后，只在合并列表里，线程归属仍在（ListConversationRootOwners）。"""
    e = Env()
    emp, other = e.employee(), e.employee()
    issue = e.issue(assignee_type="employee", assignee_id=emp)
    e.cancel_all(issue["id"])  # 分配时那次运行先撤掉，只看评论触发的
    root = e.comment(issue["id"], "root without a mention", e.bob)
    follow = e.comment(issue["id"], "follow-up merged into the root's run", e.bob, parent_id=root["id"])
    (run,) = e.queued(issue["id"])
    assert run.trigger_comment_id == follow["id"] and run.coalesced_comment_ids_json == [root["id"]]
    # 负责人换成真人后，根下不 @ 的回复只能靠线程归属交给 emp
    e.patch(issue["id"], assignee_type="member", assignee_id=e.alice["id"], suppress_run=True)
    later = e.comment(issue["id"], "later reply in the same thread", e.bob, parent_id=root["id"])
    assert [(o["target_id"], o["status"]) for o in later["trigger_outcomes"]] == [(emp, "coalesced")]
    (run,) = e.queued(issue["id"])
    assert run.employee_id == emp and run.trigger_comment_id == later["id"]


def test_denied_mention_leaves_a_system_reply_under_the_comment() -> None:
    """MUL-8203 / #9624：显式 @ 因没有权限或对方不存在被挡 → 这条评论下留一条系统回复，只写作者写的名字。"""
    e = Env()
    private, open_ = e.employee(access="private"), e.employee()
    issue = e.issue()
    posted = e.comment(issue["id"], f"{m('employee', private, 'Secret')} {m('employee', open_, 'Open')} "
                                    f"{m('employee', 'nobody', 'Ghost')}", e.bob)
    notes = replies(e, posted["id"])
    assert [(n.author_type, n.type) for n in notes] == [("system", "system")]
    text = notes[0].content
    assert "Secret" in text and "Ghost" in text and "Open" not in text and "mention://" not in text
    assert "目标不存在或没有权限" in text
    assert [r.employee_id for r in e.runs_of(issue["id"])] == [open_]
    with e.h.ctx.session() as s:
        s.get(tm.TeamEmployee, open_).archived_at = iso()
    unavailable = e.comment(issue["id"], m("employee", open_, "Archived"))
    (note,) = replies(e, unavailable["id"])
    assert "Archived" in note.content and "目标当前不可用" in note.content
    # /note 不起运行，也不算被挡
    quiet = e.comment(issue["id"], f"/note {m('employee', private, 'Secret')}", e.bob)
    assert replies(e, quiet["id"]) == []
    # 数字员工发的 @ 同样留
    e.cancel_all(issue["id"])
    e.emp_comment(issue["id"], open_, m("employee", private, "Priv"))
    with e.h.ctx.session() as s:
        emp_comment = s.scalars(select(tm.TeamComment).where(tm.TeamComment.author_type == "employee",
                                                             tm.TeamComment.author_id == open_)
                                .order_by(tm.TeamComment.created_at.desc())).first()
        emp_id = emp_comment.id
    (note,) = replies(e, emp_id)
    assert note.author_type == "system" and "Priv" in note.content


def test_mention_inside_code_is_not_a_trigger() -> None:
    """MUL-6546 / #7397：代码块、行内代码里的 @ 只是举例，不唤醒员工。"""
    e = Env()
    a = e.employee()
    issue = e.issue()
    mention = m("employee", a, "a")
    out = e.comment(issue["id"], f"```\n{mention}\n```\nand `{mention}` inline")
    assert out["trigger_outcomes"] == [] and e.runs_of(issue["id"]) == []
    assert [o["target_id"] for o in e.comment(issue["id"], f"outside {mention}")["trigger_outcomes"]] == [a]


def test_employee_mention_steers_running_turn_of_the_mentioned_employee() -> None:
    """MUL-8285 / #9630：员工 @ 员工，被 @ 的那个员工正在这个任务上跑 → 插进这一轮，不另起运行。"""
    e = Env()
    a, b = e.employee(), e.employee()
    issue = e.issue()
    e.comment(issue["id"], m("employee", a, "a") + " start")
    (run,) = e.queued(issue["id"])
    e.set_run(run.id, status="running")
    out = e.emp_comment(issue["id"], b, m("employee", a, "a") + " also check the tests")
    assert out == [{"target_type": "employee", "target_id": a, "status": "steered", "reason_code": "steered"}]
    assert len(e.runs_of(issue["id"])) == 1
    with e.h.ctx.session() as s:
        sup = s.scalars(select(tm.TeamRunSupplement)).one()
        assert (sup.run_id, sup.author_id, sup.status) == (run.id, b, "pending")
    # 不插给自己
    assert e.emp_comment(issue["id"], a, m("employee", a, "a") + " self")[0]["status"] != "steered"


def test_employee_steer_caps_and_replay_on_turn_end() -> None:
    """#9630 上限：一轮总共 10 条、同一员工一轮 3 条，超了照常排队；插话没送达就结束 → 按 @ 补排（取消不补）。"""
    e = Env()
    a = e.employee()
    issue = e.issue()
    e.comment(issue["id"], m("employee", a, "a") + " start")
    (run,) = e.queued(issue["id"])
    e.set_run(run.id, status="running")
    steerers = [e.employee() for _ in range(4)]
    mention = m("employee", a, "a")
    statuses = []
    for i in range(3):
        statuses += [o["status"] for o in e.emp_comment(issue["id"], steerers[0], f"{mention} note {i}")]
    assert statuses == ["steered"] * 3
    # 同一员工第 4 条：不插话，照常排队（同一任务上已有运行在跑，会是 deferred）
    assert [o["status"] for o in e.emp_comment(issue["id"], steerers[0], f"{mention} note 3")] in (["queued"], ["deferred"])
    for n in range(7):
        statuses = [o["status"] for o in e.emp_comment(issue["id"], steerers[1 + n // 3], f"{mention} more {n}")]
        assert statuses == ["steered"], (n, statuses)
    assert [o["status"] for o in e.emp_comment(issue["id"], steerers[3], f"{mention} over the turn cap")] != ["steered"]
    with e.h.ctx.session() as s:
        steer_comments = {sup.comment_id for sup in s.scalars(
            select(tm.TeamRunSupplement).where(tm.TeamRunSupplement.run_id == run.id))}
    assert len(steer_comments) == 10
    with e.h.ctx.session() as s:
        e.runs.fail(s, s.get(tm.TeamRun, run.id), "model_missing", "no model")
    replayed = [r for r in e.runs_of(issue["id"], status="queued") if r.trigger_comment_id in steer_comments]
    assert len(replayed) == 10 and {r.trigger_source for r in replayed} == {"mention"}
    # 人停掉的那一轮不补
    e.cancel_all(issue["id"])
    e.comment(issue["id"], f"{mention} again")
    (run2,) = [r for r in e.queued(issue["id"]) if r.employee_id == a][-1:]
    e.set_run(run2.id, status="running")
    assert e.emp_comment(issue["id"], steerers[0], f"{mention} during")[0]["status"] == "steered"
    e.req("POST", f"/runs/{run2.id}/cancel", e.alice)
    assert [r for r in e.queued(issue["id"]) if r.employee_id == a] == []
