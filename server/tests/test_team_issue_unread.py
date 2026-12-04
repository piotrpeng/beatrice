"""任务未读（#9759 / #9842）：运行结束写未读、打开清掉、置顶的 unread 字段、read_state 筛选、保存的视图翻译。"""

from __future__ import annotations

import uuid

from sqlalchemy import select

from awb_cp.team import issue_views
from awb_cp.team import models as tm
from awb_cp.team.core import iso
from test_team_inbox import Env


def run_of(e: Env, issue_id: str) -> tm.TeamRun:
    with e.h.ctx.session() as s:
        return s.scalar(select(tm.TeamRun).where(tm.TeamRun.issue_id == issue_id))


def finish(e: Env, issue_id: str, outcome: str, *, run_id: str | None = None) -> None:
    """让这条任务上的运行结束：completed 直接落状态，failed 走失败路径（reason 不可重试，一次到底）。"""
    runs = e.h.ctx.services["runs"]
    with e.h.ctx.session() as s:
        run = s.get(tm.TeamRun, run_id) if run_id else s.scalar(select(tm.TeamRun).where(tm.TeamRun.issue_id == issue_id))
        if outcome == "completed":
            runs._set_status(s, run, "completed", result_output="", completed_at=iso())
        else:
            runs.fail(s, run, "agent_error.unknown", "boom")


def unread_of(e: Env, user: dict) -> dict[str, bool]:
    """我置顶的任务 → 是否未读。"""
    return {p["item_id"]: p["unread"] for p in e.req("GET", f"/spaces/{e.space}/pins", user) if p["item_type"] == "issue"}


def pin(e: Env, issue_id: str, user: dict) -> None:
    e.req("POST", f"/spaces/{e.space}/pins", user, json={"item_type": "issue", "item_id": issue_id})


def test_finished_run_marks_real_subscribers_only() -> None:
    e = Env()
    emp = e.employee()
    issue = e.issue(assignee_type="employee", assignee_id=emp)
    e.req("POST", f"/issues/{issue['id']}/subscribe", json={"user_id": e.bob["id"]})
    delegated = e.issue(user=e.carol, title="D")
    e.req("POST", f"/issues/{delegated['id']}/subscribe", json={"user_id": e.bob["id"]})  # 直接订阅（对照）
    pin(e, issue["id"], e.alice)
    pin(e, issue["id"], e.bob)
    assert unread_of(e, e.alice) == {issue["id"]: False}
    finish(e, issue["id"], "completed")
    assert unread_of(e, e.alice) == {issue["id"]: True}
    assert unread_of(e, e.bob) == {issue["id"]: True}
    # 数字员工自己不是真人，不记；非成员不记
    assert e.req("GET", f"/spaces/{e.space}/pins", e.carol) == []
    assert any(ev["payload"] == {"issue_id": issue["id"], "unread": True} for ev in e.events(e.bob["id"], "issue_unread:"))


def test_latest_unread_pin_prefers_its_last_live_comment_and_falls_back_to_the_run() -> None:
    e = Env()
    emp = e.employee()
    issue_id = e.issue(assignee_type="employee", assignee_id=emp)["id"]
    pin(e, issue_id, e.alice)
    with e.h.ctx.session() as s:
        s.add(tm.TeamIssueUnread(issue_id=issue_id, user_id=e.alice["id"], created_at=iso()))

    def pinned() -> dict:
        row, = e.req("GET", f"/spaces/{e.space}/pins")
        return row

    assert pinned()["unread"] and pinned()["unread_landing"] is None
    first = run_of(e, issue_id).id
    finish(e, issue_id, "completed", run_id=first)
    assert pinned()["unread_landing"] == {"run_id": first, "comment_id": None}

    runs = e.h.ctx.services["runs"]
    with e.h.ctx.session() as s:
        latest = runs.enqueue(s, employee_id=emp, trigger_source="rerun", issue_id=issue_id)["run_id"]
    earlier, later, unrelated = (e.comment(issue_id, text)["id"] for text in ("first reply", "last reply", "later unrelated"))
    with e.h.ctx.session() as s:
        for comment_id, at, source_run_id in (
            (earlier, "2026-11-04T10:00:01Z", latest),
            (later, "2026-11-04T10:00:02Z", latest),
            (unrelated, "2026-11-04T10:00:03Z", first),
        ):
            comment = s.get(tm.TeamComment, comment_id)
            comment.created_at, comment.source_run_id = at, source_run_id
    finish(e, issue_id, "completed", run_id=latest)
    assert pinned()["unread_landing"] == {"run_id": latest, "comment_id": later}
    e.req("DELETE", f"/comments/{later}")
    assert pinned()["unread_landing"] == {"run_id": latest, "comment_id": earlier}
    e.req("DELETE", f"/comments/{earlier}")
    assert pinned()["unread_landing"] == {"run_id": latest, "comment_id": None}
    e.req("POST", f"/issues/{issue_id}/unread/read")
    assert not pinned()["unread"] and pinned()["unread_landing"] is None


def test_pin_landing_does_not_reveal_run_from_a_project_the_member_lost() -> None:
    e = Env()
    emp = e.employee()
    private = e.req("POST", f"/spaces/{e.space}/projects", json={
        "title": "P", "visibility": "private", "member_ids": [e.bob["id"]],
    })
    issue_id = e.issue(assignee_type="employee", assignee_id=emp)["id"]
    e.req("POST", f"/issues/{issue_id}/subscribe", json={"user_id": e.bob["id"]})
    pin(e, issue_id, e.bob)
    run_id = run_of(e, issue_id).id
    with e.h.ctx.session() as s:
        s.get(tm.TeamRun, run_id).context_json = {"access_project_ids": [private["id"]]}
    finish(e, issue_id, "completed", run_id=run_id)

    def landing() -> dict | None:
        row, = e.req("GET", f"/spaces/{e.space}/pins", e.bob)
        return row["unread_landing"]

    assert landing() == {"run_id": run_id, "comment_id": None}
    e.req("DELETE", f"/projects/{private['id']}/members/{e.bob['id']}")
    assert landing() is None
    assert not e.req("GET", f"/issues/{issue_id}/runs", e.bob)


