from __future__ import annotations

import json

import pytest
from sqlalchemy import select

from awb_common.node_tokens import NodeTokenError
from awb_cp.team import models as tm
from awb_cp.team.chat_native import visible_event
from team_harness import TeamHarness
from test_team_chat import api, new_chat, poll, setup


def native_setup(engine="claude"):
    h = TeamHarness()
    x = setup(h)
    with h.ctx.session() as s:
        s.get(tm.TeamEmployee, x.emp).engine = engine
    chat = new_chat(h, x)
    run_id = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "question"})["run_id"]
    dispatch = poll(h)[0]["run"]
    return h, x, chat, run_id, dispatch


def report(h, run_id, suffix, body, status=200):
    path = f"/team/node/v1/runs/{run_id}"
    headers = h.default_node["headers"]
    if suffix == "start":
        token = h.chat_dispatches[run_id]["run_token"]
        claim = h.client.post(f"{path}/claim", json={"run_token": token}, headers=headers)
        assert claim.status_code == 200 and claim.json()["result"]["accepted"], claim.text
        body = {**body, "run_token": token}
    r = h.client.post(f"{path}/{suffix}", json=body, headers=headers)
    assert r.status_code == status, r.text
    return r.json().get("result")


def envelope(chat, run_id, dispatch, seq=1, event=None, direction="inbound"):
    return {"chat_id": chat["id"], "run_id": run_id, "generation": dispatch["generation"],
            "engine": dispatch["engine"], "run_seq": seq, "direction": direction,
            "event": event or {"type": "assistant", "uuid": "a1", "message": {"content": [{"type": "text", "text": "answer"}]}},
            "created_at": "2026-10-31T00:00:00Z"}


@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_raw_roundtrip_private_cursor_retry_and_no_task_projection(engine):
    h, x, chat, rid, dispatch = native_setup(engine)
    raw = [envelope(chat, rid, dispatch, event={"method": "item/agentMessage/delta", "params": {"delta": "完整" + "x" * 9000}})]
    result = report(h, rid, "raw-events", {"raw_events": raw})
    assert result["next_cursor"] == 1 and "events" not in result
    retry = report(h, rid, "raw-events", {"raw_events": raw})
    assert retry["next_cursor"] == 1 and "events" not in retry
    page = api(h, "GET", f"/v1/chats/{chat['id']}/events?limit=1", x.alice)
    assert page["events"][0]["event"] == raw[0]["event"] and page["high_watermark"] == 1
    assert api(h, "GET", f"/v1/chats/{chat['id']}/events?after_seq=1", x.alice)["events"] == []
    api(h, "GET", f"/v1/chats/{chat['id']}/events", x.carol, status=403)
    with h.ctx.session() as s:
        assert s.scalar(select(tm.TeamRunMessage).where(tm.TeamRunMessage.run_id == rid)) is None
    pushed = h.events_for(x.alice, type_="chat:engine_event")
    assert len(pushed) == 1 and not h.events_for(x.carol, type_="chat:engine_event")
    report(h, rid, "messages", {"messages": []}, status=400)
    report(h, rid, "start", {}, status=400)
    report(h, rid, "complete", {"generation": "late", "output": "bad"}, status=409)


def test_lost_event_object_skips_that_batch_and_cursor_moves_past_it(object_store):
    """一批事件的对象在对象存储里丢了：这一批不显示，其余照常；整页都丢了游标也要往前走。"""
    h, x, chat, rid, dispatch = native_setup()
    for seq in (1, 2):
        report(h, rid, "raw-events", {"raw_events": [envelope(chat, rid, dispatch, seq=seq)]})
    with h.ctx.session() as s:
        batches = list(s.scalars(select(tm.TeamChatEventBatch).where(tm.TeamChatEventBatch.chat_id == chat["id"])
                                 .order_by(tm.TeamChatEventBatch.first_seq)))
        first, rest = batches[0], [b.first_seq for b in batches[1:]]
        del object_store.objects[first.object_key]
    page = api(h, "GET", f"/v1/chats/{chat['id']}/events", x.alice)
    assert [e["seq"] for e in page["events"]] == rest
    only_lost = api(h, "GET", f"/v1/chats/{chat['id']}/events?limit=1", x.alice)
    assert only_lost["events"] == [] and only_lost["next_cursor"] == first.last_seq


def test_native_interaction_reply_uses_engine_request_id_and_durable_ack():
    h, x, chat, rid, dispatch = native_setup()
    report(h, rid, "raw-events", {"generation": dispatch["generation"], "raw_events": [],
        "interactions": [{"request_id": 17, "kind": "approval", "request": {"method": "approval", "id": 17}}]})
    interaction = api(h, "GET", f"/v1/chats/{chat['id']}/interactions", x.alice)["interactions"][0]
    body = {"request_id": "client-key", "expected_revision": 1, "type": "reply",
            "interaction_id": interaction["id"], "response": {"decision": "allow"}}
    command = api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, body)
    assert api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, body) == command
    cmd = next(c for c in poll(h, [rid]) if c["type"] == "chat_command")
    assert cmd["command"]["engine_request_id"] == 17
    assert cmd["command"]["request_id"] == "client-key" and cmd["command"]["run"] == dispatch
    ack = {"resources": None, "command_results": [{"command_id": command["command_id"], "status": "completed", "result": {}}],
           "runs": [{"run_id": rid, "status": "running"}]}
    for _ in range(2):
        r = h.client.post("/team/node/v1/poll", json=ack, headers=h.default_node["headers"])
        assert r.status_code == 200, r.text
    result = api(h, "GET", f"/v1/chats/{chat['id']}/commands/{command['command_id']}", x.alice)
    assert result["status"] == "completed" and result["revision"] == 1
    assert api(h, "GET", f"/v1/chats/{chat['id']}/interactions", x.alice)["interactions"][0]["status"] == "replied"


def report_control_history(h, chat, rid, dispatch, raw):
    """Build actual root native turns around the selected SDK messages."""
    from awb_cp.team.chat_native import all_events
    with h.ctx.session() as session:
        sid = session.get(tm.TeamRun, rid).session_id
    frames, selected, active = [], [], None
    def finish():
        if active is not None:
            frames.append(("inbound", {"type": "team_native_turn_completed", "native_turn_id": active,
                           "file_snapshot": None}))
    for item in raw:
        event = dict(item["event"])
        if dispatch["engine"] == "claude":
            event.setdefault("session_id", sid)
        is_user = (event.get("type") == "user" and isinstance((event.get("message") or {}).get("content"), str)
                   and not event.get("parent_tool_use_id")) or event.get("method") == "turn/start"
        if active is None or is_user:
            finish()
            active = event.get("uuid") if is_user else "u1"
            active = active or "turn-1"
            user = event if is_user else ({"type": "user", "uuid": active, "message": {"content": "question"}}
                if dispatch["engine"] == "claude" else {"method": "turn/start", "params": {"threadId": sid}})
            if not is_user:
                frames.append(("outbound", {**user, **({"session_id": sid} if dispatch["engine"] == "claude" else {})}))
            else:
                selected.append(len(frames) + 1)
                frames.append(("outbound", user))
            frames.append(("inbound", {"type": "team_native_turn_started", "native_turn_id": active,
                           "file_snapshot": None}))
            if is_user:
                continue
        selected.append(len(frames) + 1)
        frames.append((item["direction"], event))
    finish()
    report(h, rid, "raw-events", {"raw_events": [envelope(chat, rid, dispatch, i, event, direction)
           for i, (direction, event) in enumerate(frames, 1)]})
    return selected


def test_rollback_ack_only_changes_generation_and_persists_branch_marker():
    h, x, chat, rid, dispatch = native_setup()
    report(h, rid, "start", {"generation": dispatch["generation"], "session_id": "sdk-real", "work_dir": "/w"})
    seqs = report_control_history(h, chat, rid, dispatch, [envelope(chat, rid, dispatch)])
    body = {"request_id": "rollback-1", "expected_revision": 1, "type": "rollback",
            "anchor": {"kind": "assistant", "user_uuid": "u1", "session_id": "sdk-real", "run_id": rid, "seq": seqs[0], "assistant_uuid": "a1"}}
    command = api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, body)
    assert command["generation"] == dispatch["generation"] and command["revision"] == 1
    r = h.client.post("/team/node/v1/poll", json={"resources": None, "runs": [], "command_results": [
        {"command_id": command["command_id"], "status": "completed", "result": {"session_id": "sdk-real"}}]},
        headers=h.default_node["headers"])
    assert r.status_code == 200, r.text
    assert r.json()["result"]["acknowledged_command_ids"] == [command["command_id"]]
    page = api(h, "GET", f"/v1/chats/{chat['id']}/events", x.alice)
    assert page["revision"] == 2 and page["generation"] != dispatch["generation"]
    assert page["events"][-1]["event"] == {"type": "team_branch_reset", "cutoff_seq": seqs[0], "anchor_run_id": rid, "mode": "after"}
    assert page["high_watermark"] == 5
    report(h, rid, "session", {"generation": dispatch["generation"], "session_id": "late"}, status=409)


