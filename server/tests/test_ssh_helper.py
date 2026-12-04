"""Unit tests for the per-operator SSH helper client (sshhelper.py)."""

from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace

import pytest

pytestmark = pytest.mark.skipif(os.name == "nt", reason="SSH helper daemon uses AF_UNIX")

from awb_common.config import Settings
from awb_node.tools.sshhelper import SshHelperError, SshHelperHost


def _operator(tmp_path: Path) -> SimpleNamespace:
    root = tmp_path / "operators" / "brady"
    (root / "home").mkdir(parents=True)
    return SimpleNamespace(
        id="brady",
        name="brady",
        personal_root=str(root),
        home_dir=str(root / "home"),
        unix_user="awb_brady",
        unix_uid=30003,
        unix_gid=30003,
    )


class _FakeDaemon:
    """Accepts one NDJSON request per connection and replies with `reply`."""

    def __init__(self, sock_path: Path, reply: dict) -> None:
        self.requests: list[dict] = []
        self._reply = reply
        self._server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self._server.bind(str(sock_path))
        self._server.listen(4)
        self._thread = threading.Thread(target=self._serve, daemon=True)
        self._thread.start()

    def _serve(self) -> None:
        while True:
            try:
                conn, _ = self._server.accept()
            except OSError:
                return
            with conn:
                buf = b""
                while b"\n" not in buf:
                    chunk = conn.recv(65536)
                    if not chunk:
                        break
                    buf += chunk
                if not buf:
                    continue
                req = json.loads(buf.split(b"\n", 1)[0].decode("utf-8"))
                self.requests.append(req)
                reply = {"id": req.get("id"), **self._reply}
                conn.sendall((json.dumps(reply) + "\n").encode("utf-8"))

    def close(self) -> None:
        self._server.close()


def _helper_against(tmp_path: Path, reply: dict, monkeypatch):
    op = _operator(tmp_path)
    sock_path = tmp_path / "helper.sock"
    daemon = _FakeDaemon(sock_path, reply)
    helper = SshHelperHost(Settings())
    monkeypatch.setattr(helper, "ensure", lambda _op: sock_path)
    return helper, op, daemon


def test_env_never_carries_model_credentials(tmp_path: Path, monkeypatch) -> None:
    """The helper talks to customer machines; it must hold no model creds."""
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-should-not-propagate")
    monkeypatch.setenv("ANTHROPIC_BASE_URL", "http://gateway")
    monkeypatch.setenv("CLAUDE_CODE_OAUTH_TOKEN", "oauth-should-not-propagate")
    monkeypatch.setenv("AWB_ADMIN_TOKEN", "admin-should-not-propagate")
    monkeypatch.setenv("AWB_OAUTH_REFRESH_SECRET", "refresh-should-not-propagate")
    monkeypatch.setenv("PATH", "/usr/bin:/bin")

    op = _operator(tmp_path)
    env = SshHelperHost(Settings())._build_env(op)

    assert not [k for k in env if k.startswith("ANTHROPIC_")]
    assert not [k for k in env if k.startswith("CLAUDE_")]
    assert not [k for k in env if k.startswith("AWB_")]
    assert env["HOME"] == op.home_dir
    assert env["USER"] == "awb_brady"
    assert env["TMPDIR"] == str(Path(op.home_dir) / "tmp")
    assert env["PATH"] == "/usr/bin:/bin"


def test_socket_lives_under_the_operator_state_tree(tmp_path: Path) -> None:
    """Root-owned shared dirs would break the non-root daemon's bind."""
    op = _operator(tmp_path)
    sock = SshHelperHost(Settings()).socket_path(op)
    assert sock == Path(op.home_dir).parent / "state" / "ssh" / "helper.sock"


def test_project_worker_is_private_and_scoped_to_operator_and_resource(tmp_path: Path, monkeypatch) -> None:
    op = _operator(tmp_path)
    other = SimpleNamespace(id="other")
    helper = SshHelperHost(Settings())
    children = []

    def spawn(_op, *, stdin, stdout):
        assert isinstance(stdin, socket.socket) and stdin is stdout
        child = subprocess.Popen(
            [sys.executable, "-u", "-c",
             "import json, os, sys\n"
             "for line in sys.stdin:\n"
             "    request = json.loads(line)\n"
             "    result = dict(pid=os.getpid(), path=request['path'])\n"
             "    print(json.dumps(dict(id=request['id'], result=result)))\n"],
            stdin=stdin, stdout=stdout,
        )
        children.append(child)
        return child

    def browse(operator, resource, path):
        return helper.project_files.__wrapped__(helper, operator, {"path": path}, resource_id=resource)

    monkeypatch.setattr(helper, "_spawn_project_files", spawn)
    try:
        with ThreadPoolExecutor(2) as requests:
            root, nested = requests.map(lambda path: browse(op, "resource", path), ("", "nested"))
        assert root["path"] == "" and nested["path"] == "nested"
        assert root["pid"] == nested["pid"]
        assert browse(op, "another-resource", "")["pid"] != root["pid"]
        assert browse(other, "resource", "")["pid"] != root["pid"]

        children[0].terminate()
        children[0].wait(timeout=5)
        assert browse(op, "resource", "")["pid"] != root["pid"]
    finally:
        helper.stop(op)
        helper.stop(other)
        for child in children:
            child.wait(timeout=5)


