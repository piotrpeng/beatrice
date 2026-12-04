"""Team · 节点放行闸：W-1060（[双]：Claude、Codex 各跑）。

一次派给同一个数字员工 10 条轻任务：lab 的节点容器只有 4G，按可用内存放行一次放不满 10 条，
多出来的留在排队里、排队原因 node_busy；等前面的让出来再接着放，最后都跑完。
引擎进程还是真的（占内存的就是它），只有模型回话是假的：每条拖 30 秒再回 OK，好让它们互相挤住。
只经控制面 /team/v1 建团队空间、数字员工、任务，读运行列表。
"""

from __future__ import annotations

import time
from typing import Any

import pytest

from lab import TEAM_FAKE_PRELUDE, Cp, Node, fake
from test_team_employees import new_employee, space_with_employees
from test_team_tools import ENGINES, RUN_TIMEOUT, TERMINAL, new_issue, runs

TASK = fake({"sleep": 30, "text": "OK"})
COUNT = 10


@pytest.mark.case("W-1060")
@pytest.mark.parametrize("engine", ENGINES)
def test_burst_is_admitted_by_node_memory_and_all_finish(cp: Cp, me: Node, engine: str) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, engine=engine, access="space", max_concurrent=50,
                           instructions=TEAM_FAKE_PRELUDE)
        issues = [new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], description=TASK)["id"]
                  for _ in range(COUNT)]

        busy_seen, latest = False, {}
        deadline = time.time() + RUN_TIMEOUT + 300
        while time.time() < deadline:
            latest: dict[str, dict[str, Any]] = {i: (runs(me, i) or [{}])[0] for i in issues}
            busy_seen |= any(r.get("status") == "queued" and r.get("wait_reason") == "node_busy" for r in latest.values())
            if all(r.get("status") in TERMINAL for r in latest.values()):
                break
            time.sleep(1)
        assert busy_seen, f"10 条一起开跑了，没有一条因节点繁忙排队: {[r.get('status') for r in latest.values()]}"
        bad = {i: (r.get("status"), r.get("failure_reason"), r.get("error")) for i, r in latest.items()
               if r.get("status") != "completed"}
        assert not bad, f"有运行没跑完（排队后没接着放？）: {bad!r:.600}"