def test_files_ticket_is_creator_only_scoped_and_distinct_audience():
    h, x, chat, rid, dispatch = native_setup()
    root = f"/data/operators/employee/tmp/chats/{chat['id']}"
    report(h, rid, "start", {"generation": dispatch["generation"], "chat_temp_dir": root})
    ticket = api(h, "POST", f"/v1/chats/{chat['id']}/file-access", x.alice, {"path": "report.txt"})
    claims = h.signer.verifier.verify_chat_files_token(ticket["token"], node_id=h.default_node["id"])
    assert claims["root"] == root and claims["actor"] == x.alice["id"] and claims["sub"] == x.emp
    assert claims["chat_id"] == chat["id"] and claims["scope"] == "chat_files"
    with pytest.raises(NodeTokenError):
        h.signer.verifier.verify_access_token(ticket["token"], node_id=h.default_node["id"])
    api(h, "POST", f"/v1/chats/{chat['id']}/file-access", x.alice, {"path": "../other"}, status=403)
    api(h, "POST", f"/v1/chats/{chat['id']}/file-access", x.carol, {"path": "report.txt"}, status=403)


def ack_command(h, command, result):
    if result.get("target_chat_id"):
        target = result["target_chat_id"]
        result = {"work_dir": "/fork-workspaces/" + target,
                  "chat_temp_dir": "/operators/employee/tmp/chats/" + target,
                  "workspace_spec": {"type": "scratch", "workspace": "team-chat-" + target[-12:]},
                  **result}
    r = h.client.post("/team/node/v1/poll", json={"resources": None, "runs": [], "command_results": [
        {"command_id": command["command_id"], "status": "completed", "result": result}]},
        headers=h.default_node["headers"])
    assert r.status_code == 200, r.text


def test_fork_copies_history_and_can_fork_again_without_changing_source_generation():
    h, x, chat, rid, dispatch = native_setup()
    report(h, rid, "start", {"generation": dispatch["generation"], "session_id": "sdk-real"})
    seqs = report_control_history(h, chat, rid, dispatch, [envelope(chat, rid, dispatch)])
    command = api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, {
        "type": "fork", "request_id": "fork1", "expected_revision": 1,
        "anchor": {"kind": "assistant", "user_uuid": "u1", "session_id": "sdk-real", "run_id": rid, "seq": seqs[0], "assistant_uuid": "a1"}})
    sent = next(c for c in poll(h, [rid]) if c["type"] == "chat_command")
    target = sent["command"]["target_chat_id"]
    ack_command(h, command, {"session_id": "sdk-fork", "target_chat_id": target})
    original = api(h, "GET", f"/v1/chats/{chat['id']}/events", x.alice)
    assert original["generation"] == dispatch["generation"] and original["revision"] == 1
    copied = api(h, "GET", f"/v1/chats/{target}/events", x.alice)
    assert copied["events"][seqs[0] - 1]["chat_id"] == target and copied["events"][seqs[0] - 1]["run_id"] != rid
    second = api(h, "POST", f"/v1/chats/{target}/commands", x.alice, {
        "type": "fork", "request_id": "fork2", "expected_revision": 1,
        "anchor": {"kind": "assistant", "user_uuid": "u1", "session_id": "sdk-fork", "run_id": copied["events"][seqs[0] - 1]["run_id"], "seq": seqs[0], "assistant_uuid": "a1"}})
    assert second["status"] == "pending"


def test_edit_dual_uuid_and_fresh_ack_dispatch_only_enqueues_new_run():
    h, x, chat, rid, dispatch = native_setup()
    report(h, rid, "start", {"generation": dispatch["generation"], "session_id": "sdk-real"})
    raw = [envelope(chat, rid, dispatch), envelope(chat, rid, dispatch, 2,
           {"type": "user", "uuid": "u2", "message": {"content": "second question"}}, "outbound")]
    seqs = report_control_history(h, chat, rid, dispatch, raw)
    command = api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, {
        "type": "edit_resend", "request_id": "edit1", "expected_revision": 1, "text": "edited",
        "anchor": {"kind": "user", "session_id": "sdk-real", "run_id": rid, "seq": seqs[1], "user_uuid": "u2", "assistant_uuid": "a1"}})
    ack_command(h, command, {"session_id": "sdk-real", "resume_anchor": {"session_id": "sdk-real", "fresh": True}})
    with h.ctx.session() as s:
        runs = list(s.scalars(select(tm.TeamRun).where(tm.TeamRun.chat_id == chat["id"])))
        assert len(runs) == 2
        new_run = next(r for r in runs if r.id != rid)
        payload = (new_run.context_json or {})["chat_dispatch"]
        assert payload["resume"]["session_id"] is None
        assert payload["resume"]["resume_anchor"]["fresh"] is True
    page = api(h, "GET", f"/v1/chats/{chat['id']}/events", x.alice)
    assert page["events"][-1]["event"]["mode"] == "before"
    assert page["revision"] == 2


def test_deleted_command_ack_does_not_block_poll_and_other_node_cannot_ack_live_command():
    h, x, chat, rid, dispatch = native_setup()
    report(h, rid, "start", {"generation": dispatch["generation"], "session_id": "sdk"})
    seqs = report_control_history(h, chat, rid, dispatch, [envelope(chat, rid, dispatch)])
    command = api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, {
        "type": "rollback", "request_id": "delete-ack", "expected_revision": 1,
        "anchor": {"kind": "assistant", "user_uuid": "u1", "session_id": "sdk", "run_id": rid, "seq": seqs[0], "assistant_uuid": "a1"}})
    other = h.add_node("other")
    ack = {"resources": None, "command_results": [{"command_id": command["command_id"], "status": "completed", "result": {}}]}
    assert h.client.post("/team/node/v1/poll", json=ack, headers=other["headers"]).status_code == 404
    api(h, "DELETE", f"/v1/chats/{chat['id']}", x.alice)
    for _ in range(2):
        response = h.client.post("/team/node/v1/poll", json=ack, headers=h.default_node["headers"])
        assert response.status_code == 200, response.text


def test_repeated_rollback_controls_visible_ancestor_in_current_generation_only():
    h, x, chat, rid, dispatch = native_setup()
    report(h, rid, "start", {"generation": dispatch["generation"], "session_id": "sdk"})
    seqs = report_control_history(h, chat, rid, dispatch, [envelope(chat, rid, dispatch), envelope(chat, rid, dispatch, 2)])
    anchor = {"kind": "assistant", "user_uuid": "u1", "session_id": "sdk", "run_id": rid, "seq": seqs[0], "assistant_uuid": "a1"}
    first = api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, {
        "type": "rollback", "request_id": "back1", "expected_revision": 1, "anchor": anchor})
    ack_command(h, first, {"session_id": "sdk"})
    page = api(h, "GET", f"/v1/chats/{chat['id']}/events", x.alice)
    second = api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, {
        "type": "rollback", "request_id": "back2", "expected_revision": 2, "anchor": anchor})
    control = next(c for c in poll(h) if c["type"] == "chat_command")
    assert control["generation"] == page["generation"] == control["command"]["run"]["generation"]
    assert control["revision"] == control["command"]["run"]["chat_revision"] == 2
    assert control["command"]["anchor"]["session_id"] == "sdk"
    ack_command(h, second, {"session_id": "sdk"})
    api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, {
        "type": "rollback", "request_id": "hidden-future", "expected_revision": 3,
        "anchor": {"kind": "assistant", "user_uuid": "u1", "session_id": "sdk", "run_id": rid, "seq": seqs[1]}}, status=400)
    report(h, rid, "session", {"generation": dispatch["generation"], "session_id": "late"}, status=409)


def test_codex_fork_preserves_native_source_session_and_authorizes_only_trusted_ancestry():
    h, x, chat, rid, dispatch = native_setup("codex")
    report(h, rid, "start", {"generation": dispatch["generation"], "session_id": "source-thread"})
    event = {"method": "item/completed", "params": {"threadId": "source-thread", "turnId": "u1", "item": {"type": "agentMessage", "text": "answer"}}}
    seqs = report_control_history(h, chat, rid, dispatch, [envelope(chat, rid, dispatch, event=event)])
    first = api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, {
        "type": "fork", "request_id": "codex-fork", "expected_revision": 1,
        "anchor": {"kind": "assistant", "user_uuid": "u1", "session_id": "source-thread", "run_id": rid, "seq": seqs[0], "turn_id": "u1"}})
    sent = next(c for c in poll(h, [rid]) if c["type"] == "chat_command")
    target = sent["command"]["target_chat_id"]
    ack_command(h, first, {"session_id": "forked-thread", "target_chat_id": target})
    copied = api(h, "GET", f"/v1/chats/{target}/events", x.alice)["events"][seqs[0] - 1]
    assert copied["event"] == event
    body = {"type": "fork", "request_id": "codex-again", "expected_revision": 1,
            "anchor": {"kind": "assistant", "user_uuid": "u1", "session_id": "source-thread", "run_id": copied["run_id"], "seq": seqs[0], "turn_id": "u1"}}
    assert api(h, "POST", f"/v1/chats/{target}/commands", x.alice, body)["status"] == "pending"
    with h.ctx.session() as s:
        assert s.get(tm.TeamRun, copied["run_id"]).session_id == "forked-thread"
        assert s.get(tm.TeamRun, copied["run_id"]).context_json["ancestry_session_ids"] == ["source-thread"]


