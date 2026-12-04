"""第 6 项控制面：运行队列状态机、合并、领取、重试、停止、插话、令牌。"""

from __future__ import annotations

from types import SimpleNamespace

from sqlalchemy import select

from awb_cp import models as cm
from awb_cp.team import models as tm
from awb_cp.team.core import iso, iso_after, new_id
from awb_cp.team.runs import co_author_trailer
from team_harness import TeamHarness


def setup(h: TeamHarness, *, access: str = "space") -> SimpleNamespace:
    alice, bob = h.add_user("alice"), h.add_user("bob")
    emp_user = h.store.create_user(username="emp-a", password="x", kind="ai")
    h.store.assign_user(emp_user["id"], h.default_node["id"])
    with h.ctx.session() as s:
        s.add(tm.TeamSpace(id="tsp", name="S", slug="s", issue_prefix="S", settings_json={}, created_by=alice["id"],
                           created_at=iso(), updated_at=iso()))
        for u, role in ((alice, "owner"), (bob, "member")):
            s.add(tm.TeamMember(space_id="tsp", user_id=u["id"], role=role, created_at=iso()))
        s.add(tm.TeamEmployee(user_id=emp_user["id"], space_id="tsp", owner_id=alice["id"], name="Eve", engine="claude",
                              model="m", access=access, starters_json=[], access_members_json=[], custom_env_json={"K": "v"},
                              mcp_config_json={}, created_at=iso(), updated_at=iso()))
        s.add(tm.TeamIssue(id="tis", space_id="tsp", number=1, title="T", status="in_progress", priority="high",
                           creator_type="member", creator_id=alice["id"], properties_json={}, last_activity_at=iso(),
                           created_at=iso(), updated_at=iso(), assignee_type="employee", assignee_id=emp_user["id"]))
    return SimpleNamespace(alice=alice, bob=bob, emp=emp_user["id"], runs=h.ctx.services["runs"])


def add_comment(h: TeamHarness, author: str, content: str = "hi", root: str | None = None) -> str:
    cid = new_id("tcm")
    with h.ctx.session() as s:
        s.add(tm.TeamComment(id=cid, issue_id="tis", space_id="tsp", author_type="member", author_id=author,
                             content=content, parent_id=root, thread_root_id=root or cid,
                             suppressed_employee_ids_json=[], created_at=iso(), updated_at=iso()))
    return cid


def enqueue(h, x, **kw):
    with h.ctx.session() as s:
        return x.runs.enqueue(s, employee_id=x.emp, trigger_source=kw.pop("trigger_source", "assign"), issue_id="tis", **kw)


def poll(h, runs=(), wait=0):
    r = h.client.post("/team/node/v1/poll", json={"resources": None, "runs": [{"run_id": i, "status": "running"} for i in runs], "wait_sec": wait},
                      headers=h.default_node["headers"])
    assert r.status_code == 200, r.text
    commands = r.json()["result"]["commands"]
    for command in commands:
        if command["type"] == "run":
            dispatch = command["run"]
            h.dispatched_runs[dispatch["run_id"]] = dispatch
    return commands


def node(h, path, body):
    if path.endswith("/start"):
        return h.start_dispatch(h.dispatched_runs[path.split("/")[1]], body)
    r = h.client.post(f"/team/node/v1/{path}", json=body, headers=h.default_node["headers"])
    assert r.status_code == 200, r.text
    return r.json()["result"]


def test_queued_work_requires_current_initiator_membership() -> None:
    h = TeamHarness()
    x = setup(h)
    queued = enqueue(h, x, originator_user_id=x.bob["id"])
    assert queued["status"] == "queued"
    with h.ctx.session() as session:
        session.delete(session.get(tm.TeamMember, ("tsp", x.bob["id"])))
    assert poll(h) == []
    with h.ctx.session() as session:
        row = session.get(tm.TeamRun, queued["run_id"])
        assert (row.status, row.failure_reason) == ("failed", "invocation_not_allowed")


def test_running_work_loses_tool_access_when_employee_access_changes() -> None:
    from awb_cp.team.core import TeamForbidden
    import pytest

    h = TeamHarness()
    x = setup(h)
    queued = enqueue(h, x, originator_user_id=x.bob["id"])
    dispatch = poll(h)[0]["run"]
    assert dispatch["run_id"] == queued["run_id"]
    h.start_dispatch(dispatch, {})
    with h.ctx.session() as session:
        session.get(tm.TeamEmployee, x.emp).access = "private"
    with h.ctx.session() as session, pytest.raises(TeamForbidden) as error:
        x.runs.resolve_token(session, dispatch["run_token"])
    assert error.value.code == "invocation_not_allowed"


def test_parent_execution_history_includes_descendant_sources_on_request() -> None:
    h = TeamHarness()
    x = setup(h)
    root_run = enqueue(h, x)["run_id"]
    with h.ctx.session() as session:
        for i, (issue_id, parent_id) in enumerate((("child", "tis"), ("grandchild", "child"), ("unrelated", None)), start=2):
            session.add(tm.TeamIssue(id=issue_id, space_id="tsp", number=i, title=issue_id, parent_id=parent_id,
                                     status="todo", priority="none", creator_type="member", creator_id=x.alice["id"],
                                     properties_json={}, last_activity_at=iso(), created_at=iso(), updated_at=iso()))
        session.flush()
        child_run = x.runs.enqueue(session, employee_id=x.emp, trigger_source="assign", issue_id="grandchild")["run_id"]
        x.runs.enqueue(session, employee_id=x.emp, trigger_source="assign", issue_id="unrelated")
    path = "/team/v1/issues/tis/runs"
    own = h.client.get(path, headers=x.bob["headers"])
    assert own.status_code == 200, own.text
    assert [row["id"] for row in own.json()["result"]] == [root_run]
    all_runs = h.client.get(path, params={"include_descendants": "true"}, headers=x.bob["headers"])
    assert all_runs.status_code == 200, all_runs.text
    rows = {row["id"]: row for row in all_runs.json()["result"]}
    assert set(rows) == {root_run, child_run}
    assert rows[child_run]["source_issue"] == {"id": "grandchild", "title": "grandchild", "identifier": "S-3"}


def test_comment_triggers_coalesce_into_one_queued_run() -> None:
    h = TeamHarness()
    x = setup(h)
    c1 = add_comment(h, x.alice["id"])
    c2 = add_comment(h, x.bob["id"], "merged reply", root=c1)  # 同一线程里的连续评论合并（Multica 按线程根去重）
    a = enqueue(h, x, trigger_source="mention", trigger_comment_id=c1, originator_user_id=x.alice["id"])
    b = enqueue(h, x, trigger_source="mention", trigger_comment_id=c2)
    assert a["status"] == "queued" and b == {"status": "coalesced", "run_id": a["run_id"], "reason": "coalesced"}
    with h.ctx.session() as s:
        run = s.get(tm.TeamRun, a["run_id"])
        assert run.trigger_comment_id == c2 and run.coalesced_comment_ids_json == [c1]
        assert run.originator_user_id is None

    path = "/team/v1/issues/tis/runs"
    (row,) = h.client.get(path, headers=x.alice["headers"]).json()["result"]
    assert row["trigger_summary"] == "merged reply"
    assert row["trigger_actor"] == {"id": x.bob["id"], "type": "member"}
    assert h.client.delete(f"/team/v1/comments/{c2}", headers=x.bob["headers"]).status_code == 200
    (row,) = h.client.get(path, headers=x.alice["headers"]).json()["result"]
    assert row["trigger_summary"] is None and "trigger_actor" not in row



def test_claim_dispatch_payload_and_same_issue_serialized() -> None:
    h = TeamHarness()
    x = setup(h)
    first = enqueue(h, x)["run_id"]
    cmds = poll(h)
    assert [c["type"] for c in cmds] == ["run"]
    payload = cmds[0]["run"]
    assert payload["run_id"] == first and payload["engine"] == "claude" and payload["env"] == {"K": "v"}
    assert payload["run_token"].startswith("trt_") and payload["workspace"]["workspace"].startswith("team-issue-")
    assert payload["gitlab_hosts"] == []  # 空间还没连 GitLab
    # 同一员工同一任务正在跑：新入队的等着
    c = add_comment(h, x.alice["id"])
    second = enqueue(h, x, trigger_source="mention", trigger_comment_id=c)["run_id"]
    assert poll(h, runs=[first]) == []
    node(h, f"runs/{first}/start", {"node_session_id": "sess_1", "work_dir": "/w"})
    node(h, f"runs/{first}/complete", {"output": "did it", "session_id": "sdk-1"})
    cmds = poll(h)
    assert cmds[0]["run"]["run_id"] == second
    assert cmds[0]["run"]["resume"] == {"session_id": "sdk-1", "work_dir": "/w"}


def test_fallback_comment_posted_when_employee_silent() -> None:
    h = TeamHarness()
    x = setup(h)
    posted = []
    h.ctx.services["comments"] = SimpleNamespace(create_comment=lambda s, ctx, **kw: posted.append(kw))
    run_id = enqueue(h, x)["run_id"]
    poll(h)
    node(h, f"runs/{run_id}/start", {})
    node(h, f"runs/{run_id}/complete", {"output": "final answer"})
    assert posted and posted[0]["content"] == "final answer" and posted[0]["actor_type"] == "employee"
    runs = h.client.get("/team/v1/issues/tis/runs", headers=x.alice["headers"]).json()["result"]
    assert next(run for run in runs if run["id"] == run_id)["timeline_output"] is None


