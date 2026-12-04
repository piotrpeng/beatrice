"""账号跨节点迁移的数据完整性：C-17 ~ C-19（C-12 基本迁移在 test_admin.py）。

只经 CP 的管理端 `/rpc` 与节点的对外 `/rpc` 驱动，不 import 产品代码。
"""

from __future__ import annotations

import time
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo
from typing import Iterator

import pytest

from lab import Cp, Node, acc_name

_TARGET = "node_b"


def _start(cp: Cp, username: str) -> str:
    plan = cp.must("admin_operator_migration_plan", {"name": username, "home_node_id": _TARGET})
    if plan.get("blockers"):
        pytest.skip(f"迁移前置条件不满足，环境限制：{plan['blockers']}")
    return cp.must("admin_operator_migrate", {"name": username, "home_node_id": _TARGET})["migration"]["id"]


def _wait(cp: Cp, migration_id: str, timeout: float = 300) -> dict:
    deadline = time.time() + timeout
    while True:
        migration = cp.must("admin_operator_migration_status", {"migration_id": migration_id})["migration"]
        if migration["state"] in {"succeeded", "failed"} or time.time() > deadline:
            return migration
        time.sleep(2)


@pytest.fixture
def migrated_cleanup(cp: Cp) -> Iterator[list[tuple[str, str]]]:
    """迁移成功的账号收尾时清掉源节点上保留的那份数据。"""
    done: list[tuple[str, str]] = []
    yield done
    for username, migration_id in done:
        cp.must("admin_operator_migrate_cleanup_source", {"name": username, "migration_id": migration_id})


def _migrate(cp: Cp, username: str, cleanup: list[tuple[str, str]]) -> None:
    migration_id = _start(cp, username)
    migration = _wait(cp, migration_id)
    assert migration["state"] == "succeeded", migration
    cleanup.append((username, migration_id))


@pytest.mark.case("C-17")
@pytest.mark.weekly
def test_migration_keeps_symlinks_exec_bits_and_clean_git(cp: Cp, tmp_account, migrated_cleanup) -> None:
    acct = tmp_account("node_a")
    node = acct.login()
    ws = acc_name("ws")
    node.must("workspace_create", {"name": ws})
    setup = (
        "mkdir -p .venv/bin && ln -s /usr/bin/python3 .venv/bin/python && "
        "printf '#!/bin/sh\\necho acc-exec-ok\\n' > run.sh && chmod 755 run.sh && "
        "git init -q -b main && git config user.email acc@example.com && git config user.name acc && "
        "git add -A && git commit -q -m init && git status --porcelain"
    )
    r = node.must("workspace_exec", {"workspace": ws, "cmd": setup})
    assert r["exitCode"] == 0 and r["stdout"].strip() == "", r

    _migrate(cp, acct.username, migrated_cleanup)

    moved = acct.login()
    assert moved.login["node"]["id"] == _TARGET
    check = "readlink .venv/bin/python && ./run.sh && git status --porcelain"
    r = moved.must("workspace_exec", {"workspace": ws, "cmd": check})
    assert r["exitCode"] == 0, r
    assert r["stdout"].splitlines() == ["/usr/bin/python3", "acc-exec-ok"], r


@pytest.mark.case("C-18")
@pytest.mark.weekly
def test_migration_keeps_codex_smart_subagent_switch(cp: Cp, tmp_account, migrated_cleanup) -> None:
    acct = tmp_account("node_a")
    node = acct.login()
    node.must("subagent_settings_set", {"codexSmartSubagentRouting": True})
    assert node.must("subagent_settings_get")["codexSmartSubagentRouting"] is True

    _migrate(cp, acct.username, migrated_cleanup)

    moved = acct.login()
    assert moved.login["node"]["id"] == _TARGET
    assert moved.must("subagent_settings_get")["codexSmartSubagentRouting"] is True


