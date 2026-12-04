"""第 24 项：运行成功结束后检查「下一步谁推」。"""

from __future__ import annotations

from sqlalchemy import select

from awb_cp.team import models as tm
from awb_cp.team.core import iso
from team_harness import TeamHarness
from test_team_runs import enqueue, node, poll, setup


def run_to_completion(h: TeamHarness, run_id: str, *, status_after: str | None = None) -> None:
    cmds = poll(h)
    assert [c["run"]["run_id"] for c in cmds if c["type"] == "run"] == [run_id]
    node(h, f"runs/{run_id}/start", {"node_session_id": "sess_x", "work_dir": "/w"})
    if status_after:
        with h.ctx.session() as s:
            s.get(tm.TeamIssue, "tis").status = status_after
    node(h, f"runs/{run_id}/complete", {"output": "done for now", "session_id": "sid"})


def runs_of(h: TeamHarness) -> list[tm.TeamRun]:
    with h.ctx.session() as s:
        rows = list(s.scalars(select(tm.TeamRun).where(tm.TeamRun.issue_id == "tis").order_by(tm.TeamRun.created_at)))
        s.expunge_all()
        return rows


def test_stuck_in_progress_gets_one_correction_run_then_escalates() -> None:
    h = TeamHarness()
    x = setup(h)
    first = enqueue(h, x)["run_id"]
    run_to_completion(h, first)
    rows = runs_of(h)
    assert len(rows) == 2
    correction = rows[1]
    assert correction.trigger_source == "handoff" and correction.handoff_source_run_id == first
    assert correction.status == "queued" and "Next step check" in correction.handoff_note
    assert correction.max_attempts == 1

    # 纠偏运行结束仍没交代 → 系统评论 + 所有者（也是创建者，只收一条）收件箱；不再入队
    run_to_completion(h, correction.id)
    assert len(runs_of(h)) == 2
    with h.ctx.session() as s:
        system = s.scalars(select(tm.TeamComment).where(tm.TeamComment.issue_id == "tis",
                                                        tm.TeamComment.author_type == "system")).all()
        assert len(system) == 1 and "stuck" in system[0].content
        assert system[0].details_json == {"text": "escalation", "status": "in_progress"}
        inbox = s.scalars(select(tm.TeamInboxItem).where(tm.TeamInboxItem.type == "handoff_stalled")).all()
        assert [i.recipient_id for i in inbox] == [x.alice["id"]]
        assert inbox[0].severity == "action_required"
        assert s.get(tm.TeamIssue, "tis").status == "in_progress"  # 从不改状态


def test_creator_other_than_owner_also_notified() -> None:
    h = TeamHarness()
    x = setup(h)
    with h.ctx.session() as s:
        s.get(tm.TeamIssue, "tis").creator_id = x.bob["id"]
    run_to_completion(h, enqueue(h, x)["run_id"])
    run_to_completion(h, runs_of(h)[1].id)
    with h.ctx.session() as s:
        recipients = {i.recipient_id for i in s.scalars(
            select(tm.TeamInboxItem).where(tm.TeamInboxItem.type == "handoff_stalled"))}
    assert recipients == {x.alice["id"], x.bob["id"]}


def test_moved_to_review_needs_no_correction() -> None:
    h = TeamHarness()
    x = setup(h)
    run_to_completion(h, enqueue(h, x)["run_id"], status_after="in_review")
    assert len(runs_of(h)) == 1


def test_correction_that_moves_status_is_not_escalated() -> None:
    h = TeamHarness()
    x = setup(h)
    run_to_completion(h, enqueue(h, x)["run_id"])
    run_to_completion(h, runs_of(h)[1].id, status_after="blocked")
    with h.ctx.session() as s:
        assert not s.scalars(select(tm.TeamInboxItem).where(tm.TeamInboxItem.type == "handoff_stalled")).all()


def test_enabled_wakeup_or_open_child_or_queued_run_counts_as_next_step() -> None:
    # 启用的事件唤醒
    h = TeamHarness()
    x = setup(h)
    with h.ctx.session() as s:
        s.add(tm.TeamWakeup(id="twk", space_id="tsp", issue_id="tis", employee_id=x.emp, instruction="later",
                            kind="at", mode="once", event_types_json=[], next_fire_at=iso(), timezone="UTC",
                            enabled=True, created_at=iso(), updated_at=iso()))
    run_to_completion(h, enqueue(h, x)["run_id"])
    assert len(runs_of(h)) == 1

    # 未完成的子任务
    h = TeamHarness()
    x = setup(h)
    with h.ctx.session() as s:
        s.add(tm.TeamIssue(id="tchild", space_id="tsp", number=2, title="c", status="todo", priority="none",
                           creator_type="member", creator_id=x.alice["id"], parent_id="tis", properties_json={},
                           last_activity_at=iso(), created_at=iso(), updated_at=iso()))
    run_to_completion(h, enqueue(h, x)["run_id"])
    assert len(runs_of(h)) == 1


def test_other_employees_wakeup_does_not_count_as_next_step() -> None:
    h = TeamHarness()
    x = setup(h)
    other = h.store.create_user(username="emp-b", password="x", kind="ai")
    with h.ctx.session() as s:
        s.add(tm.TeamEmployee(user_id=other["id"], space_id="tsp", owner_id=x.alice["id"], name="Bea", engine="claude",
                              model="m", access="space", starters_json=[], access_members_json=[], custom_env_json={},
                              mcp_config_json={}, created_at=iso(), updated_at=iso()))
        s.add(tm.TeamWakeup(id="twk", space_id="tsp", issue_id="tis", employee_id=other["id"], instruction="later",
                            kind="at", mode="once", event_types_json=[], next_fire_at=iso(), timezone="UTC",
                            enabled=True, created_at=iso(), updated_at=iso()))
    run_to_completion(h, enqueue(h, x)["run_id"])
    assert len(runs_of(h)) == 2  # 别的员工的唤醒不会推这个员工的任务：照常补一次纠偏运行


def test_not_assignee_or_backlog_is_ignored() -> None:
    h = TeamHarness()
    x = setup(h)
    with h.ctx.session() as s:
        s.get(tm.TeamIssue, "tis").assignee_type = "member"
        s.get(tm.TeamIssue, "tis").assignee_id = x.alice["id"]
    run_to_completion(h, enqueue(h, x, trigger_source="mention")["run_id"])
    assert len(runs_of(h)) == 1

    h = TeamHarness()
    x = setup(h)
    run_to_completion(h, enqueue(h, x)["run_id"], status_after="backlog")
    assert len(runs_of(h)) == 1


def test_failed_run_is_not_corrected() -> None:
    h = TeamHarness()
    x = setup(h)
    first = enqueue(h, x)["run_id"]
    poll(h)
    node(h, f"runs/{first}/start", {"node_session_id": "sess_x", "work_dir": "/w"})
    node(h, f"runs/{first}/fail", {"failure_reason": "agent_error.unknown", "error": "boom"})
    assert [r.trigger_source for r in runs_of(h)] == ["assign"]