def test_delegated_subscriber_is_not_marked() -> None:
    e = Env()
    emp = e.employee()
    base = e.issue(assignee_type="employee", assignee_id=emp, user=e.bob)
    runs = e.h.ctx.services["runs"]
    issues = e.h.ctx.services["issues"]
    with e.h.ctx.session() as s:
        run_id = runs.enqueue(s, employee_id=emp, trigger_source="assign", issue_id=base["id"],
                              originator_user_id=e.bob["id"])["run_id"]
        made = issues.create_issue(s, e.h.ctx, space_id=e.space, allow_duplicate=True, actor_type="employee", actor_id=emp,
                                   fields={"title": "sub", "parent_id": base["id"]}, run_id=run_id)
        made_id = made.id
    assert e.subs(made_id)[e.bob["id"]] == "delegated"
    pin(e, made_id, e.bob)
    with e.h.ctx.session() as s:  # 子任务上的一次运行结束
        own = runs.enqueue(s, employee_id=emp, trigger_source="assign", issue_id=made_id)["run_id"]
        run = s.get(tm.TeamRun, own)
        runs._set_status(s, run, "completed", result_output="", completed_at=iso())
    assert unread_of(e, e.bob) == {made_id: False}  # 代理人订阅不亮


def test_retrying_failure_waits_for_final_result() -> None:
    e = Env()
    emp = e.employee()
    issue = e.issue(assignee_type="employee", assignee_id=emp)
    pin(e, issue["id"], e.alice)
    runs = e.h.ctx.services["runs"]
    with e.h.ctx.session() as s:
        first = s.scalar(select(tm.TeamRun).where(tm.TeamRun.issue_id == issue["id"]))
        first_id = first.id
        runs.fail(s, first, "timeout", "slow")  # 还会自动重试：不记
    assert unread_of(e, e.alice) == {issue["id"]: False}
    with e.h.ctx.session() as s:
        retry = s.scalar(select(tm.TeamRun).where(tm.TeamRun.retry_of_run_id == first_id))
        runs.fail(s, retry, "timeout", "slow again")  # 最终失败：记
    assert unread_of(e, e.alice) == {issue["id"]: True}


def test_mark_read_clears_and_reports_count() -> None:
    e = Env()
    emp = e.employee()
    issue = e.issue(assignee_type="employee", assignee_id=emp)
    finish(e, issue["id"], "completed")
    assert e.req("POST", f"/issues/{issue['id']}/unread/read", e.alice) == {"count": 1}
    assert e.req("POST", f"/issues/{issue['id']}/unread/read", e.alice) == {"count": 0}
    assert e.req("GET", f"/issues/{issue['id']}", e.alice)["unread"] is False
    cleared = [ev for ev in e.events(e.alice["id"], "issue_unread:") if ev["payload"]["unread"] is False]
    assert len(cleared) == 1
    outsider = e.h.add_user("zed")  # 不是团队空间成员
    e.req("POST", f"/issues/{issue['id']}/unread/read", outsider, status=404)


def test_read_state_filter_and_saved_view() -> None:
    e = Env()
    emp = e.employee()
    done = e.issue(assignee_type="employee", assignee_id=emp, title="done")
    other = e.issue(title="other")
    finish(e, done["id"], "completed")

    def ids(params: str, user: dict | None = None) -> set[str]:
        rows = e.req("GET", f"/spaces/{e.space}/issues?{params}", user)["issues"]
        return {i["id"] for i in rows}

    assert ids("read_state=unread") == {done["id"]}
    assert ids("read_state=read") == {other["id"]}
    assert ids("read_state=unread,read") == {done["id"], other["id"]}
    e.req("GET", f"/spaces/{e.space}/issues?read_state=bogus", status=400)
    assert ids("read_state=unread", e.carol) == set()  # 每人各自的未读：临时号没有
    e.req("POST", f"/issues/{done['id']}/unread/read", e.alice)
    assert ids("read_state=unread") == set()

    with e.h.ctx.session() as s:
        params = issue_views.view_query_params(s, _view_row(e, {"filters": {"read_state": ["unread"]}}))
    assert params["read_state"] == "unread"


def _view_row(e: Env, config: dict) -> tm.TeamIssueView:
    return tm.TeamIssueView(id=f"tiv-{uuid.uuid4().hex[:8]}", space_id=e.space, user_id=e.alice["id"], name="v",
                            shared=False, config_json=config, position=0, revision=1, created_at=iso(), updated_at=iso())


def test_view_hidden_statuses_follow_the_desktop_rule() -> None:
    """隐藏的状态列只在看板 / 列表、且没显式按状态筛时生效：表格模式不隐藏，明确筛了「已取消」就给已取消的。"""
    e = Env()

    def params(config: dict) -> dict:
        with e.h.ctx.session() as s:
            return issue_views.view_query_params(s, _view_row(e, config))

    board = params({"mode": "board", "hidden_statuses": ["cancelled"]})
    assert "cancelled" not in board["status"].split(",") and "todo" in board["status"].split(",")
    assert "status" not in params({"mode": "table", "hidden_statuses": ["cancelled"]})
    picked = params({"mode": "list", "hidden_statuses": ["cancelled"], "filters": {"status": ["cancelled"]}})
    assert picked["status"] == "cancelled"