def test_failed_fallback_comment_preserves_redacted_output_in_the_issue_timeline() -> None:
    h = TeamHarness()
    x = setup(h)

    def fail(*_args, **_kwargs):
        raise RuntimeError("comment save failed")

    h.ctx.services["comments"] = SimpleNamespace(create_comment=fail)
    run_id = enqueue(h, x)["run_id"]
    poll(h)
    node(h, f"runs/{run_id}/start", {})
    assert node(h, f"runs/{run_id}/complete", {"output": "ready\nTOKEN=private-value"})["status"] == "completed"
    runs = h.client.get("/team/v1/issues/tis/runs", headers=x.alice["headers"]).json()["result"]
    output = next(run for run in runs if run["id"] == run_id)["timeline_output"]
    assert output == "ready\n[REDACTED CREDENTIAL]"
    events = [event for event in h.events_for(x.alice, type_="run:completed") if event["payload"]["id"] == run_id]
    assert len(events) == 1
    assert events[0]["payload"]["timeline_output"] == output


def test_fallback_comment_survives_deleted_trigger_comment() -> None:
    """运行期间触发评论被删：兜底评论改成线程根，运行本身必须照常完成。

    旧行为：兜底评论的 parent_id 指向已硬删的评论，create_comment 抛
    team_comment_parent_invalid → report_complete 整笔回滚，成果丢失、任务退回
    todo，重试继续撞同一个不存在的父评论。
    """
    h = TeamHarness()
    x = setup(h)
    trigger = add_comment(h, x.alice["id"])
    run_id = enqueue(h, x, trigger_source="mention", trigger_comment_id=trigger)["run_id"]
    poll(h)
    node(h, f"runs/{run_id}/start", {})
    with h.ctx.session() as s:
        h.ctx.services["comments"].delete_comment(
            s, h.ctx, trigger, actor_type="member", actor_id=x.alice["id"]
        )
    assert node(h, f"runs/{run_id}/complete", {"output": "done anyway"})["status"] == "completed"
    with h.ctx.session() as s:
        run = s.get(tm.TeamRun, run_id)
        assert run.status == "completed" and run.trigger_comment_id is None
        replies = list(s.query(tm.TeamComment).filter(tm.TeamComment.source_run_id == run_id))
        assert replies and replies[0].parent_id is None


def test_retryable_failure_creates_retry_and_terminal_failure_resets_status() -> None:
    h = TeamHarness()
    x = setup(h)
    run_id = enqueue(h, x)["run_id"]
    poll(h)
    node(h, f"runs/{run_id}/start", {})
    node(h, f"runs/{run_id}/fail", {"failure_reason": "timeout", "error": "slow"})
    with h.ctx.session() as s:
        retry = s.query(tm.TeamRun).filter(tm.TeamRun.retry_of_run_id == run_id).one()
        assert retry.status == "queued" and retry.attempt == 2
        retry_id = retry.id
    poll(h)
    node(h, f"runs/{retry_id}/start", {})
    node(h, f"runs/{retry_id}/fail", {"failure_reason": "timeout", "error": "slow again"})
    with h.ctx.session() as s:
        assert s.query(tm.TeamRun).filter(tm.TeamRun.retry_of_run_id == retry_id).count() == 0
        assert s.get(tm.TeamIssue, "tis").status == "todo"


def test_quota_exhausted_defers_retry_to_reset_without_using_attempts() -> None:
    from datetime import datetime, timedelta
    from zoneinfo import ZoneInfo

    from awb_cp.team.core import parse_iso

    h = TeamHarness()
    x = setup(h)
    run_id = enqueue(h, x)["run_id"]
    poll(h)
    node(h, f"runs/{run_id}/start", {})
    resets = (datetime.now(ZoneInfo("Asia/Shanghai")) + timedelta(hours=1)).replace(microsecond=0)
    node(h, f"runs/{run_id}/fail", {
        "failure_reason": "quota.window_exhausted",
        "error": f"本档 token 额度已用完 [quota.window_exhausted resets_at={resets.isoformat()}]"})
    with h.ctx.session() as s:
        retry = s.query(tm.TeamRun).filter(tm.TeamRun.retry_of_run_id == run_id).one()
        assert retry.status == "deferred" and retry.attempt == 1
        assert abs(parse_iso(retry.fire_at).timestamp() - resets.timestamp()) < 5
        assert s.get(tm.TeamIssue, "tis").status == "in_progress"
        # 已经用过重试次数的运行，额度用完照样排上
        retry.attempt = retry.max_attempts
        retry.fire_at = iso_after(-1)
        retry_id = retry.id
    x.runs.sweep()
    poll(h)
    node(h, f"runs/{retry_id}/start", {})
    node(h, f"runs/{retry_id}/fail", {"failure_reason": "quota.window_exhausted", "error": "x [quota.window_exhausted]"})
    with h.ctx.session() as s:
        again = s.query(tm.TeamRun).filter(tm.TeamRun.retry_of_run_id == retry_id).one()
        # 没有恢复时间：15 分钟后再试
        wait = parse_iso(again.fire_at).timestamp() - datetime.now(ZoneInfo("Asia/Shanghai")).timestamp()
        assert again.status == "deferred" and 14 * 60 < wait <= 15 * 60


def test_quota_exhausted_respects_account_auto_retry_setting() -> None:
    h = TeamHarness()
    x = setup(h)
    with h.ctx.session() as s:
        profile = tm.TeamUserProfile(user_id=x.alice["id"], profile_description="", timezone="",
                                     team_quota_auto_retry=False, solo_quota_auto_resume=True, updated_at=iso())
        s.add(profile)
    run_id = enqueue(h, x, originator_user_id=x.alice["id"])["run_id"]
    poll(h)
    node(h, f"runs/{run_id}/start", {})
    node(h, f"runs/{run_id}/fail", {"failure_reason": "quota.window_exhausted", "error": "quota"})
    with h.ctx.session() as s:
        run = s.get(tm.TeamRun, run_id)
        assert run is not None and run.status == "failed"
        assert s.query(tm.TeamRun).filter(tm.TeamRun.retry_of_run_id == run_id).count() == 0


def test_quota_recovery_wakes_the_existing_retry_on_the_payers_node() -> None:
    h = TeamHarness()
    x = setup(h)
    payer_node = h.add_node("payer")
    h.store.assign_user(x.bob["id"], payer_node["id"])
    run_id = enqueue(h, x, originator_user_id=x.bob["id"])["run_id"]
    poll(h)
    node(h, f"runs/{run_id}/start", {})
    node(h, f"runs/{run_id}/fail", {"failure_reason": "quota.window_exhausted", "error": "quota"})
    with h.ctx.session() as s:
        retry_id = s.query(tm.TeamRun).filter_by(retry_of_run_id=run_id).one().id

    def payer_status(node_id, method, params):
        assert (node_id, method, params) == (
            payer_node["id"], "user_token_quota_status", {"user_ids": [x.bob["id"]]}
        )
        if status is None:
            raise TimeoutError("payer node is unavailable")
        return {x.bob["id"]: status}

    h.node_handler = payer_status
    for status in (None, {"exceeded": True, "limit": 100, "used": 120},
                   {"exceeded": False, "limit": 100, "used": 91}):
        x.runs.wake_quota_retries()
        with h.ctx.session() as s:
            assert s.get(tm.TeamRun, retry_id).status == "deferred"

    status = {"exceeded": False, "limit": 100, "used": 90}
    x.runs.wake_quota_retries()
    with h.ctx.session() as s:
        retry = s.query(tm.TeamRun).filter_by(retry_of_run_id=run_id).one()
        assert (retry.id, retry.status, retry.attempt, retry.fire_at) == (retry_id, "queued", 1, None)
    calls = len(h.node_calls)
    x.runs.wake_quota_retries()
    assert len(h.node_calls) == calls


def test_quota_recovery_leaves_a_retry_cancelled_during_the_quota_check() -> None:
    h = TeamHarness()
    x = setup(h)
    run_id = enqueue(h, x)["run_id"]
    poll(h)
    node(h, f"runs/{run_id}/start", {})
    node(h, f"runs/{run_id}/fail", {"failure_reason": "quota.window_exhausted", "error": "quota"})
    with h.ctx.session() as s:
        retry_id = s.query(tm.TeamRun).filter_by(retry_of_run_id=run_id).one().id

    def cancel_while_checking(_node_id, _method, params):
        assert params == {"user_ids": [x.alice["id"]]}  # 无发起人时查员工所有者的额度
        with h.ctx.session() as s:
            assert x.runs.cancel(s, retry_id, actor_type="member", actor_id=x.alice["id"])
        return {x.alice["id"]: {"exceeded": False, "limit": None, "used": 0}}

    h.node_handler = cancel_while_checking
    x.runs.wake_quota_retries()
    with h.ctx.session() as s:
        assert s.get(tm.TeamRun, retry_id).status == "cancelled"


def test_any_member_can_stop_and_node_gets_cancel() -> None:
    h = TeamHarness()
    x = setup(h, access="private")
    run_id = enqueue(h, x)["run_id"]
    poll(h)
    r = h.client.post(f"/team/v1/runs/{run_id}/cancel", headers=x.bob["headers"])
    assert r.status_code == 200 and r.json()["result"]["status"] == "cancelled"
    assert r.json()["result"]["cancelled_by_id"] == x.bob["id"]
    assert poll(h, runs=[run_id]) == [{"type": "cancel", "run_id": run_id}]
    with h.ctx.session() as s:
        assert s.query(tm.TeamActivity).filter(tm.TeamActivity.action == "run_cancelled").count() == 1


