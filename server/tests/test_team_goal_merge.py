"""目标下的合并请求（ADR-0036）：开 MR 后由独立评估审分支，通过才合并；主分支保护核对；运行上报改过的文件。"""

from __future__ import annotations

from typing import Any

import pytest
from sqlalchemy import select

from awb_cp.team import models as tm
from awb_cp.team import vcs
from awb_cp.team.core import iso
from awb_cp.team.runs import RunService
from test_team_goal_engine import evaluate, finish, token_for
from test_team_goals import Env


def connect(e: Env) -> None:
    with e.h.ctx.session() as s:  # 空间连过的 GitLab 随检查下发，节点据此把员工令牌发给它
        s.add(tm.TeamVcsConnection(id="tvc_1", space_id=e.space, instance_url="https://gitlab.example.com",
                                   access_token="tok", connected_by=e.alice["id"], created_at=iso(), updated_at=iso()))


class Calls(list):
    answers: dict[tuple[str, str], Any]


@pytest.fixture()
def gitlab(monkeypatch: pytest.MonkeyPatch) -> Calls:
    calls = Calls()
    answers: dict[tuple[str, str], Any] = {}

    def fake(instance_url: str, token: str, method: str, path: str, body: Any = None) -> Any:
        calls.append((method, path, body))
        for (m, prefix), answer in answers.items():
            if m == method and path.startswith(prefix):
                if isinstance(answer, Exception):
                    raise answer
                return answer
        return {}

    monkeypatch.setattr(vcs, "gitlab_request", fake)
    calls.answers = answers
    return calls


def mr_setup(e: Env, gitlab: Any, **goal: Any) -> tuple[dict, str, str]:
    pid = e.project()
    connect(e)
    g = e.goal(**goal)
    issue = e.post(f"/spaces/{e.space}/issues", {"title": "add tests", "project_id": pid, "goal_id": g["id"]})
    # 读 MR 的 head 要排在读项目前面：假 GitLab 按前缀先到先得
    gitlab.answers[("GET", "/projects/acme%2Fapp/merge_requests/7")] = {"iid": 7, "sha": "sha-reviewed"}
    gitlab.answers[("GET", "/projects/acme%2Fapp")] = {"default_branch": "main"}
    gitlab.answers[("POST", "/projects/acme%2Fapp/merge_requests")] = {"iid": 7, "web_url": "https://gl/mr/7"}
    token, _ = e.token(goal_id=g["id"], issue_id=issue["id"])
    return g, pid, token


def review_run(e: Env, mr_id: str) -> tm.TeamRun:
    with e.h.ctx.session() as s:
        run = s.get(tm.TeamRun, s.get(tm.TeamMergeRequest, mr_id).review_run_id)
        s.expunge(run)
        return run


def test_review_decides_the_merge(gitlab: Any) -> None:
    e = Env()
    g, _pid, token = mr_setup(e, gitlab, scope="tests/**", constraints="no new dependencies")
    out = e.tool(token, "merge_request_create", {"source_branch": "agent/e1/acm-1"})
    assert (out["state"], out["target_branch"], out["mr_iid"]) == ("verifying", "main", 7)
    assert "independent review" in out["message"]
    run = review_run(e, out["id"])
    assert (run.kind, run.goal_id, run.employee_id, run.force_fresh_session) == ("goal", g["id"], e.emp, True)
    assert run.context_json == {**run.context_json, "goal_role": "review_merge", "merge_request_id": out["id"]}
    with e.h.ctx.session() as s:
        from awb_cp.team.goal_engine import goal_prompt

        prompt = goal_prompt(s, s.get(tm.TeamRun, run.id))
    assert "agent/e1/acm-1" in prompt and "Review this merge request" in prompt and "no new dependencies" in prompt
    assert e.tool(token, "merge_request_create", {"source_branch": "agent/e1/acm-1"})["id"] == out["id"]
    # 审查不通过：不合并，理由进时间线，叫醒负责人
    evaluate(e, run.id, {"verdict": "not_met", "summary": "adds a dependency",
                         "items": [{"condition": "no new dependencies", "met": False, "evidence": "requirements.txt +requests"}]})
    mr = e.detail(g["id"])["merge_requests"][0]
    assert mr["state"] == "rejected" and "requirements.txt +requests" in mr["reason"]
    assert not [c for c in gitlab if c[0] == "PUT"]
    assert "merge_review_failed" in e.get(g["id"]).pending_reasons_json
    # 审查通过：平台合并
    second = e.tool(token, "merge_request_create", {"source_branch": "agent/e1/acm-2"})
    evaluate(e, review_run(e, second["id"]).id, {"verdict": "met", "summary": "fine", "items": []})
    assert e.detail(g["id"])["merge_requests"][0]["state"] == "merged"
    assert gitlab[-1][:2] == ("PUT", "/projects/acme%2Fapp/merge_requests/7/merge")
    assert "merged" in e.get(g["id"]).pending_reasons_json
    events = [u["event"] for u in e.detail(g["id"])["updates"]]
    assert events[-2:] == ["merge_requested", "merged"] and "merge_review_failed" in events
    failed = [u for u in e.detail(g["id"])["updates"] if u["event"] == "merge_review_failed"]
    assert failed[-1]["details"]["text"] == "mergeReviewFailed" and "requirements.txt +requests" in failed[-1]["details"]["detail"]
    # 合并失败照样叫醒负责人
    gitlab.answers[("PUT", "/projects/acme%2Fapp/merge_requests")] = vcs.GitLabHTTPError("conflict", 406)
    third = e.tool(token, "merge_request_create", {"source_branch": "agent/e1/acm-3"})
    evaluate(e, review_run(e, third["id"]).id, {"verdict": "met", "summary": "fine", "items": []})
    failed = e.detail(g["id"])["merge_requests"][0]
    assert failed["state"] == "failed" and "conflict" in failed["error"]
    assert "merge_failed" in e.get(g["id"]).pending_reasons_json
    for gone in ("approve", "reject"):
        assert e.req("POST", f"/merge-requests/{out['id']}/{gone}").status_code in (404, 405)


