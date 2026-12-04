"""T-27: Drop the successful send reply and reattach to the original Claude turn."""

import socket
import uuid

import pytest

from bridge import BridgeError, ClaudeBridge, pick_cheap_model
from lab import Node, acc_name, fake
from test_agent_dialog import CLAUDE_BIN, _cwd_for


class DropSendReplyBridge(ClaudeBridge):
    def __init__(self, *args):
        self.send_id = None
        self.last_seq = 0
        self.dropped_reply = False
        super().__init__(*args)

    def _send_raw(self, frame):
        if frame.get("method") == "query/send":
            self.send_id = frame["id"]
        super()._send_raw(frame)

    def _handle(self, frame):
        if frame.get("type") == "response" and frame.get("id") == self.send_id and not frame.get("error"):
            self.dropped_reply = True
            self._ws.socket.shutdown(socket.SHUT_RDWR)
            return
        if frame.get("method") == "query/event":
            self.last_seq = frame["params"]["seq"]
        super()._handle(frame)


@pytest.mark.case("T-27")
def test_t27_claude_send_receipt_survives_transport_drop(me: Node, workspace: str) -> None:
    session_id = acc_name("claude-reconnect")
    sid = me.must("session_create", {
        "workspace": workspace, "title": session_id, "engine": "claude",
    })["id"]
    input_uuid = str(uuid.uuid4())
    marker_file = "acc-claude-reconnect.txt"
    answer = acc_name("claude-reconnect-answer")

    first = DropSendReplyBridge(me.url, me.token)
    reconnected = None
    started = False
    try:
        first.hello()
        first.request("query/start", {
            "sessionId": session_id, "awbSessionId": sid, "cwd": _cwd_for(me, workspace),
            "model": pick_cheap_model(me, "claude-code"), "env": {},
            "permissionMode": "bypassPermissions",
            "extraOptions": {"pathToClaudeCodeExecutable": CLAUDE_BIN},
        })
        started = True
        with pytest.raises(BridgeError) as failure:
            first.request("query/send", {
                "sessionId": session_id,
                "message": {"type": "user", "uuid": input_uuid, "message": {
                    "role": "user",
                    "content": fake({"sleep": 3, "bash": f"printf x >> {marker_file}"}, {"text": answer}),
                }},
            }, timeout=15)
        assert failure.value.code == "CONN_CLOSED"
        assert first.dropped_reply

        reconnected = ClaudeBridge(me.url, me.token)
        reconnected.hello()
        attached = reconnected.request("session/attach", {
            "sessionId": session_id, "awbSessionId": sid, "sinceSeq": first.last_seq,
        })
        assert attached["alive"]
        assert not attached["replayLossy"]
        assert attached["lastAcceptedInputUuid"] == input_uuid
        turn = reconnected.drain_turn(timeout=45)
        assert answer in turn["text"]
        assert turn["result"]["subtype"] == "success"
        assert me.must("fs_read", {"workspace": workspace, "path": marker_file})["content"] == "x"
    finally:
        try:
            if started:
                cleanup = reconnected
                if cleanup is None or cleanup.closed:
                    cleanup = ClaudeBridge(me.url, me.token)
                    reconnected = cleanup
                    cleanup.hello()
                cleanup.request("query/close", {"sessionId": session_id})
        finally:
            first.close()
            if reconnected:
                reconnected.close()
