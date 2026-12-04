"""Codex app-server hosting for AWB Server.

Parallel to ``session/ccmgr.py``'s ``CcMgrHost`` but for the OpenAI Codex CLI's
app-server daemon instead of the cc-mgr/Claude Agent SDK daemon:

    Desktop (RpcClient over WebSocket)
      → AWB Server `/codex-app-server` WebSocket bridge
      → codex app-server control socket (one daemon per operator)
      → codex CLI app-server protocol (JSON-RPC; approvals/tools/events are
        all inside the protocol, no canUseTool reverse-RPC like cc-mgr)

This is a *parallel* implementation, not a subclass or shared base with
``CcMgrHost`` — the two engines only share the redaction toolkit
(``awb_node/secret_filter.py``). Do not add engine branches to either host.

Real-lab facts this module is built on (superseding the original plan doc's
guesses — see the handoff report for the full trail):

* ``codex app-server --listen <URL>`` is a native, documented flag supporting
  ``unix://PATH`` (confirmed via ``codex app-server --help`` run against a
  real 0.145.0 binary). So — unlike an earlier draft of this module assumed —
  codex *does* accept a caller-chosen control socket path, exactly like our
  own cc-mgr bundle's ``--socket <path>``. ``socket_path()`` can therefore
  honor the cross-group contract's literal
  ``<personal_root>/state/codex/<operator_id>.sock`` convention directly; no
  deviation needed there.
* ``codex app-server daemon {bootstrap,start,restart,stop,...}`` is a
  *separate* subsystem with local-singleton semantics (one daemon per
  machine, auto-discovered via a fixed path under ``$CODEX_HOME``) — wrong
  fit for a per-operator multi-tenant daemon. This module does not use it;
  it manages the ``--listen unix://PATH`` process directly and keeps a
  foreground ``Popen`` handle, exactly like ``CcMgrHost``.
* The socket this flag binds is a real WebSocket server (HTTP Upgrade +
  RFC 6455 frames), not raw NDJSON-over-bytes — the same flag also accepts
  ``ws://IP:PORT``, so both bindings clearly share one WS server
  implementation inside codex; a bare NDJSON line written straight to the
  unix socket gets no reply (confirmed by direct probe). ``bridge_websocket``
  therefore performs a real inner WS client handshake (via the ``websockets``
  package — already a transitive dependency of ``uvicorn[standard]`` in
  ``server/requirements.txt``, not a new one) instead of forwarding raw
  bytes the way the cc-mgr bridge does.
"""

from __future__ import annotations

from awb_common import json_codec
from awb_common.fs_identity import root_only

import asyncio
import json
import logging
import os
import shutil
import signal
import socket
import subprocess
import threading
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any

from awb_common import daemon_probe, fs_identity
from awb_common.config import Settings
from awb_common.engine import ENGINE_CODEX, codex_auth, subscription_pool
from awb_common.engine import codex_smart_subagent as smart_subagent
from awb_common.engine.gateway_proxy import (
    ensure_codex_proxy_for_operator,
    stop_codex_proxy_for_operator,
)
from awb_common.isolation import (
    IsolationError,
    build_child_env,
    ensure_os_tree,
    operator_identity,
    platform_socket_root,
    spawn_as_operator,
)
from awb_common.logging_setup import daemon_current_log
from awb_common.quota.token import QUOTA_EXCEEDED_CODE
from awb_common.store.types import Operator
from awb_node.session.runtime_scope import ScopedDaemonLeases, TeamRuntimeScope
from awb_node.session.codex_import import copy_imported_rollout, is_codex_import, migrated_thread_id
from awb_node.session.operator_path import resolve_operator_path
from awb_node.session.spawn_locks import OperatorSpawnLocks
from awb_node.session.workdir_guard import WorkdirEscape, check_workdir_frame

if TYPE_CHECKING:
    from starlette.websockets import WebSocket

log = logging.getLogger("awb.codex")

_DAEMON_READY_TIMEOUT_SEC = 15.0
_DAEMON_READY_POLL_SEC = 0.1
_STOP_GRACE_SEC = 5.0
# 探活连不上、但 daemon 进程确认还活着时，最多等它把 socket 恢复过来的预算——
# 见 ensure_daemon 里对 _daemon_process_alive 的调用；与 ccmgr.py 同值。
_STUCK_DAEMON_WAIT_SEC = 10.0
_STUCK_DAEMON_POLL_SEC = 0.3
# 判活的开场白：控制 socket 本身是 WebSocket server，只有真在跑的 daemon 才会回
# ``101``；被 SIGKILL 还没退干净的只会让 connect 成功、随后 EOF（见 daemon_probe）。
# 不带 permessage-deflate：codex 不接受这个扩展，会一声不吭地断开。
_PROBE_HELLO = (
    b"GET / HTTP/1.1\r\n"
    b"Host: localhost\r\n"
    b"Upgrade: websocket\r\n"
    b"Connection: Upgrade\r\n"
    b"Sec-WebSocket-Key: YXdiLWRhZW1vbi1wcm9iZQ==\r\n"
    b"Sec-WebSocket-Version: 13\r\n\r\n"
)

# codex-rs 的 managed_install 硬约束的 standalone 安装路径(契约 §1)。可用
# AWB_CODEX_BIN 可覆盖；裸命令名只允许由节点服务自己的 PATH 解析成绝对路径，
# 解析失败就判不可用，绝不把裸名字留给 operator PATH 再决定执行哪一份。
_DEFAULT_CODEX_BIN = "/opt/awb/codex/packages/standalone/current/codex"
# 沙箱里要 ro-bind 的整棵安装树(不止二进制本身)。2026-09-04 的 P1 实测
# 已确认 G2:linux-x64 产物
# 是静态链接 musl,不需要额外挂动态库,单条 ro-bind 到这里就够,不加会
# FileNotFoundError。
_CODEX_INSTALL_ROOT = "/opt/awb/codex"

# $CODEX_HOME 相对 personal_root 的落点,沿用 Claude 侧 claude_home_dir()
# 同一种相对路径写法(isolation.py:1201)。这里只负责拼路径字符串,不做
# chown / 建目录 / 定权限——那是另一部分(CODEX_HOME 供给 + auth.json 投递)
# 的职责,不在本模块范围内。
#
# 属主/权限模型不要参照跨组契约 §1 的原始设计:P1 实测(同上文档)已经推翻
# 了"$CODEX_HOME 顶层 root:root 0755"的方案——codex 一轮就在顶层写 13 项
# (sqlite / sessions / skills / tmp 等),顶层不可写会导致 codex 直接起不来。
# 目录整体归 operator(0700);auth.json 仍单独 ro-bind 覆盖。**config.toml
# 不再锁**——codex 自己读写它(插件启用、hook 信任、信任项目全在里面),
# 锁了就等于插件永远装不上;provider 锁改走 spawn 时的 ``-c`` session flag
# (见 ``awb_common.engine.codex_auth.provider_config_overrides``)。
_CODEX_HOME_REL = ("home", ".xdt-server", "v1", "codex-home")

# codex ≥0.156 不把 app-server socket 建在 ``--listen unix://PATH`` 指定处：真 socket
# 固定落在 ``/tmp/codex-daemon-<uid>/<hash>``（不认 TMPDIR），PATH 只是指过去的符号
# 链接。沙箱的 /tmp 是私有 tmpfs，所以把节点侧一个目录挂到沙箱内这个固定路径。
#
# 这个目录只给 Server 连（方案 S8）：app-server 会把托管的平台 token 交给任何连上来的
# 连接（``getAuthStatus``），而 agent 与 daemon 同 uid 同沙箱。所以——
# * 目录放在平台侧 ``platform_socket_root/<operator>/codex``，上两级 root 0700：留在
#   operator 树里（整棵 rw 绑进沙箱）的话，agent 能把它改名、换成自己的目录；
# * daemon 绑好 socket 之后目录收归 ``root:root 0700``，沙箱里列不了也连不上，
#   daemon 自己握着监听 fd 不受影响（实测 E12/E13）；重新拉起前再交还 operator；
# * Server 直连这个目录里的真 socket（经节点自己 /tmp 下的短别名，见 control_socket），
#   不经 operator 树里那条 codex 建的符号链接（agent 能把它指向自己的监听）。
_CODEX_DAEMON_SANDBOX_DIR = "/tmp/codex-daemon-{uid}"


def prepare_daemon_dir(host_dir: Path, uid: int, gid: int) -> str:
    """Hand the (platform-side) socket dir to the operator for one spawn; clear
    sockets left by a previous daemon. Returns the sandbox mount point."""
    host_dir.mkdir(parents=True, exist_ok=True)
    for parent in (host_dir.parent, host_dir.parent.parent):
        os.chown(parent, 0, 0)
        parent.chmod(0o700)
    for entry in host_dir.iterdir():
        # 上一个 daemon 的 socket；operator 的 uid 变过（账号重建 / 节点重装）时还归旧 uid 的锁文件——
        # codex 打不开它，报 Permission denied 直接退出。这时没有 daemon 在跑，删掉即可（不 chown：
        # 目录 spawn 期间归 operator，它放进来的硬链接不能被平台改属主）
        if entry.is_socket() or entry.lstat().st_uid != uid:
            entry.unlink()
    os.chown(host_dir, uid, gid)
    host_dir.chmod(0o700)
    return _CODEX_DAEMON_SANDBOX_DIR.format(uid=uid)


def lock_daemon_dir(host_dir: Path) -> None:
    """Take the socket dir back once the daemon listens: only root gets in."""
    os.chown(host_dir, 0, 0)
    host_dir.chmod(0o700)


def daemon_socket(host_dir: Path) -> Path | None:
    """The daemon's real control socket inside ``host_dir`` (None if not bound)."""
    try:
        entries = list(host_dir.iterdir())
    except OSError:
        return None
    for entry in entries:
        if not entry.is_symlink() and entry.is_socket():
            return entry
    return None


def resolve_codex_bin() -> str:
    """Resolve the binary before entering an operator-controlled PATH."""
    configured = os.environ.get("AWB_CODEX_BIN") or _DEFAULT_CODEX_BIN
    path = Path(configured)
    if path.is_absolute():
        return str(path)
    found = shutil.which(configured)
    return str(Path(found).resolve()) if found else ""


def _toml_string(value: str) -> str:
    """TOML basic string 转义(与桌面版 codex-subagent-config 的 tomlString 同规则)。"""
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"') + '"'


def codex_binary_present(bin_path: str | None = None) -> bool:
    """True when the codex binary is reachable (absolute path or PATH lookup)."""
    path = bin_path or resolve_codex_bin()
    return Path(path).is_file() or shutil.which(path) is not None


def codex_home_dir(personal_root: Path | str) -> Path:
    """$CODEX_HOME for an operator personal root."""
    root = Path(personal_root)
    for part in _CODEX_HOME_REL:
        root = root / part
    return root


# ── rollout 文件索引（回收与记账共用） ──────────────────────────────────────
#
# 会话回收每个空闲 thread 都要问「它的 rollout 在哪」；记账扫描（usage_meter）
# 每 10 秒本来就要走一遍同一份 sessions / archived_sessions 目录树。空 thread
# 找不到文件，旧实现每次都把两棵树走一遍，正好落在回收最密集的空会话上。
#
# 这里维护一份 per-home 的文件索引：
# - 记账扫描走完树后把结果登记进来（note_rollout_paths），回收直接查；
# - 回收自己扫过的树也缓存 10 分钟；
# - threadId 命中缓存后直接返回；找不到的负结果同样缓存 10 分钟；
# - 正结果每次用前 stat，文件被归档挪走就重新查。
_ROLLOUT_INDEX_TTL_SEC = 10 * 60.0
_ROLLOUT_MISS_TTL_SEC = 10 * 60.0
_rollout_lock = threading.Lock()
_rollout_index: dict[str, tuple[float, list[Path]]] = {}
_rollout_hits: dict[tuple[str, str], Path] = {}
_rollout_misses: dict[tuple[str, str], float] = {}


