"""Team · 数字员工的引擎 daemon：W-1062（[双]：Claude、Codex 各跑）。

新员工的 daemon 由它的第一条运行拉起；这条运行结束时，同一员工另一条还在跑的运行不能跟着断。
只经控制面 /team/v1 建团队空间、数字员工、任务，读运行列表。
"""

from __future__ import annotations

import time
from typing import Any

import pytest

from lab import HAND_IN, TEAM_FAKE_PRELUDE, Cp, Node, fake
from test_team_employees import new_employee, space_with_employees
from test_team_tools import ENGINES, RUN_TIMEOUT, TERMINAL, new_issue, runs

@pytest.mark.case("W-1062")
@pytest.mark.parametrize("engine", ENGINES)
def test_first_run_ending_does_not_kill_the_other_run(cp: Cp, me: Node, engine: str) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, engine=engine, access="space", max_concurrent=2,
                           instructions=TEAM_FAKE_PRELUDE)

        def head(issue: str) -> dict[str, Any]:
            return (runs(me, issue) or [{}])[0]

        first = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"],
                          description=fake(dict(HAND_IN, sleep=10), {"text": "OK"}))["id"]
        deadline = time.time() + RUN_TIMEOUT
        while head(first).get("status") not in ("running", *TERMINAL) and time.time() < deadline:
            time.sleep(1)
        assert head(first).get("status") == "running", f"第一条没开跑: {head(first)!r:.300}"
        second = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"],
                           description=fake(dict(HAND_IN, sleep=90), {"text": "DONE"}))["id"]

        overlapped = False
        while time.time() < deadline:
            a, b = head(first), head(second)
            if a.get("status") in TERMINAL:
                overlapped = b.get("status") == "running"
                break
            time.sleep(1)
        assert overlapped, f"第一条结束时第二条不在跑，没测到重叠: {head(first).get('status')} / {head(second)!r:.300}"

        while time.time() < deadline + 300 and head(second).get("status") not in TERMINAL:
            time.sleep(2)
        got = runs(me, second)
        assert [(r["status"], r.get("failure_reason")) for r in got] == [("completed", None)], \
            f"第二条被连带断开或重试过: {[(r['status'], r.get('failure_reason'), r.get('error')) for r in got]!r:.600}"
