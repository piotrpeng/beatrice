"""团队运行在真 MySQL 上的并发：SQLite 没有 REPEATABLE READ 快照，也不渲染 FOR UPDATE，测不出这些。"""

from __future__ import annotations

import os
import threading

import pytest

from awb_cp.control_store import ControlStore
from awb_cp.team import issues, models as tm
from awb_common.db import MysqlConfig
from team_harness import TeamHarness
from test_mysql_1_1_to_1_2_migration import _temporary_database
from test_mysql_util import mysql_from_env, unique_db_name
from test_team_runs import enqueue, setup
from test_team_triggers import Env


def _mysql_harness(name: str) -> TeamHarness:
    base = mysql_from_env()
    config = MysqlConfig.from_parts(
        host=base.host, port=base.port, user="root",
        password=os.environ.get("MYSQL_ROOT_PASSWORD", "awbroot"),
        database=unique_db_name(name), create_database=True,
    )
    return TeamHarness(store=ControlStore(config))


def test_two_concurrent_retries_of_one_run_start_only_one_new_run() -> None:
    """两个人同时点「重试」：两个事务都先读过别的行（快照已建），后到的那个也要看到先到的刚起的新运行。"""
    h = _mysql_harness("kwork_team_retry_race")
    x = setup(h)
    first = enqueue(h, x)["run_id"]
    with h.ctx.session() as s:
        s.get(tm.TeamRun, first).status = "failed"
    both_read = threading.Barrier(2, timeout=30)
    results: list[dict] = []
    errors: list[BaseException] = []

    def retry(actor: dict) -> None:
        try:
            with h.ctx.session() as s:
                run = s.get(tm.TeamRun, first)
                s.get(tm.TeamEmployee, x.emp)  # 普通读：REPEATABLE READ 的快照从这里定下
                both_read.wait()
                results.append(x.runs.retry_run(s, run, actor_type="member", actor_id=actor["id"],
                                                originator_user_id=actor["id"], fresh=False))
        except BaseException as exc:  # noqa: BLE001 - 交给主线程断言
            errors.append(exc)

    threads = [threading.Thread(target=retry, args=(u,)) for u in (x.alice, x.bob)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(60)
    assert not errors, errors
    with h.ctx.session() as s:
        retries = s.query(tm.TeamRun).filter(tm.TeamRun.rerun_of_run_id == first).count()
    assert retries == 1, results
    assert sorted(r["reason"] for r in results) == ["already_retried", "queued"]
    assert len({r["run_id"] for r in results}) == 1


def test_child_stage_wakeup_uses_current_progress_when_adding_and_closing_overlap() -> None:
    h = _mysql_harness("kwork_child_stage_race")
    e = Env(h)
    parent = e.issue(assignee_type="employee", assignee_id=e.employee())
    parent_id = parent["id"]
    first = e.issue(parent_id=parent_id, stage=1)
    second = e.issue(parent_id=parent_id, stage=2, status="backlog")
    e.cancel_all(parent_id)
    e.patch(first["id"], status="done")
    e.cancel_all(parent_id)

    def wakeups() -> list[str]:
        return [r.context_json["fingerprint"] for r in e.runs_of(parent_id, trigger_source="child_done")]

    with h.ctx.session() as adding:
        # 新建请求的权限预读建立了早于阶段 2 完成的 MySQL 快照。
        adding.get(tm.TeamSpace, e.space)
        e.patch(second["id"], status="done")
        third = issues.create_issue(adding, h.ctx, space_id=e.space, actor_type="member", actor_id=e.alice["id"],
                                    allow_duplicate=True, fields={"title": "Phase 3", "parent_id": parent_id,
                                                                  "stage": 3, "status": "backlog"})
        third_id = third.id
    assert wakeups() == ["stage:1", "all"]
    e.cancel_all(parent_id)

    # 反向交错：关闭请求先读到还没有下一阶段，新建请求先提交。
    with h.ctx.session() as closing:
        closing.get(tm.TeamIssue, third_id)
        fourth = e.issue(parent_id=parent_id, stage=4, status="backlog")
        issues.update_issue(closing, h.ctx, third_id, actor_type="member", actor_id=e.alice["id"],
                            fields={"status": "done"})
    assert wakeups() == ["stage:1", "all", "stage:3"]
    e.cancel_all(parent_id)
    e.patch(fourth["id"], status="done")
    assert wakeups() == ["stage:1", "all", "stage:3", "all"]


@pytest.fixture
def chat_history_harness():
    with _temporary_database("awb_chat_history_sort") as config:
        h = TeamHarness(store=ControlStore(config))
        try:
            yield h
        finally:
            h.store.engine.dispose()


def test_chat_dispatch_and_employee_history_with_large_run_context(chat_history_harness: TeamHarness) -> None:
    from test_team_chat import api, new_chat, node, poll, setup as chat_setup

    h = chat_history_harness
    x = chat_setup(h)
    chat = new_chat(h, x)
    path = f"/v1/chats/{chat['id']}/messages"
    first = api(h, "POST", path, x.alice, {"content": "hello"})["run_id"]
    poll(h)
    node(h, f"runs/{first}/start", {"work_dir": "/w"})
    node(h, f"runs/{first}/complete", {"output": "done", "session_id": "original", "work_dir": "/w"})
    with h.ctx.session() as session:
        run = session.get(tm.TeamRun, first)
        run.context_json = {**run.context_json, "large_history": "x" * (512 * 1024)}
    second = api(h, "POST", path, x.alice, {"content": "continue"})["run_id"]
    other_chat = new_chat(h, x)
    third = api(h, "POST", f"/v1/chats/{other_chat['id']}/messages", x.alice, {"content": "hello"})["run_id"]
    dispatched = {command["run"]["run_id"]: command["run"] for command in poll(h)}
    assert set(dispatched) == {second, third}
    payload = dispatched[second]
    assert payload["resume"]["session_id"] == "original"

    def node_handler(node_id, method, params):
        if method == "user_workspace_list":
            return {"workspaces": [{"exists": True, "name": "work", "path": "/w"},
                                   {"exists": True, "name": "task", "path": "/task"}]}
        return h.default_node_handler(node_id, method, params)

    h.node_handler = node_handler
    workspace = api(h, "POST", f"/v1/employees/{x.emp}/workspace-access", x.alice, {"run_id": first})
    # 私聊运行的目录不向员工工位暴露。
    assert workspace["focus"] is None
    rows = api(h, "GET", f"/v1/spaces/tsp/runs?employee_id={x.emp}&include_chats=true", x.alice)
    assert [row["id"] for row in rows] == [third, second, first]
    response = h.client.post("/team/node/v1/tool", headers=h.default_node["headers"], json={
        "token": payload["run_token"], "name": "employee_runs", "args": {"employee_id": x.emp},
    })
    assert response.status_code == 200, response.text
    assert [row["id"] for row in response.json()["result"]["runs"]] == [second, first]

    # 普通运行携带同样大小的上下文时，工位仍能定位到对应目录。
    with h.ctx.session() as session:
        chat_run = session.get(tm.TeamRun, first)
        session.add(tm.TeamRun(id="regular", space_id=chat_run.space_id, employee_id=x.emp,
                               kind="issue", status="completed", work_dir="/task", engine=chat_run.engine,
                               created_at=chat_run.created_at, context_json=chat_run.context_json))
    workspace = api(h, "POST", f"/v1/employees/{x.emp}/workspace-access", x.alice, {"run_id": "regular"})
    assert workspace["focus"] == {"workspace": "task", "path": ""}
