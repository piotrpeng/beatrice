"""cc-mgr (Node Claude SDK) hosting for AWB Server.

The original Cindy remote-Claude path is `maker-core.remoteCcQueryFactory`
→ a `cc-mgr` daemon (Node SDK, `canUseTool` reverse-RPC). AWB bypassed it with
`claude -p`; this module brings the original daemon back into the AWB stack:

    Desktop (RpcClient over WebSocket)
      → AWB Server `/cc-mgr` WebSocket bridge
      → cc-mgr daemon unix socket (one daemon per operator)
      → @anthropic-ai/claude-agent-sdk query(canUseTool)

Each operator gets its own daemon + socket so sessions / approvals stay
operator-isolated (the cc-mgr SessionRegistry routes by sessionId, and AWB is
multi-tenant).
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import signal
import shutil
import socket
import subprocess
import threading
import time
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import TYPE_CHECKING, Any

from awb_common import json_codec
from awb_common import daemon_probe
from awb_common.config import Settings
from awb_common.fs_identity import root_only
from awb_node.session.runtime_scope import ScopedDaemonLeases, TeamRuntimeScope
from awb_common.isolation import build_child_env, ensure_os_tree, operator_identity, spawn_as_operator
from awb_common.logging_setup import daemon_current_log
from awb_common.quota.token import QUOTA_EXCEEDED_CODE
from awb_common.store.types import Operator
from awb_node.session.ndjson_buffer import NdjsonBuffer
from awb_node.session.operator_path import resolve_operator_path
from awb_node.session.spawn_locks import OperatorSpawnLocks
from awb_node.session.workdir_guard import WorkdirEscape, check_workdir_frame

if TYPE_CHECKING:
    from starlette.websockets import WebSocket

log = logging.getLogger("awb.ccmgr")

_DAEMON_READY_TIMEOUT_SEC = 15.0
_DAEMON_READY_POLL_SEC = 0.1
_STOP_GRACE_SEC = 5.0
# 探活连不上、但 daemon 进程确认还活着时，最多等它把 socket 恢复过来的预算——
# 见 ensure_daemon 里对 _daemon_process_alive 的调用。超过这个预算才当"卡死"，
# 走杀掉重建那条路。
_STUCK_DAEMON_WAIT_SEC = 10.0
_STUCK_DAEMON_POLL_SEC = 0.3
# 必须与 client/packages/maker-cc-manager/src/protocol.ts 的 PROTOCOL_VERSION 相等。
# 这里只用在 CcMgrHost.request() 给 daemon 发的短连接 hello 上(管理端节点资源快照
# 走这条);桌面↔daemon 的主桥是字节管道,用的是 TS 侧常量,不吃这个数字。
#
# 两边都由同一次镜像构建产出,却各写各的字面量,漂了也没人拦 —— 历史上 TS 侧
# 3→4 之后这里没跟,一旦重 build 镜像,daemon 是 4 而这里发 3,等值握手
# (maker-cc-manager/src/server.ts 的 protocol/hello)直接 INVALID_PROTOCOL_VERSION,
# 资源快照整条失败。test_ccmgr.py 里有一条守卫测试盯着这个等式。
_PROTOCOL_VERSION = 6
# 判活的开场白：任何请求 cc-mgr 都会回一行 response（版本不符也回 error），被
# SIGKILL 还没退干净的只会让 connect 成功、随后 EOF（见 daemon_probe）。
_PROBE_HELLO = (
    json.dumps(
        {
            "type": "request",
            "id": 0,
            "method": "protocol/hello",
            "params": {"protocolVersion": _PROTOCOL_VERSION, "clientId": "awb-daemon-probe"},
        },
        separators=(",", ":"),
    ).encode("utf-8")
    + b"\n"
)

# 会开新一轮、真正烧 token 的两个请求（protocol.ts 的 METHODS）。审批回包、中断、
# 取上下文用量这些不烧 token，不进额度闸。
_TOKEN_GATED_METHODS = ("query/start", "query/send")
# 必须与 protocol.ts 的 RpcErrorCode 里同名成员一致。
_QUOTA_ERROR_CODE = QUOTA_EXCEEDED_CODE
_WORKDIR_ERROR_CODE = "INVALID_PARAMS"

# params 里承载工作目录的字段（protocol.ts 的 QueryStartParams）。``cwd`` 是 SDK
# 工作目录，``additionalDirectories`` 是 SDK 的 cwd 之外可访问范围——两者都决定
# Claude 能读写哪儿，都要钉在工作区根里。
#
# 名字与 codex 侧不同是协议本身的差异，不是可以互相套用的白名单：cc-mgr 没有
# runtimeWorkspaceRoots / cwds，codex 没有 additionalDirectories。递归查找覆盖了
# ``extraOptions``——daemon 把它 spread 到 SDK options 的最后一位
# （bin/cc-mgr.ts），``extraOptions.cwd`` 会盖掉顶层 ``cwd``，只验顶层等于没验。
_WORKDIR_FIELDS = frozenset({"cwd", "additionalDirectories"})


def _oauth_refresh_child_env(port: int, operator_id: str) -> dict[str, str]:
    """Loopback refresh URL + daemon secret. URL is not a credential.

    URL 带上 operator：续 token 时节点按这个用户分到的池账号去续（见 ``subscription_pool``）。
    """
    from urllib.parse import quote

    from awb_common.engine import engine_auth

    return {
        "AWB_OAUTH_REFRESH_URL": (
            f"http://127.0.0.1:{int(port)}/internal/claude/oauth/refresh/{quote(operator_id, safe='')}"
        ),
        "AWB_OAUTH_REFRESH_SECRET": engine_auth.oauth_refresh_secret(operator_id),
    }


def _redact_ndjson_bytes(chunk: bytes, secrets: tuple[str, ...]) -> bytes:
    """Redact secret substrings in one NDJSON line (or leftover buffer)."""
    if not chunk or not secrets:
        return chunk
    from awb_node.secret_filter import redact_json_line

    nl = chunk.endswith(b"\n")
    try:
        text = chunk.decode("utf-8")
    except UnicodeDecodeError:
        text = chunk.decode("utf-8", errors="replace")
    ended = text.endswith("\n")
    body = text[:-1] if ended else text
    out = redact_json_line(body, secrets)
    if nl or ended:
        out += "\n"
    return out.encode("utf-8")


def scrub_ndjson_block(block: bytes, secrets: tuple[str, ...]) -> tuple[bytes, int]:
    """脱敏一整块 NDJSON（若干条以 ``\\n`` 结尾的完整行）。

    快路径：整块做一次字节级子串扫描，没有任何 secret 就原样返回。secret 值
    都是 base64 / URL-safe 字符集，``json.dumps`` 不会对它们做转义，所以「JSON
    文本里出现该 secret」必然等价于「原始字节里出现该 secret」——预检不会漏。

    慢路径（确实命中）才按行走 ``_redact_ndjson_bytes``，逐行 JSON 解析 +
    结构化脱敏，判定口径跟以前完全一致。

    调用方必须只传完整行：一条 NDJSON 行永远整条落在同一个 block 里，secret
    不会被切在两个 block 中间，快路径因此是安全的。

    :returns: ``(处理后的字节, 走了慢路径的行数)``
    """
    if not block or not secrets:
        return block, 0
    if not any(s.encode("utf-8") in block for s in secrets):
        return block, 0

    out: list[bytes] = []
    scrubbed = 0
    start = 0
    while True:
        nl = block.find(b"\n", start)
        if nl < 0:
            break
        out.append(_redact_ndjson_bytes(block[start : nl + 1], secrets))
        scrubbed += 1
        start = nl + 1
    if start < len(block):  # 防御：调用方本应只传完整行
        out.append(_redact_ndjson_bytes(block[start:], secrets))
        scrubbed += 1
    return b"".join(out), scrubbed


# Anthropic 分类器拦下一轮时，SDK 会合成一条 assistant 消息，
# ``message.stop_details`` 是 ``{"type":"refusal","category":"cyber",...}``。
# 这串在正常出字里不会出现，拿它做整块预筛。
_REFUSAL_MARK = b'"refusal"'


def scan_refusals(block: bytes) -> list[dict[str, str]]:
    """从一整块下行 NDJSON 里挑出官方分类器拒答。

    快路径：整块没有 ``"refusal"`` 直接返回，流式出字的绝大多数帧走这里。
    命中才逐行解析 JSON，用结构化字段确认——聊天正文里正好出现 refusal
    这个词会过预筛，但过不了结构检查。
    """
    if _REFUSAL_MARK not in block:
        return []
    hits: list[dict[str, str]] = []
    for line in block.split(b"\n"):
        if _REFUSAL_MARK not in line:
            continue
        try:
            msg = json_codec.loads(line)
        except (ValueError, UnicodeDecodeError):
            continue
        if not isinstance(msg, dict) or msg.get("method") != "query/event":
            continue
        params = msg.get("params")
        if not isinstance(params, dict):
            continue
        event = params.get("message")
        inner = event.get("message") if isinstance(event, dict) else None
        details = inner.get("stop_details") if isinstance(inner, dict) else None
        if not isinstance(details, dict) or details.get("type") != "refusal":
            continue
        hits.append(
            {
                "session_id": str(params.get("sessionId") or ""),
                # category 直接存原始串：官方分类还在扩（cyber / bio / …），
                # 硬编枚举必然漏。
                "category": str(details.get("category") or "unknown"),
                "explanation": str(details.get("explanation") or ""),
                "model": str(inner.get("model") or ""),
            }
        )
    return hits


class _BridgeStats:
    """cc-mgr 下行流的观测计数器（纯统计，不影响转发行为）。"""

    __slots__ = ("frames", "bytes_out", "scrubbed_lines", "scrub_ns", "started_at", "last_report_at")

    def __init__(self) -> None:
        now = time.perf_counter()
        self.frames = 0
        self.bytes_out = 0
        self.scrubbed_lines = 0
        self.scrub_ns = 0
        self.started_at = now
        self.last_report_at = now

    def snapshot(self, operator_id: str, *, final: bool) -> dict[str, Any]:
        elapsed = max(time.perf_counter() - self.started_at, 1e-9)
        return {
            "operator": operator_id,
            "final": final,
            "elapsed_s": round(elapsed, 2),
            "frames": self.frames,
            "mb_out": round(self.bytes_out / 1_048_576, 3),
            "scrubbed_lines": self.scrubbed_lines,
            "scrub_ms": round(self.scrub_ns / 1e6, 1),
            "scrub_pct": round(100.0 * self.scrub_ns / 1e9 / elapsed, 1),
        }


_BRIDGE_STATS_REPORT_SEC = 30.0
# Normal 64 KiB reads stay inline; expensive complete messages run off the loop.
_BRIDGE_OFFLOAD_BYTES = 256 * 1024


async def _bridge_work(size: int, function: Callable[..., Any], *args: Any) -> Any:
    if size >= _BRIDGE_OFFLOAD_BYTES:
        return await asyncio.to_thread(function, *args)
    return function(*args)


async def _join_fragments(parts: list[bytes]) -> bytes:
    if len(parts) == 1:
        return parts[0]
    return await _bridge_work(sum(map(len, parts)), b"".join, parts)


class CcMgrError(RuntimeError):
    def __init__(self, message: str, code: str = "ccmgr_error") -> None:
        super().__init__(message)
        self.code = code


def _is_unix_socket_available() -> bool:
    # Unix sockets are required for the cc-mgr daemon bridge. Windows dev
    # doesn't need it; Docker does.
    return hasattr(os, "uname") or os.name == "posix"


class CcMgrHost:
    """Manage per-operator cc-mgr daemon processes + WebSocket bridges."""

    def __init__(self, settings: Settings) -> None:
        self._settings = settings
        self._procs: dict[str, subprocess.Popen] = {}
        self._op_refs: dict[str, Operator] = {}
        self._scopes: dict[str, TeamRuntimeScope] = {}
        self._scope_mounts: dict[str, tuple] = {}
        self.scoped_leases = ScopedDaemonLeases()
        self._lock = threading.Lock()
        # Serializes the ensure_daemon check+spawn flow per operator. Two WS
        # requests racing in concurrently both see "not running" and would
        # each spawn a daemon — the second one's unlink() steals the socket
        # path the first one bound, leaving two live listeners and making the
        # bridge connect to a dead one (hello hangs).
        self._spawn_locks = OperatorSpawnLocks()
        self.update_gate: Callable[[], bool] | None = None
        self.on_usage_directory_ready: Callable[[Operator, Path], None] | None = None
        self.on_scoped_usage_closed: Callable[[Operator, Path], None] | None = None

    # ------------------------------------------------------------------ #
    # Config / capability
    # ------------------------------------------------------------------ #

    @property
    def enabled(self) -> bool:
        if not self._settings.cc_mgr_enabled:
            return False
        if not _is_unix_socket_available():
            return False
        bundle = self._settings.cc_mgr_bundle
        return bundle is not None and bundle.is_file()

    @property
    def node_bin(self) -> str:
        configured = self._settings.cc_mgr_node
        path = Path(configured)
        if path.is_absolute():
            return str(path)
        found = shutil.which(configured)
        if found:
            return str(Path(found).resolve())
        raise CcMgrError(
            "configured cc-mgr node executable not found",
            "ccmgr_node_missing",
        )

    @property
    def bundle(self) -> Path:
        bundle = self._settings.cc_mgr_bundle
        if bundle is None or not bundle.is_file():
            raise CcMgrError(
                f"cc-mgr bundle not found: {bundle or '(unset AWB_CC_MGR_BUNDLE)'}",
                "ccmgr_bundle_missing",
            )
        return bundle

    def socket_path(self, operator_id: str, op: Operator | None = None) -> Path:
        if operator_id in self._scopes:
            return Path("/tmp") / f"awb-cc-{operator_id}" / "daemon.sock"
        # Per-operator socket lives under the operator's own state tree so the
        # daemon (running as the operator uid) can write it — never a shared
        # supervisor-owned dir that would break os_user isolation.
        if op is not None and op.home_dir:
            return Path(op.home_dir).parent / "state" / "ccmgr" / f"{operator_id}.sock"
        return self._settings.cc_mgr_dir / f"{operator_id}.sock"

    def log_path(self, operator_id: str, op: Operator | None = None) -> Path:
        """This operator's daemon log, named after the subsystem rather than the
        operator id — the directory already says whose it is, and the archive
        stem (``ccmgr-<date>.log``) then matches the live file's stem.

        Degenerate path (no ``Operator`` row): the shared dir serves several
        operators, so the id has to stay in the name there.
        """
        if op is not None and op.home_dir:
            return daemon_current_log(Path(op.home_dir).parent / "state", "ccmgr")
        return self._settings.cc_mgr_log_dir / f"ccmgr-{operator_id}.log"

    # ------------------------------------------------------------------ #
    # Daemon lifecycle
    # ------------------------------------------------------------------ #

    def _daemon_socket_alive(self, sock: Path) -> bool:
        """True when this operator's cc-mgr daemon answers on its socket.

        ``_procs`` only tracks daemons this Server process spawned. After a
        restart the table is empty while the unix socket is still live; treating
        that as "not running" used to SIGTERM the live daemon and drop every
        attached session at once. Probe the socket instead of the Popen table.

        Retries a few times (``daemon_probe.unix_socket_alive``) before giving
        up: a single 0.4s attempt can lose the race against the daemon's own
        event loop being briefly busy (e.g. mid-``session/kill`` for another
        session's cross-engine reclaim), and a false "not running" here means
        ``ensure_daemon`` SIGTERMs the shared daemon and drops every other
        live session for this operator — including the one that triggered
        this very probe.
        """
        return daemon_probe.unix_socket_alive(sock, hello=_PROBE_HELLO)

    def _daemon_running(self, operator_id: str, op: Operator | None = None) -> bool:
        # 必须用带 op 的 socket 路径判断：spawn 用的路径是 operator 自己的
        # state 树（home_dir.parent/state/ccmgr），不带 op 的 cc_mgr_dir 路径
        # 从来不存在，会导致每次 WS 都误判「未运行」而重复冷 spawn。
        return self._daemon_socket_alive(self.socket_path(operator_id, op))

    def daemon_running(self, operator: Operator) -> bool:
        """Check the operator's socket even when this node has not spawned the daemon."""
        sock = self.socket_path(operator.id, operator)
        return self._daemon_socket_alive(sock) or self._daemon_process_alive(operator.id, sock)

    def _build_daemon_env(self, op: Operator | None, op_id: str, *, home: Path | None = None) -> dict[str, str]:
        """Allowlisted env for a cc-mgr daemon (never the full server env).

        Only allowlisted keys + ANTHROPIC_* gateway creds + CC_MGR_* knobs
        pass through; AWB_MYSQL_*/AWB_ADMIN_TOKEN/control-plane config
        are dropped so Claude-side `printenv` cannot exfiltrate them.
        """
        extra: dict[str, str] = {}
        # daemon 的日志级别闸。默认不传 —— cc-mgr 自己就是 info 档，连接/断开那类
        # debug 行不落盘。要把级别调到 debug 时给节点进程设 AWB_CC_MGR_LOG_LEVEL，
        # 别在节点上常年开着 debug：这份日志每次探活都会长两条连接行。
        cc_mgr_log_level = (os.environ.get("AWB_CC_MGR_LOG_LEVEL") or "").strip()
        if cc_mgr_log_level:
            extra["CC_MGR_LOG_LEVEL"] = cc_mgr_log_level
        extra.update(_oauth_refresh_child_env(self._settings.port, op_id))
        from awb_common.engine import ENGINE_CLAUDE, engine_auth, subscription_pool

        account = (
            subscription_pool.account_for(ENGINE_CLAUDE, op_id)
            if engine_auth.get_mode(ENGINE_CLAUDE) == engine_auth.MODE_SUBSCRIPTION
            else None
        )
        child_env = build_child_env(
            self._settings,
            unix_user=(op.unix_user if op else self._settings.isolation_user_prefix + "op"),
            home_dir=home or (Path(op.home_dir) if (op and op.home_dir) else self._settings.cc_mgr_dir),
            extra=extra,
            subscription_account=account,
        )
        if home is not None:
            child_env["CLAUDE_CONFIG_DIR"] = str(home / ".xdt-server" / "v1" / "claude-home")
        if "AWB_OAUTH_REFRESH_URL" not in child_env:
            child_env["AWB_OAUTH_REFRESH_URL"] = extra["AWB_OAUTH_REFRESH_URL"]
        if "AWB_OAUTH_REFRESH_SECRET" not in child_env:
            child_env["AWB_OAUTH_REFRESH_SECRET"] = extra["AWB_OAUTH_REFRESH_SECRET"]
        return child_env

    @root_only
    def ensure_daemon(self, operator: Operator | str, *, for_claude: bool = True,
                      scope: TeamRuntimeScope | None = None) -> Path:
        """Idempotently start the operator's cc-mgr daemon; return socket path.

        Accepts either an ``Operator`` (product path: per-uid identity + env
        allowlist) or a bare operator id string (status/legacy path, runs as the
        server user with allowlisted env).

        ``for_claude=False`` 给只借 daemon 转发桌面回连的 Codex 会话用：不过 Claude 的
        升级闸和凭证闸，缺 Claude 凭证时起一个无 token 的 daemon 并留标记。
        """
        if isinstance(operator, str):
            op_id = operator
            op = None
        else:
            op_id = operator.id
            op = operator
        if not self.enabled:
            raise CcMgrError("cc-mgr hosting disabled", "ccmgr_disabled")
        if scope is not None:
            if op is None:
                raise CcMgrError("Team runtime requires an operator", "ccmgr_operator_required")
            op_id = scope.key
        # Serialize the check+spawn so concurrent WS bridges can't both decide
        # the daemon is missing and spawn a second listener on the same path.
        with self._spawn_locks.lock(op_id):
            if scope is not None:
                self._scopes[op_id] = scope
            if for_claude and self.update_gate is not None and self.update_gate():
                raise CcMgrError("Claude Code is updating", "engine_updating")
            sock = self.socket_path(op_id, op)
            compatible = True
            if scope is not None:
                from awb_common.engine import ENGINE_CLAUDE, engine_auth

                scope.prepare(op)
                self._prepare_scope_socket(op, scope, sock)
                mount_identity = (scope.mount_key(), engine_auth.get_mode(ENGINE_CLAUDE))
                compatible = self._scope_mounts.get(op_id) == mount_identity
            running = compatible and self._daemon_running(op_id, op)

            # Socket didn't answer even after unix_socket_alive's own retries —
            # but that alone doesn't mean the daemon is dead. Its event loop may
            # just be busy (mid-kill for another session's cross-engine reclaim,
            # a slow disk, GC). Killing the shared daemon on that guess drops
            # every other live session for this operator, including the one
            # that triggered this very probe. Check the *process* before
            # concluding it's dead: if it's still running, wait (bounded) for
            # the socket to come back instead of SIGTERMing it.
            if compatible and not running and self._daemon_process_alive(op_id, sock):
                running, waited_s = daemon_probe.wait_for_socket_alive(
                    sock,
                    hello=_PROBE_HELLO,
                    process_alive=lambda: self._daemon_process_alive(op_id, sock),
                    budget_s=_STUCK_DAEMON_WAIT_SEC,
                    poll_interval_s=_STUCK_DAEMON_POLL_SEC,
                )
                if not running:
                    log.warning(
                        "cc-mgr daemon socket unreachable after %.1fs (operator=%s); restarting",
                        waited_s, op_id,
                    )

            if running:
                if not for_claude or not self._no_credential_marker(sock).exists():
                    if for_claude and op is not None and self.on_usage_directory_ready is not None:
                        self.on_usage_directory_ready(
                            op, scope.socket_dir(self._settings, op, "ccmgr") if scope else sock.parent
                        )
                    return sock
                # 回连拉起的 daemon 没带 token，上面没有 Claude 会话。凭证还没来就原样拒绝，
                # 不动它；来了才重起带上，Codex 的回连桥会自己接回来。
                self._require_claude_credential(self._build_daemon_env(op, op.id if op else op_id))

            # Either the process is genuinely gone, or it's alive but wedged
            # past the wait budget above, or it must restart to pick up the Claude
            # token. Only now tear down leftovers (this process's Popen, or a
            # listener bound to a dead inode) and spawn. A connectable socket must
            # not reach SIGTERM otherwise — that is the "two sessions die in the
            # same second" path.
            self.stop_daemon(op_id)
            if compatible:
                self._kill_stale_daemons(op_id, sock)
            else:
                self._kill_stale_daemons(op_id, sock, sig=signal.SIGKILL)
            ready = self._spawn_daemon(op_id, op, sock, for_claude=for_claude)
            if scope is not None:
                self._scope_mounts[op_id] = mount_identity
            if for_claude and op is not None and self.on_usage_directory_ready is not None:
                self.on_usage_directory_ready(
                    op, scope.socket_dir(self._settings, op, "ccmgr") if scope else ready.parent
                )
            return ready

    def _prepare_scope_socket(self, op: Operator, scope: TeamRuntimeScope, sock: Path) -> None:
        ident = operator_identity(op, self._settings)
        target = scope.socket_dir(self._settings, op, "ccmgr")
        target.mkdir(parents=True, exist_ok=True)
        for parent in target.parents[:4]:
            os.chown(parent, 0, 0)
            parent.chmod(0o700)
        os.chown(target, ident.unix_uid, ident.unix_gid)
        target.chmod(0o700)
        alias = sock.parent
        if alias.is_symlink() and alias.lstat().st_uid == 0:
            if Path(os.readlink(alias)) == target:
                return
            alias.unlink()
        alias.symlink_to(target, target_is_directory=True)

    @root_only
    def stop_scoped_daemon(self, key: str) -> None:
        with self._spawn_locks.lock(key):
            if key in self._scopes:
                self.stop_daemon(key)
                self.socket_path(key).parent.unlink(missing_ok=True)
                self._scopes.pop(key, None)
                self._scope_mounts.pop(key, None)

    def _no_credential_marker(self, sock: Path) -> Path:
        """标记当前 daemon 没带 Claude token。节点重启后接回的 daemon 不在内存里，要落盘。"""
        return sock.with_name(f"{sock.stem}.no-claude-credential")

    def _claude_credential_missing(self, child_env: dict[str, str]) -> bool:
        from awb_common.engine import ENGINE_CLAUDE, engine_auth

        return engine_auth.get_mode(ENGINE_CLAUDE) == engine_auth.MODE_SUBSCRIPTION and not child_env.get(
            "CLAUDE_CODE_OAUTH_TOKEN"
        )

    def _require_claude_credential(self, child_env: dict[str, str]) -> None:
        if self._claude_credential_missing(child_env):
            # 订阅模式的凭证就是那个 OAuth token，finalize_child_env 拿不到就只会
            # 把 ANTHROPIC_* 剥掉、不抛错——daemon 会带着零凭证正常起来，直到用户
            # 发第一条消息才在 Claude SDK 内部认证失败，报错含糊也无法自愈。与
            # codex_host._spawn_daemon 的 codex_subscription_not_configured 对齐：
            # 直接拒绝，桌面下次连接会重试，凭证恢复后自愈。
            raise CcMgrError(
                "Claude 订阅凭证未就绪：平台没有可用的 OAuth token，拒绝启动 cc-mgr",
                "ccmgr_credential_missing",
            )

    def _sync_no_credential_marker(self, sock: Path, op: Operator | None, *, missing: bool) -> None:
        """在 spawn 之前落定标记，不留「daemon 无 token 但没标记」的窗口。"""
        marker = self._no_credential_marker(sock)
        try:
            if not missing:
                marker.unlink(missing_ok=True)
                return
            marker.touch(mode=0o600)
            if op is not None and op.unix_user:
                import pwd  # noqa: PLC0415

                entry = pwd.getpwnam(op.unix_user)
                os.chown(marker, entry.pw_uid, entry.pw_gid)
                marker.chmod(0o600)
        except (KeyError, OSError) as e:
            raise CcMgrError(f"failed to update cc-mgr credential marker: {e}", "ccmgr_spawn_failed") from e

    def _stale_daemon_pattern(self, sock: Path) -> str:
        """按命令行匹配这个 operator 的 cc-mgr daemon——``_kill_stale_daemons``与
        ``_daemon_process_alive`` 共用同一个模式串，判定口径不会漂。
        """
        return f"cc-mgr.mjs daemon --socket {sock}"

    def _daemon_process_alive(self, operator_id: str, sock: Path) -> bool:
        """探活连不上时，daemon 进程本身是不是还在——不满足这条就不该 SIGTERM
        掉整个 operator 共享的 daemon。

        本进程 spawn 的记在 ``_procs``；Server 重启后该表是空的，退回
        ``_kill_stale_daemons`` 同一套按命令行匹配的口径。
        """
        with self._lock:
            proc = self._procs.get(operator_id)
        if proc is not None and proc.poll() is None:
            return True
        return bool(daemon_probe.pgrep_pids(self._stale_daemon_pattern(sock)))

    def _spawn_daemon(
        self, operator_id: str, op: Operator | None, sock: Path, *, for_claude: bool = True
    ) -> Path:
        """Spawn a fresh cc-mgr daemon for the operator and wait for its socket.

        Called with the operator's spawn lock held (from ``ensure_daemon``) so two
        concurrent WS bridges can never spawn two daemons on the same path.
        """
        self._settings.cc_mgr_dir.mkdir(parents=True, exist_ok=True)
        self._settings.cc_mgr_log_dir.mkdir(parents=True, exist_ok=True)
        scope = self._scopes.get(operator_id)
        # Per-operator state dir for socket/log; chown to the operator so the
        # os_user daemon can write it (EACCES otherwise on /data owned by awb).
        sock_dir = sock.parent
        sock_dir.mkdir(parents=True, exist_ok=True)
        if op is None:
            raise CcMgrError("operator is required for sandboxed cc-mgr", "ccmgr_operator_required")
        if op.unix_user and scope is None:
            import pwd  # noqa: PLC0415

            try:
                entry = pwd.getpwnam(op.unix_user)
                os.chown(sock_dir, entry.pw_uid, entry.pw_gid)
                sock_dir.chmod(0o700)
            except (KeyError, PermissionError, OSError):
                pass
        # Stale socket from a previous daemon crash — cc-mgr removes it on clean
        # start, but a hard-killed daemon leaves the file behind.
        try:
            if sock.exists():
                sock.unlink()
        except OSError:
            pass
        cmd = [
            self.node_bin,
            str(self.bundle),
            "daemon",
            "--socket",
            str(sock),
            "--log-file",
            str(sock.with_name("ccmgr.log") if scope else self.log_path(operator_id, op)),
            # AWB-hosted mode: the daemon inherits allowlisted env from
            # build_child_env (gateway dummy+proxy, or subscription OAuth).
            # The desktop never holds credentials, so cc-mgr must NOT strip
            # inherited env (SSH path keeps the default strip behavior).
            "--no-strip-env",
        ]
        log_file = self.log_path(operator_id, None if scope else op)
        log_handle = log_file.open("a", encoding="utf-8")
        log.info("spawning cc-mgr daemon operator=%s socket=%s", operator_id, sock)

        # Per-operator HOME + allowlisted env. Never inherit the server env
        # wholesale: AWB_MYSQL_*/AWB_ADMIN_TOKEN and control-plane config must
        # not leak into the cc-mgr/Claude process (prompt-proxy exfiltration).
        spawn_options = {}
        if scope is None:
            ensure_os_tree(op, self._settings)
            child_env = self._build_daemon_env(op, operator_id)
        else:
            socket_dir = scope.socket_dir(self._settings, op, "ccmgr")
            scope.user_settings.apply_claude(scope.home, op)
            child_env = self._build_daemon_env(op, op.id, home=scope.home)
            spawn_options = dict(scoped_root=scope.root, scoped_socket_root=socket_dir,
                                 scoped_memory_bind=scope.memory_bind,
                                 scoped_chat_dir=scope.chat_dir,
                                 scoped_team_git_objects=scope.git_objects,
                                 extra_ro_bind_pairs=list(scope.user_assets),
                                 extra_tmp_bind_pairs=[(str(socket_dir), str(sock.parent))])

        try:
            if for_claude:
                self._require_claude_credential(child_env)
            self._sync_no_credential_marker(sock, op, missing=self._claude_credential_missing(child_env))
        except CcMgrError:
            log_handle.close()
            raise

        try:
            proc = spawn_as_operator(
                self._settings,
                op,
                cmd,
                cwd=scope.cwd if scope else Path(op.personal_root),
                env=child_env,
                stdin=subprocess.DEVNULL,
                stdout=log_handle,
                stderr=subprocess.STDOUT,
                **spawn_options,
            )
        except Exception as e:
            log_handle.close()
            if isinstance(e, CcMgrError):
                raise
            raise CcMgrError(f"failed to spawn cc-mgr daemon: {e}", "ccmgr_spawn_failed") from e

        with self._lock:
            self._procs[operator_id] = proc
            if op is not None:
                self._op_refs[operator_id] = op

        deadline = time.time() + _DAEMON_READY_TIMEOUT_SEC
        while time.time() < deadline:
            if proc.poll() is not None:
                tail = self._tail_log(operator_id, 20)
                with self._lock:
                    self._procs.pop(operator_id, None)
                raise CcMgrError(
                    f"cc-mgr daemon exited early (exit={proc.returncode}); log tail:\n{tail}",
                    "ccmgr_exited",
                )
            if sock.exists():
                log.info("cc-mgr daemon ready operator=%s", operator_id)
                return sock
            time.sleep(_DAEMON_READY_POLL_SEC)

        tail = self._tail_log(operator_id, 20)
        self.stop_daemon(operator_id)
        raise CcMgrError(
            f"cc-mgr daemon did not become ready in {_DAEMON_READY_TIMEOUT_SEC}s; log tail:\n{tail}",
            "ccmgr_timeout",
        )

    def _tail_log(self, operator_id: str, lines: int = 20) -> str:
        with self._lock:
            op = self._op_refs.get(operator_id)
        p = self.log_path(operator_id, None if operator_id in self._scopes else op)
        try:
            if not p.is_file():
                return "(no log)"
            with p.open("r", encoding="utf-8", errors="replace") as f:
                return "".join(f.readlines()[-lines:]).strip()[:2000]
        except OSError:
            return "(log unreadable)"

    def stop_daemon(self, operator_id: str) -> bool:
        with self._lock:
            proc = self._procs.pop(operator_id, None)
            op = self._op_refs.pop(operator_id, None)
        if proc is None:
            return False
        log.info("stopping cc-mgr daemon operator=%s", operator_id)
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=_STOP_GRACE_SEC)
            except subprocess.TimeoutExpired:
                proc.kill()
                try:
                    proc.wait(timeout=3)
                except Exception:
                    pass
        try:
            self.socket_path(operator_id, op).unlink()
        except OSError:
            pass
        scope = self._scopes.get(operator_id)
        if scope is not None and op is not None and self.on_scoped_usage_closed is not None:
            self.on_scoped_usage_closed(op, scope.socket_dir(self._settings, op, "ccmgr"))
        return True

    def _kill_stale_daemons(self, operator_id: str, sock: Path, *, sig: signal.Signals = signal.SIGTERM) -> None:
        """Kill cc-mgr daemons still listening on this operator's socket path.

        Daemons spawned by the pre-fix ``_daemon_running`` bug can survive a
        Server restart (the ``_procs`` table is empty then) and keep their
        unlinked socket inode bound. A fresh daemon binding the same path then
        leaves multiple listeners, and the bridge may connect to a dead one.
        Match them by command line and signal them; the Server runs as root so
        it can signal processes inside the per-operator bwrap tree.

        Same pattern as ``_daemon_process_alive`` (``_stale_daemon_pattern``) —
        one match criterion for both "is it still alive" and "go kill it".
        """
        for pid in daemon_probe.pgrep_pids(self._stale_daemon_pattern(sock)):
            if pid == os.getpid():
                continue
            try:
                os.kill(pid, sig)
                log.info("killed stale cc-mgr daemon operator=%s pid=%s signal=%s", operator_id, pid, sig)
            except (OSError, ProcessLookupError):
                pass

    def stop_all(self) -> int:
        stopped = 0
        for operator_id in list(self._procs.keys()):
            if self.stop_daemon(operator_id):
                stopped += 1
        return stopped

    def daemon_keys_for(self, operator_id: str) -> list[str]:
        with self._lock:
            return [operator_id, *(key for key, op in self._op_refs.items()
                                   if key != operator_id and op.id == operator_id)]

    def switch_account(self, op: Operator) -> bool:
        """这个用户被挪到了别的订阅账号：停掉 daemon，下次连上来按新号起。

        token 是 daemon 起来时放进 env 的，各会话的 claude 进程都继承这一份，换号只能
        重起。只在旧号用满时挪，那时这个用户的会话在旧号上本来也跑不动了。节点重启后
        接回的 daemon 不在 ``_procs`` 里，按命令行找出来停。
        """
        changed = False
        for key in self.daemon_keys_for(op.id):
            with self._spawn_locks.lock(key):
                if self.stop_daemon(key):
                    changed = True
                elif key == op.id and self._daemon_running(key, op):
                    self._kill_stale_daemons(key, self.socket_path(key, op))
                    changed = True
        return changed

    def stop_for_update(self, operators: list[Operator]) -> int:
        # 拿齐所有 operator 的锁：等在途的 spawn 落定再停，之后要跑 Claude 的
        # ensure_daemon 进锁即被 update_gate 拒绝；回连连接可以起 daemon，它不碰
        # Claude 二进制，query/start 也还被桥上的 send_gate 拦着。
        with self._spawn_locks.all([op.id for op in operators] + list(self._procs) + list(self._scopes)):
            stopped = self.stop_all()
            for op in operators:
                sock = self.socket_path(op.id, op)
                if self._daemon_socket_alive(sock):
                    self._kill_stale_daemons(op.id, sock)
                    stopped += 1
            deadline = time.monotonic() + _STOP_GRACE_SEC
            while time.monotonic() < deadline:
                if not any(self._daemon_socket_alive(self.socket_path(op.id, op)) for op in operators):
                    break
                time.sleep(0.1)
            for op in operators:
                sock = self.socket_path(op.id, op)
                if self._daemon_socket_alive(sock):
                    self._kill_stale_daemons(op.id, sock, sig=signal.SIGKILL)
            for op in operators:
                sock = self.socket_path(op.id, op)
                if self._daemon_socket_alive(sock):
                    raise CcMgrError(f"cc-mgr daemon still listening for {op.id}", "engine_takeover_failed")
                sock.unlink(missing_ok=True)
            return stopped

    def status(self, only_operator_id: str | None = None) -> dict[str, Any]:
        if not self.enabled:
            return {"enabled": False, "reason": "disabled-or-no-bundle", "daemons": []}
        daemons = []
        with self._lock:
            for operator_id, proc in sorted(self._procs.items()):
                operator = self._op_refs.get(operator_id)
                owner_id = operator.id if operator is not None else operator_id
                if only_operator_id is not None and owner_id != only_operator_id:
                    continue
                daemons.append(
                    {
                        "operator": owner_id,
                        "pid": proc.pid,
                        "alive": proc.poll() is None,
                        "socket": str(self.socket_path(operator_id, self._op_refs.get(operator_id))),
                    }
                )
        return {"enabled": True, "daemons": daemons}

    def request(
        self,
        operator: Operator | str,
        method: str,
        params: dict[str, Any] | None = None,
        *,
        timeout: float = 1.0,
    ) -> Any:
        """Request an existing daemon, including one inherited after a node restart."""
        operator_id = operator if isinstance(operator, str) else operator.id
        with self._lock:
            proc = self._procs.get(operator_id)
            op = self._op_refs.get(operator_id) if isinstance(operator, str) else operator
        if (proc is None or proc.poll() is not None) and (
            isinstance(operator, str) or not self.daemon_running(operator)
        ):
            raise CcMgrError("cc-mgr daemon not running", "ccmgr_not_running")
        sock_path = self.socket_path(operator_id, op)
        if not sock_path.exists():
            raise CcMgrError("cc-mgr socket unavailable", "ccmgr_socket_unavailable")

        deadline = time.monotonic() + max(0.05, timeout)
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
                conn.settimeout(max(0.05, timeout))
                conn.connect(str(sock_path))
                with conn.makefile("rb") as reader:
                    self._socket_rpc(
                        conn,
                        reader,
                        1,
                        "protocol/hello",
                        {
                            "protocolVersion": _PROTOCOL_VERSION,
                            "clientId": "awb-server-resource-snapshot",
                        },
                        deadline,
                    )
                    return self._socket_rpc(conn, reader, 2, method, params or {}, deadline)
        except CcMgrError:
            raise
        except (OSError, TimeoutError, ValueError, json.JSONDecodeError) as e:
            raise CcMgrError(f"cc-mgr request failed: {e}", "ccmgr_request_failed") from e

    @staticmethod
    def _socket_rpc(
        conn: socket.socket,
        reader: Any,
        request_id: int,
        method: str,
        params: dict[str, Any],
        deadline: float,
    ) -> Any:
        payload = {"type": "request", "id": request_id, "method": method, "params": params}
        conn.sendall(json_codec.dump_bytes(payload) + b"\n")
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise CcMgrError(f"cc-mgr request timed out: {method}", "ccmgr_timeout")
            conn.settimeout(remaining)
            line = reader.readline()
            if not line:
                raise CcMgrError("cc-mgr closed request connection", "ccmgr_disconnected")
            message = json_codec.loads(line)
            if message.get("type") != "response" or message.get("id") != request_id:
                continue
            error = message.get("error")
            if error:
                raise CcMgrError(
                    str(error.get("message") or f"cc-mgr request failed: {method}"),
                    str(error.get("code") or "ccmgr_rpc_error"),
                )
            return message.get("result")

    # ------------------------------------------------------------------ #
    # WebSocket bridge
    # ------------------------------------------------------------------ #

    async def bridge_websocket(
        self,
        websocket: WebSocket,
        operator: Operator,
        *,
        store: Any = None,
        usage_session_id: str | None = None,
        send_gate: Callable[[], Awaitable[str | None]] | None = None,
        on_refusal: Callable[[dict[str, str]], Awaitable[None]] | None = None,
        for_claude: bool = True,
    ) -> None:
        """Pipe bytes between a client WebSocket and the operator's cc-mgr socket.

        The daemon speaks NDJSON RPC; downstream (daemon → client) is transport-only,
        so `RpcClient` on the desktop talks to the daemon exactly as it does over the
        SSH `nc -U` bridge.

        ``on_refusal`` 是官方分类器拒答的观测回调：下行每帧做一次字节预筛，
        命中才回调。只记录、不拦截。

        上行方向按 NDJSON 切行，每行先过工作目录门禁（``_WORKDIR_FIELDS`` 必须
        落在本 operator 的工作区根里），再看要不要过额度闸。

        ``send_gate`` 是发消息的准入检查（token 额度）：只有开新一轮的
        ``query/start`` / ``query/send`` 要过它，返回非空字符串就把这条请求
        拦下来、原地回一个 JSON-RPC error，不转发给 daemon——审批回包、中断这些
        不烧 token 的请求一律直接放行。
        """
        from awb_node.session.usage_context import ClaudeUsageContext

        usage_context = ClaudeUsageContext(store, operator, usage_session_id) if store is not None else None

        # Accept first so spawn failures become a WS close, not HTTP 500
        # "ASGI callable returned without completing handshake".
        await websocket.accept()
        # 冷启动 daemon 最长轮询十几秒，放到线程里，别卡住全节点共用的事件循环。
        sock = await asyncio.to_thread(self.ensure_daemon, operator, for_claude=for_claude)

        # asyncio unix-socket reader/writer.
        reader, writer = await asyncio.open_unix_connection(str(sock))

        async def forward(payload: bytes) -> None:
            """按 NDJSON 切行上行：每行先过工作目录门禁，开新一轮的请求再过额度闸。"""
            for parts in up_buf.feed(payload):
                line = await _join_fragments(parts)
                blocked = await _bridge_work(len(line), _workdir_reject, line)
                if blocked is None and send_gate is not None:
                    blocked = await _gate_reject(line)
                if blocked is not None:
                    await websocket.send_bytes(blocked)
                    continue
                try:
                    line = await _with_operator_path(line)
                except ValueError as error:
                    msg = json_codec.loads(line)
                    reply = {"type": "response", "id": msg.get("id"), "error": {
                        "code": "INVALID_PARAMS", "message": str(error)}}
                    await websocket.send_bytes(json_codec.dump_bytes(reply) + b"\n")
                    continue
                writer.write(line)
                await writer.drain()

        async def _with_operator_path(line: bytes) -> bytes:
            """At the node boundary, replace only query/start's PATH."""
            try:
                msg = await _bridge_work(len(line), json.loads, line)
            except (ValueError, UnicodeDecodeError):
                return line
            if not isinstance(msg, dict):
                return line
            if usage_context is not None:
                await asyncio.to_thread(usage_context.prepare, msg)
            if msg.get("method") not in ("query/start", "session/attach"):
                return line
            params = msg.get("params")
            if not isinstance(params, dict):
                return line
            env = params.get("env")
            if not isinstance(env, dict):
                env = {}
            resolved = await asyncio.to_thread(
                resolve_operator_path,
                self._settings,
                operator,
                engine="claude",
            )
            if msg.get("method") == "query/start":
                params["env"] = {**env, "PATH": resolved}
            def encode() -> bytes:
                return json_codec.dump_bytes(msg) + b"\n"

            return await _bridge_work(len(line), encode)

        def _workdir_reject(line: bytes) -> bytes | None:
            """工作目录门禁：返回要回给客户端的 error 帧；None = 放行。

            越界回一条 RpcResponse.error 而不是断连——只断流的话桌面看到的是
            socket 掉线，日志里看不出是哪个字段的哪个路径出的界。帧里没有请求 id
            时回不了 error，只能抛出去让 app.py 带原因关连接。
            """
            try:
                msg = json_codec.loads(line)
            except (ValueError, UnicodeDecodeError):
                return None
            if not isinstance(msg, dict):
                return None
            try:
                check_workdir_frame(msg, operator.personal_root, fields=_WORKDIR_FIELDS)
            except WorkdirEscape as error:
                request_id = msg.get("id")
                if request_id is None:
                    raise CcMgrError(str(error), error.code) from error
                log.warning(
                    "cc-mgr blocked out-of-workspace workdir operator=%s code=%s",
                    operator.id, error.code,
                )
                reply = {
                    "type": "response",
                    "id": request_id,
                    "error": {"code": _WORKDIR_ERROR_CODE, "message": str(error)},
                }
                return json_codec.dump_bytes(reply) + b"\n"
            return None

        async def _gate_reject(line: bytes) -> bytes | None:
            """返回要回给客户端的 error 帧；None = 放行。"""
            try:
                msg = await _bridge_work(len(line), json.loads, line)
            except (ValueError, UnicodeDecodeError):
                return None
            if not isinstance(msg, dict) or msg.get("type") != "request":
                return None
            if msg.get("method") not in _TOKEN_GATED_METHODS:
                return None
            request_id = msg.get("id")
            if request_id is None:
                return None
            assert send_gate is not None
            try:
                reason = await send_gate()
            except Exception:
                # 闸自己坏了（库连不上等）不该把所有人挡死，放行并留日志。
                log.exception("cc-mgr send gate failed; allowing request")
                return None
            if not reason:
                return None
            log.info("cc-mgr send blocked by token quota operator=%s", operator.id)
            # 信封必须是 protocol.ts 的 RpcResponse：type/id/error，error.code 是
            # 字符串枚举。发成 JSON-RPC 2.0 的形状客户端不认，会一路等到超时。
            error = {
                "type": "response",
                "id": request_id,
                "error": {"code": _QUOTA_ERROR_CODE, "message": reason},
            }
            return json_codec.dump_bytes(error) + b"\n"

        up_buf = NdjsonBuffer()

        async def ws_to_socket() -> None:
            try:
                while True:
                    message = await websocket.receive()
                    kind = message.get("type")
                    if kind == "websocket.disconnect":
                        break
                    if kind == "websocket.receive" and message.get("text") is not None:
                        await forward(message["text"].encode("utf-8"))
                    elif message.get("bytes") is not None:
                        await forward(message["bytes"])
            except (asyncio.CancelledError, ConnectionError, OSError):
                pass
            finally:
                try:
                    writer.close()
                    await writer.wait_closed()
                except (asyncio.CancelledError, ConnectionError, OSError):
                    pass

        async def socket_to_ws() -> None:
            from awb_node.secret_filter import collect_secret_values

            secrets = collect_secret_values()
            stats = _BridgeStats()
            perf = time.perf_counter
            log.debug(
                "cc-mgr bridge armed operator=%s secrets=%s",
                operator.id, len(secrets),
            )

            async def emit(block: bytes) -> None:
                """脱敏并转发一整块完整行，一次一帧。"""
                t0 = perf()
                out, scrubbed = await _bridge_work(len(block), scrub_ndjson_block, block, secrets)
                t1 = perf()
                await websocket.send_bytes(out)

                stats.frames += 1
                stats.bytes_out += len(out)
                stats.scrubbed_lines += scrubbed
                stats.scrub_ns += int((t1 - t0) * 1e9)

                if on_refusal is not None:
                    for hit in await _bridge_work(len(out), scan_refusals, out):
                        log.info(
                            "cc-mgr compliance refusal operator=%s session=%s category=%s",
                            operator.id,
                            hit["session_id"],
                            hit["category"],
                        )
                        try:
                            await on_refusal(hit)
                        except Exception:
                            log.exception("cc-mgr refusal record failed")

                if t1 - stats.last_report_at >= _BRIDGE_STATS_REPORT_SEC:
                    stats.last_report_at = t1
                    # debug：这是每 30 秒一份的周期快照，内容几乎不变（会话开着就一直在）。
                    # 它回答的是「桥从没停过」，而这件事进程活着就成立，不值得占 INFO。
                    log.debug("cc-mgr bridge perf %s", stats.snapshot(operator.id, final=False))

            buf = NdjsonBuffer()
            try:
                while True:
                    chunk = await reader.read(64 * 1024)
                    if not chunk:
                        parts = buf.finish()
                        if parts:
                            await emit(await _join_fragments(parts))
                        break
                    # Keep the existing one-frame-per-read batching of complete lines.
                    for parts in buf.feed(chunk, block=True):
                        await emit(await _join_fragments(parts))
            except (asyncio.CancelledError, ConnectionError, OSError):
                pass
            finally:
                if stats.frames:
                    # 收尾那份保留 INFO：一次会话一条，是「这个账号跑过多少」的唯一记录。
                    log.info("cc-mgr bridge perf %s", stats.snapshot(operator.id, final=True))
                try:
                    await websocket.close()
                except (asyncio.CancelledError, Exception):
                    pass

        try:
            await asyncio.gather(ws_to_socket(), socket_to_ws())
        except asyncio.CancelledError:
            pass
        finally:
            try:
                writer.close()
            except Exception:
                pass