@pytest.mark.parametrize("invalid", ["engine", "unsafe", "retired"])
def test_chat_resume_respects_engine_failure_and_retirement_before_anchor(invalid):
    from awb_cp.team.runs import RESUME_UNSAFE
    h, x, chat, rid, dispatch = native_setup()
    report(h, rid, "start", {"generation": dispatch["generation"], "session_id": "sdk"})
    report(h, rid, "complete", {"generation": dispatch["generation"], "session_id": "sdk", "output": "answer"})
    with h.ctx.session() as s:
        prior = s.get(tm.TeamRun, rid)
        s.get(tm.TeamChat, chat["id"]).resume_anchor_json = {"session_id": "sdk", "assistant_uuid": "a1"}
        if invalid == "engine":
            s.get(tm.TeamEmployee, x.emp).engine = "codex"
        elif invalid == "unsafe":
            prior.failure_reason = next(iter(RESUME_UNSAFE))
        else:
            prior.retired_session_id = "sdk"
    api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "next"})
    resumed = next(c["run"] for c in poll(h) if c["type"] == "run")
    assert resumed["resume"] is None or (resumed["resume"]["session_id"] is None and
        "resume_anchor" not in resumed["resume"])


def test_interaction_after_raw_flush_and_user_uuid_ignores_tool_result_and_subagent():
    h, x, chat, rid, dispatch = native_setup()
    report(h, rid, "start", {"generation": dispatch["generation"], "session_id": "sdk"})
    events = [
        {"type": "user", "uuid": "u1", "session_id": "sdk", "message": {"content": "question"}},
        {"type": "user", "uuid": "ut", "session_id": "sdk", "message": {"content": [{"type": "tool_result", "content": "done"}]}},
        {"type": "user", "uuid": "sub", "session_id": "sdk", "parent_tool_use_id": "tool-sub", "message": {"content": "sub question"}},
        {"type": "assistant", "uuid": "a1", "session_id": "sdk", "message": {"content": "answer"}},
    ]
    seqs = report_control_history(h, chat, rid, dispatch, [
        envelope(chat, rid, dispatch, i + 1, event) for i, event in enumerate(events)])
    report(h, rid, "raw-events", {"generation": dispatch["generation"], "raw_events": [], "interactions": [
        {"request_id": "approval-after-flush", "kind": "approval", "request": {"tool": "Bash"}}]})
    assert len(api(h, "GET", f"/v1/chats/{chat['id']}/interactions", x.alice)["interactions"]) == 1
    command = api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, {
        "type": "rollback", "request_id": "tool-anchor", "expected_revision": 1,
        "anchor": {"kind": "assistant", "user_uuid": "u1", "session_id": "sdk", "run_id": rid, "seq": seqs[3], "assistant_uuid": "a1"}})
    assert command["status"] == "pending"


@pytest.mark.parametrize("kind", ["rollback", "edit_resend"])
def test_control_ack_new_native_session_is_used_by_next_dispatch(kind):
    h, x, chat, rid, dispatch = native_setup("codex")
    report(h, rid, "start", {"generation": dispatch["generation"], "session_id": "thread-A"})
    seqs = report_control_history(h, chat, rid, dispatch, [envelope(chat, rid, dispatch, event={
        "method": "item/completed", "params": {"threadId": "thread-A", "turnId": "u1", "item": {"type": "agentMessage", "text": "answer"}}})])
    command = api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, {
        "type": kind, "request_id": "new-native-thread", "expected_revision": 1, "text": "new question",
        "anchor": {"kind": "user" if kind == "edit_resend" else "assistant", "session_id": "thread-A", "run_id": rid, "seq": 1 if kind == "edit_resend" else seqs[0], "turn_id": None if kind == "edit_resend" else "u1", "thread_start": kind == "edit_resend"}})
    result = {"session_id": "thread-B", "resume_anchor": {"session_id": "thread-B", "turn_id": "u1"}}
    ack_command(h, command, result)
    if kind == "rollback":
        api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "next question"})
    with h.ctx.session() as s:
        new_run = s.scalar(select(tm.TeamRun).where(tm.TeamRun.chat_id == chat["id"], tm.TeamRun.id != rid))
        cached = (new_run.context_json or {}).get("chat_dispatch")
    payload = cached or next(c["run"] for c in poll(h) if c["type"] == "run")
    assert payload["resume"]["session_id"] == "thread-B"
    assert payload["resume"]["resume_anchor"] == result["resume_anchor"]
    with h.ctx.session() as s:
        assert s.get(tm.TeamRun, rid).session_id == "thread-A"
        stored = s.get(tm.TeamChatCommand, command["command_id"]).result_json["session_provenance"]
        assert stored["session_id"] == "thread-B" and stored["source_run_id"] == rid


@pytest.mark.parametrize("unsafe", ["failure", "retired"])
def test_current_native_run_safety_overrides_old_control_provenance(unsafe):
    h, x, chat, rid, dispatch = native_setup("codex")
    report(h, rid, "start", {"generation": dispatch["generation"], "session_id": "thread-A"})
    seqs = report_control_history(h, chat, rid, dispatch, [envelope(chat, rid, dispatch, event={
        "method": "item/completed", "params": {"threadId": "thread-A", "turnId": "u1", "item": {"type": "agentMessage", "text": "answer"}}})])
    command = api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, {
        "type": "rollback", "request_id": "new-thread", "expected_revision": 1,
        "anchor": {"kind": "assistant", "user_uuid": "u1", "session_id": "thread-A", "run_id": rid, "seq": seqs[0], "turn_id": "u1"}})
    ack_command(h, command, {"session_id": "thread-B", "resume_anchor": {"session_id": "thread-B"}})
    first = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "run on B"})["run_id"]
    payload = next(c["run"] for c in poll(h) if c["type"] == "run")
    assert payload["resume"]["session_id"] == "thread-B"
    report(h, first, "start", {"generation": payload["generation"], "session_id": "thread-B"})
    if unsafe == "failure":
        report(h, first, "fail", {"generation": payload["generation"], "session_id": "thread-B",
                                 "failure_reason": "agent_error.context_overflow", "error": "context full"})
    else:
        report(h, first, "complete", {"generation": payload["generation"], "session_id": "thread-B"})
        with h.ctx.session() as s:
            s.get(tm.TeamRun, first).retired_session_id = "thread-B"
    api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "must start fresh"})
    next_payload = next(c["run"] for c in poll(h) if c["type"] == "run")
    assert next_payload["resume"]["session_id"] is None
    assert "resume_anchor" not in next_payload["resume"]
    with h.ctx.session() as s:
        from awb_cp.team.runs import RESUME_UNSAFE
        assert s.get(tm.TeamRun, rid).failure_reason not in RESUME_UNSAFE
        assert s.get(tm.TeamChatCommand, command["command_id"]).result_json["session_provenance"]["session_id"] == "thread-B"


@pytest.mark.parametrize("kind,seq,expected_mode,expected_commit", [
    ("rollback", 1, "before", "start-sha"),
    ("rollback", 2, "after", "end-sha"),
    ("edit_resend", 1, "before", "start-sha"),
])
def test_file_snapshot_selection_tracks_native_anchor_before_and_after(kind, seq, expected_mode, expected_commit):
    h, x, chat, rid, dispatch = native_setup("codex")
    start = {"session_id": "team-chat-" + chat["id"], "run_id": rid, "commit": "start-sha"}
    end = {**start, "commit": "end-sha"}
    report(h, rid, "start", {"generation": dispatch["generation"], "session_id": "thread", "file_snapshot": start})
    raw = [envelope(chat, rid, dispatch, 1, {"method": "turn/start", "params": {"threadId": "thread"}}, "outbound"),
           envelope(chat, rid, dispatch, 2, {"method": "item/completed", "params": {"threadId": "thread", "turnId": "t1", "item": {"type": "agentMessage", "text": "answer"}}}),
           envelope(chat, rid, dispatch, 3, {"method": "turn/completed", "params": {"threadId": "thread", "turn": {"id": "t1"}}})]
    report(h, rid, "raw-events", {"raw_events": raw})
    report(h, rid, "complete", {"generation": dispatch["generation"], "session_id": "thread", "file_snapshot_end": end})
    with h.ctx.session() as s:
        assert s.get(tm.TeamRun, rid).context_json["file_snapshot_end"] == end
    body = {"type": kind, "request_id": "snapshot", "expected_revision": 1, "text": "edited",
            "anchor": {"kind": "user" if seq == 1 else "assistant", "session_id": "thread", "run_id": rid, "seq": seq,
                       "turn_id": None if seq == 1 else "t1", "thread_start": seq == 1,
                       "file_snapshot": {"commit": "untrusted"}}}
    command = api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, body)
    sent = next(c for c in poll(h) if c["type"] == "chat_command")
    assert sent["command"]["anchor"]["file_snapshot"]["commit"] == expected_commit
    assert sent["command"]["anchor"]["mode"] == expected_mode
    ack_command(h, command, {"session_id": "thread"})
    marker = next(e for e in reversed(api(h, "GET", f"/v1/chats/{chat['id']}/events", x.alice)["events"])
                  if e["event"].get("type") == "team_branch_reset")
    assert marker["event"]["mode"] == expected_mode


def test_raw_failed_interaction_rolls_back_uploaded_batch():
    h, x, chat, rid, dispatch = native_setup()
    prefix = f"team/chat-events/{chat['id']}/"
    before = list(h.ctx.objects.list_keys(prefix))
    report(h, rid, "raw-events", {"raw_events": [envelope(chat, rid, dispatch)],
        "interactions": [{"request_id": False, "kind": "bad", "request": {}}]}, status=400)
    assert list(h.ctx.objects.list_keys(prefix)) == before
    page = api(h, "GET", f"/v1/chats/{chat['id']}/events", x.alice)
    assert page["events"] == [] and page["high_watermark"] == 0
    report(h, rid, "raw-events", {"raw_events": [envelope(chat, rid, dispatch)]})
    assert len(list(h.ctx.objects.list_keys(prefix))) == len(before) + 1


