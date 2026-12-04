"""Tests for the /ssh-fs helper bridge: control frames ↔ helper ops ↔ events.

The bridge talks to the helper over a unix socket, which only exists on the
Linux execution node; these tests replace that connection with an in-memory
stream pair so the frame/op contract can be asserted on any platform.
"""

from __future__ import annotations

import asyncio
import json
import unittest
from typing import Any

import awb_node.tools.sshhelper as sshhelper
from awb_node.tools.sshhelper import bridge_ssh_fs_websocket


class FakeWebSocket:
    """Minimal WebSocket surface: scripted inbound frames, captured outbound."""

    def __init__(self, inbound: list[dict[str, Any]]) -> None:
        self.accepted = False
        self.sent: list[dict[str, Any]] = []
        self._queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        for frame in inbound:
            self._queue.put_nowait({"type": "websocket.receive", "text": json.dumps(frame)})

    async def accept(self) -> None:
        self.accepted = True

    async def receive(self) -> dict[str, Any]:
        return await self._queue.get()

    async def send_json(self, payload: dict[str, Any]) -> None:
        self.sent.append(payload)

    async def close(self, code: int = 1000) -> None:
        self._queue.put_nowait({"type": "websocket.disconnect"})


class FakeHelperHost:
    def ensure(self, _op: Any) -> str:  # noqa: ANN401 - test double
        return "/tmp/fake-helper.sock"


class _FakeWriter:
    """Captures what the bridge sends to the helper."""

    def __init__(self, on_line: Any) -> None:
        self._on_line = on_line

    def write(self, data: bytes) -> None:
        for line in data.decode("utf-8").splitlines():
            if line.strip():
                self._on_line(json.loads(line))

    async def drain(self) -> None:
        return None

    def close(self) -> None:
        return None

    async def wait_closed(self) -> None:
        return None


class SshFsBridgeTest(unittest.IsolatedAsyncioTestCase):
    async def _run_bridge(
        self, inbound: list[dict[str, Any]], replies: list[dict[str, Any]]
    ) -> tuple[FakeWebSocket, list[dict[str, Any]]]:
        """Drive the bridge with a scripted helper reply stream."""
        received: list[dict[str, Any]] = []

        async def fake_open_unix_connection(_path: str) -> tuple[Any, Any]:
            reader = asyncio.StreamReader()

            async def feed() -> None:
                for reply in replies:
                    reader.feed_data((json.dumps(reply) + "\n").encode("utf-8"))
                    await asyncio.sleep(0)
                # Keep the stream open so the bridge's read loop does not end
                # before the assertions run.
                await asyncio.sleep(5)

            asyncio.create_task(feed())
            return reader, _FakeWriter(received.append)

        original = getattr(asyncio, "open_unix_connection", None)
        # Windows has no unix-socket API at all, so this attribute may be
        # absent; setattr works either way and we restore by deleting when it
        # did not exist before.
        asyncio.open_unix_connection = fake_open_unix_connection  # type: ignore[attr-defined]
        try:
            ws = FakeWebSocket(inbound)
            task = asyncio.create_task(
                bridge_ssh_fs_websocket(FakeHelperHost(), ws, object())  # type: ignore[arg-type]
            )
            for _ in range(100):
                await asyncio.sleep(0.01)
                if len(received) >= len(replies):
                    break
            await ws.close()
            try:
                await asyncio.wait_for(task, timeout=2)
            except (asyncio.TimeoutError, asyncio.CancelledError):
                task.cancel()
            return ws, received
        finally:
            if original is None:
                del asyncio.open_unix_connection  # type: ignore[attr-defined]
            else:
                asyncio.open_unix_connection = original  # type: ignore[attr-defined]

    async def test_watch_open_maps_to_fs_watch_start(self) -> None:
        ws, received = await self._run_bridge(
            [{"type": "watch_open", "host": "web-1", "path": "/srv/app", "hideMetaFiles": False}],
            [{"id": 1, "ok": True, "data": {"ok": True}}],
        )
        self.assertTrue(received, "bridge sent no request to the helper")
        self.assertEqual(received[0]["op"], "fs_watch_start")
        self.assertEqual(received[0]["args"]["host"], "web-1")
        self.assertEqual(received[0]["args"]["path"], "/srv/app")
        self.assertFalse(received[0]["args"]["hide_meta_files"])
        self.assertTrue(ws.accepted)

    async def test_search_start_ack_carries_search_id(self) -> None:
        ws, received = await self._run_bridge(
            [{"type": "search_start", "host": "web-1", "path": "/srv", "query": "needle"}],
            [{"id": 1, "ok": True, "data": {"searchId": "abc-123"}}],
        )
        self.assertEqual(received[0]["op"], "fs_search_start")
        self.assertEqual(received[0]["args"]["query"], "needle")
        # The ack is how the desktop learns the id to filter events by.
        acks = [f for f in ws.sent if f.get("type") == "search_ack"]
        self.assertTrue(acks)
        self.assertEqual(acks[0]["searchId"], "abc-123")

    async def test_fs_event_push_is_forwarded_as_event_frame(self) -> None:
        ws, _received = await self._run_bridge(
            [{"type": "watch_open", "host": "web-1", "path": "/srv"}],
            [
                {"id": 1, "ok": True, "data": {"ok": True}},
                {
                    "push": "fs_event",
                    "host": "web-1",
                    "event": "fileTree",
                    "data": {"path": "/srv", "type": "add", "relPath": "src/a.ts"},
                },
            ],
        )
        events = [f for f in ws.sent if f.get("type") == "event"]
        self.assertTrue(events, "fileTree push was not forwarded")
        self.assertEqual(events[0]["event"], "fileTree")
        self.assertEqual(events[0]["host"], "web-1")
        self.assertEqual(events[0]["data"]["relPath"], "src/a.ts")

    async def test_helper_error_is_forwarded_as_error_frame(self) -> None:
        ws, _received = await self._run_bridge(
            [{"type": "search_start", "host": "web-1", "path": "/srv", "query": "x"}],
            [{"id": 1, "ok": False, "code": "RG_UNAVAILABLE", "message": "no rg"}],
        )
        errors = [f for f in ws.sent if f.get("type") == "error"]
        self.assertTrue(errors)
        self.assertEqual(errors[0]["code"], "RG_UNAVAILABLE")

    async def test_watch_close_maps_to_fs_watch_stop(self) -> None:
        _ws, received = await self._run_bridge(
            [
                {"type": "watch_open", "host": "web-1", "path": "/srv"},
                {"type": "watch_close", "host": "web-1", "path": "/srv"},
            ],
            [
                {"id": 1, "ok": True, "data": {"ok": True}},
                {"id": 2, "ok": True, "data": {"ok": True}},
            ],
        )
        self.assertEqual([r["op"] for r in received], ["fs_watch_start", "fs_watch_stop"])


if __name__ == "__main__":
    unittest.main()
