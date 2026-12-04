"""Team · Git 项目仓库（ADR-0038）：
快档 W-1142（在 GitLab 上新建仓库，带上传的文件夹作第一次提交，main 受保护）；
[双]（Claude、Codex 各跑）W-1131（运行结束平台把任务分支推到远端，含员工没提交的改动）、
W-1140（同一任务换人接手，新分支从前一个人推上去的分支开）、
W-1173（仓库拉不下来：运行不失败，员工 repo_checkout 拿到 git 原文、什么都不推）；
周档 W-975（目标在 GitLab 新建的项目上走完：派任务 → 开合并请求 →
评估审过合进 main → 评估在 main 上判达成）。

只经控制面 /team/v1 对外接口。W-1142、W-975 用公司 GitLab 的验收组（见 gitlab_acc，要 ACC_GITLAB_TOKEN），建的仓库
收尾删掉；W-1131、W-1140 用节点容器里临时起的 git daemon（要 docker exec，只在测试机上跑）。
"""

from __future__ import annotations

import io
import zipfile
from typing import Any

import pytest

import gitlab_acc
from lab import CP_URL, HAND_IN, TEAM_FAKE_PRELUDE, Cp, Node, acc_name, fake, http
from test_team_employees import new_employee, space_with_employees
from test_team_goal_evaluation import new_goal
from test_team_goal_flow import assert_achieved_by_evaluation, goal, wait_for, when
from test_team_project_runs import git_daemon, git_sh, seg
from test_team_tools import ENGINES, must, need_docker, new_issue, runs, team, wait_run


def upload_zip(node: Node, sid: str, files: dict[str, str]) -> str:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for name, body in files.items():
            z.writestr(name, body)
    r = http("POST", f"{CP_URL}/team/v1/spaces/{sid}/blobs", data=buf.getvalue(), token=node.token,
             headers={"X-Filename": f"{acc_name('zip')}.zip", "Content-Type": "application/zip"})
    return must(r, "上传文件夹")["id"]


def new_repo(node: Node, project_id: str, created: list[str], **ref: Any) -> dict[str, Any]:
    """在 GitLab 上新建仓库的资源；记下地址，收尾删仓库。"""
    res = must(team("POST", f"/projects/{project_id}/resources", node,
                    {"kind": "awb", "ref": {"source": "new", **ref}}), "在 GitLab 上新建仓库")
    created.append(res["ref"]["git_url"])
    return res


def delete_repos(created: list[str]) -> None:
    for url in created:
        gitlab_acc.delete_repo(url)


@pytest.mark.case("W-1142")
def test_new_gitlab_repository_with_uploaded_folder(cp: Cp, me: Node) -> None:
    name = acc_name("repo")
    created: list[str] = []
    with space_with_employees(cp, me) as (sid, _made), gitlab_acc.connected(team, me, sid):
        try:
            project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": name}), "建项目")["id"]
            blob = upload_zip(me, sid, {"temp.py": "print('acc')\n", "docs/readme.md": "# acc\n"})
            res = new_repo(me, project, created, name=name, blob_id=blob)
            url = res["ref"]["git_url"]
            assert res["ref"] == {"source": "git", "git_url": url}, res["ref"]
            assert url == f"{gitlab_acc.URL}/{gitlab_acc.GROUP}/{name}.git", url
            repo = gitlab_acc.project_of(url)
            assert (repo["visibility"], repo["default_branch"]) == ("private", "main"), repo
            assert gitlab_acc.read_file(url, "main", "temp.py") == "print('acc')\n"
            assert gitlab_acc.read_file(url, "main", "docs/readme.md") == "# acc\n"
            protected = gitlab_acc.api("GET", f"/projects/{repo['id']}/protected_branches/main")
            assert protected["push_access_levels"][0]["access_level"] == 40, protected
            # 同名再建：409，不会覆盖
            dup = team("POST", f"/projects/{project}/resources", me, {"kind": "awb", "ref": {"source": "new", "name": name}})
            assert (dup.status, dup.code) == (409, "team_gitlab_repo_exists"), dup.body
        finally:
            delete_repos(created)


