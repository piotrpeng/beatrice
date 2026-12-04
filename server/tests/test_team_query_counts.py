"""列表接口的 SQL 条数不随行数增长：运行列表、任务运行历史、任务用量、小队成员状态（逐行取员工 / 角色 / 任务曾是 N+1）。"""

from __future__ import annotations

from sqlalchemy import event

from test_team_squads import Env


def _sql_count(e: Env, path: str, user: dict | None = None) -> int:
    hits = []
    listener = lambda *a, **k: hits.append(1)  # noqa: E731
    event.listen(e.h.store.engine, "before_cursor_execute", listener)
    try:
        e.call("GET", path, user)
    finally:
        event.remove(e.h.store.engine, "before_cursor_execute", listener)
    return len(hits)


def _counts(employees: int) -> dict[str, int]:
    e = Env()
    emps = [e.employee(name=f"E{i}") for i in range(employees)]
    issue = e.issue(title="Busy")["id"]
    for emp in emps:
        e.run(emp, issue, status="completed")
        e.run(emp, e.issue(title=f"w-{emp}")["id"])
    squad = e.squad(emps[0])["id"]
    for emp in emps[1:]:
        e.call("POST", f"/squads/{squad}/members", json={"member_type": "employee", "member_id": emp})
    return {
        "space_runs": _sql_count(e, f"/spaces/{e.space}/runs?limit=500", e.carol),
        "issue_runs": _sql_count(e, f"/issues/{issue}/runs"),
        "issue_usage": _sql_count(e, f"/issues/{issue}/usage"),
        "squad_status": _sql_count(e, f"/squads/{squad}/members/status", e.carol),
    }


def test_list_endpoints_sql_count_does_not_grow_with_rows() -> None:
    assert _counts(3) == _counts(12)