def test_upload_savepoint_rollback_keeps_outer_batch():
    from awb_cp.team.chat_native import _write_batch, locked_chat
    h, x, chat, rid, dispatch = native_setup()
    prefix = f"team/chat-events/{chat['id']}/"
    with h.ctx.session() as s:
        c, run = locked_chat(s, chat["id"]), s.get(tm.TeamRun, rid)
        _write_batch(h.ctx, s, c, run, [envelope(chat, rid, dispatch)])
        outer_keys = list(h.ctx.objects.list_keys(prefix))
        with pytest.raises(ValueError):
            with s.begin_nested():
                _write_batch(h.ctx, s, c, run, [envelope(chat, rid, dispatch, 2)])
                raise ValueError("rollback inner")
        assert list(h.ctx.objects.list_keys(prefix)) == outer_keys
    assert list(h.ctx.objects.list_keys(prefix)) == outer_keys


@pytest.mark.parametrize("scope", ["chat", "space"])
def test_delete_cleans_raw_objects_and_private_indexes(scope):
    h, x, chat, rid, dispatch = native_setup()
    report(h, rid, "raw-events", {"raw_events": [envelope(chat, rid, dispatch)]})
    with h.ctx.session() as s:
        keys = list(s.scalars(select(tm.TeamChatEventBatch.object_key).where(tm.TeamChatEventBatch.chat_id == chat["id"])))
    path = f"/v1/chats/{chat['id']}" if scope == "chat" else "/v1/spaces/tsp"
    api(h, "DELETE", path, x.alice)
    with h.ctx.session() as s:
        assert s.scalar(select(tm.TeamChatEventBatch).where(tm.TeamChatEventBatch.chat_id == chat["id"])) is None
    assert all(not h.ctx.objects.exists(key) for key in keys)


def multi_turn_history(h, chat, rid, dispatch):
    report(h, rid, "start", {"generation": dispatch["generation"], "session_id": "root"})
    frames = []
    for index in range(1, 4):
        tid = f"t{index}"
        snapshot = {"session_id": "team-chat-" + chat["id"], "run_id": rid,
                    "commit": str(index) * 40, "anchor_id": f"native-turn:{tid}:before"}
        frames.extend([
            ("outbound", {"method": "turn/start", "params": {"threadId": "root", "input": [{"type": "text", "text": tid}]}}),
            ("inbound", {"type": "team_native_turn_started", "native_turn_id": tid, "file_snapshot": snapshot}),
            ("inbound", {"method": "item/completed", "params": {"threadId": "child", "turnId": "child-turn",
                "item": {"type": "agentMessage", "text": "child"}}}),
            ("inbound", {"method": "item/completed", "params": {"threadId": "root", "turnId": tid,
                "item": {"type": "agentMessage", "text": tid}}}),
            ("inbound", {"method": "turn/completed", "params": {"threadId": "root", "turn": {"id": tid}}}),
            ("inbound", {"type": "team_native_turn_completed", "native_turn_id": tid,
                "file_snapshot": {**snapshot, "commit": str(index + 3) * 40, "anchor_id": f"native-turn:{tid}:after"}}),
        ])
    raw = [envelope(chat, rid, dispatch, i, frame, direction) for i, (direction, frame) in enumerate(frames, 1)]
    report(h, rid, "raw-events", {"raw_events": raw})
    return raw


@pytest.mark.parametrize("seq,kind,keep,first,commit", [
    (1, "user", None, True, "1" * 40),
    (7, "user", "t1", False, "2" * 40),
    (10, "assistant", "t2", False, "5" * 40),
])
def test_native_boundary_exact_raw_seq_to_command(monkeypatch, seq, kind, keep, first, commit):
    h, x, chat, rid, dispatch = native_setup("codex")
    multi_turn_history(h, chat, rid, dispatch)
    body = {"type": "rollback", "request_id": "exact", "expected_revision": 1,
            "anchor": {"kind": kind, "seq": seq, "session_id": "root", "run_id": rid,
                       "turn_id": keep, "thread_start": first}}
    api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, body)
    sent = next(c for c in poll(h, [rid]) if c["type"] == "chat_command")["command"]["anchor"]
    assert sent["turn_id"] == keep and sent["thread_start"] is first
    assert sent["mode"] == ("before" if kind == "user" else "after")
    assert sent["file_snapshot"]["commit"] == commit
    from types import SimpleNamespace
    from websockets.sync import client
    from awb_node.team.engines import CodexTurn, TurnRequest
    from unittest.mock import MagicMock
    connection = MagicMock()
    connection.__enter__.return_value = connection
    monkeypatch.setattr(client, "unix_connect", lambda *a, **kw: connection)
    request = TurnRequest(session_key="control", cwd="/workspace", model="m", prompt="", brief="", env={}, mcp_servers={})
    native = CodexTurn(codex=SimpleNamespace(ensure_daemon=lambda _: None, control_socket=lambda _: "/socket"),
                       operator=SimpleNamespace(id="op"), req=request, sink=SimpleNamespace(), shell_env={})
    monkeypatch.setattr(native, "_reader", lambda: None)
    monkeypatch.setattr(native, "_send", lambda _: None)
    calls = []
    def call(method, params, *args):
        calls.append((method, params))
        return {"thread": {"id": "new-native-thread"}}
    monkeypatch.setattr(native, "_call", call)
    native.control({"type": "rollback", "anchor": sent})
    method, params = next((m, p) for m, p in calls if m.startswith("thread/"))
    assert method == ("thread/start" if first else "thread/fork")
    if not first:
        assert params["lastTurnId"] == keep and params["threadId"] == "root"
    with h.ctx.session() as s:
        turns = s.get(tm.TeamRun, rid).context_json["native_turns"]
        assert [t["user_seq"] for t in turns] == [1, 7, 13]
        assert [t["completed_seq"] for t in turns] == [6, 12, 18]


@pytest.mark.parametrize("seq,kind,keep", [(7, None, "t1"), (7, "assistant", "t1"),
                                         (9, "assistant", "t2"), (7, "user", "t2")])
def test_native_boundary_rejects_kind_child_and_target_turn_as_prior(seq, kind, keep):
    h, x, chat, rid, dispatch = native_setup("codex")
    multi_turn_history(h, chat, rid, dispatch)
    api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, {
        "type": "rollback", "request_id": "invalid", "expected_revision": 1,
        "anchor": {"seq": seq, "kind": kind, "session_id": "root", "run_id": rid, "turn_id": keep}}, status=400)


def test_native_boundary_old_multi_turn_never_uses_run_start_end():
    h, x, chat, rid, dispatch = native_setup("codex")
    raw = multi_turn_history(h, chat, rid, dispatch)
    with h.ctx.session() as s:
        from awb_cp.team.chat_native import native_turns
        rows = [{**row, "seq": row["run_seq"]} for row in raw if not row["event"].get("type", "").startswith("team_")]
        assert native_turns(rows, rid, {"file_snapshot": {"commit": "run-start"},
                                      "file_snapshot_end": {"commit": "run-end"}}) == []


@pytest.mark.parametrize("source_engine", ["claude", "codex"])
def test_native_boundary_prior_never_crosses_engine_or_thread(source_engine):
    h, x, chat, rid, dispatch = native_setup(source_engine)
    if source_engine == "codex":
        multi_turn_history(h, chat, rid, dispatch)
        prior_turn = "t3"
    else:
        report(h, rid, "start", {"generation": dispatch["generation"], "session_id": "foreign"})
        frames = [("outbound", {"type": "user", "uuid": "foreign-user"}),
                  ("inbound", {"type": "team_native_turn_started", "native_turn_id": "foreign-user", "file_snapshot": None}),
                  ("inbound", {"type": "assistant", "uuid": "foreign-assistant", "session_id": "foreign"}),
                  ("inbound", {"type": "team_native_turn_completed", "native_turn_id": "foreign-user", "file_snapshot": None})]
        report(h, rid, "raw-events", {"raw_events": [envelope(chat, rid, dispatch, i, event, direction)
               for i, (direction, event) in enumerate(frames, 1)]})
        prior_turn = "foreign-user"
    report(h, rid, "complete", {"generation": dispatch["generation"], "session_id": "foreign"})
    with h.ctx.session() as s:
        s.get(tm.TeamEmployee, x.emp).engine = "codex"
    new_id = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "new session"})["run_id"]
    new_dispatch = next(c["run"] for c in poll(h) if c["type"] == "run")
    report(h, new_id, "start", {"generation": new_dispatch["generation"], "session_id": "new-root"})
    frames = [("outbound", {"method": "turn/start", "params": {"threadId": "new-root"}}),
              ("inbound", {"type": "team_native_turn_started", "native_turn_id": "new-turn", "file_snapshot": None})]
    reported = report(h, new_id, "raw-events", {"raw_events": [envelope(chat, new_id, new_dispatch, i, event, direction)
                      for i, (direction, event) in enumerate(frames, 1)]})
    anchor = {"kind": "user", "seq": reported["next_cursor"] - len(frames) + 1, "session_id": "new-root", "run_id": new_id}
    api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, {
        "type": "rollback", "request_id": "wrong-lineage", "expected_revision": 1,
        "anchor": {**anchor, "turn_id": prior_turn}}, status=400)
    api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, {
        "type": "rollback", "request_id": "new-lineage", "expected_revision": 1,
        "anchor": {**anchor, "thread_start": True}})
    sent = next(c for c in poll(h, [new_id]) if c["type"] == "chat_command")["command"]["anchor"]
    assert sent["turn_id"] is None and sent["thread_start"] is True
    assert sent["file_restore_available"] is False


