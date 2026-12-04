"""Current-turn delivery and persistent follow-ups exercise the actual Team endpoints."""
from __future__ import annotations

from datetime import timedelta

import pytest

from awb_cp.team import chat_wakeups, models as tm
from awb_cp.team.core import iso, now_dt
from team_harness import TeamHarness
from test_team_chat import api, new_chat, node, poll, setup


def running(h, cid, user, content="Original request"):
    accepted = api(h, "POST", f"/v1/chats/{cid}/messages", user, {"content": content})
    commands = poll(h)
    dispatch = next(c["run"] for c in commands if c["type"] == "run" and c["run"]["run_id"] == accepted["run_id"])
    node(h, f"runs/{accepted['run_id']}/start", {})
    return dispatch


def tool(h, dispatch, name, arguments, status=200):
    response = h.client.post("/team/node/v1/tool", json={
        "token": dispatch["run_token"], "name": name, "args": arguments,
    }, headers=h.default_node["headers"])
    assert response.status_code == status, response.text
    return response.json().get("result")


@pytest.mark.parametrize("engine", ("claude", "codex"))
@pytest.mark.parametrize("outcome", ("accepted", "rejected", "ended"))
def test_steer_delivers_once_or_requeues_original_text(engine, outcome):
    h = TeamHarness()
    try:
        x = setup(h)
        with h.ctx.session() as session:
            session.get(tm.TeamEmployee, x.emp).engine = engine
        cid = new_chat(h, x)["id"]
        dispatch = running(h, cid, x.alice)
        rid = dispatch["run_id"]
        assert api(h, "GET", f"/v1/chats/{cid}/pending", x.alice)["can_supplement"]
        body = {"content": "Please include this", "request_id": "same-request", "steer": True}
        sent = api(h, "POST", f"/v1/chats/{cid}/messages", x.alice, body)
        assert sent["steered"] and not sent["queued"] and sent["run_id"] == rid
        assert api(h, "POST", f"/v1/chats/{cid}/messages", x.alice, body) == sent
        queued = api(h, "POST", f"/v1/chats/{cid}/messages", x.alice, {
            "content": "[chosen](slash://skill/tsk_other)", "steer": True,
        })
        assert queued["queued"] and not queued["steered"] and queued["run_id"] != rid

        if outcome != "ended":
            commands = [c for c in poll(h, (rid,)) if c["type"] == "steer"]
            assert len(commands) == 1
            command = commands[0]
            assert command["run_id"] == rid and "Please include this" in command["text"]
            response = h.client.post(f"/team/node/v1/supplements/{command['supplement_id']}/ack",
                                     json={"delivered": outcome == "accepted"}, headers=h.default_node["headers"])
            assert response.status_code == 200
            assert response.json()["result"]["status"] == ("delivered" if outcome == "accepted" else "rejected")
        node(h, f"runs/{rid}/complete", {"output": "Original answer"})
        h.ctx.services["chat"].settle_guidance()
        messages = api(h, "GET", f"/v1/chats/{cid}/messages", x.alice)["messages"]
        original = [m for m in messages if m["content"] == body["content"]]
        assert [m["id"] for m in original] == [sent["message"]["id"]]
        if outcome == "accepted":
            assert original[0]["run_id"] == rid
        else:
            next_run = next(c["run"] for c in poll(h) if c["type"] == "run")
            assert next_run["run_id"] == original[0]["run_id"] and next_run["run_id"] != queued["run_id"]
            assert body["content"] in next_run["prompt"]
    finally:
        h.close()


def test_reminder_fires_once_in_originating_chat_and_rechecks_access(monkeypatch):
    h = TeamHarness()
    try:
        x = setup(h)
        cid = new_chat(h, x, x.bob)["id"]
        first = running(h, cid, x.bob, "Get back to me")
        base = now_dt()
        monkeypatch.setattr(chat_wakeups, "now_dt", lambda: base)
        row = tool(h, first, "chat_wakeup_create", {
            "title": "Time to report", "instruction": "Reply with the conclusion", "after_seconds": 60,
        })
        assert row["status"] == "active" and row["source_message_id"]
        assert api(h, "GET", f"/v1/chats/{cid}/wakeups", x.bob)[0]["id"] == row["id"]
        summary = "/v1/spaces/tsp/chats/wakeups-summary"
        assert api(h, "GET", summary, x.bob) == {cid: 1}
        assert api(h, "GET", summary, x.carol) == {}
        api(h, "GET", f"/v1/chats/{cid}/wakeups", x.carol, status=403)
        node(h, f"runs/{first['run_id']}/complete", {"output": "I'll follow up", "session_id": "original"})
        monkeypatch.setattr(chat_wakeups, "now_dt", lambda: base + timedelta(seconds=61))
        h.ctx.services["chat_wakeups"].tick()
        h.ctx.services["chat_wakeups"].tick()
        [fired] = api(h, "GET", f"/v1/chats/{cid}/wakeups", x.bob)
        assert fired["status"] == "fired"
        assert api(h, "GET", summary, x.bob) == {}
        with h.ctx.session() as session:
            session.get(tm.TeamEmployee, x.emp).access = "private"
        commands = poll(h)
        assert not [c for c in commands if c["type"] == "run"]
        with h.ctx.session() as session:
            assert session.get(tm.TeamRun, fired["last_run_id"]).status == "cancelled"
        assert [e["type"] for e in h.events_for(x.bob, type_="chat:wakeup")] == ["chat:wakeup", "chat:wakeup"]
        assert not h.events_for(x.carol, type_="chat:wakeup")
    finally:
        h.close()


