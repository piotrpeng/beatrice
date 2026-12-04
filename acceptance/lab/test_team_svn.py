"""Team · SVN 仓库资源（ADR-0039）：W-1143 ~ W-1146、W-1151。

只经控制面 /team/v1 建项目、挂 SVN 资源、派任务。SVN 库建在 lab 靶机上（``svnadmin create``，``file://`` 地址），
每名数字员工登记靶机上不同的账号；靶机上的库、账号和工作副本用 ``docker exec`` 独立核对，只在测试机上跑。
靶机镜像要带 subversion（``deploy/docker/Dockerfile.sshd-lab``）。
"""

from __future__ import annotations

import secrets
import shlex
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

import pytest

from lab import HAND_IN, TEAM_FAKE_PRELUDE, Cp, Node, acc_name, delete_operator, fake, target_sh
from test_team_employees import TARGET_HOST, TARGET_PASSWORD, TARGET_USER, lab_model
from test_team_tools import ENGINES, must, need_docker, new_issue, team, team_space, wait_run


def root_sh(script: str) -> str:
    rc, out = target_sh(script, user="root")
    assert rc == 0, f"靶机上 {script!r} 失败: {out}"
    return out


@contextmanager
def svn_repo() -> Iterator[str]:
    """靶机上一个谁都能提交的 SVN 库，带 trunk；返回 trunk 的 file:// 地址。"""
    rc, out = target_sh("command -v svn svnadmin")
    assert rc == 0, f"靶机没装 subversion，先按 deploy/docker/Dockerfile.sshd-lab 重建靶机: {out}"
    repo = f"/srv/{acc_name('svn')}"
    root_sh(f"svnadmin create {repo} && chmod -R a+rwX {repo}")
    try:
        rc, out = target_sh(f"svn mkdir -q -m init file://{repo}/trunk")
        assert rc == 0, out
        yield f"file://{repo}/trunk"
    finally:
        root_sh(f"rm -rf {repo}")


@contextmanager
def remote_account() -> Iterator[tuple[str, str]]:
    """靶机上临时加一个能密码登录的账号（第二名数字员工用），收尾连 home 一起删。"""
    user, password = f"acc{secrets.token_hex(4)}", secrets.token_hex(8)
    root_sh(f"useradd -m -s /bin/bash {user} && echo '{user}:{password}' | chpasswd")
    try:
        yield user, password
    finally:
        # 员工的 ssh helper 连接池可能还连着这个账号：先断开再删
        root_sh(f"pkill -u {user} || true; sleep 1; userdel -r {user}")


def register_host(me: Node, emp: dict[str, Any], host_id: str, user: str, password: str) -> None:
    must(team("POST", f"/employees/{emp['id']}/ssh-hosts", me,
              {"id": host_id, "host": TARGET_HOST, "port": 22, "user": user, "auth": "password", "secret": password}),
         "登记 SSH 主机")


def svn_project(me: Node, sid: str, host_id: str, url: str) -> str:
    project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj")}), "建项目")["id"]
    must(team("POST", f"/projects/{project}/resources", me, {"kind": "svn", "ref": {"host_id": host_id, "url": url}}),
         "挂 SVN 资源")
    return project