def test_runs_of_a_private_employee_follow_its_visibility() -> None:
    """照 Multica：看不见的员工，运行不出现在空间列表里，按员工列 403；不挂任务的运行也停不了（CancelTaskByUser）。"""
    h = TeamHarness()
    x = setup(h, access="private")
    on_issue = enqueue(h, x)["run_id"]
    with h.ctx.session() as s:
        loose = x.runs.enqueue(s, employee_id=x.emp, trigger_source="autopilot", issue_id=None)["run_id"]
    listed = lambda u, q="": h.client.get(f"/team/v1/spaces/tsp/runs{q}", headers=u["headers"])  # noqa: E731
    assert listed(x.bob).json()["result"] == []
    r = listed(x.bob, f"?employee_id={x.emp}")
    assert r.status_code == 403 and r.json()["code"] == "team_employee_access_forbidden"
    assert sorted(v["id"] for v in listed(x.alice, f"?employee_id={x.emp}").json()["result"]) == sorted([on_issue, loose])
    r = h.client.post(f"/team/v1/runs/{loose}/cancel", headers=x.bob["headers"])
    assert r.status_code == 403 and r.json()["code"] == "team_employee_access_forbidden"


def test_steer_delivered_through_poll_and_acked() -> None:
    h = TeamHarness()
    x = setup(h)
    run_id = enqueue(h, x)["run_id"]
    poll(h)
    node(h, f"runs/{run_id}/start", {})
    cid = add_comment(h, x.bob["id"], "also do X")
    with h.ctx.session() as s:
        sup = x.runs.steer(s, s.get(tm.TeamRun, run_id), s.get(tm.TeamComment, cid), x.bob["id"])
        sup_id = sup.id
    cmds = poll(h, runs=[run_id])
    assert cmds[0]["type"] == "steer" and "also do X" in cmds[0]["text"] and "[ADDITIONAL GUIDANCE]" in cmds[0]["text"]
    assert node(h, f"supplements/{sup_id}/ack", {"delivered": True})["status"] == "delivered"
    listed = h.client.get(f"/team/v1/issues/tis/runs", headers=x.bob["headers"]).json()["result"]
    assert [(r["id"], [(sp["id"], sp["status"]) for sp in r["supplements"]]) for r in listed] == [(run_id, [(sup_id, "delivered")])]


def test_node_restart_recovers_and_dispatch_timeout() -> None:
    h = TeamHarness()
    x = setup(h)
    run_id = enqueue(h, x)["run_id"]
    dispatch, = poll(h)
    node(h, f"runs/{run_id}/claim", {"run_token": dispatch["run"]["run_token"]})
    with h.ctx.session() as s:
        s.get(tm.TeamRun, run_id).dispatched_at = "2000-01-01T00:00:00Z"
    poll(h, runs=[])  # 节点没报这个运行 → runtime_recovery，可重试
    with h.ctx.session() as s:
        assert s.get(tm.TeamRun, run_id).failure_reason == "runtime_recovery"
        assert s.query(tm.TeamRun).filter(tm.TeamRun.retry_of_run_id == run_id).count() == 1


def test_tool_call_identity_from_token() -> None:
    h = TeamHarness()
    x = setup(h)
    seen = []

    @h.ctx.tools.register("whoami_test", category="test", description="d")
    def _whoami(session, ctx, ident, args):
        seen.append(ident)
        return {"employee": ident.employee_id, "args": args}

    enqueue(h, x)
    token = poll(h)[0]["run"]["run_token"]
    r = node(h, "tool", {"token": token, "name": "whoami_test", "args": {"a": 1}})
    assert r == {"employee": x.emp, "args": {"a": 1}} and seen[0].issue_id == "tis"
    bad = h.client.post("/team/node/v1/tool", json={"token": "nope", "name": "whoami_test", "args": {}},
                        headers=h.default_node["headers"])
    assert bad.status_code == 403
    cats = node(h, "tools/list", {"token": token})
    assert {"name": "test", "tool_count": 1} in cats["categories"]


def test_run_of_employee_without_model_fails_instead_of_dispatching() -> None:
    h = TeamHarness()
    x = setup(h)
    with h.ctx.session() as s:
        s.get(tm.TeamEmployee, x.emp).model = ""
    run_id = enqueue(h, x)["run_id"]
    assert poll(h) == []
    with h.ctx.session() as s:
        run = s.get(tm.TeamRun, run_id)
        assert (run.status, run.failure_reason) == ("failed", "model_missing")


def test_claim_payload_carries_disabled_runtime_skills() -> None:
    h = TeamHarness()
    x = setup(h)
    with h.ctx.session() as s:
        s.get(tm.TeamEmployee, x.emp).disabled_runtime_skills_json = ["notes"]
    enqueue(h, x)
    assert poll(h)[0]["run"]["disabled_skills"] == ["notes"]


def test_claim_payload_coauthor_follows_space_setting_and_human_originator() -> None:
    h = TeamHarness()
    x = setup(h)
    with h.ctx.session() as s:
        s.get(cm.User, x.alice["id"]).display_name = "Alice <Ops>"
    enqueue(h, x, originator_user_id=x.alice["id"])
    assert poll(h)[0]["run"]["coauthor"] == "Co-authored-by: Alice Ops <alice@kwork.invalid>"
    # 空间关了开关 / 没有真人触发（originator 是数字员工自己）→ 空
    with h.ctx.session() as s:
        s.get(tm.TeamSpace, "tsp").settings_json = {"vcs_co_author": False}
    c = add_comment(h, x.alice["id"])
    run = enqueue(h, x, trigger_source="mention", trigger_comment_id=c, originator_user_id=x.alice["id"])["run_id"]
    with h.ctx.session() as s:
        assert co_author_trailer(s, s.get(tm.TeamRun, run)) == ""
        s.get(tm.TeamSpace, "tsp").settings_json = {}
        s.get(tm.TeamRun, run).originator_user_id = x.emp
        assert co_author_trailer(s, s.get(tm.TeamRun, run)) == ""
        s.get(tm.TeamRun, run).originator_user_id = None
        assert co_author_trailer(s, s.get(tm.TeamRun, run)) == ""


def test_cancel_all_runs_of_an_employee_needs_manage_and_leaves_trail() -> None:
    """照 Multica POST /agents/{id}/cancel-tasks：所有者或空间 owner/admin；排队、进行中的都停，各任务动态留痕。"""
    h = TeamHarness()
    x = setup(h)
    running = enqueue(h, x)["run_id"]
    poll(h)  # 领出去 → dispatched
    c = add_comment(h, x.alice["id"])
    queued = enqueue(h, x, trigger_source="mention", trigger_comment_id=c)["run_id"]
    path = f"/team/v1/employees/{x.emp}/cancel-tasks"
    assert h.client.post(path, headers=x.bob["headers"]).status_code == 403  # 普通成员管不了别人的员工
    r = h.client.post(path, headers=x.alice["headers"])
    assert r.status_code == 200 and r.json()["result"] == {"cancelled": 2}
    with h.ctx.session() as s:
        assert {s.get(tm.TeamRun, i).status for i in (running, queued)} == {"cancelled"}
        acts = s.query(tm.TeamActivity).filter(tm.TeamActivity.action == "run_cancelled").all()
        assert sorted(a.details_json["run_id"] for a in acts) == sorted([running, queued])
        assert {a.actor_id for a in acts} == {x.alice["id"]}
    assert any(cmd["type"] == "cancel" for cmd in poll(h, runs=[running]))
    assert h.client.post(path, headers=x.alice["headers"]).json()["result"] == {"cancelled": 0}


def test_rerun_issue_uses_current_assignee_fresh_session_and_replaces_pending() -> None:
    """照 Multica POST /issues/{id}/rerun：不要求上次失败；现任负责人、新会话；撤掉它没开跑的，正在跑的不动。"""
    h = TeamHarness()
    x = setup(h, access="private")
    pending = enqueue(h, x)["run_id"]
    path = "/team/v1/issues/tis/rerun"
    assert h.client.post(path, headers=x.bob["headers"]).json()["code"] == "invocation_not_allowed"  # 别人的私有员工
    r = h.client.post(path, headers=x.alice["headers"])
    assert r.status_code == 200, r.text
    new = r.json()["result"]
    assert new["status"] == "queued" and new["run_id"] != pending
    with h.ctx.session() as s:
        assert s.get(tm.TeamRun, pending).status == "cancelled"
        run = s.get(tm.TeamRun, new["run_id"])
        assert (run.trigger_source, run.force_fresh_session, run.originator_user_id) == ("rerun", True, x.alice["id"])
    poll(h)  # 新运行领出去在跑：再重跑不停它，排在后面
    again = h.client.post(path, headers=x.alice["headers"]).json()["result"]
    with h.ctx.session() as s:
        assert s.get(tm.TeamRun, new["run_id"]).status == "dispatched"
        assert s.get(tm.TeamRun, again["run_id"]).status == "queued"
        s.get(tm.TeamIssue, "tis").assignee_type = None
        s.get(tm.TeamIssue, "tis").assignee_id = None
    assert h.client.post(path, headers=x.alice["headers"]).json()["code"] == "team_rerun_no_employee"


