"""ADR-0026 第 33 项：委派完成回传、子任务等审核 / 卡住叫醒父任务负责人、数字员工互相叫醒的上限。"""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import select

from awb_cp.team import models as tm
from awb_cp.team.core import iso
from awb_cp.team.triggers import MAX_AGENT_HOPS
from team_harness import TeamHarness


def m(kind: str, ident: str) -> str:
    return f"[@x](mention://{kind}/{ident})"


class Env:
    """任务分配给协调者 C（单个数字员工，不是小队）；C 在自己的运行里 @ 干活的 W。"""

    def __init__(self) -> None:
        self.h = h = TeamHarness()
        self.alice = h.add_user("alice")
        self.space = self.call("POST", "/spaces", json={"name": "Acme", "slug": "acme", "issue_prefix": "ACM"})["id"]
        self.coord, self.worker = self.employee("Coord"), self.employee("Worker")
        self.issue = self.call("POST", f"/spaces/{self.space}/issues",
                               json={"title": "T", "assignee_type": "employee", "assignee_id": self.coord})["id"]
        (run,) = self.runs(employee_id=self.coord)
        self.coord_run = run.id
        self.set_run(run.id, status="running", node_id=h.default_node["id"], dispatched_at=iso())

    def call(self, method: str, path: str, **kw: Any) -> Any:
        r = self.h.client.request(method, f"/team/v1{path}", headers=self.alice["headers"], **kw)
        assert r.status_code == 200, r.text
        return r.json()["result"]

    def employee(self, name: str) -> str:
        ai = self.h.store.create_user(username=f"emp_{uuid.uuid4().hex[:8]}", password="x", kind="ai")
        self.h.store.assign_user(ai["id"], self.h.default_node["id"])
        with self.h.ctx.session() as s:
            s.add(tm.TeamEmployee(model="m", user_id=ai["id"], space_id=self.space, owner_id=self.alice["id"], name=name,
                                  avatar="", engine="claude", access="space", access_members_json=[],
                                  starters_json=[], custom_env_json={}, mcp_config_json={},
                                  created_at=iso(), updated_at=iso()))
        return ai["id"]

    def runs(self, issue_id: str | None = None, **where: Any) -> list[tm.TeamRun]:
        with self.h.ctx.session() as s:
            q = select(tm.TeamRun).where(tm.TeamRun.issue_id == (issue_id or self.issue))
            for k, v in where.items():
                q = q.where(getattr(tm.TeamRun, k) == v)
            rows = list(s.scalars(q.order_by(tm.TeamRun.created_at, tm.TeamRun.id)))
            s.expunge_all()
            return rows

    def set_run(self, run_id: str, **fields: Any) -> None:
        with self.h.ctx.session() as s:
            run = s.get(tm.TeamRun, run_id)
            for k, v in fields.items():
                setattr(run, k, v)

    def comment(self, emp: str, content: str, run_id: str | None, issue_id: str | None = None,
                parent_id: str | None = None) -> str:
        with self.h.ctx.session() as s:
            return self.h.ctx.services["comments"].create_comment(
                s, self.h.ctx, issue_id=issue_id or self.issue, actor_type="employee", actor_id=emp,
                content=content, run_id=run_id, parent_id=parent_id).id

    def delegate(self) -> str:
        """C @ W，然后 C 这一轮结束 → W 的运行（带 delegated_from_run_id）。"""
        self.comment(self.coord, f"{m('employee', self.worker)} please do it", self.coord_run)
        (run,) = self.runs(employee_id=self.worker)
        assert run.delegated_from_run_id == self.coord_run
        self.set_run(self.coord_run, status="completed", completed_at=iso())
        return run.id

    def complete(self, run_id: str, output: str = "done: here is the result") -> None:
        self.set_run(run_id, status="running", node_id=self.h.default_node["id"], dispatched_at=iso(),
                     started_at=iso())
        r = self.h.client.post(f"/team/node/v1/runs/{run_id}/complete", headers=self.h.default_node["headers"],
                               json={"output": output, "session_id": "sid"})
        assert r.status_code == 200, r.text

    def callbacks(self) -> list[tm.TeamRun]:
        return self.runs(employee_id=self.coord, trigger_source="delegated_completion")


# ----------------------------------------------------------------------
# 委派完成回传
# ----------------------------------------------------------------------

def test_worker_finishing_without_mention_wakes_delegator_once() -> None:
    e = Env()
    worker_run = e.delegate()
    e.complete(worker_run)  # 兜底评论是一条不带 @ 的顶层评论
    (cb,) = e.callbacks()
    assert (cb.status, cb.delegated_from_run_id, cb.originator_user_id) == ("queued", worker_run, e.alice["id"])
    assert "Delegated work finished" in cb.handoff_note and worker_run in cb.handoff_note
    # 回传运行自己结束（又没 @ 谁）→ 不再往回叫 W，也不再叫自己
    e.complete(cb.id)
    assert len(e.callbacks()) == 1
    assert [r.id for r in e.runs(employee_id=e.worker)] == [worker_run]