def test_spawn_binds_bundle_and_socket_dir(tmp_path: Path, monkeypatch) -> None:
    """Helper sandbox must see kwork-ssh.cjs and state/ssh, not the agent tree."""
    from awb_node.tools import sshhelper as sshhelper_mod

    op = _operator(tmp_path)
    bundle = tmp_path / "kwork-ssh.cjs"
    bundle.write_text("// bundle", encoding="utf-8")
    helper = SshHelperHost(Settings(), bundle=bundle)
    captured: dict = {}

    class _Alive:
        def poll(self):
            return None

    def _fake_spawn(_settings, _op, cmd, **kwargs):
        captured["cmd"] = cmd
        captured["kwargs"] = kwargs
        return _Alive()

    monkeypatch.setattr(sshhelper_mod, "spawn_as_operator", _fake_spawn)
    monkeypatch.setattr(sshhelper_mod, "ensure_os_tree", lambda *_a, **_k: None)
    monkeypatch.setattr(helper, "_socket_alive", lambda _sock: True)

    sock = helper._spawn(op, helper.socket_path(op))
    assert sock == helper.socket_path(op)
    assert captured["kwargs"]["include_agent_tools"] is False
    assert captured["kwargs"]["extra_ro_binds"] == [str(bundle.parent), str(bundle)]
    assert captured["kwargs"]["extra_binds"] == [str(helper.socket_path(op).parent)]
    assert captured["cmd"][1] == str(bundle)
    assert helper.log_path(op).is_file()


def test_spawn_chowns_helper_log_to_operator(tmp_path: Path, monkeypatch) -> None:
    """A root-owned helper.log would fail the B7 permission check."""
    from awb_node.tools import sshhelper as sshhelper_mod

    op = _operator(tmp_path)
    bundle = tmp_path / "kwork-ssh.cjs"
    bundle.write_text("// bundle", encoding="utf-8")
    helper = SshHelperHost(Settings(), bundle=bundle)
    chowned: list[tuple] = []

    class _Alive:
        def poll(self):
            return None

    monkeypatch.setattr(sshhelper_mod, "spawn_as_operator", lambda *_a, **_k: _Alive())
    monkeypatch.setattr(sshhelper_mod, "ensure_os_tree", lambda *_a, **_k: None)
    monkeypatch.setattr(helper, "_socket_alive", lambda _sock: True)

    def _chown(path, *, uid, gid, mode=None):
        chowned.append((Path(path), uid, gid, mode))

    monkeypatch.setattr("awb_common.ownership.chown_path_to_operator", _chown)

    helper._spawn(op, helper.socket_path(op))
    log_file = helper.log_path(op)
    assert any(path == log_file and uid == op.unix_uid and gid == op.unix_gid for path, uid, gid, _mode in chowned)


def test_call_round_trips_ndjson(tmp_path: Path, monkeypatch) -> None:
    helper, op, daemon = _helper_against(
        tmp_path, {"ok": True, "data": {"version": "0.0.1", "connections": 2}}, monkeypatch
    )
    try:
        data = helper.call(op, "ping", {})
        assert data == {"version": "0.0.1", "connections": 2}
        assert daemon.requests[0]["op"] == "ping"
    finally:
        daemon.close()


def test_call_forwards_args(tmp_path: Path, monkeypatch) -> None:
    helper, op, daemon = _helper_against(tmp_path, {"ok": True, "data": {}}, monkeypatch)
    try:
        helper.call(op, "release", {"host": "web-1"})
        assert daemon.requests[0]["args"] == {"host": "web-1"}
    finally:
        daemon.close()


def test_call_maps_daemon_error_codes(tmp_path: Path, monkeypatch) -> None:
    """Daemon codes are SCREAMING_CASE; RPC callers expect lower_snake."""
    helper, op, daemon = _helper_against(
        tmp_path,
        {"ok": False, "code": "SSH_AUTH_FAILED", "message": "bad key"},
        monkeypatch,
    )
    try:
        with pytest.raises(SshHelperError) as excinfo:
            helper.call(op, "probe", {})
        assert excinfo.value.code == "ssh_auth_failed"
        assert excinfo.value.message == "bad key"
    finally:
        daemon.close()