def test_archiving_an_employee_leaves_a_cancel_trace_on_its_issues() -> None:
    """归档员工时取消的排队运行，在任务动态里留一条「运行已取消」，记归档的人。"""
    h = TeamHarness()
    x = setup(h)
    run_id = enqueue(h, x)["run_id"]
    r = h.client.post(f"/team/v1/employees/{x.emp}/archive", headers=x.alice["headers"])
    assert r.status_code == 200, r.text
    with h.ctx.session() as s:
        assert s.get(tm.TeamRun, run_id).status == "cancelled"
        acts = s.query(tm.TeamActivity).filter_by(issue_id="tis", action="run_cancelled").all()
        assert [(a.actor_type, a.actor_id, a.details_json["run_id"]) for a in acts] == [
            ("member", x.alice["id"], run_id)]


def test_retry_same_run_twice_returns_the_first_retry_until_it_finishes() -> None:
    """重试按钮连点 / 两个人同时点：同一条运行已经有一条没结束的重试，再点只返回它，不起第二个新运行。"""
    h = TeamHarness()
    x = setup(h)
    first = enqueue(h, x)["run_id"]
    h.client.post(f"/team/v1/runs/{first}/cancel", headers=x.alice["headers"])
    path = f"/team/v1/runs/{first}/retry"
    one = h.client.post(path, json={"fresh": False}, headers=x.alice["headers"]).json()["result"]
    two = h.client.post(path, json={"fresh": False}, headers=x.bob["headers"]).json()["result"]
    assert one["status"] == "queued" and two["run_id"] == one["run_id"] and two["reason"] == "already_retried"
    with h.ctx.session() as s:
        assert s.query(tm.TeamRun).filter(tm.TeamRun.rerun_of_run_id == first).count() == 1
        s.get(tm.TeamRun, one["run_id"]).status = "failed"  # 这次重试也失败了：可以再重试一次
    three = h.client.post(path, json={"fresh": False}, headers=x.alice["headers"]).json()["result"]
    assert three["run_id"] != one["run_id"] and three["status"] == "queued"


def test_retry_fresh_flag_and_fresh_retry_drops_the_session() -> None:
    """Multica #9592：重试可带 fresh（默认 false）。为假时照常续接原会话和工作目录；为真时这次不续接、也不用原目录，
    并仍记在原运行的重试链上。"""
    h = TeamHarness()
    x = setup(h)
    first = enqueue(h, x)["run_id"]
    poll(h)
    node(h, f"runs/{first}/start", {"work_dir": "/w"})
    node(h, f"runs/{first}/fail", {"failure_reason": "agent_error.unknown", "error": "boom", "session_id": "sdk-1"})
    path = f"/team/v1/runs/{first}/retry"
    assert h.client.post(path, json={"fresh": "yes"}, headers=x.alice["headers"]).status_code == 400
    kept = h.client.post(path, json={"fresh": False}, headers=x.alice["headers"]).json()["result"]
    cmd = poll(h)[0]["run"]
    assert cmd["run_id"] == kept["run_id"] and cmd["resume"] == {"session_id": "sdk-1", "work_dir": "/w"}
    node(h, f"runs/{kept['run_id']}/start", {"work_dir": "/w"})
    node(h, f"runs/{kept['run_id']}/fail", {"failure_reason": "agent_error.unknown", "error": "boom", "session_id": "sdk-2"})
    fresh = h.client.post(f"/team/v1/runs/{kept['run_id']}/retry", json={"fresh": True},
                          headers=x.alice["headers"]).json()["result"]
    cmd = poll(h)[0]["run"]
    assert cmd["run_id"] == fresh["run_id"] and cmd["resume"] is None
    with h.ctx.session() as s:
        assert s.get(tm.TeamRun, fresh["run_id"]).rerun_of_run_id == kept["run_id"]


def switch_engine(h: TeamHarness, x: SimpleNamespace, engine: str) -> None:
    with h.ctx.session() as s:
        s.get(tm.TeamEmployee, x.emp).engine = engine


def hand_back_to_human(h: TeamHarness) -> None:
    """任务停在 in_review：运行结束后不会再排一次「下一步谁推」的纠偏运行，插进来抢队首。"""
    with h.ctx.session() as s:
        s.get(tm.TeamIssue, "tis").status = "in_review"


def finish(h: TeamHarness, run_id: str, session_id: str) -> None:
    poll(h)
    node(h, f"runs/{run_id}/start", {"work_dir": "/w"})
    node(h, f"runs/{run_id}/complete", {"output": "ok", "session_id": session_id})


def test_resume_only_picks_sessions_of_the_same_engine() -> None:
    """员工换过引擎：旧引擎的会话号不能交给新引擎（Claude 会报 No conversation found）；换回去后原来的会话仍可续接。"""
    h = TeamHarness()
    x = setup(h)
    hand_back_to_human(h)
    first = enqueue(h, x)["run_id"]
    finish(h, first, "sdk-claude")

    switch_engine(h, x, "codex")
    second = enqueue(h, x, trigger_source="mention", trigger_comment_id=add_comment(h, x.alice["id"]))["run_id"]
    assert poll(h)[0]["run"]["resume"] is None
    node(h, f"runs/{second}/start", {"work_dir": "/w"})
    node(h, f"runs/{second}/complete", {"output": "ok", "session_id": "th-codex"})

    third = enqueue(h, x, trigger_source="mention", trigger_comment_id=add_comment(h, x.alice["id"]))["run_id"]
    assert poll(h)[0]["run"]["resume"] == {"session_id": "th-codex", "work_dir": "/w"}
    node(h, f"runs/{third}/start", {"work_dir": "/w"})
    node(h, f"runs/{third}/complete", {"output": "ok", "session_id": "th-codex"})

    switch_engine(h, x, "claude")
    enqueue(h, x, trigger_source="mention", trigger_comment_id=add_comment(h, x.alice["id"]))
    assert poll(h)[0]["run"]["resume"] == {"session_id": "sdk-claude", "work_dir": "/w"}


def test_retrying_a_failed_run_does_not_resume_another_engines_session() -> None:
    """失败的运行是旧引擎的：员工换引擎后点「重试这次运行」，不带旧会话号，工作目录照留。"""
    h = TeamHarness()
    x = setup(h)
    first = enqueue(h, x)["run_id"]
    poll(h)
    node(h, f"runs/{first}/start", {"work_dir": "/w"})
    node(h, f"runs/{first}/fail", {"failure_reason": "agent_error.unknown", "error": "boom", "session_id": "sdk-claude"})
    switch_engine(h, x, "codex")
    again = h.client.post(f"/team/v1/runs/{first}/retry", json={"fresh": False}, headers=x.alice["headers"]).json()["result"]
    cmd = poll(h)[0]["run"]
    assert cmd["run_id"] == again["run_id"] and cmd["engine"] == "codex"
    assert cmd["resume"] == {"session_id": None, "work_dir": "/w"}


def test_resume_invalid_failure_retries_fresh_and_never_reuses_the_dead_session() -> None:
    """续接号在引擎那边不存在（换项目换了目录、节点丢了转录）：这次失败自动重试一次，重试不带会话号，之后的运行也不再续接它。"""
    h = TeamHarness()
    x = setup(h)
    hand_back_to_human(h)
    finish(h, enqueue(h, x)["run_id"], "sdk-1")
    second = enqueue(h, x, trigger_source="mention", trigger_comment_id=add_comment(h, x.alice["id"]))["run_id"]
    assert poll(h)[0]["run"]["resume"]["session_id"] == "sdk-1"
    node(h, f"runs/{second}/start", {"work_dir": "/w"})
    node(h, f"runs/{second}/fail", {"failure_reason": "resume_invalid", "session_id": "sdk-1",
                                    "error": '["No conversation found with session ID: sdk-1"]'})
    with h.ctx.session() as s:
        retry = s.query(tm.TeamRun).filter(tm.TeamRun.retry_of_run_id == second).one()
        assert retry.status == "queued" and retry.attempt == 2
        retry_id = retry.id
    cmd = poll(h)[0]["run"]
    assert cmd["run_id"] == retry_id and cmd["resume"]["session_id"] is None
    node(h, f"runs/{retry_id}/start", {"work_dir": "/w"})
    node(h, f"runs/{retry_id}/complete", {"output": "ok", "session_id": "sdk-2"})
    enqueue(h, x, trigger_source="mention", trigger_comment_id=add_comment(h, x.alice["id"]))
    assert poll(h)[0]["run"]["resume"]["session_id"] == "sdk-2"