def note_rollout_paths(home: Path | str, paths: list[Path]) -> None:
    """登记一次目录扫描的结果（usage_meter 的扫描结果直接给回收复用）。"""
    key = str(home)
    with _rollout_lock:
        _rollout_index[key] = (time.monotonic(), list(paths))


def _scan_rollout_paths(home: Path) -> list[Path]:
    found: list[Path] = []
    for sub in ("sessions", "archived_sessions"):
        top = home / sub
        if not top.is_dir() or top.is_symlink():
            continue
        for dirpath, _dirs, files in os.walk(top, followlinks=False):
            for name in files:
                if name.startswith("rollout-") and name.endswith(".jsonl"):
                    found.append(Path(dirpath) / name)
    return found


def rollout_path_for(home: Path | str, thread_id: str) -> Path | None:
    """``home`` 下这个 thread 的 rollout 文件；找不到的结果缓存 10 分钟。"""
    if not thread_id:
        return None
    key = str(home)
    suffix = f"-{thread_id}.jsonl"
    slot = (key, thread_id)
    now = time.monotonic()
    with _rollout_lock:
        hit = _rollout_hits.get(slot)
        if hit is not None:
            if hit.is_file():
                return hit
            _rollout_hits.pop(slot, None)
        miss_until = _rollout_misses.get(slot)
        if miss_until is not None and now < miss_until:
            return None
        cached = _rollout_index.get(key)
        if cached is not None and now - cached[0] <= _ROLLOUT_INDEX_TTL_SEC:
            paths = cached[1]
        else:
            paths = _scan_rollout_paths(Path(home))
            _rollout_index[key] = (now, paths)
        for path in paths:
            if path.name.startswith("rollout-") and path.name.endswith(suffix):
                _rollout_hits[slot] = path
                _rollout_misses.pop(slot, None)
                return path
        _rollout_misses[slot] = now + _ROLLOUT_MISS_TTL_SEC
        return None


def _reset_rollout_cache_for_tests() -> None:
    with _rollout_lock:
        _rollout_index.clear()
        _rollout_hits.clear()
        _rollout_misses.clear()


def _codex_enabled_override() -> bool:
    raw = os.environ.get("AWB_CODEX_ENABLED")
    if raw is None:
        return True
    return raw.strip().lower() not in ("0", "false", "no", "off")


class CodexError(RuntimeError):
    def __init__(self, message: str, code: str = "codex_error") -> None:
        super().__init__(message)
        self.code = code


#: params 里承载工作目录的字段。**按字段验，不按方法白名单验**——thread/start、
#: thread/resume、thread/fork、turn/start、skills/list 都带其中一部分，按方法列会漏
#: （客户端侧就踩过：只翻了 thread/start，turn/start 照样报同一条天书错误）。协议
#: 以后加方法也不用回来改这里。``skills/list`` 的 ``perCwdExtraUserRoots[].cwd``
#: 由 workdir_guard 的递归找到，这里不用单列；同一项里的 ``extraUserRoots`` 是技能
#: 目录（在 $CODEX_HOME 下，本来就不在工作区里），**故意不列**。
#:
#: codex 只认绝对路径（虚拟路径会让它回
#: ``-32600 AbsolutePathBuf deserialized without a base path``），真实路径由桌面侧的
#: ``resolveAwbWorkspacePath`` 解出来——那边知道 ``awb://`` / ``ssh://`` 各自对应哪个
#: 工作区，也负责给 ``ssh://`` 项目建 scratch 工作区。桥这边只管一件事：**确认它没
#: 越出这个 operator 的工作区根**。桥是 operator 送进来的东西，不验等于让改过的
#: 客户端自己点名 cwd。
_WORKDIR_FIELDS = frozenset({"cwd", "runtimeWorkspaceRoots", "cwds"})


# ── 账号面：桥上行只放行读余量 ─────────────────────────────────────────────
#
# 订阅模式下 daemon 握着平台 token（托管模式），而 app-server 对任何连接都不设防：
# ``getAuthStatus {includeToken}`` 原样交出 token，``account/logout`` 能把全员登出，
# ``account/login/start`` 能换账号，``account/rateLimitResetCredit/consume`` 花的是
# 平台的 credits，``account/read`` 回平台账号的邮箱（实测 E10）。桌面只用得到读余量。
# ``account/`` 整个前缀按白名单放，codex 以后加的账号方法默认就挡住；外加 v1 的
# 认证类方法名（不在 ``account/`` 下）。
_ACCOUNT_METHOD_ALLOW = frozenset({"account/rateLimits/read"})
_LEGACY_AUTH_METHODS = frozenset(
    {"getAuthStatus", "loginApiKey", "loginChatGpt", "cancelLoginChatGpt", "logoutChatGpt"}
)
_TOKEN_REFRESH_METHOD = "account/chatgptAuthTokens/refresh"


def is_blocked_upstream_method(method: Any) -> bool:
    if not isinstance(method, str):
        return False
    if method in _LEGACY_AUTH_METHODS:
        return True
    return method.startswith("account/") and method not in _ACCOUNT_METHOD_ALLOW


# ── 额度闸:上行「新建会话 / 开新一轮」的请求要过 token 额度 ────────────────
#
# 管两个方法,对应 codex 会话模型里两种「从零开始一次真正调用」的入口:
# ``thread/start`` 建一条全新 thread，``turn/start`` 开一轮生成，
# ``thread/compact/start`` 开一轮会产生模型用量的原生压缩。
#
# ``thread/start`` 必须一起管:它是唯一凭空新建 thread 的方法,而 codex 的
# ``thread/archive`` 对「没跑过轮、磁盘上没有 rollout」的 thread 会报
# ``no rollout found`` 直接失败(2026-09 实测),既释放不掉内存,也会在下次
# 发送走 ``thread/resume`` 时永久报 no rollout。只在 ``turn/start`` 拦的话,
# 额度用尽的新任务会先建出这样一个谁也清不掉的空 thread——所以要在建之前拦。
# 与 cc-mgr 的 ``_TOKEN_GATED_METHODS = ("query/start", "query/send")`` 同形:
# Claude 那边 ``query/start`` 就是「建会话」,被拦时不会留下任何东西。
#
# 只管 ``thread/start``,不再多管 ``thread/resume`` / ``thread/fork``:
# resume 只是续既有 thread(不新建,不烧 token);fork 建出的 thread 自带历史
# (rollout 存在,可被 archive 回收),都不产生上面那个空 thread 缺口。
# ``turn/steer``(运行中途插话)是否也该计入额度闸,协议语义还没验证过,
# 故意不猜,留给以后有实测结论再补。
_CODEX_TOKEN_GATED_METHODS = ("thread/start", "turn/start", "thread/compact/start")
_CODEX_PATH_POLICY_METHODS = frozenset({"thread/start", "thread/resume", "thread/fork"})
_CODEX_QUOTA_ERROR_CODE = "codex_quota_exceeded"
# 审批请求一直没人应答时，节点代答拒绝的时限。与 cc-mgr 的 30 分钟一致：桌面没接住
# （断网、窗口关了、用户走开）时两个引擎的卡片寿命相同，这一轮按拒绝收口、会话还能继续。
_CODEX_APPROVAL_TIMEOUT_SEC = 30 * 60
# 节点连 codex 控制 socket 的单帧上限。websockets 默认 1 MiB，而生图完成通知、带图的
# thread/read 动辄几 MB，超限会被 1009 断开；本机 unix socket 不需要这道闸。
_CODEX_WS_MAX_SIZE = 64 * 1024 * 1024
_CODEX_APPROVAL_DENY: dict[str, dict[str, Any]] = {
    "item/commandExecution/requestApproval": {"decision": "decline"},
    "item/fileChange/requestApproval": {"decision": "decline"},
    "item/permissions/requestApproval": {"permissions": {}, "scope": "turn"},
    "mcpServer/elicitation/request": {"action": "decline", "content": None, "_meta": None},
}
# 拒绝帧的 message 前面挂上客户端认得的 marker。桌面侧的额度识别 / 剥壳显示 /
# 收掉半成品会话都是按这个字面量做的(见 makerSendTransaction.ts 与
# agent-input-coordinator.ts),两个引擎共用同一条链路——这里给出同一个码,
# 不让 Codex 的额度拒发在桌面上退化成内部报错串。
_CODEX_QUOTA_MESSAGE_PREFIX = f"[{QUOTA_EXCEEDED_CODE}] "


# ── 拒答检测:codex 协议里没有 Claude 那种独立分类器结构 ──────────────────
#
# Claude 的 ccmgr.scan_refusals() 认的是 Anthropic 分类器产出的
# ``message.stop_details == {"type": "refusal", ...}``。codex 没有这一层:模型
# 自己说的拒答就是一条普通 agentMessage,协议不做标记,这里也不做文本关键词
# 匹配(会跟正常聊天内容混淆)。只认 OpenAI 安全策略在 app-server v2 协议里的
# 结构化落点(对照 codex rust-v0.158.0):
#
# - ``turn/completed`` 且 ``turn.status == "failed"``,``turn.error.codexErrorInfo``
#   是 ``cyberPolicy`` / ``misalignmentPolicyViolation``(``v2/shared.rs`` 的
#   ``CodexErrorInfo``,schema 承诺的稳定契约)。
# - 生物安全拒答:core 里是 ``BioPolicy``,但 v2 把它压成了 ``other``
#   (``v2/shared.rs`` 的 From 实现),没有结构化信号可用,只能在 ``other`` 里
#   再认 codex-api 的报错文案(``sse/responses.rs`` 对 ``bio_policy`` 的兜底文案,
#   上游服务端给的 message 也是这句)。codex 改了措辞这里会漏,单测钉住了文案。
# - ``model/rerouted`` 且 ``reason == "highRiskCyberActivity"``:账号被标记为
#   高风险网络安全行为,这一轮被改发到备用模型、照常完成。订阅模式下全员共用
#   一个 ChatGPT 账号,这条是账号级风险,同样记一笔。
_CODEX_REFUSAL_ERROR_INFOS = frozenset({"cyberPolicy", "misalignmentPolicyViolation"})
_CODEX_BIO_POLICY_CATEGORY = "bioPolicy"
_CODEX_BIO_POLICY_MARK = "flagged for possible biological risk"
_CODEX_REROUTE_REASONS = frozenset({"highRiskCyberActivity"})


def inject_operator_path_policy(frame: dict[str, Any], path: str) -> bool:
    """Pin PATH for Codex thread create/resume/fork config overrides."""
    if frame.get("method") not in _CODEX_PATH_POLICY_METHODS:
        return False
    params = frame.get("params")
    if not isinstance(params, dict):
        return False
    config = params.get("config")
    config = dict(config) if isinstance(config, dict) else {}
    policy = config.get("shell_environment_policy")
    policy = dict(policy) if isinstance(policy, dict) else {}
    set_env = policy.get("set")
    set_env = dict(set_env) if isinstance(set_env, dict) else {}
    set_env["PATH"] = path
    policy["set"] = set_env
    config["shell_environment_policy"] = policy
    params["config"] = config
    return True


