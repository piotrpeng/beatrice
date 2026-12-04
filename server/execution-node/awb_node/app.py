from __future__ import annotations

import asyncio
import io
import logging
import os
import re
import stat
import shutil
import tempfile
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any
from urllib.parse import quote

from awb_common.json_response import JSONResponse
from awb_common import fs_identity
from fastapi import Body, Depends, FastAPI, Header, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel, Field

from awb_node.workspace import fs as fsmod
from awb_node.workspace import operator_fs
from awb_common.quota import disk as quota_mod
from awb_common.quota import token as token_quota
from awb_common.admin.admin_service import AdminService
from awb_common.auth import AuthContext, authenticate, extract_bearer, require_operator, secrets_equal
from awb_node.session.ccmgr import CcMgrError, CcMgrHost
from awb_node.session.codex_host import CodexError, CodexHost
from awb_node.session.reclaim import SCAN_INTERVAL_MAX_S, SessionReclaimer
from awb_common.config import Settings
from awb_common.engine import ENGINE_CLAUDE, ENGINE_CODEX
from awb_node.workspace.fs_watch import FsWatchError, WorkspaceWatchHost
from awb_common.isolation import (
    DEFAULT_ISOLATION_UID_MAX,
    DEFAULT_ISOLATION_UID_MIN,
    harden_data_dir,
    ensure_gateway_proxy,
    get_gateway_proxy,
    probe_host_sandbox,
    set_gateway_proxy,
)
from awb_common.log_context import bind as bind_log_context
from awb_node.agent import NodeAgent
from awb_node.node_credential import resolve_credential as resolve_node_credential
from awb_common.node_ops import NodeOperations, NodeOpsError, UserProjectionStore
from awb_common.node_tokens import NodeTokenError, NodeTokenVerifier
from awb_node.memory_guard import ENGINE_PATHS, MemoryGuard
from awb_node.resources import ResourceSnapshotService, cgroup_v2_dir
from awb_node.rpc import RpcError, RpcRouter
from awb_node.secret_filter import redact_text
from awb_common.store.base import Store
from awb_common.store.transfer import TransferError
from awb_node.session.term import TermError, TermHost


class RpcBody(BaseModel):
    method: str
    params: dict[str, Any] | None = Field(default=None)


class OAuthRefreshBody(BaseModel):
    staleToken: str | None = None
    stale_token: str | None = None


_WS_CLOSE_REASON_MAX_BYTES = 123

#: Worker count for the dedicated SSH RPC executor. SSH calls block for the
#: whole remote round trip (up to a per-op budget of minutes), so they must
#: not occupy the default thread pool that serves every other RPC on this
#: node — one tenant's SSH load would otherwise stall unrelated operators.
#: 整树列出 / 全文搜索 / 远程执行各可跑 300s，4 个在途就会让所有人点开 SSH
#: 目录排队；按 10 人峰值、每人一两个慢操作给足。
SSH_RPC_EXECUTOR_WORKERS = 16

#: Methods that block on an external service, a git/fd/rg subprocess or a big
#: tree walk (LLM one-shot, model catalog fetch, GitLab, subscription usage,
#: git, savepoints, file search, archive import, workspace delete, agent daemon
#: start). They run on their own bounded pool; left on the default pool, a few
#: of them in flight make millisecond RPCs (branch probe, skill list) queue for
#: seconds behind them.
SLOW_RPC_METHODS = frozenset({
    "session_interrupted_resume_candidates",
    "model_oneshot",
    "model_list",
    "agent_capabilities",
    "git_exec",
    "git_status",
    "git_check_ignore",
    "review_evidence",
    "savepoint_capture",
    "savepoint_marker",
    "savepoint_list",
    "savepoint_changed_paths",
    "savepoint_restore",
    "savepoint_delete",
    "worktree_create",
    "worktree_remove",
    "worktree_restore",
    "workspace_exec",
    "workspace_exec_syntax",
    "workspace_delete",
    "fs_tree",
    "fs_grep",
    "fs_extract_archive",
    "claude_subscription_usage",
    "codex_subscription_usage",
    "issue_list",
    "issue_get",
    "issue_create",
    "ccmgr_ensure",
})
#: 峰值按 10 人、每人两三个在途慢操作估。
SLOW_RPC_EXECUTOR_WORKERS = 32

#: asyncio 默认线程池（``to_thread`` 与其余 RPC 共用）。不设时是 min(32, cpu+4)，
#: 8 核只有 12 个；这里的线程大多在等子进程、socket 或磁盘，不抢 CPU，按固定
#: 数目给足，不跟机器核数走。
DEFAULT_EXECUTOR_WORKERS = 64


#: JSON 请求体上限：最大的正文是 20MB 技能 / 插件包的 base64（约 27MB）。
MAX_REQUEST_BODY_BYTES = 64 * 1024 * 1024

# 心跳里各 operator 磁盘用量的缓存期（只做展示；配额判断另用 30 秒）
HEARTBEAT_DISK_MAX_AGE_SEC = 300.0
#: 按块流式落盘、自己控量的上传端点，不受上面的上限约束。
_STREAMING_UPLOAD_PATHS = frozenset(
    {
        "/fs/upload",
        "/fs/operator/put",
        "/internal/admin/transfer/plan",
        "/internal/admin/transfer/export",
        "/internal/admin/transfer/stage",
    }
)


class _BodySizeLimit:
    """Refuse oversized request bodies before FastAPI buffers them.

    FastAPI reads and parses the whole body before running auth dependencies,
    so without this one unauthenticated multi-GB POST lands in the memory of
    the node process every operator shares.
    """

    def __init__(self, app: Any) -> None:
        self.app = app

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        if scope["type"] != "http" or scope["path"] in _STREAMING_UPLOAD_PATHS:
            await self.app(scope, receive, send)
            return
        for key, value in scope.get("headers") or ():
            if key == b"content-length" and value.isdigit() and int(value) > MAX_REQUEST_BODY_BYTES:
                await JSONResponse({"detail": "request body too large"}, status_code=413)(scope, receive, send)
                return
        received = 0

        async def limited_receive() -> Any:
            nonlocal received
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body") or b"")
                if received > MAX_REQUEST_BODY_BYTES:
                    raise HTTPException(status_code=413, detail="request body too large")
            return message

        await self.app(scope, limited_receive, send)


#: 工位票（管理者代数字员工操作，ADR-0028）在 /rpc 上只能调这些：工作区里的文件，
#: 和它登记过的 SSH 主机上的文件。建会话、管主机、读 HOME 一律不行。
WORKSPACE_TICKET_RPC_METHODS = frozenset({
    "workspace_list", "workspace_get", "agent_capabilities", "git_status", "git_check_ignore",
    "fs_list", "fs_tree", "fs_grep", "fs_read", "fs_write", "fs_write_bytes",
    "fs_mkdir", "fs_rename", "fs_delete", "fs_extract_archive",
    "ssh_fs_list", "ssh_fs_tree", "ssh_fs_stat", "ssh_fs_read", "ssh_fs_read_chunk",
    "ssh_fs_write", "ssh_fs_write_chunk", "ssh_fs_mkdir", "ssh_fs_rename", "ssh_fs_delete",
})


def _is_ssh_rpc_method(method: str) -> bool:
    """True for every helper-backed method.

    All SSH methods are ``ssh_host_*`` / ``ssh_project_*`` / ``ssh_target_*``
    / ``ssh_fs_*``; the prefix is the single marker, so a new SSH method needs
    no second list updated.
    """
    return method.startswith("ssh_")


async def _dispatch_rpc(
    router: Any,
    ctx: Any,
    method: str,
    params: Any,
    *,
    ssh_executor: Any,
    slow_executor: Any,
) -> Any:
    """Run one RPC on the pool its blocking profile belongs to.

    ``router.dispatch`` is synchronous everywhere; this helper is the only
    place that decides where it runs. SSH methods and ``SLOW_RPC_METHODS`` go
    to their own bounded executors so a slow op cannot starve the default
    thread pool that carries every other RPC.
    """
    if _is_ssh_rpc_method(method):
        executor = ssh_executor
    elif method in SLOW_RPC_METHODS:
        executor = slow_executor
    else:
        return await asyncio.to_thread(router.dispatch, ctx, method, params)
    loop = asyncio.get_running_loop()
    return await loop.run_in_executor(executor, router.dispatch, ctx, method, params)


def _safe_ccmgr_close_reason(error: CcMgrError | CodexError) -> str:
    """Redact + single-line + utf8-bounded close reason for an agent-daemon
    startup error. Engine-agnostic despite the name (shared by /cc-mgr and
    /codex-app-server) — the name stays as-is to avoid an unrelated rename."""
    reason = re.sub(r"\s+", " ", redact_text(str(error))).strip()
    if not reason:
        reason = "agent daemon startup failed"
    encoded = reason.encode("utf-8")
    if len(encoded) <= _WS_CLOSE_REASON_MAX_BYTES:
        return reason
    return encoded[:_WS_CLOSE_REASON_MAX_BYTES].decode("utf-8", errors="ignore").rstrip()


def _node_token_verifier(settings: Settings) -> NodeTokenVerifier | None:
    pem = str(getattr(settings, "control_signing_public_key", "") or "").strip()
    path = getattr(settings, "control_signing_public_key_path", None)
    if not pem and path and Path(path).is_file():
        pem = Path(path).read_text(encoding="utf-8")
    return NodeTokenVerifier.from_pem(pem) if pem else None


class _StagedUploadTooLarge(Exception):
    """/fs/upload 落盘超 max_bytes：路由转 413。"""

    def __init__(self, max_bytes: int) -> None:
        super().__init__(f"uploaded archive too large (max {max_bytes} bytes)")
        self.max_bytes = max_bytes