def test_call_surfaces_unreachable_helper(tmp_path: Path, monkeypatch) -> None:
    op = _operator(tmp_path)
    helper = SshHelperHost(Settings())
    monkeypatch.setattr(helper, "ensure", lambda _op: tmp_path / "missing.sock")

    with pytest.raises(SshHelperError) as excinfo:
        helper.call(op, "ping", {})
    assert excinfo.value.code == "ssh_helper_unreachable"


class _MuteDaemon:
    """Accepts a connection and reads requests but never replies (wedged daemon)."""

    def __init__(self, sock_path: Path) -> None:
        self._server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self._server.bind(str(sock_path))
        self._server.listen(4)
        self._conns: list[socket.socket] = []
        self._thread = threading.Thread(target=self._serve, daemon=True)
        self._thread.start()

    def _serve(self) -> None:
        while True:
            try:
                conn, _ = self._server.accept()
            except OSError:
                return
            self._conns.append(conn)
            threading.Thread(target=self._drain, args=(conn,), daemon=True).start()

    @staticmethod
    def _drain(conn: socket.socket) -> None:
        try:
            while conn.recv(65536):
                pass
        except OSError:
            pass

    def close(self) -> None:
        self._server.close()
        for conn in self._conns:
            try:
                conn.close()
            except OSError:
                pass


def _two_operators(tmp_path: Path) -> tuple[SimpleNamespace, SimpleNamespace]:
    def build(operator_id: str) -> SimpleNamespace:
        root = tmp_path / "operators" / operator_id
        (root / "home").mkdir(parents=True)
        return SimpleNamespace(
            id=operator_id,
            name=operator_id,
            personal_root=str(root),
            home_dir=str(root / "home"),
            unix_user=f"awb_{operator_id}",
            unix_uid=30010,
            unix_gid=30010,
        )

    return build("alice"), build("bob")


def test_socket_alive_rejects_a_connected_but_mute_daemon(tmp_path: Path, monkeypatch) -> None:
    """A stale socket that still connects must not count as live."""
    from awb_node.tools import sshhelper as sshhelper_mod

    sock_path = tmp_path / "helper.sock"
    mute = _MuteDaemon(sock_path)
    monkeypatch.setattr(sshhelper_mod, "PROBE_TIMEOUT_SEC", 0.2)
    helper = SshHelperHost(Settings())
    try:
        assert helper._socket_alive(sock_path) is False
    finally:
        mute.close()


def test_socket_alive_accepts_a_daemon_that_answers_the_ping(tmp_path: Path) -> None:
    sock_path = tmp_path / "helper.sock"
    daemon = _FakeDaemon(sock_path, {"ok": True, "data": {"version": "0.0.1"}})
    helper = SshHelperHost(Settings())
    try:
        assert helper._socket_alive(sock_path) is True
        assert daemon.requests[0]["op"] == "ping"
    finally:
        daemon.close()


def test_ensure_unlinks_mute_socket_and_respawns(tmp_path: Path, monkeypatch) -> None:
    from awb_node.tools import sshhelper as sshhelper_mod

    op = _operator(tmp_path)
    helper = SshHelperHost(Settings())
    # 真实布局 <tmp_path>/operators/brady/state/ssh/helper.sock 在长 TMPDIR 下会超过 AF_UNIX 的 108 字节上限
    sock = tmp_path / "helper.sock"
    monkeypatch.setattr(helper, "socket_path", lambda _op: sock)
    mute = _MuteDaemon(sock)
    monkeypatch.setattr(sshhelper_mod, "PROBE_TIMEOUT_SEC", 0.2)
    spawned: list[Path] = []
    monkeypatch.setattr(helper, "_spawn", lambda _op, path: spawned.append(path) or path)
    try:
        result = helper.ensure(op)
    finally:
        mute.close()

    assert result == sock
    assert spawned == [sock]
    assert not sock.exists()


def test_ensure_does_not_serialize_two_operators(tmp_path: Path, monkeypatch) -> None:
    """One tenant's slow spawn must not block another tenant's callers."""
    import time

    alice, bob = _two_operators(tmp_path)
    helper = SshHelperHost(Settings())
    monkeypatch.setattr(helper, "_socket_alive", lambda _sock: False)
    started = threading.Event()
    release = threading.Event()

    def fake_spawn(op: SimpleNamespace, sock: Path) -> Path:
        if op.id == alice.id:
            started.set()
            release.wait(5)
        return sock

    monkeypatch.setattr(helper, "_spawn", fake_spawn)

    worker = threading.Thread(target=helper.ensure, args=(alice,), daemon=True)
    worker.start()
    try:
        assert started.wait(2), "alice's spawn never started"
        began = time.monotonic()
        assert helper.ensure(bob) == helper.socket_path(bob)
        elapsed = time.monotonic() - began
        assert elapsed < 1.0, f"bob's ensure was blocked for {elapsed:.2f}s behind alice"
    finally:
        release.set()
        worker.join(5)