@pytest.mark.case("C-19")
@pytest.mark.weekly
def test_writes_during_migration_are_rejected_or_kept(cp: Cp, tmp_account, migrated_cleanup) -> None:
    acct = tmp_account("node_a")
    node: Node = acct.login()
    ws = acc_name("ws")
    node.must("workspace_create", {"name": ws})
    # 撑大一点数据量，让迁移窗口长到够写几次
    r = node.must("workspace_exec", {"workspace": ws, "cmd": "head -c 20000000 /dev/urandom > acc-bulk.bin"})
    assert r["exitCode"] == 0, r

    migration_id = _start(cp, acct.username)
    accepted: list[str] = []
    attempts = 0
    while True:
        state = cp.must("admin_operator_migration_status", {"migration_id": migration_id})["migration"]["state"]
        if state != "running":
            break
        attempts += 1
        name = f"acc-during-{attempts}.txt"
        if node.rpc("fs_write", {"workspace": ws, "path": name, "content": name}, timeout=10).ok:
            accepted.append(name)
        time.sleep(0.2)
    migration = _wait(cp, migration_id)
    assert migration["state"] == "succeeded", migration
    migrated_cleanup.append((acct.username, migration_id))
    assert attempts > 0, "迁移太快，一次写入都没赶上，用例没起作用"

    moved = acct.login()
    assert moved.login["node"]["id"] == _TARGET
    for name in accepted:
        content = moved.must("fs_read", {"workspace": ws, "path": name})
        assert name in (content.get("content") or content.get("text") or str(content)), f"迁移中被接受的写入丢了：{name}"


# C-21 / C-22：大账号的增量同步与进度、预拷贝阶段取消。


@pytest.mark.case("C-21")
@pytest.mark.weekly
def test_large_account_migrates_with_visible_progress(cp: Cp, tmp_account, migrated_cleanup) -> None:
    acct = tmp_account("node_a")
    node = acct.login()
    ws = acc_name("ws")
    node.must("workspace_create", {"name": ws})
    # 512 MB 随机内容（压不小）+ 一堆小文件，迁完逐个对哈希
    setup = (
        "head -c 536870912 /dev/urandom > acc-big.bin && mkdir -p many && "
        "for i in $(seq 1 2000); do echo acc-$i > many/f$i.txt; done && "
        "sha256sum acc-big.bin many/f1.txt many/f2000.txt"
    )
    before = node.must("workspace_exec", {"workspace": ws, "cmd": setup}, timeout=300)
    assert before["exitCode"] == 0, before

    migration_id = _start(cp, acct.username)
    samples: list[dict] = []
    while True:
        migration = cp.must("admin_operator_migration_status", {"migration_id": migration_id})["migration"]
        if migration["state"] != "running":
            break
        if migration["phase"] == "precopy" and migration.get("bytes_total"):
            samples.append(migration)
        time.sleep(0.2)
    assert migration["state"] == "succeeded", migration
    migrated_cleanup.append((acct.username, migration_id))

    assert samples, "预拷贝期间一次进度都没看到"
    total = samples[-1]["bytes_total"]
    assert total >= 536870912, samples[-1]
    done = [s["bytes_done"] for s in samples if s["bytes_total"] == total]
    assert done == sorted(done) and all(0 <= d <= total for d in done), done
    assert samples[-1]["files_total"] >= 2001

    moved = acct.login()
    assert moved.login["node"]["id"] == _TARGET
    after = moved.must("workspace_exec", {"workspace": ws, "cmd": "sha256sum acc-big.bin many/f1.txt many/f2000.txt && ls many | wc -l"})
    assert after["exitCode"] == 0, after
    assert after["stdout"].splitlines()[:3] == before["stdout"].splitlines(), after
    assert after["stdout"].splitlines()[3].strip() == "2000"


@pytest.mark.case("C-22")
@pytest.mark.weekly
def test_cancel_during_precopy_leaves_account_untouched(cp: Cp, tmp_account, migrated_cleanup) -> None:
    acct = tmp_account("node_a")
    node = acct.login()
    ws = acc_name("ws")
    node.must("workspace_create", {"name": ws})
    r = node.must("workspace_exec", {"workspace": ws, "cmd": "head -c 536870912 /dev/urandom > acc-big.bin"}, timeout=300)
    assert r["exitCode"] == 0, r

    migration_id = _start(cp, acct.username)
    cancelled = False
    while not cancelled:
        migration = cp.must("admin_operator_migration_status", {"migration_id": migration_id})["migration"]
        assert migration["state"] == "running", f"还没来得及取消就结束了：{migration}"
        if migration["phase"] == "precopy":
            cp.must("admin_operator_migrate_cancel", {"migration_id": migration_id})
            cancelled = True
        time.sleep(0.05)
    migration = _wait(cp, migration_id)
    assert migration["state"] == "cancelled", migration

    # 账号还在原节点，取消前后都能读写
    same = acct.login()
    assert same.login["node"]["id"] == "node_a"
    same.must("fs_write", {"workspace": ws, "path": "acc-after-cancel.txt", "content": "acc-still-here"})
    r = same.must("workspace_exec", {"workspace": ws, "cmd": "ls -l acc-big.bin | cut -d' ' -f5 && cat acc-after-cancel.txt"})
    assert r["stdout"].split() == ["536870912", "acc-still-here"], r

    # 取消干净：再迁一次照常成功
    _migrate(cp, acct.username, migrated_cleanup)
    assert acct.login().login["node"]["id"] == _TARGET


