#!/usr/bin/env python3
"""Unit tests for OS isolation helpers (env allowlist, identity, fail-closed)."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import pytest

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_common.config import Settings, load_settings  # noqa: E402
from awb_common.isolation import (  # noqa: E402
    HOST_SANDBOX_APPARMOR_CODE,
    IsolationError,
    allocate_unix_uid,
    build_bwrap_command,
    build_child_env,
    classify_sandbox_host_failure,
    doctor_operator,
    ensure_os_tree,
    harden_data_dir,
    is_posix,
    merge_legacy_claude_enabled_plugins,
    operator_identity,
    probe_host_sandbox,
    pty_ctty_preexec_fn,
    derive_unix_user,
    sanitize_unix_user,
    set_gateway_proxy,
    spawn_as_operator,
)
from awb_common.engine.gateway_proxy import (  # noqa: E402
    OPERATOR_DUMMY_TOKEN,
    GatewayProxy,
    GatewayProxyConfig,
    _upstream_request_body,
    stop_all_codex_proxies,
)
from awb_common.store.types import Operator  # noqa: E402


def make_settings(**kwargs) -> Settings:
    defaults = dict(
        data_dir=Path(tempfile.gettempdir()) / "awb-iso-test",
    )
    defaults.update(kwargs)
    return Settings(**defaults)


def make_operator(**kwargs) -> Operator:
    defaults = dict(
        id="op_1",
        name="alice",
        display_name="Alice",
        personal_root="/data/operators/alice",
        created_at="2026-01-01T00:00:00+08:00",
        active=True,
        unix_user="awb_alice",
        unix_uid=30001,
        unix_gid=30001,
        home_dir="/data/operators/alice/home",
        credential_mode="inherit",
        lifecycle="active",
        created_unix=True,
    )
    defaults.update(kwargs)
    return Operator(**defaults)


def test_sanitize_unix_user() -> None:
    assert sanitize_unix_user("alice") == "awb_alice"
    assert sanitize_unix_user("Alice Bob!") == "awb_alice_bob"
    assert sanitize_unix_user("a" * 40) == "awb_" + "a" * 24
    assert sanitize_unix_user("...") == "awb_op"


def test_derive_unix_user_keeps_readable_name_or_adds_stable_hash() -> None:
    assert derive_unix_user("alice", "u1", taken=set()) == "awb_alice"
    # 已被占用、或清洗有损（中文 / 标点 / 大小写 / 截断）→ 加 user_id 哈希后缀，稳定且不撞名。
    taken = derive_unix_user("alice", "u2", taken={"awb_alice"})
    assert taken.startswith("awb_alice_") and taken != "awb_alice"
    zh = derive_unix_user("张三", "u3", taken=set())
    assert zh.startswith("awb_op_") and zh == derive_unix_user("张三", "u3", taken=set())
    assert zh != derive_unix_user("李四", "u4", taken=set())
    assert derive_unix_user("zhang.san", "u5", taken=set()) != "awb_zhang_san"
    assert derive_unix_user("Alice", "u6", taken=set()) != "awb_alice"
    long_name = derive_unix_user("a" * 40, "u7", taken=set())
    assert len(long_name) <= 32 and long_name.startswith("awb_" + "a" * 15 + "_")


def test_build_child_env_drops_secrets() -> None:
    set_gateway_proxy(None)  # no proxy: raw ANTHROPIC_* pass through (dev path)
    settings = make_settings(isolation_gateway_proxy=False)
    home = Path("/data/operators/alice/home")
    source = {
        "PATH": "/usr/bin:/bin",
        "HOME": "/root",
        "USER": "root",
        "ANTHROPIC_API_KEY": "sk-shared-gateway",
        "ANTHROPIC_BASE_URL": "http://gateway:8080",
        "AWB_MYSQL_PASSWORD": "super-secret-db-pass",
        "AWB_MYSQL_USER": "awb",
        "AWB_ADMIN_TOKEN": "admin-token-secret",
        "AWB_CONFIG": "/etc/awb.toml",
        "TZ": "Asia/Shanghai",
        "OTHER_RANDOM": "leak",
    }
    out = build_child_env(
        settings, unix_user="awb_alice", home_dir=home, source=source
    )
    # identity stamped
    assert out["HOME"] == str(home)
    assert out["USER"] == "awb_alice"
    assert out["LOGNAME"] == "awb_alice"
    # per-op tmp for TMPDIR (never shared /tmp)
    assert out["TMPDIR"] == str(home / "tmp")
    # gateway credentials allowed when proxy is off
    assert out["ANTHROPIC_API_KEY"] == "sk-shared-gateway"
    # secrets must never pass through
    assert "AWB_MYSQL_PASSWORD" not in out
    assert "AWB_MYSQL_USER" not in out
    assert "AWB_ADMIN_TOKEN" not in out
    assert "AWB_CONFIG" not in out
    assert "OTHER_RANDOM" not in out
    # explicitly-whitelisted names pass through
    assert out.get("TZ") == "Asia/Shanghai"


def test_build_child_env_forbidden_names_blocked_even_if_allowlisted() -> None:
    """运维手误把控制面密钥的名字塞进 allowlist 配置也不能通过。"""
    set_gateway_proxy(None)
    settings = make_settings(
        isolation_gateway_proxy=False,
        isolation_env_allowlist=("PATH", "AWB_ADMIN_TOKEN", "MYSQL_DSN", "AWB_FOO", "CC_MGR_MAX_LIVE_SESSIONS"),
    )
    home = Path("/data/operators/alice/home")
    source = {
        "PATH": "/usr/bin:/bin",
        "AWB_ADMIN_TOKEN": "admin-token-secret",
        "MYSQL_DSN": "mysql://root:pw@db/awb",
        "AWB_FOO": "whatever-future-awb-key",
        "CC_MGR_MAX_LIVE_SESSIONS": "8",
    }
    out = build_child_env(settings, unix_user="awb_alice", home_dir=home, source=source)
    assert "AWB_ADMIN_TOKEN" not in out
    assert "MYSQL_DSN" not in out
    assert "AWB_FOO" not in out
    # 非禁用名照常通过，证明过滤没有误伤整个 allowlist 机制。
    assert out.get("CC_MGR_MAX_LIVE_SESSIONS") == "8"


def test_load_settings_strips_forbidden_names_from_env_allowlist(monkeypatch) -> None:
    """AWB_ISOLATION_ENV_ALLOWLIST 配错了也不能让禁用名混进最终 allowlist。"""
    monkeypatch.setenv(
        "AWB_ISOLATION_ENV_ALLOWLIST", "PATH,AWB_ADMIN_TOKEN,MYSQL_DSN,CC_MGR_MAX_LIVE_SESSIONS"
    )
    monkeypatch.delenv("AWB_CONFIG", raising=False)
    monkeypatch.setenv("AWB_ROLE", "control-plane")
    settings = load_settings(data_dir="/tmp/awb-iso-allowlist-test")
    assert "AWB_ADMIN_TOKEN" not in settings.isolation_env_allowlist
    assert "MYSQL_DSN" not in settings.isolation_env_allowlist
    assert "PATH" in settings.isolation_env_allowlist
    assert "CC_MGR_MAX_LIVE_SESSIONS" in settings.isolation_env_allowlist


def test_build_child_env_proxy_strips_real_key() -> None:
    """With a gateway proxy registered, the real key must not enter child env."""
    # Fake proxy: no real bind needed for env-override unit test.
    class _FakeProxy:
        def child_env_overrides(self) -> dict[str, str]:
            return {
                "ANTHROPIC_BASE_URL": "http://127.0.0.1:19999",
                "ANTHROPIC_API_KEY": OPERATOR_DUMMY_TOKEN,
                "ANTHROPIC_AUTH_TOKEN": OPERATOR_DUMMY_TOKEN,
            }

    set_gateway_proxy(_FakeProxy())
    try:
        settings = make_settings(isolation_gateway_proxy=True)
        home = Path("/data/operators/alice/home")
        source = {
            "PATH": "/bin",
            "ANTHROPIC_API_KEY": "sk-REAL-MUST-NOT-LEAK",
            "ANTHROPIC_AUTH_TOKEN": "sk-REAL-MUST-NOT-LEAK",
            "ANTHROPIC_BASE_URL": "http://real-gateway:3000",
            "ANTHROPIC_MODEL": "deepseek-v4-flash",
            "ANTHROPIC_DEFAULT_SONNET_MODEL": "deepseek-v4-flash",
        }
        out = build_child_env(
            settings, unix_user="awb_alice", home_dir=home, source=source
        )
        assert out["ANTHROPIC_API_KEY"] == OPERATOR_DUMMY_TOKEN
        assert out["ANTHROPIC_AUTH_TOKEN"] == OPERATOR_DUMMY_TOKEN
        assert out["ANTHROPIC_BASE_URL"] == "http://127.0.0.1:19999"
        assert "sk-REAL-MUST-NOT-LEAK" not in out.values()
        # model routing preserved
        assert out.get("ANTHROPIC_MODEL") == "deepseek-v4-flash"
        assert out.get("ANTHROPIC_DEFAULT_SONNET_MODEL") == "deepseek-v4-flash"
    finally:
        set_gateway_proxy(None)


def test_build_child_env_proxy_down_gives_no_gateway_key(monkeypatch) -> None:
    """代理起不来（端口被占等）时宁可让 Claude 认证失败，也不把真 key 交给 operator。"""
    from awb_common.engine import gateway_proxy as gp

    def _boom(**_kw):
        raise OSError("address already in use")

    monkeypatch.setattr(gp, "start_from_env", _boom)
    set_gateway_proxy(None)
    settings = make_settings(isolation_gateway_proxy=True)
    out = build_child_env(
        settings,
        unix_user="awb_alice",
        home_dir=Path("/data/operators/alice/home"),
        source={
            "PATH": "/bin",
            "ANTHROPIC_API_KEY": "sk-REAL-MUST-NOT-LEAK",
            "ANTHROPIC_BASE_URL": "http://real-gateway:3000",
            "ANTHROPIC_MODEL": "deepseek-v4-flash",
        },
    )
    assert "sk-REAL-MUST-NOT-LEAK" not in out.values()
    assert "ANTHROPIC_BASE_URL" not in out
    assert out.get("ANTHROPIC_MODEL") == "deepseek-v4-flash"


def test_build_child_env_subscription_skips_proxy() -> None:
    """Subscription must not inherit dummy proxy BASE_URL / lab gateway key."""
    from awb_common.engine import engine_auth

    class _FakeProxy:
        purpose = "gateway"

        def child_env_overrides(self) -> dict[str, str]:
            return {
                "ANTHROPIC_BASE_URL": "http://127.0.0.1:19999",
                "ANTHROPIC_API_KEY": OPERATOR_DUMMY_TOKEN,
                "ANTHROPIC_AUTH_TOKEN": OPERATOR_DUMMY_TOKEN,
            }

    prev_store = engine_auth._store  # type: ignore[attr-defined]
    prev_data_dir = engine_auth._data_dir  # type: ignore[attr-defined]
    prev_cache = engine_auth._oauth_cache  # type: ignore[attr-defined]
    store = type("S", (), {})()
    store.get_platform_setting = lambda *_a, **_k: {"mode": engine_auth.MODE_SUBSCRIPTION}
    store.set_platform_setting = lambda *_a, **_k: None
    tmp = Path(tempfile.mkdtemp(prefix="awb-iso-sub-"))
    engine_auth.configure(store=store, data_dir=tmp)
    engine_auth._oauth_cache = None  # type: ignore[attr-defined]
    engine_auth.save_oauth({"accessToken": "at-live", "refreshToken": "rt-hidden"})
    set_gateway_proxy(_FakeProxy())
    try:
        settings = make_settings(isolation_gateway_proxy=True)
        home = Path("/data/operators/alice/home")
        source = {
            "PATH": "/bin",
            "ANTHROPIC_API_KEY": "sk-REAL-MUST-NOT-LEAK",
            "ANTHROPIC_BASE_URL": "http://real-gateway:3000",
            "ANTHROPIC_MODEL": "claude-sonnet-4-5",
        }
        out = build_child_env(
            settings, unix_user="awb_alice", home_dir=home, source=source, subscription_account="default"
        )
        assert out.get("CLAUDE_CODE_OAUTH_TOKEN") == "at-live"
        assert "ANTHROPIC_API_KEY" not in out
        assert "ANTHROPIC_BASE_URL" not in out
        assert OPERATOR_DUMMY_TOKEN not in out.values()
        assert "sk-REAL-MUST-NOT-LEAK" not in out.values()
        assert "rt-hidden" not in json.dumps(out)
        assert out.get("ANTHROPIC_MODEL") == "claude-sonnet-4-5"
    finally:
        set_gateway_proxy(None)
        engine_auth._store = prev_store  # type: ignore[attr-defined]
        engine_auth._data_dir = prev_data_dir  # type: ignore[attr-defined]
        engine_auth._oauth_cache = prev_cache  # type: ignore[attr-defined]


def test_gateway_proxy_close_does_not_recurse() -> None:
    """Closing the upstream response must not call the wrapper it just installed."""
    import http.server
    import socketserver
    import threading
    import urllib.request

    class _Up(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802
            body = b'{"ok":true}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args: object) -> None:  # noqa: A003
            return

    up = socketserver.TCPServer(("127.0.0.1", 0), _Up)
    t = threading.Thread(target=up.serve_forever, daemon=True)
    t.start()
    try:
        proxy = GatewayProxy(
            GatewayProxyConfig(
                upstream_base=f"http://127.0.0.1:{up.server_address[1]}",
                upstream_key="sk-REAL-UPSTREAM",
                bind_host="127.0.0.1",
                bind_port=0,
                purpose="gateway",
            )
        )
        url = proxy.start()
        req = urllib.request.Request(
            url + "/health",
            headers={"x-api-key": OPERATOR_DUMMY_TOKEN},
            method="GET",
        )
        with _no_proxy_urlopen(req, timeout=5) as resp:
            assert resp.status == 200
            assert resp.read() == b'{"ok":true}'
        proxy.stop()
    finally:
        up.shutdown()
        up.server_close()


@pytest.mark.parametrize(
    ("base_suffix", "expected_path"),
    [
        ("", "/v1/messages?beta=true"),
        ("/v1", "/v1/messages?beta=true"),
        ("/proxy/v1/?region=lab", "/proxy/v1/messages?region=lab&beta=true"),
        ("/proxy", "/proxy/v1/messages?beta=true"),
    ],
)
def test_gateway_proxy_rewrites_auth_header(base_suffix: str, expected_path: str) -> None:
    """End-to-end: child-facing dummy token is rewritten to the real key upstream."""
    import http.server
    import socketserver
    import threading
    import urllib.request

    captured: dict[str, object] = {}

    class _Up(http.server.BaseHTTPRequestHandler):
        def do_POST(self) -> None:  # noqa: N802
            length = int(self.headers.get("Content-Length") or 0)
            captured["body"] = self.rfile.read(length) if length else b""
            captured["path"] = self.path
            captured["content-length"] = self.headers.get("Content-Length") or ""
            captured["x-api-key"] = self.headers.get("x-api-key") or ""
            captured["authorization"] = self.headers.get("Authorization") or ""
            body = b'{"ok":true}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args: object) -> None:  # noqa: A003
            return

    up = socketserver.TCPServer(("127.0.0.1", 0), _Up)
    up_port = up.server_address[1]
    t = threading.Thread(target=up.serve_forever, daemon=True)
    t.start()
    proxy = GatewayProxy(
        GatewayProxyConfig(
            upstream_base=f"http://127.0.0.1:{up_port}{base_suffix}",
            upstream_key="sk-REAL-UPSTREAM",
            bind_host="127.0.0.1",
            bind_port=0,
            purpose="gateway",
        )
    )
    try:
        url = proxy.start()
        req = urllib.request.Request(
            url + "/v1/messages?beta=true",
            data=b'{"model":"foo[1m]","metadata":{"model":"nested[1m]"}}',
            headers={
                "Content-Type": "application/json",
                "x-api-key": OPERATOR_DUMMY_TOKEN,  # what the child would send
                "Authorization": f"Bearer {OPERATOR_DUMMY_TOKEN}",
            },
            method="POST",
        )
        with _no_proxy_urlopen(req, timeout=5) as resp:
            assert resp.status == 200
            assert resp.read() == b'{"ok":true}'
        assert captured["x-api-key"] == "sk-REAL-UPSTREAM"
        assert "sk-REAL-UPSTREAM" in captured["authorization"]
        assert OPERATOR_DUMMY_TOKEN not in captured["x-api-key"]
        assert captured["path"] == expected_path
        assert json.loads(captured["body"]) == {
            "model": "foo",
            "metadata": {"model": "nested[1m]"},
        }
        assert captured["content-length"] == str(len(captured["body"]))
    finally:
        proxy.stop()
        up.shutdown()
        up.server_close()


def test_gateway_proxy_forwards_sse_without_64k_buffer() -> None:
    """Chunked SSE deltas must leave the proxy before later chunks arrive.

    HTTPResponse.read(n) keeps pulling chunked frames until n bytes or EOF,
    so a 64KiB read would hold the first token until the stream ended.
    """
    import select
    import socket
    import threading
    import time

    first = b'data: {"type":"text_delta","text":"hi"}\n\n'
    rest = b'data: {"type":"message_stop"}\n\n'
    release = threading.Event()
    ready = threading.Event()

    def send_chunk(conn: socket.socket, payload: bytes) -> None:
        conn.sendall(f"{len(payload):X}\r\n".encode("ascii") + payload + b"\r\n")

    def serve_upstream(sock: socket.socket) -> None:
        sock.listen(1)
        ready.set()
        conn, _ = sock.accept()
        try:
            buf = b""
            while b"\r\n\r\n" not in buf:
                piece = conn.recv(4096)
                if not piece:
                    return
                buf += piece
            header, extra = buf.split(b"\r\n\r\n", 1)
            length = 0
            for line in header.split(b"\r\n"):
                if line.lower().startswith(b"content-length:"):
                    length = int(line.split(b":", 1)[1].strip() or b"0")
            while len(extra) < length:
                piece = conn.recv(length - len(extra))
                if not piece:
                    return
                extra += piece
            conn.sendall(
                b"HTTP/1.1 200 OK\r\n"
                b"Content-Type: text/event-stream\r\n"
                b"Cache-Control: no-cache\r\n"
                b"Transfer-Encoding: chunked\r\n"
                b"\r\n"
            )
            send_chunk(conn, first)
            release.wait(timeout=5)
            send_chunk(conn, rest)
            conn.sendall(b"0\r\n\r\n")
        finally:
            try:
                conn.shutdown(socket.SHUT_WR)
            except OSError:
                pass
            conn.close()

    up = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    up.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    up.bind(("127.0.0.1", 0))
    up_port = up.getsockname()[1]
    threading.Thread(target=serve_upstream, args=(up,), daemon=True).start()
    assert ready.wait(timeout=2)

    proxy: GatewayProxy | None = None
    client: socket.socket | None = None
    try:
        proxy = GatewayProxy(
            GatewayProxyConfig(
                upstream_base=f"http://127.0.0.1:{up_port}",
                upstream_key="sk-REAL-UPSTREAM",
                bind_host="127.0.0.1",
                bind_port=0,
                purpose="gateway",
            )
        )
        url = proxy.start()
        port = int(url.rsplit(":", 1)[1])
        body = b'{"model":"x"}'
        req = (
            b"POST /v1/messages HTTP/1.1\r\n"
            b"Host: 127.0.0.1\r\n"
            b"Content-Type: application/json\r\n"
            b"Content-Length: "
            + str(len(body)).encode("ascii")
            + b"\r\n"
            b"x-api-key: "
            + OPERATOR_DUMMY_TOKEN.encode("ascii")
            + b"\r\n"
            b"Connection: close\r\n"
            b"\r\n"
            + body
        )
        client = socket.create_connection(("127.0.0.1", port), timeout=5)
        client.sendall(req)
        got = b""
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline and first not in got:
            remaining = deadline - time.monotonic()
            readable, _, _ = select.select([client], [], [], max(remaining, 0))
            if not readable:
                continue
            piece = client.recv(4096)
            if not piece:
                break
            got += piece
        assert first in got, got
        assert rest not in got
        assert not release.is_set()
        release.set()
        leftover_deadline = time.monotonic() + 2.0
        while time.monotonic() < leftover_deadline and rest not in got:
            remaining = leftover_deadline - time.monotonic()
            readable, _, _ = select.select([client], [], [], max(remaining, 0))
            if not readable:
                continue
            piece = client.recv(4096)
            if not piece:
                break
            got += piece
        assert rest in got, got
    finally:
        release.set()
        if client is not None:
            try:
                client.close()
            except OSError:
                pass
        if proxy is not None:
            proxy.stop()
        try:
            up.close()
        except OSError:
            pass


def test_gateway_proxy_normalizes_messages_json_model_only() -> None:
    cases = [
        ("/v1/messages", b'{"model":"foo[1m]"}', b'{"model":"foo"}'),
        (
            "/v1/messages/count_tokens?beta=true",
            b'{"model":"foo[1m]","messages":[]}',
            b'{"model":"foo","messages":[]}',
        ),
        ("/v1/messages", b'{"model":"foo"}', b'{"model":"foo"}'),
        ("/v1/messages", b'{"model":"foo[1m][1m]"}', b'{"model":"foo[1m]"}'),
        ("/v1/other", b'{"model":"foo[1m]"}', b'{"model":"foo[1m]"}'),
    ]
    for path, body, expected in cases:
        assert _upstream_request_body("POST", path, "application/json", body) == expected


def test_gateway_proxy_preserves_non_json_and_invalid_json() -> None:
    raw = b"model=foo[1m]"
    assert _upstream_request_body("POST", "/v1/messages", "text/plain", raw) is raw
    invalid = b'{"model":"foo[1m]"'
    assert (
        _upstream_request_body("POST", "/v1/messages", "application/json", invalid)
        is invalid
    )


def _codex_responses_request(input_items: object) -> bytes:
    return json.dumps({"model": "gpt-5", "input": input_items}).encode("utf-8")


def test_codex_agent_message_encrypted_content_folds_into_plain_message() -> None:
    """根因回归:子代理任务正文的 ResponseItem 是 agent_message,正文在
    content[].encrypted_content 里;上游 New API 网关不认这个 item 类型会
    整条丢掉,子代理因此收不到任务。出口必须折成普通 message。"""
    body = _codex_responses_request(
        [
            {
                "type": "agent_message",
                "author": "/root",
                "recipient": "/root/worker",
                "id": "msg_1",
                "content": [
                    {"type": "encrypted_content", "encrypted_content": "TASK-BODY-42"}
                ],
            }
        ]
    )
    out = json.loads(_upstream_request_body("POST", "/v1/responses", "application/json", body))
    assert out["input"] == [
        {
            "type": "message",
            "role": "user",
            "content": [{"type": "input_text", "text": "TASK-BODY-42"}],
        }
    ]
    # author/recipient/id 不能混进正文污染模型上下文
    assert "recipient" not in json.dumps(out)


def test_codex_agent_message_plain_input_text_folds_too() -> None:
    body = _codex_responses_request(
        [
            {
                "type": "agent_message",
                "content": [{"type": "input_text", "text": "do the thing"}],
            }
        ]
    )
    out = json.loads(_upstream_request_body("POST", "/v1/responses", "application/json", body))
    assert out["input"][0]["type"] == "message"
    assert out["input"][0]["role"] == "user"
    assert out["input"][0]["content"] == [{"type": "input_text", "text": "do the thing"}]


def test_codex_agent_message_mixed_items_keep_order_and_others_untouched() -> None:
    plain = {"type": "message", "role": "system", "content": [{"type": "input_text", "text": "sys"}]}
    call = {"type": "function_call", "name": "spawn_agent", "arguments": "{}"}
    body = _codex_responses_request(
        [
            plain,
            {"type": "agent_message", "content": [{"type": "input_text", "text": "hello"}]},
            call,
            {
                "type": "agent_message",
                "content": [{"type": "encrypted_content", "encrypted_content": "world"}],
            },
        ]
    )
    out = json.loads(_upstream_request_body("POST", "/v1/responses", "application/json", body))
    assert out["input"][0] == plain
    assert out["input"][2] == call
    assert out["input"][1]["type"] == "message"
    assert out["input"][3]["type"] == "message"
    assert [i["type"] for i in out["input"]] == ["message", "message", "function_call", "message"]
    assert out["input"][1]["content"][0]["text"] == "hello"
    assert out["input"][3]["content"][0]["text"] == "world"


def test_codex_agent_message_joins_multiple_parts_in_order() -> None:
    body = _codex_responses_request(
        [
            {
                "type": "agent_message",
                "content": [
                    {"type": "input_text", "text": "first"},
                    {"type": "encrypted_content", "encrypted_content": "second"},
                    {"type": "input_text", "text": ""},
                    {"type": "encrypted_content", "encrypted_content": "third"},
                ],
            }
        ]
    )
    out = json.loads(_upstream_request_body("POST", "/v1/responses", "application/json", body))
    assert out["input"][0]["content"][0]["text"] == "first\nsecond\nthird"


def test_codex_agent_message_empty_body_keeps_position_with_empty_text() -> None:
    body = _codex_responses_request(
        [{"type": "agent_message", "author": "/root", "content": [{"type": "input_text", "text": ""}]}]
    )
    out = json.loads(_upstream_request_body("POST", "/v1/responses", "application/json", body))
    assert out["input"] == [
        {"type": "message", "role": "user", "content": [{"type": "input_text", "text": ""}]}
    ]


def test_codex_agent_message_fold_accepts_query_string_path() -> None:
    body = _codex_responses_request(
        [{"type": "agent_message", "content": [{"type": "input_text", "text": "hi"}]}]
    )
    out = json.loads(
        _upstream_request_body("POST", "/v1/responses?stream=true", "application/json", body)
    )
    assert out["input"][0]["type"] == "message"


def test_codex_agent_message_fold_leaves_other_paths_untouched() -> None:
    body = _codex_responses_request(
        [{"type": "agent_message", "content": [{"type": "input_text", "text": "hi"}]}]
    )
    assert _upstream_request_body("POST", "/v1/chat/completions", "application/json", body) is body
    assert _upstream_request_body("GET", "/v1/responses", "application/json", body) is body
    assert _upstream_request_body("POST", "/v1/responses", "text/plain", body) is body


def test_codex_agent_message_fold_returns_original_on_bad_shape() -> None:
    invalid = b'{"input":[{"type":"agent_message"'
    assert _upstream_request_body("POST", "/v1/responses", "application/json", invalid) is invalid
    for raw in (b'[1,2]', b'{"input":{}}', b'{"model":"gpt-5"}', b'{"input":"x"}'):
        assert _upstream_request_body("POST", "/v1/responses", "application/json", raw) is raw


def test_codex_responses_without_agent_message_returns_same_bytes() -> None:
    """没有 agent_message 时必须原样返回同一个对象,不重新序列化。"""
    body = _codex_responses_request(
        [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "x"}]}]
    )
    assert _upstream_request_body("POST", "/v1/responses", "application/json", body) is body


def test_stop_all_codex_proxies_stops_and_clears_every_entry() -> None:
    """网关凭证轮换 / 认证模式切换后重建 codex 出口 proxy 的关键前提:每个
    operator 一份的 proxy 缓存(_codex_proxies)必须被清空,否则
    ensure_codex_proxy_for_operator 会把已经失效的旧实例原样命中缓存返回。"""
    from awb_common.engine import gateway_proxy as gp
    from unittest.mock import MagicMock

    fake_a, fake_b = MagicMock(), MagicMock()
    with gp._codex_proxies_lock:  # noqa: SLF001
        gp._codex_proxies["op_a"] = fake_a  # noqa: SLF001
        gp._codex_proxies["op_b"] = fake_b  # noqa: SLF001
    try:
        stopped = stop_all_codex_proxies()
        assert stopped == 2
        fake_a.stop.assert_called_once()
        fake_b.stop.assert_called_once()
        assert gp._codex_proxies == {}  # noqa: SLF001
    finally:
        with gp._codex_proxies_lock:  # noqa: SLF001
            gp._codex_proxies.clear()  # noqa: SLF001


def test_stop_all_codex_proxies_empty_is_a_noop() -> None:
    from awb_common.engine import gateway_proxy as gp

    with gp._codex_proxies_lock:  # noqa: SLF001
        gp._codex_proxies.clear()  # noqa: SLF001
    assert stop_all_codex_proxies() == 0


def test_build_child_env_disables_anthropic_keepalive() -> None:
    settings = make_settings(isolation_env_anthropic_prefix=False)
    source = {"PATH": "/bin", "ANTHROPIC_API_KEY": "secret", "HOME": "/root"}
    out = build_child_env(
        settings, unix_user="awb_alice", home_dir=Path("/h"), source=source
    )
    assert "ANTHROPIC_API_KEY" not in out
    assert out["HOME"] == str(Path("/h"))


def test_operator_identity_rejects_non_posix() -> None:
    op = make_operator()
    settings = make_settings()
    if is_posix():
        return
    try:
        operator_identity(op, settings)
    except IsolationError as error:
        assert error.code == "isolation_not_posix"
    else:
        raise AssertionError("expected isolation_not_posix")


def test_operator_identity_requires_provisioning() -> None:
    op = make_operator(unix_user=None, unix_uid=None, unix_gid=None)
    settings = make_settings()
    if is_posix():
        try:
            operator_identity(op, settings)
        except Exception as e:  # noqa: BLE001
            assert getattr(e, "code", "") == "isolation_not_provisioned"
        else:
            raise AssertionError("expected isolation_not_provisioned")
    else:
        # fail-closed: os_user requested on non-POSIX host must raise, not fall
        # back to a shared-uid identity.
        try:
            operator_identity(op, settings)
        except Exception as e:  # noqa: BLE001
            assert getattr(e, "code", "") == "isolation_not_posix"
        else:
            raise AssertionError("expected isolation_not_posix")


def test_allocate_unix_uid_skips_reserved() -> None:
    uid = allocate_unix_uid(reserved={30003, 30004}, uid_min=30003, uid_max=30010)
    assert uid == 30005


def test_allocate_unix_uid_exhausted() -> None:
    try:
        allocate_unix_uid(reserved={7, 8}, uid_min=7, uid_max=8)
    except IsolationError as e:
        assert e.code == "isolation_uid_exhausted"
    else:
        raise AssertionError("expected isolation_uid_exhausted")


def test_ensure_os_tree_repairs_managed_xdt_dirs_without_scanning_workspace(
    tmp_path: Path,
    monkeypatch,
) -> None:
    import awb_common.isolation as iso

    root = tmp_path / "alice"
    workspace_file = root / "workspaces" / "demo" / "large.bin"
    workspace_file.parent.mkdir(parents=True)
    workspace_file.write_bytes(b"data")
    op = make_operator(
        personal_root=str(root),
        home_dir=str(root / "home"),
    )

    class _Passwd:
        pw_uid = 30001
        pw_gid = 30001

    touched: list[Path] = []
    monkeypatch.setattr(iso, "is_posix", lambda: True)
    monkeypatch.setattr(
        iso,
        "pwd",
        type("Pwd", (), {"getpwnam": lambda _user: _Passwd()}),
        raising=False,
    )
    monkeypatch.setattr(
        iso.os,
        "chown",
        # 实现用 follow_symlinks=False 防止跟着符号链接改到共享目录，
        # 假实现必须一起收下，否则测试挡的是自己而不是回归。
        lambda path, uid, gid, **_kw: touched.append(Path(path)),
        raising=False,
    )
    monkeypatch.setattr(Path, "chmod", lambda self, mode, **_kw: None)
    monkeypatch.setattr(iso, "harden_data_dir", lambda _settings: None)

    if os.name == "nt":
        pytest.skip("claude-home customization uses POSIX symlinks")
    ensure_os_tree(op, make_settings(data_dir=tmp_path))

    claude_home = root / "home" / ".xdt-server" / "v1" / "claude-home"
    ssh_home = root / "home" / ".ssh"
    assert claude_home.is_dir()
    assert ssh_home.is_dir()
    assert claude_home in touched
    assert ssh_home in touched
    assert workspace_file not in touched

    # $CODEX_HOME must be chowned to the OPERATOR (not left root-owned): codex
    # writes a dozen top-level items on every run and fails closed with
    # "Permission denied" if the top level is root-only (measured 2026-09-04).
    # Nothing platform-owned lives in it (the subscription token travels over
    # JSON-RPC, see codex_auth).
    from awb_common.isolation import codex_home_dir

    codex_home = codex_home_dir(root)
    assert codex_home.is_dir()
    assert codex_home in touched
    assert (codex_home / "skills").is_dir()
    assert (codex_home / "skills") in touched
    codex_customization = root / "home" / ".codex"
    assert codex_customization.is_dir()
    assert codex_customization in touched


def test_ensure_os_tree_migrates_legacy_claude_plugin_settings(
    tmp_path: Path,
    monkeypatch,
) -> None:
    """会话供给（每次 cc-mgr daemon spawn 前都跑一次 ``ensure_os_tree``）必须
    自己带上这次迁移——这是保证「用户什么都不用做，升级前禁用过的插件继续被
    禁用」的那一步，不能指望用户先去点开插件页才补上。
    """
    import awb_common.isolation as iso

    root = tmp_path / "alice"
    op = make_operator(personal_root=str(root), home_dir=str(root / "home"))

    legacy = root / "home" / ".claude" / "settings.json"
    legacy.parent.mkdir(parents=True)
    legacy.write_text(json.dumps({"enabledPlugins": {"ponytail@ponytail": False}}), encoding="utf-8")

    class _Passwd:
        pw_uid = 30001
        pw_gid = 30001

    monkeypatch.setattr(iso, "is_posix", lambda: True)
    monkeypatch.setattr(
        iso, "pwd", type("Pwd", (), {"getpwnam": lambda _user: _Passwd()}), raising=False
    )
    monkeypatch.setattr(iso.os, "chown", lambda path, uid, gid, **_kw: None, raising=False)
    monkeypatch.setattr(Path, "chmod", lambda self, mode, **_kw: None)
    monkeypatch.setattr(iso, "harden_data_dir", lambda _settings: None)

    if os.name == "nt":
        pytest.skip("claude-home customization uses POSIX symlinks")
    ensure_os_tree(op, make_settings(data_dir=tmp_path))

    real_path = root / "home" / ".xdt-server" / "v1" / "claude-home" / "settings.json"
    settings = json.loads(real_path.read_text(encoding="utf-8"))
    assert settings["enabledPlugins"]["ponytail@ponytail"] is False


def test_merge_legacy_claude_enabled_plugins_only_fills_missing_keys(tmp_path: Path) -> None:
    """升级前禁用过的插件不能因为改对了读写位置就变回启用；已经在新文件里的键
    （用户升级后自己又改过的）不能被旧文件的值覆盖，其余字段原样保留。

    没给 uid/gid：只在内存里合并给调用方展示，不落盘——没法把归属交还给
    operator 的写入本身就违反硬约束，宁可只影响展示。
    """
    home = tmp_path / "home"
    legacy = home / ".claude" / "settings.json"
    legacy.parent.mkdir(parents=True)
    legacy.write_text(
        json.dumps({"enabledPlugins": {"ponytail@ponytail": False, "kept-new@x": True}}),
        encoding="utf-8",
    )
    real_path = home / ".xdt-server" / "v1" / "claude-home" / "settings.json"
    real_path.parent.mkdir(parents=True)
    real_path.write_text(
        json.dumps({"enabledPlugins": {"kept-new@x": False}, "otherField": "keep-me"}),
        encoding="utf-8",
    )

    merged = merge_legacy_claude_enabled_plugins(home)

    assert merged == {"kept-new@x": False, "ponytail@ponytail": False}
    # 没传 uid/gid：只是内存里的展示合并，真文件必须原样未动。
    on_disk = json.loads(real_path.read_text(encoding="utf-8"))
    assert on_disk == {"enabledPlugins": {"kept-new@x": False}, "otherField": "keep-me"}


def test_merge_legacy_claude_enabled_plugins_persists_and_keeps_other_fields(
    tmp_path: Path, monkeypatch
) -> None:
    """给了 uid/gid 才落盘——迁移只做一次，第二次调用因为键已经都在新文件里，
    不会再触发写入（幂等）。写完必须把归属交还给 operator：这里断言
    断言原子替换时传入 operator 的 uid、gid 和 mode。
    """
    import awb_common.isolation as iso

    calls: list[tuple[Path, int | None, int | None, int | None]] = []
    original_replace = iso.replace_operator_file

    def record_replace(fd, name, data, *, uid, gid, mode):
        calls.append((Path(os.readlink(f"/proc/self/fd/{fd}")) / name, uid, gid, mode))
        original_replace(fd, name, data, uid=uid, gid=gid, mode=mode)

    monkeypatch.setattr(iso, "replace_operator_file", record_replace)

    home = tmp_path / "home"
    legacy = home / ".claude" / "settings.json"
    legacy.parent.mkdir(parents=True)
    legacy.write_text(json.dumps({"enabledPlugins": {"ponytail@ponytail": False}}), encoding="utf-8")
    real_path = home / ".xdt-server" / "v1" / "claude-home" / "settings.json"
    real_path.parent.mkdir(parents=True)
    real_path.write_text(json.dumps({"enabledPlugins": {}, "modelSettings": {"x": 1}}), encoding="utf-8")

    merged = merge_legacy_claude_enabled_plugins(home, uid=30001, gid=30001)
    assert merged == {"ponytail@ponytail": False}
    on_disk = json.loads(real_path.read_text(encoding="utf-8"))
    assert on_disk == {"enabledPlugins": {"ponytail@ponytail": False}, "modelSettings": {"x": 1}}
    assert calls == [(real_path, 30001, 30001, 0o644)]

    # 幂等：键已经在新文件里了，第二次调用不该再写一遍（没有新东西要迁移）。
    calls.clear()
    merge_legacy_claude_enabled_plugins(home, uid=30001, gid=30001)
    assert calls == []


@pytest.mark.skipif(os.name == "nt" or os.geteuid() != 0, reason="requires real root to chown")
def test_merge_legacy_claude_enabled_plugins_root_write_operator_read() -> None:
    """CLAUDE.md 硬约束：root 写入 operator 树下的文件必须显式设 UID/GID/mode，
    并且真的验一遍 operator 能读得动——这里不 mock chown，用真实 os.chown。

    这份沙箱和大多数 CI 不是 root，环境探测（``os.geteuid() != 0``）后跳过，
    真在 root 下跑才会走真实的属主边界，不是拿 mock 冒充通过。
    """
    # Use a dedicated directory directly under /tmp. Pytest's private
    # ancestors remain inaccessible to the operator.
    with tempfile.TemporaryDirectory(prefix="awb-root-plugin-", dir="/tmp") as directory:
        tmp_path = Path(directory)
        home = tmp_path / "home"
        legacy = home / ".claude" / "settings.json"
        legacy.parent.mkdir(parents=True)
        legacy.write_text(json.dumps({"enabledPlugins": {"ponytail@ponytail": False}}), encoding="utf-8")

        operator_uid, operator_gid = 64301, 64302
        merge_legacy_claude_enabled_plugins(home, uid=operator_uid, gid=operator_gid)

        real_path = home / ".xdt-server" / "v1" / "claude-home" / "settings.json"
        st = real_path.stat()
        assert (st.st_uid, st.st_gid) == (operator_uid, operator_gid)
        assert (st.st_mode & 0o777) == 0o644
        # mode 0o644 有 world-read 位：任何 uid 的进程都能读，这正是 cc-mgr/Claude
        # （以 operator 身份跑，不是 root）读这份文件要靠的那一位。
        for ancestor in (real_path.parent, real_path.parent.parent, real_path.parent.parent.parent, home, tmp_path):
            os.chmod(ancestor, 0o711)

        def _read_as_operator() -> str:
            os.setresgid(operator_gid, operator_gid, operator_gid)
            os.setresuid(operator_uid, operator_uid, operator_uid)
            return real_path.read_text(encoding="utf-8")

        pid = os.fork()
        if pid == 0:  # child
            try:
                content = _read_as_operator()
                os._exit(0 if '"ponytail@ponytail": false' in content else 1)
            except Exception:  # noqa: BLE001
                os._exit(2)
        _, status = os.waitpid(pid, 0)
        assert os.WIFEXITED(status) and os.WEXITSTATUS(status) == 0, "operator 身份读不到刚写的文件"


def test_doctor_reports_unix_uid_collision() -> None:
    class _Store:
        def find_operators_by_unix_uid(self, uid: int):
            assert uid == 30003
            return [
                make_operator(id="op_1", name="marcus", unix_uid=30003),
                make_operator(id="op_2", name="smoke_auto_8548", unix_uid=30003),
            ]

    op = make_operator(name="marcus", unix_uid=30003, unix_gid=30003)
    res = doctor_operator(op, make_settings(), store=_Store())
    collision = next(c for c in res["checks"] if c["name"] == "unix_uid_unique")
    assert collision["ok"] is False
    assert "smoke_auto_8548" in collision["detail"]


def test_doctor_missing_identity_fails() -> None:
    op = make_operator(unix_user=None, unix_uid=None, unix_gid=None)
    settings = make_settings()
    res = doctor_operator(op, settings)
    if is_posix():
        assert res["ok"] is False
        names = [c["name"] for c in res["checks"]]
        assert "identity" in names
    else:
        assert res["ok"] is False


def test_choose_spawn_backend_requires_real_root() -> None:
    """Having os.setuid on the platform is not root privilege; must check euid."""
    import awb_common.isolation as iso

    settings = make_settings()
    orig_geteuid = os.geteuid
    try:
        os.geteuid = lambda: 1000  # noqa: SLF001 - simulate non-root
        assert iso._choose_spawn_backend(settings) == "none"  # noqa: SLF001
        os.geteuid = lambda: 0  # noqa: SLF001 - simulate root
        assert iso._choose_spawn_backend(settings) == "setuid"  # noqa: SLF001
    finally:
        os.geteuid = orig_geteuid
    # Explicit kill switch always wins, root or not.
    settings.isolation_spawn_backend = "none"
    assert iso._choose_spawn_backend(settings) == "none"  # noqa: SLF001


def test_classify_sandbox_host_failure_apparmor() -> None:
    code, detail = classify_sandbox_host_failure(
        'apparmor="DENIED" profile="unpriv_bwrap" capname="setgid"\n'
        "setpriv: setresuid failed: Operation not permitted"
    )
    assert code == HOST_SANDBOX_APPARMOR_CODE
    assert "AppArmor" in detail
    assert "unconfined" in detail


def test_classify_sandbox_host_failure_generic() -> None:
    code, detail = classify_sandbox_host_failure("bwrap: Can't bind mount")
    assert code == "isolation_host_sandbox_failed"
    assert "Can't bind mount" in detail


def test_probe_host_sandbox_skips_non_posix() -> None:
    import awb_common.isolation as iso

    orig = iso.is_posix
    iso.is_posix = lambda: False
    try:
        result = probe_host_sandbox()
    finally:
        iso.is_posix = orig
    assert result["ok"] is True
    assert result["skipped"] == "non-posix"


def test_probe_host_sandbox_classifies_apparmor_output() -> None:
    import awb_common.isolation as iso

    class _Completed:
        returncode = 1
        stdout = ""
        stderr = 'apparmor="DENIED" profile="unpriv_bwrap"\nsetpriv: setresuid failed: EPERM'

    orig_posix = iso.is_posix
    orig_which = iso.shutil.which
    orig_run = iso.subprocess.run
    iso.is_posix = lambda: True
    iso.shutil.which = lambda name: f"/usr/bin/{name}"
    iso.subprocess.run = lambda *a, **k: _Completed()
    try:
        result = probe_host_sandbox()
    finally:
        iso.is_posix = orig_posix
        iso.shutil.which = orig_which
        iso.subprocess.run = orig_run
    assert result["ok"] is False
    assert result["code"] == HOST_SANDBOX_APPARMOR_CODE


def test_doctor_sandbox_shell_smoke_ok() -> None:
    """sandbox_shell_exec passes when a probe command runs under the sandbox."""
    import awb_common.isolation as iso

    op = make_operator(
        personal_root=tempfile.gettempdir(),
        home_dir=str(Path(tempfile.gettempdir()) / "home"),
    )

    class _Proc:
        returncode = 0

        def communicate(self, timeout: float | None = None) -> tuple[bytes, bytes]:
            return b"sandbox-ok\n", b""

    orig = iso.spawn_as_operator
    iso.spawn_as_operator = lambda *a, **k: _Proc()
    try:
        res = doctor_operator(op, make_settings())
    finally:
        iso.spawn_as_operator = orig
    if is_posix():
        smoke = next(c for c in res["checks"] if c["name"] == "sandbox_shell_exec")
        assert smoke["ok"] is True, smoke


def test_doctor_sandbox_shell_smoke_fails_on_exit() -> None:
    """Non-zero probe exit (e.g. Permission denied) fails sandbox_shell_exec."""
    import awb_common.isolation as iso

    op = make_operator(
        personal_root=tempfile.gettempdir(),
        home_dir=str(Path(tempfile.gettempdir()) / "home"),
    )

    class _Proc:
        returncode = 1

        def communicate(self, timeout: float | None = None) -> tuple[bytes, bytes]:
            return b"", b""

    orig = iso.spawn_as_operator
    iso.spawn_as_operator = lambda *a, **k: _Proc()
    try:
        res = doctor_operator(op, make_settings())
    finally:
        iso.spawn_as_operator = orig
    if is_posix():
        smoke = next(c for c in res["checks"] if c["name"] == "sandbox_shell_exec")
        assert smoke["ok"] is False, smoke


def test_doctor_sandbox_shell_smoke_skipped_non_posix() -> None:
    """Non-POSIX hosts skip the sandbox probe (no bwrap sandbox there)."""
    import awb_common.isolation as iso

    op = make_operator()
    orig = iso.is_posix
    iso.is_posix = lambda: False
    try:
        res = doctor_operator(op, make_settings())
    finally:
        iso.is_posix = orig
    names = [c["name"] for c in res["checks"]]
    assert "sandbox_shell_exec" not in names or all(
        c["ok"] for c in res["checks"] if c["name"] == "sandbox_shell_exec"
    )


def test_build_bwrap_command_shape() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td) / "alice"
        (root / "home").mkdir(parents=True)
        (root / "workspaces" / "default").mkdir(parents=True)
        op = make_operator(
                personal_root=str(root),
            home_dir=str(root / "home"),
        )
        cwd = root / "workspaces" / "default"
        argv = build_bwrap_command(
            op, ["echo", "hi"], cwd=cwd, uid=30001, gid=30001
        )
        assert argv[0] == "bwrap"
        assert "--" in argv
        # After first --: raise OOM score, setpriv drop, then real command.
        after = argv[argv.index("--") + 1 :]
        assert after[:4] == ["choom", "-n", "800", "--"]
        after = after[4:]
        assert after[0] == "setpriv"
        assert "--reuid=30001" in after
        assert "--regid=30001" in after
        assert after[-2:] == ["echo", "hi"]
        from awb_common.isolation import wrap_undumpable

        if wrap_undumpable(["echo", "hi"]) != ["echo", "hi"]:
            assert any(str(x).endswith("awb-undumpable.py") for x in after)
        term_argv = build_bwrap_command(
            op,
            ["bash", "-l"],
            cwd=cwd,
            uid=30001,
            gid=30001,
            include_agent_tools=False,
        )
        term_after = term_argv[term_argv.index("--") + 1 :]
        assert not any(str(x).endswith("awb-undumpable.py") for x in term_after)
        assert "--bind" in argv
        bind_idx = argv.index("--bind")
        assert argv[bind_idx + 1] == str(root.resolve())
        assert argv[bind_idx + 2] == str(root.resolve())
        # /term must not bind the whole personal_root (that exposes state/).
        term_joined = " ".join(term_argv)
        assert f"--bind {root.resolve()} {root.resolve()}" not in term_joined
        assert f"--bind {root.resolve() / 'home'} {root.resolve() / 'home'}" in term_joined
        assert f"--bind {root.resolve() / 'workspaces'} {root.resolve() / 'workspaces'}" in term_joined
        assert "--dir" in term_argv
        assert str(root.resolve()) in term_argv
        # 非 jail 的 /term 不该给 HOME 铺 0777 tmpfs（那是单工作区 jail 才做的
        # 事，见 build_bwrap_command 里 writable_root 那支）。原来这里断言的是
        # 「整个 argv 里没有 --perms」，拿它当上面那件事的代理；现在 /tmp 与
        # /var/tmp 合法地带了 --perms 1777（嵌套沙箱要在 /tmp 里 mkdir），代理
        # 失效，收窄成直接断言 HOME 没有被 tmpfs 盖掉。
        home_path = str((root / "home").resolve())
        assert f"--tmpfs {home_path}" not in term_joined
        assert "0777" not in term_argv
        assert "--unshare-user" not in argv
        # Secrets must never enter the cmdline: no --setenv / --clearenv (env
        # is inherited from the wrapper so /proc/<pid>/cmdline stays clean).
        assert "--setenv" not in argv and "--clearenv" not in argv
        # Overlay dests must already exist on the host. Binding a missing
        # /usr/bin/python under a read-only /usr makes bwrap fail closed.
        for i, a in enumerate(argv):
            if a == "--ro-bind" and i + 2 < len(argv):
                dest = Path(argv[i + 2])
                if str(dest).startswith(("/bin/", "/usr/bin/")):
                    assert dest.exists(), f"overlay of missing path {dest}"
        # Regression: every --ro-bind/--bind target whose parent dir does NOT
        # exist on the host must be pre-declared with --dir. bwrap auto-creates
        # a missing parent as 0700 root, which the dropped operator uid cannot
        # traverse — every shell command dies with "exec: ... Permission
        # denied" (AWB sandbox hit this when /opt/awb/real was added without
        # --dir). Host paths (/usr, /etc/passwd, ...) are already mounted so
        # their parents exist in the sandbox and need no declaration.
        declared_dirs = {
            argv[i + 1] for i, a in enumerate(argv) if a == "--dir" and i + 1 < len(argv)
        }
        for i, a in enumerate(argv):
            if a not in ("--ro-bind", "--bind") or i + 2 >= len(argv):
                continue
            dest = argv[i + 2]
            # In-sandbox Linux paths parse as strings; only judge host-exists
            # for host-style absolute paths that Path() can stat natively.
            if not dest.startswith("/"):
                continue
            parent = dest.rsplit("/", 1)[0]
            if parent in ("", "/"):
                continue
            if Path(parent).exists():
                continue
            assert parent in declared_dirs, (
                f"bind target {dest} parent {parent} lacks --dir declaration"
            )
        assert "/opt/awb/real" in declared_dirs, "sandbox real-interpreter dir must be --dir declared"
        # Must not expose the whole /data tree as a bind source.
        joined = " ".join(argv)
        assert "--bind /data /data" not in joined
        # cwd outside personal_root must fail closed
        try:
            build_bwrap_command(
                op, ["true"], cwd=Path(td), uid=30001, gid=30001
            )
        except Exception as e:  # noqa: BLE001
            assert getattr(e, "code", "") == "isolation_sandbox_cwd_escape"
        else:
            raise AssertionError("expected isolation_sandbox_cwd_escape")
        assert "--new-session" in argv
        short_argv = build_bwrap_command(
            op, ["git", "status"], cwd=cwd, uid=30001, gid=30001, new_session=False
        )
        assert "--new-session" not in short_argv
        assert "--die-with-parent" in short_argv
        assert "--unshare-pid" in short_argv


@pytest.mark.skipif(os.name == "nt", reason='需要 bwrap / POSIX 路径（本机没有 bwrap，路径契约也不成立）')
def test_build_bwrap_command_term_jail_is_single_workspace() -> None:
    """Interactive /term sees one workspace + a throwaway HOME, nothing else.

    Regression: the cwd check in ``term.resolve_workspace_root`` only validates
    the *starting* directory. Once bash runs, ``cd ..`` walked into sibling
    workspaces and the real HOME (.claude / .ssh). The boundary has to be the
    mount table, so those paths must not appear as bind sources at all.
    """
    with tempfile.TemporaryDirectory() as td:
        root = Path(td) / "alice"
        home = root / "home"
        home.mkdir(parents=True)
        (root / "state" / "ccmgr").mkdir(parents=True)
        target = root / "workspaces" / "proj-a"
        sibling = root / "workspaces" / "proj-b"
        target.mkdir(parents=True)
        sibling.mkdir(parents=True)
        helper = home / ".awb" / "term"
        helper.mkdir(parents=True)
        op = make_operator(personal_root=str(root), home_dir=str(home))

        argv = build_bwrap_command(
            op,
            ["bash", "-i"],
            cwd=target,
            uid=30001,
            gid=30001,
            include_agent_tools=False,
            writable_root=target,
            extra_ro_binds=[str(helper)],
        )
        joined = " ".join(argv)

        # The one workspace the shell was opened in is writable.
        assert f"--bind {target} {target}" in joined
        # Everything else in the operator tree is absent, not merely unwritable.
        assert str(sibling) not in joined
        assert f"{root / 'workspaces'} {root / 'workspaces'}" not in joined
        assert f"--bind {home} {home}" not in joined
        assert str(root / "state") not in joined

        # HOME is a fresh tmpfs the operator uid can actually write to.
        # 扫描 `--perms 0777 --tmpfs <home>` 这个精确四元组来定位，不能取第一个
        # --perms —— /tmp 与 /var/tmp 现在也带 --perms 1777（嵌套沙箱要在 /tmp
        # 里 mkdir），排在 HOME 前面；home 路径本身在 argv 里也不止出现一次。
        want = ["--perms", "0777", "--tmpfs", str(home)]
        perms_idx = next(
            (i for i in range(len(argv) - 3) if argv[i : i + 4] == want),
            -1,
        )
        assert perms_idx >= 0, f"没找到 HOME 的 0777 tmpfs 挂载：{want}"
        # TMPDIR is $HOME/tmp; the fresh tmpfs has no such dir, so it must be
        # created writable or tempfile() falls through to the cwd and writes
        # scratch files into the user's workspace.
        assert argv[perms_idx + 4 : perms_idx + 8] == [
            "--perms",
            "0777",
            "--dir",
            str(home / "tmp"),
        ]

        # bashrc / deny-bin are ro-bound back in *after* the tmpfs, and their
        # parent is --dir declared (bwrap would otherwise auto-create it 0700
        # root and the dropped uid could not traverse into it).
        tmpfs_at = argv.index("--tmpfs", perms_idx)
        helper_at = argv.index(str(helper), tmpfs_at)
        assert argv[helper_at - 1] == "--ro-bind"
        assert ["--dir", str(helper.parent)] == argv[helper_at - 3 : helper_at - 1]

        # Fail closed on a jail that is not a strict subdir of personal_root.
        for bad, code in (
            (root, "isolation_sandbox_jail_too_wide"),
            (Path(td), "isolation_sandbox_jail_escape"),
        ):
            try:
                build_bwrap_command(
                    op,
                    ["bash"],
                    cwd=target,
                    uid=30001,
                    gid=30001,
                    include_agent_tools=False,
                    writable_root=bad,
                )
            except Exception as e:  # noqa: BLE001
                assert getattr(e, "code", "") == code
            else:
                raise AssertionError(f"expected {code}")

        # cwd must live inside the jail or the shell cannot chdir into it.
        try:
            build_bwrap_command(
                op,
                ["bash"],
                cwd=sibling,
                uid=30001,
                gid=30001,
                include_agent_tools=False,
                writable_root=target,
            )
        except Exception as e:  # noqa: BLE001
            assert getattr(e, "code", "") == "isolation_sandbox_cwd_escape"
        else:
            raise AssertionError("expected isolation_sandbox_cwd_escape")


def test_minimal_nss_hides_other_tenants(tmp_path: Path) -> None:
    """A sandbox must not be able to enumerate other operators via /etc/passwd.

    The container's real passwd carries one row per provisioned operator, so
    binding it in leaks every tenant's name and uid to every other tenant.
    """
    from awb_common.isolation import OperatorIdentity, ensure_minimal_nss

    if os.name == "nt":
        pytest.skip("POSIX modes / nss layout")

    ident = OperatorIdentity(
        unix_user="awb_alice",
        unix_uid=30001,
        unix_gid=30001,
        home_dir=tmp_path / "alice" / "home",
    )
    nss = ensure_minimal_nss(make_settings(data_dir=tmp_path), ident)
    assert nss is not None

    passwd = (nss / "passwd").read_text(encoding="utf-8")
    group = (nss / "group").read_text(encoding="utf-8")
    users = {line.split(":", 1)[0] for line in passwd.splitlines() if line.strip()}
    assert users == {"root", "nobody", "awb_alice"}
    assert {line.split(":", 1)[0] for line in group.splitlines() if line.strip()} == {
        "root",
        "nogroup",
        "awb_alice",
    }
    # Own row must still resolve, or whoami / ls -l break inside the sandbox.
    assert f"awb_alice:x:30001:30001::{ident.home_dir}:" in passwd

    # Operator-readable, but written outside the operator tree and not
    # operator-writable — otherwise they could edit the file about to be bound
    # over their own /etc/passwd.
    assert (nss / "passwd").stat().st_mode & 0o777 == 0o644
    assert nss.stat().st_mode & 0o777 == 0o711
    assert nss.is_relative_to(tmp_path / "nss")
    assert not nss.is_relative_to(tmp_path / "operators")

    # The generated files replace the host's, they do not sit alongside them.
    root = tmp_path / "alice"
    (root / "home").mkdir(parents=True, exist_ok=True)
    (root / "workspaces" / "w").mkdir(parents=True, exist_ok=True)
    op = make_operator(personal_root=str(root), home_dir=str(root / "home"))
    argv = build_bwrap_command(
        op,
        ["bash"],
        cwd=root / "workspaces" / "w",
        uid=30001,
        gid=30001,
        include_agent_tools=False,
        nss_dir=nss,
    )
    joined = " ".join(str(a) for a in argv)
    assert f"--ro-bind {nss / 'passwd'} /etc/passwd" in joined
    assert f"--ro-bind {nss / 'group'} /etc/group" in joined
    assert "--ro-bind /etc/passwd /etc/passwd" not in joined
    assert "--ro-bind /etc/group /etc/group" not in joined

    # Without a generated dir we must still fall back to the container's files
    # (a sandbox with no passwd at all breaks uid resolution outright).
    fallback = " ".join(
        str(a)
        for a in build_bwrap_command(
            op,
            ["bash"],
            cwd=root / "workspaces" / "w",
            uid=30001,
            gid=30001,
            include_agent_tools=False,
        )
    )
    assert "--ro-bind /etc/passwd /etc/passwd" in fallback


def test_build_bwrap_command_extra_binds_for_ssh_helper() -> None:
    """SSH helper is not the agent, but still needs its bundle and socket dir."""
    with tempfile.TemporaryDirectory() as td:
        root = Path(td) / "alice"
        (root / "home").mkdir(parents=True)
        (root / "workspaces" / "default").mkdir(parents=True)
        sock_dir = root / "state" / "ssh"
        sock_dir.mkdir(parents=True)
        bundle = root / "kwork-ssh.cjs"
        bundle.write_text("// bundle", encoding="utf-8")
        outside = Path(td) / "other-operator" / "state" / "ssh"
        outside.mkdir(parents=True)
        op = make_operator(
            personal_root=str(root),
            home_dir=str(root / "home"),
        )
        cwd = root / "workspaces" / "default"
        argv = build_bwrap_command(
            op,
            ["node", str(bundle), "--serve"],
            cwd=cwd,
            uid=30001,
            gid=30001,
            include_agent_tools=False,
            extra_ro_binds=[str(bundle)],
            extra_binds=[str(sock_dir)],
        )
        joined = " ".join(argv)
        assert "--new-session" in argv
        assert f"--ro-bind {bundle.resolve()} {bundle.resolve()}" in joined
        assert f"--bind {sock_dir.resolve()} {sock_dir.resolve()}" in joined
        assert f"--bind {root.resolve()} {root.resolve()}" not in joined
        assert "/opt/awb/cc-mgr" not in joined
        try:
            build_bwrap_command(
                op,
                ["node", "--serve"],
                cwd=cwd,
                uid=30001,
                gid=30001,
                include_agent_tools=False,
                extra_binds=[str(outside)],
            )
        except IsolationError as e:
            assert e.code == "isolation_sandbox_bind_escape"
        else:
            raise AssertionError("expected isolation_sandbox_bind_escape")


def test_codex_home_customization_links(tmp_path: Path) -> None:
    """codex-home/{AGENTS.md, skills/xdt-codex, skills/xdt-agents} must be
    *relative* symlinks resolving to the operator's own .codex/* and the
    cross-engine shared .agents/skills — names reverse-engineered from the
    desktop's codex-global-{skills,rules}.ts, not guessed (see isolation.py
    module comment above codex_home_dir)."""
    if os.name == "nt":
        pytest.skip("codex-home customization uses POSIX symlinks")
    from awb_common.isolation import (
        CODEX_HOME_RULES_LINK_NAME,
        CODEX_HOME_SKILL_LINK_NAMES,
        _link_codex_home_customizations,
        codex_home_dir,
    )

    root = tmp_path / "alice"
    home = codex_home_dir(root)
    (home / "skills").mkdir(parents=True)
    (root / "home" / ".codex" / "skills").mkdir(parents=True)
    (root / "home" / ".agents" / "skills").mkdir(parents=True)
    (root / "home" / ".codex" / "AGENTS.md").write_text("# rules", encoding="utf-8")

    uid, gid = os.getuid(), os.getgid()
    _link_codex_home_customizations(root, uid, gid)

    rules_link = home / CODEX_HOME_RULES_LINK_NAME
    assert rules_link.is_symlink()
    assert rules_link.resolve() == (root / "home" / ".codex" / "AGENTS.md").resolve()
    assert rules_link.read_text(encoding="utf-8") == "# rules"

    for name, target in CODEX_HOME_SKILL_LINK_NAMES:
        link = home / "skills" / name
        assert link.is_symlink()
        assert link.resolve() == (root / "home" / target).resolve()

    # Idempotent: calling again with the same layout changes nothing and
    # does not raise (operator provisioning / doctor-fix re-runs this).
    _link_codex_home_customizations(root, uid, gid)
    assert rules_link.is_symlink()

    # A real foreign file already sitting at the link path is an unexpected
    # conflict (this is a brand-new mechanism, not a migration target like
    # Claude's), and must fail loudly rather than silently delete it.
    foreign = home / "skills" / "someone-elses-real-dir"
    foreign.mkdir()
    from awb_common.isolation import IsolationError, _ensure_relative_link

    with pytest.raises(IsolationError):
        _ensure_relative_link(foreign, "../../../../.codex/skills", uid, gid)


@pytest.mark.skipif(os.name == "nt", reason="requires POSIX sandbox paths")
def test_engine_runtime_readonly_bind_for_agent_only(tmp_path: Path) -> None:
    data = tmp_path / "data"
    personal = data / "operators" / "alice"
    work = personal / "workspaces" / "default"
    work.mkdir(parents=True)
    (personal / "home").mkdir()
    runtime = data / "engine-runtimes"
    runtime.mkdir()
    op = make_operator(personal_root=str(personal), home_dir=str(personal / "home"))
    agent = build_bwrap_command(op, ["codex", "--version"], cwd=work, uid=30001, gid=30001)
    term = build_bwrap_command(op, ["bash"], cwd=work, uid=30001, gid=30001, include_agent_tools=False)
    bind = ["--ro-bind", str(runtime), str(runtime)]
    assert any(agent[i:i + 3] == bind for i in range(len(agent) - 2))
    assert not any(term[i:i + 3] == bind for i in range(len(term) - 2))


@pytest.mark.skipif(os.name == "nt", reason='需要 bwrap / POSIX 路径（本机没有 bwrap，路径契约也不成立）')
def test_build_bwrap_command_codex_ro_bind(monkeypatch) -> None:
    """codex standalone is statically linked (musl, verified 2026-09-04) —
    the sandbox only needs this one ro-bind, but skipping it entirely makes
    codex unexecutable inside the sandbox (measured: FileNotFoundError).

    /opt/awb/codex is not actually installed in this test environment (it is
    only present inside the built execution-node image), so this monkeypatch
    simulates its presence — mirrors _ro_bind_if_exists's own "deny by
    absence" contract without depending on real image layout.
    """
    orig_exists = Path.exists

    def _fake_exists(self: Path, *a: object, **kw: object) -> bool:
        if str(self) == "/opt/awb/codex":
            return True
        return orig_exists(self, *a, **kw)

    monkeypatch.setattr(Path, "exists", _fake_exists)
    with tempfile.TemporaryDirectory() as td:
        root = Path(td) / "alice"
        (root / "home").mkdir(parents=True)
        (root / "workspaces" / "default").mkdir(parents=True)
        op = make_operator(personal_root=str(root), home_dir=str(root / "home"))
        cwd = root / "workspaces" / "default"
        argv = build_bwrap_command(op, ["codex", "--version"], cwd=cwd, uid=30001, gid=30001)
        joined = " ".join(argv)
        assert "--ro-bind /opt/awb/codex /opt/awb/codex" in joined
        declared_dirs = {
            argv[i + 1] for i, a in enumerate(argv) if a == "--dir" and i + 1 < len(argv)
        }
        assert "/opt/awb" in declared_dirs


@pytest.mark.skipif(os.name == "nt", reason='需要 bwrap / POSIX 路径（本机没有 bwrap，路径契约也不成立）')
def test_build_bwrap_command_codex_extra_ro_bind_pairs() -> None:
    """The metering-backdoor gate's mechanism (契约 §1 / P1 实测): a platform
    file living OUTSIDE personal_root gets ro-bind-mounted onto a path INSIDE
    it, positioned after the personal_root --bind so it shadows just that one
    path. Real EROFS/EBUSY enforcement needs a live bwrap+root exec (measured
    separately); this proves the argv
    this function builds is the one that measurement was run against."""
    with tempfile.TemporaryDirectory() as td:
        root = Path(td) / "alice"
        (root / "home").mkdir(parents=True)
        (root / "workspaces" / "default").mkdir(parents=True)
        op = make_operator(personal_root=str(root), home_dir=str(root / "home"))
        cwd = root / "workspaces" / "default"

        outside = Path(td) / "platform-state" / "op_1.auth.json"
        outside.parent.mkdir(parents=True)
        outside.write_text("{}", encoding="utf-8")
        from awb_common.isolation import codex_home_dir

        dest = codex_home_dir(root) / "auth.json"

        argv = build_bwrap_command(
            op,
            ["codex"],
            cwd=cwd,
            uid=30001,
            gid=30001,
            extra_ro_bind_pairs=[(str(outside), str(dest))],
        )
        joined = " ".join(argv)
        assert f"--ro-bind {outside.resolve()} {dest}" in joined

        # The overlay bind must come strictly after the broad personal_root
        # bind — bwrap applies binds in argv order, and a later bind at an
        # already-covered path is what shadows it (verified 2026-09-04:
        # without this ordering the overlay has no effect).
        personal_bind_idx = argv.index("--bind")
        overlay_idx = argv.index("--ro-bind", argv.index(str(outside.resolve())) - 1)
        assert overlay_idx > personal_bind_idx

        declared_dirs = {
            argv[i + 1] for i, a in enumerate(argv) if a == "--dir" and i + 1 < len(argv)
        }
        assert str(dest.parent) in declared_dirs

        # A source that does not exist yet (e.g. gateway mode's absent
        # auth.json) is silently omitted, not bound as a broken link.
        missing_src = Path(td) / "platform-state" / "does-not-exist.json"
        argv2 = build_bwrap_command(
            op,
            ["codex"],
            cwd=cwd,
            uid=30001,
            gid=30001,
            extra_ro_bind_pairs=[(str(missing_src), str(dest))],
        )
        assert str(missing_src) not in " ".join(argv2)

        # Destination must still resolve inside personal_root — fail closed
        # exactly like the existing extra_binds validation, not a new rule.
        try:
            build_bwrap_command(
                op,
                ["codex"],
                cwd=cwd,
                uid=30001,
                gid=30001,
                extra_ro_bind_pairs=[(str(outside), str(Path(td) / "elsewhere.json"))],
            )
        except IsolationError as e:
            assert e.code == "isolation_sandbox_bind_escape"
        else:
            raise AssertionError("expected isolation_sandbox_bind_escape")


@pytest.mark.skipif(os.name == "nt", reason='需要 bwrap / POSIX 路径')
def test_build_bwrap_command_tmp_bind_pair_lands_after_private_tmp(tmp_path: Path) -> None:
    """codex ≥0.156 socket dir: a dir from the operator tree or its platform-side
    socket root is bound writable at a fixed path under the sandbox /tmp, after
    the private tmpfs so it is not shadowed; anything else is refused."""
    root = tmp_path / "alice"
    (root / "home").mkdir(parents=True)
    (root / "workspaces" / "default").mkdir(parents=True)
    daemon_dir = root / "state" / "codex" / "daemon"
    daemon_dir.mkdir(parents=True)
    op = make_operator(personal_root=str(root), home_dir=str(root / "home"))

    argv = build_bwrap_command(
        op,
        ["codex"],
        cwd=root / "workspaces" / "default",
        uid=30001,
        gid=30001,
        extra_tmp_bind_pairs=[(str(daemon_dir), "/tmp/codex-daemon-30001")],
    )
    bind_idx = next(
        i for i, a in enumerate(argv[:-2]) if a == "--bind" and argv[i + 2] == "/tmp/codex-daemon-30001"
    )
    assert argv[bind_idx + 1] == str(daemon_dir.resolve())
    assert bind_idx > argv.index("/tmp") > 0

    # The operator's platform-side socket root (outside its tree) is the one other allowed source.
    socket_root = tmp_path / "data" / "daemon-sockets" / op.id
    (socket_root / "codex").mkdir(parents=True)
    argv = build_bwrap_command(
        op,
        ["codex"],
        cwd=root / "workspaces" / "default",
        uid=30001,
        gid=30001,
        extra_tmp_bind_pairs=[(str(socket_root / "codex"), "/tmp/codex-daemon-30001")],
        socket_root=socket_root,
    )
    assert str((socket_root / "codex").resolve()) in argv

    for src, dest in (
        (str(tmp_path / "elsewhere"), "/tmp/codex-daemon-30001"),
        (str(tmp_path / "data" / "daemon-sockets"), "/tmp/codex-daemon-30001"),
        (str(daemon_dir), "/tmp"),
        (str(daemon_dir), "/tmp/../etc"),
        (str(daemon_dir), "/var/codex"),
    ):
        (tmp_path / "elsewhere").mkdir(exist_ok=True)
        with pytest.raises(IsolationError) as exc:
            build_bwrap_command(
                op,
                ["codex"],
                cwd=root / "workspaces" / "default",
                uid=30001,
                gid=30001,
                extra_tmp_bind_pairs=[(src, dest)],
                socket_root=socket_root,
            )
        assert exc.value.code == "isolation_sandbox_bind_escape"


def test_harden_data_dir_modes() -> None:
    with tempfile.TemporaryDirectory() as td:
        data = Path(td)
        (data / "operators").mkdir()
        (data / "ccmgr").mkdir()
        (data / "ccmgr-logs").mkdir()
        (data / "tmp").mkdir()
        (data / "alice-profile.json").write_text("{}", encoding="utf-8")
        (data / "awb.sqlite3").write_bytes(b"")
        # Start world-readable so harden must actually tighten.
        for p in [
            data,
            data / "operators",
            data / "ccmgr",
            data / "alice-profile.json",
            data / "awb.sqlite3",
        ]:
            try:
                p.chmod(0o755 if p.is_dir() else 0o644)
            except OSError:
                pass
        settings = make_settings(data_dir=data)
        report = harden_data_dir(settings)
        if not is_posix():
            assert report.get("skipped") == "non-posix"
            return
        assert (data.stat().st_mode & 0o777) == 0o711
        assert ((data / "operators").stat().st_mode & 0o777) == 0o711
        assert ((data / "ccmgr").stat().st_mode & 0o777) == 0o700
        assert ((data / "alice-profile.json").stat().st_mode & 0o777) == 0o600
        assert ((data / "awb.sqlite3").stat().st_mode & 0o777) == 0o600
        assert report["applied"]


def main() -> int:
    test_sanitize_unix_user()
    test_build_child_env_drops_secrets()
    test_build_child_env_proxy_strips_real_key()
    test_build_child_env_subscription_skips_proxy()
    test_gateway_proxy_close_does_not_recurse()
    test_gateway_proxy_rewrites_auth_header()
    test_gateway_proxy_forwards_sse_without_64k_buffer()
    test_subscription_proxy_injects_bearer_access_not_in_child()
    test_build_child_env_disables_anthropic_keepalive()
    test_operator_identity_rejects_non_posix()
    test_operator_identity_requires_provisioning()
    test_allocate_unix_uid_skips_reserved()
    test_allocate_unix_uid_exhausted()
    test_doctor_reports_unix_uid_collision()
    test_doctor_missing_identity_fails()
    test_classify_sandbox_host_failure_apparmor()
    test_classify_sandbox_host_failure_generic()
    test_probe_host_sandbox_skips_non_posix()
    test_probe_host_sandbox_classifies_apparmor_output()
    test_doctor_sandbox_shell_smoke_ok()
    test_doctor_sandbox_shell_smoke_fails_on_exit()
    test_doctor_sandbox_shell_smoke_skipped_non_posix()
    test_build_bwrap_command_shape()
    test_harden_data_dir_modes()
    print("ISOLATION_OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())


def test_sandbox_tmp_is_world_writable_for_nested_sandboxes() -> None:
    """/tmp 与 /var/tmp 必须挂成 1777，不能吃 bwrap --tmpfs 的默认 0755 root。

    codex 为每次工具执行会嵌套起自己的 bwrap，那层要在 /tmp 下建工作目录。
    默认 0755 下 operator mkdir 不了，每条命令都死在
        bwrap: Can't mkdir /tmp/.git: Permission denied
    表现是 codex 能正常出字、却一个工具都跑不了——本机 lab 实测踩到过。
    Claude 不嵌套沙箱，所以这个默认值一直没暴露，改回去也不会有别的用例变红。
    """
    import awb_common.isolation as iso

    op = _operator_for_tmp_perms_test()
    argv = iso.build_bwrap_command(
        op, ["/bin/true"], cwd=Path(op.personal_root), uid=30003, gid=30003
    )
    for mount in ("/tmp", "/var/tmp"):
        idx = argv.index(mount)
        assert argv[idx - 1] == "--tmpfs", f"{mount} 应当是 tmpfs"
        assert argv[idx - 2] == "1777", f"{mount} 的 --perms 必须是 1777，实际 {argv[idx - 2]}"
        assert argv[idx - 3] == "--perms", f"{mount} 前面必须有 --perms"


def _operator_for_tmp_perms_test():
    import tempfile

    from awb_common.store.types import Operator

    root = tempfile.mkdtemp(prefix="awb-tmp-perms-")
    (Path(root) / "home").mkdir(parents=True, exist_ok=True)
    (Path(root) / "workspaces").mkdir(parents=True, exist_ok=True)
    return Operator(
        id="op_tmpperms",
        name="tmpperms",
        display_name="tmpperms",
        personal_root=root,
        created_at="1970-01-01T00:00:00Z",
        unix_user="awb_tmpperms",
        unix_uid=30003,
        unix_gid=30003,
        home_dir=str(Path(root) / "home"),
        created_unix=True,
    )


def test_build_child_env_per_engine_modes_coexist() -> None:
    """两个引擎模式不同时，各自子进程 env 按自己的模式算。

    Claude 走订阅、Codex 走网关要能同时成立：
      - Claude 子进程：剥掉网关 ANTHROPIC_*，注入 CLAUDE_CODE_OAUTH_*；
      - Codex 子进程：整族清掉 ANTHROPIC_*，带 XDT_CODEX_API_KEY 哨兵。

    这是本仓最容易写错的一处（build_child_env 与 finalize_child_env 各读一次模式），
    所以单独钉一条。
    """
    from awb_common.engine import engine_auth
    from awb_common.engine.gateway_proxy import OPERATOR_DUMMY_TOKEN

    prev_store = engine_auth._store  # type: ignore[attr-defined]
    prev_data_dir = engine_auth._data_dir  # type: ignore[attr-defined]
    prev_cache = engine_auth._oauth_cache  # type: ignore[attr-defined]

    class _MemStore:
        def __init__(self) -> None:
            # Claude 订阅 + Codex 网关
            self._d = {
                engine_auth.mode_key("claude"): {"mode": engine_auth.MODE_SUBSCRIPTION},
                engine_auth.mode_key("codex"): {"mode": engine_auth.MODE_GATEWAY},
            }

        def get_platform_setting(self, key):  # noqa: ANN001
            return self._d.get(key)

        def set_platform_setting(self, key, value, **_k):  # noqa: ANN001
            self._d[key] = value

    tmp = Path(tempfile.mkdtemp(prefix="awb-iso-perengine-"))
    engine_auth.configure(store=_MemStore(), data_dir=tmp)
    engine_auth._oauth_cache = None  # type: ignore[attr-defined]

    class _FakeProxy:
        purpose = "gateway"

        def child_env_overrides(self) -> dict[str, str]:
            return {
                "ANTHROPIC_BASE_URL": "http://127.0.0.1:19999",
                "ANTHROPIC_API_KEY": OPERATOR_DUMMY_TOKEN,
            }

    set_gateway_proxy(_FakeProxy())
    try:
        engine_auth.save_oauth({"accessToken": "at-claude-sub", "refreshToken": "rt"})
        settings = make_settings(isolation_gateway_proxy=True)
        home = Path("/data/operators/alice/home")
        source = {
            "PATH": "/bin",
            "ANTHROPIC_API_KEY": "sk-REAL",
            "ANTHROPIC_BASE_URL": "https://gw.example",
        }

        claude_env = build_child_env(
            settings, unix_user="awb_alice", home_dir=home, source=source, engine="claude",
            subscription_account="default",
        )
        codex_env = build_child_env(
            settings, unix_user="awb_alice", home_dir=home, source=source, engine="codex"
        )

        # Claude：订阅 → 真 key 与网关地址都不在，OAuth 走 env
        assert claude_env.get("ANTHROPIC_API_KEY") != "sk-REAL"
        assert claude_env.get("ANTHROPIC_BASE_URL") != "https://gw.example"
        assert claude_env.get("CLAUDE_CODE_OAUTH_TOKEN") == "at-claude-sub"

        # Codex：网关 → 整族 ANTHROPIC_* 清掉，带哨兵
        assert not any(k.startswith("ANTHROPIC_") for k in codex_env)
        assert codex_env.get("XDT_CODEX_API_KEY") == OPERATOR_DUMMY_TOKEN
        assert "CLAUDE_CODE_OAUTH_TOKEN" not in codex_env
    finally:
        set_gateway_proxy(None)
        engine_auth._store = prev_store  # type: ignore[attr-defined]
        engine_auth._data_dir = prev_data_dir  # type: ignore[attr-defined]
        engine_auth._oauth_cache = prev_cache  # type: ignore[attr-defined]


def _no_proxy_urlopen(req, *, timeout):
    """本机/CI 开着系统代理时，127.0.0.1 出站会被代理拦截（<local> 不覆盖
    127.0.0.1 字面量）。这些用例测的是本地回环服务，显式绕开代理，两端平台
    语义一致，不 skip。"""
    import urllib.request

    return urllib.request.build_opener(urllib.request.ProxyHandler({})).open(
        req, timeout=timeout
    )


# Runs entirely in its own subprocess (see test below for why): opens a PTY,
# forks twice — mirroring bwrap's own process (setsid, via ``ctty_fn``) plus
# the extra fork its ``--unshare-pid`` reaper indirection adds before the
# final shell exec — then reports what the shell saw on that terminal.
# ``ctty_fn`` is ``"fixed"`` (setsid()+TIOCSCTTY, i.e. pty_ctty_preexec_fn) or
# ``"broken"`` (bare setsid(), i.e. what bwrap --new-session does on its own)
# so the same script proves both the bug and the fix.
_PTY_JOB_CONTROL_PROBE = r"""
import fcntl, json, os, pty, select, sys, termios, time

