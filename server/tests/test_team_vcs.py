"""第 22 项：GitLab 集成（连接、webhook 镜像、自动关联、合并后改状态、CI、手动关联 / 移除、工具）。

webhook 请求体取自 GitLab 官方文档的 Merge request / Pipeline 事件样例（只保留用到的字段）。
"""

from __future__ import annotations

import uuid
from typing import Any

import unittest.mock

import pytest
from sqlalchemy import select

from awb_cp.team import models as tm
from awb_cp.team import vcs
from awb_cp.team.core import RunIdentity, iso
from team_harness import TeamHarness


def mr_hook(iid: int = 1, *, title: str = "MS-Viewer", description: str = "", state: str = "opened",
            branch: str = "ms-viewer", sha: str = "da1560886d4f094c3e6c9ef40349f7d38b5d27d7",
            updated_at: str = "2013-12-03 17:23:34 UTC", project: str = "gitlabhq/gitlab-test",
            draft: bool = False) -> dict[str, Any]:
    return {
        "object_kind": "merge_request",
        "event_type": "merge_request",
        "user": {"id": 1, "name": "Administrator", "username": "root", "avatar_url": "http://x/avatar.png"},
        "project": {"id": 1, "name": "Gitlab Test", "web_url": f"http://example.com/{project}",
                    "path_with_namespace": project},
        "object_attributes": {
            "id": 99, "iid": iid, "target_branch": "master", "source_branch": branch, "title": title,
            "description": description, "state": state, "draft": draft, "work_in_progress": draft,
            "created_at": "2013-12-03T17:23:34Z", "updated_at": updated_at,
            "url": f"http://example.com/{project}/-/merge_requests/{iid}",
            "last_commit": {"id": sha, "message": "fixed readme"},
            "action": "open",
        },
    }


def pipeline_hook(*, sha: str = "da1560886d4f094c3e6c9ef40349f7d38b5d27d7", status: str = "success",
                  ref: str = "ms-viewer", project: str = "gitlabhq/gitlab-test", mr_iid: int | None = None,
                  finished_at: str = "2016-08-12 15:26:29 UTC") -> dict[str, Any]:
    body: dict[str, Any] = {
        "object_kind": "pipeline",
        "object_attributes": {
            "id": 31, "iid": 3, "ref": ref, "tag": False, "sha": sha, "status": status,
            "created_at": "2016-08-12 15:23:28 UTC", "finished_at": finished_at,
            "url": f"http://example.com/{project}/-/pipelines/31",
        },
        "project": {"id": 1, "web_url": f"http://example.com/{project}", "path_with_namespace": project},
    }
    if mr_iid is not None:
        body["merge_request"] = {"id": 1, "iid": mr_iid}
    return body


class Env:
    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(vcs, "gitlab_user", lambda url, token: "bot" if token == "glpat-ok" else
                            (_ for _ in ()).throw(vcs.TeamError("GitLab rejected the access token",
                                                                "team_vcs_unauthorized")))
        # 开着的 MR 收到 webhook 后会去 GitLab 查合并状态；不用假 GitLab 的用例不查（FakeGitLab 会换成同步查）
        monkeypatch.setattr(vcs, "run_in_background", lambda fn, *args: None)
        self.h = h = TeamHarness()
        self.alice, self.bob = h.add_user("alice"), h.add_user("bob")
        self.space = self.call("POST", "/spaces", json={"name": "Acme", "slug": "acme", "issue_prefix": "ACM"})["id"]
        self.call("POST", f"/spaces/{self.space}/members", json={"user_id": self.bob["id"], "role": "member"})
        conn = self.call("POST", f"/spaces/{self.space}/vcs/connections",
                         json={"instance_url": "https://gitlab.example.com/", "access_token": "glpat-ok"})
        self.conn, self.secret = conn["id"], conn["webhook_secret"]

    def raw(self, method: str, path: str, user: dict | None = None, **kw: Any) -> Any:
        return self.h.client.request(method, f"/team/v1{path}", headers=(user or self.alice)["headers"], **kw)

    def call(self, method: str, path: str, user: dict | None = None, **kw: Any) -> Any:
        r = self.raw(method, path, user, **kw)
        assert r.status_code == 200, r.text
        return r.json()["result"]

    def hook(self, event: str, body: dict, *, token: str | None = None, conn: str | None = None) -> Any:
        return self.h.client.post(f"/team/hooks/vcs/{conn or self.conn}", json=body, headers={
            "X-Gitlab-Event": event, "X-Gitlab-Token": self.secret if token is None else token})

    def mr(self, **kw: Any) -> None:
        r = self.hook("Merge Request Hook", mr_hook(**kw))
        assert r.status_code == 202, r.text

    def issue(self, **body: Any) -> dict:
        return self.call("POST", f"/spaces/{self.space}/issues", json={"title": "T", "allow_duplicate": True, **body})

    def status(self, issue_id: str) -> str:
        return self.call("GET", f"/issues/{issue_id}")["status"]

    def prs(self, issue_id: str) -> dict:
        return self.call("GET", f"/issues/{issue_id}/pull-requests")


@pytest.fixture
def env(monkeypatch: pytest.MonkeyPatch) -> Env:
    e = Env(monkeypatch)
    yield e
    e.h.close()


@pytest.fixture
def gitlab(monkeypatch: pytest.MonkeyPatch) -> "FakeGitLab":
    return FakeGitLab(monkeypatch)