def _read_request_chunk(stream: Any, upload_loop: asyncio.AbstractEventLoop) -> bytes:
    """跨线程要下一块：事件循环推进 ``stream``，worker 同步等结果。

    ``request.stream()`` 是 async 生成器，只能在事件循环上推进；事件循环在此
    期间是空闲的（ticker 能持续推进）。backpressure 语义保持：worker 写完一块
    才会要下一块。空块（上游心跳 / 分帧）直接跳过，与旧实现 ``continue`` 一致。
    """
    async def _next_nonempty() -> bytes:
        async for chunk in stream:
            if chunk:
                return chunk
        return b""

    read_future = asyncio.run_coroutine_threadsafe(_next_nonempty(), upload_loop)
    return read_future.result()


class _RequestBody(io.RawIOBase):
    """把 async 的 ``request.stream()`` 包成同步可读流，给 worker 线程里的迁移代码读。

    每次缺数据才向事件循环要下一块（见 :func:`_read_request_chunk`），backpressure
    保持：worker 处理完才要下一块，内存峰值是单块。
    """

    def __init__(self, request: Any, loop: asyncio.AbstractEventLoop) -> None:
        self._stream = request.stream()
        self._loop = loop
        self._pending = memoryview(b"")

    def readable(self) -> bool:
        return True

    def readinto(self, buffer: Any) -> int:
        if not self._pending:
            self._pending = memoryview(_read_request_chunk(self._stream, self._loop))
            if not self._pending:
                return 0
        n = min(len(buffer), len(self._pending))
        buffer[:n] = self._pending[:n]
        self._pending = self._pending[n:]
        return n


def _request_reader(request: Any, loop: asyncio.AbstractEventLoop) -> io.BufferedReader:
    return io.BufferedReader(_RequestBody(request, loop), buffer_size=1024 * 1024)


class _RawBodyReader:
    """``request.stream()`` 的 ``read(n)`` 适配层，给上传端点用。

    上传端点先鉴权、再读体，因此不能用 FastAPI 的 ``UploadFile``（它会在依赖解析
    阶段、鉴权之前就把整个 multipart 解析并 spool 到 /tmp）。这里只按块读取原始
    字节，内存峰值钉在 ``read(n)`` 的 ``n`` 加上单块分帧大小。
    """

    def __init__(self, request: Any) -> None:
        self._stream = request.stream()
        self._buf = bytearray()

    async def read(self, n: int) -> bytes:
        while len(self._buf) < n:
            try:
                chunk = await self._stream.__anext__()
            except StopAsyncIteration:
                break
            if chunk:
                self._buf.extend(chunk)
        take = min(n, len(self._buf))
        out = bytes(self._buf[:take])
        del self._buf[:take]
        return out


# /fs/upload 的单块大小：按固定块读入 + 流式落盘，内存峰值被钉在单块（B2）。
FS_UPLOAD_STREAM_CHUNK_BYTES = 256 * 1024


async def _fs_upload_stream(
    file: Any,
    *,
    root: Path,
    rel: str,
    operator: Any | None,
    limit: int,
    settings: Any,
    chunk_bytes: int = FS_UPLOAD_STREAM_CHUNK_BYTES,
) -> dict[str, Any]:
    """/fs/upload 的流式落盘主体（B2）。

    旧实现把 chunks 攒成 list、``b"".join`` 后交给 ``fs_write_bytes``（内部再
    ``bytes()`` 拷贝一次），峰值 ≈ 2× 上限。这里改为：``await file.read(chunk)``
    按固定块读入，每块读完立刻交给 :func:`fsmod.fs_stream_to_file` 的同目录临时
    文件写（fsync → chown 0o644 → ``os.replace`` 原子落位），内存峰值钉在单块。

    quota 保持旧语义：每块读入前用**累计值**判一次 ``ensure_can_write(delta=total)``
    （缓存用量 + 在途累计 vs 上限），超限 413 报文逐字保持；quota 的
    ``invalidate(personal_root)`` 与 ``fs_write_bytes`` 的 parent chown、owner
    uid/gid 传参语义都由 :func:`fs_stream_to_file` 与本调用点保持。失败（超限/
    断连/磁盘满/取消）时临时文件被清理，原目标文件保持不变。
    """
    target = fsmod.resolve_under(
        root,
        rel,
        personal_root=Path(operator.personal_root) if operator else None,
    )
    if not rel or rel in (".", "/"):
        raise fsmod.FsError("cannot write workspace root", "fs_path_invalid")
    if target.exists():
        fsmod._reject_special_file(target, op="write")

    if target.parent.exists():
        fsmod._reject_special_file(target.parent, op="write")

    async def _bounded_chunks() -> Any:
        total = 0
        while True:
            piece = await file.read(chunk_bytes)
            if not piece:
                break
            total += len(piece)
            if total > limit:
                raise _StagedUploadTooLarge(limit)
            if operator:
                # 缓存过期时要等整树重算（最长 10s），不能压在事件循环上。
                await asyncio.to_thread(quota_mod.ensure_can_write, operator, settings, delta=total)
            yield piece

    try:
        written = await fsmod.fs_stream_to_file(
            root,
            rel,
            _bounded_chunks(),
            personal_root=Path(operator.personal_root) if operator else None,
            owner_uid=operator.unix_uid if operator else None,
            owner_gid=operator.unix_gid if operator else None,
        )
    except _StagedUploadTooLarge:
        raise
    if operator:
        quota_mod.invalidate(operator.personal_root)
    return {"path": rel, "size": written, "written": True}


def _engine_probes(settings: Settings) -> dict[str, bool]:
    """两个引擎在本节点的运行时探针，喂 ``/ready``。"""
    bundle = getattr(settings, "cc_mgr_bundle", None)
    claude_bin = os.environ.get("AWB_CLAUDE_BIN") or "claude"
    # codex-rs managed_install 硬约束的路径(契约 §1);字面量与
    # session/codex_host.py 的 _DEFAULT_CODEX_BIN 重复,是刻意的一行常量,不为
    # 它单开一个跨模块依赖(该探针要能像 claude_binary 一样直接 patch
    # awb_node.app.shutil.which 来测)。
    codex_bin = os.environ.get("AWB_CODEX_BIN") or "/opt/awb/codex/packages/standalone/current/codex"
    return {
        "cc_mgr_bundle": bool(
            getattr(settings, "cc_mgr_enabled", False)
            and bundle
            and Path(bundle).is_file()
        ),
        "claude_binary": shutil.which(claude_bin) is not None,
        "codex_binary": Path(codex_bin).is_file() or shutil.which(codex_bin) is not None,
    }


def _execution_node_readiness(
    settings: Settings,
    store: Any,
    verifier: NodeTokenVerifier | None,
    agent: NodeAgent,
    projections: Any | None = None,
) -> tuple[bool, dict[str, Any]]:
    identity = all(
        str(getattr(settings, field, "") or "").strip()
        for field in ("node_id", "node_name", "node_public_url", "node_management_url")
    )
    dependencies: dict[str, Any] = {
        "database": False,
        "token_verifier": verifier is not None,
        "node_identity": identity,
        # 投影文件损坏时票校验已 fail-closed 全员失效——readiness 必须跟着变
        # unhealthy，运维才看得到；完整心跳重写投影后自动转回。
        "projections": True if projections is None else not getattr(projections, "corrupt", False),
        # codex_binary 探针存在,但**不进 required**——加进去会让所有还没配 codex
        # 的现有节点立刻变 not-ready(契约 §3.7)。
        **_engine_probes(settings),
        "node_agent": {
            "started": agent._task is not None and not agent._task.done(),
            "registered": agent.last_response is not None,
        },
    }
    try:
        dependencies["database"] = bool(store.ping())
    except Exception:
        pass
    required = (
        "database",
        "token_verifier",
        "node_identity",
        "projections",
        "cc_mgr_bundle",
        "claude_binary",
    )
    return all(bool(dependencies[name]) for name in required), dependencies


def warn_if_init_missing(pid: int) -> bool:
    """节点自己当 PID 1 时报 ERROR：没人收割孤儿，bwrap / git 僵尸会占满 pid 把节点打挂。"""
    if pid != 1:
        return False
    logging.getLogger("awb.node").error(
        "execution node is running as PID 1: start the container with `docker run --init`, "
        "otherwise orphaned sandbox processes become zombies until the node can no longer spawn"
    )
    return True


def _meter_usage_pass(usage_meter: Any, window_refresher: Any, quota_enforcer: Any, runner: Any,
                      operator_ids: set[str] | None = None) -> None:
    if operator_ids is None:
        usage_meter.scan_once()
    else:
        usage_meter.scan_once(operator_ids)
    window_refresher.tick(usage_meter.charged)
    if usage_meter.charged:
        quota_enforcer.enforce(usage_meter.charged)
    if runner is not None:
        # 每次扫描都补发控制面尚未确认的累计，包括本轮没有新增用量时。
        runner.relay_payer_usage(usage_meter.charged_sessions)


