#!/usr/bin/env python3
"""清掉用例留在 lab 上的 acc- 数据：用例自己的收尾没走完时的兜底。

lab 用例开跑前、跑完后各扫一次（conftest 里，ACC_SWEEP=1 时）；跑完后还扫出东西，
说明有用例没收拾干净，整轮判红。也可以手动跑：python sweep.py。
桌面用例长期共用的项目不动（FIXTURES）。
"""

from __future__ import annotations

import subprocess
import sys

from lab import CP_URL, SSHD_CONTAINER, Cp, Node, delete_operator, http

#: 桌面用例长期共用的 AWB 项目、SSH 项目（远端目录名），及 SSH 项目在 Server 上的 scratch 工作区。
FIXTURES = {"acc-desktop", "acc-desktop-ssh", "ssh-sshwalk-target-home-sshtest-acc-desktop-ssh"}
#: 用例在容器里留文件的目录（按 acc- 前缀删）。
CONTAINER_DIRS = {SSHD_CONTAINER: ["/home/sshtest", "/tmp"], "kwork-node-a": ["/tmp"], "kwork-node-b": ["/tmp"]}


def _acc(name: str) -> bool:
    return (name.startswith("acc-") or "-acc-" in name) and name not in FIXTURES


def _container_leftovers(container: str, dirs: list[str]) -> list[str]:
    keep = " ".join(f"! -name {f}" for f in sorted(FIXTURES))
    find = f"find {' '.join(dirs)} -mindepth 1 -maxdepth 1 -name 'acc-*' {keep}"
    p = subprocess.run(
        ["docker", "exec", "-u", "root", container, "sh", "-c", f"{find} -print -exec rm -rf {{}} +"],
        capture_output=True,
        text=True,
    )
    return [f"{container}:{line}" for line in p.stdout.split()]


def sweep(cp: Cp, me: Node) -> list[str]:
    """删掉所有 acc- 遗留，返回删了什么。"""
    removed: list[str] = []
    ops = cp.must("admin_operator_list")
    for op in ops.get("operators", ops) if isinstance(ops, dict) else ops:
        name = str(op.get("username") or op.get("name") or "")
        if name.startswith("acc_tmp_"):
            delete_operator(cp, name)
            removed.append(f"临时账号 {name}")
    for host in me.must("ssh_host_list").get("hosts", []):
        if _acc(host["id"]):
            me.rpc("ssh_host_remove", {"id": host["id"]})
            removed.append(f"SSH 主机 {host['id']}")
            continue
        for proj in host.get("projects") or []:
            if _acc(str(proj.get("dir", "")).rstrip("/").rsplit("/", 1)[-1]):
                me.rpc("ssh_project_remove", {"host": host["id"], "dir": proj["dir"]})
                removed.append(f"SSH 项目 {host['id']}:{proj['dir']}")
    ws = me.must("workspace_list")
    for w in ws.get("workspaces", ws) if isinstance(ws, dict) else ws:
        if _acc(w["name"]):
            me.rpc("workspace_delete", {"name": w["name"], "confirm_name": w["name"]})
            removed.append(f"工作区 {w['name']}")
    for node in cp.must("admin_node_list")["nodes"]:
        if (_acc(node["id"]) or _acc(str(node.get("name") or ""))) and node.get("status") != "online" and not node.get("users_count"):
            cp.must("admin_node_update", {"node_id": node["id"], "status": "disabled"})
            cp.must("admin_node_delete", {"node_id": node["id"]})
            removed.append(f"节点 {node['id']}")
    # Team：用例建的 acc- 团队空间（删空间会归档其数字员工、停用 AI 账号），再删掉这些 AI 账号本身
    spaces = http("GET", f"{CP_URL}/team/v1/spaces", token=me.token)
    for space in (spaces.result or []) if spaces.status == 200 else []:
        if _acc(str(space.get("slug") or "")) or _acc(str(space.get("name") or "")):
            r = http("DELETE", f"{CP_URL}/team/v1/spaces/{space['id']}", token=me.token)
            if r.status == 200:
                removed.append(f"团队空间 {space.get('slug')}")
    for op in ops.get("operators", ops) if isinstance(ops, dict) else ops:
        name = str(op.get("username") or op.get("name") or "")
        if op.get("kind") == "ai" and "-acc-" in f"-{name}-":
            delete_operator(cp, name)
            removed.append(f"数字员工账号 {name}")
    for container, dirs in CONTAINER_DIRS.items():
        removed += _container_leftovers(container, dirs)
    return removed


if __name__ == "__main__":
    cp = Cp()
    gone = sweep(cp, cp.login())
    print("\n".join(gone) or "没有遗留")
    sys.exit(0)
