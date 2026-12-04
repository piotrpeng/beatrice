"""Team · GitLab 集成：W-73 ~ W-75、W-622、W-1057、W-1078、W-1101。只经控制面对外接口（/team/v1 与公开入口 /team/hooks/vcs）。

不依赖真实 GitLab：连接校验打的 ``/api/v4/user`` 和 MR 详情（``merge_requests/<iid>``，合并冲突查询）由 SSH 靶机容器里
临时起的一个 node 小服务应答（靶机与控制面在同一 docker 网络），MR / 流水线事件用 GitLab 官方 webhook 样例构造后直接投给公开入口。
"""

from __future__ import annotations

import secrets
import time
from contextlib import contextmanager
from typing import Any, Iterator

import pytest

from lab import CP_URL, SSHD_CONTAINER, Cp, Node, Resp, acc_name, http, target_sh
from test_team_employees import must, new_employee, space_with_employees, team
from test_team_triggers import new_issue, runs
from test_team_wakeups import stop_all, until, wake, wakeup_runs

FAKE_TOKEN = "acc-glpat-" + secrets.token_hex(4)
#: 假 GitLab 应答的 MR 提交（与 mr() 构造的 webhook 里的 last_commit 一致）
FAKE_SHA = "a" * 40


@contextmanager
def fake_gitlab(conflicts: bool = False) -> Iterator[str]:
    """靶机里起一个只认 FAKE_TOKEN 的假 GitLab，返回实例地址；收尾停掉。
    /api/v4/user 返回账号名；``merge_requests/<iid>`` 返回 has_conflicts=conflicts、提交为 FAKE_SHA；
    ``merge_requests/<iid>/diffs`` 第 1 页返回一个文件 acc.py 的改动，之后的页为空。"""
    port = 18000 + secrets.randbelow(1000)
    js = ("require('http').createServer((q,s)=>{const ok=q.headers['private-token']===process.argv[1];"
          "const mr=q.url.includes('/merge_requests/');"
          "const diffs=q.url.includes('/diffs?');"
          "const page1=q.url.includes('page=1&');"
          "const body=diffs?(page1?[{old_path:'acc.py',new_path:'acc.py',diff:'@@ -1 +1 @@\\n-old\\n+new\\n'}]:[]):mr?{has_conflicts:process.argv[3]==='1',detailed_merge_status:process.argv[3]==='1'?'conflict':'mergeable',sha:process.argv[4]}:{username:'acc-bot'};"
          "s.writeHead(ok?200:401,{'content-type':'application/json'});"
          "s.end(ok?JSON.stringify(body):'{}')}).listen(+process.argv[2])")
    pidfile = f"/tmp/acc-fake-gitlab-{port}.pid"
    rc, out = target_sh(f"setsid nohup node -e \"{js}\" {FAKE_TOKEN} {port} {int(conflicts)} {FAKE_SHA} >/dev/null 2>&1 & echo $! > {pidfile}")
    assert rc == 0, f"起假 GitLab 失败: {out}"
    try:
        for _ in range(50):
            if target_sh(f"node -e \"require('http').get('http://127.0.0.1:{port}/',()=>process.exit(0))"
                         f".on('error',()=>process.exit(1))\"")[0] == 0:
                break
            time.sleep(0.2)
        yield f"http://{SSHD_CONTAINER}:{port}"
    finally:
        rc, out = target_sh(f"kill $(cat {pidfile}) && rm -f {pidfile}")
        assert rc == 0, f"停假 GitLab 失败: {out}"


def hook(conn_id: str, event: str, body: dict[str, Any], token: str) -> Resp:
    return http("POST", f"{CP_URL}/team/hooks/vcs/{conn_id}", json_body=body,
                headers={"X-Gitlab-Event": event, "X-Gitlab-Token": token})


def mr(iid: int, title: str, *, state: str = "opened", description: str = "", sha: str = "a" * 40,
       updated_at: str = "2026-01-01 10:00:00 UTC") -> dict[str, Any]:
    project = "acc-group/sub/acc-repo"
    return {
        "object_kind": "merge_request",
        "user": {"username": "acc-dev"},
        "project": {"path_with_namespace": project, "web_url": f"http://gitlab.acc/{project}"},
        "object_attributes": {
            "iid": iid, "title": title, "description": description, "state": state, "source_branch": "acc-branch",
            "url": f"http://gitlab.acc/{project}/-/merge_requests/{iid}", "draft": False,
            "created_at": "2026-01-01 09:00:00 UTC", "updated_at": updated_at, "last_commit": {"id": sha},
        },
    }


