"""D-1965 CP commands must select a node record; no client patch/argv/cwd."""
from __future__ import annotations

import pytest
from sqlalchemy import select
from awb_cp.team import models as tm
from awb_cp.team.chat_native import update_native_turns
from test_team_chat import api, poll
from test_team_chat_native import envelope, native_setup, report


@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_turn_change_ack_updates_only_file_state_and_replays_after_reload(engine):
    h, x, chat, rid, dispatch = native_setup(engine)
    state = {"type": "team_turn_change_state", "native_turn_id": "native-turn",
             "record_id": "a" * 64, "digest": "b" * 64, "workspace_state": "applied",
             "is_reversible": True, "incomplete_reasons": []}
    report(h, rid, "raw-events", {"raw_events": [envelope(chat, rid, dispatch, event=state)]})
    report(h, rid, "complete", {"generation": dispatch["generation"], "output": "answer"})
    body = {"type": "turn_change", "request_id": "undo-key", "expected_revision": 1,
            "change_set": {"run_id": rid, "native_turn_id": "native-turn"}, "action": "undo", "expected_state": "applied"}
    api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.carol, body, status=403)
    for field, value in (("patch", "forged"), ("cwd", "/etc"), ("argv", ["apply"])):
        api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, {**body, field: value}, status=400)
    command = api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, body)
    assert api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, body) == command
    sent = next(row for row in poll(h) if row["type"] == "chat_command")
    assert sent["command"]["record"] == {"record_id": "a" * 64, "digest": "b" * 64, "native_turn_id": "native-turn"}
    result = {**state, "workspace_state": "undone", "command_id": command["command_id"]}
    ack = {"resources": None, "runs": [], "command_results": [{"command_id": command["command_id"], "status": "completed", "result": result}]}
    for _ in range(2):
        response = h.client.post("/team/node/v1/poll", json=ack, headers=h.default_node["headers"])
        assert response.status_code == 200, response.text
    page = api(h, "GET", f"/v1/chats/{chat['id']}/events", x.alice)
    assert page["revision"] == 2 and page["generation"] == dispatch["generation"]
    assert len(page["events"]) == 2 and page["events"][-1]["event"] == result
    assert all(e["event"].get("type") != "team_branch_reset" for e in page["events"])
    with h.ctx.session() as session:
        assert session.get(tm.TeamRun, rid).chat_id == chat["id"]
        assert session.scalar(select(tm.TeamChatMessage.id).where(tm.TeamChatMessage.chat_id == chat["id"]))
    api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, {**body, "request_id": "stale"}, status=409)
    redo = {**body, "request_id": "redo", "expected_revision": 2, "action": "reapply", "expected_state": "undone"}
    assert api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, redo)["status"] == "pending"


@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_fork_carries_completed_turn_capability_and_target_dispatch_workspace(engine):
    h, x, chat, rid, dispatch = native_setup(engine)
    report(h, rid, "start", {"generation": dispatch["generation"], "session_id": "sdk-root", "work_dir": "/source"})
    state = {"type": "team_turn_change_state", "native_turn_id": "user-one", "record_id": "a" * 64,
             "digest": "b" * 64, "workspace_state": "applied", "is_reversible": True, "incomplete_reasons": []}
    raw = [("outbound", {"type": "user", "uuid": "user-one", "session_id": "sdk-root", "message": {"content": "change"}}),
           ("inbound", {"type": "team_native_turn_started", "native_turn_id": "user-one", "file_snapshot": None}),
           ("inbound", {"type": "assistant", "uuid": "assistant-one", "session_id": "sdk-root", "message": {"content": [{"type": "text", "text": "answer"}]}}),
           ("inbound", {"type": "result", "session_id": "sdk-root", "result": "answer"}),
           ("inbound", {"type": "team_native_turn_completed", "native_turn_id": "user-one", "file_snapshot": None}),
           ("inbound", {"type": "team_turn_change_set", "native_turn_id": "user-one", "cwd": "/source", "diff": "immutable-diff"}),
           ("inbound", state)]
    if engine == "codex":
        raw[0] = ("outbound", {"method": "turn/start", "params": {"threadId": "sdk-root"}})
        raw[2] = ("inbound", {"method": "item/completed", "params": {"threadId": "sdk-root", "turnId": "user-one",
                  "item": {"type": "agentMessage", "text": "answer"}}})
        raw[3] = ("inbound", {"method": "turn/diff/updated", "params": {"threadId": "sdk-root", "turnId": "user-one", "diff": "native-diff"}})
    report(h, rid, "raw-events", {"raw_events": [envelope(chat, rid, dispatch, i, event, direction)
           for i, (direction, event) in enumerate(raw, 1)]})
    anchor = {"kind": "assistant", "seq": 3, "run_id": rid, "session_id": "sdk-root"}
    anchor.update({"user_uuid": "user-one", "assistant_uuid": "assistant-one"} if engine == "claude" else {"turn_id": "user-one"})
    command = api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, {
        "type": "fork", "request_id": "fork", "expected_revision": 1, "anchor": anchor})
    sent = next(row for row in poll(h, [rid]) if row["type"] == "chat_command")["command"]
    assert sent["history_patches"] == [{k: state[k] for k in ("record_id", "digest", "native_turn_id")}]
    target = sent["target_chat_id"]
    target_state = {**state, "record_id": "c" * 64, "digest": "d" * 64}
    workspace = {"type": "scratch", "workspace": "team-chat-" + target[-12:]}
    result = {"session_id": "sdk-fork", "target_chat_id": target, "work_dir": "/target",
              "workspace_spec": workspace, "patch_map": [{"source": sent["history_patches"][0], "event": target_state}]}
    response = h.client.post("/team/node/v1/poll", json={"resources": None, "runs": [], "command_results": [
        {"command_id": command["command_id"], "status": "completed", "result": result}]}, headers=h.default_node["headers"])
    assert response.status_code == 200, response.text
    page = api(h, "GET", f"/v1/chats/{target}/events", x.alice)
    assert page["events"][2]["event"] == raw[2][1]
    if engine == "codex":
        assert any(e["event"] == raw[3][1] for e in page["events"])
    assert page["events"][-1]["event"] == target_state
    assert page["events"][-2]["event"]["cwd"] == "/target"
    assert [event["run_seq"] for event in page["events"]] == list(range(1, len(page["events"]) + 1))
    with h.ctx.session() as session:
        target_run = session.scalar(select(tm.TeamRun).where(tm.TeamRun.chat_id == target))
        assert target_run.work_dir == "/target"
        assert session.get(tm.TeamRun, rid).work_dir == "/source"
        assert h.ctx.services["runs"]._workspace_spec(session, target_run)["workspace"] == workspace["workspace"]
    source = api(h, "GET", f"/v1/chats/{chat['id']}/events", x.alice)
    assert source["events"][-1]["event"] == state


def test_native_turn_boundaries_incremental_across_batches():
    context = {}
    frames = [{"seq": 1, "direction": "outbound", "event": {"type": "user", "uuid": "user-a"}},
              {"seq": 2, "direction": "inbound", "event": {"type": "team_native_turn_started", "native_turn_id": "user-a", "file_snapshot": {"commit": "before"}}},
              {"seq": 3, "direction": "inbound", "event": {"type": "team_native_turn_completed", "native_turn_id": "user-a", "file_snapshot": {"commit": "after"}}}]
    for frame in frames:
        context = update_native_turns(context, [frame])
    assert context["native_turns"] == [{"turn_id": "user-a", "user_seq": 1, "completed_seq": 3,
                                        "before": {"commit": "before"}, "after": {"commit": "after"}}]
    assert context["native_pending_users"] == []