def test_condition_queues_in_same_chat_and_archive_cancels_follow_ups():
    h = TeamHarness()
    try:
        x = setup(h)
        issue = api(h, "POST", "/v1/spaces/tsp/issues", x.alice, {"title": "Wait for this"})
        cid = new_chat(h, x)["id"]
        first = running(h, cid, x.alice, "Let me know when ready")
        reminder = tool(h, first, "chat_wakeup_create", {
            "title": "Future reminder", "instruction": "Check again", "after_seconds": 60,
        })
        scheduled = tool(h, first, "chat_wakeup_create", {
            "title": "Work is ready", "instruction": "Summarize", "condition": {
                "type": "issue", "issue_id": issue["id"], "status": "in_review",
            },
        })
        assert scheduled["status"] == "active"
        h.ctx.services["chat_wakeups"].tick()
        assert not [c for c in poll(h, (first["run_id"],)) if c["type"] == "run"]
        node(h, f"runs/{first['run_id']}/complete", {"output": "Waiting", "session_id": "original"})
        api(h, "PATCH", f"/v1/issues/{issue['id']}", x.alice, {"status": "in_review"})
        h.ctx.services["chat_wakeups"].tick()
        [second] = [c["run"] for c in poll(h) if c["type"] == "run"]
        assert second["chat_id"] == cid and second["resume"]["session_id"] == "original"
        assert "Summarize" in second["prompt"] and "in_review" in second["prompt"]
        assert "Let me know when ready" in second["prompt"]
        node(h, f"runs/{second['run_id']}/start", {})
        node(h, f"runs/{second['run_id']}/complete", {"output": "Ready"})
        msgs = api(h, "GET", f"/v1/chats/{cid}/messages", x.alice)["messages"]
        assert [(m["role"], m["content"]) for m in msgs] == [
            ("user", "Let me know when ready"), ("assistant", "Waiting"), ("assistant", "Ready"),
        ]
        assert msgs[-1]["wakeup_id"] == scheduled["id"]
        api(h, "PATCH", f"/v1/chats/{cid}/archive", x.alice, {"archived": True})
        status = {row["id"]: row["status"] for row in api(h, "GET", f"/v1/chats/{cid}/wakeups", x.alice)}
        assert status[reminder["id"]] == "cancelled" and status[scheduled["id"]] == "fired"
    finally:
        h.close()


@pytest.mark.parametrize(("kind", "withdraw"), (("issue_reply", "bob"), ("run", "alice"), ("pull_request", "alice")))
def test_private_conditions_require_the_requester_and_employee_owner(kind, withdraw):
    h = TeamHarness()
    try:
        x = setup(h)
        project = api(h, "POST", "/v1/spaces/tsp/projects", x.carol, {
            "title": "Restricted work", "visibility": "private", "member_ids": [x.alice["id"], x.bob["id"]],
        })
        issue = api(h, "POST", "/v1/spaces/tsp/issues", x.carol, {
            "title": "Target", "project_id": project["id"],
        })
        cid = new_chat(h, x, x.bob)["id"]
        dispatch = running(h, cid, x.bob)
        with h.ctx.session() as session:
            session.add(tm.TeamRun(
                id="watched", space_id="tsp", employee_id=x.emp, kind="issue", status="completed",
                context_json={"access_project_ids": [project["id"]]}, engine="claude", created_at=iso(),
            ))
            session.add(tm.TeamPullRequest(
                id="observed-pr", space_id="tsp", connection_id="git", repo="test/example", number=1,
                created_at=iso(), updated_at=iso(), state="merged",
            ))
            session.add(tm.TeamIssuePullRequest(issue_id=issue["id"], pull_request_id="observed-pr", linked_at=iso()))
        condition = {
            "issue_reply": {"type": "issue_reply", "issue_id": issue["id"]},
            "run": {"type": "run", "run_id": "watched"},
            "pull_request": {"type": "pull_request", "repo": "test/example", "number": 1, "event": "merged"},
        }[kind]
        args = {"title": "Follow up", "instruction": "Report what happened", "condition": condition}
        row = tool(h, dispatch, "chat_wakeup_create", args)
        other = getattr(x, withdraw)
        api(h, "DELETE", f"/v1/projects/{project['id']}/members/{other['id']}", x.carol)
        tool(h, dispatch, "chat_wakeup_create", args, 404)
        h.ctx.services["chat_wakeups"].tick()
        [settled] = api(h, "GET", f"/v1/chats/{cid}/wakeups", x.bob)
        assert settled["id"] == row["id"] and settled["status"] == "cancelled" and settled["last_run_id"] is None
    finally:
        h.close()
