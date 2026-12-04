"""目标闭环（ADR-0032、ADR-0036）：开轮、等运行、交审计、独立评估、按结论达成 / 打回 / 停下、退避、换路阶梯、
环境失败、摘要、迁移。"""

from __future__ import annotations

import json
import uuid
from typing import Any

from sqlalchemy import create_engine, inspect, select, text

from awb_cp.control_store import ControlStore
from awb_cp.team import models as tm, project_access
from awb_cp.team.core import iso, iso_after, new_token, parse_iso, now_dt, sha256_hex
from awb_cp.team.goal_engine import RETRY_SECONDS, goal_prompt
from awb_cp.team.goals import ledger_update
from test_team_goals import Env


def step(e: Env, gid: str) -> None:
    with e.h.ctx.session() as s:
        e.engine.step(s, s.get(tm.TeamGoal, gid))


def latest(e: Env, gid: str) -> tm.TeamGoalIteration:
    with e.h.ctx.session() as s:
        row = s.query(tm.TeamGoalIteration).filter_by(goal_id=gid).order_by(tm.TeamGoalIteration.seq.desc()).first()
        s.expunge(row)
        return row


def iterations(e: Env, gid: str) -> list[tm.TeamGoalIteration]:
    with e.h.ctx.session() as s:
        rows = s.query(tm.TeamGoalIteration).filter_by(goal_id=gid).order_by(tm.TeamGoalIteration.seq).all()
        for r in rows:
            s.expunge(r)
        return rows


def finish(e: Env, run_id: str, *, status: str = "completed", output: str = "", failure: str | None = None) -> None:
    with e.h.ctx.session() as s:
        run = s.get(tm.TeamRun, run_id)
        run.status, run.result_output, run.failure_reason, run.completed_at = status, output, failure, iso()


def token_for(e: Env, run_id: str) -> str:
    token = new_token("trt")
    with e.h.ctx.session() as s:
        run = s.get(tm.TeamRun, run_id)
        s.add(tm.TeamRunToken(token_hash=sha256_hex(token), run_id=run_id, employee_id=run.employee_id,
                              space_id=e.space, expires_at=iso_after(3600), created_at=iso()))
    return token


def write_ledger(e: Env, gid: str, employee: str | None = None, **args: Any) -> None:
    with e.h.ctx.session() as s:
        ledger_update(s, s.get(tm.TeamGoal, gid), args or {"attempts": [{"title": "x", "result": "partial"}]},
                      author_type="employee", author_id=employee or e.emp)


def met(*conditions: str) -> dict:
    return {"verdict": "met", "items": [{"condition": c, "met": True, "evidence": "ran it"} for c in conditions],
            "summary": "all good"}


def not_met(missing: str = "tests pass", ok: str = "") -> dict:
    items = [{"condition": missing, "met": False, "evidence": "2 tests fail"}]
    if ok:
        items.insert(0, {"condition": ok, "met": True, "evidence": "seen"})
    return {"verdict": "not_met", "items": items, "summary": "not yet"}


def iterate(e: Env, gid: str, verdict: dict | None = None, *, output: str = "", ledger: bool = True,
            audit: str = "every condition checked") -> tm.TeamGoalIteration:
    """跑完整一轮：开轮 → 负责人（交审计）→ 运行结束 → 评估交结论 → 结算。``verdict`` 为空 = 本轮没交。
    上一轮没进展卡住了的，当作来了动静（清掉卡住）再开。"""
    e.set_goal(gid, next_iteration_at=None, wait_json=None)
    step(e, gid)
    it = latest(e, gid)
    assert it.phase == "running", it.phase
    if ledger:
        write_ledger(e, gid)
    if verdict is not None:
        assert e.tool(token_for(e, it.run_id), "goal_submit", {"audit": audit})["submitted"]
    finish(e, it.run_id, output=output)
    step(e, gid)
    if verdict is not None:
        it = latest(e, gid)
        assert it.phase == "evaluating" and it.evaluation_run_id
        evaluate(e, it.evaluation_run_id, verdict)
        step(e, gid)
    return latest(e, gid)


def evaluate(e: Env, run_id: str, verdict: dict | None) -> None:
    """评估运行交结论（``None`` = 没交）后结束。"""
    if verdict is not None:
        assert e.tool(token_for(e, run_id), "goal_evaluation_report", verdict)["recorded"]
    finish(e, run_id)


# ---------------------------------------------------------------------------


def test_iteration_waits_for_work_then_an_independent_evaluation_decides() -> None:
    e = Env()
    g = e.goal(scope="src/auth/**", constraints="no new dependencies", done_when="pytest tests/auth exits 0\nREADME has a usage section",
               stop_if="the database schema has to change")
    gid = g["id"]
    step(e, gid)
    it = latest(e, gid)
    assert (it.seq, it.role, it.phase, it.reasons_json) == (1, "work", "running", ["created"])
    with e.h.ctx.session() as s:
        run = s.get(tm.TeamRun, it.run_id)
        assert (run.kind, run.goal_id, run.employee_id, run.status) == ("goal", gid, e.emp, "queued")
        assert run.context_json["goal_role"] == "work" and run.context_json["goal_iteration_id"] == it.id
        prompt = goal_prompt(s, run)
    for text_ in ("src/auth/**", "no new dependencies", "pytest tests/auth exits 0", "database schema has to change",
                  "Work ledger"):
        assert text_ in prompt
    assert e.detail(gid)["wait"]["kind"] == "iterating"
    # 负责人派了一个任务运行出去，并交了审计：这一轮先等任务，再评估
    work = f"trun_{uuid.uuid4().hex}"
    with e.h.ctx.session() as s:
        s.add(tm.TeamRun(id=work, space_id=e.space, employee_id=e.emp2, kind="issue", goal_id=gid, status="queued",
                         trigger_source="assign", coalesced_comment_ids_json=[], delivered_comment_ids_json=[],
                         context_json={}, issue_snapshot_json={}, engine="claude", created_at=iso()))
    write_ledger(e, gid)
    e.tool(token_for(e, it.run_id), "goal_submit", {"audit": "pytest: 12 passed; README section added"})
    assert [u["event"] for u in e.detail(gid)["updates"]][-1] == "submitted"
    finish(e, it.run_id)
    step(e, gid)
    assert e.detail(gid)["wait"] == {"iteration": 1, "role": "work", "kind": "work", "runs": 1}
    finish(e, work)
    step(e, gid)
    it = latest(e, gid)
    assert it.phase == "evaluating" and e.detail(gid)["wait"]["kind"] == "evaluating"
    with e.h.ctx.session() as s:
        ev = s.get(tm.TeamRun, it.evaluation_run_id)
        assert (ev.kind, ev.employee_id, ev.force_fresh_session) == ("goal", e.emp, True)
        assert ev.context_json["goal_role"] == "evaluate"
        prompt = goal_prompt(s, ev)
        brief = e.h.ctx.services["prompts"].build(s, ev)["brief"]
    assert "independent evaluation, not work" in brief and "goal_evaluation_report" in brief
    assert "pytest: 12 passed" in prompt and "claims to verify" in prompt and "pytest tests/auth exits 0" in prompt
    # 负责人自己不能交结论；评估运行能
    assert e.call(token_for(e, latest(e, gid).run_id), "goal_evaluation_report", met("x")).status_code != 200
    evaluate(e, it.evaluation_run_id, not_met("README has a usage section", ok="pytest tests/auth exits 0"))
    step(e, gid)
    it = latest(e, gid)
    assert (it.phase, it.passed, it.total, it.progress) == ("done", 1, 2, True)
    d = e.detail(gid)
    assert d["status"] == "running" and d["evaluation"]["verdict"] == "not_met" and d["evaluation_streak"] == 1
    assert d["evaluated"] == {"met": 1, "total": 2}
    assert e.req("GET", f"/spaces/{e.space}/goals").json()["result"][0]["evaluated"] == {"met": 1, "total": 2}
    attempt = d["ledger"]["attempts"][0]
    assert attempt["status"] == "failed" and "README has a usage section: 2 tests fail" in attempt["detail"]
    assert "evaluation_failed" in e.get(gid).pending_reasons_json
    # 下一轮负责人看得到评估的发现
    e.set_goal(gid, next_iteration_at=None, wait_json=None)
    step(e, gid)
    with e.h.ctx.session() as s:
        prompt = goal_prompt(s, s.get(tm.TeamRun, latest(e, gid).run_id))
    assert "The last evaluation" in prompt and "README has a usage section: 2 tests fail" in prompt
    finish(e, latest(e, gid).run_id)
    step(e, gid)
    # 第 3 轮：评估说达成 → 直接已达成，推提出人
    it = iterate(e, gid, met("pytest tests/auth exits 0", "README has a usage section"))
    d = e.detail(gid)
    assert d["status"] == "achieved" and d["achieved_at"] and d["wait"] is None and d["evaluation_streak"] == 0
    assert ("goal_achieved", "info") in e.inbox(e.alice)
    assert [u["event"] for u in d["updates"]][-1] == "achieved"


