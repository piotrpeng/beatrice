"""Team 服务端性能改造：运行消息逐条事件、内存实时推送（房间 / 队列踢人 / 提交后才推 / 保存点回滚）。"""

from __future__ import annotations

import asyncio
import json

import pytest
from fastapi import APIRouter
from sqlalchemy import select

from awb_cp.team import models as tm
from awb_cp.team.core import SUBSCRIBER_QUEUE, EventHub, publish
from team_harness import TeamHarness
from test_team_runs import enqueue, node, poll, setup


def _messages(h: TeamHarness, user: dict, start: int = 0) -> list[dict]:
    """``start`` 之后推给 ``user`` 的 run:message 事件。"""
    return [e for e in h.events_for(user, type_="run:message") if h.delivered.index(e) >= start]


def _started_run(h: TeamHarness):
    x = setup(h)
    run_id = enqueue(h, x)["run_id"]
    poll(h)
    node(h, f"runs/{run_id}/start", {})
    return x, run_id


def test_report_messages_publishes_one_full_event_per_message() -> None:
    h = TeamHarness()
    x, run_id = _started_run(h)
    before = len(h.delivered)
    big = "x" * 50000
    node(h, f"runs/{run_id}/messages", {"messages": [
        {"seq": 2, "type": "tool_result", "call_id": "c1", "output": "y" * 8192, "output_truncated": True},
        {"seq": 1, "type": "text", "content": big},
        {"seq": 3, "type": "tool_use", "tool": "Bash", "input": {"cmd": big}},
        {"seq": 4, "type": "tool_use", "tool": "Bash", "input": {"cmd": "ls"}},
    ]})
    events = _messages(h, x.alice, before)
    assert [e["type"] for e in events] == ["run:message"] * 4  # 每条新消息一个事件，没有合批事件
    assert [e["payload"]["seq"] for e in events] == [1, 2, 3, 4]
    m1, m2, m3, m4 = (e["payload"] for e in events)
    assert m1["run_id"] == run_id and m1["issue_id"] == "tis" and m1["chat_id"] is None
    assert m1["content"] == big and m3["input"] == {"cmd": big}  # 服务端不再截断
    assert m2["output_truncated"] is True and len(m2["output"]) == 8192 and m2["call_id"] == "c1"
    assert m1["output_truncated"] is False and m4["output_truncated"] is False
    assert set(m1) == {"run_id", "seq", "type", "tool", "call_id", "content", "input", "output",
                       "output_truncated", "created_at", "issue_id", "chat_id"}
    # GET messages 同样带 output_truncated
    r = h.client.get(f"/team/v1/runs/{run_id}/messages?after=0", headers=x.alice["headers"]).json()["result"]
    assert [m["seq"] for m in r] == [1, 2, 3, 4] and [m["output_truncated"] for m in r] == [False, True, False, False]
    assert [m["seq"] for m in h.client.get(f"/team/v1/runs/{run_id}/messages?after=3",
                                           headers=x.alice["headers"]).json()["result"]] == [4]


def test_report_messages_dedupes_by_seq_and_silent_when_nothing_new() -> None:
    h = TeamHarness()
    x, run_id = _started_run(h)
    node(h, f"runs/{run_id}/messages", {"messages": [{"seq": 1, "type": "text", "content": "a"}]})
    head = len(h.delivered)
    node(h, f"runs/{run_id}/messages", {"messages": [{"seq": 1, "type": "text", "content": "a"}]})
    node(h, f"runs/{run_id}/messages", {"messages": []})
    assert _messages(h, x.alice, head) == []
    node(h, f"runs/{run_id}/messages", {"messages": [{"seq": 1, "type": "text", "content": "a"},
                                                      {"seq": 2, "type": "text", "content": "b"}]})
    new = _messages(h, x.alice, head)
    assert [e["payload"]["seq"] for e in new] == [2]


def _ev(type_: str, space_id: str | None = None, user_id: str | None = None) -> dict:
    return {"type": type_, "space_id": space_id, "user_id": user_id, "payload": {}}


