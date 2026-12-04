"""SSH 主机与项目：S-07 登记的主机出现在列表里；S-08 新建 SSH 项目后，文件面板和 @ 候选列的都是远端项目目录。

复用 test_ssh.py 的 ssh_host / ssh_upload_enabled 夹具（它们登记靶机、用完删除）。
"""

from __future__ import annotations

import pytest

from lab import Node, acc_name
from test_ssh import TARGET_USER, ssh_host, ssh_upload_enabled

# 夹具按参数名注入；这里引用一次，免得 pyflakes 把参数当成重定义。
_FIXTURES = (ssh_host, ssh_upload_enabled)


@pytest.mark.case("S-07")
def test_ssh_host_list_returns_registered_host(me: Node, ssh_host: str) -> None:
    from test_ssh import TARGET_HOST

    hosts = me.must("ssh_host_list")["hosts"]
    got = next((h for h in hosts if h.get("id") == ssh_host), None)
    assert got is not None, f"ssh_host_list 里没有刚登记的 {ssh_host}：{[h.get('id') for h in hosts]}"
    assert got.get("host") == TARGET_HOST, got
    assert got.get("user") == TARGET_USER, got
    assert int(got.get("port") or 0) == 22, got


def _check_project_lists_remote_file(me: Node, ssh_host: str, prefix: str) -> None:
    name = acc_name(prefix)
    seed = f"{name}-seed.txt"
    remote_dir = f"/home/{TARGET_USER}"
    remote_path = f"{remote_dir}/{seed}"
    me.must("ssh_fs_write", {"host": ssh_host, "path": remote_path, "content": "ssh seed\n"})
    me.must("ssh_project_add", {"host": ssh_host, "dir": remote_dir, "name": name})
    try:
        hosts = me.must("ssh_host_list")["hosts"]
        host = next(h for h in hosts if h.get("id") == ssh_host)
        assert any(p.get("name") == name for p in host.get("projects") or []), f"主机上没有项目 {name}：{host.get('projects')!r:.300}"

        # 文件面板走 ssh_fs_list，@ 面板走 ssh_fs_tree：两处列的都得是远端项目目录，不是 Server 上的 scratch 工作区
        listed = me.must("ssh_fs_list", {"host": ssh_host, "path": remote_dir})
        names = [e.get("name") for e in listed.get("entries") or listed.get("items") or []]
        assert seed in names, f"SSH 项目的文件列表里应有远端的 {seed}，实际：{names[:20]}"
        tree = me.must("ssh_fs_tree", {"host": ssh_host, "path": remote_dir, "max_depth": 1})
        rels = [i.get("relPath") or i.get("name") for i in tree.get("items") or tree.get("entries") or []]
        assert seed in rels, f"SSH 项目的 @ 文件候选里应有远端的 {seed}，实际：{rels[:20]}"
    finally:
        me.must("ssh_project_remove", {"host": ssh_host, "dir": remote_dir})
        me.must("ssh_fs_delete", {"host": ssh_host, "path": remote_path})


@pytest.mark.case("S-08")
def test_ssh_project_add_lists_remote_files(me: Node, ssh_host: str, ssh_upload_enabled: None) -> None:
    _check_project_lists_remote_file(me, ssh_host, "d04")