def test_verdict_rules_stop_cap_and_missing_report() -> None:
    e = Env()
    # 有一条没满足却报 met：按 not_met 算
    g = e.goal()
    it = iterate(e, g["id"], {**not_met(), "verdict": "met"})
    assert it.verdict_json["verdict"] == "not_met" and e.get(g["id"]).status == "running"
    # 评估没交结论：按没过算；连续 3 次不过就暂停找人
    e.set_goal(g["id"], next_iteration_at=None)
    step(e, g["id"])
    run_id = latest(e, g["id"]).run_id
    e.tool(token_for(e, run_id), "goal_submit", {"audit": "done"})
    finish(e, run_id)
    step(e, g["id"])
    evaluate(e, latest(e, g["id"]).evaluation_run_id, None)
    step(e, g["id"])
    assert latest(e, g["id"]).verdict_json["summary"].startswith("The evaluation ended without")
    iterate(e, g["id"], not_met())
    d = e.detail(g["id"])
    assert d["pause_reason"] == "evaluation_capped" and ("goal_paused", "action_required") in e.inbox(e.alice)
    e.post(f"/goals/{g['id']}/resume")
    assert e.get(g["id"]).evaluation_streak == 0
    # 评估发现踩了停止条件：暂停
    stop = e.goal()
    iterate(e, stop["id"], {"verdict": "stop", "items": [], "summary": "needs a schema change"})
    d = e.detail(stop["id"])
    assert d["pause_reason"] == "stop_condition" and "needs a schema change" in d["pause_detail"]["detail"]
    # 评估运行没跑成（环境问题）：这一轮作废，下一轮负责人重新交
    env = e.goal()
    e.set_goal(env["id"], next_iteration_at=None)
    step(e, env["id"])
    run_id = latest(e, env["id"]).run_id
    e.tool(token_for(e, run_id), "goal_submit", {"audit": "done"})
    finish(e, run_id)
    step(e, env["id"])
    finish(e, latest(e, env["id"]).evaluation_run_id, status="failed", failure="runtime_offline")
    step(e, env["id"])
    assert latest(e, env["id"]).phase == "abandoned" and e.get(env["id"]).status == "running"


def test_evaluation_sessions_stay_separate_from_the_owner() -> None:
    e = Env()
    g = e.goal()
    gid = g["id"]
    first = iterate(e, gid, not_met())
    with e.h.ctx.session() as s:
        s.get(tm.TeamRun, first.run_id).session_id = "owner-session"
        s.get(tm.TeamRun, first.evaluation_run_id).session_id = "eval-session"
        s.get(tm.TeamRun, first.evaluation_run_id).completed_at = iso_after(5)
    e.set_goal(gid, next_iteration_at=None, wait_json=None)
    step(e, gid)
    with e.h.ctx.session() as s:
        runs = e.h.ctx.services["runs"]
        resume = runs._prior_session(s, s.get(tm.TeamRun, latest(e, gid).run_id))  # noqa: SLF001
    assert resume["session_id"] == "owner-session"


def test_a_retried_owner_run_can_still_submit() -> None:
    e = Env()
    g = e.goal()
    gid = g["id"]
    step(e, gid)
    it = latest(e, gid)
    finish(e, it.run_id, status="failed", failure="agent_error.provider_network")
    retry = f"trun_{uuid.uuid4().hex}"
    with e.h.ctx.session() as s:
        s.add(tm.TeamRun(id=retry, space_id=e.space, employee_id=e.emp, kind="goal", goal_id=gid, status="running",
                         trigger_source="goal", coalesced_comment_ids_json=[], delivered_comment_ids_json=[],
                         context_json={}, issue_snapshot_json={}, engine="claude", retry_of_run_id=it.run_id,
                         created_at=iso()))
    assert e.tool(token_for(e, retry), "goal_submit", {"audit": "done"})["submitted"]
    assert latest(e, gid).submission == "done"


def test_goal_stop_and_owner_only_tools() -> None:
    e = Env()
    g = e.goal(stop_if="a migration is needed")
    gid = g["id"]
    step(e, gid)
    token = token_for(e, latest(e, gid).run_id)
    # 交审计只能在本目标这一轮的负责人运行里
    other, _ = e.token(goal_id=gid)
    assert e.call(other, "goal_submit", {"audit": "x"}).json()["code"] == "team_goal_not_in_iteration"
    out = e.tool(token, "goal_stop", {"condition": "a migration is needed", "detail": "users table needs a column"})
    assert out["paused"]
    d = e.detail(gid)
    assert d["pause_reason"] == "stop_condition" and d["pause_detail"]["condition"] == "a migration is needed"
    assert ("goal_paused", "action_required") in e.inbox(e.alice)
    assert e.call(token, "goal_submit", {"audit": "x"}).status_code in (403, 409)  # 停下了就交不了
    e.post(f"/goals/{gid}/resume", {"content": "add the column"})
    assert e.get(gid).paused_at is None


def test_no_progress_stalls_until_anything_happens_and_hourly_cap() -> None:
    e = Env()
    g = e.goal()
    gid = g["id"]
    it = iterate(e, gid)
    # 没进展又没交代在等 = 卡住了：不定时重开，停下等动静
    row = e.get(gid)
    assert row.wait_json["stuck"] is True and row.next_iteration_at is None
    assert e.detail(gid)["wait"]["kind"] == "stalled"
    for _ in range(2):
        step(e, gid)
    assert latest(e, gid).seq == it.seq
    # 目标下任何任务有动静就醒：先是有人在任务上回话
    issue = e.post(f"/spaces/{e.space}/issues", {"title": "child", "goal_id": gid})
    e.post(f"/issues/{issue['id']}/comments", {"content": "fyi"})
    step(e, gid)
    assert "issue_comment" in latest(e, gid).reasons_json
    finish(e, latest(e, gid).run_id)
    step(e, gid)
    assert e.get(gid).wait_json["stuck"] is True
    e.req("PATCH", f"/issues/{issue['id']}", {"status": "in_review"})
    assert e.get(gid).pending_reasons_json == ["issue_in_review"]
    step(e, gid)
    assert latest(e, gid).reasons_json == ["issue_in_review"]
    with e.h.ctx.session() as s:
        run = s.get(tm.TeamRun, latest(e, gid).run_id)
        assert "child — waits for your acceptance" not in goal_prompt(s, run)  # 人建的任务留给人
    # 每小时自动开轮上限：事件不是人发起的就不再开
    finish(e, latest(e, gid).run_id)
    with e.h.ctx.session() as s:
        s.query(tm.TeamGoalIteration).filter_by(goal_id=gid, phase="running").update({"phase": "done"})
        for seq in range(10, 16):
            s.add(tm.TeamGoalIteration(id=f"tgit_{seq}", goal_id=gid, space_id=e.space, seq=seq, role="work",
                                       reasons_json=[], phase="done", submission="", started_at=iso()))
    with e.h.ctx.session() as s:
        e.engine.mark_event(s, s.get(tm.TeamGoal, gid), "issue_done")
    step(e, gid)
    assert latest(e, gid).seq == 15 and parse_iso(e.get(gid).next_iteration_at) > now_dt()
    e.post(f"/goals/{gid}/comments", {"content": "go on"})  # 人发起的不受上限
    step(e, gid)
    assert latest(e, gid).seq == 16 and "comment" in latest(e, gid).reasons_json