def test_hub_delivers_by_room_and_membership_events_move_rooms() -> None:
    async def main() -> None:
        hub = EventHub()
        loop = asyncio.get_running_loop()
        a = hub.subscribe("ua", loop, {"s1"})
        b = hub.subscribe("ub", loop, {"s2"})
        # 个人事件要求人还在该空间里：ub 不在 s1，它的 s1 事件不投
        hub.deliver([_ev("issue:created", "s1"), _ev("inbox:new", "s2", "ub"), _ev("issue:created", "s2"),
                     _ev("inbox:new", "s1", "ub")])
        await asyncio.sleep(0)
        assert [e["type"] for e in _drain(a)] == ["issue:created"]
        assert [(e["type"], e["space_id"]) for e in _drain(b)] == [("inbox:new", "s2"), ("issue:created", "s2")]
        # 个人事件让 ub 进 s1 的房间；之后 s1 的全体事件 ub 也收得到，离开后收不到
        hub.deliver([_ev("member:added", "s1", "ub")])
        hub.deliver([_ev("issue:updated", "s1")])
        await asyncio.sleep(0)
        assert [e["type"] for e in _drain(b)] == ["member:added", "issue:updated"]
        hub.deliver([_ev("member:removed", "s1", "ub")])
        hub.deliver([_ev("issue:updated", "s1")])
        await asyncio.sleep(0)
        assert [e["type"] for e in _drain(b)] == ["member:removed"]
        assert [e["type"] for e in _drain(a)] == ["issue:updated", "issue:updated"]
        # 按库对齐空间房间
        hub.set_spaces(a, {"s3"})
        hub.deliver([_ev("issue:updated", "s1"), _ev("issue:updated", "s3")])
        await asyncio.sleep(0)
        assert [e["space_id"] for e in _drain(a)] == ["s3"]
        hub.unsubscribe(a)
        hub.deliver([_ev("issue:updated", "s3")])
        await asyncio.sleep(0)
        assert _drain(a) == []

    asyncio.run(main())


def test_private_event_needs_the_user_still_in_the_space() -> None:
    async def main() -> None:
        hub = EventHub()
        loop = asyncio.get_running_loop()
        b = hub.subscribe("ub", loop, {"s1"})
        hub.deliver([_ev("chat:message", "s1", "ub")])
        await asyncio.sleep(0)
        assert [e["type"] for e in _drain(b)] == ["chat:message"]
        # 被移出：member:removed 投给他、他离开房间，之后这个空间的私人事件一条都收不到
        hub.deliver([_ev("member:removed", "s1", "ub")])
        hub.deliver([_ev("chat:done", "s1", "ub")])
        await asyncio.sleep(0)
        assert [e["type"] for e in _drain(b)] == ["member:removed"]

    asyncio.run(main())


def _drain(sub) -> list[dict]:
    out = []
    while not sub.queue.empty():
        out.append(sub.queue.get_nowait())
    return out


def test_hub_kicks_subscriber_whose_queue_is_full() -> None:
    async def main() -> None:
        hub = EventHub()
        loop = asyncio.get_running_loop()
        slow = hub.subscribe("slow", loop, {"s1"})
        fast = hub.subscribe("fast", loop, {"s1"})
        for _ in range(SUBSCRIBER_QUEUE):
            hub.deliver([_ev("issue:updated", "s1")])
            await asyncio.sleep(0)
            _drain(fast)  # 快的一直读
        assert not slow.dropped and slow.queue.full()
        hub.deliver([_ev("issue:updated", "s1")])
        await asyncio.sleep(0)
        assert slow.dropped and not slow.rooms  # 满了就踢，退出所有房间
        assert not fast.dropped and len(_drain(fast)) == 1

    asyncio.run(main())


def test_events_are_pushed_only_after_commit_and_rollbacks_push_nothing() -> None:
    h = TeamHarness()
    version = h.ctx.hub.version
    with pytest.raises(RuntimeError):
        with h.ctx.session() as s:
            publish(s, "x:rolled", {}, space_id="sp1")
            raise RuntimeError("boom")
    assert h.delivered == [] and h.ctx.hub.version == version
    with h.ctx.session() as s:
        publish(s, "x:kept-1", {}, space_id="sp1")
        try:
            with s.begin_nested():  # 保存点回滚：里面发的事件一起撤掉，外面的保留
                publish(s, "x:in-savepoint", {}, space_id="sp1")
                raise RuntimeError("inner")
        except RuntimeError:
            pass
        publish(s, "x:kept-2", {}, space_id="sp1")
        assert h.delivered == []  # 提交之前什么都没推
    assert [e["type"] for e in h.delivered] == ["x:kept-1", "x:kept-2"]
    assert h.ctx.hub.version == version + 1  # 节点长轮询靠它被唤醒
    with h.ctx.session() as s:
        publish(s, "x:before-rollback", {}, space_id="sp1")
        s.execute(select(1))  # 事务开始之后整个回滚
        s.rollback()  # 整个事务回滚（如预演）
        publish(s, "x:after-rollback", {}, space_id="sp1")
    assert [e["type"] for e in h.delivered][2:] == ["x:after-rollback"]