ctty_fn = sys.argv[1]
bash = sys.argv[2]
shared_dir = sys.argv[3]

master_fd, slave_fd = pty.openpty()
outer_pid = os.fork()
if outer_pid == 0:
    if ctty_fn == "fixed":
        # Exercise the real function under test, not a re-implementation —
        # a regression in pty_ctty_preexec_fn itself must fail this test.
        sys.path.insert(0, shared_dir)
        from awb_common.isolation import pty_ctty_preexec_fn
        pty_ctty_preexec_fn(slave_fd)()
    else:
        os.setsid()  # what bwrap --new-session does on its own — the bug
    os.dup2(slave_fd, 0)
    os.dup2(slave_fd, 1)
    os.dup2(slave_fd, 2)
    inner = os.fork()
    if inner == 0:
        os.execvp(bash, [bash, "-i"])
        os._exit(127)
    os.waitpid(inner, 0)
    os._exit(0)

os.close(slave_fd)

def read_until(marker, timeout=5.0):
    out = b""
    end = time.time() + timeout
    while time.time() < end and marker not in out:
        r, _, _ = select.select([master_fd], [], [], 0.2)
        if not r:
            continue
        try:
            chunk = os.read(master_fd, 65536)
        except OSError:
            break
        if not chunk:
            break
        out += chunk
    return out