def test_ladder_starts_over_in_a_fresh_session_then_escalates() -> None:
    e = Env()
    e.employee("Cody", engine="codex")  # 空间里有别的引擎也不找人：阶梯只靠负责人自己
    gid = e.goal()["id"]
    e.set_goal(gid, stall_threshold=2)  # 旧目标保存过的设置不影响固定轮数
    first = iterate(e, gid)
    assert e.get(gid).ladder_level == 0 and e.get(gid).wait_json["stuck"] is True
    iterate(e, gid)
    assert (e.get(gid).ladder_level, e.get(gid).no_progress) == (0, 2)
    iterate(e, gid)
    row = e.get(gid)
    assert row.ladder_level == 1 and row.wait_json is None  # 升一级就立刻重来，不停下
    assert parse_iso(row.next_iteration_at) <= now_dt()
    assert [u["event"] for u in e.detail(gid)["updates"]][-1] == "ladder"
    assert e.detail(gid)["updates"][-1]["details"] == {"text": "ladder", "threshold": 3, "level": 1, "why": ""}
    # 第 1 级：负责人在新会话里只凭账本重来；这一轮作废（环境问题）就再重来一次
    step(e, gid)
    it = latest(e, gid)
    with e.h.ctx.session() as s:
        run = s.get(tm.TeamRun, it.run_id)
        assert (it.role, run.employee_id, run.force_fresh_session) == ("restart", e.emp, True)
        assert run.employee_id == s.get(tm.TeamRun, first.run_id).employee_id
        assert "The last 3 iterations made no progress" in goal_prompt(s, run)
    finish(e, it.run_id, status="failed", failure="runtime_offline")
    step(e, gid)
    assert latest(e, gid).phase == "abandoned"
    it = iterate(e, gid)
    assert it.role == "restart" and e.get(gid).ladder_level == 1
    # 重来之后这一级里接着新会话推进，不再每轮清空
    it = iterate(e, gid)
    with e.h.ctx.session() as s:
        run = s.get(tm.TeamRun, it.run_id)
        assert (it.role, run.force_fresh_session) == ("work", False)
        assert "Starting over" not in goal_prompt(s, run)
    assert (e.get(gid).ladder_level, e.get(gid).no_progress) == (1, 2)
    # 最早两轮滑出一小时窗口后，才有名额再开两轮。
    with e.h.ctx.session() as s:
        s.query(tm.TeamGoalIteration).filter(tm.TeamGoalIteration.goal_id == gid,
                                             tm.TeamGoalIteration.seq <= first.seq + 1).update(
            {"started_at": iso_after(-3601)})
    iterate(e, gid)
    assert e.get(gid).ladder_level == 2
    assert e.detail(gid)["updates"][-1]["details"] == {"text": "ladder", "threshold": 3, "level": 2, "why": ""}
    # 第 2 级：最后一轮要员工交决策包；没交也照样暂停找人
    e.set_goal(gid, next_iteration_at=None, wait_json=None)
    step(e, gid)
    it = latest(e, gid)
    assert it.role == "escalate"
    with e.h.ctx.session() as s:
        assert "Escalation level 2" in goal_prompt(s, s.get(tm.TeamRun, it.run_id))
    finish(e, it.run_id, output="I am stuck: the clock cannot be mocked")
    step(e, gid)
    d = e.detail(gid)
    assert d["pause_reason"] == "escalated" and "clock cannot be mocked" in d["pause_detail"]["summary"]
    assert ("goal_paused", "action_required") in e.inbox(e.alice)
    e.post(f"/goals/{gid}/comments", {"content": "skip that test"})
    row = e.get(gid)
    assert row.paused_at is None and row.ladder_level == 0 and "resumed" in row.pending_reasons_json


def test_environment_failures_do_not_count_and_retries_are_followed() -> None:
    e = Env()
    g = e.goal()
    gid = g["id"]
    step(e, gid)
    it = latest(e, gid)
    retry = f"trun_{uuid.uuid4().hex}"
    finish(e, it.run_id, status="failed", failure="agent_error.provider_network")
    with e.h.ctx.session() as s:  # 平台自动重试的那次
        s.add(tm.TeamRun(id=retry, space_id=e.space, employee_id=e.emp, kind="goal", goal_id=gid, status="queued",
                         trigger_source="goal", coalesced_comment_ids_json=[], delivered_comment_ids_json=[],
                         context_json={}, issue_snapshot_json={}, engine="claude", retry_of_run_id=it.run_id,
                         created_at=iso()))
    step(e, gid)
    assert latest(e, gid).phase == "running" and e.detail(gid)["wait"]["run_id"] == retry
    finish(e, retry, status="failed", failure="runtime_offline")
    step(e, gid)
    it = latest(e, gid)
    row = e.get(gid)
    assert it.phase == "abandoned" and row.no_progress == 0
    assert RETRY_SECONDS - 10 <= (parse_iso(row.next_iteration_at) - now_dt()).total_seconds() <= RETRY_SECONDS
    # 任务本身失败：算一轮无进展，失败原因进账本
    e.set_goal(gid, next_iteration_at=None, wait_json=None)
    step(e, gid)
    finish(e, latest(e, gid).run_id, status="failed", failure="agent_error.tool")
    step(e, gid)
    assert e.get(gid).no_progress == 1
    attempt = e.detail(gid)["ledger"]["attempts"][0]
    assert attempt["status"] == "partial" and "agent_error.tool" in attempt["detail"]


def test_missing_ledger_falls_back_and_counts_as_no_progress() -> None:
    e = Env()
    g = e.goal()
    gid = g["id"]
    it = iterate(e, gid, output="Did a few things\nmore", ledger=False)
    assert (it.ledger_missing, it.progress) == (True, False)
    attempt = e.detail(gid)["ledger"]["attempts"][0]
    assert (attempt["title"], attempt["status"]) == ("Did a few things", "partial")
    # 里程碑完成算进展
    e.set_goal(gid, next_iteration_at=None, wait_json=None)
    step(e, gid)
    write_ledger(e, gid, milestones=[{"title": "draft written", "status": "done"}])
    finish(e, latest(e, gid).run_id)
    step(e, gid)
    assert latest(e, gid).progress is True and e.get(gid).no_progress == 0


def test_a_round_that_moved_something_counts_as_progress() -> None:
    e = Env()
    gid = e.goal()["id"]
    # 只写了账本、什么都没动：没进展
    it = iterate(e, gid)
    assert it.progress is False and e.get(gid).no_progress == 1
    # 这一轮在目标下建了任务（还没人做、也没验收）：有进展
    e.set_goal(gid, next_iteration_at=None, wait_json=None)
    step(e, gid)
    issue = e.post(f"/spaces/{e.space}/issues", {"title": "write temp.py", "goal_id": gid})
    write_ledger(e, gid)
    finish(e, latest(e, gid).run_id)
    step(e, gid)
    assert latest(e, gid).progress is True and e.get(gid).no_progress == 0
    # 这一轮目标下的任务运行跑完了（里程碑还没标、也没交审计）：有进展
    e.set_goal(gid, next_iteration_at=None, wait_json=None)
    step(e, gid)
    work = f"trun_{uuid.uuid4().hex}"
    with e.h.ctx.session() as s:
        s.add(tm.TeamRun(id=work, space_id=e.space, employee_id=e.emp2, kind="issue", issue_id=issue["id"], goal_id=gid,
                         status="queued", trigger_source="assign", coalesced_comment_ids_json=[],
                         delivered_comment_ids_json=[], context_json={}, issue_snapshot_json={}, engine="claude",
                         created_at=iso()))
    write_ledger(e, gid)
    finish(e, latest(e, gid).run_id)
    finish(e, work)
    step(e, gid)
    assert latest(e, gid).progress is True and e.get(gid).no_progress == 0


def test_paused_goals_do_not_iterate() -> None:
    e = Env()
    g = e.goal()
    e.set_goal(g["id"], paused_at=iso(), pause_reason="budget")
    step(e, g["id"])
    assert iterations(e, g["id"]) == []