@pytest.mark.case("W-1131")
@pytest.mark.parametrize("engine", ENGINES)
def test_run_end_pushes_the_task_branch_with_uncommitted_changes(cp: Cp, me: Node, engine: str) -> None:
    need_docker()
    secret = acc_name("w1131")
    with git_daemon() as (url, bare), space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, engine=engine, access="space", instructions=TEAM_FAKE_PRELUDE)
        project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj")}), "建项目")["id"]
        must(team("POST", f"/projects/{project}/resources", me,
                  {"kind": "awb", "ref": {"source": "git", "git_url": url, "ref": "main"}}), "挂 Git 资源")
        # 检出后只在工作目录写文件、不提交：运行结束平台照样推上去
        issue = new_issue(me, sid, project_id=project, assignee_type="employee", assignee_id=emp["id"],
                          description=fake({"tool": "repo_checkout", "input": {"url": url}},
                                           {"bash": f"printf '%s\\n' {secret} > {secret}.txt"}, {"text": "done"}))
        run = wait_run(me, issue["id"])
        assert run["status"] == "completed", f"运行没成功: {run.get('failure_reason')} {run.get('error')!r:.400}"
        branch = f"agent/e{emp['number']}/{seg(issue['identifier'])}"
        detail = must(team("GET", f"/runs/{run['id']}", me), "取运行")
        assert detail["push"] and detail["push"]["ok"] is True, f"运行没记下推送成功: {detail.get('push')!r}"
        assert git_sh(f"git --git-dir={bare} rev-parse {branch}") == detail["push"]["sha"]
        assert git_sh(f"git --git-dir={bare} show {branch}:{secret}.txt").strip() == secret


@pytest.mark.case("W-1140")
@pytest.mark.parametrize("engine", ENGINES)
def test_handoff_starts_from_the_previous_employees_pushed_branch(cp: Cp, me: Node, engine: str) -> None:
    need_docker()
    secret = acc_name("w1141")
    with git_daemon() as (url, bare), space_with_employees(cp, me) as (sid, made):
        first = new_employee(me, sid, made, engine=engine, access="space", instructions=TEAM_FAKE_PRELUDE)
        # 第二个员工由评论触发，评论原文进提示词，不需要开场脚本（读任务会读到第一条的脚本）
        second = new_employee(me, sid, made, engine=engine, access="space")
        project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj")}), "建项目")["id"]
        must(team("POST", f"/projects/{project}/resources", me,
                  {"kind": "awb", "ref": {"source": "git", "git_url": url, "ref": "main"}}), "挂 Git 资源")
        issue = new_issue(me, sid, project_id=project, assignee_type="employee", assignee_id=first["id"],
                          description=fake({"tool": "repo_checkout", "input": {"url": url}},
                                           {"bash": f"printf '%s\\n' {secret} > handoff.txt"}, HAND_IN, {"text": "done"}))
        run1 = wait_run(me, issue["id"])
        assert run1["status"] == "completed", f"第一个员工没跑完: {run1.get('failure_reason')}"
        # 第二个员工的分支要从第一个员工推上去的分支开：它的工位里看得到 handoff.txt
        first_branch = f"agent/e{first['number']}/{seg(issue['identifier'])}"
        assert git_sh(f"git --git-dir={bare} show {first_branch}:handoff.txt").strip() == secret
        mention = f"[@{second['name']}](mention://employee/{second['id']})"
        must(team("POST", f"/issues/{issue['id']}/comments", me, {
            # 评论叫起来的这一轮，收尾的话就是挂在这条评论下的回复：读到的内容原样回出去
            "content": f"{mention} " + fake({"tool": "repo_checkout", "input": {"url": url}}, {"bash": "cat handoff.txt"},
                                            {"recall": "(acc-w1141-[0-9a-f]+)"})}),
             "交给第二个员工")
        run2 = wait_for("第二个员工跑完", lambda: next((r for r in runs(me, issue["id"]) if r["employee_id"] == second["id"]
                                                and r["status"] in ("completed", "failed", "cancelled")), None), timeout=900)
        assert run2["status"] == "completed", f"第二个员工没跑完: {run2.get('failure_reason')}"
        out = must(team("GET", f"/runs/{run2['id']}", me), "取运行").get("result_output") or ""
        replies = [c["content"] for c in must(team("GET", f"/issues/{issue['id']}/comments", me), "列评论")
                   if c.get("author_id") == second["id"]]
        assert secret in out or any(secret in c for c in replies), f"接手的员工没看到前一个人的文件: {out!r:.300} {replies!r:.300}"