def pipeline(sha: str, status: str, finished_at: str) -> dict[str, Any]:
    project = "acc-group/sub/acc-repo"
    return {
        "object_kind": "pipeline",
        "object_attributes": {"id": 7, "sha": sha, "ref": "acc-branch", "tag": False, "status": status,
                              "created_at": "2026-01-01 10:00:00 UTC", "finished_at": finished_at,
                              "url": f"http://gitlab.acc/{project}/-/pipelines/7"},
        "project": {"path_with_namespace": project, "web_url": f"http://gitlab.acc/{project}"},
    }


@contextmanager
def connected(cp: Cp, me: Node) -> Iterator[tuple[str, str, str, str]]:
    """团队空间 + GitLab 连接 → (空间 id, 任务前缀, 连接 id, webhook 密钥)。"""
    with fake_gitlab() as instance, space_with_employees(cp, me) as (sid, _made):
        prefix = must(team("GET", f"/spaces/{sid}", me), "读团队空间")["issue_prefix"]
        conn = must(team("POST", f"/spaces/{sid}/vcs/connections", me,
                         {"instance_url": instance, "access_token": FAKE_TOKEN}), "连 GitLab")
        yield sid, prefix, conn["id"], conn["webhook_secret"]


def prs(me: Node, issue_id: str) -> dict[str, Any]:
    return must(team("GET", f"/issues/{issue_id}/pull-requests", me), "列关联 MR")


@pytest.mark.case("W-73")
def test_connection_and_webhook_auth(cp: Cp, me: Node) -> None:
    with fake_gitlab() as instance, space_with_employees(cp, me) as (sid, _made):
        bad = team("POST", f"/spaces/{sid}/vcs/connections", me, {"instance_url": instance, "access_token": "nope"})
        assert bad.status == 400 and bad.code == "team_vcs_unauthorized"
        conn = must(team("POST", f"/spaces/{sid}/vcs/connections", me,
                         {"instance_url": instance, "access_token": FAKE_TOKEN}), "连 GitLab")
        assert conn["account_login"] == "acc-bot" and conn["webhook_secret"]
        assert conn["webhook_url"].endswith(f"/team/hooks/vcs/{conn['id']}")
        [listed] = must(team("GET", f"/spaces/{sid}/vcs/connections", me), "列连接")
        assert "webhook_secret" not in listed and "access_token" not in listed
        body = mr(1, "acc no identifier")
        assert hook(conn["id"], "Merge Request Hook", body, "wrong").status == 401
        assert hook(conn["id"], "Merge Request Hook", body, conn["webhook_secret"]).status == 202
        rotated = must(team("POST", f"/vcs/connections/{conn['id']}/rotate-webhook", me), "轮换密钥")
        assert hook(conn["id"], "Merge Request Hook", body, conn["webhook_secret"]).status == 401
        assert hook(conn["id"], "Merge Request Hook", body, rotated["webhook_secret"]).status == 202
        must(team("DELETE", f"/vcs/connections/{conn['id']}", me), "断开")
        assert hook(conn["id"], "Merge Request Hook", body, rotated["webhook_secret"]).status == 404
        assert must(team("GET", f"/spaces/{sid}/vcs/connections", me), "列连接") == []


