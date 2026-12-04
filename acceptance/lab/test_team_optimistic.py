"""Team · 第四轮「点了立刻变」的服务端部分：W-770 重试运行不重复起新运行；W-1065 fresh 不是布尔值时拒绝，全新会话的重试挂在原运行的重试链上。只经控制面 /team/v1 对外接口。

重试出来的运行会被 lab 节点领走真跑；断言完立刻停掉。
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor

import pytest

from lab import Cp, Node
from test_team_employees import must, new_employee, space_with_employees, team
from test_team_triggers import UNFINISHED, new_issue, runs, stop_all


@pytest.mark.case("W-770")
def test_double_retry_of_one_run_starts_only_one_new_run(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")["id"]
        iid = new_issue(me, sid, assignee_type="employee", assignee_id=emp)["id"]
        try:
            first = runs(me, iid)[0]["id"]
            must(team("POST", f"/runs/{first}/cancel", me), "停止运行")
            with ThreadPoolExecutor(2) as pool:  # 两下几乎同时点「重试」
                a, b = pool.map(lambda _: must(team("POST", f"/runs/{first}/retry", me), "重试运行"), range(2))
            assert a["run_id"] == b["run_id"], f"同一条运行被重试出两个新运行: {a} {b}"
            assert [r["id"] for r in runs(me, iid) if r.get("rerun_of_run_id") == first] == [a["run_id"]]
            # 这次重试被停掉以后，同一条运行可以再重试一次
            must(team("POST", f"/runs/{a['run_id']}/cancel", me), "停止重试出的运行")
            c = must(team("POST", f"/runs/{first}/retry", me), "再重试")
            assert c["run_id"] != a["run_id"]
        finally:
            stop_all(me, iid)


@pytest.mark.case("W-1065")
def test_retry_rejects_bad_fresh_and_fresh_retry_is_linked_to_its_run(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")["id"]
        iid = new_issue(me, sid, assignee_type="employee", assignee_id=emp)["id"]
        try:
            first = runs(me, iid)[0]["id"]
            must(team("POST", f"/runs/{first}/cancel", me), "停止运行")
            r = team("POST", f"/runs/{first}/retry", me, {"fresh": "yes"})
            assert r.status == 400 and r.code == "invalid_request", f"fresh 不是布尔值却收下了: {r.status} {r.body!r:.200}"
            assert not [x for x in runs(me, iid) if x.get("rerun_of_run_id") == first]
            fresh = must(team("POST", f"/runs/{first}/retry", me, {"fresh": True}), "全新会话重试")
            assert [x["id"] for x in runs(me, iid) if x.get("rerun_of_run_id") == first] == [fresh["run_id"]]
            must(team("POST", f"/runs/{fresh['run_id']}/cancel", me), "停止全新会话的重试")
            kept = must(team("POST", f"/runs/{first}/retry", me, {"fresh": False}), "接着原会话重试")
            assert kept["run_id"] != fresh["run_id"]
        finally:
            stop_all(me, iid)