def test_call_uses_per_op_budget_and_names_the_op_on_timeout(
    tmp_path: Path, monkeypatch
) -> None:
    from awb_node.tools import sshhelper as sshhelper_mod

    op = _operator(tmp_path)
    helper = SshHelperHost(Settings())
    sock = tmp_path / "helper.sock"
    monkeypatch.setattr(helper, "ensure", lambda _op: sock)
    seen: dict[str, float] = {}

    class _TimingOutConn:
        def __enter__(self) -> "_TimingOutConn":
            return self

        def __exit__(self, *_exc: object) -> bool:
            return False

        def settimeout(self, value: float) -> None:
            seen["timeout"] = value

        def connect(self, _path: str) -> None:
            return None

        def sendall(self, _payload: bytes) -> None:
            return None

        def recv(self, _size: int) -> bytes:
            raise socket.timeout("simulated")

    monkeypatch.setattr(sshhelper_mod.socket, "socket", lambda *_a, **_k: _TimingOutConn())

    with pytest.raises(SshHelperError) as excinfo:
        helper.call(op, "fs_tree", {"host": "web-1", "path": "/srv"})

    assert excinfo.value.code == "ssh_helper_timeout"
    assert "fs_tree" in excinfo.value.message
    assert seen["timeout"] == sshhelper_mod.OP_TIMEOUT_SEC["fs_tree"] + sshhelper_mod.CALL_GRACE_SEC


def test_bridge_terminal_websocket_logs_the_losing_task_exception(
    tmp_path: Path, monkeypatch, caplog
) -> None:
    """任一侧先完成、另一侧被 cancel 后，还没人取走的异常不能被默默吞掉。

    这里让 ws_to_helper 侧先因非法 resize 帧崩掉，helper_to_ws 侧还卡在
    reader.readline() 上（daemon 故意不回话）成为被取消的那个。修复前，
    整段函数根本不 await gather 的结果，ws_to_helper 那个异常没人取，只会在
    垃圾回收时被 asyncio 自己用 ERROR 级别打一次——这里改成显式 warning 日志，
    抓的就是这条。
    """
    import asyncio
    import json as jsonmod

    from awb_node.tools import sshhelper as sshhelper_mod

    op = _operator(tmp_path)
    sock_path = tmp_path / "helper.sock"

    async def _daemon(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        line = await reader.readline()
        req = jsonmod.loads(line.decode("utf-8"))
        reply = {"id": req.get("id"), "ok": True, "data": {"term_id": "t1"}}
        writer.write((jsonmod.dumps(reply) + "\n").encode("utf-8"))
        await writer.drain()
        # 之后故意不再回任何东西——helper_to_ws 会一直卡在 readline() 上，
        # 直到被取消，扮演「另一侧」。
        while await reader.readline():
            pass

    class _FakeWebSocket:
        def __init__(self) -> None:
            self.ready = asyncio.Event()
            self.sent_json: list[dict] = []

        async def accept(self) -> None:
            return None

        async def send_bytes(self, _data: bytes) -> None:
            return None

        async def send_json(self, obj: dict) -> None:
            self.sent_json.append(obj)
            if obj.get("type") == "ready":
                self.ready.set()

        async def receive(self) -> dict:
            # 等 term_id 就绪（daemon 的 ok 回复已经被 helper_to_ws 处理）再
            # 发一帧非法 resize，确保 ws_to_helper 崩的时候 term_id 已经有值。
            await self.ready.wait()
            return {
                "type": "websocket.receive",
                "text": jsonmod.dumps({"type": "resize", "cols": "not-a-number", "rows": 24}),
            }

    async def _run() -> None:
        server = await asyncio.start_unix_server(_daemon, path=str(sock_path))
        helper = SshHelperHost(Settings())
        monkeypatch.setattr(helper, "ensure", lambda _op: sock_path)
        ws = _FakeWebSocket()
        try:
            await asyncio.wait_for(
                sshhelper_mod.bridge_terminal_websocket(helper, ws, op, host="web-1"),
                timeout=5,
            )
        finally:
            server.close()
            await server.wait_closed()

    with caplog.at_level("WARNING", logger="awb.sshhelper"):
        asyncio.run(_run())

    assert any(
        "bridge_terminal_websocket task failed" in record.message for record in caplog.records
    ), [r.message for r in caplog.records]
