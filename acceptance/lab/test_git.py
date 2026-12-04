"""Git 与 worktree:G-01 ~ G-08。"""

from __future__ import annotations

import pytest

from lab import Node, acc_name

_INIT_REPO = (
    "git init -q -b main && git config user.email acc@example.com && "
    "git config user.name acc && echo one > f1.txt && git add -A && git commit -q -m init"
)


@pytest.fixture
def git_workspace(me: Node, workspace: str) -> str:
    """带一个已提交仓库的临时工作区。"""
    r = me.must("workspace_exec", {"workspace": workspace, "cmd": _INIT_REPO})
    assert r["exitCode"] == 0, f"仓库初始化应成功: {r}"
    return workspace


@pytest.mark.case("G-06")
def test_worktree_on_ssh_project_errors_explicitly(me: Node) -> None:
    host_id = "sshwalk-target"
    hosts = me.must("ssh_host_list", {})["hosts"]
    if not any(h["id"] == host_id for h in hosts):
        pytest.skip(f"平台未登记 SSH 靶机主机 {host_id!r}")

    project_dir = "/home/sshtest"
    project_name = acc_name("g06")
    me.must("ssh_project_add", {"host": host_id, "dir": project_dir, "name": project_name})
    try:
        r_detect = me.rpc("worktree_detect", {"workspace": project_name})
        assert not r_detect.ok, f"SSH 项目上探测 worktree 应明确报错: {r_detect.status} {r_detect.body!r:.300}"

        r_create = me.rpc("worktree_create", {"workspace": project_name, "name": "x"})
        assert not r_create.ok, f"SSH 项目上建 worktree 应明确报错: {r_create.status} {r_create.body!r:.300}"
    finally:
        me.rpc("ssh_project_remove", {"host": host_id, "dir": project_dir})
