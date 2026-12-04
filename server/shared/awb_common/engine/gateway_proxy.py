"""Local gateway-mode proxy for OS isolation (Claude/Anthropic + Codex/OpenAI).

Purpose: keep the real shared gateway API key out of operator processes
(cc-mgr / Claude, codex daemons). Product path is **gateway mode only**.

Claude children see:
  ANTHROPIC_BASE_URL=http://127.0.0.1:<proxy_port>
  ANTHROPIC_API_KEY=<dummy opaque token>

Codex children see only the sentinel key as an env var
(``codex_child_env_overrides`` / ``XDT_CODEX_API_KEY``) — the loopback URL
itself travels via the locked ``config.toml`` a codex daemon spawn writes
(engine.codex_auth), not an env var, since codex has no BASE_URL-shaped env
convention.

The proxy (running in the supervisor process) rewrites outbound requests to
the real lab gateway and injects the real key. Reading /proc/<pid>/environ or
printenv inside the operator sandbox therefore cannot export the real key.

Claude subscription mode does **not** use this proxy: children receive
CLAUDE_CODE_OAUTH_TOKEN and talk to api.anthropic.com directly. Codex
subscription mode likewise does not use this proxy: it connects to
chatgpt.com directly using the locked, ro-bind-mounted auth.json (see
engine.codex_auth's module docstring).
"""

from __future__ import annotations

import http.client
import json
import logging
import os
import socket
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import urlsplit

from awb_common.engine.gateway_url import gateway_request_target

from awb_common import json_codec


log = logging.getLogger("awb.gateway_proxy")

# Opaque token operators see; never the real key/access. Only the proxy accepts it.
OPERATOR_DUMMY_TOKEN = "awb-proxy-token"

KeyProvider = Callable[[], str | None]

_ANTHROPIC_MESSAGES_PATHS = {"/v1/messages", "/v1/messages/count_tokens"}

# Codex Responses API path; codex rewrites agent-to-agent traffic into items the
# upstream gateway must still understand (see _fold_codex_agent_messages).
_CODEX_RESPONSES_PATH = "/v1/responses"


def _upstream_request_body(method: str, path: str, content_type: str, body: bytes) -> bytes:
    """Rewrite the two engine-specific wire quirks at the gateway boundary."""
    if (
        method != "POST"
        or content_type.split(";", 1)[0].strip().lower() != "application/json"
        or not body
    ):
        return body
    clean_path = path.split("?", 1)[0]
    if clean_path in _ANTHROPIC_MESSAGES_PATHS:
        return _strip_anthropic_context_hint(body)
    if clean_path == _CODEX_RESPONSES_PATH:
        return _fold_codex_agent_messages(body)
    return body


def _strip_anthropic_context_hint(body: bytes) -> bytes:
    """Remove Claude Code's context hint at the Anthropic gateway boundary."""
    try:
        payload = json_codec.loads(body)
    except (UnicodeDecodeError, json.JSONDecodeError):
        return body
    if not isinstance(payload, dict):
        return body
    model = payload.get("model")
    if not isinstance(model, str) or not model.endswith("[1m]"):
        return body
    payload["model"] = model[:-4]
    return json_codec.dump_bytes(payload)


def _fold_codex_agent_messages(body: bytes) -> bytes:
    """Fold codex's ``agent_message`` input items into plain ``message`` items.

    为什么要在出口折：codex 0.145 把子代理（spawn_agent）的任务正文落成
    ``type: "agent_message"`` 的 ResponseItem，正文藏在 content[] 的
    ``encrypted_content``（以及可能的 ``input_text``）里。我们的上游出口是
    New API 网关，它不认这个 item 类型、整条丢掉 —— 子代理因此只看到仓库
    AGENTS.md 和环境信息，回复「没有收到任务」。折成网关照常转发的普通
    ``message``（user + input_text）后正文才送得到模型侧。

    ``agent_message`` 的 author/recipient/id 等字段一律丢弃：网关不认，
    塞进正文只会污染模型上下文。其它 item 原样保留、顺序不变；任何不符合
    预期的输入（解析失败 / 非 dict / 没有 input / input 非 list / 一条
    agent_message 都没有）都原样返回原始 bytes，不做无谓的重新序列化。
    """
    try:
        payload = json_codec.loads(body)
    except (UnicodeDecodeError, json.JSONDecodeError):
        return body
    if not isinstance(payload, dict):
        return body
    items = payload.get("input")
    if not isinstance(items, list):
        return body

    changed = False
    rewritten: list[Any] = []
    for item in items:
        if isinstance(item, dict) and item.get("type") == "agent_message":
            rewritten.append(_agent_message_as_message(item))
            changed = True
        else:
            rewritten.append(item)
    if not changed:
        return body

    payload["input"] = rewritten
    return json_codec.dump_bytes(payload)