def test_poisoned_session_retries_fresh_and_older_runs_on_it_are_not_resumed() -> None:
    """#6066：被停掉的一轮把会话毒化，续接时网关报 assistant 消息为空（api_invalid_request）→ 换新会话重试一次；
    之后的运行也不会跳过坏的那次、又接回更早一次在同一个会话上的运行。"""
    h = TeamHarness()
    x = setup(h)
    hand_back_to_human(h)
    finish(h, enqueue(h, x)["run_id"], "sdk-1")
    second = enqueue(h, x, trigger_source="mention", trigger_comment_id=add_comment(h, x.alice["id"]))["run_id"]
    finish(h, second, "sdk-1")
    third = enqueue(h, x, trigger_source="mention", trigger_comment_id=add_comment(h, x.alice["id"]))["run_id"]
    assert poll(h)[0]["run"]["resume"]["session_id"] == "sdk-1"
    node(h, f"runs/{third}/start", {"work_dir": "/w"})
    node(h, f"runs/{third}/fail", {"failure_reason": "api_invalid_request", "session_id": "sdk-1",
                                   "error": "Invalid request: the message at position 37 with role 'assistant' "
                                            "must not be empty"})
    with h.ctx.session() as s:
        retry = s.query(tm.TeamRun).filter(tm.TeamRun.retry_of_run_id == third).one()
        assert retry.status == "queued" and retry.attempt == 2
        retry_id = retry.id
    cmd = poll(h)[0]["run"]
    assert cmd["run_id"] == retry_id and cmd["resume"] == {"session_id": None, "work_dir": "/w"}
    h.client.post(f"/team/v1/runs/{retry_id}/cancel", headers=x.alice["headers"])
    enqueue(h, x, trigger_source="mention", trigger_comment_id=add_comment(h, x.alice["id"]))
    resume = poll(h)[0]["run"]["resume"]
    assert not resume or resume.get("session_id") is None


def test_runtime_recovery_resumes_once_then_retires_a_session_that_breaks_again() -> None:
    """节点重启打断运行：自动重试先接着原会话；续接出来的这次又被同样打断，这个会话就作废，之后都开新会话。"""
    h = TeamHarness()
    x = setup(h)
    hand_back_to_human(h)
    first = enqueue(h, x)["run_id"]
    assert not (poll(h)[0]["run"]["resume"] or {}).get("session_id")
    node(h, f"runs/{first}/start", {"work_dir": "/w"})
    node(h, f"runs/{first}/fail", {"failure_reason": "runtime_recovery", "session_id": "sdk-1", "error": "node restarted"})
    with h.ctx.session() as s:
        retry_id = s.query(tm.TeamRun).filter(tm.TeamRun.retry_of_run_id == first).one().id
        s.get(tm.TeamRun, retry_id).fire_at = None
        s.get(tm.TeamRun, retry_id).status = "queued"
    cmd = poll(h)[0]["run"]
    assert cmd["run_id"] == retry_id and cmd["resume"]["session_id"] == "sdk-1"  # 新会话被打断：照常续接
    node(h, f"runs/{retry_id}/start", {"work_dir": "/w"})
    node(h, f"runs/{retry_id}/fail", {"failure_reason": "runtime_recovery", "session_id": "sdk-1",
                                      "error": "another client attached to this session"})
    enqueue(h, x, trigger_source="mention", trigger_comment_id=add_comment(h, x.alice["id"]))
    resume = poll(h)[0]["run"]["resume"]
    assert not resume or resume.get("session_id") is None
    retry = h.client.post(f"/team/v1/runs/{retry_id}/retry", json={"fresh": False}, headers=x.alice["headers"])
    with h.ctx.session() as s:
        manual = s.get(tm.TeamRun, retry.json()["result"]["run_id"])
        assert x.runs._prior_session(s, manual)["session_id"] is None


def test_codex_connection_failure_retries_only_before_dispatch_and_keeps_original_session() -> None:
    h = TeamHarness()
    x = setup(h)
    hand_back_to_human(h)
    with h.ctx.session() as s:
        s.get(tm.TeamEmployee, x.emp).engine = "codex"
    finish(h, enqueue(h, x)["run_id"], "codex-thread-1")
    run_id = enqueue(h, x, trigger_source="mention", trigger_comment_id=add_comment(h, x.alice["id"]))["run_id"]
    assert poll(h)[0]["run"]["resume"]["session_id"] == "codex-thread-1"
    node(h, f"runs/{run_id}/start", {"work_dir": "/w"})
    node(h, f"runs/{run_id}/fail", {"failure_reason": "runtime_offline", "session_id": "codex-thread-1",
                                     "error": "codex unavailable before dispatch"})
    with h.ctx.session() as s:
        assert s.get(tm.TeamRun, run_id).retired_session_id is None
        retry = s.query(tm.TeamRun).filter(tm.TeamRun.retry_of_run_id == run_id).one()
        retry_id = retry.id
        retry.fire_at = None
        retry.status = "queued"

    resumed = poll(h)[0]["run"]
    assert resumed["run_id"] == retry_id and resumed["resume"]["session_id"] == "codex-thread-1"
    node(h, f"runs/{retry_id}/start", {"work_dir": "/w"})
    node(h, f"runs/{retry_id}/fail", {"failure_reason": "codex_dispatch_unconfirmed",
                                       "session_id": "codex-thread-1", "error": "codex disconnected after send"})
    with h.ctx.session() as s:
        assert s.get(tm.TeamRun, retry_id).status == "failed"
        assert s.query(tm.TeamRun).filter(tm.TeamRun.retry_of_run_id == retry_id).count() == 0
    assert not poll(h)


def test_dispatch_carries_a_fresh_prompt_for_when_the_node_cannot_resume() -> None:
    """有可续接的会话时同时下发不带续接的完整提示词（含「上下文没带过来」的说明），节点在目录对不上时改用它；没有会话时两份一样。"""
    h = TeamHarness()
    x = setup(h)
    hand_back_to_human(h)
    first = enqueue(h, x)["run_id"]
    cmd = poll(h)[0]["run"]
    assert cmd["fresh_prompt"] == cmd["prompt"]
    node(h, f"runs/{first}/start", {"work_dir": "/w"})
    node(h, f"runs/{first}/complete", {"output": "ok", "session_id": "sdk-1"})
    enqueue(h, x, trigger_source="mention", trigger_comment_id=add_comment(h, x.alice["id"]))
    cmd = poll(h)[0]["run"]
    assert cmd["resume"]["session_id"] == "sdk-1"
    assert cmd["fresh_prompt"] and cmd["fresh_prompt"] != cmd["prompt"]


def add_issue(h: TeamHarness, x: SimpleNamespace, issue_id: str, number: int) -> None:
    with h.ctx.session() as s:
        s.add(tm.TeamIssue(id=issue_id, space_id="tsp", number=number, title="T", status="in_review", priority="high",
                           creator_type="member", creator_id=x.alice["id"], properties_json={}, last_activity_at=iso(),
                           created_at=iso(), updated_at=iso(), assignee_type="employee", assignee_id=x.emp))


def test_run_waiting_for_directory_lock_is_claimed_once_the_lock_frees() -> None:
    """等目录锁的运行不把自己算进「在途」：否则同任务 / 并发名额判断永远拦住自己，领不到还占着名额。"""
    h = TeamHarness()
    x = setup(h)
    hand_back_to_human(h)
    add_issue(h, x, "tis2", 2)
    with h.ctx.session() as s:
        s.get(tm.TeamEmployee, x.emp).max_concurrent = 2
    orig = x.runs._workspace_spec
    x.runs._workspace_spec = lambda s, r: {**orig(s, r), "lock": "dir-1"}
    first = enqueue(h, x)["run_id"]
    with h.ctx.session() as s:
        second = x.runs.enqueue(s, employee_id=x.emp, trigger_source="assign", issue_id="tis2")["run_id"]
    assert [c["run"]["run_id"] for c in poll(h)] == [first]
    with h.ctx.session() as s:
        assert s.get(tm.TeamRun, second).status == "waiting_local_directory"
    node(h, f"runs/{first}/start", {"work_dir": "/w"})
    node(h, f"runs/{first}/complete", {"output": "ok", "session_id": "s1"})
    assert [c["run"]["run_id"] for c in poll(h)] == [second]


def test_waiting_run_of_single_slot_employee_is_claimed_when_lock_frees() -> None:
    """并发名额只有 1 的员工，唯一一条运行在等别人占着的目录：目录空出来后照样被领到（不被「满员」预筛挡掉）。"""
    h = TeamHarness()
    x = setup(h)
    with h.ctx.session() as s:
        s.get(tm.TeamEmployee, x.emp).max_concurrent = 1
    orig = x.runs._workspace_spec
    x.runs._workspace_spec = lambda s, r: {**orig(s, r), "lock": "dir-1"}
    run_id = enqueue(h, x)["run_id"]
    with h.ctx.session() as s:  # 目录被别的员工的运行占着
        s.get(tm.TeamRun, run_id).status = "waiting_local_directory"
    assert [c["run"]["run_id"] for c in poll(h)] == [run_id]


def test_full_employee_does_not_starve_others_of_the_same_node() -> None:
    """前 50 条候选全是已满员的员工的活时，同节点其它员工的排队运行照样被领到。"""
    h = TeamHarness()
    x = setup(h)
    other = h.store.create_user(username="emp-b", password="x", kind="ai")
    h.store.assign_user(other["id"], h.default_node["id"])
    with h.ctx.session() as s:
        s.get(tm.TeamEmployee, x.emp).max_concurrent = 1
        s.add(tm.TeamEmployee(user_id=other["id"], space_id="tsp", owner_id=x.alice["id"], name="Bea", engine="claude",
                              model="m", access="space", starters_json=[], access_members_json=[], custom_env_json={},
                              mcp_config_json={}, created_at=iso(), updated_at=iso()))
        for i in range(55):  # Eve 满员：一条在跑，另有 55 条排在前面的排队运行（越早越靠前）
            s.add(tm.TeamRun(id=f"trn_q{i:02d}", space_id="tsp", employee_id=x.emp, kind="issue", status="queued",
                             engine="claude", priority=2, trigger_source="assign", created_at=f"2020-01-01T00:00:{i:02d}Z"))
        s.add(tm.TeamRun(id="trn_busy", space_id="tsp", employee_id=x.emp, kind="issue", status="running",
                         engine="claude", priority=2, trigger_source="assign", created_at=iso()))
        s.add(tm.TeamRun(id="trn_bea", space_id="tsp", employee_id=other["id"], kind="issue", issue_id="tis",
                         status="queued", engine="claude", model="m", priority=2, trigger_source="assign",
                         created_at=iso()))
    assert [c["run"]["run_id"] for c in poll(h)] == ["trn_bea"]