def test_native_boundary_fork_preserves_target_snapshots_and_can_fork_again():
    h, x, chat, rid, dispatch = native_setup("codex")
    multi_turn_history(h, chat, rid, dispatch)
    first = api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, {
        "type": "fork", "request_id": "snapshot-fork", "expected_revision": 1,
        "anchor": {"kind": "assistant", "seq": 10, "session_id": "root", "run_id": rid, "turn_id": "t2"}})
    sent = next(c for c in poll(h, [rid]) if c["type"] == "chat_command")["command"]
    target = sent["target_chat_id"]
    mappings = [{"source": snap, "target": {**snap, "session_id": "team-chat-" + target,
                  "commit": str(index + 1) * 40}} for index, snap in enumerate(sent["history_snapshots"])]
    ack_command(h, first, {"session_id": "fork-root", "target_chat_id": target, "snapshot_map": mappings})
    copied = api(h, "GET", f"/v1/chats/{target}/events", x.alice)["events"]
    cloned_id = copied[0]["run_id"]
    assert cloned_id != rid
    for event in copied:
        snap = event["event"].get("file_snapshot")
        if snap:
            assert snap["session_id"] == "team-chat-" + target and snap["run_id"] == cloned_id
    second = api(h, "POST", f"/v1/chats/{target}/commands", x.alice, {
        "type": "fork", "request_id": "again", "expected_revision": 1,
        "anchor": {"kind": "assistant", "seq": 10, "session_id": "root", "run_id": cloned_id, "turn_id": "t2"}})
    again = next(c for c in poll(h, [rid]) if c["type"] == "chat_command")["command"]
    assert second["status"] == "pending"
    assert again["anchor"]["file_snapshot"]["session_id"] == "team-chat-" + target
    assert again["anchor"]["file_snapshot"]["run_id"] == cloned_id
    assert len(again["history_snapshots"]) == 4


def test_visible_output_direction_and_lifecycle():
    assert visible_event({"direction": "inbound", "event": {"method": "item/agentMessage/delta", "params": {"delta": "a"}}})
    assert not visible_event({"direction": "outbound", "event": {"method": "turn/start"}})
    for kind in ("system", "team_run_started", "team_run_finished", "team_branch_reset"):
        assert not visible_event({"direction": "inbound", "event": {"type": kind}})


@pytest.mark.parametrize("control_session", ["root", "fork-root"])
def test_native_boundary_fork_user_prior_in_source_and_target_lineage(control_session):
    h, x, chat, rid, dispatch = native_setup("codex")
    multi_turn_history(h, chat, rid, dispatch)
    first = api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, {
        "type": "fork", "request_id": "initial", "expected_revision": 1,
        "anchor": {"kind": "assistant", "seq": 10, "session_id": "root", "run_id": rid, "turn_id": "t2"}})
    command = next(c for c in poll(h, [rid]) if c["type"] == "chat_command")["command"]
    target = command["target_chat_id"]
    mappings = [{"source": snap, "target": {**snap, "session_id": "team-chat-" + target,
        "commit": str(i + 1) * 40}} for i, snap in enumerate(command["history_snapshots"])]
    ack_command(h, first, {"session_id": "fork-root", "target_chat_id": target, "snapshot_map": mappings})
    copied = api(h, "GET", f"/v1/chats/{target}/events", x.alice)["events"]
    api(h, "POST", f"/v1/chats/{target}/commands", x.alice, {
        "type": "rollback", "request_id": "prior", "expected_revision": 1,
        "anchor": {"kind": "user", "seq": 7, "session_id": control_session,
                   "run_id": copied[0]["run_id"], "turn_id": "t1"}})
    sent = next(c for c in poll(h, [rid]) if c["type"] == "chat_command")["command"]["anchor"]
    assert sent["turn_id"] == "t1" and sent["thread_start"] is False
    assert sent["file_snapshot"]["session_id"] == "team-chat-" + target


def test_native_boundary_legacy_single_turn_fork_keeps_cp_owned_completion():
    h, x, chat, rid, dispatch = native_setup("codex")
    snapshot = {"session_id": "team-chat-" + chat["id"], "run_id": rid, "commit": "a" * 40}
    report(h, rid, "start", {"generation": dispatch["generation"], "session_id": "root", "file_snapshot": snapshot})
    frames = [("outbound", {"method": "turn/start", "params": {"threadId": "root"}}),
              ("inbound", {"method": "item/completed", "params": {"threadId": "root", "turnId": "t1",
                  "item": {"type": "agentMessage", "text": "legacy answer"}}}),
              ("inbound", {"method": "turn/completed", "params": {"threadId": "root", "turn": {"id": "t1"}}})]
    report(h, rid, "raw-events", {"raw_events": [envelope(chat, rid, dispatch, i, event, direction)
           for i, (direction, event) in enumerate(frames, 1)]})
    end = {**snapshot, "commit": "b" * 40}
    report(h, rid, "complete", {"generation": dispatch["generation"], "session_id": "root", "file_snapshot_end": end})
    first = api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, {
        "type": "fork", "request_id": "legacy", "expected_revision": 1,
        "anchor": {"kind": "assistant", "seq": 2, "session_id": "root", "run_id": rid, "turn_id": "t1"}})
    command = next(c for c in poll(h, [rid]) if c["type"] == "chat_command")["command"]
    target = command["target_chat_id"]
    mappings = [{"source": snap, "target": {**snap, "session_id": "team-chat-" + target,
                 "commit": str(i + 1) * 40}} for i, snap in enumerate(command["history_snapshots"])]
    ack_command(h, first, {"session_id": "fork-root", "target_chat_id": target, "snapshot_map": mappings})
    copied = api(h, "GET", f"/v1/chats/{target}/events", x.alice)["events"]
    assert len(copied) == 2
    api(h, "POST", f"/v1/chats/{target}/commands", x.alice, {
        "type": "fork", "request_id": "legacy-again", "expected_revision": 1,
        "anchor": {"kind": "assistant", "seq": 2, "session_id": "fork-root",
                   "run_id": copied[0]["run_id"], "turn_id": "t1"}})
    sent = next(c for c in poll(h, [rid]) if c["type"] == "chat_command")["command"]
    assert sent["anchor"]["file_snapshot"]["session_id"] == "team-chat-" + target
    assert len(sent["history_snapshots"]) == 2


def test_event_page_reads_only_its_page_without_locking_chat(monkeypatch):
    """W-1080 的服务端部分：读一页不全量扫历史、不锁对话行，否则会挡住节点上报、流式输出一阵一阵。"""
    from awb_cp.team import chat_native
    h, x, chat, rid, dispatch = native_setup()
    for seq in (1, 2, 3):
        report(h, rid, "raw-events", {"raw_events": [envelope(chat, rid, dispatch, seq=seq)]})
    api(h, "GET", f"/v1/chats/{chat['id']}/events", x.alice)  # 首读完成旧数据迁移
    monkeypatch.setattr(chat_native, "all_events", lambda *a, **k: pytest.fail("读一页不该全量扫历史"))
    monkeypatch.setattr(chat_native, "locked_chat", lambda *a, **k: pytest.fail("读一页不该锁对话行"))
    reads = []
    real = h.ctx.objects.get_bytes
    monkeypatch.setattr(h.ctx.objects, "get_bytes", lambda key: reads.append(key) or real(key))
    page = api(h, "GET", f"/v1/chats/{chat['id']}/events?after_seq=1&limit=1", x.alice)
    assert [e["seq"] for e in page["events"]] == [2] and page["high_watermark"] == 3
    assert "branch_visible_run_ids" not in page
    assert len(reads) == 1, reads


def object_counts(h, monkeypatch):
    counts = {"get": [], "put": []}
    get, put = h.ctx.objects.get_bytes, h.ctx.objects.put_bytes
    def counted_get(key):
        counts["get"].append(key)
        return get(key)
    def counted_put(key, data, **kwargs):
        counts["put"].append((key, data))
        return put(key, data, **kwargs)
    monkeypatch.setattr(h.ctx.objects, "get_bytes", counted_get)
    monkeypatch.setattr(h.ctx.objects, "put_bytes", counted_put)
    return counts


