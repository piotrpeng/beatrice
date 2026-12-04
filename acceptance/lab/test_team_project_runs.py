"""Team · 数字员工在项目资源上真跑：W-82（Git 资源）、W-83（项目里的 SSH 机器）、W-620/W-621（提交带不带触发人的 Co-authored-by）（[双]：Claude、Codex 各跑）。

只经控制面 /team/v1 建项目、挂资源、派任务；Git 源是节点容器里临时起的 ``git daemon`` bare 仓库，
SSH 机器是 lab 靶机，凭证填在项目上、员工自己不登记。要 docker exec 起 git daemon、核对靶机文件，只在测试机上跑。
"""

from __future__ import annotations

import re
import secrets
import subprocess
from collections.abc import Iterator
from contextlib import contextmanager

import pytest

from lab import HAND_IN, Cp, Node, acc_name, fake, target_sh
from test_team_employees import TARGET_HOST, TARGET_PASSWORD, TARGET_USER
from test_team_tools import ENGINES, must, need_docker, new_issue, team, team_space, wait_run

GIT_CONTAINER = "kwork-node-a"


def git_sh(script: str) -> str:
    p = subprocess.run(["docker", "exec", GIT_CONTAINER, "sh", "-c", script], capture_output=True, text=True,
                       timeout=60)
    assert p.returncode == 0, f"{script!r} 失败: {p.stdout}{p.stderr}"
    return p.stdout.strip()


def push_script(secret: str, url: str) -> str:
    """假模型脚本：先 repo_checkout 把项目仓库检出到工作目录，再建一个文件、提交、推当前分支到 origin。"""
    return fake({"tool": "repo_checkout", "input": {"url": url}}, {"bash": f"printf '%s' {secret} > {secret}.txt && git add {secret}.txt && "
                         f"git commit -q -m {secret} && git push -q origin HEAD"}, {"text": "pushed"})


def seg(value: str) -> str:
    """分支名一段：小写、非字母数字换成 -、最长 30（照 Multica）。"""
    return re.sub(r"[^a-z0-9]+", "-", value.lower()).strip("-")[:30].rstrip("-")


@contextmanager
def git_daemon() -> Iterator[tuple[str, str]]:
    """节点容器里起一个可推送的 git daemon，仓库带一个 main 上的初始提交；返回 (git URL, bare 目录)。"""
    port = 19000 + secrets.randbelow(1000)
    base = f"/tmp/{acc_name('git')}"
    bare = f"{base}/repo.git"
    git_sh(f"set -e; mkdir -p {base}/seed && cd {base}/seed && git init -q -b main"
           " && git -c user.name=acc -c user.email=acc@example.invalid commit -q --allow-empty -m init"
           f" && git clone -q --bare {base}/seed {bare}")
    git_sh(f"git daemon --reuseaddr --base-path={base} --export-all --enable=receive-pack --port={port}"
           f" --detach --pid-file={base}/daemon.pid {base}")
    try:
        yield f"git://{GIT_CONTAINER}:{port}/repo.git", bare
    finally:
        git_sh(f"kill $(cat {base}/daemon.pid) 2>/dev/null; rm -rf {base}")


@pytest.mark.case("W-82")
@pytest.mark.parametrize("engine", ENGINES)
def test_employee_pushes_task_branch_on_git_resource(cp: Cp, me: Node, engine: str) -> None:
    need_docker()
    secret = acc_name("w82")
    with git_daemon() as (url, bare), team_space(cp, me, engine) as (sid, emp):
        main_before = git_sh(f"git --git-dir={bare} rev-parse main")
        project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj")}), "建项目")["id"]
        must(team("POST", f"/projects/{project}/resources", me,
                  {"kind": "awb", "ref": {"source": "git", "git_url": url, "ref": "main"}}), "挂 Git 资源")
        issue = new_issue(me, sid, project_id=project, assignee_type="employee", assignee_id=emp["id"],
                          description=push_script(secret, url))
        run = wait_run(me, issue["id"])
        assert run["status"] == "completed", f"运行没成功: {run.get('failure_reason')} {run.get('error')!r:.600}"
        branch = f"agent/e{emp['number']}/{seg(issue['identifier'])}"
        refs = git_sh(f"git --git-dir={bare} for-each-ref --format='%(refname:short)' refs/heads")
        assert branch in refs.split(), f"bare 仓库里没有任务分支 {branch}: {refs}"
        content = git_sh(f"git --git-dir={bare} show {branch}:{secret}.txt")
        assert content.strip() == secret
        assert git_sh(f"git --git-dir={bare} rev-parse main") == main_before, "main 被改了"