def _agent_message_as_message(item: dict[str, Any]) -> dict[str, Any]:
    """Flatten one ``agent_message`` into a plain user message.

    正文 = content[] 里按出现顺序取所有 ``input_text`` 的 text 和所有
    ``encrypted_content`` 的 encrypted_content，用 ``\\n`` 连接、跳过空串。
    拼不出内容时仍写一个空的 input_text：位置要保住，item 不能凭空消失。
    """
    parts: list[str] = []
    content = item.get("content")
    if isinstance(content, list):
        for part in content:
            if not isinstance(part, dict):
                continue
            kind = part.get("type")
            if kind == "input_text":
                text = part.get("text")
                if isinstance(text, str) and text:
                    parts.append(text)
            elif kind == "encrypted_content":
                encrypted = part.get("encrypted_content")
                if isinstance(encrypted, str) and encrypted:
                    parts.append(encrypted)
    return {
        "type": "message",
        "role": "user",
        "content": [{"type": "input_text", "text": "\n".join(parts).strip()}],
    }


@dataclass
class GatewayProxyConfig:
    upstream_base: str  # e.g. http://192.0.2.221:3000 or https://api.anthropic.com
    upstream_key: str = ""
    bind_host: str = "127.0.0.1"
    bind_port: int = 0  # 0 = ephemeral
    # Label for logs: "gateway" | "subscription"
    purpose: str = "gateway"


class _ProxyHandler(BaseHTTPRequestHandler):
    # Set by GatewayProxy before serve_forever.
    proxy_cfg: GatewayProxyConfig | None = None

    def log_message(self, fmt: str, *args: Any) -> None:  # noqa: A003
        log.debug("proxy: " + fmt, *args)

    def _cfg(self) -> GatewayProxyConfig:
        cfg = self.proxy_cfg
        if cfg is None:
            raise RuntimeError("proxy not configured")
        return cfg

    def do_GET(self) -> None:  # noqa: N802
        self._forward()

    def do_POST(self) -> None:  # noqa: N802
        self._forward()

    def do_PUT(self) -> None:  # noqa: N802
        self._forward()

    def do_PATCH(self) -> None:  # noqa: N802
        self._forward()

    def do_DELETE(self) -> None:  # noqa: N802
        self._forward()

    def do_OPTIONS(self) -> None:  # noqa: N802
        self._forward()

    def do_HEAD(self) -> None:  # noqa: N802
        self._forward()

    def _resolve_key(self, cfg: GatewayProxyConfig) -> str | None:
        k = (cfg.upstream_key or "").strip()
        return k or None

    def _apply_auth(self, headers: dict[str, str], key: str) -> None:
        headers["x-api-key"] = key
        headers["Authorization"] = f"Bearer {key}"

    def _forward(self) -> None:
        cfg = self._cfg()
        # WebSocket upgrade must never reach the upstream gateway as a plain
        # HTTP passthrough. This is codex's own designed recovery chain, not a
        # shortcut: app-server hits an error → evicts its pre-warmed WS →
        # next upgrade attempt must get a clean 426 → codex falls back to HTTP
        # itself, driven by its own recoveryRules (codex-gateway-config.ts:
        # 119-127, 契约 §3). Implementing WS passthrough here would bypass
        # that fallback instead of triggering it.
        if (self.headers.get("Upgrade") or "").strip():
            self.send_error(426, "Upgrade Required")
            return
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length > 0 else b""
        body = _upstream_request_body(
            self.command,
            self.path or "/",
            self.headers.get("Content-Type") or "",
            body,
        )

        upstream = urlsplit(cfg.upstream_base)
        if upstream.scheme not in ("http", "https") or not upstream.hostname:
            self.send_error(502, "bad upstream")
            return

        hop = {
            "connection",
            "keep-alive",
            "proxy-authenticate",
            "proxy-authorization",
            "te",
            "trailers",
            "transfer-encoding",
            "upgrade",
            "host",
            "content-length",
        }
        auth_drop = {
            "authorization",
            "x-api-key",
            "x-auth-token",
            "anthropic-api-key",
        }
        headers: dict[str, str] = {}
        for k, v in self.headers.items():
            lk = k.lower()
            if lk in hop or lk in auth_drop:
                continue
            headers[k] = v

        key = self._resolve_key(cfg)
        if not key:
            self.send_error(503, "upstream credential unavailable")
            return
        self._apply_auth(headers, key)
        headers["Host"] = upstream.netloc
        if body:
            headers["Content-Length"] = str(len(body))

        path = gateway_request_target(upstream, self.path or "/")
        status, reason, resp_headers, stream = self._upstream_exchange(
            upstream, path, body, headers
        )
        if stream is None:
            return

        try:
            self.send_response(status, reason)
            for k, v in resp_headers:
                lk = k.lower()
                if lk in hop:
                    continue
                self.send_header(k, v)
            self.end_headers()
            if self.command != "HEAD":
                while True:
                    # read1: return whatever the upstream already delivered.
                    # HTTPResponse.read(n) waits until n bytes or EOF, so a
                    # 64KiB read held SSE token deltas until the buffer filled.
                    chunk = stream.read1(65536)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    try:
                        self.wfile.flush()
                    except Exception:  # noqa: BLE001
                        break
        finally:
            try:
                stream.close()
            except Exception:  # noqa: BLE001
                pass

    def _upstream_exchange(
        self,
        upstream: Any,
        path: str,
        body: bytes,
        headers: dict[str, str],
    ) -> tuple[int, str, list[tuple[str, str]], Any | None]:
        conn: http.client.HTTPConnection | None = None
        try:
            if upstream.scheme == "https":
                conn = http.client.HTTPSConnection(
                    upstream.hostname, upstream.port or 443, timeout=300
                )
            else:
                conn = http.client.HTTPConnection(
                    upstream.hostname, upstream.port or 80, timeout=300
                )
            conn.request(self.command, path, body=body or None, headers=headers)
            resp = conn.getresponse()
            # Attach conn to response so caller can close via resp.close() pattern.
            resp._awb_conn = conn  # type: ignore[attr-defined]
            orig_close = resp.close

            def _close() -> None:
                try:
                    orig_close()
                except Exception:  # noqa: BLE001
                    pass
                try:
                    conn.close()
                except Exception:  # noqa: BLE001
                    pass

            resp.close = _close  # type: ignore[method-assign]
            return resp.status, resp.reason, list(resp.getheaders()), resp
        except Exception as e:  # noqa: BLE001
            log.warning("proxy upstream error: %s", e)
            self.send_error(502, f"upstream error: {e}")
            if conn is not None:
                try:
                    conn.close()
                except Exception:  # noqa: BLE001
                    pass
            return 502, "Bad Gateway", [], None