def test_digest() -> None:
    e = Env()
    g = e.goal(token_budget=1000)
    gid = g["id"]
    iterate(e, gid, not_met("bugs = 0", ok="tests pass"))
    with e.h.ctx.session() as s:
        e.engine.housekeeping(s)
    assert ("goal_digest", "info") not in e.inbox(e.alice)  # 还不到一天
    e.set_goal(gid, created_at=iso_after(-90000))
    with e.h.ctx.session() as s:
        s.query(tm.TeamGoalIteration).filter_by(goal_id=gid).update({"started_at": iso_after(-80000)})
        s.add(tm.TeamRun(id=f"trun_{uuid.uuid4().hex}", space_id=e.space, employee_id=e.emp, kind="issue",
                         goal_id=gid, status="completed", trigger_source="assign", coalesced_comment_ids_json=[],
                         delivered_comment_ids_json=[], context_json={}, issue_snapshot_json={}, engine="claude",
                         input_tokens=600, created_at=iso(), completed_at=iso()))
    with e.h.ctx.session() as s:
        e.engine.housekeeping(s)
    with e.h.ctx.session() as s:
        items = {r.type: r for r in s.query(tm.TeamInboxItem).filter_by(recipient_id=e.alice["id"]).all()}
    assert items["goal_digest"].severity == "info" and "Latest evaluation: 1/2 done conditions met" in \
        items["goal_digest"].body
    assert "goal_budget_warning" not in items  # 额度提醒在运行结束时按八成发，见 test_team_goals
    with e.h.ctx.session() as s:
        e.engine.housekeeping(s)
    with e.h.ctx.session() as s:  # 一天只发一条摘要
        assert s.query(tm.TeamInboxItem).filter_by(recipient_id=e.alice["id"], type="goal_digest").count() == 1


#: 1.6.0 的委托单列（ORM 已删；范围、约束还是目标的列）
LEGACY_CONTRACT = (("scope_project_ids_json", "JSON NOT NULL DEFAULT '[]'"),
                   ("protected_paths_json", "JSON NOT NULL DEFAULT '[]'"), ("ssh_hosts_json", "JSON"),
                   ("contract_version", "INTEGER NOT NULL DEFAULT 1"))
#: ADR-0036 之前的判据（ORM 已删）
LEGACY_CHECKS = ("CREATE TABLE team_goal_checks (id VARCHAR(64), goal_id VARCHAR(64), space_id VARCHAR(64), "
                 "kind VARCHAR(16), name VARCHAR(256), command TEXT, project_id VARCHAR(64), timeout_seconds INTEGER, "
                 "position FLOAT, state VARCHAR(16), output TEXT, ref VARCHAR(256), metric_json JSON, "
                 "protects_json JSON, created_at VARCHAR(40), updated_at VARCHAR(40))")


def add_legacy_contract(conn: Any) -> None:
    for col, ddl in LEGACY_CONTRACT:
        conn.execute(text(f"ALTER TABLE team_goals ADD COLUMN {col} {ddl}"))
    conn.execute(text("CREATE TABLE team_goal_contract_versions (id VARCHAR(64), goal_id VARCHAR(64))"))


def add_legacy_checks(conn: Any) -> None:
    for col in ("verifier_confirmed_at", "verified_at", "checks_requested_at"):
        conn.execute(text(f"ALTER TABLE team_goals ADD COLUMN {col} VARCHAR(40)"))
    conn.execute(text(LEGACY_CHECKS))
    conn.execute(text("CREATE TABLE team_goal_check_results (id VARCHAR(64))"))
    conn.execute(text("ALTER TABLE team_merge_requests ADD COLUMN decided_by VARCHAR(64)"))
    conn.execute(text("ALTER TABLE team_goal_iterations ADD COLUMN regressed_json JSON"))


def insert_goal(conn: Any, gid: str, status: str = "running", **cols: Any) -> None:
    values = {"id": gid, "space_id": "s", "title": "T", "description": "", "scope": "", "constraints": "",
              "done_when": "", "stop_if": "", "status": status, "owner_type": "employee", "owner_id": "e",
              "proposer_id": "u", "created_by_type": "member", "created_by_id": "u", "stall_threshold": 3,
              "revision": 1, "created_at": "t", "updated_at": "t", "pending_reasons_json": "[]", **cols}
    conn.execute(text(f"INSERT INTO team_goals ({', '.join(values)}) VALUES ({', '.join(':' + k for k in values)})"),
                 values)


def test_startup_migrates_1_6_goals() -> None:
    """1.6.0 的目标：状态改名（待验收的算已达成）、关键结果成为达成条件、stop_when 成为停止条件、计划和汇报进账本、
    委托单上的不许改的文件并进约束；没有达成条件的在跑目标暂停等人补；再删旧列旧表。"""
    engine = create_engine("sqlite://", future=True)
    ControlStore(engine=engine)
    with engine.begin() as conn:
        add_legacy_contract(conn)
        for col, ddl in (("require_plan_confirm", "BOOLEAN NOT NULL DEFAULT 1"), ("plan", "TEXT"),
                         ("plan_confirmed_at", "VARCHAR(40)"), ("plan_confirmed_by", "VARCHAR(64)"),
                         ("submitted_at", "VARCHAR(40)"), ("stop_when", "TEXT"), ("next_review_at", "VARCHAR(40)"),
                         ("require_merge_approval", "BOOLEAN NOT NULL DEFAULT 1")):
            conn.execute(text(f"ALTER TABLE team_goals ADD COLUMN {col} {ddl}"))
        conn.execute(text("CREATE INDEX idx_team_goals_review ON team_goals (status, next_review_at)"))
        for col in ("achievements", "next_steps", "abandoned"):
            conn.execute(text(f"ALTER TABLE team_goal_updates ADD COLUMN {col} TEXT"))
        conn.execute(text("CREATE TABLE team_goal_key_results (id VARCHAR(64), goal_id VARCHAR(64), "
                          "space_id VARCHAR(64), name VARCHAR(256), comparator VARCHAR(8), target_value FLOAT, "
                          "current_value FLOAT, unit VARCHAR(32), position FLOAT)"))
        conn.execute(text("CREATE TABLE team_goal_kr_changes (id VARCHAR(64))"))
        conn.execute(text(LEGACY_CHECKS))
        for gid, status in (("g1", "planning"), ("g2", "active"), ("g3", "in_review")):
            insert_goal(conn, gid, status, scope="src/" if gid == "g2" else "", constraints="keep API",
                        protected_paths_json='["infra/"]' if gid == "g2" else "[]", contract_version=1,
                        require_plan_confirm=1, plan="1. do it" if gid == "g1" else "", plan_confirmed_at="c1",
                        submitted_at="s1", stop_when="the API changes" if gid == "g2" else "", require_merge_approval=1)
        conn.execute(text("INSERT INTO team_goal_key_results VALUES ('k1', 'g2', 's', 'coverage', 'gte', 95, 96, "
                          "'%', 0), ('k2', 'g2', 's', 'bugs', 'lte', 0, 3, '', 1)"))
        conn.execute(text("INSERT INTO team_goal_checks (id, goal_id, space_id, kind, name, command, position) "
                          "VALUES ('c1', 'g3', 's', 'manual', 'demo signed off', '', 0)"))
        conn.execute(text("INSERT INTO team_goal_updates (id, goal_id, space_id, kind, author_type, author_id, "
                          "content, event, created_at, achievements, next_steps, abandoned) VALUES ('u1', 'g2', 's', "
                          "'report', 'employee', 'e', 'round 1', '', 't', 'wrote tests', 'more', 'mocks'), "
                          "('u2', 'g2', 's', 'comment', 'member', 'u', 'hi', '', 't', '', '', '')"))
    ControlStore(engine=engine)
    cols = {c["name"] for c in inspect(engine).get_columns("team_goals")}
    assert not cols & {"require_plan_confirm", "plan", "stop_when", "require_merge_approval", "next_review_at",
                       "protected_paths_json", "verified_at"}
    assert {"scope", "constraints", "done_when", "stop_if"} <= cols
    assert not {"team_goal_key_results", "team_goal_kr_changes", "team_goal_checks"} & \
        set(inspect(engine).get_table_names())
    with engine.connect() as conn:
        goals = {r.id: r for r in conn.execute(text(
            "SELECT id, status, achieved_at, scope, constraints, done_when, stop_if, pause_reason FROM team_goals"))}
        assert [goals[i].status for i in ("g1", "g2", "g3")] == ["running", "running", "achieved"]
        assert goals["g3"].achieved_at == "s1" and goals["g3"].done_when == "demo signed off"
        g2 = goals["g2"]
        assert (g2.scope, g2.constraints, g2.stop_if) == ("src/", "keep API\n不许改这些文件：infra/", "the API changes")
        assert g2.done_when == "coverage ≥ 95%\nbugs ≤ 0" and g2.pause_reason is None
        assert goals["g1"].pause_reason == "done_when_missing"  # 没有达成条件：等人补
        ledger = conn.execute(text("SELECT goal_id, kind, title, detail FROM team_goal_ledger ORDER BY goal_id")).all()
        assert [(r.goal_id, r.kind, r.title) for r in ledger] == [("g1", "milestone", "Plan"), ("g2", "attempt", "round 1")]
        assert "Done: wrote tests" in ledger[1].detail and "Dropped: mocks" in ledger[1].detail
        assert [r.kind for r in conn.execute(text("SELECT kind FROM team_goal_updates"))] == ["comment"]
    ControlStore(engine=engine)  # 可重入
    with engine.connect() as conn:
        assert conn.execute(text("SELECT done_when FROM team_goals WHERE id = 'g2'")).scalar() == \
            "coverage ≥ 95%\nbugs ≤ 0"


