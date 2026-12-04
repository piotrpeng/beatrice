"""G-07：Server 在 AWB 工作区里建 worktree（SSH 项目报错见 G-06）。

新建会话选 worktree 时，Server 在工作区的 .kwork-worktrees 下建出独立 checkout 和分支。
"""

from __future__ import annotations

import json

import pytest

from lab import Node, acc_name
from test_git import git_workspace

# 夹具按参数名注入；这里引用一次，免得 pyflakes 把参数当成重定义。
_FIXTURES = (git_workspace,)


@pytest.mark.case("G-07")
def test_worktree_create_makes_checkout_on_its_own_branch(me: Node, git_workspace: str) -> None:
    name = acc_name("d26")
    made = me.must("worktree_create", {"workspace": git_workspace, "name": name})
    try:
        assert made.get("branch") and made.get("path"), f"worktree_create 应回分支名和路径：{made!r}"
        assert f".kwork-worktrees/{name}" in made["path"], made
        r = me.must("workspace_exec", {"workspace": git_workspace, "cmd": f"git -C '{made['path']}' rev-parse --abbrev-ref HEAD"})
        assert r["exitCode"] == 0, r
        assert made["branch"] in json.dumps(r), f"worktree 内的当前分支应是 {made['branch']}：{r!r:.300}"
    finally:
        me.must("worktree_remove", {"workspace": git_workspace, "name": name, "dir": ".kwork-worktrees"})
