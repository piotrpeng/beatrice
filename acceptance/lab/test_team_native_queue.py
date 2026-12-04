"""Team · 原生聊天排队：W-1172 排队消息取回、停止首轮后重发只跑一轮 [双][假模型]。"""

from __future__ import annotations

import pytest

from lab import Cp, Node, acc_name, fake
from test_team_chat import new_chat, send
from test_team_employees import new_employee, space_with_employees
from test_team_native_conversation import assistant_text, replay, wait_finished
from test_team_tools import ENGINES, must, team


@pytest.mark.case("W-1172")
@pytest.mark.slow(600)
@pytest.mark.parametrize("engine", ENGINES)
def test_queued_draft_taken_back_then_resent_runs_once(cp: Cp, me: Node, engine: str) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, engine=engine, access="space")
        cid = new_chat(me, sid, emp)["id"]
        first = send(me, cid, fake({"bash": "sleep 60"}, {"text": "OK"}))
        token = acc_name("resend")
        draft = fake({"text": token})
        queued = send(me, cid, draft)
        assert queued["queued"] is True
        # 编辑排队消息：服务端把它取回，队列清空
        taken = must(team("DELETE", f"/chats/{cid}/queued?run_id={queued['run_id']}", me), "取回排队")["cancelled"]
        assert [o["content"] for o in taken] == [draft]
        assert must(team("GET", f"/chats/{cid}/pending", me), "读排队")["queued"] == []
        # 停止首轮，再把草稿重发一次
        assert must(team("POST", f"/runs/{first['run_id']}/cancel", me), "停止首轮")["status"] == "cancelled"
        resent = send(me, cid, draft)
        wait_finished(me, cid, resent["run_id"])
        rows, _ = replay(me, cid)
        started = {r["run_id"] for r in rows if r["event"].get("type") == "team_run_started"}
        assert started == {first["run_id"], resent["run_id"]}, "恢复草稿造成多余运行或排队那条被跑了"
        assert queued["run_id"] not in started
        assert token in assistant_text(rows, resent["run_id"], engine)