def test_merge_review_rechecks_project_access_at_enqueue_claim_and_tool(gitlab: Any) -> None:
    from awb_cp.team.merge_requests import start_review

    e = Env()
    goal, project_id, token = mr_setup(e, gitlab, user=e.bob)
    project_path = f"/projects/{project_id}"
    members_path = project_path + "/members"
    assert e.req("PATCH", project_path, {"visibility": "private"}).status_code == 200
    mr = e.tool(token, "merge_request_create", {"source_branch": "agent/e1/review"})
    assert mr["review_run_id"] is None
    with e.h.ctx.session() as s:
        source_run_id = s.get(tm.TeamMergeRequest, mr["id"]).run_id
    finish(e, source_run_id)

    def enqueue_review():
        e.post(members_path, {"user_ids": [e.bob["id"]]})
        with e.h.ctx.session() as s:
            row = s.get(tm.TeamMergeRequest, mr["id"])
            start_review(s, e.h.ctx, row)
            assert row.review_run_id
            return row.review_run_id

    node_id = e.h.default_node["id"]
    runs = e.h.ctx.services["runs"]
    queued = enqueue_review()
    assert e.req("DELETE", members_path + "/" + e.bob["id"]).status_code == 200
    assert runs.claim_for_node(node_id, None) == []
    with e.h.ctx.session() as s:
        assert s.get(tm.TeamRun, queued).failure_reason == "project_access_blocked"

    eligible = enqueue_review()
    (dispatch,) = runs.claim_for_node(node_id, None)
    assert dispatch["run_id"] == eligible and "agent/e1/review" in dispatch["prompt"]
    assert runs.report_claim(node_id, eligible, dispatch["run_token"]) == {"accepted": True}
    assert e.call(dispatch["run_token"], "goal_get", {"goal_id": goal["id"]}).status_code == 200
    assert e.req("DELETE", members_path + "/" + e.bob["id"]).status_code == 200
    denied = e.call(dispatch["run_token"], "goal_get", {"goal_id": goal["id"]})
    assert denied.status_code == 403 and denied.json()["code"] == "team_project_access_blocked"


def test_review_sweep_restarts_lost_reviews_and_closes_silent_ones(gitlab: Any) -> None:
    e = Env()
    g, _pid, token = mr_setup(e, gitlab)  # noqa: RUF059
    out = e.tool(token, "merge_request_create", {"source_branch": "agent/e1/acm-1"})
    first = review_run(e, out["id"])
    finish(e, first.id, status="failed", failure="runtime_offline")
    with e.h.ctx.session() as s:
        e.engine.housekeeping(s)
    again = review_run(e, out["id"])
    assert again.id != first.id and e.detail(g["id"])["merge_requests"][0]["state"] == "verifying"
    evaluate(e, again.id, None)  # 跑完没交结论
    with e.h.ctx.session() as s:
        e.engine.housekeeping(s)
    mr = e.detail(g["id"])["merge_requests"][0]
    assert mr["state"] == "rejected" and "without reporting a verdict" in mr["reason"]
    # 迟到的结论不再算数
    assert e.call(token_for(e, again.id), "goal_evaluation_report",
                  {"verdict": "met", "summary": "late", "items": []}).status_code != 200
    # 目标取消了：在审的不再审
    third = e.tool(token, "merge_request_create", {"source_branch": "agent/e1/acm-3"})
    e.post(f"/goals/{g['id']}/cancel")
    with e.h.ctx.session() as s:
        e.engine.housekeeping(s)
    assert next(m for m in e.detail(g["id"])["merge_requests"] if m["id"] == third["id"])["state"] == "rejected"
    g = e.goal()
    issue = e.post(f"/spaces/{e.space}/issues", {"title": "more", "project_id": _pid, "goal_id": g["id"]})
    token, _ = e.token(goal_id=g["id"], issue_id=issue["id"])
    # 停止条件：不合并，目标也停下
    second = e.tool(token, "merge_request_create", {"source_branch": "agent/e1/acm-2"})
    evaluate(e, review_run(e, second["id"]).id, {"verdict": "stop", "summary": "drops a table", "items": []})
    assert e.detail(g["id"])["pause_reason"] == "stop_condition"