def test_connection_create_list_rotate_delete(env: Env) -> None:
    listed = env.call("GET", f"/spaces/{env.space}/vcs/connections", env.bob)
    assert [c["instance_url"] for c in listed] == ["https://gitlab.example.com"]
    assert listed[0]["account_login"] == "bot"
    assert listed[0]["webhook_url"].endswith(f"/team/hooks/vcs/{env.conn}")
    assert "access_token" not in listed[0] and "webhook_secret" not in listed[0]
    # 成员不能连；令牌被拒照实报
    assert env.raw("POST", f"/spaces/{env.space}/vcs/connections", env.bob,
                   json={"instance_url": "https://g.x", "access_token": "glpat-ok"}).status_code == 403
    bad = env.raw("POST", f"/spaces/{env.space}/vcs/connections",
                  json={"instance_url": "https://g.x", "access_token": "nope"})
    assert bad.status_code == 400 and bad.json()["code"] == "team_vcs_unauthorized"
    # 同一实例再连 = 轮换密钥，不新增连接
    again = env.call("POST", f"/spaces/{env.space}/vcs/connections",
                     json={"instance_url": "gitlab.example.com", "access_token": "glpat-ok"})
    assert again["id"] == env.conn and again["webhook_secret"] != env.secret
    assert env.hook("Merge Request Hook", mr_hook()).status_code == 401
    rotated = env.call("POST", f"/vcs/connections/{env.conn}/rotate-webhook")
    env.secret = rotated["webhook_secret"]
    assert env.hook("Merge Request Hook", mr_hook()).status_code == 202
    env.call("DELETE", f"/vcs/connections/{env.conn}")
    assert env.call("GET", f"/spaces/{env.space}/vcs/connections") == []


def test_disconnect_keeps_mirrored_mrs_and_reconnect_adopts_them(env: Env) -> None:
    """照 Multica：断开只删连接，任务上的 MR 关联留着；重连同一实例后同一个 MR 接着更新、不另镜像一条。"""
    issue = env.issue()
    env.mr(title=f"ACM-{issue['number']} viewer")
    [pr] = env.prs(issue["id"])["pull_requests"]
    old_conn, old_secret = env.conn, env.secret

    env.call("DELETE", f"/vcs/connections/{env.conn}")
    assert env.call("GET", f"/spaces/{env.space}/vcs/connections") == []
    [kept] = env.prs(issue["id"])["pull_requests"]
    assert kept["id"] == pr["id"] and kept["title"] == pr["title"]
    assert env.hook("Merge Request Hook", mr_hook(title="late"), conn=old_conn, token=old_secret).status_code == 404

    conn = env.call("POST", f"/spaces/{env.space}/vcs/connections",
                    json={"instance_url": "https://gitlab.example.com/", "access_token": "glpat-ok"})
    assert conn["id"] != old_conn
    env.conn, env.secret = conn["id"], conn["webhook_secret"]
    env.mr(title=f"ACM-{issue['number']} renamed", updated_at="2013-12-04 17:23:34 UTC")
    [again] = env.prs(issue["id"])["pull_requests"]
    assert again["id"] == pr["id"] and again["title"].endswith("renamed")
    with env.h.ctx.session() as s:
        assert len(s.scalars(select(tm.TeamPullRequest)).all()) == 1


def test_webhook_rejects_bad_token_and_unknown_connection(env: Env) -> None:
    assert env.hook("Merge Request Hook", mr_hook(), token="wrong").status_code == 401
    assert env.hook("Merge Request Hook", mr_hook(), token="").status_code == 401
    assert env.hook("Merge Request Hook", mr_hook(), conn="tvcs_nope").status_code == 404
    with env.h.ctx.session() as s:
        assert s.scalars(select(tm.TeamPullRequest)).all() == []