@pytest.mark.case("W-1193")
@pytest.mark.parametrize("engine", ENGINES)
def test_two_project_tasks_have_private_homes(cp: Cp, me: Node, engine: str) -> None:
    need_docker()
    marker = acc_name("home")
    with git_daemon() as (url, bare), team_space(cp, me, engine) as (sid, emp):
        for index in range(2):
            project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("scope")}), "建项目")["id"]
            must(team("POST", f"/projects/{project}/resources", me,
                      {"kind": "awb", "ref": {"source": "git", "git_url": url, "ref": "main"}}), "挂 Git 资源")
            check = (f'printf draft > "$HOME/{marker}" && test -s "$HOME/{marker}"' if index == 0
                     else f'test ! -e "$HOME/{marker}"')
            script = f"test -d .git && {check} && echo checked > {marker}.txt"
            issue = new_issue(me, sid, project_id=project, assignee_type="employee", assignee_id=emp["id"],
                              description=fake({"tool": "repo_checkout", "input": {"url": url}},
                                               {"bash": script}, {"text": "done"}))
            run = wait_run(me, issue["id"])
            assert run["status"] == "completed", run.get("error")
            branch = f"agent/e{emp['number']}/{seg(issue['identifier'])}"
            assert git_sh(f"git --git-dir={bare} show {branch}:{marker}.txt") == "checked"


@pytest.mark.case("W-83")
@pytest.mark.parametrize("engine", ENGINES)
def test_employee_writes_file_on_ssh_resource(cp: Cp, me: Node, engine: str) -> None:
    need_docker()
    secret = acc_name("w83")
    host_id = f"{TARGET_USER}@{TARGET_HOST}"
    remote_dir = f"/home/{TARGET_USER}/{secret}"
    assert target_sh(f"mkdir -p {remote_dir}")[0] == 0
    try:
        with team_space(cp, me, engine) as (sid, emp):
            project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj")}), "建项目")["id"]
            must(team("POST", f"/projects/{project}/resources", me,
                      {"kind": "ssh", "ref": {"host": TARGET_HOST, "port": 22, "user": TARGET_USER, "auth": "password",
                                              "dir": remote_dir}, "secret": TARGET_PASSWORD}), "挂 SSH 机器")
            issue = new_issue(me, sid, project_id=project, assignee_type="employee", assignee_id=emp["id"],
                              description=fake({"tool": "ssh_exec", "input": {
                                  "host": host_id, "command": f"printf '%s' {secret} > {remote_dir}/{secret}.txt"}},
                                  HAND_IN, {"text": "done"}))
            run = wait_run(me, issue["id"])
            assert run["status"] == "completed", f"运行没成功: {run.get('failure_reason')} {run.get('error')!r:.600}"
            rc, out = target_sh(f"cat {remote_dir}/{secret}.txt")
            assert rc == 0 and out.strip() == secret, f"靶机上没有写着暗号的文件: {rc} {out!r:.200}"
            hosts = must(team("GET", f"/employees/{emp['id']}/ssh-hosts", me), "读员工的 SSH 主机")["hosts"]
            assert hosts == [], f"项目的机器不该进员工自己的主机清单: {hosts!r:.300}"
    finally:
        rc, out = target_sh(f"rm -rf {remote_dir}")
        assert rc == 0, f"清理靶机目录失败: {out}"


def commit_bodies(bare: str, branch: str) -> str:
    """任务分支上相对 main 新增提交的完整提交信息。"""
    return git_sh(f"git --git-dir={bare} log main..{branch} --format=%B")


def push_task(me: Node, sid: str, emp: dict, url: str, secret: str) -> str:
    project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj")}), "建项目")["id"]
    must(team("POST", f"/projects/{project}/resources", me,
              {"kind": "awb", "ref": {"source": "git", "git_url": url, "ref": "main"}}), "挂 Git 资源")
    issue = new_issue(me, sid, project_id=project, assignee_type="employee", assignee_id=emp["id"],
                      description=push_script(secret, url))
    run = wait_run(me, issue["id"])
    assert run["status"] == "completed", f"运行没成功: {run.get('failure_reason')} {run.get('error')!r:.600}"
    return f"agent/e{emp['number']}/{seg(issue['identifier'])}"


@pytest.mark.case("W-620")
@pytest.mark.parametrize("engine", ENGINES)
def test_employee_commit_carries_trigger_co_author(cp: Cp, me: Node, engine: str) -> None:
    need_docker()
    who = must(team("GET", "/me", me), "取我的资料")
    with git_daemon() as (url, bare), team_space(cp, me, engine) as (sid, emp):
        branch = push_task(me, sid, emp, url, acc_name("w620"))
        trailer = f"Co-authored-by: {who['display_name']} <{who['username']}@kwork.invalid>"
        body = commit_bodies(bare, branch)
        assert trailer in body.splitlines(), f"员工的提交里没有触发人的 Co-authored-by: {body!r:.400}"


@pytest.mark.case("W-621")
@pytest.mark.parametrize("engine", ENGINES)
def test_employee_commit_has_no_co_author_when_setting_off(cp: Cp, me: Node, engine: str) -> None:
    need_docker()
    with git_daemon() as (url, bare), team_space(cp, me, engine) as (sid, emp):
        must(team("PATCH", f"/spaces/{sid}", me, {"settings": {"vcs_co_author": False}}), "关 Co-authored-by")
        branch = push_task(me, sid, emp, url, acc_name("w621"))
        body = commit_bodies(bare, branch)
        assert body.strip() and "Co-authored-by" not in body, f"关了开关，提交里还是有 Co-authored-by: {body!r:.400}"