def test_private_merge_request_timeline_follows_project_membership(gitlab: Any) -> None:
    e = Env()
    try:
        goal, project_id, token = mr_setup(e, gitlab)
        project = f"/projects/{project_id}"
        e.req("PATCH", project, {"visibility": "private"}).raise_for_status()
        branch = "agent/e1/private-change"
        e.tool(token, "merge_request_create", {"source_branch": branch})
        path = f"/goals/{goal['id']}"
        assert branch in str(e.detail(goal["id"])["updates"])
        assert branch not in str(e.req("GET", path, user=e.bob).json()["result"])
        assert branch not in str(e.h.events_for(e.bob, "goal_update:created"))

        e.post(project + "/members", {"user_ids": [e.bob["id"]]})
        assert branch in str(e.req("GET", path, user=e.bob).json()["result"]["updates"])
        e.post(path + "/comments", {"content": "Shared note"}, e.bob)
        with e.h.ctx.session() as session:
            history = session.scalar(select(tm.TeamGoalUpdate).where(
                tm.TeamGoalUpdate.goal_id == goal["id"], tm.TeamGoalUpdate.event == "merge_requested",
            ))
            history.details_json = None  # Upgraded rows have no source metadata.
        e.req("DELETE", project + "/members/" + e.bob["id"]).raise_for_status()
        detail = e.req("GET", path, user=e.bob).json()["result"]
        assert branch not in str(detail["updates"]) and "Shared note" in str(detail["updates"])
    finally:
        e.h.close()


def test_merge_protection_reports_what_gitlab_enforces(gitlab: Any) -> None:
    e = Env()
    pid, plain = e.project(), e.project(source="empty")
    with e.h.ctx.session() as s:
        s.add(tm.TeamVcsConnection(id="tvc_1", space_id=e.space, instance_url="https://gitlab.example.com",
                                   access_token="tok", connected_by=e.alice["id"], created_at=iso(), updated_at=iso()))
        s.get(tm.TeamEmployee, e.emp).custom_env_json = {"GITLAB_TOKEN": "emp-token"}
    g = e.goal()
    e.post(f"/spaces/{e.space}/issues", {"title": "code", "project_id": pid, "goal_id": g["id"]})
    e.post(f"/spaces/{e.space}/issues", {"title": "docs", "project_id": plain, "goal_id": g["id"]})
    gitlab.answers[("GET", "/projects/acme%2Fapp/protected_branches/main")] = {
        "push_access_levels": [{"access_level": 40}], "merge_access_levels": [{"access_level": 40}]}
    gitlab.answers[("GET", "/projects/acme%2Fapp/members/all/")] = {"access_level": 30}
    gitlab.answers[("GET", "/projects/acme%2Fapp")] = {"default_branch": "main"}
    gitlab.answers[("GET", "/user")] = {"id": 9}
    items = e.req("GET", f"/goals/{g['id']}/merge-protection").json()["result"]
    states = {i["project_id"]: i["state"] for i in items}
    assert states == {pid: "protected", plain: "not_git"}
    gitlab.answers[("GET", "/projects/acme%2Fapp/members/all/")] = {"access_level": 40}
    items = e.req("GET", f"/goals/{g['id']}/merge-protection").json()["result"]
    assert items[0]["state"] == "unprotected"


def test_run_report_records_changed_files() -> None:
    run = tm.TeamRun()
    RunService._apply_report(run, {"changed_files": ["a", "b"]})  # noqa: SLF001
    assert run.changed_files_json == ["a", "b"]