def _node_tokens(cp: Cp, username: str) -> dict[str, int]:
    """管理端用量总览里，这个账号在各节点上各有多少 token。"""
    usage = cp.must("admin_usage_overview", {"days": 2})
    found: dict[str, int] = {}
    for node in usage.get("per_node") or []:
        for row in node.get("per_operator") or []:
            if row.get("operator") == username:
                found[str(node["node_id"])] = int(row["total_tokens"])
    return found


@pytest.mark.case("C-25")
@pytest.mark.weekly
def test_migration_keeps_usage_history_on_the_source_node(cp: Cp, tmp_account, migrated_cleanup) -> None:
    acct = tmp_account("node_a")
    node = acct.login()
    ws = acc_name("ws")
    node.must("workspace_create", {"name": ws})
    sess = node.must("session_create", {"workspace": ws, "title": acc_name("c25"), "engine": "claude"})
    from metering import metered_turn

    cwd = f"{node.must('whoami')['personal_root']}/workspaces/{ws}"
    original = metered_turn(node, "claude", sess["id"], cwd)
    assert _node_tokens(cp, acct.username) == {"node_a": original}

    migration_id = _start(cp, acct.username)
    migration = _wait(cp, migration_id)
    assert migration["state"] == "succeeded", migration
    migrated_cleanup.append((acct.username, migration_id))

    # 迁移完成后重新登录，后续真实调用只计入新节点。
    moved = acct.login()
    cwd = f"{moved.must('whoami')['personal_root']}/workspaces/{ws}"
    new_usage = metered_turn(moved, "claude", sess["id"], cwd)
    expected = {"node_a": original, "node_b": new_usage}
    assert _node_tokens(cp, acct.username) == expected, "迁移前的用量留在旧节点，迁移后的记在新节点，不能翻倍"

    from lab import CP_URL, http

    def personal_history() -> dict:
        response = http("POST", f"{CP_URL}/me/usage-history", token=moved.token,
                        json_body={"days": 280}, timeout=120)
        assert response.ok, response.body
        result = response.result
        assert result["errors"] == [], result
        assert sum(row["total_tokens"] for row in result["daily_by_engine_model"]) == original + new_usage
        assert set(result) == {"days", "daily_by_engine_model", "errors"}

        now = datetime.now(ZoneInfo("Asia/Shanghai")).date()
        window = {"start_date": (now - timedelta(days=29)).isoformat(), "end_date": now.isoformat()}
        ranking = http("POST", f"{CP_URL}/me/usage-task-ranking", token=moved.token,
                       json_body=window, timeout=120)
        assert ranking.ok, ranking.body
        assert ranking.result["errors"] == [], ranking.result
        tasks = [task for task in ranking.result["tasks"] if task["session_id"] == sess["id"]]
        assert len(tasks) == 1 and tasks[0]["total_tokens"] == original + new_usage
        task_total = http("POST", f"{CP_URL}/me/usage-task-totals", token=moved.token,
                          json_body={**window, "session_ids": [sess["id"]]}, timeout=30)
        assert task_total.ok, task_total.body
        assert task_total.result == {"totals": {sess["id"]: original + new_usage}, "errors": []}
        return {"overview": result, "ranking": ranking.result}

    before_cleanup = personal_history()
    cp.must("admin_operator_migrate_cleanup_source", {"name": acct.username, "migration_id": migration_id})
    assert _node_tokens(cp, acct.username) == expected, "清理源节点数据不能带走旧节点的历史用量"
    assert personal_history() == before_cleanup, "清理源账号后个人历史仍完整"