@pytest.mark.case("W-1143")
def test_svn_resource_is_validated_and_gated_by_the_ssh_switch(cp: Cp, me: Node) -> None:
    with team_space(cp, me, "claude") as (sid, emp):
        project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj")}), "建项目")["id"]
        path = f"/projects/{project}/resources"
        for bad in ({"host_id": "h"}, {"url": "svn://ic/usb/trunk"}, {"host_id": "h", "url": "ic/usb/trunk"},
                    {"host_id": "h", "url": "https://u:secret@ic/usb/trunk"}):
            r = team("POST", path, me, {"kind": "svn", "ref": bad})
            assert (r.status, r.code) == (400, "team_invalid"), f"{bad} 没被拒: {r.status} {r.body!r:.300}"
        res = must(team("POST", path, me, {"kind": "svn", "ref": {"host_id": "h", "url": "svn://ic/usb/trunk/"}}), "挂 SVN")
        assert res["kind"] == "svn" and res["ref"] == {"host_id": "h", "url": "svn://ic/usb/trunk"}
        assert team("POST", path, me, {"kind": "svn", "ref": {"host_id": "h", "url": "svn://ic/usb/trunk"}}).status == 409
        moved = must(team("PUT", f"/project-resources/{res['id']}", me,
                          {"ref": {"host_id": "h", "url": "svn://ic/usb/branches/b1"}}), "改地址")
        assert moved["ref"]["url"] == "svn://ic/usb/branches/b1"
        # SSH 工具关着的员工不接 SVN 项目的任务：派单 blocked、不起运行
        must(team("PATCH", f"/employees/{emp['id']}", me, {"ssh_enabled": False}), "关 SSH 工具")
        issue = new_issue(me, sid, project_id=project, assignee_type="employee", assignee_id=emp["id"])
        assert must(team("GET", f"/issues/{issue['id']}/runs", me), "列运行") == []
        must(team("DELETE", f"/project-resources/{res['id']}", me), "删资源")
        assert must(team("GET", path, me), "列资源") == []


@pytest.mark.case("W-1144")
@pytest.mark.slow(300)
def test_unreachable_svn_url_fails_with_svns_own_message(cp: Cp, me: Node) -> None:
    need_docker()
    host_id = acc_name("svnhost")
    with team_space(cp, me, "claude") as (sid, emp):
        register_host(me, emp, host_id, TARGET_USER, TARGET_PASSWORD)
        missing = f"/srv/{acc_name('missing')}"
        project = svn_project(me, sid, host_id, f"file://{missing}/trunk")
        issue = new_issue(me, sid, project_id=project, assignee_type="employee", assignee_id=emp["id"],
                          description="Reply OK.")
        run = wait_run(me, issue["id"])
        assert run["status"] == "failed" and run["failure_reason"] == "environment_prepare_failed", run
        error = run.get("error") or ""
        assert "svn: E" in error and missing in error, f"报错里没有 SVN 原话: {error!r:.400}"


@pytest.mark.case("W-1145")
@pytest.mark.parametrize("engine", ENGINES)
def test_two_employees_commit_from_their_own_working_copies(cp: Cp, me: Node, engine: str) -> None:
    need_docker()
    host_id = acc_name("svnhost")
    with svn_repo() as url, remote_account() as (user_b, pass_b), team_space(cp, me, engine, fake=True) as (sid, emp_a):
        emp_b = must(team("POST", f"/spaces/{sid}/employees", me,
                          {"name": acc_name("emp"), "engine": engine, "access": "space",
                           "model": lab_model(me, sid, engine), "instructions": TEAM_FAKE_PRELUDE}), "建第二名数字员工")
        try:
            register_host(me, emp_a, host_id, TARGET_USER, TARGET_PASSWORD)
            register_host(me, emp_b, host_id, user_b, pass_b)
            project = svn_project(me, sid, host_id, url)
            jobs = []
            for emp in (emp_a, emp_b):
                secret = acc_name("w1145")
                # 脚本要写进提交说明的是本任务的编号，先建无人任务拿到编号，再写描述、派给员工（派单即起运行）
                issue = new_issue(me, sid, project_id=project)
                script = fake({"tool": "ssh_exec", "input": {"command": f"printf '%s' {secret} > {secret}.txt && svn add {secret}.txt && "
                                       f"svn commit -q -m '{issue['identifier']} {secret}' {secret}.txt"}},
                              HAND_IN, {"text": "acc done"})
                must(team("PATCH", f"/issues/{issue['id']}", me, {"description": script, "assignee_type": "employee",
                                                                  "assignee_id": emp["id"]}), "派给员工")
                jobs.append((emp, issue, secret))
            for emp, issue, secret in jobs:
                run = wait_run(me, issue["id"], timeout=900)
                assert run["status"] == "completed", f"运行没成功: {run.get('failure_reason')} {run.get('error')!r:.600}"
                home = f"/home/{TARGET_USER if emp is emp_a else user_b}/kwork/"
                svn = run["svn"] or {}
                assert str(svn.get("path") or "").startswith(home), f"工作副本不在这名员工自己的 home 下: {svn!r:.300}"
                assert svn.get("revisions"), f"运行上没记到提交: {svn!r:.400}"
                assert all(r["message"].upper().startswith(issue["identifier"].upper()) for r in svn["revisions"])
                rc, out = target_sh(f"svn cat {url}/{secret}.txt")
                assert rc == 0 and out.strip() == secret, f"SVN 上没有这个文件: {out!r:.200}"
        finally:
            delete_operator(cp, emp_b["username"])