@pytest.mark.parametrize("engine", ["claude", "codex"])
@pytest.mark.parametrize("workspace_type", ["scratch", "ssh"])
def test_control_history_loaded_once_per_stage_and_fork_batches_contiguous_runs(monkeypatch, engine, workspace_type):
    """W-1130：对象 GET 随源批次数线性增长，PUT 随连续 run 分组而非事件数增长。"""
    h, x, chat, rid, dispatch = native_setup(engine)
    sid, runs, originals = "native-source", [], []
    for index in range(3):
        if index:
            rid = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": f"q{index}"})["run_id"]
            dispatch = next(c["run"] for c in poll(h) if c["type"] == "run")
        runs.append(rid)
        report(h, rid, "start", {"generation": dispatch["generation"], "session_id": sid})
        tid = f"u{index}"
        user = ({"type": "user", "uuid": tid, "session_id": sid, "message": {"content": tid}}
                if engine == "claude" else {"method": "turn/start", "params": {"threadId": sid}})
        assistant = ({"type": "assistant", "uuid": f"a{index}", "session_id": sid, "message": {"content": "answer"}}
                     if engine == "claude" else {"method": "item/completed", "params": {
                         "threadId": sid, "turnId": tid, "item": {"type": "agentMessage", "text": "answer"}}})
        frames = [("outbound", user),
                  ("inbound", {"type": "team_native_turn_started", "native_turn_id": tid, "file_snapshot": None}),
                  ("inbound", assistant),
                  ("inbound", {"type": "team_native_turn_completed", "native_turn_id": tid, "file_snapshot": None})]
        originals.extend(event for _, event in frames)
        report(h, rid, "raw-events", {"raw_events": [envelope(chat, rid, dispatch, i, event, direction)
               for i, (direction, event) in enumerate(frames, 1)]})
        report(h, rid, "complete", {"generation": dispatch["generation"], "session_id": sid})
    counts = object_counts(h, monkeypatch)
    from awb_cp.team import chat_native
    native_sizes, real_native = [], chat_native.native_turns
    def counted_native(events, run_id, context):
        assert all(e["run_id"] == run_id for e in events), "native_turns must receive only this run's events"
        native_sizes.append(len(events))
        return real_native(events, run_id, context)
    monkeypatch.setattr(chat_native, "native_turns", counted_native)
    current, anchor_run, session_id, revision = chat["id"], rid, sid, 1
    expected_batches = 3
    for round_index, kind in enumerate(("fork", "fork", "rollback", "rollback")):
        counts["get"].clear(); counts["put"].clear()
        anchor = {"kind": "assistant", "seq": 11, "run_id": anchor_run, "session_id": session_id,
                  **({"user_uuid": "u2", "assistant_uuid": "a2"} if engine == "claude" else {"turn_id": "u2"})}
        command = api(h, "POST", f"/v1/chats/{current}/commands", x.alice, {
            "type": kind, "request_id": f"count-{round_index}", "expected_revision": revision, "anchor": anchor})
        assert len(counts["get"]) == expected_batches
        counts["get"].clear()
        sent = next(c["command"] for c in poll(h) if c["type"] == "chat_command")
        assert len(counts["get"]) == expected_batches
        counts["get"].clear()
        if kind == "fork":
            target = sent["target_chat_id"]
            ack_command(h, command, {"session_id": "fork-" + str(round_index), "target_chat_id": target,
                "workspace_spec": {"type": workspace_type, "workspace": "independent-" + target,
                                   **({"host_id": "ssh-host", "path": "/remote/project"} if workspace_type == "ssh" else {})}})
            assert len(counts["get"]) == expected_batches
            assert len(counts["put"]) == 3
            batches = [json.loads(data) for _, data in counts["put"]]
            assert [len(batch) for batch in batches] == [4, 4, 4]
            assert all(len({e["run_id"] for e in batch}) == 1 for batch in batches)
            copied = [e for batch in batches for e in batch]
            assert [e["seq"] for e in copied] == list(range(1, 13))
            assert [e["run_seq"] for e in copied] == [1, 2, 3, 4] * 3
            assert [e["event"] for e in copied] == originals
            assert all(e["chat_id"] == target and e["generation"] != dispatch["generation"] for e in copied)
            assert not set(runs) & {e["run_id"] for e in copied}
            current, anchor_run, session_id = target, copied[-1]["run_id"], "fork-" + str(round_index)
        else:
            ack_command(h, command, {"session_id": session_id})
            assert len(counts["get"]) == expected_batches
            assert len(counts["put"]) == 1
            expected_batches += 1
            revision += 1
    assert native_sizes and max(native_sizes) == 4


@pytest.mark.parametrize("max_events,max_bytes,expected_sizes", [
    (2, 1100, [2, 1, 1, 1, 1]),
    (2000, 500, [1, 1, 1, 1, 1, 1]),
])
def test_fork_batch_limits_preserve_oversized_event_and_interleaved_run_order(
        monkeypatch, max_events, max_bytes, expected_sizes):
    from awb_cp.team import chat_native
    h, x, chat, rid, dispatch = native_setup()
    counts = object_counts(h, monkeypatch)
    monkeypatch.setattr(chat_native, "_FORK_BATCH_MAX_EVENTS", max_events)
    monkeypatch.setattr(chat_native, "_FORK_BATCH_MAX_BYTES", max_bytes)
    rows = [envelope(chat, rid, dispatch, index + 1, {"type": "assistant", "text": text})
            for index, text in enumerate(("small", "small", "巨" * 1500, "small", "small", "small"))]
    # 同一个 run 稍后再出现也不能跨过别的 run 合并、打乱 chat seq。
    rows[4]["run_id"] = "another-run"
    with h.ctx.session() as s:
        c = chat_native.locked_chat(s, chat["id"])
        chat_native._write_fork_batches(h.ctx, s, c, rows)
    batches = [json.loads(data) for _, data in counts["put"]]
    assert [e["event"] for batch in batches for e in batch] == [e["event"] for e in rows]
    assert [e["seq"] for batch in batches for e in batch] == list(range(1, 7))
    assert [len(batch) for batch in batches] == expected_sizes
    for (_, data), batch in zip(counts["put"], batches):
        assert len(data) <= max_bytes or (len(batch) == 1 and batch[0]["event"]["text"] == "巨" * 1500)
        assert len({e["run_id"] for e in batch}) == 1


def test_fork_failed_ack_rolls_back_all_uploaded_batches_and_can_retry(monkeypatch):
    h, x, chat, rid, dispatch = native_setup()
    report(h, rid, "start", {"generation": dispatch["generation"], "session_id": "sdk"})
    seqs = report_control_history(h, chat, rid, dispatch, [envelope(chat, rid, dispatch)])
    command = api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, {
        "type": "fork", "request_id": "failed-batch", "expected_revision": 1,
        "anchor": {"kind": "assistant", "seq": seqs[0], "session_id": "sdk", "run_id": rid,
                   "user_uuid": "u1", "assistant_uuid": "a1"}})
    sent = next(c["command"] for c in poll(h) if c["type"] == "chat_command")
    target = sent["target_chat_id"]
    from awb_cp.team import chat_native
    monkeypatch.setattr(chat_native, "_FORK_BATCH_MAX_EVENTS", 2)
    real_publish = chat_native._publish
    def fail_after_second_batch(session, c, name, payload):
        if c.id == target and payload.get("seq") == 4:
            raise ValueError("failure after multiple uploads")
        return real_publish(session, c, name, payload)
    monkeypatch.setattr(chat_native, "_publish", fail_after_second_batch)
    result = {"session_id": "fork-sdk", "target_chat_id": target}
    with pytest.raises(ValueError, match="failure after multiple uploads"):
        ack_command(h, command, result)
    assert list(h.ctx.objects.list_keys(f"team/chat-events/{target}/")) == []
    with h.ctx.session() as s:
        assert s.get(tm.TeamChatCommand, command["command_id"]).status == "pending"
        assert not list(s.scalars(select(tm.TeamChatEventBatch).where(tm.TeamChatEventBatch.chat_id == target)))
        assert not list(s.scalars(select(tm.TeamRun).where(tm.TeamRun.chat_id == target)))
        assert s.get(tm.TeamChat, target).high_watermark == 0
    monkeypatch.setattr(chat_native, "_publish", real_publish)
    ack_command(h, command, result)
    assert len(list(h.ctx.objects.list_keys(f"team/chat-events/{target}/"))) == 2


@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_fork_batch_retains_target_owned_snapshots_media_and_patch_without_changing_source(monkeypatch, engine):
    h, x, chat, rid, dispatch = native_setup(engine)
    report(h, rid, "start", {"generation": dispatch["generation"], "session_id": "sdk", "work_dir": "/source"})
    before = {"session_id": "team-chat-" + chat["id"], "run_id": rid,
              "commit": "before", "anchor_id": "native-turn:u:before"}
    after = {**before, "commit": "after", "anchor_id": "native-turn:u:after"}
    media = {"type": "team_media", "source_path": "image.png", "path": "/source/media.png"}
    state = {"type": "team_turn_change_state", "native_turn_id": "u", "record_id": "a" * 64,
             "digest": "b" * 64, "workspace_state": "applied", "is_reversible": True}
    user = {"type": "user", "uuid": "u", "session_id": "sdk", "message": {"content": "question"}}
    assistant = {"type": "assistant", "uuid": "a", "session_id": "sdk", "message": {"content": "answer"}}
    if engine == "codex":
        user = {"method": "turn/start", "params": {"threadId": "sdk"}}
        assistant = {"method": "item/completed", "params": {"threadId": "sdk", "turnId": "u",
                     "item": {"type": "agentMessage", "text": "answer"}}}
    frames = [("outbound", user),
              ("inbound", {"type": "team_native_turn_started", "native_turn_id": "u", "file_snapshot": before}),
              ("inbound", media), ("inbound", assistant),
              ("inbound", {"type": "team_native_turn_completed", "native_turn_id": "u", "file_snapshot": after}),
              ("inbound", {"type": "team_turn_change_set", "native_turn_id": "u", "cwd": "/source", "diff": "raw-diff"}),
              ("inbound", state)]
    report(h, rid, "raw-events", {"raw_events": [envelope(chat, rid, dispatch, i, event, direction)
           for i, (direction, event) in enumerate(frames, 1)]})
    source = api(h, "GET", f"/v1/chats/{chat['id']}/events", x.alice)
    counts = object_counts(h, monkeypatch)
    command = api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, {
        "type": "fork", "request_id": "owned-batch", "expected_revision": 1,
        "anchor": {"kind": "assistant", "seq": 4, "session_id": "sdk", "run_id": rid,
                   **({"user_uuid": "u", "assistant_uuid": "a"} if engine == "claude" else {"turn_id": "u"})}})
    assert len(counts["get"]) == 1
    counts["get"].clear()
    sent = next(c["command"] for c in poll(h) if c["type"] == "chat_command")
    assert len(counts["get"]) == 1
    assert sent["history_snapshots"] == [before, after]
    assert sent["history_media"] == [media]
    assert sent["history_patches"] == [{k: state[k] for k in ("record_id", "digest", "native_turn_id")}]
    target = sent["target_chat_id"]
    mapped_state = {**state, "record_id": "c" * 64, "digest": "d" * 64}
    mapped_media = {**media, "path": "/target/media.png", "source_path": "ignored-by-cp.png"}
    counts["get"].clear()
    ack_command(h, command, {"session_id": "fork-sdk", "target_chat_id": target,
        "snapshot_map": [{"source": snap, "target": {**snap, "session_id": "team-chat-" + target,
                          "commit": "target-" + snap["commit"]}} for snap in (before, after)],
        "patch_map": [{"source": sent["history_patches"][0], "event": mapped_state}],
        "media_map": [{"source": media, "event": mapped_media}]})
    assert len(counts["get"]) == 1 and len(counts["put"]) == 1
    copied = json.loads(counts["put"][0][1])
    clone_id = copied[0]["run_id"]
    assert len(copied) == 7 and copied[3]["event"] == assistant
    assert copied[2]["event"] == {**mapped_media, "source_path": media["source_path"]}
    assert copied[-1]["event"] == mapped_state
    assert copied[-2]["event"]["cwd"] == "/fork-workspaces/" + target
    for index in (1, 4):
        snapshot = copied[index]["event"]["file_snapshot"]
        assert snapshot["session_id"] == "team-chat-" + target and snapshot["run_id"] == clone_id
        assert snapshot["commit"].startswith("target-")
    with h.ctx.session() as s:
        turn = s.get(tm.TeamRun, clone_id).context_json["native_turns"][0]
        assert turn["before"] == copied[1]["event"]["file_snapshot"]
        assert turn["after"] == copied[4]["event"]["file_snapshot"]
    assert api(h, "GET", f"/v1/chats/{chat['id']}/events", x.alice) == source