@pytest.mark.case("W-74")
def test_auto_link_and_merge_moves_issue(cp: Cp, me: Node) -> None:
    with connected(cp, me) as (sid, prefix, conn, secret):
        issue = new_issue(me, sid, status="in_progress")
        other = new_issue(me, sid)
        ident, other_ident = f"{prefix}-{issue['number']}", f"{prefix}-{other['number']}"
        assert hook(conn, "Merge Request Hook", mr(11, f"{ident} acc fix"), secret).status == 202
        assert hook(conn, "Merge Request Hook", mr(12, "acc docs", description=f"Related to {other_ident}"),
                    secret).status == 202
        assert hook(conn, "Merge Request Hook", mr(13, f"OTHER-{other['number']} elsewhere"),
                    secret).status == 202
        data = prs(me, issue["id"])
        assert [(p["number"], p["state"], p["repo_owner"], p["repo_name"]) for p in data["pull_requests"]] == \
            [(11, "open", "acc-group/sub", "acc-repo")]
        assert data["auto_complete"]["state"] == "waiting" and data["auto_complete"]["pull_requests"] == "!11"
        assert prs(me, other["id"])["pull_requests"] == []
        # 移除后再来事件也不关联回来
        pr_id = data["pull_requests"][0]["id"]
        must(team("DELETE", f"/issues/{issue['id']}/pull-requests/{pr_id}", me), "移除关联")
        hook(conn, "Merge Request Hook", mr(11, f"{ident} acc fix v2", updated_at="2026-01-01 11:00:00 UTC"), secret)
        assert prs(me, issue["id"])["pull_requests"] == []
        # 手动粘贴 URL 关联回来，合并后任务改为 done，不起运行
        url = "http://gitlab.acc/acc-group/sub/acc-repo/-/merge_requests/11/diffs"
        must(team("POST", f"/issues/{issue['id']}/pull-requests", me, {"url": url}), "手动关联")
        hook(conn, "Merge Request Hook", mr(11, f"{ident} acc fix v2", state="merged",
                                            updated_at="2026-01-01 12:00:00 UTC"), secret)
        assert must(team("GET", f"/issues/{issue['id']}", me), "读任务")["status"] == "done"
        entries = must(team("GET", f"/issues/{issue['id']}/timeline", me), "读时间线")["entries"]
        assert any(e.get("action") == "pr_auto_completed" and e.get("actor_type") == "system" for e in entries)
        assert runs(me, issue["id"]) == []


@pytest.mark.case("W-75")
def test_ci_and_merge_settings(cp: Cp, me: Node) -> None:
    with connected(cp, me) as (sid, prefix, conn, secret):
        kept = new_issue(me, sid, status="in_progress")
        ident = f"{prefix}-{kept['number']}"
        hook(conn, "Merge Request Hook", mr(21, f"{ident} acc ci", sha="b" * 40), secret)
        hook(conn, "Pipeline Hook", pipeline("b" * 40, "running", ""), secret)
        assert prs(me, kept["id"])["pull_requests"][0]["ci_state"] == "pending"
        hook(conn, "Pipeline Hook", pipeline("b" * 40, "failed", "2026-01-01 10:05:00 UTC"), secret)
        pr = prs(me, kept["id"])["pull_requests"][0]
        assert pr["ci_state"] == "failed" and pr["ci_url"].endswith("/-/pipelines/7")
        hook(conn, "Pipeline Hook", pipeline("b" * 40, "success", "2026-01-01 10:09:00 UTC"), secret)
        assert prs(me, kept["id"])["pull_requests"][0]["ci_state"] == "passed"
        # 此任务合并后不改状态
        must(team("PUT", f"/issues/{kept['id']}/pr-auto-complete", me, {"disabled": True}), "此任务不改状态")
        hook(conn, "Merge Request Hook", mr(21, f"{ident} acc ci", sha="b" * 40, state="merged",
                                            updated_at="2026-01-01 12:00:00 UTC"), secret)
        assert must(team("GET", f"/issues/{kept['id']}", me), "读任务")["status"] == "in_progress"
        assert prs(me, kept["id"])["auto_complete"]["state"] == "issue_disabled"
        # 空间设置「不改变」
        must(team("PATCH", f"/spaces/{sid}", me, {"settings": {"pr_merge_status": "none"}}), "改合并设置")
        other = new_issue(me, sid, status="in_progress")
        oid = f"{prefix}-{other['number']}"
        hook(conn, "Merge Request Hook", mr(22, f"{oid} acc"), secret)
        hook(conn, "Merge Request Hook", mr(22, f"{oid} acc", state="merged", updated_at="2026-01-01 12:00:00 UTC"),
             secret)
        assert must(team("GET", f"/issues/{other['id']}", me), "读任务")["status"] == "in_progress"
        assert prs(me, other["id"])["auto_complete"]["state"] == "workspace_disabled"