def test_startup_detaches_sub_goals() -> None:
    """不再有子目标：存量子目标变成独立目标，没设额度的沿用最近一级上级的额度，再删 parent_id 和它的索引。"""
    engine = create_engine("sqlite://", future=True)
    ControlStore(engine=engine)
    with engine.begin() as conn:
        conn.execute(text("ALTER TABLE team_goals ADD COLUMN parent_id VARCHAR(64)"))
        conn.execute(text("CREATE INDEX idx_team_goals_parent ON team_goals (parent_id)"))
        for gid, parent, budget in (("root", None, 1000), ("mid", "root", None), ("leaf", "mid", None),
                                    ("own", "root", 50), ("free", None, None)):
            insert_goal(conn, gid, parent_id=parent, token_budget=budget, done_when="x")
    ControlStore(engine=engine)
    assert "parent_id" not in {c["name"] for c in inspect(engine).get_columns("team_goals")}
    with engine.connect() as conn:
        budgets = dict(conn.execute(text("SELECT id, token_budget FROM team_goals")).all())
    assert budgets == {"root": 1000, "mid": 1000, "leaf": 1000, "own": 50, "free": None}
    ControlStore(engine=engine)  # 可重入


def test_startup_folds_decisions_into_facts() -> None:
    """待定决策去掉了（ADR-0041）：存量决策转成已知事实，写明默认或人的回答；再删决策那几列。"""
    engine = create_engine("sqlite://", future=True)
    ControlStore(engine=engine)
    with engine.begin() as conn:
        for col, ddl in (("options_json", "JSON NOT NULL DEFAULT '[]'"), ("default_choice", "TEXT NOT NULL DEFAULT ''"),
                         ("answer", "TEXT NOT NULL DEFAULT ''"), ("answered_by", "VARCHAR(64)"),
                         ("answered_at", "VARCHAR(40)")):
            conn.execute(text(f"ALTER TABLE team_goal_ledger ADD COLUMN {col} {ddl}"))
        insert_goal(conn, "g", done_when="x")
        for eid, kind, title, status, default, answer in (
                ("d1", "decision", "drop IE11?", "open", "drop", ""),
                ("d2", "decision", "cache layer", "resolved", "redis", "use memcached"),
                ("f1", "fact", "CI on node 3", "", "", "")):
            conn.execute(text(
                "INSERT INTO team_goal_ledger (id, goal_id, space_id, kind, title, detail, status, position, "
                "options_json, default_choice, answer, author_type, author_id, created_at, updated_at) VALUES "
                "(:id, 'g', 's', :k, :t, '', :st, 0, '[]', :d, :a, 'employee', 'e', 't', 't')"),
                {"id": eid, "k": kind, "t": title, "st": status, "d": default, "a": answer})
    with engine.begin() as conn:
        conn.execute(text("INSERT INTO team_inbox (id, space_id, recipient_id, type, severity, title, body, "
                          "details_json, read, archived, created_at) VALUES "
                          "('in1', 's', 'u', 'goal_decision', 'info', 'x', '', '{}', 0, 0, 't')"))
    ControlStore(engine=engine)
    cols = {c["name"] for c in inspect(engine).get_columns("team_goal_ledger")}
    assert not cols & {"options_json", "default_choice", "answer", "answered_by", "answered_at"}
    with engine.connect() as conn:
        rows = {r[0]: r[1:] for r in conn.execute(text("SELECT id, kind, status, title FROM team_goal_ledger"))}
    assert rows == {"d1": ("fact", "", "（原待定决策）drop IE11? → 按默认：drop"),
                    "d2": ("fact", "", "（原待定决策）cache layer → 已回答：use memcached"),
                    "f1": ("fact", "", "CI on node 3")}
    with engine.connect() as conn:
        assert conn.scalar(text("SELECT COUNT(*) FROM team_inbox WHERE type = 'goal_decision'")) == 0
    ControlStore(engine=engine)  # 可重入


def test_startup_folds_checks_into_done_conditions() -> None:
    """判据（ADR-0036 之前）：每条检查成为达成条件里的一行，检查读的文件并进约束；起草中的开始跑、待验收的算已达成；
    等人批的合并请求改由评估审；模板快照里的目标一并摊开。"""
    engine = create_engine("sqlite://", future=True)
    ControlStore(engine=engine)
    with engine.begin() as conn:
        add_legacy_checks(conn)
        conn.execute(text("INSERT INTO team_projects (id, space_id, title, description, icon, status, priority, "
                          "created_by, created_at, updated_at) VALUES ('p1', 's', 'App', '', '', 'planned', 'none', "
                          "'u', 't', 't')"))
        insert_goal(conn, "a", description="ship A", constraints="no deps")
        insert_goal(conn, "b", "verified", verified_at="v1")
        insert_goal(conn, "c", "drafting")
        for cid, gid, kind, name, command, pid, metric, protects, pos in (
                ("k1", "a", "command", "unit", "pytest", "p1", None, '["tests/"]', 0),
                ("k2", "a", "command", "cov", "make cov", "p1",
                 '{"pattern": "cov (\\\\d+)", "comparator": "gte", "target": 90, "unit": "%"}', '["ci.sh"]', 1),
                ("k3", "a", "manual", "demo looks right", "", None, None, "[]", 2),
                ("k4", "b", "manual", "signed off", "", None, None, "[]", 0)):
            conn.execute(text(
                "INSERT INTO team_goal_checks (id, goal_id, space_id, kind, name, command, project_id, metric_json, "
                "protects_json, position) VALUES (:id, :g, 's', :k, :n, :c, :p, :m, :pr, :pos)"),
                {"id": cid, "g": gid, "k": kind, "n": name, "c": command, "p": pid, "m": metric, "pr": protects,
                 "pos": pos})
        conn.execute(text(
            "INSERT INTO team_merge_requests (id, space_id, goal_id, project_id, employee_id, connection_id, repo, "
            "source_branch, target_branch, title, description, mr_url, state, error, reason, created_at, updated_at) "
            "VALUES ('m1', 's', 'a', 'p1', 'e', 'c', 'acme/app', 'f', 'main', '', '', '', 'pending', '', '', 't', 't')"))
        template = {"projects": [{"key": "p1", "title": "App"}],
                    "goals": [{"key": "g1", "title": "T", "description": "d", "auto_achieve": True,
                               "contract": {"scope": "auth", "constraints": "", "protected_paths": ["infra/"],
                                            "token_budget": 500, "merge_policy": "approve"},
                               "checks": [{"kind": "manual", "name": "m"},
                                          {"kind": "command", "name": "c", "command": "true", "project_key": "p1",
                                           "protects": ["x"]}]},
                              {"key": "g2", "title": "U", "description": "", "token_budget": 9, "checks": []}]}
        conn.execute(text("INSERT INTO team_templates (id, name, description, source_space_id, published_by, status, "
                          "content_json, summary_json, install_count, created_at, updated_at) VALUES ('tpl1', 'n', '', "
                          "'s', 'u', 'published', :c, '{}', 0, 't', 't')"),
                     {"c": json.dumps(template)})
    ControlStore(engine=engine)
    assert not {"team_goal_checks", "team_goal_check_results"} & set(inspect(engine).get_table_names())
    assert not {"verifier_confirmed_at", "verified_at", "checks_requested_at"} & \
        {c["name"] for c in inspect(engine).get_columns("team_goals")}
    assert "decided_by" not in {c["name"] for c in inspect(engine).get_columns("team_merge_requests")}
    with engine.connect() as conn:
        goals = {r.id: r for r in conn.execute(text(
            "SELECT id, status, achieved_at, constraints, done_when, pause_reason FROM team_goals"))}
        assert goals["a"].done_when == ("unit：在项目「App」里运行 `pytest`，退出码为 0\n"
                                        "cov：在项目「App」里运行 `make cov`，退出码为 0，且输出里 /cov (\\d+)/ 取到的数 ≥ 90%\n"
                                        "demo looks right")
        assert goals["a"].constraints == "no deps\n不许改这些文件：tests/, ci.sh"
        assert (goals["b"].status, goals["b"].achieved_at, goals["b"].done_when) == ("achieved", "v1", "signed off")
        assert (goals["c"].status, goals["c"].pause_reason) == ("running", "done_when_missing")
        assert goals["a"].pause_reason is None
        assert conn.execute(text("SELECT state FROM team_merge_requests")).scalar() == "verifying"
        tpl = json.loads(conn.execute(text("SELECT content_json FROM team_templates")).scalar())["goals"]
        assert tpl[0] == {"key": "g1", "title": "T", "description": "d", "token_budget": 500, "scope": "auth",
                          "constraints": "不许改这些文件：infra/, x", "stop_if": "",
                          "done_when": "m\nc：在项目「App」里运行 `true`，退出码为 0"}
        assert tpl[1] == {"key": "g2", "title": "U", "description": "", "token_budget": 9, "scope": "",
                          "constraints": "", "done_when": "", "stop_if": ""}
    ControlStore(engine=engine)  # 可重入