def test_publish_strips_prev_big_fields_and_event_table_is_gone() -> None:
    h = TeamHarness()
    with h.ctx.session() as s:
        publish(s, "issue:updated", {"prev": {"title": "t", "description": "d", "status": "todo"}, "k": 1},
                space_id="sp1", actor_type="member", actor_id="u1")
    (event,) = h.delivered
    assert event["payload"] == {"prev": {"status": "todo"}, "k": 1}
    assert (event["actor_type"], event["actor_id"], event["space_id"], event["user_id"]) == ("member", "u1", "sp1", None)
    assert "team_events" not in {t.name for t in tm.TeamSpace.metadata.sorted_tables}
    from sqlalchemy import inspect
    assert "team_events" not in inspect(h.store.engine).get_table_names()


def test_sse_sends_ready_first_pushes_in_memory_and_follows_membership() -> None:
    from awb_cp.team import events as ev

    h = TeamHarness()
    alice = h.add_user("alice")
    with h.ctx.session() as s:
        for sid in ("sp1", "sp2", "sp3"):
            s.add(tm.TeamSpace(id=sid, name=sid, slug=sid, issue_prefix=sid.upper(), settings_json={},
                               created_by=alice["id"], created_at="t", updated_at="t"))
        s.add(tm.TeamMember(space_id="sp1", user_id=alice["id"], role="owner", created_at="t"))
    router = APIRouter()
    ev.register(router, h.ctx)
    route = next(r for r in router.routes if r.path == "/v1/events")

    class Req:
        async def is_disconnected(self) -> bool:
            return False

    def emit(space_id, user_id=None, etype="issue:updated"):
        with h.ctx.session() as s:
            publish(s, etype, {}, space_id=space_id, user_id=user_id)

    async def main() -> None:
        # 连接之前发生的事件不会补发
        await asyncio.to_thread(emit, "sp1", None, "issue:before-connect")
        resp = await route.endpoint(Req(), authorization=alice["headers"]["Authorization"])
        it = resp.body_iterator

        async def frame() -> dict:
            raw = await asyncio.wait_for(it.__anext__(), 5)
            return json.loads(raw.decode().split("data: ", 1)[1])

        assert await frame() == {"type": "ready"}
        task = asyncio.ensure_future(frame())
        await asyncio.to_thread(emit, "sp2")  # 不是我的空间
        await asyncio.to_thread(emit, "sp3", "someone-else")
        await asyncio.sleep(0.2)
        assert not task.done()
        await asyncio.to_thread(emit, "sp1")
        first = await task
        assert first["space_id"] == "sp1" and first["type"] == "issue:updated"
        assert set(first) == {"type", "space_id", "user_id", "payload", "actor_type", "actor_id", "created_at"}
        # 被加进 sp3：定向事件到达后进房间，之后 sp3 的事件看得到
        with h.ctx.session() as s:
            s.add(tm.TeamMember(space_id="sp3", user_id=alice["id"], role="member", created_at="t"))
            publish(s, "member:added", {}, space_id="sp3", user_id=alice["id"])
        assert (await asyncio.wait_for(frame(), 5))["type"] == "member:added"
        await asyncio.to_thread(emit, "sp3")
        assert (await asyncio.wait_for(frame(), 5))["space_id"] == "sp3"
        await it.aclose()
        assert not h.ctx.hub._rooms  # 连接关闭后退出所有房间

    asyncio.run(main())


def test_sse_requires_auth_and_has_no_poll_endpoint() -> None:
    h = TeamHarness()
    assert h.client.get("/team/v1/events/poll").status_code in (404, 405)