def scan_codex_refusal(text: str) -> dict[str, str] | None:
    """从下行的一帧 codex app-server JSON-RPC 消息里识别结构化拒答信号。

    codex 的控制 socket 是真 WebSocket(见模块 docstring),``async for raw in
    inner`` 拿到的每个文本帧就是一条完整 JSON-RPC 消息,不像 cc-mgr 那样需要
    先按 NDJSON 换行切块——所以这里一帧只可能对应至多一个 hit,不需要像
    ``ccmgr.scan_refusals`` 那样返回 list。
    """
    try:
        frame = json_codec.loads(text)
    except (ValueError, TypeError):
        return None
    return scan_codex_refusal_frame(frame)


def scan_codex_refusal_frame(frame: Any) -> dict[str, str] | None:
    """已解析帧版本：桥每帧只解析一次，这里不再重复解析。"""
    if not isinstance(frame, dict):
        return None
    params = frame.get("params")
    if not isinstance(params, dict):
        return None
    method = frame.get("method")
    if method == "model/rerouted":
        reason = params.get("reason")
        if not isinstance(reason, str) or reason not in _CODEX_REROUTE_REASONS:
            return None
        from_model = str(params.get("fromModel") or "")
        return {
            "session_id": str(params.get("threadId") or ""),
            "category": reason,
            "explanation": f"rerouted {from_model} -> {params.get('toModel') or ''}",
            "model": from_model,
        }
    if method != "turn/completed":
        return None
    turn = params.get("turn")
    if not isinstance(turn, dict) or turn.get("status") != "failed":
        return None
    error = turn.get("error")
    if not isinstance(error, dict):
        return None
    # 带参数的变体在 wire 上是单键对象(不可哈希),只有字符串变体才可能是拒答。
    info = error.get("codexErrorInfo")
    if not isinstance(info, str):
        return None
    message = str(error.get("message") or "")
    if info in _CODEX_REFUSAL_ERROR_INFOS:
        category = info
    elif info == "other" and _CODEX_BIO_POLICY_MARK in message:
        category = _CODEX_BIO_POLICY_CATEGORY
    else:
        return None
    return {
        "session_id": str(params.get("threadId") or ""),
        "category": category,
        "explanation": str(error.get("additionalDetails") or message),
        # codex 的 turn/completed 通知不带 model 字段(usage 也是走单独的
        # thread/tokenUsage/updated 通知)——协议里确实没有,如实留空,不
        # 硬凑一个假值。
        "model": "",
    }


def _is_unix_socket_available() -> bool:
    return hasattr(os, "uname") or os.name == "posix"


#: 桌面经桥开轮 / 接回 thread 的请求：记下这条桥管着哪些 thread（额度叫停时往这里推错误）。
_CODEX_TAP_METHODS = frozenset({"thread/resume", "turn/start", "turn/steer"})


@dataclass(eq=False)
class _BridgeTap:
    loop: asyncio.AbstractEventLoop
    send: Callable[[str], Awaitable[None]]
    threads: set[str] = field(default_factory=set)