def test_cancel_or_delete_goal_cancels_its_queued_run() -> None:
    e = Env()
    for close in ("cancel", "delete"):
        g = e.goal()
        step(e, g["id"])
        run_id = latest(e, g["id"]).run_id
        if close == "cancel":
            e.post(f"/goals/{g['id']}/cancel")
        else:
            assert e.req("DELETE", f"/goals/{g['id']}").status_code == 200
        with e.h.ctx.session() as s:
            assert s.get(tm.TeamRun, run_id).status == "cancelled", close


def test_deleting_the_space_removes_goal_tables() -> None:
    e = Env()
    g = e.goal()
    iterate(e, g["id"], not_met())
    with e.h.ctx.session() as s:
        for model in (tm.TeamGoalIteration, tm.TeamGoalLedgerEntry):
            assert s.query(model).filter_by(space_id=e.space).count() > 0, model
    assert e.req("DELETE", f"/spaces/{e.space}").status_code == 200
    with e.h.ctx.session() as s:
        for model in (tm.TeamGoal, tm.TeamGoalIteration, tm.TeamGoalLedgerEntry, tm.TeamGoalUpdate):
            assert s.query(model).filter_by(space_id=e.space).count() == 0, model


def test_only_shared_state_counts_and_evaluation_sees_what_was_pushed() -> None:
    from awb_cp.team.goal_engine import GOAL_WORKFLOW, EVALUATION_WORKFLOW, _work_lines

    assert "Only shared places count" in GOAL_WORKFLOW and "never at anyone's working directory" in GOAL_WORKFLOW
    assert "default branch of each Git project" in EVALUATION_WORKFLOW and "not delivered" in EVALUATION_WORKFLOW
    e = Env()
    gid = e.goal(done_when="temp.py converts")["id"]
    with e.h.ctx.session() as s:
        for n, push in ((1, {"ok": True, "sha": "abcdef1234567"}), (2, {"ok": False, "error": "denied"}), (3, None)):
            s.add(tm.TeamIssue(id=f"tis_{n}", space_id=e.space, number=n, title=f"T{n}", status="in_review",
                               creator_type="employee", creator_id=e.emp, properties_json={}, goal_id=gid,
                               last_activity_at=iso(), created_at=iso(), updated_at=iso()))
            s.add(tm.TeamRun(id=f"trun_{n}", space_id=e.space, employee_id=e.emp2, kind="issue", issue_id=f"tis_{n}",
                             status="completed", trigger_source="assign", coalesced_comment_ids_json=[],
                             delivered_comment_ids_json=[], context_json={}, issue_snapshot_json={}, engine="claude",
                             created_at=iso(), completed_at=iso(), branch_name=f"agent/e2/s-{n}", push_json=push))
    with e.h.ctx.session() as s:
        lines = _work_lines(s, s.get(tm.TeamGoal, gid), project_access.member(e.alice["id"]), set())
    assert "`agent/e2/s-1` (pushed `abcdef1234`)" in lines
    assert "`agent/e2/s-2` (NOT pushed: denied)" in lines
    assert "`agent/e2/s-3` (nothing pushed)" in lines


def test_goal_prompt_uses_project_facts_visible_to_the_proposer_and_employee_owner() -> None:
    e = Env()
    gid = e.goal(e.bob)["id"]
    projects = {}
    issues = {}
    for label, author, visibility, members in (
        ("workspace", e.alice, "workspace", []),
        ("shared-private", e.alice, "private", [e.bob["id"]]),
        ("owner-only", e.alice, "private", []),
        ("proposer-only", e.bob, "private", []),
    ):
        project = e.post(f"/spaces/{e.space}/projects", {
            "title": f"project-{label}", "visibility": visibility, "member_ids": members,
        }, author)
        projects[label] = project["id"]
        issues[label] = e.post(f"/spaces/{e.space}/issues", {
            "title": f"issue-{label}", "goal_id": gid, "project_id": project["id"],
        }, author)["id"]
    with e.h.ctx.session() as s:
        for label, project_id in projects.items():
            s.add(tm.TeamMergeRequest(
                id=f"mr-{label}", space_id=e.space, goal_id=gid, issue_id=issues[label], project_id=project_id,
                employee_id=e.emp2, connection_id="connection", repo=f"example/{label}", source_branch=f"merge-{label}",
                target_branch="main", state="verifying", created_at=iso(), updated_at=iso(),
            ))
        for suffix, context, completed_at in (
            ("workspace", {}, iso_after(-60)),
            ("previously-private", {"access_project_ids": [projects["owner-only"]]}, iso()),
        ):
            s.add(tm.TeamRun(
                id=f"run-{suffix}", space_id=e.space, issue_id=issues["workspace"], goal_id=gid,
                employee_id=e.emp2, kind="issue", status="completed", trigger_source="assign", engine="claude",
                context_json=context, issue_snapshot_json={}, branch_name=f"branch-{suffix}",
                changed_files_json=[f"{suffix}.py"], created_at=completed_at, completed_at=completed_at,
            ))
        s.add(tm.TeamGoalIteration(
            id="previous", space_id=e.space, goal_id=gid, seq=1, phase="done",
            run_id="run-workspace", evaluation_run_id="run-previously-private", started_at=iso_after(-120),
        ))
        s.add_all([
            tm.TeamGoalLedgerEntry(
                id="private-evidence", goal_id=gid, space_id=e.space, kind="attempt", iteration_id="previous",
                author_type="system", title="previously-private ledger evidence", created_at=iso(), updated_at=iso(),
            ),
            tm.TeamGoalLedgerEntry(
                id="shared-plan", goal_id=gid, space_id=e.space, kind="fact", author_type="member",
                author_id=e.bob["id"], title="shared goal notes", created_at=iso(), updated_at=iso(),
            ),
        ])
        for label, details in (
            ("shared-private", {"scope_project_ids": [projects["shared-private"]], "merge_request_id": "mr-shared-private"}),
            ("owner-only", {"scope_project_ids": [projects["owner-only"]], "merge_request_id": "mr-owner-only"}),
            ("legacy", None),
        ):
            s.add(tm.TeamGoalUpdate(
                id=f"update-{label}", goal_id=gid, space_id=e.space, kind="system", author_type="system",
                event="merge_failed", content=f"activity-{label} merge-{label}", details_json=details, created_at=iso(),
            ))
        goal = s.get(tm.TeamGoal, gid)
        run_id = e.engine.enqueue_evaluation(s, goal, "evaluate", {})
        assert run_id is not None
        work = tm.TeamRun(space_id=e.space, employee_id=e.emp, goal_id=gid, originator_user_id=e.bob["id"])
        work_prompt = goal_prompt(s, work)
    node_id = e.h.default_node["id"]
    runs = e.h.ctx.services["runs"]
    (payload,) = runs.claim_for_node(node_id, None)
    assert payload["run_id"] == run_id
    prompt = payload["prompt"]
    for label in ("workspace", "shared-private"):
        assert f"issue-{label}" in prompt and f"project-{label}" in prompt and f"merge-{label}" in prompt
        assert f"issue-{label}" in work_prompt and f"merge-{label}" in work_prompt
    for label in ("owner-only", "proposer-only", "previously-private"):
        assert label not in prompt and label not in work_prompt
    assert "activity-shared-private" in work_prompt and "activity-legacy" not in work_prompt
    assert "shared goal notes" in work_prompt
    assert work_prompt.count("merge-shared-private") == 1
    assert "branch-workspace" in prompt and "workspace.py" in prompt
    with e.h.ctx.session() as s:
        assert s.get(tm.TeamRun, run_id).context_json["access_project_ids"] == sorted(
            [projects["workspace"], projects["shared-private"]])
    assert e.req("GET", f"/runs/{run_id}", user=e.bob).status_code == 200
    removed = e.req("DELETE", f"/projects/{projects['shared-private']}/members/{e.bob['id']}")
    assert removed.status_code == 200, removed.text
    assert e.req("GET", f"/runs/{run_id}", user=e.bob).status_code == 404
    assert runs.report_claim(node_id, run_id, payload["run_token"]) == {"accepted": False}


