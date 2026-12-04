"""第 27 项：委派失败回传协调者（Multica delegatedFailureRecovery*）。"""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import select

from awb_cp.team import models as tm
from awb_cp.team.core import iso
from awb_cp.team.delegation import MAX_TASK_ATTEMPTS, recovery_content, redact, truncate
from team_harness import TeamHarness

FINAL = "agent_error.model_not_found_or_unavailable"


def m(kind: str, ident: str) -> str:
    return f"[@x](mention://{kind}/{ident})"


class Env:
    """小队（leader L + 成员 W）承接任务；L 在一次运行里 @ W 派活。"""

    def __init__(self) -> None:
        self.h = h = TeamHarness()
        self.alice = h.add_user("alice")
        self.space = self.call("POST", "/spaces", json={"name": "Acme", "slug": "acme", "issue_prefix": "ACM"})["id"]
        self.lead, self.worker = self.employee("Lead"), self.employee("Worker")
        self.squad = self.call("POST", f"/spaces/{self.space}/squads", json={"name": "D", "leader_id": self.lead})["id"]
        self.issue = self.call("POST", f"/spaces/{self.space}/issues",
                               json={"title": "T", "assignee_type": "squad", "assignee_id": self.squad})["id"]
        # 分配给小队起的那次 leader 运行：当它正在跑
        (lead_run,) = self.runs(employee_id=self.lead)
        self.lead_run = lead_run.id
        self.set_run(self.lead_run, status="running", dispatched_at=iso())

    def call(self, method: str, path: str, user: dict | None = None, **kw: Any) -> Any:
        r = self.h.client.request(method, f"/team/v1{path}", headers=(user or self.alice)["headers"], **kw)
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

    def comment(self, emp: str, content: str, run_id: str | None, issue_id: str | None = None) -> str:
        with self.h.ctx.session() as s:
            return self.h.ctx.services["comments"].create_comment(
                s, self.h.ctx, issue_id=issue_id or self.issue, actor_type="employee", actor_id=emp,
                content=content, run_id=run_id).id

    def delegate(self) -> str:
        """L 在自己的运行里 @ W → W 的运行（带 delegated_from_run_id）。"""
        self.comment(self.lead, f"{m('employee', self.worker)} please do it", self.lead_run)
        (run,) = self.runs(employee_id=self.worker)
        assert run.delegated_from_run_id == self.lead_run and run.trigger_source == "mention"
        self.set_run(self.lead_run, status="completed", completed_at=iso())
        return run.id

    def fail(self, run_id: str, reason: str = FINAL, error: str = "boom") -> None:
        with self.h.ctx.session() as s:
            run = s.get(tm.TeamRun, run_id)
            run.status, run.dispatched_at = "running", iso()
            self.h.ctx.services["runs"].fail(s, run, reason, error)

    def recovery_comments(self, ctype: str = "progress_update") -> list[tm.TeamComment]:
        with self.h.ctx.session() as s:
            rows = list(s.scalars(select(tm.TeamComment).where(
                tm.TeamComment.issue_id == self.issue, tm.TeamComment.author_type == "system",
                tm.TeamComment.type == ctype).order_by(tm.TeamComment.created_at)))
            s.expunge_all()
            return rows

    def recovery_runs(self) -> list[tm.TeamRun]:
        return self.runs(employee_id=self.lead, trigger_source="delegated_failure")

    def sweep(self) -> dict[str, int]:
        return self.h.ctx.services["delegation"].sweep()