def _batches(h, chat_id):
    with h.ctx.session() as s:
        return [(b.first_seq, b.last_seq, b.run_id, b.object_key, b.compacted, b.visible_output)
                for b in s.scalars(select(tm.TeamChatEventBatch).where(tm.TeamChatEventBatch.chat_id == chat_id)
                                   .order_by(tm.TeamChatEventBatch.first_seq))]


def _all_pages(h, x, chat_id):
    return api(h, "GET", f"/v1/chats/{chat_id}/events?limit=2000", x.alice)["events"]


@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_finished_turn_batches_compacted_history_unchanged_old_objects_deleted_after_grace(engine):
    """节点每 0.1 秒一报、一报一个对象；轮次结束后台合并成大对象，历史逐条不变，旧对象过了宽限期才删。"""
    from awb_cp.team import chat_native
    h, x, chat, rid, dispatch = native_setup(engine)
    raw = [envelope(chat, rid, dispatch, i, {"type": "assistant", "uuid": f"a{i}",
                                             "message": {"content": [{"type": "text", "text": f"t{i}"}]}})
           for i in range(1, 31)]
    for item in raw:  # 30 次上报 → 30 个批次
        report(h, rid, "raw-events", {"raw_events": [item]})
    report(h, rid, "complete", {"generation": dispatch["generation"], "output": "done"})
    # 第二轮还在跑：它的批次不动
    rid2 = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "again"})["run_id"]
    dispatch2 = next(c["run"] for c in poll(h) if c["type"] == "run")
    for i in range(1, 4):
        report(h, rid2, "raw-events", {"raw_events": [envelope(chat, rid2, dispatch2, i)]})
    before, old = _all_pages(h, x, chat["id"]), _batches(h, chat["id"])
    assert len([b for b in old if b[2] == rid]) == 30

    chat_native.compact_due(h.ctx)

    after = _batches(h, chat["id"])
    first_turn = [b for b in after if b[2] == rid]
    assert [(b[0], b[1], b[4], b[5]) for b in first_turn] == [(1, 30, True, True)]
    assert [b for b in after if b[2] == rid2] == [b for b in old if b[2] == rid2]  # 在跑的一轮不合并、不标记
    assert _all_pages(h, x, chat["id"]) == before
    assert api(h, "GET", f"/v1/chats/{chat['id']}/events?after_seq=10&limit=5", x.alice)["events"] == before[10:15]
    # 节点重发已收过的事件照旧去重
    report(h, rid, "raw-events", {"raw_events": raw[-1:]})
    assert _batches(h, chat["id"]) == after
    # 宽限期内旧对象还在（合并那一刻正在读的请求读得到），过了才删
    old_keys = [b[3] for b in old if b[2] == rid]
    chat_native.purge_trash(h.ctx)
    assert all(h.ctx.objects.exists(k) for k in old_keys)
    with h.ctx.session() as s:
        for row in s.scalars(select(tm.TeamChatEventTrash)):
            row.delete_after = "2000-01-01T00:00:00Z"
    chat_native.purge_trash(h.ctx)
    assert not any(h.ctx.objects.exists(k) for k in old_keys)
    assert h.ctx.objects.exists(first_turn[0][3])
    with h.ctx.session() as s:
        assert s.scalar(select(tm.TeamChatEventTrash)) is None
    assert _all_pages(h, x, chat["id"]) == before
    # 再跑一轮没有新东西可合并
    chat_native.compact_due(h.ctx)
    assert _batches(h, chat["id"]) == after


def test_compaction_reads_far_fewer_objects_for_control_commands(monkeypatch):
    """回滚要读整段历史：合并前每个批次一次 GET，合并后每轮一次。"""
    from awb_cp.team import chat_native
    h, x, chat, rid, dispatch = native_setup()
    sid = "native-session"
    report(h, rid, "start", {"generation": dispatch["generation"], "session_id": sid})
    frames = [("outbound", {"type": "user", "uuid": "u1", "session_id": sid, "message": {"content": "u1"}}),
              ("inbound", {"type": "team_native_turn_started", "native_turn_id": "u1", "file_snapshot": None}),
              *[("inbound", {"type": "stream_event", "event": {"delta": f"d{i}"}}) for i in range(20)],
              ("inbound", {"type": "assistant", "uuid": "a1", "session_id": sid, "message": {"content": "answer"}}),
              ("inbound", {"type": "team_native_turn_completed", "native_turn_id": "u1", "file_snapshot": None})]
    for i, (direction, event) in enumerate(frames, 1):
        report(h, rid, "raw-events", {"raw_events": [envelope(chat, rid, dispatch, i, event, direction)]})
    report(h, rid, "complete", {"generation": dispatch["generation"], "session_id": sid})
    chat_native.compact_due(h.ctx)
    counts = object_counts(h, monkeypatch)
    anchor = {"kind": "assistant", "seq": len(frames) - 1, "run_id": rid, "session_id": sid,
              "user_uuid": "u1", "assistant_uuid": "a1"}
    api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice,
        {"type": "rollback", "request_id": "r1", "expected_revision": 1, "anchor": anchor})
    assert len(counts["get"]) == 1


def test_compaction_abandons_new_objects_when_chat_is_deleted_midway(monkeypatch):
    from awb_cp.team import chat_native
    h, x, chat, rid, dispatch = native_setup()
    for i in range(1, 6):
        report(h, rid, "raw-events", {"raw_events": [envelope(chat, rid, dispatch, i)]})
    report(h, rid, "complete", {"generation": dispatch["generation"], "output": "done"})
    put = h.ctx.objects.put_bytes

    def put_then_delete_chat(key, data, **kwargs):
        put(key, data, **kwargs)
        api(h, "DELETE", f"/v1/chats/{chat['id']}", x.alice)

    monkeypatch.setattr(h.ctx.objects, "put_bytes", put_then_delete_chat)
    chat_native.compact_chat(h.ctx, chat["id"])
    assert list(h.ctx.objects.list_keys(f"team/chat-events/{chat['id']}/")) == []


@pytest.mark.parametrize("change", ["chat_archived", "employee_archived", "invoke_revoked"])
def test_native_commands_rejected_once_chat_is_no_longer_writable(change):
    """对话 / 员工归档、或调用权限被收回（还能看但不能调用）以后，回答交互这类原生命令一律不入队。"""
    h = TeamHarness()
    x = setup(h)
    user = x.carol if change == "invoke_revoked" else x.alice  # carol 是空间管理员：员工改成私有后仍看得到
    chat = new_chat(h, x, user) if change == "invoke_revoked" else new_chat(h, x)
    rid = api(h, "POST", f"/v1/chats/{chat['id']}/messages", user, {"content": "question"})["run_id"]
    dispatch = poll(h)[0]["run"]
    report(h, rid, "raw-events", {"generation": dispatch["generation"], "raw_events": [],
        "interactions": [{"request_id": 17, "kind": "approval", "request": {"method": "approval", "id": 17}}]})
    interaction = api(h, "GET", f"/v1/chats/{chat['id']}/interactions", user)["interactions"][0]
    with h.ctx.session() as s:
        if change == "chat_archived":
            s.get(tm.TeamChat, chat["id"]).status = "archived"
        elif change == "employee_archived":
            s.get(tm.TeamEmployee, x.emp).archived_at = "2026-11-12T00:00:00Z"
        else:
            s.get(tm.TeamEmployee, x.emp).access = "private"
    body = {"request_id": "k", "expected_revision": 1, "type": "reply",
            "interaction_id": interaction["id"], "response": {"decision": "allow"}}
    r = h.client.post(f"/team/v1/chats/{chat['id']}/commands", json=body, headers=user["headers"])
    assert r.status_code in (403, 409), r.text
    with h.ctx.session() as s:
        assert s.scalar(select(tm.TeamChatCommand).where(tm.TeamChatCommand.chat_id == chat["id"])) is None