class GatewayProxy:
    """Threading HTTP proxy that injects real credentials on the way out."""

    def __init__(self, cfg: GatewayProxyConfig) -> None:
        self.cfg = cfg
        self._server: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None
        self._listen_port: int = 0

    @property
    def listen_url(self) -> str:
        return f"http://{self.cfg.bind_host}:{self._listen_port}"

    @property
    def listen_port(self) -> int:
        return self._listen_port

    @property
    def purpose(self) -> str:
        return self.cfg.purpose

    def reconfigure(self, **kwargs: Any) -> None:
        """Hot-swap upstream/key without rebinding the listen port."""
        for k, v in kwargs.items():
            if hasattr(self.cfg, k):
                setattr(self.cfg, k, v)

    def start(self) -> str:
        """Bind and start the proxy thread. Returns the listen URL."""
        if self._server is not None:
            return self.listen_url

        handler = type(
            "BoundProxyHandler",
            (_ProxyHandler,),
            {"proxy_cfg": self.cfg},
        )
        ThreadingHTTPServer.allow_reuse_address = True
        server = ThreadingHTTPServer((self.cfg.bind_host, self.cfg.bind_port), handler)
        self._server = server
        self._listen_port = int(server.server_address[1])

        t = threading.Thread(
            target=server.serve_forever,
            name=f"awb-auth-proxy-{self.cfg.purpose}",
            daemon=True,
        )
        t.start()
        self._thread = t
        deadline = time.time() + 2.0
        while time.time() < deadline:
            try:
                with socket.create_connection((self.cfg.bind_host, self._listen_port), timeout=0.2):
                    break
            except OSError:
                time.sleep(0.05)
        msg = (
            f"auth proxy ({self.cfg.purpose}) listening on {self.listen_url} "
            f"→ {self.cfg.upstream_base} (real credential not exposed to operators)"
        )
        log.info(msg)
        return self.listen_url

    def stop(self) -> None:
        if self._server is not None:
            try:
                self._server.shutdown()
            except Exception:  # noqa: BLE001
                pass
            try:
                self._server.server_close()
            except Exception:  # noqa: BLE001
                pass
            self._server = None
            self._thread = None

    def child_env_overrides(self) -> dict[str, str]:
        """Env the operator child should see instead of real credentials.

        Uses API-key shaped env (BASE_URL + dummy key) so Claude Code takes the
        gateway/API path against the local proxy — not the in-process OAuth path
        that would require CLAUDE_CODE_OAUTH_TOKEN in the child environ.
        """
        return {
            "ANTHROPIC_BASE_URL": self.listen_url,
            "ANTHROPIC_API_KEY": OPERATOR_DUMMY_TOKEN,
            "ANTHROPIC_AUTH_TOKEN": OPERATOR_DUMMY_TOKEN,
        }