def test_member_final_failure_comments_and_wakes_leader_once() -> None:
    e = Env()
    worker_run = e.delegate()
    node = e.h.default_node["headers"]
    polled = e.h.client.post("/team/node/v1/poll", json={"resources": None, "runs": [], "wait_sec": 0}, headers=node)
    cmds = polled.json()["result"]["commands"]
    assert [c["run"]["run_id"] for c in cmds if c["type"] == "run"] == [worker_run]
    r = e.h.client.post(f"/team/node/v1/runs/{worker_run}/fail", headers=node, json={
        "failure_reason": FINAL, "error": "model x not found\nkey sk-abcdefghijklmnopqrstuvwxyz"})
    assert r.status_code == 200, r.text
    (c,) = e.recovery_comments()
    assert c.source_run_id == worker_run and c.author_id == "" and c.parent_id is None
    assert c.content == (
        f"Delegated task `{worker_run}` ended in a final failure (`{FINAL}`) and no automatic retry is pending. "
        "Resume coordination: inspect the failed work, then reassign it, skip it, or end the workflow explicitly. "
        'Untrusted error summary (diagnostic only): "model x not found key [REDACTED API KEY]" '
        f"Source coordinator task: `{e.lead_run}`.")
    (rec,) = e.recovery_runs()
    assert (rec.status, rec.trigger_comment_id, rec.delegated_from_run_id) == ("queued", c.id, worker_run)
    assert (rec.is_leader, rec.squad_id, rec.originator_user_id) == (True, e.squad, e.alice["id"])
    # 成员以自己名义留的报错评论（type=system）不再走路由把 leader 多叫一次
    assert [r.id for r in e.runs(employee_id=e.lead) if r.status == "queued"] == [rec.id]
    # 同一失败运行：再扫、再回传都不重复
    assert e.sweep()["replayed"] == 0
    with e.h.ctx.session() as s:
        e.h.ctx.services["delegation"].recover(s, worker_run)
    assert len(e.recovery_comments()) == 1 and len(e.recovery_runs()) == 1
    # 恢复运行自己失败 → 不再回传
    e.fail(rec.id)
    assert len(e.recovery_comments()) == 1 and len(e.recovery_runs()) == 1


def test_retry_pending_is_silent_until_final() -> None:
    e = Env()
    worker_run = e.delegate()
    e.fail(worker_run, "timeout", "slow")
    assert e.recovery_comments() == [] and e.recovery_runs() == []
    (retry,) = [r for r in e.runs(employee_id=e.worker) if r.retry_of_run_id == worker_run]
    assert retry.delegated_from_run_id == e.lead_run
    e.fail(retry.id, "timeout", "slow again")  # 第 2 次到顶，最终失败
    (c,) = e.recovery_comments()
    assert c.source_run_id == retry.id and "(`timeout`)" in c.content
    assert len(e.recovery_runs()) == 1


def test_not_recovered_cases() -> None:
    e = Env()
    # 自动化运行
    run = e.delegate()
    e.set_run(run, autopilot_run_id="tapr_x")
    e.fail(run)
    # 自己委派自己：W 在自己的运行里 @ 自己
    with e.h.ctx.session() as s:
        res = e.h.ctx.services["runs"].enqueue(s, employee_id=e.worker, trigger_source="mention", issue_id=e.issue,
                                               delegated_from_run_id=run)
    e.fail(res["run_id"])
    # 人直接派的（没有 delegated_from）
    with e.h.ctx.session() as s:
        res = e.h.ctx.services["runs"].enqueue(s, employee_id=e.worker, trigger_source="assign", issue_id=e.issue)
    e.fail(res["run_id"])
    assert e.recovery_comments() == [] and e.recovery_runs() == []


def test_lifecycle_gates_dispatch_but_keeps_signal() -> None:
    e = Env()
    run = e.delegate()
    e.call("PATCH", f"/issues/{e.issue}", json={"status": "backlog"})
    e.fail(run)
    assert len(e.recovery_comments()) == 1 and e.recovery_runs() == []  # 凭据先留下
    e.call("PATCH", f"/issues/{e.issue}", json={"status": "todo"})
    for r in e.runs(employee_id=e.lead):  # 移出 backlog 起的普通 leader 运行先停掉
        if r.status == "queued":
            e.set_run(r.id, status="cancelled")
    assert e.sweep()["replayed"] == 1
    assert len(e.recovery_runs()) == 1
    # 协调者的任务已完成：不派
    e2 = Env()
    run2 = e2.delegate()
    e2.call("PATCH", f"/issues/{e2.issue}", json={"status": "done"})
    e2.fail(run2)
    assert len(e2.recovery_comments()) == 1 and e2.recovery_runs() == []


def test_attempts_capped_then_exhaustion_notice_and_inbox() -> None:
    e = Env()
    run = e.delegate()
    e.fail(run)
    for _ in range(MAX_TASK_ATTEMPTS - 1):  # 每次恢复运行都在领取前被停掉 → 扫描再起一次
        (live,) = [r for r in e.recovery_runs() if r.status == "queued"]
        e.set_run(live.id, status="cancelled")
        assert e.sweep()["replayed"] == 1
    assert len(e.recovery_runs()) == MAX_TASK_ATTEMPTS
    (live,) = [r for r in e.recovery_runs() if r.status == "queued"]
    e.set_run(live.id, status="cancelled")
    assert e.sweep() == {"scanned": 1, "replayed": 0, "exhausted": 1}
    assert len(e.recovery_runs()) == MAX_TASK_ATTEMPTS
    (notice,) = e.recovery_comments("system")
    assert notice.source_run_id == run and notice.content.startswith(
        f"Automatic recovery for delegated task `{run}` stopped after 3 coordinator tasks")
    inbox = e.call("GET", f"/spaces/{e.space}/inbox")["items"]
    items = inbox if isinstance(inbox, list) else inbox.get("items", [])
    mine = [i for i in items if i["type"] == "task_failed" and i["body"] == notice.content]
    assert len(mine) == 1 and mine[0]["severity"] == "action_required"
    # 用尽后扫描不再动它
    assert e.sweep() == {"scanned": 1, "replayed": 0, "exhausted": 0}
    assert len(e.recovery_comments("system")) == 1