# ---------------------------------------------------------------------------
# 有事才醒（ADR-0047）
# ---------------------------------------------------------------------------


def _wait_round(e: Env, gid: str, nxt: dict) -> tm.TeamGoalIteration:
    """开一轮，负责人经工具写账本并交代 ``next``，运行结束、结算。"""
    e.set_goal(gid, next_iteration_at=None, wait_json=None)
    step(e, gid)
    it = latest(e, gid)
    out = e.tool(token_for(e, it.run_id), "goal_ledger_update",
                 {"attempts": [{"title": "asked for access", "result": "partial"}], "next": nxt})
    assert out["next"]["action"] == nxt["action"]
    finish(e, it.run_id)
    step(e, gid)
    return latest(e, gid)


def test_a_waiting_owner_sleeps_until_what_it_waits_on_changes() -> None:
    e = Env()
    gid = e.goal()["id"]
    step(e, gid)
    token = token_for(e, latest(e, gid).run_id)
    waited = e.tool(token, "issue_create", {"title": "grant repo access"})
    other = e.tool(token, "issue_create", {"title": "unrelated"})
    write_ledger(e, gid)
    finish(e, latest(e, gid).run_id)
    step(e, gid)
    it = _wait_round(e, gid, {"action": "wait", "reason": "needs repo access", "issues": [waited["identifier"]]})
    assert it.next_json["issues"] == [waited["id"]]
    d = e.detail(gid)
    assert (d["wait"]["kind"], d["wait"]["issues"], d["wait"]["reason"]) == ("waiting", [waited["id"]], "needs repo access")
    assert d["iterations"][0]["next"]["action"] == "wait" and e.get(gid).no_progress == 0
    seq = it.seq
    # 不定时开轮；不在等的任务被标阻塞也不醒
    for _ in range(2):
        e.set_goal(gid, next_iteration_at=None)
        step(e, gid)
    with e.h.ctx.session() as s:
        e.engine.mark_event(s, s.get(tm.TeamGoal, gid), "issue_blocked", issue_id=other["id"])
    assert e.req("POST", f"/issues/{other['id']}/comments", {"content": "fyi"}, e.bob).status_code == 200
    step(e, gid)
    assert latest(e, gid).seq == seq and e.detail(gid)["wait"]["kind"] == "waiting"
    # 在等的任务上有人回话 → 醒，接着原来的会话
    assert e.req("POST", f"/issues/{waited['id']}/comments", {"content": "done, try now"}, e.bob).status_code == 200
    step(e, gid)
    it = latest(e, gid)
    assert it.seq == seq + 1 and "issue_comment" in it.reasons_json and e.get(gid).wait_json is None
    with e.h.ctx.session() as s:
        assert s.get(tm.TeamRun, it.run_id).force_fresh_session is False
    # 再等它：任务状态一变也醒
    finish(e, it.run_id)
    step(e, gid)
    _wait_round(e, gid, {"action": "wait", "issues": [waited["id"]]})
    assert e.req("PATCH", f"/issues/{waited['id']}", {"status": "in_progress"}).status_code == 200
    step(e, gid)
    assert "issue_changed" in latest(e, gid).reasons_json


def test_goal_wait_hides_private_tasks_and_their_reason() -> None:
    e = Env()
    try:
        gid = e.goal()["id"]
        project = e.post(f"/spaces/{e.space}/projects", {"title": "Private", "visibility": "private"})
        issue = e.post(f"/spaces/{e.space}/issues", {
            "title": "Private wait", "project_id": project["id"], "goal_id": gid,
        })
        e.set_goal(gid, wait_json={"issues": [issue["id"]], "reason": "Private wait reason", "since": iso()})
        assert e.detail(gid)["wait"]["issues"] == [issue["id"]]
        wait = e.req("GET", f"/goals/{gid}", user=e.bob).json()["result"]["wait"]
        assert (wait["kind"], wait["issues"], wait["reason"]) == ("waiting", [], "")
    finally:
        e.h.close()


def test_waits_end_on_delivered_work_a_human_comment_or_until() -> None:
    e = Env()
    gid = e.goal()["id"]
    it = _wait_round(e, gid, {"action": "wait", "until": iso_after(3600), "reason": "check the nightly report"})
    assert e.detail(gid)["wait"]["until"] == it.next_json["until"]
    # 有交付等验收：总能叫醒
    with e.h.ctx.session() as s:
        e.engine.mark_event(s, s.get(tm.TeamGoal, gid), "issue_in_review", issue_id="tiss_other")
    step(e, gid)
    assert latest(e, gid).seq == it.seq + 1
    finish(e, latest(e, gid).run_id)
    step(e, gid)
    # 人在目标上留言
    it = _wait_round(e, gid, {"action": "wait", "until": iso_after(3600)})
    e.post(f"/goals/{gid}/comments", {"content": "the report is in"})
    step(e, gid)
    assert latest(e, gid).seq == it.seq + 1 and "comment" in latest(e, gid).reasons_json
    finish(e, latest(e, gid).run_id)
    step(e, gid)
    # 到点
    it = _wait_round(e, gid, {"action": "wait", "until": iso_after(3600)})
    e.set_goal(gid, wait_json={**e.get(gid).wait_json, "until": iso_after(-1)})
    step(e, gid)
    assert latest(e, gid).seq == it.seq + 1 and "wait_until" in latest(e, gid).reasons_json


def test_next_is_validated_and_only_for_the_owners_iteration() -> None:
    e = Env()
    gid = e.goal()["id"]
    step(e, gid)
    token = token_for(e, latest(e, gid).run_id)
    for bad in ({"action": "sleep"}, {"action": "wait"}, {"action": "wait", "until": iso_after(-60)},
                {"action": "wait", "until": iso_after(40 * 86400)}):
        assert e.call(token, "goal_ledger_update", {"next": bad}).status_code == 400, bad
    other, _ = e.token(goal_id=gid, kind="issue")
    r = e.call(other, "goal_ledger_update", {"facts": ["f"], "next": {"action": "continue"}})
    assert r.json()["code"] == "team_goal_next_not_owner"


def test_throttled_shows_when_the_next_iteration_starts() -> None:
    e = Env()
    gid = e.goal()["id"]
    # 一小时内已自动开满：给出最早那轮滑出窗口的准确时刻，不是「马上开」
    with e.h.ctx.session() as s:
        for n in range(6):
            s.add(tm.TeamGoalIteration(id=f"tgit_{uuid.uuid4().hex}", goal_id=gid, space_id=e.space, seq=n + 1,
                                       role="work", reasons_json=[], phase="done", ladder_level=0,
                                       ledger_missing=False, submission="", tokens=0,
                                       started_at=iso_after(-3000 + n * 60), finished_at=iso_after(-2950 + n * 60)))
    e.set_goal(gid, pending_reasons_json=["issue_blocked"], next_iteration_at=None)
    step(e, gid)
    wait = e.detail(gid)["wait"]
    assert wait["kind"] == "throttled" and 560 <= (parse_iso(wait["until"]) - now_dt()).total_seconds() <= 600
    assert latest(e, gid).seq == 6


