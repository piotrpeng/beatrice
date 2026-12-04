"""T-26: The original Codex turn survives a dropped client WebSocket."""

import time

import pytest

from bridge import CodexBridge, pick_cheap_model
from lab import Node, acc_name, fake
from test_agent_dialog import _cwd_for


@pytest.mark.case("T-26")
@pytest.mark.parametrize("reattach_while_running", [True, False], ids=["running", "completed"])
def test_t26_reconnect_to_original_codex_turn(me: Node, workspace: str, reattach_while_running: bool) -> None:
    sid = me.must("session_create", {
        "workspace": workspace, "title": acc_name("codex-reconnect"), "engine": "codex",
    })["id"]
    cwd = _cwd_for(me, workspace)
    answer = acc_name("codex-reconnect-answer")
    first = CodexBridge(me.url, me.token)
    thread_id = turn_id = None
    try:
        first.initialize()
        first.thread_start(cwd=cwd, model=pick_cheap_model(me, "codex"), awb_session_id=sid)
        thread_id = first.thread_id
        started = first.request("turn/start", {
            "threadId": thread_id,
            "input": [{"type": "text", "text": fake({"sleep": 8, "text": answer})}],
        })
        turn_id = started["turn"]["id"]
    finally:
        first.close()
        if not turn_id and thread_id:
            cleanup = CodexBridge(me.url, me.token)
            try:
                cleanup.initialize()
                cleanup.request("thread/archive", {"threadId": thread_id})
            finally:
                cleanup.close()

    reconnected = CodexBridge(me.url, me.token)
    try:
        reconnected.initialize()
        history_params = {"threadId": thread_id, "limit": 2, "sortDirection": "desc"}
        if reattach_while_running:
            thread = reconnected.request("thread/read", {"threadId": thread_id, "includeTurns": False})["thread"]
            assert thread["status"]["type"] == "active"
            resumed = reconnected.request("thread/resume", {"threadId": thread_id, "excludeTurns": True})
            assert resumed["thread"]["id"] == thread_id
            observed = reconnected.request("thread/read", {"threadId": thread_id, "includeTurns": True})
            assert [(turn["id"], turn["status"]) for turn in observed["thread"]["turns"]] == [(turn_id, "inProgress")]
            streamed = reconnected.drain_turn(timeout=30)
            assert streamed["raw_turn"]["id"] == turn_id
            assert streamed["status"] == "completed"
            assert answer in streamed["text"]

        deadline = time.monotonic() + 30
        while not reattach_while_running:
            thread = reconnected.request("thread/read", {"threadId": thread_id, "includeTurns": False})["thread"]
            if thread["status"]["type"] != "active":
                break
            assert time.monotonic() < deadline, "原轮次在断开客户端后一直没有完成"
            time.sleep(0.25)
        history = reconnected.request("thread/turns/list", {**history_params, "itemsView": "full"})
        assert [turn["id"] for turn in history["data"]] == [turn_id]
        turn = history["data"][0]
        assert turn["status"] == "completed"
        assert sum(item["type"] == "userMessage" for item in turn["items"]) == 1
        saved = {item["id"] for item in turn["items"] if item["type"] == "agentMessage" and answer in item["text"]}
        assert saved
        if reattach_while_running:
            live = {
                notice["params"]["item"]["id"] for notice in streamed["notifications"]
                if notice["method"] == "item/completed" and notice["params"]["item"]["type"] == "agentMessage"
            }
            assert saved == live
    finally:
        try:
            reconnected.request("thread/archive", {"threadId": thread_id})
        finally:
            reconnected.close()