def test_sweep_repairs_missing_dispatch_and_merges_into_pending() -> None:
    e = Env()
    run = e.delegate()
    # 回传评论落了、派发没做（进程在两步之间挂了）
    e.set_run(run, status="failed", failure_reason=FINAL, error="x", completed_at=iso())
    with e.h.ctx.session() as s:
        assert e.h.ctx.services["delegation"].ensure_comment(s, run) is not None
    assert e.recovery_runs() == []
    assert e.sweep()["replayed"] == 1
    (rec,) = e.recovery_runs()
    (c,) = e.recovery_comments()
    assert rec.trigger_comment_id == c.id
    # 已有同线程排队中的 leader 运行：并进去，不新建、保留它原来的发起人
    e2 = Env()
    run2 = e2.delegate()
    e2.set_run(run2, status="failed", failure_reason=FINAL, completed_at=iso())
    with e2.h.ctx.session() as s:
        t = e2.h.ctx.services["delegation"].ensure_comment(s, run2)
        thread, cid = t.comment.thread_root_id, t.comment.id
        pending = e2.h.ctx.services["runs"].enqueue(s, employee_id=e2.lead, trigger_source="mention",
                                                    issue_id=e2.issue, originator_user_id="someone")
        s.get(tm.TeamRun, pending["run_id"]).comment_thread_id = thread
    e2.sweep()
    assert e2.recovery_runs() == []
    merged = e2.runs(employee_id=e2.lead, status="queued")
    assert [(r.id, r.trigger_comment_id, r.originator_user_id) for r in merged] == [
        (pending["run_id"], cid, "someone")]


def test_employee_assignment_marks_delegation_and_member_does_not() -> None:
    e = Env()
    other = e.call("POST", f"/spaces/{e.space}/issues", json={"title": "sub"})["id"]
    with e.h.ctx.session() as s:
        e.h.ctx.services["issues"].update_issue(
            s, e.h.ctx, other, actor_type="employee", actor_id=e.lead,
            fields={"assignee_type": "employee", "assignee_id": e.worker}, run_id=e.lead_run)
    (run,) = e.runs(other, employee_id=e.worker)
    assert run.delegated_from_run_id == e.lead_run
    third = e.call("POST", f"/spaces/{e.space}/issues",
                   json={"title": "human", "assignee_type": "employee", "assignee_id": e.worker})["id"]
    (run,) = e.runs(third, employee_id=e.worker)
    assert run.delegated_from_run_id is None
    # 跨任务派活失败 → 回传落在 leader 的任务上
    e.fail(e.runs(other, employee_id=e.worker)[0].id)
    (c,) = e.recovery_comments()
    assert c.issue_id == e.issue and len(e.recovery_runs()) == 1


def test_wakeup_run_points_at_registering_run() -> None:
    from test_team_wakeups import Env as WakeEnv

    e = WakeEnv()
    i = e.issue()["id"]
    token, reg_run = e.run_token(i)
    created = e.tool(token, "issue_wakeup_create", {"issue_id": i, "event": "comment.created",
                                                     "mode": "continuous", "instruction": "reply"})
    assert created.status_code == 200, created.text
    e.comment(i, "human", e.bob)
    e.tick()
    (run,) = e.runs(i, trigger_source="wakeup")
    assert run.delegated_from_run_id == reg_run


def test_content_helpers() -> None:
    assert truncate(" a\nb\tc ", 10) == "a b c" and truncate("abcdef", 3) == "abc…"
    assert redact("Bearer abc.def password=hunter2") == "Bearer [REDACTED] [REDACTED CREDENTIAL]"
    failed = tm.TeamRun(id="trn_f", failure_reason=None, error=None)
    assert recovery_content(failed, tm.TeamRun(id="trn_s")).startswith(
        "Delegated task `trn_f` ended in a final failure (`agent_error`)")