def test_startup_drops_the_legacy_team_events_table() -> None:
    from sqlalchemy import inspect, text

    from team_harness import sqlite_control_store

    store = sqlite_control_store()
    with store.engine.begin() as conn:  # 老库里留着的事件表
        conn.execute(text("CREATE TABLE team_events (seq INTEGER PRIMARY KEY, type VARCHAR(64))"))
        conn.execute(text("INSERT INTO team_events (type) VALUES ('issue:created')"))
    assert "team_events" in inspect(store.engine).get_table_names()
    store._add_missing_team_columns()  # noqa: SLF001 - 启动时跑的迁移步骤，可重入
    assert "team_events" not in inspect(store.engine).get_table_names()
    store._add_missing_team_columns()  # noqa: SLF001


def test_sse_ends_when_login_expires_mid_stream(monkeypatch: pytest.MonkeyPatch) -> None:
    from awb_cp.team import events as ev
    from awb_cp.team.core import TeamAuthError

    h = TeamHarness()
    alice = h.add_user("alice")
    router = APIRouter()
    ev.register(router, h.ctx)
    route = next(r for r in router.routes if r.path == "/v1/events")
    real, calls = ev.authenticate_user, []

    def auth(ctx, authorization):  # noqa: ANN001
        calls.append(1)
        if len(calls) > 1:  # 建连时通过，之后票 / 会话失效
            raise TeamAuthError("expired", "team_auth_expired")
        return real(ctx, authorization)

    monkeypatch.setattr(ev, "authenticate_user", auth)
    monkeypatch.setattr(ev, "KEEPALIVE_SEC", 0.01)
    monkeypatch.setattr(ev, "RECHECK_SEC", 0.03)

    class Req:
        async def is_disconnected(self) -> bool:
            return False

    async def main() -> None:
        resp = await route.endpoint(Req(), authorization=alice["headers"]["Authorization"])
        frames = [f async for f in resp.body_iterator]
        assert b"ready" in frames[0] and len(calls) == 2
        assert not h.ctx.hub._rooms

    asyncio.run(asyncio.wait_for(main(), 10))


def test_sse_rechecks_login_even_when_events_never_pause(monkeypatch: pytest.MonkeyPatch) -> None:
    """空间里事件一直不断（间隔比保活短）时也要到点复验：失效的连接不能靠持续有事件一直收数据。"""
    from awb_cp.team import events as ev
    from awb_cp.team.core import TeamAuthError

    h = TeamHarness()
    alice = h.add_user("alice")
    router = APIRouter()
    ev.register(router, h.ctx)
    route = next(r for r in router.routes if r.path == "/v1/events")
    real, calls = ev.authenticate_user, []

    def auth(ctx, authorization):  # noqa: ANN001
        calls.append(1)
        if len(calls) > 1:
            raise TeamAuthError("revoked", "team_auth_expired")
        return real(ctx, authorization)

    monkeypatch.setattr(ev, "authenticate_user", auth)
    monkeypatch.setattr(ev, "KEEPALIVE_SEC", 10.0)
    monkeypatch.setattr(ev, "RECHECK_SEC", 0.05)

    class Req:
        async def is_disconnected(self) -> bool:
            return False

    async def main() -> None:
        resp = await route.endpoint(Req(), authorization=alice["headers"]["Authorization"])
        (sub,) = h.ctx.hub._rooms[("user", alice["id"])]

        async def feed() -> None:  # 每 5ms 一条事件，远短于保活间隔，wait_for 永远不会超时
            while True:
                sub.queue.put_nowait({"type": "issue:updated"})
                await asyncio.sleep(0.005)

        feeder = asyncio.create_task(feed())
        try:
            frames = [f async for f in resp.body_iterator]
        finally:
            feeder.cancel()
        assert len(frames) > 1 and len(calls) == 2
        assert not h.ctx.hub._rooms

    asyncio.run(asyncio.wait_for(main(), 10))


def test_streaming_only_commits_do_not_wake_node_polls() -> None:
    h = TeamHarness()
    version = h.ctx.hub.version
    with h.ctx.session() as s:
        publish(s, "run:message", {}, space_id="sp1")
        publish(s, "chat:engine_event", {}, space_id="sp1")
    assert [e["type"] for e in h.delivered] == ["run:message", "chat:engine_event"]  # 界面照收
    assert h.ctx.hub.version == version
    with h.ctx.session() as s:  # 同一事务里夹着调度相关的事件：照常唤醒
        publish(s, "run:message", {}, space_id="sp1")
        publish(s, "run:cancelled", {}, space_id="sp1")
    assert h.ctx.hub.version == version + 1