def test_manual_retry_keeps_goal_and_delegation_links() -> None:
    h = TeamHarness()
    x = setup(h)
    first = enqueue(h, x)["run_id"]
    with h.ctx.session() as s:
        run = s.get(tm.TeamRun, first)
        run.goal_id, run.delegated_from_run_id, run.handoff_source_run_id = "tgl_1", "trn_src", "trn_hand"
        run.status = "failed"
    got = h.client.post(f"/team/v1/runs/{first}/retry", json={"fresh": False}, headers=x.alice["headers"]).json()["result"]
    with h.ctx.session() as s:
        retry = s.get(tm.TeamRun, got["run_id"])
        assert (retry.goal_id, retry.delegated_from_run_id, retry.handoff_source_run_id) == ("tgl_1", "trn_src", "trn_hand")


def test_queued_expired_leaves_error_comment_and_does_not_retry() -> None:
    h = TeamHarness()
    x = setup(h)
    run_id = enqueue(h, x)["run_id"]
    with h.ctx.session() as s:
        s.get(tm.TeamRun, run_id).created_at = "2020-01-01T00:00:00Z"
    x.runs._booted -= 10 * 3600  # 节点从没报过：按启动时刻算，失联已超过重连宽限
    x.runs.sweep()
    with h.ctx.session() as s:
        run = s.get(tm.TeamRun, run_id)
        assert (run.status, run.failure_reason) == ("failed", "queued_expired")
        assert s.query(tm.TeamRun).filter(tm.TeamRun.retry_of_run_id == run_id).count() == 0
        assert s.query(tm.TeamComment).filter(tm.TeamComment.issue_id == "tis").count() == 1


def test_list_space_runs_rejects_non_positive_limit() -> None:
    h = TeamHarness()
    x = setup(h)
    assert h.client.get("/team/v1/spaces/tsp/runs?limit=0", headers=x.alice["headers"]).status_code == 422


def test_retry_decision_is_one_rule_for_will_retry_and_fail() -> None:
    from awb_cp.team.runs import QUOTA_EXHAUSTED, will_retry

    h = TeamHarness()
    x = setup(h)
    base = dict(id="trn_x", space_id="tsp", employee_id="e", trigger_source="assign", attempt=1, max_attempts=3,
                failure_reason="timeout", created_at=iso())
    with h.ctx.session() as s:
        assert will_retry(s, tm.TeamRun(kind="goal", **base))
        assert will_retry(s, tm.TeamRun(kind="issue", issue_id="tis", **base))
        assert not will_retry(s, tm.TeamRun(kind="issue", **base))  # 没有任务 / 对话：无处可回，fail() 不会重试
        assert not will_retry(s, tm.TeamRun(kind="autopilot", issue_id="tis", **base))
        # 额度用完：发起人关了「额度用完自动重试」，fail() 不建重试，各处也不能再说「即将重试」
        quota = {**base, "failure_reason": QUOTA_EXHAUSTED, "originator_user_id": x.alice["id"]}
        assert will_retry(s, tm.TeamRun(kind="issue", issue_id="tis", **quota))
        s.add(tm.TeamUserProfile(user_id=x.alice["id"], team_quota_auto_retry=False, updated_at=iso()))
        s.flush()
        assert not will_retry(s, tm.TeamRun(kind="issue", issue_id="tis", **quota))


def test_manual_retry_coalesces_into_a_pending_automatic_retry() -> None:
    """失败后自动重试已经在排队：再点「重试」只返回那条，不另起一条（不然两条都会执行）。"""
    h = TeamHarness()
    x = setup(h)
    first = enqueue(h, x)["run_id"]
    with h.ctx.session() as s:
        run = s.get(tm.TeamRun, first)
        run.status = "running"
        h.ctx.services["runs"].fail(s, run, "timeout", "boom")
    with h.ctx.session() as s:
        auto = s.scalar(select(tm.TeamRun).where(tm.TeamRun.retry_of_run_id == first))
        assert auto is not None and auto.status in ("queued", "deferred")
        auto_id = auto.id
    out = h.client.post(f"/team/v1/runs/{first}/retry", json={"fresh": False}, headers=x.alice["headers"]).json()["result"]
    assert out == {"status": "coalesced", "run_id": auto_id, "reason": "already_retried"}


def test_deleting_a_coalesced_comment_cancels_the_queued_run() -> None:
    """MUL-8416 同族：被合并进排队运行的评论删了，整次排队运行取消（CancelAgentTasksByTriggerComment）；别的运行不动。"""
    h = TeamHarness()
    x = setup(h)
    root = add_comment(h, x.alice["id"], "first")
    reply = add_comment(h, x.alice["id"], "merged reply", root=root)
    other = add_comment(h, x.alice["id"], "another thread")
    merged = enqueue(h, x, trigger_source="mention", trigger_comment_id=root)["run_id"]
    assert enqueue(h, x, trigger_source="mention", trigger_comment_id=reply)["status"] == "coalesced"
    unrelated = enqueue(h, x, trigger_source="mention", trigger_comment_id=other)["run_id"]
    with h.ctx.session() as s:
        run = s.get(tm.TeamRun, merged)
        assert run.trigger_comment_id == reply and run.coalesced_comment_ids_json == [root]
    r = h.client.delete(f"/team/v1/comments/{root}", headers=x.alice["headers"])
    assert r.status_code == 200, r.text
    with h.ctx.session() as s:
        assert s.get(tm.TeamRun, merged).status == "cancelled"
        assert s.get(tm.TeamRun, unrelated).status == "queued"


def test_employee_steer_is_framed_as_peer_input() -> None:
    """#9630：数字员工插进来的话按同行输入交给引擎，不说成人的指示（人的仍是 ADDITIONAL GUIDANCE）。"""
    h = TeamHarness()
    x = setup(h)
    run_id = enqueue(h, x)["run_id"]
    poll(h)
    node(h, f"runs/{run_id}/start", {})
    cid = add_comment(h, x.emp, "please also run the linter")
    with h.ctx.session() as s:
        x.runs.steer(s, s.get(tm.TeamRun, run_id), s.get(tm.TeamComment, cid), x.emp)
    cmds = poll(h, runs=[run_id])
    assert cmds[0]["type"] == "steer"
    assert "[ADDITIONAL INPUT] Another agent, \"Eve\"" in cmds[0]["text"] and "Agent message:\nplease also run" in cmds[0]["text"]
    assert "[ADDITIONAL GUIDANCE]" not in cmds[0]["text"] and "Human" not in cmds[0]["text"]

def test_batch_run_details_only_returns_terminal_runs_in_requested_order() -> None:
    h = TeamHarness()
    x = setup(h)
    done = enqueue(h, x)["run_id"]
    poll(h)
    node(h, f"runs/{done}/start", {})
    node(h, f"runs/{done}/payer-quota", {"total": {"input_tokens": 3, "output_tokens": 0, "cache_read_tokens": 0,
                                                   "cache_creation_tokens": 0}})
    node(h, f"runs/{done}/complete", {"output": "ok"})
    active = enqueue(h, x, trigger_source="mention", trigger_comment_id=add_comment(h, x.alice["id"]))["run_id"]
    r = h.client.get(f"/team/v1/runs?ids={done},{active}", headers=x.alice["headers"])
    assert r.status_code == 200, r.text
    rows = r.json()["result"]
    assert [row["id"] for row in rows] == [done]
    assert rows[0]["usage"]["input_tokens"] == 3

    too_many = ",".join(f"r{i}" for i in range(101))
    assert h.client.get(f"/team/v1/runs?ids={too_many}", headers=x.alice["headers"]).status_code == 400


