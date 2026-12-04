"""账号迁移的两段流式管道：节点把请求体读成同步流，控制面把上一段响应原样转给下一段。

节点侧：``request.stream()`` 只能在事件循环上推进，迁移代码跑在 worker 线程里按行 / 按块
读，读的期间事件循环不能被卡住（别的用户的流式输出、心跳都在上面）。

控制面侧：几十 GB 的内容不能读进内存或落盘，请求体必须是边读边发的 chunked，而且
发送块要够大（http.client 默认 8KB 一块，30GB 是四百万次小写）。
"""

from __future__ import annotations

import asyncio
import http.server
import io
import threading
import urllib.error
import urllib.request

from awb_cp.app import _NODE_TRANSFER_OPENER, _TRANSFER_BLOCK, _ProgressReader
from awb_node.app import _request_reader


class _FakeRequest:
    def __init__(self, chunks: list[bytes]) -> None:
        self._chunks = chunks

    async def stream(self):
        for chunk in self._chunks:
            await asyncio.sleep(0)
            yield chunk


def test_request_reader_reassembles_lines_across_chunks_without_blocking_the_loop() -> None:
    chunks = [b'["home","d"', b',0]\n["work', b'spaces","d",0]\n', b"", b"tail-without-newline"]

    async def main() -> tuple[list[bytes], int]:
        loop = asyncio.get_running_loop()
        ticks = 0
        done = False

        async def ticker() -> None:
            nonlocal ticks
            while not done:
                ticks += 1
                await asyncio.sleep(0.001)

        def work() -> list[bytes]:
            reader = _request_reader(_FakeRequest(chunks), loop)
            lines = []
            while True:
                line = reader.readline()
                if not line:
                    return lines
                lines.append(line)
                threading.Event().wait(0.02)  # 慢消费者：读的期间事件循环照常转

        task = asyncio.create_task(ticker())
        lines = await asyncio.to_thread(work)
        done = True
        await task
        return lines, ticks

    lines, ticks = asyncio.run(main())
    assert lines == [b'["home","d",0]\n', b'["workspaces","d",0]\n', b"tail-without-newline"]
    assert ticks >= 10


def test_transfer_opener_streams_a_readable_body_as_large_chunks() -> None:
    received: dict = {}

    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_POST(self) -> None:
            received["encoding"] = self.headers.get("Transfer-Encoding")
            sizes, body = [], bytearray()
            while True:
                size = int(self.rfile.readline().strip(), 16)
                if size == 0:
                    self.rfile.readline()
                    break
                sizes.append(size)
                body += self.rfile.read(size)
                self.rfile.readline()
            received["sizes"], received["body"] = sizes, bytes(body)
            self.send_response(200)
            self.send_header("Content-Length", "2")
            self.end_headers()
            self.wfile.write(b"{}")

        def log_message(self, *_args) -> None:
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        payload = bytes(range(256)) * (3 * _TRANSFER_BLOCK // 256 + 7)
        progress: list[int] = []
        body = _ProgressReader(io.BytesIO(payload), progress.append)
        request = urllib.request.Request(f"http://127.0.0.1:{server.server_port}/x", data=body, method="POST")
        with _NODE_TRANSFER_OPENER.open(request, timeout=10) as response:
            assert response.read() == b"{}"
    finally:
        server.shutdown()

    assert received["encoding"] == "chunked"
    assert received["body"] == payload
    assert max(received["sizes"]) == _TRANSFER_BLOCK
    assert progress[-1] == len(payload)


def _serve_once(handle) -> http.server.ThreadingHTTPServer:
    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_POST(self) -> None:
            handle(self)
            self.close_connection = True

        def log_message(self, *_args) -> None:
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def _post_endless_body(port: int) -> object:
    # 远超 socket 缓冲区：节点拒收后这边一定还在发
    body = io.BytesIO(bytes(256 * 1024 * 1024))
    request = urllib.request.Request(f"http://127.0.0.1:{port}/stage", data=body, method="POST")
    return _NODE_TRANSFER_OPENER.open(request, timeout=10)


def test_transfer_opener_reads_the_node_error_when_node_rejects_mid_body() -> None:
    def reject(handler) -> None:
        handler.rfile.read(64 * 1024)
        payload = b'{"error": "[Errno 28] No space left on device", "code": "transfer_failed"}'
        handler.send_response(400)
        handler.send_header("Content-Length", str(len(payload)))
        handler.send_header("Connection", "close")
        handler.end_headers()
        handler.wfile.write(payload)
        handler.wfile.flush()

    server = _serve_once(reject)
    try:
        try:
            _post_endless_body(server.server_port)
        except urllib.error.HTTPError as exc:
            assert exc.code == 400
            assert b"No space left on device" in exc.read()
        else:
            raise AssertionError("node rejection was not surfaced")
    finally:
        server.shutdown()


def test_transfer_opener_reports_disconnect_when_node_drops_without_reply() -> None:
    server = _serve_once(lambda handler: handler.rfile.read(64 * 1024))
    try:
        try:
            _post_endless_body(server.server_port)
        except urllib.error.HTTPError:
            raise
        except OSError:
            pass
        else:
            raise AssertionError("dropped connection was not surfaced")
    finally:
        server.shutdown()