def test_worker_reply_in_thread_without_mention_also_wakes() -> None:
    e = Env()
    worker_run = e.delegate()
    e.comment(e.worker, "finished, see the diff", worker_run)
    e.complete(worker_run)
    assert len(e.callbacks()) == 1


def test_routed_or_pending_or_failed_do_not_wake() -> None:
    # 收尾评论 @ 了协调者：普通 @ 已经叫醒，不再回传
    e = Env()
    worker_run = e.delegate()
    e.comment(e.worker, f"{m('employee', e.coord)} done", worker_run)
    e.complete(worker_run)
    assert e.callbacks() == []
    assert len(e.runs(employee_id=e.coord, trigger_source="mention")) == 1

    # 协调者在这个任务上还排着运行
    e = Env()
    worker_run = e.delegate()
    with e.h.ctx.session() as s:
        e.h.ctx.services["runs"].enqueue(s, employee_id=e.coord, trigger_source="mention", issue_id=e.issue,
                                         originator_user_id=e.alice["id"])
    e.complete(worker_run)
    assert e.callbacks() == []

    # 失败走失败回传，不走完成回传
    e = Env()
    worker_run = e.delegate()
    with e.h.ctx.session() as s:
        run = s.get(tm.TeamRun, worker_run)
        run.status, run.dispatched_at = "running", iso()
        e.h.ctx.services["runs"].fail(s, run, "agent_error.model_not_found_or_unavailable", "x")
    assert e.callbacks() == []

    # 协调者归档 / 自动化运行
    for fields in ({"archived": True}, {"autopilot_run_id": "tapr_x"}):
        e = Env()
        worker_run = e.delegate()
        if fields.get("archived"):
            with e.h.ctx.session() as s:
                s.get(tm.TeamEmployee, e.coord).archived_at = iso()
        else:
            e.set_run(worker_run, **fields)
        e.complete(worker_run)
        assert e.callbacks() == []


def test_member_trigger_and_assignee_worker_do_not_wake() -> None:
    # 人 @ 的运行没有委派来源
    e = Env()
    with e.h.ctx.session() as s:
        e.h.ctx.services["comments"].create_comment(
            s, e.h.ctx, issue_id=e.issue, actor_type="member", actor_id=e.alice["id"],
            content=f"{m('employee', e.worker)} look")
    (run,) = e.runs(employee_id=e.worker)
    assert run.delegated_from_run_id is None
    e.complete(run.id)
    assert e.callbacks() == []

    # W 是子任务负责人：状态推进由「下一步谁推」和子任务唤醒接着，不走完成回传
    e = Env()
    with e.h.ctx.session() as s:
        child = e.h.ctx.services["issues"].create_issue(
            s, e.h.ctx, space_id=e.space, allow_duplicate=True, actor_type="employee", actor_id=e.coord, run_id=e.coord_run,
            fields={"title": "child", "parent_id": e.issue, "assignee_type": "employee", "assignee_id": e.worker})
        child_id = child.id
    (run,) = e.runs(issue_id=child_id, employee_id=e.worker)
    assert run.delegated_from_run_id == e.coord_run
    e.set_run(e.coord_run, status="completed", completed_at=iso())
    e.complete(run.id)
    assert e.callbacks() == []


# ----------------------------------------------------------------------
# 子任务等审核 / 卡住
# ----------------------------------------------------------------------

def child_env() -> tuple[Env, str]:
    e = Env()
    e.set_run(e.coord_run, status="completed", completed_at=iso())
    child = e.call("POST", f"/spaces/{e.space}/issues",
                   json={"title": "child", "parent_id": e.issue, "status": "todo"})
    return e, child["id"]


def set_status(e: Env, issue_id: str, status: str, actor: tuple[str, str] | None = None,
               **extra: Any) -> None:
    actor_type, actor_id = actor or ("member", e.alice["id"])
    with e.h.ctx.session() as s:
        e.h.ctx.services["issues"].update_issue(s, e.h.ctx, issue_id, actor_type=actor_type, actor_id=actor_id,
                                                fields={"status": status, **extra})


def attention_runs(e: Env) -> list[tm.TeamRun]:
    return e.runs(employee_id=e.coord, trigger_source="child_attention")