def test_push_result_is_recorded_and_the_next_employee_starts_from_the_pushed_branch() -> None:
    """A 跑完推了分支；同一任务换 B 接手，B 的工位规格带 start_from = A 的分支，提示里列出已推的分支。"""
    h = TeamHarness()
    x = setup(h)
    emp_b = h.store.create_user(username="emp-b", password="x", kind="ai")
    h.store.assign_user(emp_b["id"], h.default_node["id"])
    with h.ctx.session() as s:
        s.add(tm.TeamEmployee(user_id=emp_b["id"], space_id="tsp", owner_id=x.alice["id"], name="Bo", engine="claude",
                              model="m", access="space", starters_json=[], access_members_json=[], custom_env_json={},
                              mcp_config_json={}, created_at=iso(), updated_at=iso(), number=2))
        s.get(tm.TeamEmployee, x.emp).number = 1
        s.add(tm.TeamProject(id="tpj", space_id="tsp", title="P", description="", icon="", status="planned",
                             priority="none", created_by=x.alice["id"], created_at=iso(), updated_at=iso()))
        s.add(tm.TeamProjectResource(id="tpr", project_id="tpj", space_id="tsp", kind="awb", label="", position=0,
                                     ref_json={"source": "git", "git_url": "http://gitlab.x/g/app.git"},
                                     created_by=x.alice["id"], created_at=iso()))
        s.get(tm.TeamIssue, "tis").project_id = "tpj"
    first = enqueue(h, x)["run_id"]
    spec = poll(h)[0]["run"]["workspace"]
    assert spec["type"] == "git" and "start_from" not in spec
    node(h, f"runs/{first}/start", {"node_session_id": "sess_1", "work_dir": "/w"})
    node(h, f"runs/{first}/complete", {"output": "did it", "branch_name": spec["branch"],
                                       "push": {"ok": True, "sha": "abc123"}})
    with h.ctx.session() as s:
        assert s.get(tm.TeamRun, first).push_json == {"ok": True, "sha": "abc123"}
        s.get(tm.TeamIssue, "tis").assignee_id = emp_b["id"]
    with h.ctx.session() as s:
        second = x.runs.enqueue(s, employee_id=emp_b["id"], trigger_source="assign", issue_id="tis")["run_id"]
    # Eve 跑完后可能还有一次「下一步谁推」的纠偏运行，只看 B 的
    payload = next(c["run"] for c in poll(h) if c["run"]["run_id"] == second)
    assert payload["workspace"]["start_from"] == spec["branch"] != payload["workspace"]["branch"]
    assert f"`{spec['branch']}` by Eve (`abc123`)" in payload["brief"]
    # 推不上去记下原因；B 自己的运行不算作 B 的起点
    node(h, f"runs/{second}/start", {"node_session_id": "sess_2", "work_dir": "/w2"})
    node(h, f"runs/{second}/fail", {"failure_reason": "process_failure", "error": "x",
                                     "branch_name": payload["workspace"]["branch"],
                                     "push": {"ok": False, "error": "remote: You are not allowed to push",
                                              "reason": "auth"}})
    with h.ctx.session() as s:
        assert s.get(tm.TeamRun, second).push_json == {"ok": False, "error": "remote: You are not allowed to push",
                                                       "reason": "auth"}
        from awb_cp.team.runs import pushed_branches

        assert [b["branch"] for b in pushed_branches(s, "tis")] == [spec["branch"]]
        assert pushed_branches(s, "tis", exclude=x.emp) == []


def _project_with(h: TeamHarness, x, ref: dict) -> None:
    with h.ctx.session() as s:
        s.add(tm.TeamProject(id="tpj", space_id="tsp", title="P", description="", icon="", status="planned",
                             priority="none", created_by=x.alice["id"], created_at=iso(), updated_at=iso()))
        s.add(tm.TeamProjectResource(id="tpr", project_id="tpj", space_id="tsp", kind="awb", label="", position=0,
                                     ref_json=ref, created_by=x.alice["id"], created_at=iso()))
        s.get(tm.TeamIssue, "tis").project_id = "tpj"


def test_shared_folder_runs_in_parallel_for_different_employees_and_reports_sync() -> None:
    """共享文件夹：两名员工同时跑（各自工位里一份，锁只按员工分）；结束上报的同步结果记在运行上、进运行视图。"""
    h = TeamHarness()
    x = setup(h)
    _project_with(h, x, {"source": "shared"})
    first = enqueue(h, x)["run_id"]
    spec = poll(h)[0]["run"]["workspace"]
    assert (spec["type"], spec["mode"], spec["resource_id"]) == ("shared", "parallel", "tpr")
    assert spec["lock"] == f"shared:{x.emp}:tpr:tis" and "legacy_branch" not in spec and "source" not in spec

    emp_b = h.store.create_user(username="emp-b", password="x", kind="ai")
    h.store.assign_user(emp_b["id"], h.default_node["id"])
    with h.ctx.session() as s:
        s.add(tm.TeamEmployee(user_id=emp_b["id"], space_id="tsp", owner_id=x.alice["id"], name="Bo", engine="claude",
                              model="m", access="space", starters_json=[], access_members_json=[], custom_env_json={},
                              mcp_config_json={}, created_at=iso(), updated_at=iso()))
        second = x.runs.enqueue(s, employee_id=emp_b["id"], trigger_source="assign", issue_id="tis")["run_id"]
    poll(h)
    with h.ctx.session() as s:
        assert s.get(tm.TeamRun, second).status in ("dispatched", "running")

    node(h, f"runs/{first}/start", {"node_session_id": "sess_1", "work_dir": "/w"})
    node(h, f"runs/{first}/complete", {"output": "ok", "sync": {
        "ok": True, "applied": 2, "merged": 1, "copies": [{"path": "a.md", "copy": "a（Eve 的版本）.md", "x": 1}],
        "skipped": [{"path": "big.bin", "reason": "too_large"}], "extra": "dropped"}})
    with h.ctx.session() as s:
        run = s.get(tm.TeamRun, first)
        assert run.sync_json == {"ok": True, "applied": 2, "merged": 1,
                                 "copies": [{"path": "a.md", "copy": "a（Eve 的版本）.md"}],
                                 "skipped": [{"path": "big.bin", "reason": "too_large"}]}
        from awb_cp.team.runs import run_view
        assert run_view(s, run)["sync"] == run.sync_json


def test_shared_tasks_have_separate_drafts_in_the_same_project() -> None:
    h = TeamHarness()
    x = setup(h)
    _project_with(h, x, {"source": "shared"})
    first = enqueue(h, x)["run_id"]
    with h.ctx.session() as s:
        s.add(tm.TeamIssue(id="tis-2", space_id="tsp", number=2, title="T2", status="in_progress",
                           priority="high", creator_type="member", creator_id=x.alice["id"], project_id="tpj",
                           properties_json={}, last_activity_at=iso(), created_at=iso(), updated_at=iso(),
                           assignee_type="employee", assignee_id=x.emp))
        s.flush()
        second = x.runs.enqueue(s, employee_id=x.emp, trigger_source="assign", issue_id="tis-2")["run_id"]
        one = x.runs._workspace_spec(s, s.get(tm.TeamRun, first))
        two = x.runs._workspace_spec(s, s.get(tm.TeamRun, second))
    assert one["workspace"] != two["workspace"] and one["lock"] != two["lock"]
    assert one["legacy_shared_workspace"] == two["legacy_shared_workspace"]
    assert one["memory_scope"] == two["memory_scope"]


def test_svn_project_runs_in_each_employees_own_copy_and_records_commits() -> None:
    """SVN 项目：工位规格带地址和任务编号、锁按员工分；收尾报上来的提交存进运行、进任务的 SVN 提交和下一个人的提示。"""
    h = TeamHarness()
    x = setup(h)
    with h.ctx.session() as s:
        s.get(tm.TeamEmployee, x.emp).ssh_enabled = True
        s.add(tm.TeamProject(id="tpj", space_id="tsp", title="USB", description="", icon="", status="planned",
                             priority="none", created_by=x.alice["id"], created_at=iso(), updated_at=iso()))
        s.add(tm.TeamProjectResource(id="tpr", project_id="tpj", space_id="tsp", kind="svn", label="", position=0,
                                     ref_json={"host_id": "etx", "url": "svn://ic/usb/trunk"},
                                     created_by=x.alice["id"], created_at=iso()))
        s.get(tm.TeamIssue, "tis").project_id = "tpj"
        key = f"{s.get(tm.TeamSpace, 'tsp').issue_prefix}-{s.get(tm.TeamIssue, 'tis').number}"
    first = enqueue(h, x)["run_id"]
    cmd = poll(h)[0]["run"]
    spec = cmd["workspace"]
    assert spec["type"] == "svn" and spec["lock"] == f"svn:{x.emp}:tpr"
    assert spec["svn"] == {"host_id": "etx", "url": "svn://ic/usb/trunk", "issue_key": key}
    assert "## SVN Working Copy" in cmd["brief"] and f"message that starts with `{key}`" in cmd["brief"]
    node(h, f"runs/{first}/start", {"node_session_id": "sess_1", "work_dir": "/w"})
    node(h, f"runs/{first}/complete", {"output": "committed r12", "svn": {
        "url": "svn://ic/usb/trunk", "path": "/home/eve/kwork/tp-x", "extra": "dropped",
        "revisions": [{"revision": 12, "author": "eve", "date": "2026-11-09T01:00:00Z", "message": f"{key} gate"},
                      {"revision": "bad"}],
        "uncommitted": ["rtl/top.v"]}})
    view = h.client.get("/team/v1/issues/tis/runs", headers=x.alice["headers"]).json()["result"]
    assert next(r for r in view if r["id"] == first)["svn"] == {"url": "svn://ic/usb/trunk", "path": "/home/eve/kwork/tp-x", "uncommitted": ["rtl/top.v"],
                              "revisions": [{"revision": 12, "author": "eve", "date": "2026-11-09T01:00:00Z",
                                             "message": f"{key} gate"}]}
    with h.ctx.session() as s:
        from awb_cp.team.runs import svn_commits

        assert [(c["revision"], c["employee_id"]) for c in svn_commits(s, "tis")] == [(12, x.emp)]
    # 下一次运行的提示里列出这个任务已有的 SVN 提交（同一员工同一资源串行：一次只派一条）
    enqueue(h, x, trigger_source="mention", trigger_comment_id=add_comment(h, x.alice["id"]))
    cmds = poll(h)
    assert len(cmds) == 1
    payload = cmds[0]["run"]
    second = payload["run_id"]
    assert f"- r12 by Eve: {key} gate" in payload["brief"]
    # 收集失败只记原因
    node(h, f"runs/{second}/start", {"node_session_id": "sess_2", "work_dir": "/w"})
    node(h, f"runs/{second}/fail", {"failure_reason": "process_failure", "error": "x",
                                     "svn": {"url": "svn://ic/usb/trunk", "error": "svn: E170013: Unable to connect"}})
    with h.ctx.session() as s:
        assert s.get(tm.TeamRun, second).context_json["svn"] == {"url": "svn://ic/usb/trunk",
                                                                 "error": "svn: E170013: Unable to connect"}