def test_merge_request_on_a_branch_not_pushed_yet_says_to_push_first(gitlab: Any) -> None:
    """平台只在运行结束时替员工推分支：运行中分支还不在 GitLab 上就开合并请求，说清要先 git push，不建合并请求。"""
    e = Env()
    g, _pid, token = mr_setup(e, gitlab)
    rest = dict(gitlab.answers)  # 按前缀依次匹配：分支查询要排在仓库查询前面
    gitlab.answers.clear()
    gitlab.answers[("GET", "/projects/acme%2Fapp/repository/branches/")] = vcs.GitLabHTTPError("404 Branch Not Found", 404)
    gitlab.answers.update(rest)
    r = e.call(token, "merge_request_create", {"source_branch": "agent/e1/acm-1"})
    assert r.status_code >= 400 and r.json()["code"] == "team_merge_request_branch_missing", r.text
    assert "git push origin HEAD" in r.json()["error"]
    assert not any(c[0] == "POST" for c in gitlab) and e.detail(g["id"])["merge_requests"] == []
    assert ("GET", "/projects/acme%2Fapp/repository/branches/agent%2Fe1%2Facm-1", None) in gitlab


def test_review_reporting_after_the_goal_was_cancelled_does_not_merge(gitlab: Any) -> None:
    """目标取消时审查已经在跑：它随后交「通过」也不合并（不等下一次 sweep 才拦）。"""
    e = Env()
    g, _pid, token = mr_setup(e, gitlab)
    out = e.tool(token, "merge_request_create", {"source_branch": "agent/e1/acm-1"})
    run = review_run(e, out["id"])
    with e.h.ctx.session() as s:
        s.get(tm.TeamRun, run.id).status = "running"
    e.post(f"/goals/{g['id']}/cancel")
    e.call(token_for(e, run.id), "goal_evaluation_report", {"verdict": "met", "summary": "fine", "items": []})
    assert not [c for c in gitlab if c[0] == "PUT"]
    assert e.detail(g["id"])["merge_requests"][0]["state"] == "rejected"


def test_retried_review_is_followed_instead_of_judged_silent(gitlab: Any) -> None:
    """审查因网络原因失败、自动重试还在跑：sweep 不能把它当「没交结论」打回；重试交的结论照样算。"""
    e = Env()
    g, _pid, token = mr_setup(e, gitlab)
    out = e.tool(token, "merge_request_create", {"source_branch": "agent/e1/acm-1"})
    first = review_run(e, out["id"])
    with e.h.ctx.session() as s:
        e.h.ctx.services["runs"].fail(s, s.get(tm.TeamRun, first.id), "agent_error.provider_network", "reset")
    with e.h.ctx.session() as s:
        retry = s.scalar(select(tm.TeamRun).where(tm.TeamRun.retry_of_run_id == first.id))
        retry.status, retry_id = "running", retry.id
    with e.h.ctx.session() as s:
        e.engine.housekeeping(s)
    assert e.detail(g["id"])["merge_requests"][0]["state"] == "verifying"
    evaluate(e, retry_id, {"verdict": "met", "summary": "fine", "items": []})
    assert e.detail(g["id"])["merge_requests"][0]["state"] == "merged"


def test_merge_only_takes_the_commit_that_was_reviewed(gitlab: Any) -> None:
    """审查开始时记下源分支 head，提示词让它审这个提交，合并时带给 GitLab 核对；审完又推了新提交（GitLab 409）
    就不合，按新 head 重审。"""
    e = Env()
    g, _pid, token = mr_setup(e, gitlab)
    out = e.tool(token, "merge_request_create", {"source_branch": "agent/e1/acm-1"})
    first = review_run(e, out["id"])
    with e.h.ctx.session() as s:
        from awb_cp.team.goal_engine import goal_prompt

        assert "sha-reviewed" in goal_prompt(s, s.get(tm.TeamRun, first.id))
    gitlab.answers[("PUT", "/projects/acme%2Fapp/merge_requests")] = vcs.GitLabHTTPError("SHA does not match", 409)
    evaluate(e, first.id, {"verdict": "met", "summary": "fine", "items": []})
    put = [c for c in gitlab if c[0] == "PUT"][-1]
    assert put[2] == {"should_remove_source_branch": False, "sha": "sha-reviewed"}
    mr = e.detail(g["id"])["merge_requests"][0]
    again = review_run(e, out["id"])
    assert mr["state"] == "verifying" and again.id != first.id  # 没合，重审
    gitlab.answers[("GET", "/projects/acme%2Fapp/merge_requests/7")] = {"iid": 7, "sha": "sha-new"}
    del gitlab.answers[("PUT", "/projects/acme%2Fapp/merge_requests")]
    with e.h.ctx.session() as s:  # 重审时（比如上次没跑成）读到的是新 head
        row = s.get(tm.TeamMergeRequest, out["id"])
        row.review_run_id = None
        from awb_cp.team.merge_requests import start_review

        start_review(s, e.h.ctx, row)
    evaluate(e, review_run(e, out["id"]).id, {"verdict": "met", "summary": "fine", "items": []})
    assert [c for c in gitlab if c[0] == "PUT"][-1][2]["sha"] == "sha-new"
    assert e.detail(g["id"])["merge_requests"][0]["state"] == "merged"
