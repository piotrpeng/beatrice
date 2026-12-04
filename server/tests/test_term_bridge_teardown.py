"""bridge_websocket 的收尾行为：shell 先死时必须主动下发 exit 帧。

改动前这里是 `asyncio.gather(ws_to_pty(), pty_to_ws())` —— gather 会一直等到
`ws_to_pty` 从 `websocket.receive()` 返回，而那一侧只在客户端自己断开时才返回。
于是 shell 先死（用户敲 exit、被平台按上限回收）时 finally 永远进不去：exit 帧发
不出去、WS 也不关，桌面看到一条「看着还活着、其实已经死了」的终端。

这个用例把「pty 侧先结束 → exit 帧仍要送达」钉住：用一个假 websocket 与一个立即
EOF 的假 PTY，断言 exit 帧在**客户端没断开**的情况下就到达。
"""

from __future__ import annotations

import asyncio
import os
import unittest
from typing import Any
from unittest.mock import MagicMock

from awb_node.session.term import CLOSE_REASON_CAPACITY, TermHost, TermSession


class _FakeWebSocket:
    """最小 websocket 替身：记录发出的帧，receive() 永不主动返回（模拟连着但不发话）。"""

    def __init__(self) -> None:
        self.sent: list[Any] = []
        self.closed = False
        self.accepted = False

    async def accept(self) -> None:
        self.accepted = True

    async def send_json(self, payload: Any) -> None:
        self.sent.append(payload)

    async def send_bytes(self, _payload: bytes) -> None:
        raise AssertionError("本用例不应有 PTY 输出")

    async def receive(self) -> dict[str, Any]:
        # 客户端一直连着、也不发消息 —— 正是改动前会卡死 finally 的那个状态。
        await asyncio.sleep(3600)
        return {"type": "websocket.disconnect"}

    async def close(self, code: int | None = None) -> None:
        self.closed = True


class _EofPty:
    """PTY 替身：立刻 EOF（等价于 shell 已经跑完退出）。"""

    def __init__(self) -> None:
        self.killed = False

    def onData(self, _cb: Any) -> Any:  # noqa: N802 - 对齐 node-pty 形状
        return MagicMock()

    def onExit(self, _cb: Any) -> Any:  # noqa: N802
        return MagicMock()


class BridgeTeardownTest(unittest.IsolatedAsyncioTestCase):
    async def test_exit_frame_is_sent_while_client_stays_connected(self) -> None:
        host = TermHost(settings=MagicMock(), store=MagicMock())
        ws = _FakeWebSocket()

        session = MagicMock()
        session.master_fd = 123
        session.pid = 4242
        session.proc = MagicMock()
        session.proc.poll.return_value = 0
        session.cols = 80
        session.rows = 24
        session.closed = False
        session.close_reason = None

        def _close(reason: str | None = None) -> None:
            # 与真实 TermSession.close 同语义：只在传了原因时覆盖，
            # 否则保留调用方（淘汰路径）此前打上的标记。
            session.closed = True
            if reason is not None:
                session.close_reason = reason

        session.close.side_effect = _close

        host.open_session = MagicMock(return_value=session)  # type: ignore[method-assign]
        # PTY 侧读一次就 EOF → pty_to_ws 立刻结束；同时给会话打上平台回收标记，
        # 模拟「第 9 条终端把这条顶掉」。
        async def _emit_eof_then_mark(_session: TermSession) -> bytes | None:
            session.close_reason = CLOSE_REASON_CAPACITY
            return None

        host._read_master = staticmethod(_emit_eof_then_mark)  # type: ignore[method-assign]

        await asyncio.wait_for(
            host.bridge_websocket(ws, MagicMock(id="op_test"), workspace="default"),
            timeout=10,
        )

        exits = [f for f in ws.sent if isinstance(f, dict) and f.get("type") == "exit"]
        self.assertEqual(len(exits), 1, f"exit 帧应在客户端未断开时送达，实收 {ws.sent}")
        self.assertEqual(exits[0]["code"], 0)
        # 平台回收必须带 reason，否则前端会把它渲染成「进程已退出」（像崩溃）。
        self.assertEqual(exits[0]["reason"], CLOSE_REASON_CAPACITY)
        self.assertTrue(ws.closed, "收尾后应关闭 WS")
        session.close.assert_called_once()

    async def test_platform_close_wakes_an_idle_selector(self) -> None:
        read_fd, write_fd = os.pipe()
        session = TermSession("op_test", "default", read_fd, 0, None, 80, 24)
        reading = asyncio.create_task(TermHost._read_master(session))
        try:
            await asyncio.sleep(0)
            self.assertIsNotNone(session.on_close)
            await asyncio.to_thread(session.close, CLOSE_REASON_CAPACITY)
            self.assertIsNone(await asyncio.wait_for(reading, 1))
            self.assertEqual(session.close_reason, CLOSE_REASON_CAPACITY)
        finally:
            session.close()
            os.close(write_fd)

    async def test_ordinary_exit_omits_reason(self) -> None:
        host = TermHost(settings=MagicMock(), store=MagicMock())
        ws = _FakeWebSocket()

        session = MagicMock()
        session.master_fd = 124
        session.pid = 4243
        session.proc = MagicMock()
        session.proc.poll.return_value = 0
        session.close_reason = None

        host.open_session = MagicMock(return_value=session)  # type: ignore[method-assign]
        async def eof(_session: TermSession) -> None:
            return None

        host._read_master = eof  # type: ignore[method-assign]

        await asyncio.wait_for(
            host.bridge_websocket(ws, MagicMock(id="op_test"), workspace="default"),
            timeout=10,
        )

        exits = [f for f in ws.sent if isinstance(f, dict) and f.get("type") == "exit"]
        self.assertEqual(len(exits), 1)
        # shell 自己退的：不带 reason，前端走原来的「进程已退出」文案。
        self.assertNotIn("reason", exits[0])


    async def test_open_session_runs_off_the_event_loop_thread(self) -> None:
        # open_session 查库、spawn 进程，必须在线程里跑，不能卡住全节点共用的事件循环。
        import threading

        host = TermHost(settings=MagicMock(), store=MagicMock())
        session = MagicMock()
        session.master_fd = 125
        session.proc = MagicMock()
        session.proc.poll.return_value = 0
        session.close_reason = None
        seen: dict[str, int] = {}

        def _open(*_a, **_k):
            seen["open"] = threading.get_ident()
            return session

        host.open_session = _open  # type: ignore[method-assign]
        async def eof(_session: TermSession) -> None:
            return None

        host._read_master = eof  # type: ignore[method-assign]
        await asyncio.wait_for(
            host.bridge_websocket(_FakeWebSocket(), MagicMock(id="op_test"), workspace="default"),
            timeout=10,
        )
        self.assertNotEqual(seen["open"], threading.get_ident())

if __name__ == "__main__":
    unittest.main()