def create_execution_node_app(settings: Settings) -> FastAPI:
    settings.data_dir.mkdir(parents=True, exist_ok=True)
    harden_data_dir(settings)
    store = Store(settings.mysql_config(), settings.operators_root)

    from awb_common.engine import ENGINE_CLAUDE, engine_auth
    from awb_common.admin import platform_settings as platset

    engine_auth.configure(store=store, data_dir=settings.data_dir)
    platset.configure(store=store, settings=settings)
    platset.migrate_stored_rows()
    platset.apply_to_environ()
    platset.apply_live(settings=settings)

    # 这是 Claude 的出口 proxy（把真 ANTHROPIC_API_KEY 挡在 operator 之外），
    # 按 Claude 自己的模式决定起不起 —— Codex 的出口 proxy 是 per-operator
    # 懒创建的，与这里无关。这里起不来，build_child_env 每次供给前会再试。
    if engine_auth.get_mode(ENGINE_CLAUDE) != engine_auth.MODE_SUBSCRIPTION:
        ensure_gateway_proxy(settings)

    from awb_node.engine_update import EngineRuntimeManager, explicit_engine_binaries as explicit_engine_binaries_from_env
    claude_binary = os.environ.get("AWB_CLAUDE_BIN") or shutil.which("claude") or "claude"
    engine_updates = EngineRuntimeManager(Path(settings.data_dir), claude_binary=claude_binary)
    explicit_engine_binaries = explicit_engine_binaries_from_env(os.environ)
    if ENGINE_CLAUDE not in explicit_engine_binaries:
        os.environ["AWB_CLAUDE_BIN"] = str(engine_updates.root / "claude" / "current" / "node_modules" / ".bin" / "claude") if engine_updates.binary_path("claude") else "claude"
    if ENGINE_CODEX not in explicit_engine_binaries:
        os.environ["AWB_CODEX_BIN"] = str(engine_updates.root / "codex" / "current" / "codex") if engine_updates.binary_path("codex") else "/opt/awb/codex/packages/standalone/current/codex"
    ccmgr = CcMgrHost(settings)
    codex_host = CodexHost(settings)
    ccmgr.update_gate = lambda: engine_updates.gate(ENGINE_CLAUDE) is not None
    codex_host.update_gate = lambda: engine_updates.gate(ENGINE_CODEX) is not None
    memory_guard = MemoryGuard(
        Path(settings.data_dir),
        enabled=settings.node_memory_guard,
        uid_min=settings.isolation_uid_min if settings.isolation_uid_min is not None else DEFAULT_ISOLATION_UID_MIN,
        uid_max=settings.isolation_uid_max if settings.isolation_uid_max is not None else DEFAULT_ISOLATION_UID_MAX,
        cgroup_dir=cgroup_v2_dir(Path("/proc"), Path("/sys/fs/cgroup")),
        engine_paths=(*ENGINE_PATHS, *filter(None, (os.environ.get("AWB_CLAUDE_BIN"), os.environ.get("AWB_CODEX_BIN")))),
    )
    reclaimer = SessionReclaimer(ccmgr, codex_host, resources=memory_guard.latest)
    term_host = TermHost(settings, store)
    platset.apply_live(settings=settings)
    watch_host = WorkspaceWatchHost()
    router = RpcRouter(store, ccmgr=ccmgr, codex=codex_host, settings=settings)
    # 账号停用 / 归档 / 删除时，已连着的终端和 SSH（终端、文件树、helper 进程）一起断，
    # 不让握手时验过的票一直用下去。
    from awb_common.admin.admin_service import OPERATOR_STOP_HOOKS

    OPERATOR_STOP_HOOKS.extend([term_host.stop_operator, router.ssh_helper.stop])
    resources = ResourceSnapshotService(store, settings, ccmgr, codex=codex_host)
    projections = UserProjectionStore(store, settings.data_dir / "user-projections.json")
    admin = AdminService(
        store,
        public_base_url=str(getattr(settings, "public_base_url", "") or ""),
        settings=settings,
        ccmgr=ccmgr,
        codex=codex_host,
    )
    node_ops = NodeOperations(
        store,
        projections=projections,
        resources=resources,
        ccmgr=ccmgr,
        codex=codex_host,
        settings=settings,
        admin=admin,
    )
    node_ops.engine_updates = engine_updates
    node_ops.explicit_engine_binaries = explicit_engine_binaries
    from awb_node import space_ops
    from awb_node.team import install_admin_handlers

    install_admin_handlers(node_ops)
    node_ops.extra_handlers.update(space_ops.admin_handlers(node_ops))
    verifier = _node_token_verifier(settings)
    node_id = str(getattr(settings, "node_id", "") or "")

    node_agent = NodeAgent(
        settings,
        # 每轮心跳取一份不带引擎会话探测的快照。那项探测每个 operator 都要新开一条
        # unix 连接问 daemon，而它只喂管理端展示——心跳 15 秒一次，没人看也在挨个戳；
        # 打开资源页那条按需路径（node_ops.resource_snapshot）照旧带探测。
        # 磁盘用量要整树遍历每个 operator 的 personal_root，心跳只拿它展示，5 分钟算一次；
        # 配额判断走自己的 30 秒缓存，不受影响。
        snapshot=lambda: resources.snapshot(
            refresh=True, probe_agent_sessions=False, disk_max_age=HEARTBEAT_DISK_MAX_AGE_SEC
        ),
        usage_overview=store.usage_overview,
        usage_compaction=store.maybe_compact_usage,
        apply_runtime_config=lambda payload: node_ops.dispatch("runtime_config_apply", payload),
        projection_upsert=lambda payload: node_ops.dispatch("user_projection_upsert", payload),
        projection_reconcile=node_ops.user_projection_reconcile,
        projection_batch=node_ops.user_projection_batch,
        apply_engine_update=lambda payload: node_ops.dispatch("engine_update_apply", payload),
        engine_update_progress=node_ops.engine_update_progress,
    )

    node_agent.readiness = lambda: _execution_node_readiness(
        settings, store, verifier, node_agent, projections
    )[0]

    # RPC 线程会临时换成 operator 身份（见 RpcRouter._fs_identity）；之后新起的线程一律从 root 起步，
    # 不继承创建它的那个降权线程的身份。必须在任何线程池建 worker 之前装上。
    fs_identity.install_thread_reset()
    fs_identity.assert_code_readable_by_operators("awb_node", "awb_common")
    app = FastAPI(title="Kwork Execution Node", version="0.1.0")
    app.add_middleware(_BodySizeLimit)
    app.state.role = "execution-node"
    app.state.settings = settings
    app.state.store = store
    app.state.rpc = router
    app.state.node_ops = node_ops
    app.state.admin = admin
    app.state.node_agent = node_agent
    app.state.projections = projections
    app.state.ccmgr = ccmgr
    app.state.codex = codex_host
    app.state.term = term_host
    app.state.fs_watch = watch_host
    # Owned by this app instance (not module-level): the pool must die with the
    # app, and tests build many apps in one process.
    ssh_rpc_executor = ThreadPoolExecutor(
        max_workers=SSH_RPC_EXECUTOR_WORKERS,
        thread_name_prefix="ssh-rpc",
    )
    app.state.ssh_rpc_executor = ssh_rpc_executor
    slow_rpc_executor = ThreadPoolExecutor(
        max_workers=SLOW_RPC_EXECUTOR_WORKERS,
        thread_name_prefix="slow-rpc",
    )
    app.state.slow_rpc_executor = slow_rpc_executor

    def _execution_auth(authorization: str | None, *, allow_workspace: bool = False) -> AuthContext:
        if verifier is None or not node_id:
            raise HTTPException(status_code=503, detail={"error": "node token verifier is not configured", "code": "auth_node_unconfigured"})
        auth = authenticate(
            store,
            "",
            authorization,
            allow_admin=False,
            allow_workspace=allow_workspace,
            node_id=node_id,
            node_token_verifier=verifier,
            projection_revision=projections.revision,
            projection_epoch=projections.epoch,
        )
        _check_workspace_permission(auth)
        return auth

    def _check_workspace_permission(auth: AuthContext) -> None:
        if not auth.actor_id or auth.operator is None:
            return
        from awb_node.team.runner import CPClient

        try:
            runner = getattr(app.state, "team_runner", None)
            cp = runner.cp if runner is not None else CPClient(settings, resolve_node_credential(settings, create=False))
            # 投影的 name 保存控制面账号 ID，id 是节点为本地 operator 生成的主键。
            result = cp.post(f"/node/v1/employees/{auth.operator.name}/workspace-permission",
                             {"actor_id": auth.actor_id}, timeout=3)
        except Exception as error:
            raise HTTPException(status_code=503, detail={"code": "auth_workspace_check_unavailable"}) from error
        if not isinstance(result, dict) or result.get("allowed") is not True:
            raise HTTPException(status_code=403, detail={"code": "auth_workspace_access_revoked"})
        blocked, ssh_denied = result.get("blocked_workspaces"), result.get("ssh_denied")
        if not isinstance(blocked, list) or not all(isinstance(name, str) for name in blocked) or type(ssh_denied) is not bool:
            raise HTTPException(status_code=503, detail={"code": "auth_workspace_check_unavailable"})
        auth.workspace_denied = frozenset(blocked)
        auth.workspace_ssh_denied = ssh_denied

    async def _workspace_stream(websocket: WebSocket, auth: AuthContext, bridge: Any) -> None:
        if not auth.actor_id:
            await bridge
            return
        stream = asyncio.create_task(bridge)
        original_scope = (auth.workspace_denied, auth.workspace_ssh_denied)
        try:
            while not stream.done():
                done, _pending = await asyncio.wait({stream}, timeout=2)
                if not done:
                    await asyncio.to_thread(_check_workspace_permission, auth)
                    if original_scope != (auth.workspace_denied, auth.workspace_ssh_denied):
                        raise HTTPException(status_code=403)
            await stream
        except HTTPException:
            try:
                await websocket.close(code=4403)
            except (RuntimeError, WebSocketDisconnect):
                pass
        finally:
            if not stream.done():
                stream.cancel()
                await asyncio.gather(stream, return_exceptions=True)

    def execution_auth(authorization: str | None = Header(default=None)) -> AuthContext:
        return _execution_auth(authorization)

    def workspace_auth(authorization: str | None = Header(default=None)) -> AuthContext:
        """文件与终端接口：本人的票，或管理者代数字员工操作的工位票（ADR-0028）。"""
        return _execution_auth(authorization, allow_workspace=True)

    def _admin_auth(request: Request, authorization: str | None) -> dict[str, Any]:
        token = extract_bearer(authorization) or ""
        if verifier is None or not node_id:
            raise HTTPException(status_code=503, detail={"error": "node token verifier is not configured", "code": "auth_node_unconfigured"})
        try:
            return verifier.verify_admin_token(token, node_id=node_id)
        except NodeTokenError as error:
            client_host = request.client.host if request.client else ""
            # 节点容器里的本机脚本（smoke 等）用节点自己的凭证当管理票。凭证来自 env 或
            # 数据目录里那份自持文件，取法必须与节点进程完全一致，否则会出现「节点跑着、
            # 本机脚本说凭证不对」。这里只读不建：鉴权失败不该凭空造出一枚凭证。
            if client_host in {"127.0.0.1", "::1", "localhost", "testclient"} and secrets_equal(
                token,
                resolve_node_credential(settings, create=False),
            ):
                return {"sub": "local-node-cli", "node_id": node_id, "aud": "local-node-ops"}
            raise HTTPException(status_code=401, detail={"error": str(error), "code": "auth_node_admin_invalid"}) from error

    def _error(error: RpcError) -> JSONResponse:
        return JSONResponse(status_code=error.http_status if error.http_status >= 400 else 400, content={"error": error.message, "code": error.code})

    @app.on_event("startup")
    async def startup() -> None:
        await asyncio.to_thread(memory_guard.start)
        import os

        warn_if_init_missing(os.getpid())

        asyncio.get_running_loop().set_default_executor(
            ThreadPoolExecutor(max_workers=DEFAULT_EXECUTOR_WORKERS, thread_name_prefix="rpc")
        )

        if os.name == "posix":
            host_sandbox = await asyncio.to_thread(probe_host_sandbox)
            if not host_sandbox.get("ok"):
                raise RuntimeError(
                    f"host sandbox probe failed: {host_sandbox.get('code')}: {host_sandbox.get('detail')}"
                )
            unix_reconcile = await asyncio.to_thread(admin.reconcile_operator_unix_users)
            if not unix_reconcile.get("ok"):
                raise RuntimeError(f"operator unix-user reconciliation failed: {unix_reconcile.get('errors')}")

        async def log_housekeep_loop() -> None:
            """日志治理：跨天归档 + 清理过期份（进程日志跨天时自管，daemon 归这里）。

            启动期先跑一次（补上容器重建期间错过的跨天），之后每小时看一次——跨天
            时刻不确定，一小时粒度足够，代价只是几次 stat。
            """
            from awb_common.admin import operator_diagnostics as diag

            retention = int(getattr(settings, "log_retention_days", 30) or 30)
            while True:
                try:
                    await asyncio.to_thread(
                        diag.housekeep_daemon_logs, store, retention_days=retention
                    )
                except Exception:  # noqa: BLE001 — 治理失败不该拖垮节点
                    logging.getLogger("awb.log_housekeep").exception("daemon log housekeeping failed")
                await asyncio.sleep(3600.0)

        asyncio.create_task(log_housekeep_loop())

        from awb_node.session.reclaim import memory_tight

        reclaim_wake = asyncio.Event()
        reclaim_loop = asyncio.get_running_loop()
        last_pressure = memory_tight(memory_guard.latest())
        reclaim_operators: set[str] = set()
        reconcile_all = True

        def reclaim_all() -> None:
            nonlocal reconcile_all
            reconcile_all = True
            reclaim_wake.set()

        def reclaim_activity(operator_id: str) -> None:
            reclaim_operators.add(operator_id)
            reclaim_wake.set()

        def pressure_sampled(sample: dict[str, Any]) -> None:
            nonlocal last_pressure
            tight = memory_tight(sample)
            if tight != last_pressure:
                last_pressure = tight
                reclaim_loop.call_soon_threadsafe(reclaim_all)

        memory_guard.on_sample = pressure_sampled
        apply_config = node_agent.apply_runtime_config

        def apply_config_and_reschedule(payload: dict[str, Any]) -> dict[str, Any]:
            assert apply_config is not None
            result = apply_config(payload)
            reclaim_loop.call_soon_threadsafe(reclaim_all)
            return result

        node_agent.apply_runtime_config = apply_config_and_reschedule

        async def session_reclaim_loop() -> None:
            nonlocal reconcile_all
            log = logging.getLogger("awb.session_reclaim")
            next_full = reclaim_loop.time()
            while True:
                now = reclaim_loop.time()
                if not reconcile_all and now < next_full:
                    try:
                        await asyncio.wait_for(reclaim_wake.wait(), timeout=next_full - now)
                    except asyncio.TimeoutError:
                        pass
                full = reconcile_all or reclaim_loop.time() >= next_full
                reconcile_all = False
                operators = None if full else set(reclaim_operators)
                reclaim_operators.clear()
                reclaim_wake.clear()
                try:
                    await asyncio.to_thread(reclaimer.scan_once, operator_ids=operators)
                    delay = reclaimer.next_check_s
                except Exception:  # noqa: BLE001 — 一轮失败不该拖垮节点
                    log.exception("session reclaim pass failed")
                    delay = SCAN_INTERVAL_MAX_S
                due = reclaim_loop.time() + delay
                next_full = due if full else min(next_full, due)
                if not full:
                    await asyncio.sleep(2)  # 合并连续流式写入的活动通知

        app.state.session_reclaim_task = asyncio.create_task(session_reclaim_loop())

        async def codex_login_renew_loop() -> None:
            """Codex 订阅登录提前续期，赶在物理机 codex 之前（见 ``codex_auth.renew_if_expiring``）。"""
            from awb_common.engine import ENGINE_CODEX, codex_auth, engine_auth

            log = logging.getLogger("awb.codex_auth")
            while True:
                try:
                    if await asyncio.to_thread(engine_auth.get_mode, ENGINE_CODEX) == engine_auth.MODE_SUBSCRIPTION:
                        await asyncio.to_thread(codex_auth.renew_if_expiring)
                except Exception:  # noqa: BLE001 — 一轮失败不该拖垮节点
                    log.exception("codex login renewal pass failed")
                await asyncio.sleep(codex_auth.RENEW_CHECK_SEC)

        asyncio.create_task(codex_login_renew_loop())

        def switch_exhausted_accounts() -> None:
            """账号池：拉各账号余量，把分在用满账号上的用户挪走，让他们的 daemon 换号。"""
            from awb_common.engine import ENGINE_CLAUDE, ENGINE_CODEX, engine_auth, subscription_pool

            for engine, host in ((ENGINE_CLAUDE, ccmgr), (ENGINE_CODEX, codex_host)):
                if engine_auth.get_mode(engine) != engine_auth.MODE_SUBSCRIPTION:
                    continue
                if subscription_pool.pooled(engine):
                    subscription_pool.refresh_usage(engine)
                for operator_id, _old, _new in subscription_pool.rebalance(engine):
                    op = store.get_operator(operator_id)
                    if op is not None:
                        host.switch_account(op)

        async def subscription_pool_loop() -> None:
            log = logging.getLogger("awb.subscription_pool")
            while True:
                # 节点一起来先拉一轮余量，选号不至于在头几分钟里看不到谁用满了。
                try:
                    await asyncio.to_thread(switch_exhausted_accounts)
                except Exception:  # noqa: BLE001 — 一轮失败不该拖垮节点
                    log.exception("subscription pool pass failed")
                # 与订阅余量缓存的有效期（180 秒）一致；Claude 的余量端点打得再勤会被限流。
                await asyncio.sleep(180)

        asyncio.create_task(subscription_pool_loop())

        from awb_node.session.codex_host import codex_home_dir
        from awb_node.session.reclaim import live_operator_ids
        from awb_node.usage_meter import SCAN_INTERVAL_SEC, UsageMeter
        from awb_node.usage_watch import UsageFileWatch

        from awb_node.session.runtime_scope import TeamRuntimeScope, scope_key
        from awb_common.isolation import platform_socket_root

        def team_usage_dirs(op):
            base = TeamRuntimeScope.employee_root(settings, op)
            if not base.is_dir() or base.is_symlink():
                return
            for entry in base.iterdir():
                if len(entry.name) == 64 and all(c in "0123456789abcdef" for c in entry.name):
                    if entry.is_dir() and not entry.is_symlink():
                        key = scope_key(entry.name)
                        ledger = platform_socket_root(settings.data_dir, op.id) / "team" / key / "ccmgr"
                        yield key, entry, codex_home_dir(entry), ledger

        usage_meter = UsageMeter(
            store,
            codex_home=lambda op: codex_home_dir(op.personal_root),
            ccmgr_dir=lambda op: ccmgr.socket_path(op.id, op).parent,
            live_operator_ids=lambda: live_operator_ids(ccmgr, codex_host),
            team_directories=team_usage_dirs,
        )

        from awb_node.quota_stop import QuotaEnforcer, WindowRefresher

        quota_enforcer = QuotaEnforcer(store, ccmgr, codex_host)
        window_refresher = WindowRefresher()

        ledger_watch = UsageFileWatch(reclaim_activity)
        app.state.ledger_watch = ledger_watch
        def watch_engine_usage(op, path, recursive):
            for root in (Path(op.personal_root), TeamRuntimeScope.employee_root(settings, op),
                         platform_socket_root(settings.data_dir, op.id)):
                if path.is_relative_to(root):
                    ledger_watch.attach(op.id, root, path, recursive=recursive)
                    break

        ccmgr.on_usage_directory_ready = lambda op, path: watch_engine_usage(op, path, False)
        codex_host.on_usage_directory_ready = lambda op, path: watch_engine_usage(op, path, True)

        def stop_scope_watch(op, path):
            ledger_watch.detach(op.id, path)

        ccmgr.on_scoped_usage_closed = codex_host.on_scoped_usage_closed = stop_scope_watch

        async def usage_meter_loop() -> None:
            """记账后通知控制面作废个人用量快照，离线时合并未送达的账号。"""
            log = logging.getLogger("awb.usage_meter")
            notify_client = None
            pending_users: set[str] = set()
            if str(getattr(settings, "control_plane_url", "") or ""):
                from awb_node.node_credential import resolve_credential
                from awb_node.team.runner import CPClient

                notify_client = CPClient(settings, await asyncio.to_thread(resolve_credential, settings))
            loop = asyncio.get_running_loop()
            next_reconcile = loop.time()
            while True:
                operator_ids = None
                if (remaining := next_reconcile - loop.time()) > 0:
                    try:
                        await asyncio.wait_for(ledger_watch.event.wait(), timeout=remaining)
                        operator_ids = ledger_watch.take()
                    except asyncio.TimeoutError:
                        pass
                if operator_ids is None:
                    next_reconcile = loop.time() + SCAN_INTERVAL_SEC
                try:
                    await asyncio.to_thread(
                        _meter_usage_pass, usage_meter, window_refresher, quota_enforcer,
                        getattr(app.state, "team_runner", None), operator_ids,
                    )
                except Exception:  # noqa: BLE001 — 一轮失败不该拖垮节点
                    log.exception("usage meter pass failed")
                if notify_client is None:
                    continue
                pending_users.update(usage_meter.changed_user_ids)
                while pending_users:
                    batch = sorted(pending_users)[:128]
                    try:
                        await asyncio.to_thread(notify_client.post, "/node/v1/usage-changed", {"user_ids": batch}, timeout=5)
                    except Exception:  # noqa: BLE001 — 下一轮继续，界面重连也会读快照
                        log.warning("could not notify control plane of metered usage", exc_info=True)
                        break
                    pending_users.difference_update(batch)

        app.state.usage_meter_task = asyncio.create_task(usage_meter_loop())
        if str(getattr(settings, "control_plane_url", "") or ""):
            await node_agent.start()
            if os.environ.get("AWB_TEAM_RUNNER", "1") != "0":
                from awb_node.node_credential import resolve_credential
                from awb_node.team.runner import TeamRunner

                team_runner = TeamRunner(
                    settings=settings, store=store, ccmgr=ccmgr, codex=codex_host,
                    credential=await asyncio.to_thread(resolve_credential, settings),
                    resources=memory_guard.latest,
                    provision=lambda user_id: node_ops.user_provision({"user_id": user_id}),
                )
                app.state.team_runner = team_runner
                from awb_common.admin.admin_service import OPERATOR_STOP_HOOKS

                OPERATOR_STOP_HOOKS.append(team_runner.stop_operator)
                team_runner.start()

    @app.on_event("shutdown")
    async def shutdown() -> None:
        memory_guard.on_sample = None
        if reclaim_task := getattr(app.state, "session_reclaim_task", None):
            reclaim_task.cancel()
            await asyncio.gather(reclaim_task, return_exceptions=True)
        if task := getattr(app.state, "usage_meter_task", None):
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        if ledger_watch := getattr(app.state, "ledger_watch", None):
            await ledger_watch.stop()
        await watch_host.stop_all()
        await node_agent.stop()
        term_host.stop_all()
        ccmgr.stop_all()
        codex_host.stop_all()
        gateway_proxy = get_gateway_proxy()
        if gateway_proxy is not None:
            gateway_proxy.stop()
            set_gateway_proxy(None)
        try:
            # Best-effort: a worker mid-call cannot be interrupted, but queued
            # RPCs should not outlive the app that accepted them.
            ssh_rpc_executor.shutdown(wait=False, cancel_futures=True)
            slow_rpc_executor.shutdown(wait=False, cancel_futures=True)
        except Exception:  # noqa: BLE001
            pass
        await asyncio.to_thread(memory_guard.stop)

    def _loopback_client(request: Request) -> bool:
        host = request.client.host if request.client else ""
        return host in {"127.0.0.1", "::1", "localhost", "testclient"}

    @app.post("/internal/team/{action:path}")
    async def team_tool_proxy(action: str, request: Request, payload: dict = Body(default_factory=dict)) -> Any:
        """数字员工沙箱里的 MCP（awb-team-mcp.py）经回环转发工具调用到控制面。

        只收本机回环；身份由控制面按运行令牌认定，这里不做也不信任任何身份声明。
        """
        if not _loopback_client(request):
            raise HTTPException(status_code=403, detail={"error": "loopback only", "code": "team_proxy_forbidden"})
        runner = getattr(app.state, "team_runner", None)
        if runner is None:
            return JSONResponse(status_code=503, content={"error": "team runner not started", "code": "team_unavailable"})
        from awb_node.team.runner import CPError

        body = dict(payload or {})
        if action == "image/generate":
            from awb_node.image_tool import ImageToolError
            try:
                return {"result": await asyncio.get_running_loop().run_in_executor(slow_rpc_executor,
                                                                                   runner.generate_image, body)}
            except CPError as error:
                return JSONResponse(status_code=error.status or 502, content={"error": str(error), "code": error.code})
            except ImageToolError as error:
                return JSONResponse(status_code=error.http_status, content={"error": error.message, "code": error.code})
        if action == "tools/list" or action == "list":
            body["list"] = True
        elif action == "desktop-host":
            try:
                result = await asyncio.to_thread(runner.cp.post, "/node/v1/desktop-host", body, timeout=585)
                return {"result": result}
            except CPError as error:
                return JSONResponse(status_code=error.status or 502,
                                    content={"error": str(error), "code": error.code})
        elif action not in {"tool", "ssh"}:
            raise HTTPException(status_code=404, detail={"error": "unknown action", "code": "not_found"})
        try:
            proxy = runner.proxy_ssh if action == "ssh" else runner.proxy_tool
            return {"result": await asyncio.to_thread(proxy, body)}
        except CPError as error:
            return JSONResponse(status_code=error.status or 502,
                                content={"error": str(error), "code": error.code, "data": error.data})

    @app.post("/internal/image/generate")
    async def image_tool_generate(request: Request, payload: dict = Body(default_factory=dict)) -> Any:
        """awb-image-mcp.py 经回环请求生图；只收本机回环，身份由令牌认定。"""
        if not _loopback_client(request):
            raise HTTPException(status_code=403, detail={"error": "loopback only", "code": "image_tool_forbidden"})
        from awb_node import image_tool

        body = {key: payload.get(key) for key in ("token", "session_id", "prompt", "images", "size", "quality")}
        try:
            result = await asyncio.get_running_loop().run_in_executor(
                slow_rpc_executor, lambda: image_tool.generate(store, settings, **body),
            )
        except image_tool.ImageToolError as error:
            return JSONResponse(status_code=error.http_status, content={"error": error.message, "code": error.code})
        return {"result": result}

    @app.post("/internal/claude/oauth/refresh/{operator_id}")
    async def claude_oauth_refresh(
        operator_id: str,
        request: Request,
        payload: OAuthRefreshBody = Body(default_factory=OAuthRefreshBody),
        authorization: str | None = Header(default=None),
    ) -> Any:
        """Loopback-only 401 callback for AWB-hosted cc-mgr. Never returns refreshToken.

        按这个用户分到的池账号续；用户刚被挪到别的号时给的就是新号的 token。
        """
        if not _loopback_client(request):
            raise HTTPException(
                status_code=403,
                detail={"error": "loopback only", "code": "oauth_refresh_forbidden"},
            )
        presented = extract_bearer(authorization) or ""
        if not secrets_equal(presented, engine_auth.oauth_refresh_secret(operator_id)):
            raise HTTPException(
                status_code=401,
                detail={"error": "oauth refresh secret invalid", "code": "oauth_refresh_unauthorized"},
            )
        stale = None
        raw = payload.staleToken or payload.stale_token
        if isinstance(raw, str) and raw.strip():
            stale = raw.strip()
        # 平台共享凭证过期时所有会话同时来等同一次刷新（最坏约 30s）：在线程里等，
        # 不占 anyio 池（同步路由和每个请求的鉴权都从那里取名额）。
        from awb_common.engine import subscription_pool

        account = await asyncio.to_thread(subscription_pool.account_for, ENGINE_CLAUDE, operator_id)
        token = await asyncio.to_thread(engine_auth.get_fresh_access_token, stale, account=account)
        if not token:
            return JSONResponse(
                status_code=401,
                content={"token": None, "error": "oauth_refresh_failed", "code": "oauth_refresh_failed"},
            )
        return {"token": token}

    @app.get("/health")
    async def health() -> dict[str, Any]:  # 健康检查不排 anyio 池的队
        return {"status": "ok", "service": "awb-execution-node", "role": "execution-node", "node_id": node_id}

    @app.get("/ready")
    def ready() -> JSONResponse:
        ready_now, dependencies = _execution_node_readiness(
            settings, store, verifier, node_agent, projections
        )
        return JSONResponse(
            status_code=200 if ready_now else 503,
            content={
                "status": "ready" if ready_now else "not_ready",
                "service": "awb-execution-node",
                "role": "execution-node",
                "node_id": node_id,
                "dependencies": dependencies,
            },
        )

    @app.post("/rpc")
    async def rpc(request: Request, payload: RpcBody, ctx: AuthContext = Depends(workspace_auth)) -> Any:
        if ctx.actor_id and (payload.method not in WORKSPACE_TICKET_RPC_METHODS
                             or ctx.workspace_ssh_denied and _is_ssh_rpc_method(payload.method)):
            return _error(RpcError("this method is not available with a workspace ticket", "auth_workspace_scope", 403))
        try:
            result = await _dispatch_rpc(
                router,
                ctx,
                payload.method,
                payload.params,
                ssh_executor=app.state.ssh_rpc_executor,
                slow_executor=app.state.slow_rpc_executor,
            )
            return {"result": result}
        except RpcError as e:
            return _error(e)

    @app.get("/whoami")
    def whoami(ctx: AuthContext = Depends(execution_auth)) -> Any:
        return {"result": router.dispatch(ctx, "whoami", {})}

    @app.post("/fs/upload")
    async def fs_upload(
        request: Request,
        workspace: str = Query(...),
        path: str = Query(...),
        ctx: AuthContext = Depends(workspace_auth),
    ) -> Any:
        try:
            root = await asyncio.to_thread(router._workspace_root, ctx, {"workspace": workspace})
            rel = (path or "").replace("\\", "/").lstrip("/")
            if not rel or rel in (".", "/"):
                raise RpcError("path required (relative file path)", "bad_params")
            limit = await asyncio.to_thread(platset.upload_max_bytes)
            declared = request.headers.get("content-length")
            if declared and declared.isdigit() and int(declared) > limit:
                return JSONResponse(
                    status_code=413,
                    content={"error": f"file too large (max {limit} bytes)", "code": "fs_too_large"},
                )
            # 流式落盘（B2）：按固定块读入、同目录临时文件写、fsync + chown +
            # 原子落位。不再攒 list + join + 第二次拷贝，内存峰值钉在
            # 单块；quota 增量判定、413 报文、错误码与返回字段全部保持。
            op = ctx.operator
            result = await _fs_upload_stream(
                _RawBodyReader(request),
                root=root,
                rel=rel,
                operator=op,
                limit=limit,
                settings=settings,
            )
            return {"result": result}
        except _StagedUploadTooLarge as e:
            return JSONResponse(
                status_code=413,
                content={"error": f"file too large (max {e.max_bytes} bytes)", "code": "fs_too_large"},
            )
        except RpcError as e:
            return _error(e)
        except fsmod.FsError as e:
            return JSONResponse(status_code=400, content={"error": e.message, "code": e.code})
        except Exception as e:
            # 未预料的异常也回 JSON：客户端要把原因显示给用户，纯文本 500 只能报「empty body」。
            logging.getLogger("awb.node").exception("fs_upload failed path=%s", path)
            return JSONResponse(
                status_code=500,
                content={"error": redact_text(f"upload failed: {type(e).__name__}: {e}"), "code": "fs_upload_failed"},
            )

    def download_auth(request: Request, authorization: str | None = Header(default=None)) -> AuthContext:
        token = extract_bearer(authorization) or ""
        if verifier is not None and node_id:
            try:
                claims = verifier.verify_chat_files_token(token, node_id=node_id)
            except NodeTokenError:
                claims = None
            if claims is not None:
                user_id = str(claims["sub"])
                op = store.get_operator(user_id) or store.get_operator_by_name(user_id)
                revision, epoch = projections.revision(user_id), projections.epoch(user_id)
                if (op is None or not op.active or revision != claims["assignment_revision"] or
                        not epoch or int(claims["session_epoch"]) < int(epoch)):
                    raise HTTPException(status_code=401, detail={"code": "auth_chat_files_stale"})
                from awb_node.team.chat_files import chat_files_root

                try:
                    request.state.chat_files_root = chat_files_root(op, claims)
                except ValueError as error:
                    raise HTTPException(status_code=403, detail={"code": "auth_chat_files_scope"}) from error
                return AuthContext(kind="operator", operator=op, actor_id=str(claims["actor"]))
        return workspace_auth(authorization)

    @app.get("/fs/download")
    def fs_download(
        request: Request,
        path: str = Query(...),
        workspace: str | None = Query(None),
        ctx: AuthContext = Depends(download_auth),
    ) -> Any:
        try:
            if not path or path in (".", "/"):
                raise fsmod.FsError("path required", "fs_path_invalid")
            chat_root = getattr(request.state, "chat_files_root", None)
            if chat_root is not None:
                from awb_node.team.chat_files import open_chat_file

                try:
                    if workspace:
                        raise ValueError("workspace is outside chat files scope")
                    stream, size, filename = open_chat_file(chat_root, path, owner_uid=ctx.operator.unix_uid)
                except FileNotFoundError as error:
                    raise fsmod.FsError("path not found", "fs_not_found") from error
                except (ValueError, OSError) as error:
                    raise RpcError(str(error), "auth_chat_files_scope", 403) from error

                def chunks():
                    with stream:
                        while block := stream.read(64 * 1024):
                            yield block

                from starlette.background import BackgroundTask

                return StreamingResponse(chunks(), media_type="application/octet-stream",
                    headers={"Content-Length": str(size),
                             "Content-Disposition": f"attachment; filename*=UTF-8''{quote(filename, safe='')}"},
                    background=BackgroundTask(stream.close))
            elif ctx.actor_id and not workspace:
                # 工位票只够得着工作区，HOME（~/.ssh、凭证）不给
                raise RpcError("workspace required with a workspace ticket", "auth_workspace_scope", 403)
            elif workspace:
                root = router._workspace_root(ctx, {"workspace": workspace})
                target = fsmod.resolve_under(root, path)
                if ctx.operator:
                    fsmod.assert_not_operator_state(target, ctx.operator.personal_root)
            else:
                # 无 workspace = 工作区之外但仍属于本 operator 的绝对路径（聊天里
                # 点文件用）。归属与 state 排除都由 resolve_under_personal 判定。
                require_operator(ctx)
                assert ctx.operator is not None
                target = fsmod.resolve_under_personal(ctx.operator.personal_root, path)
            # 以 operator 身份打开、拿着这个 fd 往外流：检查完路径再按路径交给 FileResponse 延迟打开的话，
            # 中间换成软链就能读到别人的文件。operator 身份下内核只放行他本来就够得着的东西。
            operator = ctx.operator
            with fs_identity.as_operator(
                operator.unix_uid if operator else None, operator.unix_gid if operator else None
            ):
                try:
                    fd = os.open(target, os.O_RDONLY | os.O_NONBLOCK | getattr(os, "O_CLOEXEC", 0))
                except FileNotFoundError as error:
                    raise fsmod.FsError("path not found", "fs_not_found") from error
                except PermissionError as error:
                    raise RpcError("permission denied", "fs_permission_denied", 403) from error
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode):
                os.close(fd)
                raise fsmod.FsError("not a file", "fs_not_file")
            name = "".join(ch if 32 <= ord(ch) < 127 and ch not in {'"', "\\", ";"} else "_" for ch in target.name) or "download"
            from starlette.background import BackgroundTask

            # FileResponse 自己处理 Range（视频拖动、断点续传）。给它 /proc/self/fd/<fd>：
            # 这个魔术链接重新打开的永远是上面以 operator 身份打开的那个文件，路径事后被换掉也不影响。
            return FileResponse(
                f"/proc/self/fd/{fd}",
                stat_result=info,
                media_type="application/octet-stream",
                filename=name,
                headers={"Content-Disposition": f'attachment; filename="{name}"; filename*=UTF-8\'\'{quote(target.name, safe="")}'},
                background=BackgroundTask(os.close, fd),
            )
        except RpcError as e:
            return _error(e)
        except fsmod.FsError as e:
            return JSONResponse(status_code=404 if e.code == "fs_not_found" else 400, content={"error": e.message, "code": e.code})

    # 桌面 host_upload / host_download：不限工作区，operator 自己够得着的都行，
    # 由 operator 身份在沙箱里读写（见 workspace/operator_fs.py）。
    def _operator_fs_target(ctx: AuthContext, path: str, workspace: str | None) -> str:
        require_operator(ctx)
        assert ctx.operator is not None
        root = router._workspace_root(ctx, {"workspace": workspace}) if workspace else None
        return operator_fs.resolve_target(path, root, ctx.operator.personal_root)

    @app.get("/fs/operator/get")
    async def fs_operator_get(
        path: str = Query(...),
        workspace: str | None = Query(None),
        ctx: AuthContext = Depends(execution_auth),
    ) -> Any:
        try:
            target = await asyncio.to_thread(_operator_fs_target, ctx, path, workspace)
            assert ctx.operator is not None
            spawn = await asyncio.to_thread(operator_fs.operator_spawn, settings, ctx.operator,
                                            **({"workspace": Path(ctx.transfer_root)} if ctx.transfer_root else {}))
            size, body = await asyncio.to_thread(operator_fs.open_read, spawn, target)
            return StreamingResponse(
                body,
                media_type="application/octet-stream",
                headers={"Content-Length": str(size)},
            )
        except RpcError as e:
            return _error(e)
        except fsmod.FsError as e:
            return JSONResponse(status_code=400, content={"error": e.message, "code": e.code})
        except operator_fs.OperatorFsError as e:
            return JSONResponse(status_code=e.http_status, content={"error": e.message, "code": e.code})

    @app.post("/fs/operator/put")
    async def fs_operator_put(
        request: Request,
        path: str = Query(...),
        workspace: str | None = Query(None),
        overwrite: bool = Query(False),
        ctx: AuthContext = Depends(execution_auth),
    ) -> Any:
        try:
            target = await asyncio.to_thread(_operator_fs_target, ctx, path, workspace)
            assert ctx.operator is not None
            declared = request.headers.get("content-length")
            if declared is None or not declared.isdigit():
                raise RpcError("upload size unknown", "bad_params")
            size = int(declared)
            limit = await asyncio.to_thread(platset.upload_max_bytes)
            if size > limit:
                return JSONResponse(
                    status_code=413,
                    content={"error": f"file too large (max {limit} bytes)", "code": "fs_too_large"},
                )
            await asyncio.to_thread(router._quota_check, ctx, delta=size)
            spawn = await asyncio.to_thread(operator_fs.operator_spawn, settings, ctx.operator,
                                            **({"workspace": Path(ctx.transfer_root)} if ctx.transfer_root else {}))
            put = await asyncio.to_thread(operator_fs.PutSession, spawn, target, size, overwrite)
            received = 0
            try:
                async for chunk in request.stream():
                    received += len(chunk)
                    if received > size:
                        raise RpcError("upload exceeds declared size", "bad_params")
                    await asyncio.to_thread(put.write, chunk)
            except BaseException:
                await asyncio.to_thread(put.abort)
                raise
            if received != size:
                await asyncio.to_thread(put.abort)
                return JSONResponse(
                    status_code=400,
                    content={"error": "upload ended before declared size", "code": "fs_size_mismatch"},
                )
            result = await asyncio.to_thread(put.finish)
            router._quota_invalidate(ctx)
            return {"result": result}
        except RpcError as e:
            return _error(e)
        except fsmod.FsError as e:
            return JSONResponse(status_code=400, content={"error": e.message, "code": e.code})
        except operator_fs.OperatorFsError as e:
            return JSONResponse(status_code=e.http_status, content={"error": e.message, "code": e.code})

    def _desktop_host_file(authorization: str | None, mode: str) -> tuple[str, bool, AuthContext]:
        runner = getattr(app.state, "team_runner", None)
        if verifier is None or runner is None:
            raise HTTPException(status_code=503, detail="本次运行的执行节点已不可用。")
        from awb_common.node_tokens import NodeTokenError

        scheme, _, token = (authorization or "").partition(" ")
        try:
            if scheme.lower() != "bearer":
                raise NodeTokenError("missing file permission")
            claims = verifier.verify_desktop_host_file_token(token, node_id=node_id, mode=mode)
        except NodeTokenError as error:
            raise HTTPException(status_code=403, detail="本次文件传输授权无效。") from error
        with runner._lock:
            execution = runner.executions.get(claims["run_id"])
        if (execution is None or execution.status != "running" or execution.cancelled.is_set()
                or execution.payload["employee"]["user_id"] != claims["sub"]
                or not execution.op or not execution.prepared):
            raise HTTPException(status_code=403, detail="数字员工运行已结束。")
        from awb_node.team.runner import CPError
        try:
            runner.cp.post("/node/v1/tools/list", {"token": execution.payload["run_token"]}, timeout=15)
        except CPError as error:
            raise HTTPException(status_code=error.status or 503, detail="本次运行的文件权限无法确认。") from error
        if not execution.consume_host_file_token(claims["call_id"]):
            raise HTTPException(status_code=403, detail="本次文件传输授权已使用。")
        workspace = Path(execution.prepared["cwd"])
        path = operator_fs.team_transfer_path(claims["path"], workspace, execution.op.personal_root)
        return path, claims.get("overwrite") is True, AuthContext(kind="operator", operator=execution.op,
                                                                   transfer_root=str(workspace))

    @app.get("/fs/desktop-host/file")
    async def desktop_host_file_read(authorization: str | None = Header(None)) -> Any:
        try:
            path, _, ctx = await asyncio.to_thread(_desktop_host_file, authorization, "read")
        except fsmod.FsError as error:
            return JSONResponse(status_code=400, content={"error": error.message, "code": error.code})
        return await fs_operator_get(path=path, workspace=None, ctx=ctx)

    @app.post("/fs/desktop-host/file")
    async def desktop_host_file_write(request: Request, authorization: str | None = Header(None)) -> Any:
        try:
            path, overwrite, ctx = await asyncio.to_thread(_desktop_host_file, authorization, "write")
        except fsmod.FsError as error:
            return JSONResponse(status_code=400, content={"error": error.message, "code": error.code})
        return await fs_operator_put(request, path=path, workspace=None, overwrite=overwrite, ctx=ctx)

    async def _ws_auth(websocket: WebSocket, *, allow_workspace: bool = False) -> AuthContext | None:
        header = websocket.headers.get("authorization") or (f"Bearer {websocket.query_params.get('token')}" if websocket.query_params.get("token") else None)
        try:
            # 鉴权要查库：放进线程，库一慢不至于卡住节点上所有人的会话流。
            return await asyncio.to_thread(_execution_auth, header, allow_workspace=allow_workspace)
        except HTTPException:
            await websocket.accept()
            await websocket.send_json({"error": "unauthorized", "code": "auth_required"})
            await websocket.close(code=4401)
            return None

    @app.websocket("/fs/watch")
    async def fs_watch(websocket: WebSocket) -> None:
        ctx = await _ws_auth(websocket, allow_workspace=True)
        if ctx is None or ctx.operator is None:
            return
        workspace = str(websocket.query_params.get("workspace") or "").strip()
        rel = str(websocket.query_params.get("path") or "").strip()
        hide_meta_files = str(websocket.query_params.get("hide_meta_files") or "1").lower() not in {
            "0",
            "false",
            "no",
        }
        if not workspace:
            await websocket.accept()
            await websocket.send_json({"type": "error", "code": "bad_params", "error": "workspace required"})
            await websocket.close(code=4400)
            return
        try:
            workspace_root = await asyncio.to_thread(router._workspace_root, ctx, {"workspace": workspace})
            target = fsmod.resolve_under(
                workspace_root,
                rel,
                personal_root=Path(ctx.operator.personal_root),
            )
            if not target.exists() or not target.is_dir():
                raise FsWatchError("watch path is not a directory", "fs_not_dir", 4400)
        except RpcError as error:
            await websocket.accept()
            await websocket.send_json({"type": "error", "code": error.code, "error": error.message})
            await websocket.close(code=4400)
            return
        except fsmod.FsError as error:
            await websocket.accept()
            await websocket.send_json({"type": "error", "code": error.code, "error": error.message})
            await websocket.close(code=4400)
            return
        except FsWatchError as error:
            await websocket.accept()
            await websocket.send_json({"type": "error", "code": error.code, "error": str(error)})
            await websocket.close(code=error.close_code)
            return
        await _workspace_stream(websocket, ctx, watch_host.bridge_websocket(
            websocket,
            operator_id=ctx.operator.id,
            root=target,
            workspace_root=workspace_root,
            hide_meta_files=hide_meta_files,
        ))

    @app.websocket("/cc-mgr")
    async def cc_mgr(websocket: WebSocket) -> None:
        ctx = await _ws_auth(websocket)
        if ctx is None or ctx.operator is None:
            return
        operator = ctx.operator

        async def send_gate() -> str | None:
            """额度闸：返回拒发理由，None = 放行。

            查订阅窗口会走网络、查用量会走 MySQL，两个都是阻塞调用，
            必须扔到线程里，不能卡住桥的事件循环。
            """
            drain_reason = engine_updates.gate(ENGINE_CLAUDE)
            if drain_reason:
                return drain_reason

            def check() -> str | None:
                # 账号信息可能被管理端改过（改额度立即生效），每次重新取。
                current = store.get_operator(operator.id) or operator
                try:
                    token_quota.ensure_can_send(current, store)
                except token_quota.TokenQuotaError as err:
                    return err.message
                return None

            return await asyncio.to_thread(check)

        async def on_refusal(hit: dict[str, str]) -> None:
            """官方分类器拒答落库。写 MySQL 是阻塞调用，扔线程里。"""
            await asyncio.to_thread(
                store.record_compliance_hit,
                operator_id=operator.id,
                session_id=hit["session_id"],
                engine=ENGINE_CLAUDE,
                category=hit["category"],
                explanation=hit["explanation"],
                model=hit["model"],
            )
            node_agent.notify_compliance_changed()

        try:
            # 桥与 daemon 的生命周期日志都在这一支里产生（spawn/ready/重连/放弃），
            # 它们是排查「发消息卡住」的主线。绑定用户名，让这些行按 op=<name> 就能过滤到
            # ——bind 在 await 里同样生效，contextvar 跟着这个任务走。
            with bind_log_context(operator=operator.username):
                await ccmgr.bridge_websocket(
                    websocket,
                    operator,
                    store=store,
                    usage_session_id=websocket.query_params.get("session_id"),
                    send_gate=send_gate,
                    on_refusal=on_refusal,
                    # Codex 会话只借这条连接转发桌面 MCP，不依赖 Claude 的凭证和升级状态。
                    for_claude=websocket.query_params.get("role") != "callback",
                )
        except CcMgrError as error:
            try:
                await websocket.close(code=4410, reason=_safe_ccmgr_close_reason(error))
            except Exception:
                pass
        except WebSocketDisconnect:
            try:
                await websocket.close(code=4410)
            except Exception:
                pass

    @app.websocket("/codex-app-server")
    async def codex_app_server(websocket: WebSocket) -> None:
        ctx = await _ws_auth(websocket)
        if ctx is None or ctx.operator is None:
            return
        operator = ctx.operator

        async def send_gate() -> str | None:
            """额度闸：返回拒发理由，None = 放行。对齐 /cc-mgr 的同名闭包。"""
            drain_reason = engine_updates.gate(ENGINE_CODEX)
            if drain_reason:
                return drain_reason

            def check() -> str | None:
                current = store.get_operator(operator.id) or operator
                try:
                    token_quota.ensure_can_send(current, store)
                except token_quota.TokenQuotaError as err:
                    return err.message
                return None

            return await asyncio.to_thread(check)

        async def on_refusal(hit: dict[str, str]) -> None:
            """codex 结构化拒答落库。对齐 /cc-mgr 的同名闭包。"""
            await asyncio.to_thread(
                store.record_compliance_hit,
                operator_id=operator.id,
                session_id=hit["session_id"],
                engine=ENGINE_CODEX,
                category=hit["category"],
                explanation=hit["explanation"],
                model=hit["model"],
            )
            node_agent.notify_compliance_changed()

        try:
            # 同 /cc-mgr：Codex 的 daemon 与桥日志在这一支里，按 op=<name> 绑定。
            with bind_log_context(operator=operator.username):
                await codex_host.bridge_websocket(
                    websocket,
                    operator,
                    store=store,
                    send_gate=send_gate,
                    on_refusal=on_refusal,
                )
        except CodexError as error:
            # _safe_ccmgr_close_reason 只是"redact + 单行 + utf8 定长截断"的通用
            # 工具,名字带 ccmgr 是历史遗留,逻辑跟具体引擎无关,两个 WS 端点
            # 共用不算越界(契约:共用 WS 骨架与脱敏工具)。
            try:
                await websocket.close(code=4410, reason=_safe_ccmgr_close_reason(error))
            except Exception:
                pass
        except WebSocketDisconnect:
            try:
                await websocket.close(code=4410)
            except Exception:
                pass

    @app.websocket("/ssh-term")
    async def ssh_term(websocket: WebSocket) -> None:
        ctx = await _ws_auth(websocket, allow_workspace=True)
        if ctx is None or ctx.operator is None:
            return
        if ctx.workspace_ssh_denied:
            await websocket.close(code=4403)
            return
        host = str(websocket.query_params.get("host") or "").strip()
        if not host:
            await websocket.accept()
            await websocket.send_json({"error": "host query required", "code": "bad_params"})
            await websocket.close(code=4400)
            return
        from awb_node.tools.sshhelper import SshHelperError, bridge_terminal_websocket

        helper = router.ssh_helper
        try:
            # SSH 项目的桥也在这里跑：绑上用户名，ssh helper 的 spawn/退出日志才追得到。
            with bind_log_context(operator=ctx.operator.username):
                await _workspace_stream(websocket, ctx, bridge_terminal_websocket(
                    helper,
                    websocket,
                    ctx.operator,
                    host=host,
                    cwd=str(websocket.query_params.get("cwd") or ""),
                    cols=int(websocket.query_params.get("cols") or 80),
                    rows=int(websocket.query_params.get("rows") or 24),
                ))
        except (SshHelperError, WebSocketDisconnect):
            try:
                await websocket.close(code=4410)
            except Exception:
                pass

    @app.websocket("/ssh-fs")
    async def ssh_fs(websocket: WebSocket) -> None:
        """Live file-tree watch + streaming search for SSH projects.

        The desktop has no SSH credentials of its own — the connection lives on
        the Server — so this multiplexed channel is how remote filesystem
        changes and search hits reach it. The operator comes from the auth
        context, so one operator can never observe another's events.
        """
        ctx = await _ws_auth(websocket, allow_workspace=True)
        if ctx is None or ctx.operator is None:
            return
        if ctx.workspace_ssh_denied:
            await websocket.close(code=4403)
            return
        from awb_node.tools.sshhelper import SshHelperError, bridge_ssh_fs_websocket

        helper = router.ssh_helper
        try:
            with bind_log_context(operator=ctx.operator.username):
                await _workspace_stream(websocket, ctx, bridge_ssh_fs_websocket(helper, websocket, ctx.operator))
        except (SshHelperError, WebSocketDisconnect):
            try:
                await websocket.close(code=4410)
            except Exception:
                pass

    @app.websocket("/term")
    async def term(websocket: WebSocket) -> None:
        ctx = await _ws_auth(websocket, allow_workspace=True)
        if ctx is None or ctx.operator is None:
            return
        workspace = str(websocket.query_params.get("workspace") or "").strip()
        if not workspace:
            await websocket.accept()
            await websocket.send_json({"error": "workspace query required", "code": "bad_params"})
            await websocket.close(code=4400)
            return
        if ctx.actor_id:
            try:
                await asyncio.to_thread(router._workspace_root, ctx, {"workspace": workspace})
            except RpcError:
                await websocket.close(code=4403)
                return
        try:
            await _workspace_stream(websocket, ctx, term_host.bridge_websocket(
                websocket,
                ctx.operator,
                workspace=workspace,
                cols=int(websocket.query_params.get("cols") or 80),
                rows=int(websocket.query_params.get("rows") or 24),
            ))
        except (TermError, WebSocketDisconnect):
            try:
                await websocket.close(code=4410)
            except Exception:
                pass

    def ops(method: str, params: dict[str, Any] | None = None) -> Any:
        try:
            return node_ops.dispatch(method, params)
        except NodeOpsError as e:
            status = 404 if e.code in {"not_found", "unknown_method"} else 400
            return JSONResponse(status_code=status, content={"error": str(e), "code": e.code})

    @app.post("/internal/admin/sessions/{session_id}/stop")
    def stop_session(session_id: str, request: Request, authorization: str | None = Header(default=None)) -> Any:
        _admin_auth(request, authorization)
        return ops("session_stop", {"session_id": session_id})

    @app.post("/internal/admin")
    def internal_admin(payload: RpcBody, request: Request, authorization: str | None = Header(default=None)) -> Any:
        _admin_auth(request, authorization)
        result = ops(payload.method, payload.params)
        return result if isinstance(result, JSONResponse) else {"result": result}

    # ── 账号跨节点迁移的同步通道 ──────────────────────────────────────────
    # 清单、need、文件内容都是流，塞不进 /internal/admin 的一次性 JSON；这里各开一条
    # 流式路由，鉴权仍是节点 admin token。协议见 awb_common/admin/operator_transfer.py。
    # 落位（user_data_commit）与清暂存（user_data_staging_clear）只回 JSON，走 /internal/admin。

    def _transfer_error(error: Exception, user_id: str) -> JSONResponse:
        # 迁移路由不记访问日志；失败原因得在节点日志里留一份，控制面那头未必收得到响应。
        code = getattr(error, "code", "transfer_failed")
        logging.getLogger("awb.node-ops.transfer").warning(
            "transfer failed: user=%s code=%s error=%s", user_id, code, error
        )
        status = 404 if code == "not_found" else 400
        return JSONResponse(status_code=status, content={"error": str(error), "code": code})

    def _transfer_target(user_id: str) -> tuple[Any, Any]:
        return node_ops._transfer(), node_ops._operator({"user_id": user_id})

    @app.get("/internal/admin/transfer/manifest")
    def transfer_manifest(
        request: Request,
        user_id: str = Query(...),
        authorization: str | None = Header(default=None),
    ) -> Any:
        _admin_auth(request, authorization)
        try:
            transfer, operator = _transfer_target(user_id)
            chunks = transfer.manifest_chunks(operator)
        except (NodeOpsError, TransferError) as error:
            return _transfer_error(error, user_id)
        return StreamingResponse(chunks, media_type="application/x-ndjson")

    @app.get("/internal/admin/transfer/log")
    def transfer_log(
        request: Request,
        date: str = Query(...),
        rel: str = Query(...),
        scope: str = Query(default=""),
        user_id: str = Query(default=""),
        authorization: str | None = Header(default=None),
    ) -> Any:
        """日志导出：一次一个文件，流式回传原始字节（不再整批 base64）。"""
        _admin_auth(request, authorization)
        try:
            path, meta = node_ops.log_file_path(
                {"date": date, "rel": rel, "scope": scope, "user_id": user_id}
            )
        except NodeOpsError as error:
            return _transfer_error(error, user_id)
        return FileResponse(path, media_type="application/octet-stream",
                            headers={"X-Log-Bytes": str(meta["bytes"])})

    @app.post("/internal/admin/transfer/plan")
    async def transfer_plan(
        request: Request,
        user_id: str = Query(...),
        authorization: str | None = Header(default=None),
    ) -> Any:
        _admin_auth(request, authorization)
        loop = asyncio.get_running_loop()

        def work() -> Any:
            transfer, operator = _transfer_target(user_id)
            return {"result": transfer.plan(operator, _request_reader(request, loop))}

        try:
            return await asyncio.to_thread(work)
        except (NodeOpsError, TransferError, OSError) as error:
            return _transfer_error(error, user_id)

    @app.get("/internal/admin/transfer/need")
    def transfer_need(
        request: Request,
        user_id: str = Query(...),
        authorization: str | None = Header(default=None),
    ) -> Any:
        _admin_auth(request, authorization)
        try:
            transfer, operator = _transfer_target(user_id)
        except NodeOpsError as error:
            return _transfer_error(error, user_id)
        path = transfer.need_path(operator)
        if not path.is_file():
            return JSONResponse(status_code=404, content={"error": "no transfer plan", "code": "transfer_no_plan"})
        return FileResponse(path, media_type="application/x-ndjson")

    @app.post("/internal/admin/transfer/export")
    async def transfer_export(
        request: Request,
        user_id: str = Query(...),
        rows: bool = Query(default=False),
        authorization: str | None = Header(default=None),
    ) -> Any:
        _admin_auth(request, authorization)
        loop = asyncio.get_running_loop()

        def spool() -> Any:
            # 先把 need 清单整份收完再开始回包：边收边回，控制面那头还在发请求体、
            # 不读响应，双方缓冲区一满就互相卡死。
            spooled = tempfile.SpooledTemporaryFile(max_size=8 * 1024 * 1024)
            shutil.copyfileobj(_request_reader(request, loop), spooled, 1024 * 1024)
            spooled.seek(0)
            return spooled

        try:
            transfer, operator = _transfer_target(user_id)
        except NodeOpsError as error:
            return _transfer_error(error, user_id)
        need = await asyncio.to_thread(spool)

        def chunks() -> Any:
            try:
                yield from transfer.export_chunks(operator, need, rows=rows)
            finally:
                need.close()

        return StreamingResponse(chunks(), media_type="application/octet-stream")

    @app.post("/internal/admin/transfer/stage")
    async def transfer_stage(
        request: Request,
        user_id: str = Query(...),
        authorization: str | None = Header(default=None),
    ) -> Any:
        _admin_auth(request, authorization)
        loop = asyncio.get_running_loop()

        def work() -> Any:
            transfer, operator = _transfer_target(user_id)
            return {"result": transfer.stage(operator, _request_reader(request, loop))}

        try:
            return await asyncio.to_thread(work)
        except (NodeOpsError, TransferError, OSError) as error:
            return _transfer_error(error, user_id)

    return app
