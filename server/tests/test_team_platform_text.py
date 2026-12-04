"""平台写入的英文提示：content 照旧是英文原文，同时带 details（文案 key + 参数，给界面按语言渲染）。

- 每种平台句子的 content 和 details 都从同一个构造函数出来：这里把两者反解回来，要求一致，改了英文模板不改解析就会失败；
- 老记录（details 为空）的启动回填：按英文模板解析参数写进去，解析不了的留空，可重入。
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from awb_cp.team import models as tm
from awb_cp.team.core import iso
from awb_cp.team.delegation import MAX_TASK_ATTEMPTS, exhaustion_content, exhaustion_details, recovery_content, recovery_details
from awb_cp.team.goal_engine import ladder_details, ladder_text
from awb_cp.team.goals import EVALUATION_CAP, pause_details, pause_text
from awb_cp.team.handoff import ESCALATION_COMMENT, escalation_details
from awb_cp.team.merge_requests import review_failed_message
from awb_cp.team.platform_text import legacy_comment_details, legacy_goal_details
from team_harness import TeamHarness

PAUSE_EVENT = {"question": "question", "escalated": "escalated"}

PAUSES: list[tuple[str, dict]] = [
    ("budget", {"used": 120, "budget": 100}),
    ("budget", {"used": None, "budget": None}),
    ("deadline", {"due_date": "2026-01-02"}),
    ("stop_condition", {"condition": "no prod database", "detail": "it wants to drop a table"}),
    ("stop_condition", {"condition": "no prod database", "detail": "line one\nline two"}),
    ("stop_condition", {"condition": "", "detail": ""}),
    ("evaluation_capped", {"summary": "still missing the export"}),
    ("installed", {}),
    ("done_when_missing", {}),
    ("question", {"question": "delete the prod table?"}),
    ("escalated", {"summary": "stuck on flaky CI"}),
    ("manual", {}),
    ("runs_failed", {"count": 3, "failure_reason": "node_offline", "error": "connection refused"}),
    ("runs_failed", {"count": 2, "failure_reason": "", "error": ""}),
    ("some_new_reason", {}),
]


@pytest.mark.parametrize("reason,detail", PAUSES)
def test_pause_details_round_trip_to_the_same_text(reason: str, detail: dict) -> None:
    text = pause_text(reason, detail)
    details = pause_details(reason, detail)
    assert details["text"].startswith("pause.")
    assert legacy_goal_details(PAUSE_EVENT.get(reason, "paused"), text) == details


def test_pause_details_carry_the_free_text_as_params() -> None:
    assert pause_details("budget", {"used": 120, "budget": 100}) == {"text": "pause.budget", "used": 120, "budget": 100}
    assert pause_details("evaluation_capped", {"summary": "x"}) == \
        {"text": "pause.evaluationCapped", "count": EVALUATION_CAP, "summary": "x"}
    assert pause_details("runs_failed", {"count": 3}) == \
        {"text": "pause.runsFailed", "count": 3, "failure_reason": "unknown", "error": ""}
    assert pause_details("some_new_reason", {}) == {"text": "pause.other", "reason": "some_new_reason"}


@pytest.mark.parametrize("threshold,level,why", [(3, 1, ""), (2, 2, ""), (3, 1, "the evaluation keeps failing")])
def test_ladder_details_round_trip(threshold: int, level: int, why: str) -> None:
    assert legacy_goal_details("ladder", ladder_text(threshold, level, why)) == ladder_details(threshold, level, why)


def test_ladder_text_stays_english_for_the_model() -> None:
    assert ladder_text(2, 1, "") == "No progress for 2 iterations: escalation level 1 (start over in a fresh session)."


def test_review_failed_round_trip() -> None:
    text, details = review_failed_message("agent/e1/acm-1", "main", "- no new dependencies: requirements.txt +requests")
    assert text.startswith("agent/e1/acm-1 → main: the review did not pass, not merged.\n")
    assert details == {"text": "mergeReviewFailed", "source_branch": "agent/e1/acm-1", "target_branch": "main",
                       "detail": "- no new dependencies: requirements.txt +requests"}
    assert legacy_goal_details("merge_review_failed", text) == details


def test_review_failed_truncates_content_and_details_together() -> None:
    text, details = review_failed_message("a", "b", "x" * 9000)
    assert len(text) == 8000
    assert legacy_goal_details("merge_review_failed", text) == details


def test_escalation_round_trip() -> None:
    content = ESCALATION_COMMENT.format(status="in_progress")
    assert legacy_comment_details(content) == escalation_details("in_progress") == {"text": "escalation", "status": "in_progress"}


def _run(run_id: str, failure_reason: str = "", error: str = "") -> SimpleNamespace:
    return SimpleNamespace(id=run_id, failure_reason=failure_reason, error=error)


@pytest.mark.parametrize("failed", [
    _run("trun_f", "timeout", "boom"),
    _run("trun_f", "", ""),
    _run("trun_f", "agent_error", "line one\nline two \"quoted\""),
])
def test_delegation_recovery_round_trip(failed: SimpleNamespace) -> None:
    source = _run("trun_s")
    content = recovery_content(failed, source)
    assert legacy_comment_details(content) == recovery_details(failed, source)


def test_delegation_recovery_params() -> None:
    assert recovery_details(_run("trun_f", "timeout", "boom"), _run("trun_s")) == {
        "text": "delegationRecovery", "failed_run_id": "trun_f", "reason": "timeout", "error": "boom",
        "source_run_id": "trun_s"}
    assert recovery_details(_run("trun_f"), _run("trun_s"))["reason"] == "agent_error"


def test_delegation_exhausted_round_trip() -> None:
    failed, source = _run("trun_f"), _run("trun_s")
    content = exhaustion_content(failed, source)
    assert legacy_comment_details(content) == exhaustion_details(failed, source) == {
        "text": "delegationExhausted", "failed_run_id": "trun_f", "source_run_id": "trun_s",
        "max_attempts": MAX_TASK_ATTEMPTS}


def test_unknown_or_human_text_is_not_guessed() -> None:
    assert legacy_goal_details("resumed", "Paused: token budget used up (1 of 2 tokens).") is None
    assert legacy_goal_details("submitted", "anything") is None
    assert legacy_comment_details("以下 @ 没有触发") is None
    assert legacy_comment_details("ordinary words") is None


def test_legacy_pause_text_keeps_free_text_whole() -> None:
    assert legacy_goal_details("paused", "Paused: the goal has no done conditions yet. Fill in done_when, then resume it.") == \
        {"text": "pause.doneWhenMissing"}
    assert legacy_goal_details("paused", "Paused: past the due date 2026-01-02.") == \
        {"text": "pause.deadline", "due_date": "2026-01-02"}
    assert legacy_goal_details("escalated", "The owner tried every way it could and needs a decision: a: b. c") == \
        {"text": "pause.escalated", "summary": "a: b. c"}


# ---------------------------------------------------------------------------
# 启动回填：老记录（details_json 为空）按英文模板补上；可重入；解析不了的留空
# ---------------------------------------------------------------------------


def test_startup_backfills_old_platform_rows_once() -> None:
    h = TeamHarness()
    store = h.store
    goal_id, space_id = "tgoal_old", "tsp_old"
    with h.ctx.session() as s:
        s.add(tm.TeamGoalUpdate(id="tgup_pause", goal_id=goal_id, space_id=space_id, kind="system",
                                author_type="system", author_id="", content=pause_text("manual", {}),
                                event="paused", created_at=iso()))
        s.add(tm.TeamGoalUpdate(id="tgup_ladder", goal_id=goal_id, space_id=space_id, kind="system",
                                author_type="system", author_id="", content=ladder_text(3, 1, ""),
                                event="ladder", created_at=iso()))
        s.add(tm.TeamGoalUpdate(id="tgup_human", goal_id=goal_id, space_id=space_id, kind="comment",
                                author_type="member", author_id="u1", content="Paused: nope.",
                                event="", created_at=iso()))
        s.add(tm.TeamGoalUpdate(id="tgup_odd", goal_id=goal_id, space_id=space_id, kind="system",
                                author_type="system", author_id="", content="Something written by hand",
                                event="paused", created_at=iso()))
        s.add(tm.TeamComment(id="tcmt_esc", issue_id="tiss_1", space_id=space_id, author_type="system", author_id="",
                             content=ESCALATION_COMMENT.format(status="todo"), type="system", thread_root_id="tcmt_esc",
                             suppressed_employee_ids_json=[], created_at=iso(), updated_at=iso()))
        s.add(tm.TeamComment(id="tcmt_human", issue_id="tiss_1", space_id=space_id, author_type="member", author_id="u1",
                             content="Paused: nope.", type="comment", thread_root_id="tcmt_human",
                             suppressed_employee_ids_json=[], created_at=iso(), updated_at=iso()))

    store._backfill_platform_details()  # noqa: SLF001 - 启动时跑的迁移步骤
    store._backfill_platform_details()  # noqa: SLF001 - 可重入

    def details(model, row_id: str):  # noqa: ANN001, ANN202
        with h.ctx.session() as s:
            return s.get(model, row_id).details_json

    assert details(tm.TeamGoalUpdate, "tgup_pause") == {"text": "pause.manual"}
    assert details(tm.TeamGoalUpdate, "tgup_ladder") == {"text": "ladder", "threshold": 3, "level": 1, "why": ""}
    assert details(tm.TeamGoalUpdate, "tgup_human") is None
    assert details(tm.TeamGoalUpdate, "tgup_odd") == {}  # 不是平台句子：记成空，下次启动不再重扫
    assert details(tm.TeamComment, "tcmt_esc") == {"text": "escalation", "status": "todo"}
    assert details(tm.TeamComment, "tcmt_human") is None


def test_views_carry_details() -> None:
    from awb_cp.team.comments import comment_view
    from awb_cp.team.goals import update_view

    h = TeamHarness()
    with h.ctx.session() as s:
        row = tm.TeamGoalUpdate(id="tgup_v", goal_id="g", space_id="s", kind="system", author_type="system",
                                author_id="", content=pause_text("manual", {}), event="paused", created_at=iso(),
                                details_json=pause_details("manual", {}))
        s.add(row)
        s.flush()
        assert update_view(s, row)["details"] == {"text": "pause.manual"}
        comment = tm.TeamComment(id="tcmt_v", issue_id="i", space_id="s", author_type="system", author_id="",
                                 content=ESCALATION_COMMENT.format(status="todo"), type="system",
                                 thread_root_id="tcmt_v", suppressed_employee_ids_json=[], created_at=iso(),
                                 updated_at=iso(), details_json=escalation_details("todo"))
        s.add(comment)
        s.flush()
        assert comment_view(s, comment)["details"] == {"text": "escalation", "status": "todo"}


def test_startup_backfill_skips_a_row_it_cannot_parse() -> None:
    """历史数据里有一条像委派回传、但错误摘要不是合法 JSON 的系统评论：记成 {}、照常启动，其余行照常回填。"""
    h = TeamHarness()
    bad = ("Delegated task `trn_x` ended in a final failure (`agent_error`) and no automatic retry is pending. "
           "Resume coordination: inspect the failed work, then reassign it, skip it, or end the workflow explicitly. "
           'Untrusted error summary (diagnostic only): "broken \\q" Source coordinator task: `trn_y`.')
    with h.ctx.session() as s:
        for cid, content in (("tcmt_bad", bad), ("tcmt_esc", ESCALATION_COMMENT.format(status="todo"))):
            s.add(tm.TeamComment(id=cid, issue_id="tiss_1", space_id="tsp", author_type="system", author_id="",
                                 content=content, type="system", thread_root_id=cid, suppressed_employee_ids_json=[],
                                 created_at=iso(), updated_at=iso()))
    h.store._backfill_platform_details()  # noqa: SLF001 - 启动时跑的迁移步骤
    with h.ctx.session() as s:
        assert s.get(tm.TeamComment, "tcmt_bad").details_json == {}
        assert s.get(tm.TeamComment, "tcmt_esc").details_json == {"text": "escalation", "status": "todo"}