def test_edit_resend_keeps_the_original_messages_attachments():
    """编辑重发只改文字：原消息带的截图 / 文件照旧挂在新消息上，下一轮也看得到。"""
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x)
    r = h.client.post("/team/v1/spaces/tsp/blobs", content=b"png", headers={**x.alice["headers"], "X-Filename": "shot.png",
                                                                         "Content-Type": "image/png"})
    blob = r.json()["result"]["id"]
    rid = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "看这张图", "attachment_ids": [blob]})["run_id"]
    dispatch = poll(h)[0]["run"]
    report(h, rid, "start", {"generation": dispatch["generation"], "session_id": "sdk-real"})
    raw = [envelope(chat, rid, dispatch), envelope(chat, rid, dispatch, 2,
           {"type": "user", "uuid": "u2", "message": {"content": "看这张图"}}, "outbound")]
    seqs = report_control_history(h, chat, rid, dispatch, raw)
    command = api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, {
        "type": "edit_resend", "request_id": "edit-att", "expected_revision": 1, "text": "看这张图，重点看左上角",
        "anchor": {"kind": "user", "session_id": "sdk-real", "run_id": rid, "seq": seqs[1], "user_uuid": "u2", "assistant_uuid": "a1"}})
    ack_command(h, command, {"session_id": "sdk-real", "resume_anchor": {"session_id": "sdk-real", "fresh": True}})
    with h.ctx.session() as s:
        edited = s.scalar(select(tm.TeamChatMessage).where(tm.TeamChatMessage.chat_id == chat["id"],
                                                           tm.TeamChatMessage.content == "看这张图，重点看左上角"))
        assert [a.blob_id for a in s.scalars(select(tm.TeamAttachment).where(
            tm.TeamAttachment.chat_message_id == edited.id))] == [blob]


def test_forked_runs_do_not_count_usage_again():
    """分叉为继承历史克隆的运行不是又跑了一次：用量记 0，员工 / 空间用量不会每分叉一次就多算一遍。"""
    h, x, chat, rid, dispatch = native_setup()
    report(h, rid, "start", {"generation": dispatch["generation"], "session_id": "sdk-real"})
    with h.ctx.session() as s:
        run = s.get(tm.TeamRun, rid)
        run.input_tokens, run.output_tokens, run.cache_read_tokens, run.cache_creation_tokens = 100, 50, 10, 5
    seqs = report_control_history(h, chat, rid, dispatch, [envelope(chat, rid, dispatch)])
    command = api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, {
        "type": "fork", "request_id": "fork-usage", "expected_revision": 1,
        "anchor": {"kind": "assistant", "user_uuid": "u1", "session_id": "sdk-real", "run_id": rid, "seq": seqs[0], "assistant_uuid": "a1"}})
    target = next(c for c in poll(h, [rid]) if c["type"] == "chat_command")["command"]["target_chat_id"]
    ack_command(h, command, {"session_id": "sdk-fork", "target_chat_id": target})
    with h.ctx.session() as s:
        clones = list(s.scalars(select(tm.TeamRun).where(tm.TeamRun.chat_id == target)))
        assert clones and all((c.input_tokens, c.output_tokens, c.cache_read_tokens, c.cache_creation_tokens) == (0, 0, 0, 0)
                              for c in clones)
        assert s.get(tm.TeamRun, rid).input_tokens == 100


def test_fork_explicitly_shares_only_the_selected_inline_media_blobs():
    from awb_cp.team.blobs import save_blob

    h, x, chat, rid, dispatch = native_setup()
    report(h, rid, "start", {"generation": dispatch["generation"], "session_id": "sdk", "work_dir": "/source"})
    with h.ctx.session() as s:
        def save(name):
            return save_blob(s, h.ctx, space_id="tsp", filename=name, content_type="image/png",
                             data=b"synthetic image", created_by_type="employee", created_by_id=x.emp,
                             run_id=rid).id
        visible_id, unreferenced_id = save("visible.png"), save("unreferenced.png")
    media = {"type": "team_media", "source_path": "visible.png", "path": "", "blob_id": visible_id}
    seqs = report_control_history(h, chat, rid, dispatch, [
        envelope(chat, rid, dispatch, event=media),
        envelope(chat, rid, dispatch, seq=2, event={
            "type": "assistant", "uuid": "a1", "message": {"content": [{"type": "text", "text": "answer"}]},
        }),
    ])
    command = api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, {
        "type": "fork", "request_id": "inline-media-fork", "expected_revision": 1,
        "anchor": {"kind": "assistant", "session_id": "sdk", "run_id": rid, "seq": seqs[1],
                   "user_uuid": "u1", "assistant_uuid": "a1"},
    })
    sent = next(c["command"] for c in poll(h) if c["type"] == "chat_command")
    target = sent["target_chat_id"]
    ack_command(h, command, {"session_id": "fork-sdk", "target_chat_id": target,
                             "media_map": [{"source": sent["history_media"][0], "event": media}]})
    with h.ctx.session() as s:
        bindings = s.scalars(select(tm.TeamAttachment)
            .join(tm.TeamChatMessage, tm.TeamAttachment.chat_message_id == tm.TeamChatMessage.id)
            .where(tm.TeamChatMessage.chat_id == target)).all()
        assert [(binding.blob_id, binding.embedded) for binding in bindings] == [(visible_id, True)]
        assert unreferenced_id not in {binding.blob_id for binding in bindings}

    api(h, "DELETE", f"/v1/chats/{chat['id']}", x.alice)
    response = h.client.get(f"/team/v1/blobs/{visible_id}", headers=x.alice["headers"])
    assert response.content == b"synthetic image"
    for user, blob in [(x.carol, visible_id), (x.alice, unreferenced_id)]:
        assert h.client.get(f"/team/v1/blobs/{blob}", headers=user["headers"]).status_code == 404


@pytest.mark.parametrize("source_project", [None, "tpj"])
def test_legacy_control_dispatch_uses_selected_run_provenance(source_project):
    h, x, chat, rid, dispatch = native_setup()
    cwd = "/data/operators/employee/workspaces/team-chat-legacy"
    report(h, rid, "start", {"generation": dispatch["generation"], "session_id": "legacy-sdk", "work_dir": cwd})
    seqs = report_control_history(h, chat, rid, dispatch, [envelope(chat, rid, dispatch)])
    with h.ctx.session() as session:
        run = session.get(tm.TeamRun, rid)
        context = dict(run.context_json or {})
        context.pop("runtime_project_id")
        dispatch = context["chat_dispatch"]
        context["chat_dispatch"] = {**dispatch, "workspace": {**dispatch["workspace"], "project_id": source_project}}
        run.context_json = context
    receipt = api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, {
        "request_id": "legacy-control", "expected_revision": 1, "type": "rollback",
        "legacy_native_history": {"run_id": "unrelated", "work_dir": "/unrelated"},
        "anchor": {"kind": "assistant", "user_uuid": "u1", "session_id": "legacy-sdk", "run_id": rid,
                   "seq": seqs[0], "assistant_uuid": "a1"},
    })
    dispatched = [item["command"] for item in poll(h, [rid]) if item["type"] == "chat_command"]
    if source_project:
        assert not dispatched
        status = api(h, "GET", f"/v1/chats/{chat['id']}/commands/{receipt['command_id']}", x.alice)
        assert status["status"] == "failed"
        return
    assert dispatched[0]["legacy_native_history"] == {
        "run_id": rid, "session_id": "legacy-sdk", "work_dir": cwd, "project_id": None,
    }

def test_late_fork_ack_after_project_change_discards_target():
    h, x, chat, rid, dispatch = native_setup()
    report(h, rid, "start", {"generation": dispatch["generation"], "session_id": "sdk"})
    seqs = report_control_history(h, chat, rid, dispatch, [envelope(chat, rid, dispatch)])
    command = api(h, "POST", f"/v1/chats/{chat['id']}/commands", x.alice, {
        "type": "fork", "request_id": "move-inflight", "expected_revision": 1,
        "anchor": {"kind": "assistant", "session_id": "sdk", "run_id": rid, "seq": seqs[0],
                   "user_uuid": "u1", "assistant_uuid": "a1"},
    })
    sent = next(item["command"] for item in poll(h, [rid]) if item["type"] == "chat_command")
    endpoint = f"/team/node/v1/chat-commands/{command['command_id']}/permission"
    headers = h.default_node["headers"]
    assert h.client.post(endpoint, headers=headers).json()["result"] == {"allowed": True}
    project_id = api(h, "POST", "/v1/spaces/tsp/projects", x.alice, {"title": "New project"})["id"]
    api(h, "PATCH", f"/v1/chats/{chat['id']}", x.alice, {"project_id": project_id})
    target = sent["target_chat_id"]
    ack_command(h, command, {"session_id": "fork-sdk", "target_chat_id": target})
    assert h.client.post(endpoint, headers=headers).json()["result"] == {"allowed": False}
    status = api(h, "GET", f"/v1/chats/{chat['id']}/commands/{command['command_id']}", x.alice)
    assert status["status"] == "failed"
    with h.ctx.session() as session:
        assert session.get(tm.TeamChat, target) is None