def test_child_in_review_or_blocked_wakes_parent_assignee() -> None:
    e, child = child_env()
    set_status(e, child, "in_review", ("employee", e.worker))
    (run,) = attention_runs(e)
    assert "Sub-issue needs attention" in run.handoff_note and "`in_review`" in run.handoff_note
    with e.h.ctx.session() as s:
        acts = s.scalars(select(tm.TeamActivity).where(tm.TeamActivity.issue_id == e.issue,
                                                       tm.TeamActivity.action == "child_attention")).all()
        assert [(a.details_json["status"], a.details_json["outcome"]) for a in acts] == [("in_review", "woke")]
    # 再进 blocked：排着的那次合并，不另起
    set_status(e, child, "blocked", ("employee", e.worker),
               unblock={"owner_type": "member", "owner_id": e.alice["id"], "ask": "pick a library"})
    assert len(attention_runs(e)) == 1
    # 同一状态不重复；进别的状态不叫
    set_status(e, child, "in_progress")
    set_status(e, child, "todo")
    assert len(attention_runs(e)) == 1


def test_blocked_child_naming_parent_assignee_wakes_only_once() -> None:
    e, child = child_env()
    set_status(e, child, "blocked", ("employee", e.worker),
               unblock={"owner_type": "employee", "owner_id": e.coord, "ask": "decide the API"})
    assert attention_runs(e) == []
    assert len(e.runs(issue_id=child, employee_id=e.coord, trigger_source="unblock_request")) == 1


def test_child_attention_skips_self_closed_parent_and_human_assignee() -> None:
    e, child = child_env()
    set_status(e, child, "in_review", ("employee", e.coord))  # 父任务负责人自己改的
    assert attention_runs(e) == []
    set_status(e, e.issue, "done")
    set_status(e, child, "blocked")
    assert attention_runs(e) == []

    e, child = child_env()
    e.call("PATCH", f"/issues/{e.issue}", json={"assignee_type": "member", "assignee_id": e.alice["id"]})
    set_status(e, child, "in_review", ("employee", e.worker))
    assert attention_runs(e) == []


# ----------------------------------------------------------------------
# 互相叫醒上限
# ----------------------------------------------------------------------

def test_agent_hop_chain_is_capped_until_a_human_steps_in() -> None:
    e = Env()
    # 造一条 C → W → C → … 的链，最下面那次是第 MAX_AGENT_HOPS 跳
    prev = e.coord_run
    with e.h.ctx.session() as s:
        for i in range(MAX_AGENT_HOPS):
            run = tm.TeamRun(
                id=f"trn_hop{i}", space_id=e.space, employee_id=e.worker if i % 2 == 0 else e.coord, kind="issue",
                issue_id=e.issue, status="completed", priority=0, trigger_source="mention",
                coalesced_comment_ids_json=[], delivered_comment_ids_json=[], comment_thread_id="", context_json={},
                is_leader=False, originator_user_id=e.alice["id"], attempt=1, max_attempts=2,
                delegated_from_run_id=prev, skill_versions_json={}, force_fresh_session=False, engine="claude",
                model="m", issue_snapshot_json={}, result_output="", created_at=iso())
            s.add(run)
            s.flush()
            prev = run.id
    last = f"trn_hop{MAX_AGENT_HOPS - 1}"
    last_emp = e.worker if (MAX_AGENT_HOPS - 1) % 2 == 0 else e.coord
    other = e.coord if last_emp == e.worker else e.worker
    before = len(e.runs(employee_id=other))
    cid = e.comment(last_emp, f"{m('employee', other)} your turn", last)
    assert len(e.runs(employee_id=other)) == before
    with e.h.ctx.session() as s:
        notes = s.scalars(select(tm.TeamComment).where(tm.TeamComment.parent_id == cid,
                                                       tm.TeamComment.author_type == "system")).all()
        assert len(notes) == 1 and str(MAX_AGENT_HOPS) in notes[0].content
        inbox = s.scalars(select(tm.TeamInboxItem).where(tm.TeamInboxItem.type == "agent_hop_limit")).all()
        assert [i.recipient_id for i in inbox] == [e.alice["id"]]
    # 同一运行再 @ 一次：不再重复留说明
    e.comment(last_emp, f"{m('employee', other)} again", last)
    with e.h.ctx.session() as s:
        assert s.scalar(select(tm.TeamComment.id).where(tm.TeamComment.author_type == "system",
                                                        tm.TeamComment.parent_id != cid,
                                                        tm.TeamComment.source_run_id == last)) is None
    # 人插话 → 新运行没有委派来源，链断开重新数
    with e.h.ctx.session() as s:
        e.h.ctx.services["comments"].create_comment(
            s, e.h.ctx, issue_id=e.issue, actor_type="member", actor_id=e.alice["id"],
            content=f"{m('employee', other)} go on")
    fresh = [r for r in e.runs(employee_id=other) if r.status == "queued"]
    assert fresh and fresh[-1].delegated_from_run_id is None


def test_short_chain_is_not_capped() -> None:
    e = Env()
    worker_run = e.delegate()
    e.set_run(worker_run, status="running")
    e.comment(e.worker, f"{m('employee', e.coord)} question", worker_run)
    assert len(e.runs(employee_id=e.coord, trigger_source="mention")) == 1