def test_scratch_memory_follows_the_task_project() -> None:
    h = TeamHarness()
    x = setup(h)
    run_id = enqueue(h, x)["run_id"]
    with h.ctx.session() as s:
        issue = s.get(tm.TeamIssue, "tis")
        run = s.get(tm.TeamRun, run_id)
        scopes = []
        workspaces = []
        for project_id in (None, "tpj-a", "tpj-b"):
            if project_id:
                s.add(tm.TeamProject(id=project_id, space_id="tsp", title=project_id, description="",
                                     icon="", status="planned", priority="none", created_by=x.alice["id"],
                                     created_at=iso(), updated_at=iso()))
                s.flush()
            issue.project_id = project_id
            spec = x.runs._workspace_spec(s, run)
            scopes.append(spec["memory_scope"])
            workspaces.append(spec["workspace"])
        assert len(set(workspaces)) == 3
        assert scopes == [f"ssh:awb:awb://{workspaces[0]}", "ssh:awb:awb://team-project-tpj-a",
                          "ssh:awb:awb://team-project-tpj-b"]


def test_scratch_reuses_only_a_legacy_workspace_from_the_same_project() -> None:
    h = TeamHarness()
    x = setup(h)
    old = enqueue(h, x)["run_id"]
    dispatch = poll(h)[0]["run"]
    legacy = "/data/operators/eve/workspaces/team-s-1"
    h.start_dispatch(dispatch, {"node_session_id": "node_legacy", "work_dir": legacy})
    node(h, f"runs/{old}/complete", {"session_id": "legacy", "work_dir": legacy, "output": "done"})
    with h.ctx.session() as s:
        previous = s.get(tm.TeamRun, old)
        previous.context_json = {"access_project_ids": []}
    current = enqueue(h, x)["run_id"]
    with h.ctx.session() as s:
        run = s.get(tm.TeamRun, current)
        assert x.runs._workspace_spec(s, run)["workspace"] == "team-s-1"
        s.add(tm.TeamProject(id="tpj-new", space_id="tsp", title="New", description="", icon="", status="planned",
                             priority="none", created_by=x.alice["id"], created_at=iso(), updated_at=iso()))
        s.flush()
        s.get(tm.TeamIssue, "tis").project_id = "tpj-new"
        assert x.runs._workspace_spec(s, run)["workspace"].startswith("team-issue-")
    assert poll(h)[0]["run"]["resume"] is None


def test_project_ssh_machines_go_with_every_run_and_are_no_working_directory() -> None:
    """项目里的 SSH 机器（ADR-0045）：每次运行带机器元数据，凭证由节点另取；不当工作目录、不排队，
    记忆照旧按第一台机器分区；SSH 开关关着的员工照样派，只是不给机器。"""
    from awb_cp.team.projects import resource_workspace

    h = TeamHarness()
    x = setup(h)
    with h.ctx.session() as s:
        s.get(tm.TeamEmployee, x.emp).ssh_enabled = True
        s.add(tm.TeamProject(id="tpj", space_id="tsp", title="Ops", description="", icon="", status="planned",
                             priority="none", created_by=x.alice["id"], created_at=iso(), updated_at=iso()))
        s.add(tm.TeamProjectResource(id="tpr_new", project_id="tpj", space_id="tsp", kind="ssh", label="测试机",
                                     position=0, secret="pw", created_by=x.alice["id"], created_at=iso(),
                                     ref_json={"host_id": "deploy@192.0.2.50", "host": "192.0.2.50", "port": 22,
                                               "user": "deploy", "auth": "password", "dir": "/srv/app"}))
        # 老资源：没存凭证，员工按自己登记的同 id 主机连
        s.add(tm.TeamProjectResource(id="tpr_old", project_id="tpj", space_id="tsp", kind="ssh", label="",
                                     position=1, created_by=x.alice["id"], created_at=iso(),
                                     ref_json={"host_id": "lab-02", "host_label": "Lab", "dir": "/srv/board"}))
        s.get(tm.TeamIssue, "tis").project_id = "tpj"
        memory = resource_workspace(s.get(tm.TeamProjectResource, "tpr_new"))
    enqueue(h, x)
    cmd = poll(h)[0]["run"]
    spec = cmd["workspace"]
    assert (spec["type"], spec["lock"]) == ("scratch", None) and "ssh" not in spec
    assert spec["memory_scope"] == f"ssh:awb:awb://{memory}"
    assert cmd["ssh_machines"] == [
        {"host_id": "deploy@192.0.2.50", "dir": "/srv/app", "label": "测试机"},
        {"host_id": "lab-02", "dir": "/srv/board", "label": "Lab"},
    ]
    assert "**SSH machine** `deploy@192.0.2.50`, usual directory `/srv/app` — 测试机" in cmd["brief"]

    run_id = cmd["run_id"]
    token = {"token": cmd["run_token"]}
    with h.ctx.session() as s:
        run = s.get(tm.TeamRun, run_id)
        run.context_json = {**run.context_json, "dispatch_received": True}
    route = f"runs/{run_id}/ssh-targets"
    received = node(h, route, token)
    assert [(machine["host_id"], machine.get("secret")) for machine in received] == [
        ("deploy@192.0.2.50", "pw"), ("lab-02", None),
    ]
    with h.ctx.session() as s:
        s.delete(s.get(tm.TeamProjectResource, "tpr_new"))
    assert [machine["host_id"] for machine in node(h, route, token)] == ["lab-02"]

    node(h, f"runs/{cmd['run_id']}/complete", {"output": "ok"})
    with h.ctx.session() as s:
        s.get(tm.TeamEmployee, x.emp).ssh_enabled = False
    assert enqueue(h, x, trigger_source="mention")["status"] != "blocked"
    assert poll(h)[0]["run"]["ssh_machines"] == []


def test_lost_unaccepted_dispatch_returns_to_queue_without_retry() -> None:
    from awb_cp.team.core import iso_after

    h = TeamHarness()
    x = setup(h)
    run_id = enqueue(h, x)["run_id"]
    original, = poll(h)
    token = original["run"]["run_token"]
    with h.ctx.session() as s:
        s.get(tm.TeamRun, run_id).dispatched_at = iso_after(-61)
    replacement, = poll(h)
    assert replacement["run"]["run_id"] == run_id
    renewed = replacement["run"]["run_token"]
    assert renewed != token
    premature = h.client.post(f"/team/node/v1/runs/{run_id}/start", json={"run_token": renewed},
                              headers=h.default_node["headers"])
    assert premature.status_code == 409
    assert node(h, f"runs/{run_id}/claim", {"run_token": token}) == {"accepted": False}
    assert node(h, f"runs/{run_id}/claim", {"run_token": renewed}) == {"accepted": True}
    assert node(h, f"runs/{run_id}/claim", {"run_token": renewed}) == {"accepted": False}
    late = h.client.post(f"/team/node/v1/runs/{run_id}/start", json={"run_token": token},
                         headers=h.default_node["headers"])
    assert late.status_code == 409 and late.json()["code"] == "team_run_dispatch_stale"
    with h.ctx.session() as s:
        assert s.get(tm.TeamRun, run_id).status == "dispatched"
        assert s.get(tm.TeamRun, run_id).attempt == 1
        assert s.query(tm.TeamRun).count() == 1
    current = h.client.post(f"/team/node/v1/runs/{run_id}/start", json={"run_token": renewed},
                            headers=h.default_node["headers"])
    assert current.status_code == 200 and current.json()["result"]["status"] == "running"


def test_recovery_of_an_accepted_dispatch_still_uses_a_new_run() -> None:
    from awb_cp.team.core import iso_after

    h = TeamHarness()
    x = setup(h)
    run_id = enqueue(h, x)["run_id"]
    command, = poll(h)
    assert node(h, f"runs/{run_id}/claim", {"run_token": command["run"]["run_token"]}) == {"accepted": True}
    with h.ctx.session() as s:
        s.get(tm.TeamRun, run_id).dispatched_at = iso_after(-61)
    poll(h)
    with h.ctx.session() as s:
        assert s.get(tm.TeamRun, run_id).status == "failed"
        retry = s.query(tm.TeamRun).filter_by(retry_of_run_id=run_id).one()
        assert retry.attempt == 2


def test_recovery_does_not_reissue_a_legacy_dispatch_with_unknown_receipt() -> None:
    from awb_cp.team.core import iso_after

    h = TeamHarness()
    x = setup(h)
    run_id = enqueue(h, x)["run_id"]
    poll(h)
    with h.ctx.session() as s:
        run = s.get(tm.TeamRun, run_id)
        run.dispatched_at = iso_after(-61)
        run.context_json = {k: v for k, v in run.context_json.items() if k != "dispatch_received"}
    poll(h)
    with h.ctx.session() as s:
        assert s.get(tm.TeamRun, run_id).failure_reason == "runtime_recovery"
        assert s.query(tm.TeamRun).filter_by(retry_of_run_id=run_id).one().attempt == 2