@pytest.mark.case("W-1173")
@pytest.mark.parametrize("engine", ENGINES)
def test_unreachable_repository_does_not_fail_the_run(cp: Cp, me: Node, engine: str) -> None:
    """照 Multica 按需检出：开工不拉仓库，拉不下来不判运行失败；报错原文交给员工，它转告用户。"""
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, engine=engine, access="space", instructions=TEAM_FAKE_PRELUDE)
        project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj")}), "建项目")["id"]
        url = "https://acc-unreachable.invalid/acc/broken.git"
        must(team("POST", f"/projects/{project}/resources", me,
                  {"kind": "awb", "ref": {"source": "git", "git_url": url, "ref": "main"}}), "挂 Git 资源")
        issue = new_issue(me, sid, project_id=project, assignee_type="employee", assignee_id=emp["id"],
                          description=fake({"tool": "repo_checkout", "input": {"url": url}},
                                           {"recall": "(Could not check out the repository: [^\\n\"]{0,80})"}))
        run = wait_run(me, issue["id"])
        assert run["status"] == "completed", f"仓库拉不下来就判了运行失败: {run.get('failure_reason')} {run.get('error')!r:.400}"
        detail = must(team("GET", f"/runs/{run['id']}", me), "取运行")
        out = detail.get("result_output") or ""
        assert "Could not check out the repository" in out and "acc-unreachable.invalid" in out, \
            f"员工没拿到检出失败的原文: {out!r:.400}"
        assert not detail.get("push"), f"没检出过仓库却推了分支: {detail.get('push')!r}"

TEMP_DONE_WHEN = ("In the project's Git repository, branch `main` has `temp.py`, and running "
                  "`python3 -c \"from temp import c2f, f2c; assert c2f(100) == 212; assert c2f(0) == 32; "
                  "assert round(f2c(98.6), 1) == 37.0; print('ok')\"` in the repository root prints ok and exits 0.")


@pytest.mark.case("W-975")
@pytest.mark.weekly
@pytest.mark.slow(3600)
@pytest.mark.parametrize("engine", ENGINES)
def test_goal_on_a_new_gitlab_project_merges_through_review_and_is_achieved(cp: Cp, me: Node, engine: str) -> None:
    created: list[str] = []
    with space_with_employees(cp, me) as (sid, made), gitlab_acc.connected(team, me, sid):
        try:
            emp = new_employee(me, sid, made, engine=engine, access="space", custom_env=gitlab_acc.employee_env())
            project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("temp")}), "建项目")
            url = new_repo(me, project["id"], created, name=project["title"])["ref"]["git_url"]
            rules = (f"Write a temperature conversion tool in project `{project['title']}`: `temp.py` in the repository "
                     "root with `c2f(c)` (Celsius to Fahrenheit) and `f2c(f)` (Fahrenheit to Celsius), standard library "
                     "only. Create one issue in that project assigned to yourself for it; when that issue's work is done, "
                     "call `merge_request_create` for it so it gets reviewed and merged into main; once it is merged, "
                     "audit and submit.")
            gid = new_goal(me, sid, emp, description=rules, done_when=TEMP_DONE_WHEN,
                           scope="temp.py in the repository root", constraints="Create no other files.")["id"]
            g = wait_for("目标经合并、评估达成", when(lambda: goal(me, gid), lambda x: x["status"] in ("achieved", "cancelled")
                                              or x["paused"]), timeout=3300)
            assert not g["paused"], f"目标被暂停了: {g['pause_reason']} {g['pause_detail']!r:.400}"
            assert_achieved_by_evaluation(me, sid, g)
            mrs = must(team("GET", f"/goals/{gid}", me), "读目标").get("merge_requests") or []
            assert any(m["state"] == "merged" for m in mrs), f"没有经评估审过合并的合并请求: {mrs!r:.400}"
            assert "def c2f" in (gitlab_acc.read_file(url, "main", "temp.py") or ""), "main 上没有 temp.py"
        finally:
            delete_repos(created)