banner = read_until(b"$")
# The pty echoes typed keystrokes verbatim (kernel line discipline), so a
# literal "TESTDONE" in the command we send would show up in `out` from the
# echo alone, before the shell has executed anything. Split the marker with
# an empty quoted string bash's own word-splitting joins back together: the
# raw echo shows "TES''TDONE" (never the contiguous marker), only bash's
# actual printf output does.
os.write(master_fd, b"tty; set -o | grep monitor; printf '%s\\n' TES''TDONE\n")
out = read_until(b"TESTDONE").decode(errors="replace")
os.write(master_fd, b"exit\n")
os.waitpid(outer_pid, 0)
print(json.dumps({"out": banner.decode(errors="replace") + out}))
"""


def _run_pty_job_control_probe(ctty_fn: str, bash: str) -> str:
    shared_dir = str(_SERVER / "shared")
    result = subprocess.run(
        [sys.executable, "-c", _PTY_JOB_CONTROL_PROBE, ctty_fn, bash, shared_dir],
        capture_output=True,
        text=True,
        timeout=20,
    )
    assert result.returncode == 0, f"probe crashed: {result.stderr}"
    return json.loads(result.stdout)["out"]


def test_pty_ctty_preexec_fn_gives_shell_job_control() -> None:
    """Regression: interactive /term bash had no job control.

    ``bwrap --new-session`` calls setsid() in an ancestor of the final shell
    (bwrap's own process, before its ``--unshare-pid`` reaper and ``setpriv``
    fork further) but never reattaches a controlling terminal — the shell
    ends up in a session that never had one, and bash's own job-control setup
    fails with ``cannot set terminal process group (…): Inappropriate ioctl
    for device`` / ``no job control in this shell``.

    ``_PTY_JOB_CONTROL_PROBE`` reproduces that exact process shape without
    bwrap or root (an extra fork between the setsid() and the final shell
    exec, mirroring the ``--unshare-pid`` reaper indirection) and proves both
    directions: ``"broken"`` (bare setsid(), what bwrap does on its own) hits
    the bug; ``"fixed"`` (setsid()+TIOCSCTTY, ``pty_ctty_preexec_fn``'s actual
    body) does not.

    Runs the probe in a fresh subprocess rather than forking straight out of
    the pytest worker: this worker's own session/controlling-terminal state
    is harness-dependent (observed already being its own session leader with
    no ctty under this runner), which would silently change what the fork
    tree inherits and make the assertions test the harness, not the fix.
    """
    if not is_posix():
        pytest.skip("PTY job control is POSIX-only")
    bash = shutil.which("bash")
    if not bash:
        pytest.skip("bash not available")

    broken = _run_pty_job_control_probe("broken", bash)
    assert "cannot set terminal process group" in broken, broken
    assert "no job control" in broken, broken

    fixed = _run_pty_job_control_probe("fixed", bash)
    assert "cannot set terminal process group" not in fixed, fixed
    assert "no job control" not in fixed, fixed
    tty_line = next(line for line in fixed.splitlines() if line.startswith("/dev/"))
    assert tty_line.startswith("/dev/pts/"), fixed
    assert re.search(r"monitor\s+on", fixed), fixed


@pytest.mark.skipif(
    os.name == "nt" or os.geteuid() != 0,
    reason="requires real root (CAP_SETUID) to fork+drop uid into bwrap",
)
def test_spawn_as_operator_interactive_shell_has_job_control(tmp_path: Path) -> None:
    """End-to-end: the same fix through the real ``spawn_as_operator``+bwrap
    path used by ``awb_node.session.term``. Skipped without real root; run in
    the lab container (docker exec into execution-node, root) to verify.
    """
    import pty
    import pwd

    from awb_common.store.types import Operator as _Operator

    personal = tmp_path / "op"
    home = personal / "home"
    home.mkdir(parents=True)
    (personal / "workspaces" / "default").mkdir(parents=True)
    os.chmod(tmp_path, 0o711)
    os.chmod(personal, 0o711)

    account = pwd.getpwnam("nobody")
    op = _Operator(
        id="op_pty_e2e",
        name="ptye2e",
        display_name="PTY E2E",
        personal_root=str(personal),
        created_at="2026-01-01T00:00:00+08:00",
        unix_user=account.pw_name,
        unix_uid=account.pw_uid,
        unix_gid=account.pw_gid,
        home_dir=str(home),
    )
    settings = Settings(data_dir=tmp_path / "node-data")

    master_fd, slave_fd = pty.openpty()
    proc = spawn_as_operator(
        settings,
        op,
        ["/bin/bash", "-i"],
        cwd=personal / "workspaces" / "default",
        env={"PATH": "/usr/bin:/bin", "TERM": "xterm-256color", "HOME": str(home)},
        stdin=slave_fd,
        stdout=slave_fd,
        stderr=slave_fd,
        include_agent_tools=False,
        writable_root=personal / "workspaces" / "default",
        new_session=False,
        preexec_fn=pty_ctty_preexec_fn(slave_fd),
        pass_fds=(slave_fd,),
    )
    os.close(slave_fd)
    try:
        import select
        import time

        def read_until(marker: bytes, timeout: float = 5.0) -> bytes:
            out = b""
            end = time.time() + timeout
            while time.time() < end and marker not in out:
                r, _, _ = select.select([master_fd], [], [], 0.2)
                if not r:
                    continue
                try:
                    chunk = os.read(master_fd, 65536)
                except OSError:
                    break
                if not chunk:
                    break
                out += chunk
            return out

        read_until(b"$")
        # See _PTY_JOB_CONTROL_PROBE: split the marker so the raw tty echo of
        # our own keystrokes can't satisfy read_until before bash executes.
        os.write(master_fd, b"tty; set -o | grep monitor; printf '%s\\n' TES''TDONE\n")
        out = read_until(b"TESTDONE").decode(errors="replace")
        os.write(master_fd, b"exit\n")
    finally:
        os.close(master_fd)
        proc.wait(timeout=5)

    assert "cannot set terminal process group" not in out, out
    assert "no job control" not in out, out
    assert re.search(r"monitor\s+on", out), out


def _spawn_from_short_thread(settings, op, cmd, cwd: Path, linger: float = 0.0):
    """在一条随后就退出的线程里调 spawn_as_operator（Team 运行的线程就是这样），返回 Popen 和那条线程。"""
    import threading
    import time

    out: dict[str, Any] = {}

    def run() -> None:
        out["proc"] = spawn_as_operator(settings, op, cmd, cwd=cwd, env={"PATH": "/usr/bin:/bin"},
                                        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                        stderr=subprocess.DEVNULL, enforce_workspace_quota=False)
        time.sleep(linger)

    caller = threading.Thread(target=run, name="team-run-short")
    caller.start()
    caller.join()
    return out["proc"], caller


def test_sandbox_is_forked_from_the_long_lived_spawn_thread(tmp_path: Path, monkeypatch) -> None:
    """bwrap --die-with-parent 绑的是 fork 它的线程：不能在调用方（会退出的 Team 运行线程）里 fork。"""
    import threading

    import awb_common.isolation as iso

    class _Passwd:
        pw_uid = 30001
        pw_gid = 30001

    forked_on: list[str] = []

    class _Popen:
        def __init__(self, *_a: Any, **_k: Any) -> None:
            forked_on.append(threading.current_thread().name)

    monkeypatch.setattr(iso, "pwd", type("Pwd", (), {"getpwnam": lambda _user: _Passwd()}), raising=False)
    monkeypatch.setattr(iso, "_choose_spawn_backend", lambda _s: "setuid")
    monkeypatch.setattr(iso, "_choose_sandbox_backend", lambda _s, required: "bwrap")
    monkeypatch.setattr(iso.shutil, "which", lambda name: f"/usr/bin/{name}")
    monkeypatch.setattr(iso, "build_bwrap_command", lambda op, cmd, **_k: ["bwrap", *cmd])
    monkeypatch.setattr(iso, "ensure_minimal_nss", lambda _s, _i: tmp_path)
    monkeypatch.setattr(iso.subprocess, "Popen", _Popen)
    op = make_operator(personal_root=str(tmp_path / "alice"), home_dir=str(tmp_path / "alice" / "home"))

    proc, caller = _spawn_from_short_thread(make_settings(data_dir=tmp_path), op, ["sleep", "1"], tmp_path)
    assert isinstance(proc, _Popen)
    assert forked_on and forked_on[0].startswith("sandbox-spawn"), forked_on
    assert forked_on[0] != caller.name


@pytest.mark.skipif(
    os.name == "nt" or os.geteuid() != 0 or shutil.which("bwrap") is None,
    reason="requires real root + bwrap; run in the lab execution-node container",
)
def test_daemon_survives_the_thread_that_spawned_it(tmp_path: Path) -> None:
    """真 bwrap：拉起进程的线程退出后，进程还活着（原来会被 PR_SET_PDEATHSIG 立刻 SIGKILL）。"""
    import pwd as _pwd
    import time

    try:
        entry = next(e for e in _pwd.getpwall() if e.pw_name.startswith("awb_") and e.pw_uid >= 30000)
    except StopIteration:
        pytest.skip("no provisioned operator unix user in this container")
    personal = tmp_path / "op"
    (personal / "home").mkdir(parents=True)
    os.chmod(tmp_path, 0o711)
    os.chmod(personal, 0o711)
    from awb_common.store.types import Operator as _Operator

    op = _Operator(id="op_spawn_thread", name="spawnthread", display_name="spawn thread",
                   personal_root=str(personal), created_at="2026-11-05T00:00:00+08:00",
                   unix_user=entry.pw_name, unix_uid=entry.pw_uid, unix_gid=entry.pw_gid,
                   home_dir=str(personal / "home"))
    proc, _ = _spawn_from_short_thread(load_settings(), op, ["/bin/sleep", "30"], personal, linger=1.0)
    try:
        time.sleep(1.0)
        assert proc.poll() is None, f"拉起它的线程一退出就被杀了: returncode={proc.returncode}"
    finally:
        proc.kill()
        proc.wait(timeout=5)


def test_minimal_nss_logs_write_failure(tmp_path: Path, caplog) -> None:
    from awb_common.isolation import OperatorIdentity, ensure_minimal_nss

    (tmp_path / "nss").touch()
    ident = OperatorIdentity(unix_user="awb_alice", unix_uid=30001, unix_gid=30001, home_dir=tmp_path)
    assert ensure_minimal_nss(make_settings(data_dir=tmp_path), ident) is None
    assert "minimal nss generation failed for awb_alice" in caplog.text


@pytest.mark.skipif(os.name == "nt", reason="需要 POSIX 路径")
def test_team_runtime_bwrap_binds_only_selected_paths(tmp_path: Path) -> None:
    personal = tmp_path / "operators" / "alice"
    home = personal / "home"
    workspace = personal / "workspaces" / "assigned"
    private_workspace = workspace.with_name("private")
    platform_runtime = tmp_path / "team-runtime"
    scoped_root = platform_runtime / "alice" / "scope"
    memory = personal / "state" / "maker-memory" / "ssh-awb-0123456789abcdef"
    memory_target = scoped_root / "state" / "maker-memory" / memory.name
    chat = personal / "tmp" / "chats" / "current"
    sibling_chat = chat.with_name("other")
    skill = home / ".agents" / "skills" / "team-assigned"
    skill_target = scoped_root / "home" / ".agents" / "skills" / skill.name
    socket_dir = tmp_path / "daemon-sockets" / "alice" / "team" / "scope" / "codex"
    for directory in (workspace, private_workspace, memory, chat, sibling_chat, skill, socket_dir, scoped_root):
        directory.mkdir(parents=True)
    op = make_operator(personal_root=str(personal), home_dir=str(home))
    options = {
        "cwd": workspace,
        "uid": 30001,
        "gid": 30001,
        "scoped_root": scoped_root,
        "scoped_base": platform_runtime,
        "scoped_chat_dir": chat,
        "scoped_memory_bind": (str(memory), str(memory_target)),
        "extra_ro_bind_pairs": [(str(skill), str(skill_target))],
        "socket_root": socket_dir,
        "extra_tmp_bind_pairs": [(str(socket_dir), "/tmp/assigned-socket")],
    }
    for engine in ("claude", "codex"):
        command = build_bwrap_command(op, [engine], **options)
        binds = {
            (flag, command[index + 1], command[index + 2])
            for index, flag in enumerate(command)
            if flag in ("--bind", "--ro-bind")
        }
        assert ("--bind", str(workspace), str(workspace)) in binds
        assert ("--bind", str(scoped_root), str(scoped_root)) in binds
        assert ("--bind", str(chat), str(chat)) in binds
        assert ("--bind", str(memory), str(memory_target)) in binds
        assert ("--ro-bind", str(skill), str(skill_target)) in binds
        assert ("--bind", str(socket_dir), "/tmp/assigned-socket") in binds
        assert not {
            str(personal), str(home), str(private_workspace), str(memory.parent),
            str(chat.parent), str(chat.parent.parent), str(sibling_chat),
            str(skill.parent), str(scoped_root.parent), str(socket_dir.parent),
        } & {source for _flag, source, _dest in binds}
        assert ["--tmpfs", "/tmp"] == command[command.index("/tmp") - 1:command.index("/tmp") + 1]

    alias = chat.with_name("alias")
    alias.symlink_to(chat, target_is_directory=True)
    for invalid in (chat.parent, chat.parent.parent, alias, chat.parent / ".." / "chats" / chat.name):
        with pytest.raises(IsolationError, match="invalid Team chat temp mount"):
            build_bwrap_command(op, ["codex"], **(options | {"scoped_chat_dir": invalid}))

    with pytest.raises(IsolationError):
        build_bwrap_command(op, ["codex"], **(options | {"extra_binds": [str(home)]}))
    with pytest.raises(IsolationError):
        build_bwrap_command(op, ["claude"], **(options | {
            "extra_ro_bind_pairs": [(str(home), str(skill_target))],
        }))
    with pytest.raises(IsolationError):
        build_bwrap_command(op, ["codex"], **(options | {
            "extra_tmp_bind_pairs": [(str(socket_dir.parent), "/tmp/other")],
        }))


@pytest.mark.skipif(os.name == "nt", reason="需要 POSIX 路径")
def test_team_git_platform_mounts_explicit_sources_only(tmp_path: Path) -> None:
    personal = tmp_path / "operators" / "alice"
    workspace = personal / "workspaces" / "tp-demo"
    task = workspace / "worktrees" / "eve" / "task-one"
    sibling = task.with_name("task-two")
    legacy = workspace / "repo" / ".git"
    objects = sibling / ".git" / "objects"
    ssh = personal / "home" / ".ssh"
    runtime = tmp_path / "team-runtime" / "alice" / "git-platform"
    for path in (task, legacy, objects, ssh, runtime):
        path.mkdir(parents=True)
    op = make_operator(personal_root=str(personal), home_dir=str(ssh.parent))
    allowed = [str(path) for path in (legacy, objects, ssh)]
    options = {
        "cwd": task, "uid": 30001, "gid": 30001, "scoped_root": runtime,
        "scoped_base": runtime.parents[1], "include_agent_tools": False,
    }
    command = build_bwrap_command(op, ["git"], **options, scoped_git_ro_binds=allowed)
    mounts = {
        (flag, command[index + 1], command[index + 2])
        for index, flag in enumerate(command)
        if flag in ("--bind", "--ro-bind")
    }
    assert all(("--ro-bind", path, path) in mounts for path in allowed)
    assert not {str(personal), str(ssh.parent), str(workspace), str(sibling), str(objects.parent)} & {
        source for _flag, source, _dest in mounts
    }
    for denied in (personal, ssh.parent, workspace, sibling, objects.parent):
        with pytest.raises(IsolationError):
            build_bwrap_command(op, ["git"], **options, scoped_git_ro_binds=[str(denied)])
    with pytest.raises(IsolationError):
        build_bwrap_command(op, ["codex"], **(options | {"include_agent_tools": True}), scoped_git_ro_binds=allowed)


@pytest.mark.skipif(os.name == "nt", reason="需要 POSIX 路径")
def test_team_git_transport_uses_node_private_state_without_workspaces(tmp_path: Path) -> None:
    from awb_common.team_runtime import employee_runtime_root

    personal = tmp_path / "operators" / "alice"
    personal.mkdir(parents=True)
    op = make_operator(personal_root=str(personal))
    transport = employee_runtime_root(tmp_path, op.id) / "git-transport"
    mirror = transport / "state" / "remote-cache" / "mirror"
    mirror.mkdir(parents=True)
    base = tmp_path / "team-runtime"
    options = {
        "cwd": mirror, "uid": 30001, "gid": 30001, "scoped_root": transport, "scoped_base": base,
    }
    command = build_bwrap_command(op, ["git"], **options, include_agent_tools=False)
    mounts = [command[i + 1] for i, flag in enumerate(command) if flag in ("--bind", "--ro-bind")]
    assert str(transport) in mounts and str(mirror) not in mounts
    assert str(personal) not in mounts
    with pytest.raises(IsolationError):
        build_bwrap_command(op, ["claude"], **options, include_agent_tools=True)