class CodexHost:
    """Manage per-operator codex app-server daemon processes + WebSocket bridges."""

    def __init__(self, settings: Settings) -> None:
        self._settings = settings
        self._procs: dict[str, subprocess.Popen] = {}
        self._op_refs: dict[str, Operator] = {}
        self._scopes: dict[str, tuple[Operator, TeamRuntimeScope]] = {}
        self._scope_mounts: dict[str, tuple] = {}
        self.scoped_leases = ScopedDaemonLeases()
        self._lock = threading.Lock()
        # 同 ccmgr:按 operator 串行化 ensure_daemon 查活+起的流程,避免两条
        # 并发 WS 都判定"未运行"而各自 spawn 一个,第二个 unlink() 偷走第一个
        # 绑定的 socket 路径。
        self._spawn_locks = OperatorSpawnLocks()
        self.update_gate: Callable[[], bool] | None = None
        self.on_usage_directory_ready: Callable[[Operator, Path], None] | None = None
        self.on_scoped_usage_closed: Callable[[Operator, Path], None] | None = None
        # 订阅模式下最近一次交给各 operator daemon 的 access token：daemon 回头说它
        # 401 了，平台就知道「坏的是哪一张」，文件里已经换过就不必再续一次。
        self._issued_tokens: dict[str, str] = {}
        self._node_tmp = Path("/tmp")
        # 每个 operator 当前接着的桌面桥：额度叫停时往开过这个 thread 的桥推错误。
        self._taps: dict[str, list[_BridgeTap]] = {}
        self._taps_lock = threading.Lock()

    # ------------------------------------------------------------------ #
    # Config / capability
    # ------------------------------------------------------------------ #

    @property
    def enabled(self) -> bool:
        if not _codex_enabled_override():
            return False
        if not _is_unix_socket_available():
            return False
        return codex_binary_present(self._bin_path)

    @property
    def _bin_path(self) -> str:
        return resolve_codex_bin()

    def socket_path(self, operator_id: str, op: Operator | None = None) -> Path:
        """The ``--listen unix://PATH`` argument (also how stale daemons are matched
        by command line). codex ≥0.156 only drops a symlink here, inside the
        operator's tree — never connect through it; use ``control_socket``.
        """
        if operator_id in self._scopes:
            return Path("/tmp") / f"{operator_id}.sock"
        if op is not None and op.home_dir:
            return Path(op.home_dir).parent / "state" / "codex" / f"{operator_id}.sock"
        return self._settings.data_dir / "codex" / f"{operator_id}.sock"

    def daemon_dir(self, operator_id: str) -> Path:
        """Platform-side dir the daemon binds its real socket in (see ``prepare_daemon_dir``)."""
        if operator_id in self._scopes:
            op, scope = self._scopes[operator_id]
            return scope.socket_dir(self._settings, op, "codex")
        return platform_socket_root(self._settings.data_dir, operator_id) / "codex"

    @root_only

    def control_socket(self, operator_id: str) -> Path | None:
        """The daemon's real socket, addressed through a short node-side alias:
        ``daemon_dir`` + codex's 64-char socket name overflows ``sun_path`` (108
        bytes). The alias lives in the node's own ``/tmp`` (root's; sandboxes get a
        private tmpfs there), so no operator can touch it."""
        alias = self._node_tmp / f"awb-codex-{operator_id}"
        target = self.daemon_dir(operator_id)
        try:
            if not (alias.is_symlink() and Path(os.readlink(alias)) == target):
                if alias.is_symlink() or alias.is_file():
                    alias.unlink()
                elif alias.exists():
                    shutil.rmtree(alias)
                alias.symlink_to(target, target_is_directory=True)
        except OSError:
            return None
        found = daemon_socket(alias)
        return alias / found.name if found is not None else None

    def log_path(self, operator_id: str, op: Operator | None = None) -> Path:
        """Subsystem-named log (``codex.log``) — see ``CcMgrHost.log_path``.

        旧版按 ``<operator_id>.log`` 落盘,只有归档用子系统名;现在当前文件也叫
        ``codex.log``,归档主干 ``codex-<日期>.log`` 就跟它同一主干了。退化路径
        (没有 ``Operator`` 行)仍带 id:那个共享目录里不止一个 operator。
        """
        if op is not None and op.home_dir:
            return daemon_current_log(Path(op.home_dir).parent / "state", "codex")
        return self._settings.data_dir / "codex-logs" / f"codex-{operator_id}.log"

    # ------------------------------------------------------------------ #
    # Daemon lifecycle
    # ------------------------------------------------------------------ #

    def _daemon_socket_alive(self, sock: Path) -> bool:
        """True when this operator's codex daemon answers on its control socket.

        必须用 socket 判活,不能查进程表:Server 重启后 ``_procs`` 是空的,
        用进程表判活会把活着的 daemon 误判成"未运行"进而 SIGTERM 掉——
        ccmgr.py 的教训原样适用（同一个 ``daemon_probe.unix_socket_alive``）。

        重试几次才判死:daemon 事件循环恰好在忙(比如正处理另一条会话的
        kill/腾位)时,单次 0.4s 探测偶然超时会被判"没在跑",牵连 SIGTERM 掉
        整个 operator 的共享 daemon——把这条探测触发者自己的会话也一并杀掉。
        """
        return daemon_probe.unix_socket_alive(sock, hello=_PROBE_HELLO)

    def _daemon_running(self, operator_id: str, op: Operator | None = None) -> bool:
        sock = self.control_socket(operator_id)
        return sock is not None and self._daemon_socket_alive(sock)

    def _apply_smart_routing(
        self,
        cmd: list[str],
        ro_bind_pairs: list[tuple[str, str]],
        *,
        operator_id: str,
        op: Operator,
        gid: int,
        trusted_path: Path | None = None,
    ) -> tuple[list[str], list[tuple[str, str]]]:
        """开关打开时给 daemon 挂上扩展 Subagent 目录;否则清掉旧目录。

        返回 (cmd, ro_bind_pairs)。任何一步失败都**不阻断 daemon 启动** —— 智能调配
        是增强能力,拿不到目录就退回 Codex 原生 Sol/Terra 调配,不能反过来让会话起不来
        (与桌面版"目录不可用则保留原生路由"同一降级口径)。
        """
        try:
            with fs_identity.as_operator(op.unix_uid, op.unix_gid):
                enabled = smart_subagent.read_smart_routing_enabled(op.personal_root)
            if not enabled:
                if trusted_path is None:
                    smart_subagent.remove_smart_catalog(operator_id)
                else:
                    trusted_path.unlink(missing_ok=True)
                return cmd, ro_bind_pairs
            from awb_common.engine import ENGINE_CODEX
            from awb_common.engine import models as modelsmod

            catalog = smart_subagent.prepare_smart_catalog(
                binary_path=self._bin_path,
                operator_id=operator_id,
                personal_root=op.personal_root,
                available_models=self._mode_models(op),
                subscription_mode=self._is_subscription_mode(),
                gid=gid,
                allowed=modelsmod.allowed_model_ids(op, ENGINE_CODEX),
                **({"trusted_path": trusted_path} if trusted_path is not None else {}),
            )
            if catalog is None:
                return cmd, ro_bind_pairs
            sandbox_path, hint = catalog
            if trusted_path is None:
                host_path = smart_subagent.smart_catalog_host_path(operator_id)
                ro_bind_pairs = [*ro_bind_pairs, (str(host_path), sandbox_path)]
            cmd = [
                *cmd,
                "-c",
                f"model_catalog_json={_toml_string(sandbox_path)}",
                "-c",
                "features.multi_agent_v2.expose_spawn_agent_model_overrides=true",
                "-c",
                f"features.multi_agent_v2.multi_agent_mode_hint_text={_toml_string(hint)}",
            ]
            log.info(
                "codex smart subagent routing enabled operator=%s catalog=%s",
                operator_id, sandbox_path,
            )
            return cmd, ro_bind_pairs
        except Exception as e:  # noqa: BLE001 — 增强能力,绝不阻断 daemon 启动
            log.warning(
                "codex smart subagent routing skipped: %s",
                e,
                extra={"operator": operator_id},
            )
            return cmd, ro_bind_pairs

    def _is_subscription_mode(self) -> bool:
        from awb_common.engine import ENGINE_CODEX, engine_auth

        return engine_auth.get_mode(ENGINE_CODEX) == engine_auth.MODE_SUBSCRIPTION

    def _provider_pin_args(self, gateway_url: str | None) -> list[str]:
        """``-c key=value`` 参数，把出口 provider 钉在 session flag 层。

        单独抽成方法是为了能被单测直接调：它在 ``_spawn_daemon`` 深处，而那条路径
        依赖 POSIX 的 ``pwd`` 模块（Windows 上跑不了），于是整条 spawn 在单测里是
        盲区。provider 锁又是 fail-closed 的东西——参数没拼上去，daemon 就按
        operator 可写的 config.toml 走，闸门等于不存在，所以它必须有个能验的入口。
        """
        from awb_common.engine import ENGINE_CODEX, engine_auth

        pinned = codex_auth.provider_config_overrides(
            mode=engine_auth.get_mode(ENGINE_CODEX), gateway_base_url=gateway_url
        )
        args: list[str] = []
        for key, value in pinned:
            args += ["-c", f"{key}={_toml_string(value)}"]
        return args

    def _mode_models(self, op: Operator) -> list[dict[str, Any]]:
        """当前模式下 codex 可用的模型目录(网关=网关目录,订阅=订阅目录)。

        按 op 传 operator——不传的话 `list_models` 会跳过模型分组过滤,把全量目录
        当候选来源,让智能调配绕开管理员配的模型分组白名单。

        读不到时返回空表,``select_smart_subagent_candidates`` 会用 bundled 目录兜底。
        """
        try:
            from awb_common.engine import models as modelsmod

            payload = modelsmod.list_models(engine="codex", operator=op)
        except Exception as e:  # noqa: BLE001 — 目录只是候选来源,读不到不阻断
            log.warning("codex model catalog unavailable for smart routing: %s", e)
            return []
        models = payload.get("models") if isinstance(payload, dict) else None
        return [m for m in models if isinstance(m, dict)] if isinstance(models, list) else []

    def _build_daemon_env(self, op: Operator | None, op_id: str, *, home: Path | None = None) -> dict[str, str]:
        """Allowlisted env for a codex daemon (never the full server env).

        CODEX_HOME / XDT_CODEX_API_KEY 由 ``build_child_env`` 的
        ``engine="codex"`` 独立分支(isolation.py)算好并注入——那条分支不依赖
        ``settings.isolation_env_allowlist``,也不会走 Claude 专属的
        ANTHROPIC_* 网关覆盖 / ``CLAUDE_CODE_OAUTH_TOKEN``(契约 §2)。这里
        不需要再自己算一份 extra 兜底。
        """
        home = home or (Path(op.home_dir) if (op and op.home_dir) else self._settings.data_dir / "codex" / "home-fallback")
        env = build_child_env(
            self._settings,
            unix_user=(op.unix_user if op else self._settings.isolation_user_prefix + "op"),
            home_dir=home,
            engine="codex",
        )
        if op is not None:
            env["PATH"] = resolve_operator_path(self._settings, op, engine="codex")
        return env

    @root_only

    def ensure_daemon(self, operator: Operator | str, *, scope: TeamRuntimeScope | None = None) -> Path:
        """Idempotently start the operator's codex daemon; return socket path.

        Accepts either an ``Operator`` (product path) or a bare operator id
        string (status/legacy path) — same contract as
        ``CcMgrHost.ensure_daemon``.
        """
        if isinstance(operator, str):
            op_id = operator
            op: Operator | None = None
        else:
            op_id = operator.id
            op = operator
        if not self.enabled:
            raise CodexError(
                "codex hosting disabled (binary missing or unix sockets unavailable)",
                "codex_disabled",
            )
        if scope is not None:
            if op is None:
                raise CodexError("Team runtime requires an operator", "codex_operator_required")
            op_id = scope.key
        # 串行化查活+起,避免两条并发 WS 都判定"未运行"而各自 spawn 一个。
        with self._spawn_locks.lock(op_id):
            if scope is not None:
                with self._lock:
                    self._scopes[op_id] = (op, scope)
            if self.update_gate is not None and self.update_gate():
                raise CodexError("Codex is updating", "engine_updating")
            sock = self.socket_path(op_id, op)
            compatible = True
            if scope is not None:
                scope.prepare(op)
                with fs_identity.as_operator(op.unix_uid, op.unix_gid):
                    enabled = smart_subagent.read_smart_routing_enabled(op.personal_root)
                mount_identity = (scope.mount_key(), self._is_subscription_mode(), enabled, op.model_group_id)
                compatible = self._scope_mounts.get(op_id) == mount_identity
            control = self.control_socket(op_id) if compatible else None
            if compatible and self._daemon_running(op_id, op):
                self._watch_usage(op, scope)
                return control

            # socket 探测(含它自己的重试)都没连上,不代表 daemon 真死了——它的
            # 事件循环可能只是正忙(比如正在处理另一条会话的 kill/腾位)。误判
            # "没在跑"就会 SIGTERM 掉整个 operator 共享的 daemon,牵连杀掉所有
            # 其它活着的会话,包括触发这次探测的那一个。先看进程还在不在,
            # 还在就按更宽的预算等 socket 恢复,而不是直接杀掉重建。
            if control is not None and self._daemon_process_alive(op_id, sock):
                settled, waited_s = daemon_probe.wait_for_socket_alive(
                    control,
                    hello=_PROBE_HELLO,
                    process_alive=lambda: self._daemon_process_alive(op_id, sock),
                    budget_s=_STUCK_DAEMON_WAIT_SEC,
                    poll_interval_s=_STUCK_DAEMON_POLL_SEC,
                )
                if settled:
                    self._watch_usage(op, scope)
                    return control
                log.warning(
                    "codex daemon socket unreachable after %.1fs (operator=%s); restarting",
                    waited_s, op_id,
                )

            self.stop_daemon(op_id)
            if compatible:
                self._kill_stale_daemons(op_id, sock)
            else:
                self._kill_stale_daemons(op_id, sock, sig=signal.SIGKILL)
            ready = self._spawn_daemon(op_id, op, sock)
            if scope is not None:
                self._scope_mounts[op_id] = mount_identity
            self._watch_usage(op, scope)
            return ready

    def _watch_usage(self, op: Operator | None, scope: TeamRuntimeScope | None = None) -> None:
        if op is not None and self.on_usage_directory_ready is not None:
            self.on_usage_directory_ready(op, codex_home_dir(scope.root if scope else op.personal_root))

    def _stale_daemon_pattern(self, sock: Path) -> str:
        """按命令行匹配这个 operator 的 codex daemon——``_kill_stale_daemons``
        与 ``_daemon_process_alive`` 共用同一个模式串，判定口径不会漂。
        """
        return f"app-server --listen unix://{sock}"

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

    def _spawn_daemon(self, operator_id: str, op: Operator | None, sock: Path) -> Path:
        """Spawn ``codex app-server --listen unix://<sock>`` and wait for the
        socket to accept connections.

        Called with the operator's spawn lock held (from ``ensure_daemon``) so two
        concurrent WS bridges can never spawn two daemons on the same path.

        Unlike an earlier draft of this module, this is a normal foreground
        process — codex's own ``daemon bootstrap/start`` subcommands are a
        separate, machine-singleton subsystem we deliberately don't use (see
        module docstring), so there's no self-daemonizing/double-fork step
        and no risk from bwrap's ``--unshare-pid`` tearing down a detached
        grandchild. The lifecycle here mirrors ``CcMgrHost._spawn_daemon``
        almost exactly.
        """
        if op is None:
            raise CodexError("operator is required for sandboxed codex daemon", "codex_operator_required")
        scoped = self._scopes.get(operator_id)
        scope = scoped[1] if scoped else None
        sock_dir = sock.parent
        sock_dir.mkdir(parents=True, exist_ok=True)
        if op.unix_user and scope is None:
            import pwd  # noqa: PLC0415

            try:
                entry = pwd.getpwnam(op.unix_user)
                os.chown(sock_dir, entry.pw_uid, entry.pw_gid)
                sock_dir.chmod(0o700)
            except (KeyError, PermissionError, OSError):
                pass
        # Stale socket (or dangling codex ≥0.156 symlink) from a previous daemon.
        try:
            if scope is None and (sock.exists() or sock.is_symlink()):
                sock.unlink()
        except OSError:
            pass
        # --ws-auth/--ws-token-file 不加:codex --help 把它们标为"非 loopback
        # listener 用"(给 ws://IP:PORT 这种网络暴露的绑定用的)。unix socket 的门是
        # 文件系统权限:就绪后 socket 目录收归 root(见 prepare_daemon_dir 上方注释)。
        cmd = [self._bin_path, "app-server", "--listen", f"unix://{sock}"]
        log_file = self.log_path(operator_id, None if scope else op)
        log_file.parent.mkdir(parents=True, exist_ok=True)
        log_handle = log_file.open("a", encoding="utf-8")
        log.info("spawning codex daemon operator=%s socket=%s", operator_id, sock)

        if scope is None:
            ensure_os_tree(op, self._settings)
            child_env = self._build_daemon_env(op, operator_id)
        else:
            scope.user_settings.apply_codex(scope.home, op, scope.disabled_paths)
            child_env = self._build_daemon_env(op, op.id, home=scope.home)

        # 订阅模式：daemon 起来后经 JSON-RPC 拿平台 token（托管模式，见 codex_auth），
        # 不落 operator 能碰的盘、不进 env。先取到手再 spawn——没有身份就不起（fail closed）。
        login: dict[str, Any] | None = None
        if self._is_subscription_mode():
            try:
                login = codex_auth.current_login(subscription_pool.account_for(ENGINE_CODEX, op.id))
            except codex_auth.CodexAuthError as e:
                log_handle.close()
                raise CodexError(e.message, e.code) from e

        ident = operator_identity(op, self._settings)
        daemon_dir = self.daemon_dir(operator_id)
        try:
            sandbox_daemon_dir = prepare_daemon_dir(daemon_dir, ident.unix_uid, ident.unix_gid)
        except OSError as e:
            log_handle.close()
            raise CodexError(f"codex daemon socket dir setup failed: {e}", "codex_spawn_failed") from e
        gateway_url = None
        proxy = ensure_codex_proxy_for_operator(op.id)
        if proxy is not None:
            gateway_url = proxy.listen_url

        # provider 锁：把出口钉在 session flag 层（见 codex_auth.provider_config_overrides）。
        # 这一层在 config.toml 的 user 层之上、且能穿过 config/batchWrite 重载，operator
        # 改自己的 config.toml 带不走这家 daemon。放在这里而不是 config.toml 里，同时换来
        # 插件可装：codex 的插件启用与 hook 信任只能写 config.toml。
        cmd += self._provider_pin_args(gateway_url)

        # 「Codex 智能调配」：开关打开时把扩展目录交给 codex，让它能在原生 Sol/Terra
        # 之外挑选子代理模型。目录同样是平台侧 root-owned + ro-bind（放进 operator 可写区
        # 就能被改，绕过模型分组白名单）；开关本身是 operator 自己的 state 文件，只含
        # 一个布尔，改它不能扩大可用模型范围。关掉/无候选时清掉旧目录，避免 codex 继续
        # 读上一版。
        catalog_options = {"trusted_path": scope.root / smart_subagent.SMART_CATALOG_FILE} if scope else {}
        cmd, ro_bind_pairs = self._apply_smart_routing(
            cmd, list(scope.user_assets) if scope else [], operator_id=operator_id, op=op,
            gid=ident.unix_gid, **catalog_options
        )
        spawn_options = {}
        if scope is not None:
            spawn_options = dict(scoped_root=scope.root, scoped_socket_root=daemon_dir,
                                 scoped_memory_bind=scope.memory_bind,
                                 scoped_chat_dir=scope.chat_dir,
                                 scoped_team_git_objects=scope.git_objects)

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
                extra_ro_binds=[_CODEX_INSTALL_ROOT, str(self._settings.data_dir / "engine-runtimes")],
                extra_ro_bind_pairs=ro_bind_pairs,
                extra_tmp_bind_pairs=[(str(daemon_dir), sandbox_daemon_dir)],
                **spawn_options,
            )
        except Exception as e:
            log_handle.close()
            if isinstance(e, CodexError):
                raise
            raise CodexError(f"failed to spawn codex daemon: {e}", "codex_spawn_failed") from e

        with self._lock:
            self._procs[operator_id] = proc
            self._op_refs[operator_id] = op

        deadline = time.time() + _DAEMON_READY_TIMEOUT_SEC
        while time.time() < deadline:
            if proc.poll() is not None:
                tail = self._tail_log(operator_id, op, 20)
                with self._lock:
                    self._procs.pop(operator_id, None)
                raise CodexError(
                    f"codex daemon exited early (exit={proc.returncode}); log tail:\n{tail}",
                    "codex_exited",
                )
            control = self.control_socket(operator_id)
            if control is not None and self._daemon_socket_alive(control):
                try:
                    lock_daemon_dir(daemon_dir)
                    if login is not None:
                        self._hosted_login(operator_id, control, login)
                except (OSError, CodexError) as e:
                    self.stop_daemon(operator_id)
                    if isinstance(e, CodexError):
                        raise
                    raise CodexError(f"codex daemon socket dir lock failed: {e}", "codex_spawn_failed") from e
                log.info("codex daemon ready operator=%s", operator_id)
                return control
            time.sleep(_DAEMON_READY_POLL_SEC)

        tail = self._tail_log(operator_id, op, 20)
        self.stop_daemon(operator_id)
        raise CodexError(
            f"codex daemon did not become ready in {_DAEMON_READY_TIMEOUT_SEC}s; log tail:\n{tail}",
            "codex_timeout",
        )

    def _hosted_login(self, operator_id: str, control: Path, login: dict[str, Any]) -> None:
        """Hand the platform token to a fresh daemon (``chatgptAuthTokens``).

        Login is process-wide (实测 E9), so one connection right after spawn covers
        every later bridge. Failing here fails the spawn: a subscription daemon
        without an identity must not be handed out."""
        from websockets.sync.client import unix_connect

        deadline = time.monotonic() + 10.0
        try:
            with unix_connect(
                str(control), uri="ws://localhost/", compression=None, ping_interval=None,
                max_size=_CODEX_WS_MAX_SIZE,
                open_timeout=5.0, close_timeout=1.0,
            ) as ws:
                # chatgptAuthTokens 属于实验接口，连接要在 initialize 时声明 experimentalApi。
                self._ws_rpc(
                    ws, 1, "initialize",
                    {"clientInfo": {"name": "awb-node", "version": "1"}, "capabilities": {"experimentalApi": True}},
                    deadline,
                )
                self._ws_rpc(
                    ws, 2, "account/login/start",
                    {"type": "chatgptAuthTokens", **codex_auth.hosted_tokens(login)}, deadline,
                )
            self._issued_tokens[operator_id] = login["accessToken"]
        except CodexError as e:
            raise CodexError(f"codex subscription login failed: {e}", "codex_subscription_login_failed") from e
        except Exception as e:  # noqa: BLE001
            raise CodexError(f"codex subscription login failed: {e}", "codex_subscription_login_failed") from e

    def _refreshed_tokens(self, operator_id: str) -> dict[str, Any]:
        """Answer a daemon's ``account/chatgptAuthTokens/refresh`` (it got a 401)."""
        if not self._is_subscription_mode():
            raise CodexError("codex is not in subscription mode", "codex_not_subscription")
        # 用户刚被挪到别的号时，旧 token 不是新号的，refresh 直接给新号的 token——
        # daemon 拿去就换了号。
        login = codex_auth.refresh(
            stale_access_token=self._issued_tokens.get(operator_id),
            account=subscription_pool.account_for(ENGINE_CODEX, self._scopes[operator_id][0].id
                                                  if operator_id in self._scopes else operator_id),
        )
        if login is None:
            raise CodexError("平台 Codex 订阅登录续期失败，请管理员在节点上重新 codex login", "codex_refresh_failed")
        self._issued_tokens[operator_id] = login["accessToken"]
        return codex_auth.hosted_tokens(login)

    def _tail_log(self, operator_id: str, op: Operator | None, lines: int = 20) -> str:
        p = self.log_path(operator_id, None if operator_id in self._scopes else op)
        try:
            if not p.is_file():
                return "(no log)"
            with p.open("r", encoding="utf-8", errors="replace") as f:
                return "".join(f.readlines()[-lines:]).strip()[:2000]
        except OSError:
            return "(log unreadable)"

    @root_only

    def stop_daemon(self, operator_id: str) -> bool:
        with self._lock:
            proc = self._procs.pop(operator_id, None)
            op = self._op_refs.pop(operator_id, None)
        if proc is None:
            return False
        log.info("stopping codex daemon operator=%s", operator_id)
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
            if operator_id not in self._scopes:
                self.socket_path(operator_id, op).unlink()
        except OSError:
            pass
        # daemon 起来时 spawn 路径给这个 operator 建了一份出口 proxy(见
        # _spawn_daemon 的 ensure_codex_proxy_for_operator)。收在这里而不是各个
        # 调用方:stop_all、就绪超时兜底、凭证轮换重启三条路径都落到本函数,
        # 只在账号停用那一处加调用会漏掉后两条,proxy 会一直挂着。
        payer_id = op.id if op is not None else operator_id
        with self._lock:
            still_running = any(key != operator_id and ref.id == payer_id and key in self._procs
                                for key, ref in self._op_refs.items()) or any(
                key != operator_id and ref.id == payer_id for key, (ref, _) in self._scopes.items()
            )
        if not still_running:
            stop_codex_proxy_for_operator(payer_id)
        scoped = self._scopes.get(operator_id)
        if scoped is not None and self.on_scoped_usage_closed is not None:
            owner, scope = scoped
            self.on_scoped_usage_closed(owner, codex_home_dir(scope.root))
        return True

    @root_only
    def stop_scoped_daemon(self, key: str) -> None:
        with self._spawn_locks.lock(key):
            self.stop_daemon(key)
            (self._node_tmp / f"awb-codex-{key}").unlink(missing_ok=True)
            self._issued_tokens.pop(key, None)
            with self._lock:
                self._scopes.pop(key, None)
                self._scope_mounts.pop(key, None)

    def _kill_stale_daemons(self, operator_id: str, sock: Path, *, sig: signal.Signals = signal.SIGTERM) -> None:
        """Kill codex daemons still listening on this operator's socket path.

        Daemons that survive a Server restart (``_procs`` is empty then) can
        keep their unlinked socket inode bound. Match by the exact command
        line (the socket path is a literal ``--listen unix://PATH`` argument,
        unlike an earlier draft where it lived only in an env var and
        couldn't be matched this way) and signal them; the Server runs as
        root so it can signal processes inside any operator's bwrap tree.

        Same pattern as ``_daemon_process_alive`` (``_stale_daemon_pattern``) —
        one match criterion for both "is it still alive" and "go kill it".
        """
        for pid in daemon_probe.pgrep_pids(self._stale_daemon_pattern(sock)):
            if pid == os.getpid():
                continue
            try:
                os.kill(pid, sig)
                log.info("killed stale codex daemon operator=%s pid=%s signal=%s", operator_id, pid, sig)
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
        """这个用户被挪到了别的订阅账号：把新号的 token 交给活着的 daemon。

        登录是进程级的（``_hosted_login``），再登一次就换了号，不用重起、不打断别的
        thread。交不进去就停掉 daemon（节点重启后接回的不在 ``_procs`` 里，按命令行
        找），下次连上来按新号起。没在跑就什么都不用做。
        """
        changed = False
        for key in self.daemon_keys_for(op.id):
            with self._spawn_locks.lock(key):
                if key != op.id and key not in self._scopes:
                    continue
                control = self.control_socket(key)
                if control is None or not self._daemon_running(key, op):
                    continue
                try:
                    login = codex_auth.current_login(subscription_pool.account_for(ENGINE_CODEX, op.id))
                    self._hosted_login(key, control, login)
                except (CodexError, codex_auth.CodexAuthError) as e:
                    log.warning("codex account switch failed, restarting daemon operator=%s: %s", op.id, e)
                    if not self.stop_daemon(key):
                        self._kill_stale_daemons(key, self.socket_path(key, op))
                changed = True
        return changed

    def stop_for_update(self, operators: list[Operator]) -> int:
        # 同 ccmgr:拿齐所有 operator 的锁,等在途 spawn 落定再停。
        with self._spawn_locks.all([op.id for op in operators] + list(self._procs) + list(self._scopes)):
            stopped = self.stop_all()
            for op in operators:
                if self._daemon_running(op.id, op):
                    self._kill_stale_daemons(op.id, self.socket_path(op.id, op))
                    stopped += 1
            deadline = time.monotonic() + _STOP_GRACE_SEC
            while time.monotonic() < deadline:
                if not any(self._daemon_running(op.id, op) for op in operators):
                    break
                time.sleep(0.1)
            for op in operators:
                if self._daemon_running(op.id, op):
                    self._kill_stale_daemons(op.id, self.socket_path(op.id, op), sig=signal.SIGKILL)
            for op in operators:
                if self._daemon_running(op.id, op):
                    raise CodexError(f"codex daemon still listening for {op.id}", "engine_takeover_failed")
                self.socket_path(op.id, op).unlink(missing_ok=True)
            return stopped

    def status(self, only_operator_id: str | None = None) -> dict[str, Any]:
        """Shape matches ``CcMgrHost.status()`` so resources.py can treat both hosts alike."""
        if not self.enabled:
            return {"enabled": False, "reason": "disabled-or-missing-binary", "daemons": []}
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
                        "socket": str(self.control_socket(operator_id) or ""),
                    }
                )
        return {"enabled": True, "daemons": daemons}

    # ------------------------------------------------------------------ #
    # Short-lived control channel (no desktop in the loop)
    # ------------------------------------------------------------------ #

    @root_only

    def request(
        self,
        operator: Operator | str,
        method: str,
        params: dict[str, Any] | None = None,
        *,
        timeout: float = 3.0,
    ) -> Any:
        """Send one short-lived JSON-RPC request to an already-running operator daemon.

        ｜ cc-mgr 的 ``CcMgrHost.request`` 是同一形态:节点自己连一把 socket、发
        一条请求、拿结果,不需要桌面那条长命桥参与。回收扫描和 ``session_stop``
        都用它——桌面崩溃/离线时这两件事仍要能落地。

        与 cc-mgr 的差异:codex 的控制 socket 本身就是个 WebSocket server(见模块
        docstring),所以这里用 ``websockets.sync.client`` 建一条真正的 WS 连接、
        先 ``initialize`` 握手(实测不握手直接发会回 ``-32600 Not initialized``),
        再发目标请求。**不需要 experimentalApi** —— ``thread/loaded/list``、
        ``thread/archive`` 这些都不依赖 v2 experimental 字段(实测无 exp 也能调)。

        同步实现(不是 async),供线程池里的回收扫描与 ``node_ops`` 同步调用点复用。
        """
        op_id = operator if isinstance(operator, str) else operator.id
        with self._lock:
            proc = self._procs.get(op_id)
        sock = self.control_socket(op_id)
        if proc is None or proc.poll() is not None:
            if isinstance(operator, str) or not (
                (sock is not None and self._daemon_socket_alive(sock))
                or self._daemon_process_alive(op_id, self.socket_path(op_id, operator))
            ):
                raise CodexError("codex daemon not running", "codex_not_running")
        if sock is None:
            raise CodexError("codex socket unavailable", "codex_socket_unavailable")

        from websockets.sync.client import unix_connect

        deadline = time.monotonic() + max(0.2, timeout)
        budget = max(0.2, timeout)
        try:
            # compression=None / ping_interval=None 与 bridge_websocket 同因:codex
            # 的 WS server 不接受 permessage-deflate(握手直接被关),且本机 unix
            # socket 无需应用层心跳。
            with unix_connect(
                str(sock), uri="ws://localhost/", compression=None, ping_interval=None,
                max_size=_CODEX_WS_MAX_SIZE,
                open_timeout=budget, close_timeout=1.0,
            ) as ws:
                self._ws_rpc(
                    ws,
                    1,
                    "initialize",
                    {"clientInfo": {"name": "awb-node", "version": "1"}},
                    deadline,
                )
                return self._ws_rpc(ws, 2, method, params or {}, deadline)
        except CodexError:
            raise
        except Exception as e:  # noqa: BLE001 — surfaced to caller as CodexError
            raise CodexError(f"codex control request failed: {e}", "codex_request_failed") from e

    @staticmethod
    def _ws_rpc(ws: Any, req_id: int, method: str, params: dict[str, Any], deadline: float) -> Any:
        """Send one JSON-RPC frame and read until the matching response id arrives.

        控制通道上可能与请求响应交错的是 notification(无 id / 无 result),直接跳过;
        只有 id 对上的那帧才当响应。超时按剩余预算算,不另起一个新超时。
        """
        import websockets.sync.client  # noqa: F401 — 触发 sync 子模块可用性
        from websockets.exceptions import ConnectionClosed

        ws.send(json_codec.dump_text({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params}))
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise CodexError(f"codex {method} timed out", "codex_request_timeout")
            try:
                raw = ws.recv(timeout=remaining)
            except ConnectionClosed as e:  # noqa: PERF203
                raise CodexError(f"codex control socket closed: {e}", "codex_socket_unavailable") from e
            try:
                frame = json_codec.loads(raw)
            except (ValueError, TypeError):
                continue
            if not isinstance(frame, dict) or frame.get("id") != req_id:
                continue  # notification / 上一帧的迟到响应,跳过
            if "error" in frame:
                err = frame.get("error") or {}
                message = err.get("message") if isinstance(err, dict) else str(err)
                raise CodexError(f"codex {method} error: {message}", "codex_rpc_error")
            return frame.get("result")

    # ------------------------------------------------------------------ #
    # Live config reload (plugins / hook trust)
    # ------------------------------------------------------------------ #

    @root_only

    def daemon_running(self, operator: Operator) -> bool:
        """Whether this operator has a codex daemon live right now.

        Public because a caller that only needs to decide "is there anything to
        apply this to, or does it wait for the next spawn" should not have to
        reach into the probes. Socket-connect based, so it is correct after a
        Server restart too (see ``_daemon_socket_alive``).
        """
        return self._daemon_running(operator.id, operator)

    def apply_plugin_config(self, operator: Operator) -> dict[str, Any]:
        """Make a live daemon reread ``$CODEX_HOME/config.toml``.

        Called after the caller has written the plugin's ``[plugins.*]`` entry
        (and, where it could read them, its hook trust) into that file. Nothing
        is regenerated here — the file belongs to the operator and to codex
        itself, and this method only asks codex to notice the edit.

        That request is load bearing: codex has no config file watcher, so an
        edited file changes nothing until the daemon restarts, which is exactly
        what this path exists to avoid.

        Must only be called with a live daemon: with none running there is no
        reader, and the next spawn reads the file anyway — so skipping is
        correct rather than lazy.

        Returns ``{"applied": bool, "reason": str?}``; never raises. A failure
        here means "takes effect at the next spawn", so raising would report the
        opposite of the truth to an operator whose plugin really was installed.
        """
        op_id = operator.id
        try:
            self.reload_config(operator)
        except Exception as e:  # noqa: BLE001 — 下一次 spawn 会读到同一份文件
            log.warning("codex plugin config reload failed: %s", e, extra={"operator": op_id})
            return {"applied": False, "reason": "reload_failed"}

        log.info("codex plugin config applied live operator=%s", op_id)
        return {"applied": True}

    def list_hooks(self, operator: Operator | str, *, timeout: float = 5.0) -> list[dict[str, Any]]:
        """Every hook codex currently knows about, with its trust state.

        Each entry carries ``key`` (the identity used in ``[hooks.state.*]``),
        ``currentHash`` (what codex compares against ``trusted_hash``) and
        ``trustStatus``. ``cwds`` is left empty so the daemon falls back to its
        own working directory — this is only ever used to learn the set of
        plugin hooks and their hashes, not to enumerate per-project hooks.
        """
        try:
            result = self.request(operator, "hooks/list", {}, timeout=timeout)
        except CodexError:
            raise
        except Exception as e:  # noqa: BLE001
            raise CodexError(f"codex hooks/list failed: {e}", "codex_request_failed") from e
        if not isinstance(result, dict):
            return []
        entries = result.get("data")
        if not isinstance(entries, list):
            return []
        hooks: list[dict[str, Any]] = []
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            for hook in entry.get("hooks") or []:
                if isinstance(hook, dict):
                    hooks.append(hook)
        return hooks

    def reload_config(self, operator: Operator | str, *, timeout: float = 5.0) -> None:
        """Make a running daemon re-read ``$CODEX_HOME/config.toml`` — no restart.

        codex has no config file watcher; the only reread entry point is
        ``config/batchWrite`` with ``reloadUserConfig: true``. An **empty
        ``edits`` list** is the part that makes this usable under the platform's
        read-only mount: it reloads the user config into every loaded thread
        without writing the file, so it succeeds on a file the daemon cannot
        write (measured 2026-09-17 on 0.145.0 with the ro-bind actually in
        place). With edits, codex would try to persist them and fail EROFS.

        A running turn survives it (measured: same daemon pid, turn still
        ``completed``, no error), which is the whole point — the previous way to
        make a plugin toggle take effect was to stop the daemon, and that tears
        down every one of this operator's live sessions.
        """
        self.request(
            operator,
            "config/batchWrite",
            {"edits": [], "reloadUserConfig": True},
            timeout=timeout,
        )

    def trust_plugin_hooks(
        self, operator: Operator | str, *, plugin_id: str | None = None
    ) -> dict[str, str]:
        """``{hook key: currentHash}`` for the plugin hooks we are responsible for.

        Reads ``currentHash`` straight out of the daemon rather than computing
        it: the digest is codex's own function over the hook definition and its
        source path, and reimplementing it would mean this repo silently going
        stale the next time codex changes what it hashes.

        **Only ``source == "plugin"`` hooks.** A workspace's own hooks arrive
        from whatever repo the operator cloned, and baking trust for them would
        let a cloned repo get its hooks executed without the operator ever
        approving anything — that is a different feature with a different
        consent story than "the plugin I installed from the plugin page should
        work". Everything else keeps codex's own default (untrusted), which is
        also why ``managed`` entries are excluded: that trust comes from policy
        and must not be forged into the user config.

        Returns already-trusted hooks too, not just the pending ones. The caller
        persists this map and config.toml is regenerated wholesale from it, so a
        set that omitted the trusted ones would drop their records and un-trust
        them on the very next write; returning the complete set also means a
        plugin that disappeared takes its entries with it.
        """
        out: dict[str, str] = {}
        for hook in self.list_hooks(operator):
            if hook.get("source") != "plugin":
                continue
            if plugin_id is not None and hook.get("pluginId") != plugin_id:
                continue
            key = hook.get("key")
            digest = hook.get("currentHash")
            if isinstance(key, str) and key.strip() and isinstance(digest, str) and digest.strip():
                out[key] = digest
        return out

    def loaded_thread_ids(self, operator: Operator | str, *, timeout: float = 3.0) -> list[str]:
        """List thread ids currently loaded in the operator's app-server memory.

        这是唯一的「codex 会话实时清单」来源——``thread/unsubscribe`` 与断开连接
        都**不**释放 live runtime(实测),所以不能靠订阅状态推断内存里还有什么。
        """
        result = self.request(operator, "thread/loaded/list", {}, timeout=timeout)
        if not isinstance(result, dict):
            return []
        data = result.get("data")
        return [str(x) for x in data] if isinstance(data, list) else []

    def quota_stop(self, operator_id: str, message: str, reset_at_ms: int | None) -> int:
        """账号额度用完：停掉每个在跑的 thread（含子 agent），返回停掉的个数。

        根 thread 先往开着它的桌面桥推一条 ``error`` 通知（``error.awbQuota`` 带重置时刻，
        maker-core 据此收成额度错误），再 ``turn/interrupt``。子 agent 的 thread 只打断，
        错误由父 thread 那一条报。桌面不在线时只打断。要在事件循环之外的线程里调
        （推错误要等事件循环把帧发完）。
        """
        stopped = 0
        for key in self.daemon_keys_for(operator_id):
            try:
                stopped += self._quota_stop_daemon(key, message, reset_at_ms)
            except CodexError as error:
                log.debug("codex quota stop skipped daemon=%s: %s", key, error)
        return stopped

    def _quota_stop_daemon(self, operator_id: str, message: str, reset_at_ms: int | None) -> int:
        active = [t for t in self.loaded_thread_states(operator_id) if t.get("turnActive")]
        stopped = 0
        for thread in active:
            thread_id = thread["threadId"]
            try:
                listing = self.request(
                    operator_id,
                    "thread/turns/list",
                    {"threadId": thread_id, "limit": 1, "sortDirection": "desc", "itemsView": "notLoaded"},
                )
                turns = (listing or {}).get("data") or []
                turn_id = str(turns[0].get("id") or "") if turns else ""
                if not turn_id:
                    continue
                if not thread.get("parentThreadId"):
                    self._push_to_taps(
                        operator_id,
                        thread_id,
                        {
                            "method": "error",
                            "params": {
                                "threadId": thread_id,
                                "turnId": turn_id,
                                "willRetry": False,
                                "error": {
                                    "message": message,
                                    "awbQuota": {"code": QUOTA_EXCEEDED_CODE, "resetAt": reset_at_ms},
                                },
                            },
                        },
                    )
                self.request(operator_id, "turn/interrupt", {"threadId": thread_id, "turnId": turn_id})
            except CodexError as e:
                log.warning("codex quota stop failed operator=%s thread=%s: %s", operator_id, thread_id, e)
                continue
            stopped += 1
            log.info("codex quota stop operator=%s thread=%s turn=%s", operator_id, thread_id, turn_id)
        return stopped

    def _push_to_taps(self, operator_id: str, thread_id: str, frame: dict[str, Any]) -> None:
        text = json_codec.dump_text(frame)
        with self._taps_lock:
            taps = [t for t in self._taps.get(operator_id, []) if thread_id in t.threads]
        for tap in taps:
            try:
                asyncio.run_coroutine_threadsafe(tap.send(text), tap.loop).result(timeout=3.0)
            except Exception as e:  # noqa: BLE001 — 桥刚断：桌面重连后看到的是已打断的一轮
                log.warning("codex bridge push failed operator=%s thread=%s: %s", operator_id, thread_id, e)

    def _managed_provider(self) -> str:
        return codex_auth.SUBSCRIPTION_PROVIDER_ID if self._is_subscription_mode() else codex_auth.GATEWAY_PROVIDER_ID

    def retry_notice_reader(self, operator: Operator, thread: str, turn: str, *, scope: TeamRuntimeScope | None = None):
        from awb_node.session.codex_retry_notice import CodexRetryNotice

        identity = operator_identity(operator, self._settings)
        return CodexRetryNotice(codex_home_dir(scope.root if scope else operator.personal_root), thread, turn,
                                identity.unix_uid, identity.unix_gid)

    def prepare_imported_resume(self, operator: Operator, session: dict, thread_id: str) -> str:
        """Use the node-managed provider for a desktop-imported thread."""
        if not is_codex_import(session, thread_id):
            return thread_id
        from awb_common.quota import disk

        root = Path(operator.personal_root)
        home = codex_home_dir(root)
        provider = self._managed_provider()
        try:
            ident = operator_identity(operator, self._settings)
            with fs_identity.as_operator(ident.unix_uid, ident.unix_gid):
                source = rollout_path_for(home, thread_id)
                if source is None:
                    # Imports can arrive between usage scans, including after a cached miss.
                    suffix = f"-{thread_id}.jsonl"
                    source = next((path for path in _scan_rollout_paths(home) if path.name.endswith(suffix)), None)
                if source is None:
                    return thread_id
                migrated = copy_imported_rollout(
                    root, home, source, thread_id, provider, session["id"],
                    check_space=lambda size: disk.ensure_can_write(operator, self._settings, delta=size),
                )
                if migrated != thread_id:
                    disk.invalidate(root)
                return migrated
        except disk.QuotaError as error:
            raise CodexError(error.message, error.code) from error
        except (IsolationError, OSError, ValueError) as error:
            log.warning("could not prepare imported Codex rollout operator=%s error=%s", operator.id, type(error).__name__)
            raise CodexError("无法准备导入的 Codex 历史，请检查节点上的会话记录", "codex_import_resume_failed") from error

    def _prepare_legacy_import_frame(self, store: Any, operator: Operator, frame: dict) -> bool:
        params = frame.get("params")
        if not isinstance(params, dict):
            return False
        sid, thread_id = params.get("awbSessionId"), params.get("threadId")
        if not isinstance(sid, str) or not isinstance(thread_id, str):
            return False
        session = store.get_session(operator, sid)
        if not session or not is_codex_import(session, thread_id):
            return False
        bound = session.get("resume_id")
        if bound != thread_id:
            if bound != migrated_thread_id(sid, thread_id, self._managed_provider()):
                raise CodexError("会话的续接记录已变更，请重试", "session_resume_changed")
            # Another connection repaired the binding after the client read it.
            params["threadId"] = bound
            return True
        migrated = self.prepare_imported_resume(operator, session, thread_id)
        if migrated == thread_id:
            return False
        if not store.bind_migrated_codex_resume(operator, sid, thread_id, migrated):
            current = store.get_session(operator, sid)
            if not current or current.get("engine") != "codex" or current.get("resume_id") != migrated:
                raise CodexError("会话的续接记录已变更，请重试", "session_resume_changed")
        params["threadId"] = migrated
        return True

    def rollout_path(self, operator_id: str, thread_id: str) -> Path | None:
        """这个 thread 的 rollout 文件（``sessions`` / ``archived_sessions`` 下按 threadId 结尾）。

        结果走模块级缓存（见 ``rollout_path_for``）：记账扫描遍历同一份目录布局时
        会把文件清单登记进来，回收不用每轮重走两棵树；空 thread 的负结果也缓存
        10 分钟。
        """
        op = self._op_refs.get(operator_id)
        if op is None or not thread_id:
            return None
        return rollout_path_for(codex_home_dir(op.personal_root), thread_id)

    def loaded_thread_states(
        self, operator: Operator | str, *, timeout: float = 3.0
    ) -> list[dict[str, Any]]:
        """每个内存中 thread 的 ``{threadId, lastActivityMs, turnActive}``, 供回收裁决
        与资源页明细。

        ``thread/loaded/list`` 只给 id,状态与活动时间要靠 ``thread/read`` 逐个取。
        ``updatedAt`` 是 epoch 秒(codex Thread schema),统一换算成毫秒与 Claude 的
        ``lastActivityAtMs`` 对齐, 好让两个引擎能放在同一张 LRU 表里排序。
        ``status.type == 'active'`` 视为「一轮在跑」, 回收绝不碰。

        **一条连接走完全部请求**:旧实现每 thread 各开一条 WS 连接
        (connect + initialize + read,N 个 thread 就是 N+1 次 connect),资源页
        「立即采集」按 operator 打过来时连接数随 thread 数线性涨。现在共享一条
        连接逐 thread 发 ``thread/read``,连接建立次数恒为 1;整个探测受同一个
        deadline 约束 —— 单个 thread 卡住时跳过它(拿不到状态就不进候选,
        宁可不回收/不显示,也不冒误伤风险),deadline 到了把已拿到的部分返回,
        绝不挂死。
        """
        op_id = operator if isinstance(operator, str) else operator.id
        with self._lock:
            proc = self._procs.get(op_id)
        sock = self.control_socket(op_id)
        if proc is None or proc.poll() is not None:
            raise CodexError("codex daemon not running", "codex_not_running")
        if sock is None:
            raise CodexError("codex socket unavailable", "codex_socket_unavailable")

        # thread/loaded/list 与逐 thread 的 thread/read 全部走同一条连接:
        # 先在连接外验 proc/socket,连接内先 list 再逐个 read。
        from websockets.sync.client import unix_connect

        # 全局 deadline:整个探测(list + 逐 thread read)共用一个预算,不再按请求各自计时。
        deadline = time.monotonic() + max(0.2, timeout)
        out: list[dict[str, Any]] = []
        try:
            with unix_connect(
                str(sock), uri="ws://localhost/", compression=None, ping_interval=None,
                max_size=_CODEX_WS_MAX_SIZE,
                open_timeout=max(0.2, timeout), close_timeout=1.0,
            ) as ws:
                self._ws_rpc(
                    ws,
                    1,
                    "initialize",
                    {"clientInfo": {"name": "awb-node", "version": "1"}},
                    deadline,
                )
                listing = self._ws_rpc(ws, 2, "thread/loaded/list", {}, deadline)
                data = listing.get("data") if isinstance(listing, dict) else None
                thread_ids = [str(x) for x in data] if isinstance(data, list) else []
                if not thread_ids:
                    return []
                req_id = 3
                for thread_id in thread_ids:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        log.warning(
                            "codex thread probe hit global deadline after %d/%d threads operator=%s",
                            len(out), len(thread_ids), op_id,
                        )
                        break
                    try:
                        resp = self._ws_rpc(
                            ws,
                            req_id,
                            "thread/read",
                            {"threadId": thread_id, "includeTurns": False},
                            deadline,
                        )
                    except CodexError as e:
                        if e.code == "codex_request_timeout":
                            # 预算耗尽:把已拿到的部分返回,不挂死。
                            log.warning(
                                "codex thread probe hit global deadline after %d/%d threads operator=%s",
                                len(out), len(thread_ids), op_id,
                            )
                            break
                        # 其余失败读不到状态就**不**把它列进候选: 宁可不回收, 也不冒着
                        # 误伤在跑轮次的风险。单条失败不断开共享连接,继续下一个。
                        req_id += 1
                        continue
                    except TimeoutError:
                        # recv 等到预算耗尽(websockets sync 的超时形态):同上,放行已拿到的。
                        log.warning(
                            "codex thread probe recv timed out after %d/%d threads operator=%s",
                            len(out), len(thread_ids), op_id,
                        )
                        break
                    req_id += 1
                    thread = (resp or {}).get("thread") if isinstance(resp, dict) else None
                    if not isinstance(thread, dict):
                        continue
                    status = thread.get("status")
                    turn_active = isinstance(status, dict) and status.get("type") == "active"
                    updated = thread.get("updatedAt") or thread.get("recencyAt") or thread.get("createdAt")
                    try:
                        last_activity_ms = int(float(updated) * 1000) if updated is not None else 0
                    except (TypeError, ValueError):
                        last_activity_ms = 0
                    parent = thread.get("parentThreadId")
                    out.append(
                        {
                            "threadId": thread_id,
                            "lastActivityMs": last_activity_ms,
                            "turnActive": bool(turn_active),
                            # 子 agent 的 thread 才有;回收靠它别把还有子 agent 在跑的父 thread 收掉。
                            "parentThreadId": str(parent) if parent else None,
                        }
                    )
        except CodexError:
            raise
        except Exception as e:  # noqa: BLE001 — surfaced to caller as CodexError
            raise CodexError(f"codex control request failed: {e}", "codex_request_failed") from e
        return out

    # ------------------------------------------------------------------ #
    # WebSocket bridge
    # ------------------------------------------------------------------ #

    async def bridge_websocket(
        self,
        websocket: WebSocket,
        operator: Operator,
        *,
        store: Any = None,
        send_gate: Callable[[], Awaitable[str | None]] | None = None,
        on_refusal: Callable[[dict[str, str]], Awaitable[None]] | None = None,
    ) -> None:
        """Relay JSON-RPC messages between a client WebSocket and the
        operator's codex app-server control socket.

        Codex's control socket is itself a WebSocket server (HTTP Upgrade +
        RFC 6455 frames — confirmed by direct probe, see module docstring),
        not a raw NDJSON byte stream like cc-mgr's. So this bridge terminates
        *two* independent WebSocket connections and relays message payloads
        between them, rather than forwarding raw bytes: it is a WS *client*
        towards codex (via ``websockets.asyncio.client.unix_connect``, a
        pre-existing transitive dependency of ``uvicorn[standard]`` — not a
        new pip dependency) and a WS *server* towards the desktop (handled by
        Starlette already).

        Not needed here (unlike cc-mgr): a ``canUseTool`` reverse-RPC channel
        (codex's approvals live inside its own JSON-RPC). The bridge does watch
        those approval requests: one left unanswered for
        ``_CODEX_APPROVAL_TIMEOUT_SEC`` is declined on the client's behalf, and
        the client's late answer to it is dropped.

        ``send_gate`` 为 ``_CODEX_TOKEN_GATED_METHODS`` 检查 token 额度。
        返回非空字符串就把这条
        请求拦下来、原地回一个 JSON-RPC error,不转发给 daemon。

        ``on_refusal`` 是 codex 结构化拒答信号(见 ``scan_codex_refusal``)的
        观测回调:下行每帧做一次识别,命中才回调。只记录、不拦截。
        """
        from websockets.asyncio.client import unix_connect
        from websockets.exceptions import ConnectionClosed

        from awb_node.secret_filter import collect_secret_values, redact_frame, redact_text

        await websocket.accept()
        # 冷启动 daemon 最长轮询十几秒，放到线程里，别卡住全节点共用的事件循环。
        sock = await asyncio.to_thread(self.ensure_daemon, operator)

        try:
            # compression=None 是必须的，不是调优。websockets 客户端默认在握手里
            # 提议 permessage-deflate 扩展，而 codex 的 WS server 不接受这个扩展 ——
            # 它既不回 101 也不回错误，直接把连接关掉，客户端只看到
            # "did not receive a valid HTTP response"。实测：同一个 socket 手写
            # 不带扩展的 Upgrade 报文会正常回 101 Switching Protocols。
            #
            # ping_interval=None 同样是必须的。这条连接走的是本机 unix socket，
            # 不是要防连接假死的公网链路——daemon 真断了这里会直接 EOF/
            # ConnectionClosed，不需要应用层心跳去探活。默认值(20s/20s)在
            # 会话空闲超过 40s、且 codex 的 WS server 没按预期应答 ping 时，
            # 会被 `websockets` 库自己判定"连接已死"主动断开，这段 finally
            # 会把这次误判断连原样转成桌面看到的
            # "peer closed ws (code=1000)"——会话本身没有任何问题，纯属
            # 心跳空转触发的假故障。
            inner = await unix_connect(
                str(sock), uri="ws://localhost/", compression=None, ping_interval=None,
                max_size=_CODEX_WS_MAX_SIZE
            )
        except Exception as e:  # noqa: BLE001 — surfaced as CodexError; caller (app.py) closes the WS
            raise CodexError(f"failed to connect to codex control socket: {e}", "codex_socket_unavailable") from e

        tap = _BridgeTap(loop=asyncio.get_running_loop(), send=websocket.send_text)
        with self._taps_lock:
            self._taps.setdefault(operator.id, []).append(tap)

        # 等桌面应答的审批请求（key 是 JSON 化的请求 id）→ 到点代答拒绝的计时任务。
        approval_timers: dict[str, asyncio.Task[None]] = {}
        # 已由节点代答拒绝的请求：桌面迟到的应答不再转给 codex。
        approvals_expired: set[str] = set()
        # codex 发来的 token 续期请求（key 同上）：节点自己应答，不下发桌面。
        refresh_ids: set[str] = set()
        refresh_tasks: set[asyncio.Task[None]] = set()

        from awb_node.session.usage_context import CodexUsageContext

        usage_context = CodexUsageContext(store, operator) if store is not None else None

        async def answer_token_refresh(request_id: Any) -> None:
            try:
                tokens = await asyncio.to_thread(self._refreshed_tokens, operator.id)
                reply: dict[str, Any] = {"id": request_id, "result": tokens}
            except CodexError as e:
                log.error("codex token refresh failed operator=%s: %s", operator.id, e)
                reply = {"id": request_id, "error": {"code": -32000, "message": str(e)}}
            try:
                await inner.send(json_codec.dump_text(reply))
            except Exception:  # noqa: BLE001 —— 连接已断，这一轮随会话收场
                pass

        async def expire_approval(key: str, request_id: Any, method: str) -> None:
            await asyncio.sleep(_CODEX_APPROVAL_TIMEOUT_SEC)
            approval_timers.pop(key, None)
            approvals_expired.add(key)
            log.warning(
                "codex approval unanswered for %ss, declining operator=%s method=%s",
                _CODEX_APPROVAL_TIMEOUT_SEC, operator.id, method,
            )
            try:
                await inner.send(json_codec.dump_text({"id": request_id, "result": _CODEX_APPROVAL_DENY[method]}))
            except Exception:  # noqa: BLE001 —— 连接已断，codex 那边随会话一起收场
                pass

        def watch_approval_frame(frame: Any) -> None:
            if isinstance(frame, dict) and frame.get("method") in _CODEX_APPROVAL_DENY and "id" in frame:
                key = json.dumps(frame["id"])
                approval_timers[key] = asyncio.create_task(
                    expire_approval(key, frame["id"], frame["method"])
                )

        async def send_text_upstream(text: str) -> None:
            """先按字段校验工作目录，再按方法检查 token 额度。

            越界 / 超额都回一条 JSON-RPC error 给桌面并**不**转发。直接断连的
            话桌面只看到 socket 掉线，排查时看不出是路径还是额度的问题。
            """
            try:
                frame = json_codec.loads(text)
            except (ValueError, TypeError):
                frame = None
            if not isinstance(frame, dict):
                # 过不了下面按字段 / 按方法的闸，就不转（JSON 数组批量帧会绕过方法黑名单）。
                log.warning("codex bridge dropped non-object frame operator=%s", operator.id)
                return
            if "method" not in frame and "id" in frame and json.dumps(frame["id"]) in refresh_ids:
                return  # 平台 token 的续期只由节点应答
            if is_blocked_upstream_method(frame.get("method")):
                log.warning(
                    "codex bridge blocked method operator=%s method=%s", operator.id, frame.get("method")
                )
                if frame.get("id") is not None:
                    await websocket.send_text(
                        json_codec.dump_text({
                            "id": frame["id"],
                            "error": {
                                "code": -32601,
                                "message": f"{frame.get('method')} is not available in Kwork",
                                "data": {"code": "codex_method_blocked"},
                            },
                        })
                    )
                return
            if "method" not in frame and "id" in frame:
                key = json.dumps(frame["id"])
                timer = approval_timers.pop(key, None)
                if timer is not None:
                    timer.cancel()
                elif key in approvals_expired:
                    approvals_expired.discard(key)
                    return
            try:
                check_workdir_frame(frame, operator.personal_root, fields=_WORKDIR_FIELDS)
            except WorkdirEscape as error:
                request_id = frame.get("id")
                if request_id is None:
                    # 没有 id 就回不了 error —— 换成 CodexError 让 app.py 带原因关连接。
                    raise CodexError(str(error), error.code) from error
                log.warning(
                    "codex bridge blocked out-of-workspace workdir operator=%s code=%s",
                    operator.id, error.code,
                )
                await websocket.send_text(
                    json_codec.dump_text({
                        "id": request_id,
                        "error": {"code": -32602, "message": str(error), "data": {"code": error.code}},
                    })
                )
                return
            if send_gate is not None and frame.get("method") in _CODEX_TOKEN_GATED_METHODS:
                request_id = frame.get("id")
                if request_id is not None:
                    try:
                        reason = await send_gate()
                    except Exception:
                        # 闸自己坏了(库连不上等)不该把所有人挡死，放行并留日志。
                        log.exception("codex send gate failed; allowing request")
                        reason = None
                    if reason:
                        log.info("codex send blocked by token quota operator=%s", operator.id)
                        await websocket.send_text(
                            json_codec.dump_text({
                                "id": request_id,
                                "error": {
                                    "code": -32000,
                                    "message": _CODEX_QUOTA_MESSAGE_PREFIX + reason,
                                    "data": {"code": _CODEX_QUOTA_ERROR_CODE},
                                },
                            })
                        )
                        return
            if usage_context is not None:
                try:
                    resume_already_bound = frame.get("method") == "thread/resume" and await asyncio.to_thread(
                        self._prepare_legacy_import_frame, store, operator, frame,
                    )
                    await asyncio.to_thread(usage_context.prepare, frame, resume_already_bound=resume_already_bound)
                except CodexError as error:
                    await websocket.send_text(json_codec.dump_text({"id": frame.get("id"), "error": {
                        "code": -32600, "message": error.message, "data": {"code": error.code}
                    }}))
                    return
                except ValueError as error:
                    await websocket.send_text(json_codec.dump_text({"id": frame.get("id"), "error": {
                        "code": -32602, "message": str(error), "data": {"code": "usage_session_required"}}}))
                    return
                text = json_codec.dump_text(frame)
            params = frame.get("params")
            thread_id = params.get("threadId") if isinstance(params, dict) else None
            if frame.get("method") in _CODEX_TAP_METHODS and isinstance(thread_id, str) and thread_id:
                tap.threads.add(thread_id)
            if frame.get("method") in _CODEX_PATH_POLICY_METHODS:
                resolved_path = await asyncio.to_thread(
                    resolve_operator_path,
                    self._settings,
                    operator,
                    engine="codex",
                )
                inject_operator_path_policy(frame, resolved_path)
                text = json_codec.dump_text(frame)
            await inner.send(text)

        async def ws_to_socket() -> None:
            try:
                while True:
                    message = await websocket.receive()
                    kind = message.get("type")
                    if kind == "websocket.disconnect":
                        break
                    if kind != "websocket.receive":
                        continue
                    if message.get("text") is not None:
                        await send_text_upstream(message["text"])
                    elif message.get("bytes") is not None:
                        # 二进制帧与文本帧走同一组闸。桥的入参是 operator 可控输入,
                        # 只给文本帧验工作目录 + 过额度闸的话,把同一份 JSON-RPC 换成
                        # 二进制帧发出来就整个绕过去了。
                        try:
                            payload = bytes(message["bytes"]).decode("utf-8")
                        except UnicodeDecodeError:
                            # 解不成文本就过不了闸 —— fail-closed,丢弃不转发。
                            log.warning(
                                "codex bridge dropped undecodable binary frame operator=%s",
                                operator.id,
                            )
                            continue
                        await send_text_upstream(payload)
            except (asyncio.CancelledError, ConnectionError, OSError, ConnectionClosed):
                pass
            finally:
                try:
                    await inner.close()
                except Exception:
                    pass

        retry_tasks: dict[str, asyncio.Task] = {}

        async def watch_retry(thread: str, turn: str) -> None:
            reader = self.retry_notice_reader(operator, thread, turn)
            while True:
                await asyncio.sleep(2)
                notice = await asyncio.to_thread(reader.read)
                if notice:
                    await websocket.send_text(json_codec.dump_text(notice))

        def track_retry(frame: Any) -> None:
            if not isinstance(frame, dict) or frame.get("method") not in ("turn/started", "turn/completed"):
                return
            params = frame.get("params") or {}
            thread = params.get("threadId")
            turn = (params.get("turn") or {}).get("id")
            if thread not in tap.threads or not isinstance(turn, str) or not turn:
                return
            old = retry_tasks.pop(turn, None)
            if old:
                old.cancel()
            if frame["method"] == "turn/started":
                retry_tasks[turn] = asyncio.create_task(watch_retry(thread, turn))

        async def socket_to_ws() -> None:
            secrets = collect_secret_values()
            try:
                async for raw in inner:
                    if isinstance(raw, (bytes, bytearray)):
                        # 二进制帧原样转发——脱敏只认文本 JSON,
                        # 结构化脱敏用不上;codex 协议目前也不预期走二进制帧。
                        await websocket.send_bytes(bytes(raw))
                        continue
                    # 一帧只解析一次：usage 观测、脱敏、审批与拒答识别共用这个对象。
                    frame: Any = None
                    try:
                        frame = json_codec.loads(raw)
                    except (ValueError, TypeError):
                        pass
                    track_retry(frame)
                    if usage_context is not None and frame is not None:
                        await asyncio.to_thread(usage_context.observe, frame)
                    if (_TOKEN_REFRESH_METHOD in raw and isinstance(frame, dict)
                            and frame.get("method") == _TOKEN_REFRESH_METHOD):
                        refresh_ids.add(json.dumps(frame.get("id")))
                        task = asyncio.create_task(answer_token_refresh(frame.get("id")))
                        refresh_tasks.add(task)
                        task.add_done_callback(refresh_tasks.discard)
                        continue
                    if frame is None:
                        out = redact_text(raw, secrets)
                        safe_frame = None
                    else:
                        out, safe_frame = redact_frame(frame, raw, secrets)
                    await websocket.send_text(out)
                    # 子串预判放前面：普通帧大多数连审批/拒答的字段都不含。
                    if '"method"' in raw and any(m in raw for m in _CODEX_APPROVAL_DENY):
                        watch_approval_frame(safe_frame)
                    if on_refusal is not None:
                        hit = scan_codex_refusal_frame(safe_frame)
                        if hit is not None:
                            log.info(
                                "codex compliance refusal operator=%s session=%s category=%s",
                                operator.id, hit["session_id"], hit["category"],
                            )
                            try:
                                await on_refusal(hit)
                            except Exception:
                                log.exception("codex refusal record failed")
            except ConnectionClosed as e:
                # 任一方发了正常关闭码就是正常收尾（对端没回关闭帧也一样），不算告警。
                normal = any(f is not None and f.code in (1000, 1001) for f in (e.sent, e.rcvd))
                log.log(logging.DEBUG if normal else logging.WARNING,
                        "codex control socket closed operator=%s: %s", operator.id, e)
            except (asyncio.CancelledError, ConnectionError, OSError):
                pass
            finally:
                try:
                    await websocket.close()
                except Exception:
                    pass

        try:
            await asyncio.gather(ws_to_socket(), socket_to_ws())
        except asyncio.CancelledError:
            pass
        finally:
            for task in retry_tasks.values():
                task.cancel()
            await asyncio.gather(*retry_tasks.values(), return_exceptions=True)
            with self._taps_lock:
                taps = self._taps.get(operator.id, [])
                if tap in taps:
                    taps.remove(tap)
                if not taps:
                    self._taps.pop(operator.id, None)
            for timer in [*approval_timers.values(), *refresh_tasks]:
                timer.cancel()
            try:
                await inner.close()
            except Exception:
                pass
