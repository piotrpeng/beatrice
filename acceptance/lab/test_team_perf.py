"""Team · 性能（服务端）：W-960、W-962、W-963。只经控制面 /team/v1 对外接口。

W-960 让数字员工在节点上跑完一次（[双]，模型回话是假的）；W-962、W-963 用临时号 / acc- 空间，不起运行。
"""

from __future__ import annotations

import pytest

from lab import CP_URL, Cp, Node, http
from test_team_employees import add_member, must, team
from test_team_issues import new_issue
from test_team_spaces import listen, new_space
from test_team_usage import finished_run


@pytest.mark.case("W-960")
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_run_messages_arrive_one_event_per_message(cp: Cp, me: Node, engine: str) -> None:
    # 一条工具调用加一句文字，消息不止一条，才测得出「每条一个事件」
    with listen(me) as tap, finished_run(cp, me, engine, script=({"bash": "echo acc-w960"}, {"text": "OK"})) as (sid, _emp, issue_id, run):
        got = must(team("GET", f"/runs/{run['id']}/messages", me), "读运行消息")
        assert got, "跑完的运行没有消息"
        tap.wait(lambda e: e["type"] == "run:message" and e["payload"].get("run_id") == run["id"], "run:message")
        evs = [e for e in tap.settle(2.0) if e["payload"].get("run_id") == run["id"]]
        assert not [e for e in evs if e["type"] == "run:messages"], "不该有合批的 run:messages 事件"
        pushed = [e["payload"] for e in evs if e["type"] == "run:message"]
        assert all(p["issue_id"] == issue_id and "output_truncated" in p for p in pushed)
        assert [p["seq"] for p in pushed] == sorted({p["seq"] for p in pushed}) == [m["seq"] for m in got], \
            "事件里的消息和接口读到的不一致"
        for p, m in zip(pushed, got):
            assert (p["type"], p["content"], p["tool"], p["call_id"], p["output"], p["output_truncated"]) == \
                (m["type"], m["content"], m["tool"], m["call_id"], m["output"], m["output_truncated"])


@pytest.mark.case("W-962")
def test_unread_summary_matches_per_space_unread_count(me: Node, tmp_account) -> None:
    acct = tmp_account()
    other = acct.login()
    with new_space(me) as a, new_space(me) as b:
        for space in (a, b):
            add_member(me, space["id"], acct.user_id)
        for n in range(3):
            new_issue(me, a["id"], title=f"acc-a{n}", assignee_type="member", assignee_id=acct.user_id)
        new_issue(me, b["id"], title="acc-b", assignee_type="member", assignee_id=acct.user_id)
        summary = must(team("GET", "/inbox/unread-summary", other), "未读汇总")
        assert (summary.get(a["id"]), summary.get(b["id"])) == (3, 1)
        for space in (a, b):
            count = must(team("GET", f"/spaces/{space['id']}/inbox/unread-count", other), "未读数")["count"]
            assert count == summary[space["id"]]
        item = next(i for i in must(team("GET", f"/spaces/{b['id']}/inbox", other), "列收件箱")["items"])
        must(team("POST", f"/inbox/{item['id']}/read", other), "标已读")
        summary = must(team("GET", "/inbox/unread-summary", other), "未读汇总")
        assert summary.get(a["id"]) == 3 and b["id"] not in summary, "读完的空间不该再出现在汇总里"


@pytest.mark.case("W-963")
def test_reconnect_replays_nothing_and_event_poll_is_gone(me: Node, tmp_account) -> None:
    acct = tmp_account()
    other = acct.login()
    with new_space(me) as space:
        sid = space["id"]
        add_member(me, sid, acct.user_id)

        def rename(text: str) -> None:
            must(team("PATCH", f"/spaces/{sid}", me, {"description": text}), "改团队空间描述")

        def described(text: str):
            return lambda e: e["type"] == "space:updated" and e["payload"]["space"]["description"] == text

        with listen(other) as first:
            rename("acc-online")
            first.wait(described("acc-online"), "在线时的 space:updated")
        rename("acc-while-offline")  # 断线期间发生的事件
        with listen(other) as second:  # 重连：只有新连接之后的事件，之前的一条也不补发
            assert not [e for e in second.settle(2.0) if e["type"] == "space:updated"], "重连后补发了旧事件"
            rename("acc-after-reconnect")
            got = second.wait(described("acc-after-reconnect"), "重连后的 space:updated")
            assert [e["payload"]["space"]["description"] for e in got] == ["acc-after-reconnect"]
        # 事件表和按序号补漏的接口都没了
        assert http("GET", f"{CP_URL}/team/v1/events/poll?after=0", token=other.token).status in (404, 405)
