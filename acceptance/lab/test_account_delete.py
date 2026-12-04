"""删号：A-05。"""

from __future__ import annotations

import shutil
import subprocess

import pytest

from lab import Cp, acc_name


@pytest.mark.case("A-05")
def test_delete_account_removes_it_from_node(cp: Cp, tmp_account) -> None:
    if shutil.which("docker") is None:
        pytest.skip("需要 docker exec 进节点容器核对，只在测试机上跑")
    acct = tmp_account()
    node = acct.login()
    ws = acc_name("ws")
    node.must("workspace_create", {"name": ws})
    node.must("fs_write", {"workspace": ws, "path": "a.txt", "content": "acc"})

    # 只调删号，不先调「清理节点数据」：删号本身就要把节点上的东西删干净。
    cp.must("admin_operator_delete", {"name": acct.username})

    def on_node(script: str) -> str:
        p = subprocess.run(["docker", "exec", "kwork-node-a", "sh", "-c", script], capture_output=True, text=True)
        return p.stdout.strip()

    assert on_node(f"id -u awb_{acct.username} 2>/dev/null || echo gone") == "gone", "删号后节点上的 Linux 用户还在"
    assert on_node(f"[ -e /data/operators/{acct.username} ] && echo left || echo gone") == "gone", "删号后节点上的个人目录还在"