@pytest.mark.case("W-1146")
@pytest.mark.parametrize("engine", ENGINES)
def test_uncommitted_changes_are_listed_and_not_committed(cp: Cp, me: Node, engine: str) -> None:
    need_docker()
    host_id = acc_name("svnhost")
    secret = acc_name("w1146")
    with svn_repo() as url, team_space(cp, me, engine, fake=True) as (sid, emp):
        register_host(me, emp, host_id, TARGET_USER, TARGET_PASSWORD)
        project = svn_project(me, sid, host_id, url)
        # 只写文件，不 svn add、不提交
        issue = new_issue(me, sid, project_id=project, assignee_type="employee", assignee_id=emp["id"],
                          description=fake({"tool": "ssh_exec", "input": {"command": f"printf '%s' {secret} > {secret}.txt"}}, HAND_IN, {"text": "acc done"}))
        run = wait_run(me, issue["id"])
        assert run["status"] == "completed", f"运行没成功: {run.get('failure_reason')} {run.get('error')!r:.600}"
        svn = run["svn"] or {}
        assert f"{secret}.txt" in svn.get("uncommitted", []), f"没列出没提交的文件: {svn!r:.400}"
        assert svn.get("revisions") == []
        rc, _ = target_sh(f"svn cat {url}/{secret}.txt")
        assert rc != 0, "平台替它提交了"


@pytest.mark.case("W-1151")
def test_employees_sharing_one_remote_account_get_their_own_copies(cp: Cp, me: Node) -> None:
    need_docker()
    host_id = acc_name("svnhost")
    home = f"/home/{TARGET_USER}/kwork/"
    paths: list[str] = []
    with svn_repo() as url, team_space(cp, me, "claude", fake=True) as (sid, emp_a):
        emp_b = must(team("POST", f"/spaces/{sid}/employees", me,
                          {"name": acc_name("emp"), "engine": "claude", "access": "space",
                           "model": lab_model(me, sid, "claude"), "instructions": TEAM_FAKE_PRELUDE}), "建第二名数字员工")
        try:
            for emp in (emp_a, emp_b):
                register_host(me, emp, host_id, TARGET_USER, TARGET_PASSWORD)
            project = svn_project(me, sid, host_id, url)
            jobs = []
            for emp in (emp_a, emp_b):
                secret = acc_name("w1151")
                issue = new_issue(me, sid, project_id=project, assignee_type="employee", assignee_id=emp["id"],
                                  description=fake({"tool": "ssh_exec", "input": {"command": f"printf '%s' {secret} > {secret}.txt"}}, HAND_IN, {"text": "acc done"}))
                jobs.append((issue, secret))
            for issue, secret in jobs:
                run = wait_run(me, issue["id"], timeout=900)
                assert run["status"] == "completed", f"运行没成功: {run.get('failure_reason')} {run.get('error')!r:.600}"
                svn = run["svn"] or {}
                path = str(svn.get("path") or "")
                assert path.startswith(home), f"工作副本不在这个账号的 home 下: {svn!r:.300}"
                paths.append(path)
                others = {f"{s}.txt" for _, s in jobs} - {f"{secret}.txt"}
                assert f"{secret}.txt" in svn.get("uncommitted", []), f"没列出自己没提交的文件: {svn!r:.400}"
                assert not others & set(svn.get("uncommitted", [])), f"看到了另一名员工的改动: {svn!r:.400}"
            assert len(set(paths)) == 2, f"两名员工落进了同一份副本: {paths}"
        finally:
            for path in paths:
                root_sh(f"rm -rf {shlex.quote(path)}")
            delete_operator(cp, emp_b["username"])