@pytest.mark.case("W-622")
def test_pr_sidebar_and_co_author_settings_round_trip(cp: Cp, me: Node) -> None:
    slug = acc_name("vcsset")
    sid = must(team("POST", "/spaces", me, {"name": slug, "slug": slug}), "建团队空间")["id"]
    try:
        assert "vcs_pr_sidebar" not in must(team("GET", f"/spaces/{sid}", me), "取空间")["settings"]
        got = must(team("PATCH", f"/spaces/{sid}", me, {"settings": {"vcs_pr_sidebar": False, "vcs_co_author": False}}),
                   "关两个开关")["settings"]
        assert got["vcs_pr_sidebar"] is False and got["vcs_co_author"] is False
        again = must(team("GET", f"/spaces/{sid}", me), "取空间")["settings"]
        assert again["vcs_pr_sidebar"] is False and again["vcs_co_author"] is False
        # null 删掉开关，回到缺省（开）
        back = must(team("PATCH", f"/spaces/{sid}", me, {"settings": {"vcs_pr_sidebar": None, "vcs_co_author": None}}),
                    "恢复缺省")["settings"]
        assert "vcs_pr_sidebar" not in back and "vcs_co_author" not in back
    finally:
        must(team("DELETE", f"/spaces/{sid}", me), "删团队空间")


@pytest.mark.case("W-1078")
def test_conflict_wakeup_starts_after_mr_webhook(cp: Cp, me: Node) -> None:
    """照 Multica #9406：任务关联的 MR 有合并冲突，员工设的「有合并冲突」唤醒在 MR webhook 之后起一次唤醒运行。"""
    with fake_gitlab(conflicts=True) as instance, space_with_employees(cp, me) as (sid, made):
        prefix = must(team("GET", f"/spaces/{sid}", me), "读团队空间")["issue_prefix"]
        conn = must(team("POST", f"/spaces/{sid}/vcs/connections", me,
                         {"instance_url": instance, "access_token": FAKE_TOKEN}), "连 GitLab")
        emp = new_employee(me, sid, made, access="space")["id"]
        issue = new_issue(me, sid)
        ident = f"{prefix}-{issue['number']}"
        assert hook(conn["id"], "Merge Request Hook", mr(21, f"{ident} acc conflicting"), conn["webhook_secret"]).status == 202
        cond = wake(me, issue["id"], emp, condition={"type": "pull_request", "event": "conflicts"})
        assert cond["condition"] == {"type": "pull_request", "event": "conflicts"}
        try:
            # 规则是在 MR 关联之后才建的：再投一次同一 MR（更新时间变了、提交不变），盯着的 MR 收到 webhook 就补查一次
            again = mr(21, f"{ident} acc conflicting", updated_at="2026-01-01 11:00:00 UTC")
            assert hook(conn["id"], "Merge Request Hook", again, conn["webhook_secret"]).status == 202
            (run,) = until(lambda: wakeup_runs(me, issue["id"]), "两分钟内没起唤醒运行")
            history = must(team("GET", f"/issues/{issue['id']}/wakeups/{cond['id']}/runs", me), "触发记录")
            assert history[0]["id"] == run["id"] and "condition.met" in history[0]["triggers"]
        finally:
            stop_all(me, issue["id"])


@pytest.mark.case("W-1057")
def test_conflicts_condition_is_accepted_and_bad_event_rejected(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")["id"]
        issue = new_issue(me, sid)["id"]
        saved = wake(me, issue, emp, condition={"type": "pull_request", "event": "conflicts"})
        assert saved["condition"] == {"type": "pull_request", "event": "conflicts"}
        bad = team("POST", f"/issues/{issue}/wakeups", me,
                   {"employee_id": emp, "instruction": "acc check", "condition": {"type": "pull_request", "event": "stale"}})
        assert bad.status == 400, bad.body



@pytest.mark.case("W-1101")
def test_issue_pull_request_diff(cp: Cp, me: Node) -> None:
    with connected(cp, me) as (sid, prefix, conn, secret):
        issue = new_issue(me, sid, status="in_progress")
        other = new_issue(me, sid)
        assert hook(conn, "Merge Request Hook", mr(21, f"{prefix}-{issue['number']} acc diff"), secret).status == 202
        [pr] = prs(me, issue["id"])["pull_requests"]
        got = must(team("GET", f"/issues/{issue['id']}/pull-requests/{pr['id']}/diff", me), "取 MR 改动")
        assert [(f["new_path"], f["status"]) for f in got["files"]] == [("acc.py", "modified")], f"{got!r:.400}"
        assert "-old" in got["files"][0]["diff"] and "+new" in got["files"][0]["diff"]
        assert got["truncated"] is False and got["web_url"].endswith("/merge_requests/21")
        r = team("GET", f"/issues/{other['id']}/pull-requests/{pr['id']}/diff", me)
        assert r.status == 404, f"没关联的任务也取到了改动: {r.status}"