def test_work_delivered_before_the_round_settles_wakes_the_wait_right_away() -> None:
    e = Env()
    gid = e.goal()["id"]
    step(e, gid)
    it = latest(e, gid)
    token = token_for(e, it.run_id)
    issue = e.tool(token, "issue_create", {"title": "prototype"})
    e.tool(token, "goal_ledger_update", {"attempts": [{"title": "x", "result": "partial"}],
                                         "next": {"action": "wait", "issues": [issue["id"]]}})
    work = f"trun_{uuid.uuid4().hex}"
    with e.h.ctx.session() as s:
        s.add(tm.TeamRun(id=work, space_id=e.space, employee_id=e.emp2, kind="issue", goal_id=gid, issue_id=issue["id"],
                         status="running", trigger_source="assign", coalesced_comment_ids_json=[],
                         delivered_comment_ids_json=[], context_json={}, issue_snapshot_json={}, engine="claude",
                         created_at=iso()))
    finish(e, it.run_id)
    step(e, gid)
    assert latest(e, gid).phase == "work"
    # 负责人跑完后、这一轮结算前，派出的任务交付了
    with e.h.ctx.session() as s:
        e.engine.mark_event(s, s.get(tm.TeamGoal, gid), "issue_in_review", issue_id=issue["id"])
    finish(e, work)
    step(e, gid)
    assert e.get(gid).wait_json["woke"] is True
    step(e, gid)
    assert latest(e, gid).seq == it.seq + 1 and "issue_in_review" in latest(e, gid).reasons_json


def _to_evaluating(e: Env, gid: str) -> tm.TeamGoalIteration:
    e.set_goal(gid, next_iteration_at=None, wait_json=None)
    step(e, gid)
    it = latest(e, gid)
    write_ledger(e, gid)
    e.tool(token_for(e, it.run_id), "goal_submit", {"audit": "checked"})
    finish(e, it.run_id)
    step(e, gid)
    it = latest(e, gid)
    assert it.phase == "evaluating" and it.evaluation_run_id
    return it


def test_retried_evaluation_can_still_report_its_verdict() -> None:
    """评估因网络原因失败、自动重试：重试的那次交的结论照样算，目标能达成，不会卡住。"""
    e = Env()
    gid = e.goal()["id"]
    it = _to_evaluating(e, gid)
    with e.h.ctx.session() as s:
        e.h.ctx.services["runs"].fail(s, s.get(tm.TeamRun, it.evaluation_run_id), "agent_error.provider_network", "reset")
    with e.h.ctx.session() as s:
        retry = s.scalar(select(tm.TeamRun).where(tm.TeamRun.retry_of_run_id == it.evaluation_run_id))
        assert retry is not None
        retry_id = retry.id
        retry.status = "running"
    # 最初那次已经不算了：它再来交结论被拒
    assert e.call(token_for(e, it.evaluation_run_id), "goal_evaluation_report", met("pytest exits 0")).status_code in (403, 409)
    assert e.tool(token_for(e, retry_id), "goal_evaluation_report", met("pytest exits 0"))["recorded"]
    finish(e, retry_id)
    step(e, gid)
    assert e.get(gid).status == "achieved"


def test_editing_done_conditions_during_evaluation_restarts_it() -> None:
    """评估进行中人改了达成条件：旧评估作废（它读的是旧条件），交上来的结论不算，下一步按新条件重开评估。"""
    e = Env()
    gid = e.goal()["id"]
    it = _to_evaluating(e, gid)
    old = it.evaluation_run_id
    r = e.req("PATCH", f"/goals/{gid}", {"done_when": "pytest exits 0\nREADME updated"})
    assert r.status_code == 200, r.text
    with e.h.ctx.session() as s:
        assert s.get(tm.TeamRun, old).status == "cancelled"
    assert e.call(token_for(e, old), "goal_evaluation_report", met("pytest exits 0")).status_code in (403, 409)
    assert e.get(gid).status == "running"
    step(e, gid)
    again = latest(e, gid)
    assert again.id == it.id and again.phase == "evaluating" and again.evaluation_run_id not in (None, old)
    # 只改标题之类不动评估
    e.req("PATCH", f"/goals/{gid}", {"title": "Ship A now"})
    assert latest(e, gid).evaluation_run_id == again.evaluation_run_id


def test_goal_whose_owner_can_no_longer_run_is_paused_not_left_spinning() -> None:
    """负责人员工归档了：目标暂停（owner_unavailable）并告诉提出人，不在后台隔几小时空转一次。"""
    e = Env()
    gid = e.goal()["id"]
    with e.h.ctx.session() as s:
        s.get(tm.TeamEmployee, e.emp).archived_at = iso()
    e.set_goal(gid, next_iteration_at=None, wait_json=None)
    step(e, gid)
    goal = e.get(gid)
    assert goal.paused_at and goal.pause_reason == "owner_unavailable"
    assert e.detail(gid)["pause_reason"] == "owner_unavailable"


def test_archiving_a_squad_hands_its_goals_to_the_leader() -> None:
    """归档小队：它负责的、还在推进的目标照任务的口径转给原 leader，不会因为负责人没了停在那里。"""
    e = Env()
    sq = e.post(f"/spaces/{e.space}/squads", {"name": "Core", "leader_id": e.emp})["id"]
    gid = e.goal(owner_type="squad", owner_id=sq)["id"]
    r = e.req("DELETE", f"/squads/{sq}")
    assert r.status_code == 200, r.text
    goal = e.get(gid)
    assert (goal.owner_type, goal.owner_id) == ("employee", e.emp) and not goal.paused_at


def test_three_rounds_in_a_row_that_never_ran_pause_the_goal() -> None:
    e = Env()
    gid = e.goal()["id"]
    for n in range(3):
        e.set_goal(gid, next_iteration_at=None)
        step(e, gid)
        finish(e, latest(e, gid).run_id, status="failed", failure="runtime_offline")
        with e.h.ctx.session() as s:
            s.get(tm.TeamRun, latest(e, gid).run_id).error = "node node-a is offline"
        step(e, gid)
        assert latest(e, gid).phase == "abandoned"
        assert e.get(gid).paused_at is None if n < 2 else e.get(gid).pause_reason == "runs_failed"
    d = e.detail(gid)
    assert d["pause_detail"]["count"] == 3 and d["pause_detail"]["failure_reason"] == "runtime_offline"
    assert "node node-a is offline" in d["pause_detail"]["error"]
    assert ("goal_paused", "action_required") in e.inbox(e.alice)
    # 恢复后重新计数：再没跑成一轮不会马上又暂停
    e.post(f"/goals/{gid}/resume")
    e.set_goal(gid, next_iteration_at=None)
    step(e, gid)
    finish(e, latest(e, gid).run_id, status="failed", failure="runtime_offline")
    step(e, gid)
    assert e.get(gid).paused_at is None


def test_blockers_list_the_root_causes_once_with_what_waits_on_them() -> None:
    e = Env()
    gid = e.goal()["id"]
    step(e, gid)
    token = token_for(e, latest(e, gid).run_id)
    env = e.tool(token, "issue_create", {"title": "fix the environment"})
    api = e.tool(token, "issue_create", {"title": "points api"})
    refund = e.tool(token, "issue_create", {"title": "refunds"})
    doing = e.tool(token, "issue_create", {"title": "in flight"})
    report = e.tool(token, "issue_create", {"title": "report"})
    e.tool(token, "issue_status", {"issue_id": env["id"], "status": "blocked", "unblock_owner_type": "member",
                                   "unblock_owner_id": e.bob["id"], "unblock_ask": "fix stdout_cap"})
    for waiting in (api, refund):
        e.tool(token, "issue_status", {"issue_id": waiting["id"], "status": "blocked", "waiting_issue_ids": [env["id"]]})
    e.tool(token, "issue_status", {"issue_id": doing["id"], "status": "in_progress"})
    # 等的是一个还在做的任务：不算卡住
    e.tool(token, "issue_status", {"issue_id": report["id"], "status": "blocked", "waiting_issue_ids": [doing["id"]]})
    d = e.detail(gid)
    assert d["blockers"] == [{"issue_id": env["id"], "identifier": env["identifier"], "title": "fix the environment",
                              "owner_type": "member", "owner_id": e.bob["id"], "ask": "fix stdout_cap",
                              "waiting": [api["id"], refund["id"]]}]
    with e.h.ctx.session() as s:
        prompt = goal_prompt(s, s.get(tm.TeamRun, latest(e, gid).run_id))
    assert "The goal is blocked on" in prompt and "fix stdout_cap" in prompt and "2 other issue(s)" in prompt
    # 上一轮没进展卡住了：列表和详情都说「卡住了」
    finish(e, latest(e, gid).run_id)
    step(e, gid)
    e.set_goal(gid, wait_json={"issues": [], "until": None, "reason": "", "since": iso(), "woke": False, "stuck": True})
    assert e.detail(gid)["situation"] == "stalled"
    assert e.req("GET", f"/spaces/{e.space}/goals").json()["result"][0]["situation"] == "stalled"