def start_from_env(
    *,
    bind_host: str = "127.0.0.1",
    bind_port: int = 0,
) -> GatewayProxy | None:
    """Start a gateway-mode proxy from platform settings / supervisor env."""
    try:
        from awb_common.admin import platform_settings as ps
        from awb_common.engine import ENGINE_CLAUDE

        base = ps.gateway_base(ENGINE_CLAUDE)
        key = ps.gateway_api_key(ENGINE_CLAUDE)
    except Exception:
        base = (os.environ.get("ANTHROPIC_BASE_URL") or "").strip().rstrip("/")
        key = (
            os.environ.get("ANTHROPIC_API_KEY")
            or os.environ.get("ANTHROPIC_AUTH_TOKEN")
            or ""
        ).strip()
    if not base or not key:
        log.warning("gateway proxy skipped: ANTHROPIC_BASE_URL/API_KEY missing")
        return None
    proxy = GatewayProxy(
        GatewayProxyConfig(
            upstream_base=base,
            upstream_key=key,
            bind_host=bind_host,
            bind_port=bind_port,
            purpose="gateway",
        )
    )
    proxy.start()
    return proxy


_codex_proxies: dict[str, GatewayProxy] = {}
_codex_proxies_lock = threading.Lock()


def ensure_codex_proxy_for_operator(
    operator_id: str,
    *,
    bind_host: str = "127.0.0.1",
    bind_port: int = 0,
) -> GatewayProxy | None:
    """Get-or-create this operator's gateway-mode codex loopback proxy.

    One instance PER OPERATOR (not one shared instance like Claude's gateway
    proxy) so the outbound channel can be attributed and metered per person —
    see 隔离不变量 #8-10 and 接入方案 §3.4 / 决策 3. Uses the same shared lab
    gateway credentials as Claude's proxy (``ps.gateway_base()`` /
    ``ps.gateway_api_key()`` — one configured gateway, both engines);
    codex's traffic differs in wire shape (OpenAI-compatible Responses API
    under a different path), forwarded unchanged apart from the boundary
    rewrites in ``_upstream_request_body``. Returns None (logged) when the platform
    has not configured gateway credentials yet — mirrors ``start_from_env``'s
    existing "not configured" handling, not a new fallback branch.
    """
    with _codex_proxies_lock:
        existing = _codex_proxies.get(operator_id)
        if existing is not None:
            return existing
        from awb_common.admin import platform_settings as ps
        from awb_common.engine import ENGINE_CODEX, engine_auth

        # 订阅模式下 codex 直连 chatgpt.com、不经网关：这里不该起一个持有真 key 的
        # loopback server。判的是 **Codex 自己的**模式 —— Claude 走订阅不影响它。
        if engine_auth.get_mode(ENGINE_CODEX) == engine_auth.MODE_SUBSCRIPTION:
            return None
        base = ps.gateway_base(ENGINE_CODEX)
        key = ps.gateway_api_key(ENGINE_CODEX)
        if not base or not key:
            log.warning(
                "codex gateway proxy skipped for operator %s: gateway base/key missing", operator_id
            )
            return None
        proxy = GatewayProxy(
            GatewayProxyConfig(
                upstream_base=base,
                upstream_key=key,
                bind_host=bind_host,
                bind_port=bind_port,
                purpose="codex",
            )
        )
        proxy.start()
        _codex_proxies[operator_id] = proxy
        return proxy


def stop_codex_proxy_for_operator(operator_id: str) -> None:
    with _codex_proxies_lock:
        proxy = _codex_proxies.pop(operator_id, None)
    if proxy is not None:
        proxy.stop()


def stop_all_codex_proxies() -> int:
    """Stop every operator's codex loopback proxy (gateway credentials rotated
    or platform switched away from gateway mode). Callers that respawn a
    codex daemon afterward lazily recreate a fresh proxy via
    ``ensure_codex_proxy_for_operator`` pointed at the current upstream
    base/key — this function only tears down the stale ones."""
    with _codex_proxies_lock:
        proxies = list(_codex_proxies.values())
        _codex_proxies.clear()
    for proxy in proxies:
        proxy.stop()
    return len(proxies)


def codex_child_env_overrides() -> dict[str, str]:
    """Env override for a codex child in gateway mode — the sentinel key only.

    Deliberately NOT a purpose branch on ``GatewayProxy.child_env_overrides``
    (that method is Claude/Anthropic-shaped: it stamps BASE_URL + a dummy
    key). Codex takes its upstream URL from the locked
    ``model_providers.<id>.base_url`` in config.toml (engine.codex_auth), not
    from an env var — only the sentinel API key travels as env (契约 §2).
    """
    return {"XDT_CODEX_API_KEY": OPERATOR_DUMMY_TOKEN}