def test_system_hook_limits_mirroring_to_a_connected_readable_repository(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    issue = env.issue()
    project = env.call("POST", f"/spaces/{env.space}/projects", json={"title": "GitLab project"})
    repo = "gitlabhq/gitlab-test"
    event = mr_hook(title=f"Changes for {issue['identifier']}", project=repo)
    request = unittest.mock.Mock(return_value={"path_with_namespace": repo})
    monkeypatch.setattr(vcs, "gitlab_request", request)
    assert env.hook("System Hook", event).status_code == 202
    request.assert_not_called()
    env.call("POST", f"/projects/{project['id']}/resources",
             json={"kind": "awb", "ref": {"source": "git", "git_url": f"https://gitlab.example.com/{repo}.git"}})
    request.return_value = {"path_with_namespace": "different/project"}
    assert env.hook("System Hook", event).status_code == 202
    assert env.call("GET", f"/issues/{issue['id']}")["merge_requests"] == []
    request.reset_mock()
    request.return_value = {"path_with_namespace": repo}
    assert env.hook("System Hook", event).status_code == 202
    request.assert_called_once()
    assert env.call("GET", f"/issues/{issue['id']}")["merge_requests"][0]["number"] == 1


def test_mr_open_links_then_merge_moves_issue_to_done(env: Env) -> None:
    issue = env.issue(status="in_progress")
    env.mr(iid=12, title=f"ACM-{issue['number']} Fix login redirect", branch="feature/x")
    data = env.prs(issue["id"])
    [pr] = data["pull_requests"]
    assert (pr["number"], pr["state"], pr["repo"], pr["link_source"]) == (12, "open", "gitlabhq/gitlab-test", "title")
    assert (pr["repo_owner"], pr["repo_name"], pr["author_login"]) == ("gitlabhq", "gitlab-test", "root")
    assert data["auto_complete"]["state"] == "waiting" and data["auto_complete"]["pull_requests"] == "!12"
    env.mr(iid=12, title=f"ACM-{issue['number']} Fix login redirect", branch="feature/x", state="merged",
           updated_at="2013-12-04 10:00:00 UTC")
    assert env.status(issue["id"]) == "done"
    with env.h.ctx.session() as s:
        acts = {a.action: a for a in s.scalars(select(tm.TeamActivity).where(tm.TeamActivity.issue_id == issue["id"]))}
        assert acts["pr_auto_completed"].actor_type == "system"
        assert acts["pr_auto_completed"].details_json["pull_requests"] == "!12"
        assert s.scalars(select(tm.TeamRun).where(tm.TeamRun.issue_id == issue["id"])).all() == []


def test_issue_list_recounts_all_visible_merge_requests_beyond_the_preview(env: Env) -> None:
    issue = env.issue()
    repo, old_repo = "group/new", "group/old"
    for number, project, state, draft in [
        (1, old_repo, "opened", False),
        (2, repo, "closed", False),
        (3, repo, "opened", True),
        (4, repo, "merged", False),
        (5, repo, "opened", False),
    ]:
        env.mr(iid=number, project=project, title=f"{issue['identifier']} work", state=state, draft=draft)
    with env.h.ctx.session() as session:
        for row in session.scalars(select(tm.TeamPullRequest)):
            row.created_at = f"2026-11-01T00:00:0{row.number}Z"

    def listed() -> dict:
        return next(row for row in env.call("GET", f"/spaces/{env.space}/issues", env.bob)["issues"] if row["id"] == issue["id"])

    view = listed()
    assert view["merge_request_count"] == 5
    assert view["merge_requests_span_repos"] is True
    assert [(row["number"], row["state"], row["repo"]) for row in view["merge_requests"]] == [
        (5, "open", repo),
        (4, "merged", repo),
        (3, "draft", repo),
    ]
    oldest = next(row for row in env.prs(issue["id"])["pull_requests"] if row["repo"] == old_repo)
    env.call("DELETE", f"/issues/{issue['id']}/pull-requests/{oldest['id']}")
    view = listed()
    assert view["merge_request_count"] == 4
    assert view["merge_requests_span_repos"] is False


def test_identifier_rules(env: Env) -> None:
    a, b, c, d = env.issue(), env.issue(), env.issue(), env.issue()
    env.mr(iid=1, title="Refactor", branch=f"acm-{a['number']}-fix")                    # 分支，大小写不敏感
    env.mr(iid=2, title="Docs", description=f"Closes ACM-{b['number']}")                # 正文紧跟关闭关键字
    env.mr(iid=3, title="Docs", description=f"Related to ACM-{c['number']}")            # 普通提及不关联
    env.mr(iid=4, title="Docs", description=f"Fix login ACM-{d['number']}")             # 不紧邻不关联
    env.mr(iid=5, title=f"OTHER-{a['number']} cross space")                             # 别的前缀不关联
    assert [p["number"] for p in env.prs(a["id"])["pull_requests"]] == [1]
    assert [p["number"] for p in env.prs(b["id"])["pull_requests"]] == [2]
    assert env.prs(c["id"])["pull_requests"] == [] and env.prs(d["id"])["pull_requests"] == []


def test_title_change_drops_auto_link_only_while_open(env: Env) -> None:
    a, b = env.issue(), env.issue()
    env.mr(iid=7, title=f"ACM-{a['number']} x", updated_at="2013-12-03 17:00:00 UTC")
    env.mr(iid=7, title="renamed", updated_at="2013-12-03 18:00:00 UTC")
    assert env.prs(a["id"])["pull_requests"] == []
    env.mr(iid=8, title=f"ACM-{b['number']} y", updated_at="2013-12-03 17:00:00 UTC")
    env.mr(iid=8, title="renamed", state="merged", updated_at="2013-12-03 18:00:00 UTC")
    assert [p["number"] for p in env.prs(b["id"])["pull_requests"]] == [8]
    # 旧事件重投（更早的 updated_at）不覆盖新状态
    env.mr(iid=8, title=f"ACM-{b['number']} y", state="opened", updated_at="2013-12-03 17:00:00 UTC")
    assert env.prs(b["id"])["pull_requests"][0]["state"] == "merged"


def test_excluded_pr_is_not_relinked_and_manual_link_restores(env: Env) -> None:
    issue = env.issue(status="in_progress")
    env.mr(iid=3, title=f"ACM-{issue['number']} work")
    pr_id = env.prs(issue["id"])["pull_requests"][0]["id"]
    after = env.call("DELETE", f"/issues/{issue['id']}/pull-requests/{pr_id}")
    assert after["pull_requests"] == []
    env.mr(iid=3, title=f"ACM-{issue['number']} work again", updated_at="2013-12-05 00:00:00 UTC")
    assert env.prs(issue["id"])["pull_requests"] == []
    # 粘贴 URL 手动关联（带 /diffs 和查询串也认）
    linked = env.call("POST", f"/issues/{issue['id']}/pull-requests",
                      json={"url": "http://example.com/gitlabhq/gitlab-test/-/merge_requests/3/diffs?x=1"})
    assert [(p["number"], p["link_source"]) for p in linked["pull_requests"]] == [(3, "manual")]
    missing = env.raw("POST", f"/issues/{issue['id']}/pull-requests",
                      json={"url": "http://example.com/gitlabhq/gitlab-test/-/merge_requests/99"})
    assert missing.status_code == 404


def test_unlink_reference_uses_only_linked_requests_and_lists_ambiguous_urls(env: Env) -> None:
    issue = env.issue()
    for repo in ("group/alpha", "group/beta"):
        env.mr(iid=42, title=f"{issue['identifier']} acc-change", project=repo)
    env.mr(iid=42, title="another change", project="group/unrelated")
    with env.h.ctx.session() as session:
        row = session.get(tm.TeamIssue, issue["id"])
        with pytest.raises(vcs.TeamError) as error:
            vcs.resolve_synced_pull_request(session, row, "!42", principals=None, linked_only=True)
        assert error.value.code == "team_vcs_pr_ambiguous"
        assert [candidate["url"] for candidate in error.value.data["candidates"]] == [
            "http://example.com/group/alpha/-/merge_requests/42",
            "http://example.com/group/beta/-/merge_requests/42",
        ]
        selected = vcs.resolve_synced_pull_request(session, row,
            "https://example.com/group/beta/-/merge_requests/42/diffs#changes", principals=None, linked_only=True)
        assert selected.repo == "group/beta"
        with pytest.raises(vcs.TeamNotFound):
            vcs.resolve_synced_pull_request(session, row, "example.com/group/unrelated/-/merge_requests/42",
                                            principals=None, linked_only=True)


def test_private_merge_request_stays_private_when_linked_to_a_public_issue(env: Env) -> None:
    project = env.call("POST", f"/spaces/{env.space}/projects",
                       json={"title": "Restricted project", "visibility": "private"})
    private = env.issue(title="Restricted issue", project_id=project["id"])
    public = env.issue(title="Shared issue")
    env.mr(title=f"{private['identifier']} Restricted change")
    (pr,) = env.prs(private["id"])["pull_requests"]
    path = f"/issues/{public['id']}/pull-requests"
    ref = {"pull_request_id": pr["id"]}
    assert env.call("POST", path, json=ref)["pull_requests"][0]["id"] == pr["id"]
    visible = env.call("GET", path, env.bob)
    assert visible["pull_requests"] == [] and visible["auto_complete"]["state"] == "none"
    assert env.raw("GET", f"{path}/{pr['id']}/diff", env.bob).status_code == 404
    assert env.raw("POST", path, env.bob, json=ref).status_code == 404
    assert env.raw("DELETE", f"{path}/{pr['id']}", env.bob).status_code == 404
    assert "Restricted change" not in str(env.h.events_for(env.bob, "pull_request:updated"))


def test_all_prs_must_merge_and_settings(env: Env) -> None:
    issue = env.issue(status="in_progress")
    env.mr(iid=1, title=f"ACM-{issue['number']} part 1")
    env.mr(iid=2, title=f"ACM-{issue['number']} part 2")
    env.mr(iid=1, title=f"ACM-{issue['number']} part 1", state="merged", updated_at="2013-12-04 00:00:00 UTC")
    assert env.status(issue["id"]) == "in_progress"
    assert env.prs(issue["id"])["auto_complete"]["state"] == "waiting"
    assert env.prs(issue["id"])["auto_complete"]["pull_requests"] == "!2"
    # 空间设置不改变：合并后状态不动，也不出说明
    env.call("PATCH", f"/spaces/{env.space}", json={"settings": {"pr_merge_status": "none"}})
    env.mr(iid=2, title=f"ACM-{issue['number']} part 2", state="merged", updated_at="2013-12-04 00:00:00 UTC")
    assert env.status(issue["id"]) == "in_progress"
    assert env.prs(issue["id"])["auto_complete"]["state"] == "workspace_disabled"


def test_custom_target_and_per_issue_disable(env: Env) -> None:
    env.call("PATCH", f"/spaces/{env.space}", json={"settings": {"pr_merge_status": "in_review"}})
    a, b = env.issue(status="in_progress"), env.issue(status="in_progress")
    env.call("PUT", f"/issues/{b['id']}/pr-auto-complete", json={"disabled": True})
    env.mr(iid=1, title=f"ACM-{a['number']} ACM-{b['number']}")
    data = env.prs(a["id"])["auto_complete"]
    assert data["target_status"] == "in_review" and data["target_status_name"] == "In Review"
    env.mr(iid=1, title=f"ACM-{a['number']} ACM-{b['number']}", state="merged", updated_at="2013-12-04 00:00:00 UTC")
    assert env.status(a["id"]) == "in_review"
    assert env.status(b["id"]) == "in_progress"
    assert env.prs(b["id"])["auto_complete"]["state"] == "issue_disabled"


def test_auto_link_switch_off(env: Env) -> None:
    env.call("PATCH", f"/spaces/{env.space}", json={"settings": {"vcs_auto_link": False}})
    issue = env.issue()
    env.mr(iid=1, title=f"ACM-{issue['number']} x")
    assert env.prs(issue["id"])["pull_requests"] == []


def test_pipeline_updates_ci(env: Env) -> None:
    issue = env.issue()
    env.mr(iid=4, title=f"ACM-{issue['number']} ci", sha="aaa")
    assert env.hook("Pipeline Hook", pipeline_hook(sha="aaa", status="running",
                                                   finished_at="")).status_code == 202
    assert env.prs(issue["id"])["pull_requests"][0]["ci_state"] == "pending"
    env.hook("Pipeline Hook", pipeline_hook(sha="aaa", status="failed", finished_at="2016-08-12 15:30:00 UTC"))
    pr = env.prs(issue["id"])["pull_requests"][0]
    assert pr["ci_state"] == "failed" and pr["ci_url"].endswith("/-/pipelines/31")
    # 同一 commit 的旧事件重投不回退
    env.hook("Pipeline Hook", pipeline_hook(sha="aaa", status="success", finished_at="2016-08-12 15:00:00 UTC"))
    assert env.prs(issue["id"])["pull_requests"][0]["ci_state"] == "failed"
    # 推了新 commit：流水线先到（按 MR iid 对上），MR 事件后到时显示
    env.hook("Pipeline Hook", pipeline_hook(sha="bbb", status="canceled", mr_iid=4, ref="other",
                                            finished_at="2016-08-12 16:00:00 UTC"))
    assert env.prs(issue["id"])["pull_requests"][0]["ci_state"] == ""   # 属于还没到的 head bbb，先不显示
    env.mr(iid=4, title=f"ACM-{issue['number']} ci", sha="bbb", updated_at="2013-12-05 00:00:00 UTC")
    assert env.prs(issue["id"])["pull_requests"][0]["ci_state"] == "failed"   # canceled → failed，属于 bbb
    # 旧 commit 的流水线晚到不覆盖当前 head 的结果
    env.hook("Pipeline Hook", pipeline_hook(sha="aaa", status="success", finished_at="2016-08-12 15:40:00 UTC"))
    assert env.prs(issue["id"])["pull_requests"][0]["ci_state"] == "failed"
    env.hook("Pipeline Hook", pipeline_hook(sha="bbb", status="skipped", finished_at="2016-08-13 00:00:00 UTC"))
    assert env.prs(issue["id"])["pull_requests"][0]["ci_state"] == "passed"


def test_draft_and_subgroup_namespace(env: Env) -> None:
    issue = env.issue()
    env.mr(iid=9, title=f"Draft: ACM-{issue['number']}", project="grp/sub/repo")
    [pr] = env.prs(issue["id"])["pull_requests"]
    assert (pr["state"], pr["repo_owner"], pr["repo_name"]) == ("draft", "grp/sub", "repo")


def test_unlink_last_open_pr_completes(env: Env) -> None:
    issue = env.issue(status="in_progress")
    env.mr(iid=1, title=f"ACM-{issue['number']} a")
    env.mr(iid=2, title=f"ACM-{issue['number']} b")
    env.mr(iid=1, title=f"ACM-{issue['number']} a", state="merged", updated_at="2013-12-04 00:00:00 UTC")
    open_pr = next(p for p in env.prs(issue["id"])["pull_requests"] if p["number"] == 2)
    env.call("DELETE", f"/issues/{issue['id']}/pull-requests/{open_pr['id']}")
    assert env.status(issue["id"]) == "done"


def test_outsider_and_tool(env: Env) -> None:
    issue = env.issue()
    env.mr(iid=5, title=f"ACM-{issue['number']} tool")
    carol = env.h.add_user("carol")
    assert env.raw("GET", f"/issues/{issue['id']}/pull-requests", carol).status_code == 404
    assert env.raw("GET", f"/spaces/{env.space}/vcs/connections", carol).status_code == 404
    employee = env.call("POST", f"/spaces/{env.space}/employees", json={"name": "Reviewer", "engine": "claude", "model": "m1"})
    spec = env.h.ctx.tools.get("issue_pull_requests")
    ident = RunIdentity(run_id="r", employee_id=employee["id"], space_id=env.space, issue_id=issue["id"], chat_id=None,
                        originator_user_id=env.alice["id"])
    with env.h.ctx.session() as s:
        s.add(tm.TeamRun(id=ident.run_id, employee_id=ident.employee_id, space_id=env.space, issue_id=issue["id"],
                         status="running", engine="claude", originator_user_id=env.alice["id"], created_at=iso()))
        s.flush()
        out = spec.handler(s, env.h.ctx, ident, {"issue_id": f"ACM-{issue['number']}"})
    assert [p["number"] for p in out["pull_requests"]] == [5]
    assert out["auto_complete"]["summary"].startswith("Waiting for !5")


def test_gitlab_time_formats() -> None:
    assert vcs.gitlab_time("2017-09-20 08:31:45 UTC").isoformat() == "2017-09-20T08:31:45+00:00"
    assert vcs.gitlab_time("2017-09-20 16:31:45 +0800").hour == 16
    assert vcs.gitlab_time("2013-12-03T17:23:34Z").year == 2013
    assert vcs.gitlab_time("garbage") is None


def test_auto_complete_failure_is_best_effort(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    from awb_cp.team import issues as issues_svc

    issue = env.issue(status="in_progress")
    env.mr(iid=5, title=f"ACM-{issue['number']} x", branch="f/x")

    def boom(*_a: Any, **_kw: Any) -> None:
        raise RuntimeError("target status gone")

    monkeypatch.setattr(issues_svc, "update_issue", boom)
    env.mr(iid=5, title=f"ACM-{issue['number']} x", branch="f/x", state="merged", updated_at="2013-12-04 10:00:00 UTC")
    assert env.status(issue["id"]) == "in_progress"
    assert env.prs(issue["id"])["pull_requests"][0]["state"] == "merged"  # 关联 / webhook 本身照常落库
    with env.h.ctx.session() as s:
        assert "pr_auto_completed" not in {a.action for a in s.scalars(
            select(tm.TeamActivity).where(tm.TeamActivity.issue_id == issue["id"]))}


# ---------------------------------------------------------------------------
# 合并冲突结论（唤醒条件 pull_request event=conflicts）
# ---------------------------------------------------------------------------

S1, S2 = "1" * 40, "2" * 40


class FakeGitLab:
    """假 GitLab 的 MR 详情：按 iid 应答（answers），记下查过哪些 MR；failing 里的 iid 应答 500。"""

    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        self.answers: dict[int, dict[str, Any]] = {}
        self.failing: set[int] = set()
        self.calls: list[int] = []
        monkeypatch.setattr(vcs, "gitlab_request", self.request)
        # 测试里后台线程改成同步跑，断言时不用等
        monkeypatch.setattr(vcs, "run_in_background", lambda fn, *args: fn(*args))

    def request(self, instance_url: str, token: str, method: str, path: str, body: Any = None) -> Any:
        assert method == "GET" and "/merge_requests/" in path, path
        iid = int(path.rsplit("/", 1)[1])
        self.calls.append(iid)
        if iid in self.failing:
            raise vcs.GitLabHTTPError("GitLab returned HTTP 500", 500)
        return self.answers[iid]


def conflict_answer(sha: str, *, conflicts: bool = True, status: str = "") -> dict[str, Any]:
    return {"iid": 0, "sha": sha, "has_conflicts": conflicts,
            "detailed_merge_status": status or ("conflict" if conflicts else "mergeable")}


def employee(env: Env) -> str:
    ai = env.h.store.create_user(username=f"emp_{uuid.uuid4().hex[:8]}", password="x", kind="ai")
    env.h.store.assign_user(ai["id"], env.h.default_node["id"])
    with env.h.ctx.session() as s:
        s.add(tm.TeamEmployee(model="m", user_id=ai["id"], space_id=env.space, owner_id=env.alice["id"], name="Bot",
                              avatar="", engine="claude", access="space", access_members_json=[], starters_json=[],
                              custom_env_json={}, mcp_config_json={}, created_at=iso(), updated_at=iso()))
    return ai["id"]


def watch(env: Env, issue_id: str, mode: str = "once") -> str:
    """任务上登记一条「关联 PR 有合并冲突」唤醒（走真实的登记接口），返回唤醒 id。"""
    wakeup = env.call("POST", f"/issues/{issue_id}/wakeups", json={
        "employee_id": employee(env), "instruction": "fix the conflict", "mode": mode,
        "condition": {"type": "pull_request", "event": "conflicts"}})
    return wakeup["id"]


def recheck(env: Env, iid: int) -> None:
    """把这个 MR 立刻重查一次（webhook 刚查过的，定时扫描会跳过）。"""
    vcs.refresh_merge_status(env.h.ctx, pr_row(env, iid).id)


def pr_row(env: Env, iid: int) -> tm.TeamPullRequest:
    with env.h.ctx.session() as s:
        row = s.scalar(select(tm.TeamPullRequest).where(tm.TeamPullRequest.number == iid))
        s.expunge(row)
        return row


def poll(env: Env, wakeup_id: str) -> None:
    """让条件规则到点，跑一轮调度（条件规则平时每 30 秒评估一次）。"""
    with env.h.ctx.session() as s:
        s.get(tm.TeamWakeup, wakeup_id).next_fire_at = iso()
    env.h.ctx.services["wakeups"].tick()


def wakeup_runs(env: Env, issue_id: str) -> list[tm.TeamRun]:
    with env.h.ctx.session() as s:
        rows = list(s.scalars(select(tm.TeamRun).where(tm.TeamRun.issue_id == issue_id,
                                                       tm.TeamRun.trigger_source == "wakeup")))
        s.expunge_all()
        return rows


def test_conflict_verdict_comes_from_the_webhook_refresh_and_wakes_once(env: Env, gitlab: FakeGitLab) -> None:
    issue = env.issue()
    wakeup = watch(env, issue["id"])
    gitlab.answers[21] = conflict_answer(S1)
    env.mr(iid=21, title=f"ACM-{issue['number']} conflicting", sha=S1)
    # 盯着的 MR 收到 webhook：提交后补查一次，结论写在查到的提交上
    assert gitlab.calls == [21]
    pr = pr_row(env, 21)
    assert pr.conflicted and pr.conflict_sha == S1 and pr.conflict_checked_at
    poll(env, wakeup)
    (run,) = wakeup_runs(env, issue["id"])
    assert run.trigger_source == "wakeup"
    # 同一次冲突，之后的调度和 webhook 都不再唤醒
    poll(env, wakeup)
    env.mr(iid=21, title=f"ACM-{issue['number']} conflicting", sha=S1, updated_at="2026-01-01 10:05:00 UTC")
    poll(env, wakeup)
    assert len(wakeup_runs(env, issue["id"])) == 1


def test_pending_gitlab_check_keeps_verdict_and_old_head_does_not_count(env: Env, gitlab: FakeGitLab) -> None:
    issue = env.issue()
    wakeup = watch(env, issue["id"])
    gitlab.answers[22] = conflict_answer(S1)
    env.mr(iid=22, title=f"ACM-{issue['number']} conflicting", sha=S1)
    assert pr_row(env, 22).conflict_sha == S1
    # 推了新提交，GitLab 还在算：沿用 S1 上的结论，但 S1 不是当前提交，不算
    gitlab.answers[22] = conflict_answer(S2, conflicts=False, status="checking")
    env.mr(iid=22, title=f"ACM-{issue['number']} conflicting", sha=S2, updated_at="2026-01-01 10:01:00 UTC")
    pr = pr_row(env, 22)
    assert pr.head_sha == S2 and pr.conflicted and pr.conflict_sha == S1
    poll(env, wakeup)
    assert wakeup_runs(env, issue["id"]) == []
    with env.h.ctx.session() as s:
        assert "Condition pending" in s.get(tm.TeamWakeup, wakeup).last_error
    # 当前提交查出没有冲突：结论改写到 S2，不唤醒
    gitlab.answers[22] = conflict_answer(S2, conflicts=False)
    recheck(env, 22)
    assert pr_row(env, 22).conflicted is False and pr_row(env, 22).conflict_sha == S2
    poll(env, wakeup)
    assert wakeup_runs(env, issue["id"]) == []
    # 当前提交有冲突：唤醒
    gitlab.answers[22] = conflict_answer(S2)
    recheck(env, 22)
    poll(env, wakeup)
    assert len(wakeup_runs(env, issue["id"])) == 1


def test_sweep_checks_only_watched_open_mrs_oldest_first(env: Env, gitlab: FakeGitLab, monkeypatch: pytest.MonkeyPatch) -> None:
    watched, other = env.issue(), env.issue()
    gitlab.answers.update({iid: conflict_answer(S1) for iid in (31, 34, 35, 36)})
    for iid in (31, 34):
        env.mr(iid=iid, title=f"ACM-{watched['number']} watched {iid}", sha=S1)
    env.mr(iid=35, title=f"ACM-{other['number']} not watched", sha=S1)
    env.mr(iid=36, title=f"ACM-{watched['number']} merged", sha=S1, state="merged")
    watch(env, watched["id"])
    # webhook 已经把开着的都查过一次；这里只看定时扫描，当作都没查过
    with env.h.ctx.session() as s:
        for row in s.scalars(select(tm.TeamPullRequest)):
            row.conflict_checked_at = None
    gitlab.calls.clear()
    monkeypatch.setattr(vcs, "CONFLICT_BATCH", 1)
    assert vcs.sweep_conflicts(env.h.ctx) == 1
    assert vcs.sweep_conflicts(env.h.ctx) == 1
    # 两个盯着的 MR 轮流查到，没有漏掉的；没盯着的、已合并的不查
    assert sorted(gitlab.calls) == [31, 34]
    # 刚查过的不再查
    assert vcs.sweep_conflicts(env.h.ctx) == 0
    # 超过 5 分钟没查的再查
    with env.h.ctx.session() as s:
        for row in s.scalars(select(tm.TeamPullRequest)):
            row.conflict_checked_at = "2020-01-01T00:00:00Z"
    gitlab.calls.clear()
    monkeypatch.setattr(vcs, "CONFLICT_BATCH", 20)
    assert vcs.sweep_conflicts(env.h.ctx) == 2
    assert sorted(gitlab.calls) == [31, 34]


def test_failed_check_only_moves_checked_at(env: Env, gitlab: FakeGitLab) -> None:
    issue = env.issue()
    gitlab.failing.add(41)
    env.mr(iid=41, title=f"ACM-{issue['number']} flaky", sha=S1)  # webhook 后的那次查失败不影响 webhook
    watch(env, issue["id"])
    with env.h.ctx.session() as s:
        s.scalar(select(tm.TeamPullRequest).where(tm.TeamPullRequest.number == 41)).conflict_checked_at = None
    assert vcs.sweep_conflicts(env.h.ctx) == 1  # 失败不抛出，这一轮照常结束
    pr = pr_row(env, 41)
    assert pr.conflicted is False and pr.conflict_sha is None and pr.conflict_checked_at
    assert pr.merge_status == "" and pr.changes_count == ""


def test_webhook_refreshes_every_open_mr_and_the_card_shows_merge_status(env: Env, gitlab: FakeGitLab) -> None:
    issue = env.issue()
    gitlab.answers[51] = {**conflict_answer(S1, conflicts=False), "changes_count": "3"}
    env.mr(iid=51, title=f"ACM-{issue['number']} not watched", sha=S1)
    assert gitlab.calls == [51]  # 没有唤醒规则盯着也查：卡片要显示
    (card,) = env.prs(issue["id"])["pull_requests"]
    assert card["changed_files"] == "3" and card["merge_status"] == "mergeable"
    # 落后目标分支、有冲突、其他挡着合并的（流水线没过等）
    for answer, shown in ((conflict_answer(S1, conflicts=False, status="need_rebase"), "behind"),
                          (conflict_answer(S1), "conflict"),
                          (conflict_answer(S1, conflicts=False, status="ci_must_pass"), "blocked"),
                          (conflict_answer(S1, conflicts=False, status="draft_status"), "")):
        gitlab.answers[51] = answer
        recheck(env, 51)
        assert env.prs(issue["id"])["pull_requests"][0]["merge_status"] == shown, answer
    # 推了新提交、结论还是旧提交上的：不显示
    gitlab.answers[51] = conflict_answer(S2, conflicts=False, status="checking")
    env.mr(iid=51, title=f"ACM-{issue['number']} pushed", sha=S2, updated_at="2026-01-01 10:02:00 UTC")
    card = env.prs(issue["id"])["pull_requests"][0]
    assert card["merge_status"] == "" and card["changed_files"] == "3"
    # 已合并的不查，也不显示合并状态
    gitlab.calls.clear()
    gitlab.answers[51] = conflict_answer(S2, conflicts=False)
    env.mr(iid=51, title=f"ACM-{issue['number']} merged", sha=S2, state="merged", updated_at="2026-01-01 10:03:00 UTC")
    assert gitlab.calls == []
    assert env.prs(issue["id"])["pull_requests"][0]["merge_status"] == ""


def test_conflicts_event_is_accepted_and_others_rejected(env: Env) -> None:
    issue = env.issue()
    assert watch(env, issue["id"])
    bad = env.raw("POST", f"/issues/{issue['id']}/wakeups", json={
        "employee_id": employee(env), "instruction": "x", "condition": {"type": "pull_request", "event": "stale"}})
    assert bad.status_code == 400 and bad.json()["code"] == "team_wakeup_invalid"


def finish_runs(env: Env, issue_id: str) -> None:
    with env.h.ctx.session() as s:
        for run in wakeup_runs(env, issue_id):
            s.get(tm.TeamRun, run.id).status = "completed"


def test_linked_pr_keys_wake_once_per_new_conflict(env: Env, gitlab: FakeGitLab) -> None:
    issue = env.issue()
    wakeup = watch(env, issue["id"], mode="continuous")
    gitlab.answers.update({61: conflict_answer(S1), 62: conflict_answer(S1)})
    env.mr(iid=61, title=f"ACM-{issue['number']} first", sha=S1)
    env.mr(iid=62, title=f"ACM-{issue['number']} second", sha=S1)
    poll(env, wakeup)
    assert len(wakeup_runs(env, issue["id"])) == 1
    finish_runs(env, issue["id"])
    poll(env, wakeup)
    assert len(wakeup_runs(env, issue["id"])) == 1
    # 62 解决了冲突，61 还在：离开满足集合不再为 61 唤醒（旧的指纹比较会在这里多起一次）
    gitlab.answers[62] = conflict_answer(S1, conflicts=False)
    recheck(env, 62)
    poll(env, wakeup)
    assert len(wakeup_runs(env, issue["id"])) == 1
    # 62 又冲突了：是新的 key，唤醒
    gitlab.answers[62] = conflict_answer(S1)
    recheck(env, 62)
    poll(env, wakeup)
    assert len(wakeup_runs(env, issue["id"])) == 2


# ---------------------------------------------------------------------------
# 任务详情里看 MR 的改动（#6478）
# ---------------------------------------------------------------------------

def test_pull_request_diff_pages_and_truncates(env: Env, monkeypatch: pytest.MonkeyPatch) -> None:
    issue = env.issue()
    env.mr(iid=12, title=f"ACM-{issue['number']} Fix login redirect", branch="feature/x")
    (pr,) = env.prs(issue["id"])["pull_requests"]
    pages: list[str] = []

    def request(instance_url: str, token: str, method: str, path: str, body: Any = None) -> Any:
        assert (method, token) == ("GET", "glpat-ok") and "/merge_requests/12/diffs?" in path, path
        assert "gitlabhq%2Fgitlab-test" in path
        pages.append(path)
        if "page=1&" in path:
            return [{"old_path": "a.py", "new_path": "a.py", "diff": "@@ -1 +1 @@\n-x\n+y\n"},
                    {"old_path": "", "new_path": "b.py", "new_file": True, "diff": "@@ -0,0 +1 @@\n+z\n"}]
        return []

    monkeypatch.setattr(vcs, "gitlab_request", request)
    monkeypatch.setattr(vcs, "DIFF_PER_PAGE", 2)
    got = env.call("GET", f"/issues/{issue['id']}/pull-requests/{pr['id']}/diff", env.bob)
    assert [(f["new_path"], f["status"]) for f in got["files"]] == [("a.py", "modified"), ("b.py", "added")]
    assert got["files"][0]["diff"].startswith("@@") and not got["truncated"] and len(pages) == 2
    assert got["web_url"] == pr["html_url"]
    # 超过字节上限：截断
    monkeypatch.setattr(vcs, "DIFF_MAX_BYTES", 20)
    got = env.call("GET", f"/issues/{issue['id']}/pull-requests/{pr['id']}/diff")
    assert [f["new_path"] for f in got["files"]] == ["a.py"] and got["truncated"]
    # 没关联到这个任务的 MR：404
    other = env.issue()
    assert env.raw("GET", f"/issues/{other['id']}/pull-requests/{pr['id']}/diff").status_code == 404


def test_merge_request_line_stats_require_matching_revision_and_uncapped_file_count(monkeypatch) -> None:
    data = {"sha": "head", "diff_refs": {"base_sha": "base", "head_sha": "head", "start_sha": "start"}, "changes_count": "14"}
    assert vcs._verified_mr_diff_refs(data) == ("base", "head", "start", 14)
    assert vcs._verified_mr_diff_refs({**data, "changes_count": "1000+"}) is None
    assert vcs._verified_mr_diff_refs({**data, "sha": "new-head"}) is None
    mr = {"diffRefs": {"baseSha": "base", "headSha": "head", "startSha": "start"},
          "diffStats": [{"path": f"file-{i}", "additions": 17, "deletions": 3 + (i == 0)} for i in range(14)]}
    monkeypatch.setattr(vcs, "_gitlab_json_request",
                        lambda *_a, **_kw: {"data": {"project": {"mergeRequest": mr}}})
    got = vcs.gitlab_merge_request_line_stats("http://gitlab.test", "fake", "ns/repo", 21, ("base", "head", "start", 14))
    assert got == {"base_sha": "base", "head_sha": "head", "start_sha": "start", "files": 14, "additions": 238, "deletions": 43}
    assert vcs.gitlab_merge_request_line_stats("http://gitlab.test", "fake", "ns/repo", 21, ("base", "head", "start", 15)) is None
    assert vcs.gitlab_merge_request_line_stats("http://gitlab.test", "fake", "ns/repo", 21, ("other", "head", "start", 14)) is None


def test_retarget_invalidates_stats_even_with_same_head_and_ci_updates_do_not_drop_new_stats(
        env: Env, gitlab: FakeGitLab, monkeypatch) -> None:
    issue = env.issue()
    number = 84

    def answer(base):
        return {**conflict_answer(S1, conflicts=False), "changes_count": "1",
                "diff_refs": {"base_sha": base, "head_sha": S1, "start_sha": base}}

    def stats(_instance, _token, _repo, _number, refs):
        base, head, start, count = refs
        if base == "new-base":
            # CI changes own display timestamps, not the mirrored merge request diff revision.
            with env.h.ctx.session() as session:
                mr = session.scalar(select(tm.TeamPullRequest).where(tm.TeamPullRequest.number == number))
                mr.updated_at = "2030-01-02T00:00:00Z"
        return {"base_sha": base, "head_sha": head, "start_sha": start, "files": count,
                "additions": 2 if base == "base" else 3, "deletions": 1}

    monkeypatch.setattr(vcs, "gitlab_merge_request_line_stats", stats)
    gitlab.answers[number] = answer("base")
    env.mr(iid=number, title=f"ACM-{issue['number']} version one", sha=S1)
    assert env.prs(issue["id"])["pull_requests"][0]["line_stats"] == {"additions": 2, "deletions": 1}

    gitlab.answers[number] = {**answer("new-base"), "changes_count": "522+"}
    env.mr(iid=number, title=f"ACM-{issue['number']} retargeted", sha=S1,
           updated_at="2026-01-01 10:02:00 UTC")
    card = env.prs(issue["id"])["pull_requests"][0]
    assert card["line_stats"] is None and card["changed_files"] == "522+"
    gitlab.answers[number] = answer("new-base")
    recheck(env, number)
    assert env.prs(issue["id"])["pull_requests"][0]["line_stats"] == {"additions": 3, "deletions": 1}
