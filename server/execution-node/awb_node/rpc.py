from __future__ import annotations

import contextlib
import logging
import os
import stat
import time
from pathlib import Path
from typing import Any, Callable

from awb_common import json_codec
from awb_node.workspace import fs as fsmod
from awb_common.store.types import is_team_chat_workspace
from awb_common.engine import ENGINE_CLAUDE, ENGINE_CODEX
from awb_common.engine import models as modelsmod
from awb_common import fs_identity
from awb_common.log_context import bind as bind_log_context
from awb_common.ownership import chown_fd_to_operator, open_operator_dir, write_operator_file
from awb_common.auth import AuthContext, require_operator
from awb_node.session.ccmgr import CcMgrError, CcMgrHost
from awb_node.session.codex_host import CodexError
from awb_node.session.codex_import import is_codex_import
from awb_common.engine import VALID_ENGINES
from awb_common.resume_id import normalize_claude_resume_id, normalize_codex_resume_id
from awb_common.store.base import Store
from awb_node.workspace import worktree as worktree_mod

log = logging.getLogger("awb.rpc")


#: 每个 RPC 都必须归进下面两类之一（tests/test_fs_identity.py 校验没有漏的、没有重的）：
#:
#: - OPERATOR_FS_RPC_METHODS：按 operator 给的路径读写他自己目录里的文件。整个方法以 operator 身份执行
#:   （见 RpcRouter._fs_identity）：operator 能把自己目录里任何一级换成软链，root 按路径操作就可能落到
#:   别人的目录；换成 operator 身份后由内核按普通用户检查。方法里要碰平台自己 root-only 资源的那一步
#:   （起进程、连 daemon socket、读节点凭证）由那个函数自己 ``fs_identity.root_only``。
#: - PLATFORM_RPC_METHODS：平台自己的事（会话 / 额度记账、凭证与模型目录、起进程与 daemon、远端 SSH 操作），
#:   不按 operator 给的路径读写他的目录，以 root 执行。
#:
#: 新加方法时想清楚它属于哪一类；碰 operator 目录里的文件就放第一类。
OPERATOR_FS_RPC_METHODS = frozenset({
    "workspace_create", "workspace_delete",
    "review_evidence", "git_status", "git_check_ignore",
    "savepoint_capture", "savepoint_marker", "savepoint_list", "savepoint_changed_paths",
    "savepoint_restore", "savepoint_delete",
    "fs_list", "fs_tree", "fs_grep", "fs_read", "fs_write", "fs_write_bytes", "fs_mkdir", "fs_rename",
    "fs_delete", "fs_extract_archive", "personal_stat",
    "skill_list", "skill_install", "skill_install_package", "skill_uninstall", "skill_set_enabled",
    "skill_read", "skill_list_files", "skill_write",
    "plugin_list", "plugin_install_package", "plugin_uninstall", "plugin_set_enabled",
    "ssh_host_list", "ssh_host_add", "ssh_host_update", "ssh_host_remove", "ssh_host_test", "ssh_host_secret",
    "ssh_project_add", "ssh_project_remove", "ssh_target_get", "ssh_target_set",
    "team_solo_attach", "team_solo_detach",
    "workflow_progress_get", "task_output_get", "transcript_list", "transcript_read",
    "session_interrupted_resume_candidates",
    "worktree_detect", "worktree_branches", "worktree_suggest_name", "worktree_create", "worktree_remove", "worktree_restore",
    "subagent_settings_get", "subagent_settings_set",
})

PLATFORM_RPC_METHODS = frozenset({
    "whoami", "workspace_list", "workspace_get",
    # 起沙箱进程：命令本身在沙箱里以 operator 身份跑
    "workspace_exec", "workspace_exec_syntax", "git_exec", "memory",
    "model_oneshot", "model_list", "agent_capabilities",
    "claude_subscription_usage", "codex_subscription_usage", "operator_usage", "quota_status",
    "client_log_upload", "image_tool_attach",
    "issue_list", "issue_get", "issue_create",
    "session_create", "session_get", "session_set_resume", "session_set_engine",
    "ccmgr_status", "ccmgr_ensure", "codex_status",
    # 经本人 helper（operator 身份）操作远端主机，不碰本机 operator 目录
    "ssh_fs_list", "ssh_fs_tree", "ssh_fs_stat", "ssh_fs_read", "ssh_fs_read_chunk", "ssh_fs_write",
    "ssh_fs_write_chunk", "ssh_fs_mkdir", "ssh_fs_rename", "ssh_fs_delete",
})


class RpcError(Exception):
    def __init__(self, message: str, code: str = "rpc_error", http_status: int = 400) -> None:
        super().__init__(message)
        self.message = message
        self.code = code
        self.http_status = http_status


#: 兜底工作区，所有 ensure 路径都指向它，删掉会连环报错。
PROTECTED_WORKSPACE_NAMES = frozenset({"default"})

#: 桌面侧的 agent 名。与 ``awb_common.engine.VALID_ENGINES``（``claude`` /
#: ``codex``，落库那一列的口径）不是同一套字面量：Claude 的 agent 叫
#: ``claude-code``。凡是「这条请求是哪个引擎的」都用这一套，且一律必填。
AGENT_KINDS = ("claude-code", "codex")

#: Kill the remote file-service daemon (pidfile + identity check, never pkill)
#: then drop ``$HOME/.kwork-fs``. Used by ``ssh_host_remove`` even when the
#: platform switch is off — uninstall is cleanup, not install.
_SSH_FILESERVICE_UNINSTALL = """
FS_ROOT="$HOME/.kwork-fs"
[ -d "$FS_ROOT" ] || exit 0
for PIDFILE in "$FS_ROOT"/file-service.pid "$FS_ROOT"/*/file-service*.pid; do
  [ -f "$PIDFILE" ] || continue
  PID=$(cat "$PIDFILE" 2>/dev/null || true)
  case "$PID" in
    *[!0-9]*|'') ;;
    *)
      if kill -0 "$PID" 2>/dev/null && (
        ps -p "$PID" -o command= 2>/dev/null | grep -F -- ".kwork-fs" | grep -F -- "file-service" \\
        || (grep -aFq -- ".kwork-fs" /proc/$PID/cmdline 2>/dev/null && grep -aFq -- "file-service" /proc/$PID/cmdline 2>/dev/null)
      ); then
        kill "$PID" >/dev/null 2>&1 || true
        for i in $(seq 1 15); do
          kill -0 "$PID" 2>/dev/null || break
          sleep 0.2
        done
        if kill -0 "$PID" 2>/dev/null; then
          kill -9 "$PID" >/dev/null 2>&1 || true
          for i in $(seq 1 10); do
            kill -0 "$PID" 2>/dev/null || break
            sleep 0.2
          done
        fi
      fi
      ;;
  esac
done
rm -rf "$FS_ROOT"
""".strip()


def _params(params: Any) -> dict[str, Any]:
    if params is None:
        return {}
    if not isinstance(params, dict):
        raise RpcError("params must be object", "bad_params")
    return params


def _session_hint(params: dict[str, Any]) -> str | None:
    """从 RPC 参数里取当前会话 id，给日志上下文用。

    取不到返回 None —— 很多 RPC（列工作区、拉模型目录）本就不属于某个会话，
    硬凑一个空串只会让 ``sess=`` 前缀白白出现。
    """
    for key in ("session_id", "sessionId", "awb_session_id"):
        value = str(params.get(key) or "").strip()
        if value:
            return value
    return None


class RpcRouter:
    def __init__(
        self,
        store: Store,
        ccmgr: CcMgrHost | None = None,
        *,
        codex: Any | None = None,
        settings: Any | None = None,
    ) -> None:
        self.store = store
        self.ccmgr = ccmgr
        self.codex = codex
        self.settings = settings
        if self.settings is None:
            from awb_common.config import Settings

            self.settings = Settings()
        self._methods: dict[str, Callable[[AuthContext, dict[str, Any]], Any]] = {
            "whoami": self.whoami,
            "workspace_list": self.workspace_list,
            "workspace_create": self.workspace_create,
            "workspace_delete": self.workspace_delete,
            "workspace_get": self.workspace_get,
            "workspace_exec": self.workspace_exec,
            "workspace_exec_syntax": self.workspace_exec_syntax,
            "review_evidence": self.review_evidence,
            "git_status": self.git_status,
            "git_check_ignore": self.git_check_ignore,
            "git_exec": self.git_exec,
            "savepoint_capture": self.savepoint_capture,
            "savepoint_marker": self.savepoint_marker,
            "savepoint_list": self.savepoint_list,
            "savepoint_changed_paths": self.savepoint_changed_paths,
            "savepoint_restore": self.savepoint_restore,
            "savepoint_delete": self.savepoint_delete,
            "model_oneshot": self.model_oneshot,
            "fs_list": self.fs_list,
            "fs_tree": self.fs_tree,
            "fs_grep": self.fs_grep,
            "fs_read": self.fs_read,
            "fs_write": self.fs_write,
            "fs_write_bytes": self.fs_write_bytes,
            "fs_mkdir": self.fs_mkdir,
            "fs_rename": self.fs_rename,
            "fs_delete": self.fs_delete,
            "fs_extract_archive": self.fs_extract_archive,
            "personal_stat": self.personal_stat,
            "skill_list": self.skill_list,
            "skill_install": self.skill_install,
            "skill_install_package": self.skill_install_package,
            "skill_uninstall": self.skill_uninstall,
            "skill_set_enabled": self.skill_set_enabled,
            "plugin_list": self.plugin_list,
            "plugin_install_package": self.plugin_install_package,
            "plugin_uninstall": self.plugin_uninstall,
            "plugin_set_enabled": self.plugin_set_enabled,
            "ssh_host_list": self.ssh_host_list,
            "ssh_host_add": self.ssh_host_add,
            "ssh_host_update": self.ssh_host_update,
            "ssh_host_remove": self.ssh_host_remove,
            "ssh_host_test": self.ssh_host_test,
            "ssh_host_secret": self.ssh_host_secret,
            "ssh_project_add": self.ssh_project_add,
            "ssh_project_remove": self.ssh_project_remove,
            "ssh_target_get": self.ssh_target_get,
            "ssh_target_set": self.ssh_target_set,
            "team_solo_attach": self.team_solo_attach,
            "team_solo_detach": self.team_solo_detach,
            "image_tool_attach": self.image_tool_attach,
            "memory": self.memory,
            "ssh_fs_list": self.ssh_fs_list,
            "ssh_fs_tree": self.ssh_fs_tree,
            "ssh_fs_stat": self.ssh_fs_stat,
            "ssh_fs_read": self.ssh_fs_read,
            "ssh_fs_read_chunk": self.ssh_fs_read_chunk,
            "ssh_fs_write": self.ssh_fs_write,
            "ssh_fs_write_chunk": self.ssh_fs_write_chunk,
            "ssh_fs_mkdir": self.ssh_fs_mkdir,
            "ssh_fs_rename": self.ssh_fs_rename,
            "ssh_fs_delete": self.ssh_fs_delete,
            "skill_read": self.skill_read,
            "skill_list_files": self.skill_list_files,
            "skill_write": self.skill_write,
            "session_create": self.session_create,
            "session_get": self.session_get,
            "session_interrupted_resume_candidates": self.session_interrupted_resume_candidates,
            "session_set_resume": self.session_set_resume,
            "session_set_engine": self.session_set_engine,
            "quota_status": self.quota_status,
            "workflow_progress_get": self.workflow_progress_get,
            "task_output_get": self.task_output_get,
            "transcript_list": self.transcript_list,
            "transcript_read": self.transcript_read,
            "worktree_detect": self.worktree_detect,
            "worktree_branches": self.worktree_branches,
            "worktree_suggest_name": self.worktree_suggest_name,
            "worktree_create": self.worktree_create,
            "worktree_remove": self.worktree_remove,
            "worktree_restore": self.worktree_restore,
            "operator_usage": self.operator_usage,
            "claude_subscription_usage": self.claude_subscription_usage,
            "codex_subscription_usage": self.codex_subscription_usage,
            "client_log_upload": self.client_log_upload,
            "model_list": self.model_list,
            "issue_list": self.issue_list,
            "issue_get": self.issue_get,
            "issue_create": self.issue_create,
            "agent_capabilities": self.agent_capabilities,
            "ccmgr_status": self.ccmgr_status,
            "ccmgr_ensure": self.ccmgr_ensure,
            "codex_status": self.codex_status,
            "subagent_settings_get": self.subagent_settings_get,
            "subagent_settings_set": self.subagent_settings_set,
        }
    def set_ccmgr(self, ccmgr: CcMgrHost) -> None:
        self.ccmgr = ccmgr

    @staticmethod
    def _fs_identity(ctx: AuthContext, method: str):
        """读写 operator 目录的方法以 operator 身份执行（见 :data:`OPERATOR_FS_RPC_METHODS`）。

        换成 operator 身份后由内核按普通用户检查：别人的 0700 目录一律 EACCES，新建的文件天生归 operator。
        """
        operator = ctx.operator
        if method not in OPERATOR_FS_RPC_METHODS or operator is None:
            return contextlib.nullcontext()
        if fs_identity.enabled() and (operator.unix_uid is None or operator.unix_gid is None):
            raise RpcError("operator has no unix identity on this node", "isolation_identity_missing", 503)
        return fs_identity.as_operator(operator.unix_uid, operator.unix_gid)

    def dispatch(self, ctx: AuthContext, method: str, params: Any) -> Any:
        handler = self._methods.get(method)
        if not handler:
            status = 404 if method.startswith("admin_") else 400
            # 未知方法单独记一行：它多半是客户端与服务端版本对不上，是访问日志答不出的
            # 「调了哪个方法」里最值得知道的一种。
            log.warning("rpc unknown method=%s", method)
            raise RpcError(f"unknown method {method}", "unknown_method", status)
        clean = _params(params)
        # 唯一的注入点：进入 handler 前把 operator/session 压进日志上下文，
        # 后面所有 log.info 自动带上，不必改各调用点（见 awb_common.log_context）。
        with bind_log_context(
            operator=ctx.operator.username if ctx.operator is not None else None,
            session=_session_hint(clean),
        ):
            # 失败的 RPC 在**唯一**的汇聚点记一行，带方法名与错误码。
            # 访问日志只留 `POST /rpc 400`，答不出调的是哪个方法；这里是全链路唯一同时
            # 知道 method 与 operator 的地方，所以补在这里而不是散到每个 handler 里。
            started = time.perf_counter()
            try:
                with self._fs_identity(ctx, method):
                    return handler(ctx, clean)
            except RpcError as error:
                log.warning(
                    "rpc failed method=%s code=%s status=%s elapsedMs=%d",
                    method,
                    error.code,
                    error.http_status,
                    int((time.perf_counter() - started) * 1000),
                )
                raise

    # --- models / capabilities (gateway probe) ---

    def model_list(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        return modelsmod.list_models(operator=ctx.operator)

    def _resolve_oneshot_engine(self, params: dict[str, Any]) -> str:
        """辅助调用的 agent 参数 → 平台引擎名。agent 必填且必须是已知引擎，不静默
        纠正：缺省成 claude 的话，Codex 会话的碎活会花掉平台 Claude 凭证。
        """
        agent = str(params.get("agent") or "").strip()
        if agent not in AGENT_KINDS:
            raise RpcError(f"agent required, one of: {' | '.join(AGENT_KINDS)}", "bad_params")
        return ENGINE_CODEX if agent == "codex" else ENGINE_CLAUDE

    def model_oneshot(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """单次文本补全，给桌面的辅助功能（提交信息生成等）用。

        params: prompt / agent 必填，model / max_tokens 可选。返回
        `{text, model, elapsedMs}`。不是聊天通道：无工具、无流式、无上下文，
        prompt / max_tokens / 输出长度都有上限，并走独立限流桶。

        ``agent`` 决定用哪个引擎的目录、辅助模型标记、凭证与 wire 协议（Claude
        讲 Anthropic Messages，Codex 讲 Responses）。
        """
        require_operator(ctx)
        assert ctx.operator is not None
        from awb_node.model_oneshot import OneShotError, run_oneshot

        try:
            return run_oneshot(
                self.store,
                ctx.operator,
                prompt=params.get("prompt"),
                model=params.get("model"),
                max_tokens=params.get("max_tokens"),
                engine=self._resolve_oneshot_engine(params),
            )
        except OneShotError as e:
            raise RpcError(e.message, e.code, e.http_status) from e

    def agent_capabilities(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """一个引擎的模型目录 / 权限档 / 二进制路径。

        ``agent`` 必填（``claude-code`` | ``codex``）。缺省成 claude-code 的话，
        codex 会话会拿到一份 Claude 的模型表和权限档，界面上看起来正常，选中的
        模型在 codex 那边根本不存在 —— 失败发生在发第一条消息的时候，离这里很远。
        """
        require_operator(ctx)
        agent = str(params.get("agent") or "").strip()
        if agent not in AGENT_KINDS:
            raise RpcError(
                f"agent required, one of: {' | '.join(AGENT_KINDS)}", "bad_params"
            )
        return modelsmod.agent_capabilities(agent, operator=ctx.operator)

    # --- identity ---

    def whoami(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        if ctx.kind == "admin":
            return {"kind": "admin", "role": "admin"}
        require_operator(ctx)
        op = ctx.operator
        assert op is not None
        return {
            "kind": "operator",
            "operator_id": op.id,
            "name": op.name,
            "display_name": op.display_name,
            "personal_root": op.personal_root,
        }

    # --- usage ---

    def operator_usage(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """Operator 查自己的模型用量（桌面端用量面板读回）。

        admin_operator_usage 是管理员口径（可查任意 operator）；这里是
        登录 operator 只读自己的用量。``slim=true`` 走桌面用量页的瘦身口径，
        只返回它真正渲染的日/小时序列；``history=true`` 再带「用量历史」页的按引擎
        与按会话两组，见 store.operator_usage。
        """
        require_operator(ctx)
        assert ctx.operator is not None
        try:
            days = int(params.get("days") or 30)
        except (TypeError, ValueError) as e:
            raise RpcError("invalid days", "bad_params") from e
        data = self.store.operator_usage(
            ctx.operator.name,
            days=days,
            slim=bool(params.get("slim")),
            history=bool(params.get("history")),
        )
        if not data:
            raise RpcError("operator not found", "not_found", 404)
        return data

    def claude_subscription_usage(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """这个用户分到的 Claude 订阅账号的余量（5h / 周限）+ 本账号在当前 5h 档的 token 额度。

        订阅那份是这个订阅账号上所有人共用的（节点挂了账号池时按用户分号，见
        ``subscription_pool``），``myQuota`` 是登录账号自己的。平台额度按管理员配置的每日时刻表计算，与订阅重置点独立。token 不出节点。
        """
        require_operator(ctx)
        assert ctx.operator is not None
        from awb_common.engine import ENGINE_CLAUDE, engine_auth, subscription_pool
        from awb_common.quota import token as token_quota

        force = bool(params.get("force") or params.get("refresh"))
        snapshot = engine_auth.subscription_usage_snapshot(
            force=force, account=subscription_pool.current(ENGINE_CLAUDE, ctx.operator.id)
        )
        status = token_quota.status(ctx.operator, self.store)
        my_quota = (
            {
                # 与 fiveHour / sevenDay 同形状，桌面复用同一套解析和进度条。
                "utilization": status["utilization"],
                "resetsAt": status["resetsAt"],
                "severity": None,
                "used": status["used"],
                "limit": status["limit"],
                # 个人额度这一档的起点，来自管理员配置的统一时刻表。
                "windowStart": status["windowStart"],
            }
            if status["limit"]
            else None
        )
        return {**snapshot, "myQuota": my_quota}

    def codex_subscription_usage(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """节点代查 Codex(ChatGPT)订阅余量,形状对齐
        ``chatgpt.com/backend-api/wham/usage``:``rate_limit.primary_window`` /
        ``secondary_window`` + ``plan_type`` + ``credits``。桌面侧解析与渲染读这个形状。

        数据来自这个用户分到的那份平台 codex 登录(``codex_auth.usage_snapshot``,180 s
        缓存;账号池见 ``subscription_pool``),不经 operator 的 daemon。网关模式下没有订阅对象,取不到时如实报不可用,不伪造 0 值。

        ``myQuota``(本账号在当前 5 小时档的 token 额度)是平台自己的额度闸,按
        operator 汇总 ``turns`` 表用量,两个引擎烧的是同一个每人 5 小时预算(见
        ``/codex-app-server`` 的 ``send_gate``)。
        """
        require_operator(ctx)
        assert ctx.operator is not None
        from awb_common.engine import ENGINE_CODEX, codex_auth, engine_auth, subscription_pool
        from awb_common.quota import token as token_quota

        status = token_quota.status(ctx.operator, self.store)
        my_quota = (
            {
                "utilization": status["utilization"],
                "resetsAt": status["resetsAt"],
                "severity": None,
                "used": status["used"],
                "limit": status["limit"],
                # 与 claude_subscription_usage 的 myQuota 同形，桌面两张卡片解析同一条路。
                "windowStart": status["windowStart"],
            }
            if status["limit"]
            else None
        )

        unavailable = {
            "available": False,
            "reason": "",
            "rate_limit": None,
            "plan_type": None,
            "credits": None,
            "myQuota": my_quota,
        }
        if engine_auth.get_mode(ENGINE_CODEX) != engine_auth.MODE_SUBSCRIPTION:
            # 网关模式下取不到订阅快照是预期稳态，客户端会周期轮询，不留日志。
            unavailable["reason"] = "gateway_mode_no_subscription"
            return unavailable
        usage = codex_auth.usage_snapshot(subscription_pool.current(ENGINE_CODEX, ctx.operator.id))
        if usage is None:
            unavailable["reason"] = "codex_usage_unavailable"
            return unavailable
        return {"available": True, "reason": "", **usage, "myQuota": my_quota}

    # --- 客户端日志上报 ---

    def client_log_upload(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """接收桌面端上报的一批**已脱敏**日志，转给控制面存进对象存储。

        脱敏在客户端做（白名单，deny-by-default）；形状与体量由控制面校验。
        登录本身就是授权：能拿到 operator token 才能上报。节点不持有对象存储凭证，所以只做转发，
        用节点自己的凭证认证；落的归属是 ``ctx.operator.name``（= 控制面 user_id）。
        """
        require_operator(ctx)
        assert ctx.operator is not None
        from awb_node.agent import NodeAgentError, post_json
        from awb_node.node_credential import resolve_credential

        base = str(getattr(self.settings, "control_plane_url", "") or "").rstrip("/")
        if not base:
            raise RpcError("client log upload needs a control plane", "client_log_unavailable", 503)
        body = {
            "node_id": str(getattr(self.settings, "node_id", "") or ""),
            "operator": ctx.operator.name,
            "params": params,
        }
        try:
            response = post_json(f"{base}/node/client-logs", body, resolve_credential(self.settings), timeout=30.0)
        except NodeAgentError as e:
            if e.status == 400 and e.code.startswith("client_log_"):
                raise RpcError(e.detail or "client log rejected", e.code, 400) from e
            raise RpcError(f"client log upload failed: {e}", "client_log_unavailable", 503) from e
        return response.get("result") or {}

    # --- workspace ---

    def issue_list(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        from awb_node.tools import gitlab_issues

        return gitlab_issues.list_issues(ctx.operator)

    def issue_get(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        from awb_node.tools import gitlab_issues

        try:
            number = int(params.get("number") or 0)
        except (TypeError, ValueError) as e:
            raise RpcError("number required", "bad_params") from e
        return gitlab_issues.get_issue(ctx.operator, number)

    def issue_create(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        from awb_node.tools import gitlab_issues

        public_name = params.get("public_name")
        return gitlab_issues.create_issue(
            ctx.operator,
            title=str(params.get("title") or ""),
            body=str(params.get("body") or params.get("description") or ""),
            issue_type=str(params.get("type") or ""),
            public_name=str(public_name).strip() if isinstance(public_name, str) else None,
        )

    def workspace_list(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        items = self.store.list_workspaces(ctx.operator)
        return {
            "workspaces": [
                {"id": w.id, "name": w.name, "path": w.path, "created_at": w.created_at}
                for w in items if self._workspace_visible(ctx, w)
            ]
        }

    def workspace_create(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        name = str(params.get("name") or "").strip()
        if not name:
            raise RpcError("name required", "bad_params")
        try:
            w = self.store.create_workspace(ctx.operator, name)
        except ValueError as e:
            raise RpcError(str(e), "workspace_error") from e
        return {"id": w.id, "name": w.name, "path": w.path, "created_at": w.created_at}

    def workspace_delete(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """永久删除当前 operator 自己的工作区（账本行 + 磁盘目录）。

        不可逆，所以要求 ``confirm_name`` 与目标工作区名全等；``default`` 永不可删。
        """
        require_operator(ctx)
        assert ctx.operator is not None
        key = str(params.get("name") or params.get("id") or "").strip()
        if not key:
            raise RpcError("name or id required", "bad_params")
        w = self.store.get_workspace(ctx.operator, key)
        if not w:
            raise RpcError("workspace not found", "not_found", 404)
        if w.name in PROTECTED_WORKSPACE_NAMES:
            raise RpcError(f"workspace {w.name} cannot be deleted", "forbidden", 403)
        confirm = str(params.get("confirm_name") or "").strip()
        if confirm != w.name:
            raise RpcError("confirm_name must match workspace name", "bad_params")
        try:
            deleted = self.store.delete_workspace(ctx.operator, w.id)
        except ValueError as e:
            raise RpcError(str(e), "workspace_error") from e
        if not deleted:
            raise RpcError("workspace not found", "not_found", 404)
        return {"id": deleted.id, "name": deleted.name, "deleted": True}

    def workspace_get(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        key = str(params.get("name") or params.get("id") or "").strip()
        if not key:
            raise RpcError("name or id required", "bad_params")
        w = self.store.get_workspace(ctx.operator, key)
        if not w or not self._workspace_visible(ctx, w):
            raise RpcError("workspace not found", "not_found", 404)
        return {"id": w.id, "name": w.name, "path": w.path, "created_at": w.created_at}

    def workspace_exec(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """One-shot workspace shell for desktop /cmd. Isolation matches /term."""
        require_operator(ctx)
        assert ctx.operator is not None
        from awb_node.workspace.workspace_exec import run_workspace_command

        cmd = str(params.get("cmd") or params.get("cmdLine") or params.get("command") or "")
        rel = str(params.get("cwd") or params.get("path") or "")
        root = self._workspace_root(ctx, params)
        stderr_tail_bytes = params.get("stderr_tail_bytes", 0)
        if type(stderr_tail_bytes) is not int or not 0 <= stderr_tail_bytes <= 4096:
            raise RpcError("stderr_tail_bytes must be an integer between 0 and 4096", "invalid_argument", 400)
        return run_workspace_command(
            self.settings,
            ctx.operator,
            root,
            cmd,
            rel_cwd=rel,
            stderr_tail_bytes=stderr_tail_bytes,
        )

    def workspace_exec_syntax(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """只做语法检查的 workspace_exec：同一个 shell 以 ``-n`` 解析命令，不执行。

        单开方法而不是给 workspace_exec 加开关：旧 Server 不认开关会把命令真跑一遍，
        不认方法只会报错，桌面据此按「没法检查」处理。
        """
        require_operator(ctx)
        assert ctx.operator is not None
        from awb_node.workspace.workspace_exec import run_workspace_command

        cmd = str(params.get("cmd") or "")
        rel = str(params.get("cwd") or "")
        root = self._workspace_root(ctx, params)
        return run_workspace_command(
            self.settings,
            ctx.operator,
            root,
            cmd,
            rel_cwd=rel,
            syntax_only=True,
        )

    def review_evidence(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """AWB /review 第一眼 git 证据（status + 带上限 diff，脱敏）。

        params: workspace / workspace_name（必填），cwd / path 可选（工作区相对
        子目录，工作树会话传 `.kwork-worktrees/<name>`）。返回结构对齐桌面
        ReviewWorkspaceEvidence，桌面直接喂给 buildReviewPrompt。
        """
        root = self._workspace_root(ctx, params)
        rel = str(params.get("cwd") or params.get("path") or "").strip()
        target = root
        if rel and rel not in (".", "/"):
            try:
                target = fsmod.resolve_under(
                    root,
                    rel,
                    personal_root=Path(ctx.operator.personal_root) if ctx.operator else None,
                )
            except fsmod.FsError as e:
                raise RpcError(e.message, e.code) from e
        from awb_node.git.review_evidence import collect_git_evidence

        uid, gid = self._owner_ids(ctx)

        try:
            return collect_git_evidence(target, uid=uid, gid=gid)
        except Exception as e:  # noqa: BLE001 —— 证据读取尽力而为，失败给摘要而非 500
            return {
                "dirty": False,
                "total_files": 0,
                "staged_files": 0,
                "unstaged_files": 0,
                "untracked_files": 0,
                "disabled_reason": "unknown",
                "disabled_message": str(e)[:500],
                "diffs": {"staged": [], "unstaged": []},
                "capped": {"staged": None, "unstaged": None},
                "sensitive_files_omitted": 0,
                "branch": None,
                "head_oid": None,
                "branch_name": None,
                "repo_root": None,
                "is_git_repo": False,
            }

    def _workspace_git_runner(self, ctx: AuthContext, workspace: Path):
        if not ctx.actor_id or ctx.operator is None:
            return None
        from subprocess import CompletedProcess, TimeoutExpired

        from awb_common.fs_identity import root_only
        from awb_node.git.git_exec import _spawn_operator, build_git_env
        from awb_node.team.repos import WORKTREES_DIR, worksite_git_views

        operator = ctx.operator

        @root_only
        def run(cwd, args, *, timeout, stdin, extra_env, **kwargs):
            jail = workspace
            tree_root = workspace / WORKTREES_DIR
            if cwd.is_relative_to(tree_root):
                parts = cwd.relative_to(workspace).parts
                if len(parts) >= 3:
                    jail = workspace.joinpath(*parts[:3])
            views = worksite_git_views(self.settings, operator, workspace, cwd)
            command = ["git", *args]
            out, err, code, timed_out, truncated = _spawn_operator(
                self.settings, operator, command, cwd=cwd, env={**build_git_env(self.settings, operator), **extra_env},
                stdin_bytes=stdin or b"", timeout=timeout, stdout_cap=512 * 1024 + 1,
                writable_root=jail, workspace_git_views=views,
            )
            if timed_out or truncated:
                raise TimeoutExpired(command, timeout)
            return CompletedProcess(command, code if code is not None else -1, out, err)
        return run

    def git_status(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """File-tree decorations: porcelain kind map, no diffs.

        params: workspace / workspace_name（必填），cwd / path 可选（工作区相对
        子目录，工作树会话传 `.kwork-worktrees/<name>`）。失败返回空列表，
        不把文件树打挂。
        """
        root = self._workspace_root(ctx, params)
        rel = str(params.get("cwd") or params.get("path") or "").strip()
        target = root
        if rel and rel not in (".", "/"):
            try:
                target = fsmod.resolve_under(
                    root,
                    rel,
                    personal_root=Path(ctx.operator.personal_root) if ctx.operator else None,
                )
            except fsmod.FsError as e:
                raise RpcError(e.message, e.code) from e
        from awb_node.git.git_status import collect_git_status, using_runner

        uid, gid = self._owner_ids(ctx)

        try:
            with using_runner(self._workspace_git_runner(ctx, root)):
                return collect_git_status(target, uid=uid, gid=gid)
        except Exception:  # noqa: BLE001 —— 装饰失败就空着，文件树照常
            return {"is_git_repo": False, "files": [], "truncated": False}

    def git_check_ignore(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """File-tree ignored greying: ``git check-ignore`` on listed paths.

        params: workspace / workspace_name（必填），cwd / path 可选（工作区相对
        子目录），paths 为工作树相对路径数组。失败返回空列表，不把文件树打挂。
        """
        root = self._workspace_root(ctx, params)
        rel = str(params.get("cwd") or params.get("path") or "").strip()
        target = root
        if rel and rel not in (".", "/"):
            try:
                target = fsmod.resolve_under(
                    root,
                    rel,
                    personal_root=Path(ctx.operator.personal_root) if ctx.operator else None,
                )
            except fsmod.FsError as e:
                raise RpcError(e.message, e.code) from e
        raw_paths = params.get("paths")
        paths = raw_paths if isinstance(raw_paths, list) else []
        from awb_node.git.git_status import collect_git_check_ignore, using_runner

        uid, gid = self._owner_ids(ctx)

        try:
            with using_runner(self._workspace_git_runner(ctx, root)):
                return collect_git_check_ignore(target, [str(p) for p in paths], uid=uid, gid=gid)
        except Exception:  # noqa: BLE001 —— 置灰失败就当没有 ignored
            return {"paths": [], "truncated": False}

    def git_exec(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """桌面「审查」面板的 git 执行通道（读 + 写，以 operator 身份）。

        params: workspace / workspace_name（必填），argv 或 commands（二选一），
        cwd（工作区相对子目录，工作树会话传 `.kwork-worktrees/<name>`），
        stdin / timeout_sec / max_stdout_bytes 可选。commands 是同白名单的
        argv 数组，一座沙箱里顺序执行。
        """
        require_operator(ctx)
        assert ctx.operator is not None
        root = self._workspace_root(ctx, params)
        from awb_node.git.git_exec import GitExecError, run_git_exec

        stdin = params.get("stdin")
        try:
            return run_git_exec(
                self.settings,
                ctx.operator,
                root,
                argv=params.get("argv"),
                commands=params.get("commands"),
                rel_cwd=str(params.get("cwd") or params.get("path") or ""),
                stdin=stdin if stdin is None else str(stdin),
                timeout_sec=params.get("timeout_sec") or params.get("timeoutSec"),
                max_stdout_bytes=params.get("max_stdout_bytes") or params.get("maxStdoutBytes"),
            )
        except GitExecError as e:
            raise RpcError(e.message, e.code) from e
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e

    # --- savepoints (AWB Codex 文件回退, 见 awb_node/git/savepoints.py) ---
    #
    # 协议只收语义参数(会话 / 种类 / 锚点 / 路径), 不收 argv 或 env: 快照用的是
    # 管道级 git 命令, 放开 argv 等于给客户端一个绕过 git_exec 白名单的口子, 而
    # 允许客户端设 GIT_* 会直接改掉索引 / 对象库的位置。命令与环境的决定权全在
    # savepoints.py。

    def _savepoint_repo_root(self, ctx: AuthContext, params: dict[str, Any]) -> Path:
        """工作树仓库根: workspace + cwd(工作树会话传 `.kwork-worktrees/<name>`)。

        快照链挂在**仓库根**上, 所以这里必须按 cwd 解析而不是一律取 workspace 根 —
        否则工作树会话的 savepoint 会落到主工作区, 回退的基线与实际改动位置对不上。
        复用 git_exec 的同一套边界校验(resolve_exec_cwd)。
        """
        workspace_root = self._workspace_root(ctx, params)
        assert ctx.operator is not None
        from awb_node.git.git_exec import GitExecError, resolve_exec_cwd

        try:
            return resolve_exec_cwd(
                workspace_root,
                str(params.get("cwd") or params.get("path") or ""),
                Path(ctx.operator.personal_root),
            )
        except GitExecError as e:
            raise RpcError(e.message, e.code) from e

    def savepoint_capture(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """在当前工作区打一个 savepoint, 追加到该会话的隐藏 ref 链。

        params: workspace(必填), session_id, kind, label?, anchor?,
        baseline_commit?, skip_if_tree_equals?, extra_meta?。
        """
        require_operator(ctx)
        assert ctx.operator is not None
        root = self._savepoint_repo_root(ctx, params)
        from awb_node.git.savepoints import SavepointError, capture

        extra_meta = params.get("extra_meta")
        try:
            return capture(
                root,
                ctx.operator,
                session_id=params.get("session_id") or params.get("sessionId"),
                kind=str(params.get("kind") or ""),
                label=str(params.get("label") or ""),
                anchor=params.get("anchor") or None,
                baseline_commit=params.get("baseline_commit") or params.get("baselineCommit") or None,
                extra_meta=extra_meta if isinstance(extra_meta, dict) else None,
                skip_if_tree_equals=params.get("skip_if_tree_equals")
                or params.get("skipIfTreeEquals")
                or None,
            )
        except SavepointError as e:
            raise RpcError(e.message, e.code) from e

    def savepoint_marker(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """追加一个只带元数据的链记录(gap / rollback), 复用链尖的 tree。"""
        require_operator(ctx)
        assert ctx.operator is not None
        root = self._savepoint_repo_root(ctx, params)
        from awb_node.git.savepoints import SavepointError, marker

        extra_meta = params.get("extra_meta")
        try:
            commit = marker(
                root,
                ctx.operator,
                session_id=params.get("session_id") or params.get("sessionId"),
                kind=str(params.get("kind") or ""),
                label=str(params.get("label") or ""),
                anchor=params.get("anchor") or None,
                extra_meta=extra_meta if isinstance(extra_meta, dict) else None,
            )
            return {"commit": commit}
        except SavepointError as e:
            raise RpcError(e.message, e.code) from e

    def savepoint_list(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """读该会话的 savepoint 链(最新在前)。"""
        require_operator(ctx)
        assert ctx.operator is not None
        root = self._savepoint_repo_root(ctx, params)
        from awb_node.git.savepoints import SavepointError, list_savepoints

        try:
            entries = list_savepoints(
                root,
                ctx.operator,
                params.get("session_id") or params.get("sessionId"),
            )
            return {"entries": entries}
        except SavepointError as e:
            raise RpcError(e.message, e.code) from e

    def savepoint_changed_paths(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """回退预览:当前工作区与 target_commit 不同的路径 + 行数增减。

        返回 ``{"paths": [...], "insertions": N, "deletions": N}``;方向是
        worktree → target(即回退将执行的方向),行数无需对调。
        """
        require_operator(ctx)
        assert ctx.operator is not None
        root = self._savepoint_repo_root(ctx, params)
        from awb_node.git.savepoints import SavepointError, diff_worktree_vs_commit

        try:
            return diff_worktree_vs_commit(
                root,
                ctx.operator,
                str(params.get("target_commit") or params.get("targetCommit") or ""),
            )
        except SavepointError as e:
            raise RpcError(e.message, e.code) from e

    def savepoint_restore(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """把工作区回退到 target_commit 的 tree 状态。

        params: workspace(必填), session_id, target_commit, paths[]。
        paths 省略时回退**所有**与目标 tree 不同的路径(回退的常规形态);
        目标 tree 里没有的路径按删除处理。索引不动, `git status` 仍说真话。
        """
        require_operator(ctx)
        assert ctx.operator is not None
        root = self._savepoint_repo_root(ctx, params)
        from awb_node.git.savepoints import SavepointError, restore_paths

        paths = params.get("paths")
        if paths is not None and not isinstance(paths, list):
            raise RpcError("paths must be an array when provided", "bad_params")
        try:
            return restore_paths(
                root,
                ctx.operator,
                session_id=params.get("session_id") or params.get("sessionId"),
                target_commit=str(
                    params.get("target_commit") or params.get("targetCommit") or ""
                ),
                paths=None if paths is None else [str(p) for p in paths],
            )
        except SavepointError as e:
            raise RpcError(e.message, e.code) from e

    def savepoint_delete(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """删掉该会话的 savepoint 链(会话删除 / 清理)。"""
        require_operator(ctx)
        assert ctx.operator is not None
        root = self._savepoint_repo_root(ctx, params)
        from awb_node.git.savepoints import SavepointError, delete_session_savepoints

        try:
            removed = delete_session_savepoints(
                root,
                ctx.operator,
                params.get("session_id") or params.get("sessionId"),
            )
            return {"removed": removed}
        except SavepointError as e:
            raise RpcError(e.message, e.code) from e

    # --- fs ---

    def _workspace_visible(self, ctx: AuthContext, workspace: Any) -> bool:
        if not ctx.actor_id:
            return True
        root = Path(ctx.operator.personal_root).resolve() / "workspaces"
        path = Path(workspace.path).resolve()
        return (path.parent == root and path.name == workspace.name
                and workspace.name not in ctx.workspace_denied and not is_team_chat_workspace(workspace.name))

    def _workspace_root(self, ctx: AuthContext, params: dict[str, Any]) -> Path:
        require_operator(ctx)
        assert ctx.operator is not None
        ws_key = str(params.get("workspace") or params.get("workspace_name") or "").strip()
        if not ws_key:
            raise RpcError("workspace required", "bad_params")
        w = self.store.get_workspace(ctx.operator, ws_key)
        if not w or not self._workspace_visible(ctx, w):
            raise RpcError("workspace not found", "not_found", 404)
        root = Path(w.path).resolve()
        personal = Path(ctx.operator.personal_root).resolve()
        try:
            root.relative_to(personal)
        except ValueError as e:
            raise RpcError("workspace outside personal root", "fs_path_escape") from e
        try:
            fsmod.assert_not_operator_state(root, personal)
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e
        try:
            info = root.stat()
        except FileNotFoundError as e:
            raise RpcError("workspace unavailable: registered directory is missing", "workspace_missing", 404) from e
        except OSError as e:
            raise RpcError("workspace unavailable: directory cannot be accessed", "workspace_unavailable", 403) from e
        if not stat.S_ISDIR(info.st_mode):
            raise RpcError("workspace unavailable: registered path is not a directory", "workspace_missing", 404)
        return root

    def fs_list(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        root = self._workspace_root(ctx, params)
        rel = str(params.get("path") or "")
        try:
            return fsmod.fs_list(
                root,
                rel,
                personal_root=Path(ctx.operator.personal_root) if ctx.operator else None,
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e

    def fs_tree(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """One-shot workspace walk for desktop @ / finder (cap + ignore)."""
        root = self._workspace_root(ctx, params)
        rel = str(params.get("path") or "")
        cap = params.get("cap")
        max_depth = params.get("max_depth")
        max_bytes = params.get("max_bytes")
        uid, gid = self._owner_ids(ctx)
        try:
            return fsmod.fs_tree(
                root,
                rel=rel,
                cap=int(cap) if cap is not None else fsmod.FS_TREE_MAX_ITEMS,
                max_depth=int(max_depth)
                if max_depth is not None
                else fsmod.FS_TREE_MAX_DEPTH,
                personal_root=Path(ctx.operator.personal_root) if ctx.operator else None,
                uid=uid,
                gid=gid,
                max_bytes=int(max_bytes) if max_bytes is not None else None,
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e
        except (TypeError, ValueError) as e:
            raise RpcError("invalid cap/max_depth/max_bytes", "bad_params") from e

    def fs_grep(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """Workspace-wide content search for the desktop search panel."""
        root = self._workspace_root(ctx, params)
        rel = str(params.get("path") or "")
        pattern = str(params.get("pattern") or "")
        max_matches = params.get("max_matches")
        uid, gid = self._owner_ids(ctx)
        try:
            return fsmod.fs_grep(
                root,
                rel=rel,
                pattern=pattern,
                case_sensitive=bool(params.get("case_sensitive")),
                max_matches=int(max_matches) if max_matches is not None else 200,
                uid=uid,
                gid=gid,
                personal_root=Path(ctx.operator.personal_root) if ctx.operator else None,
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e
        except (TypeError, ValueError) as e:
            raise RpcError("invalid max_matches", "bad_params") from e

    def fs_read(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        root = self._workspace_root(ctx, params)
        rel = str(params.get("path") or "")
        if not rel:
            raise RpcError("path required", "bad_params")
        try:
            return fsmod.fs_read(
                root,
                rel,
                personal_root=Path(ctx.operator.personal_root) if ctx.operator else None,
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e

    def personal_stat(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """Stat one absolute path inside the operator's personal root.

        桌面聊天里点文件用它。Claude 常往工作区之外、但仍属于这个 operator 的地方
        写东西（``~/.claude/skills``、``~/tmp``、另一个工作区），``fs_stat`` 的根钉在
        单个工作区上够不着。归属判定在 :func:`fsmod.resolve_under_personal`：个人根
        之外和 ``state`` 运行时目录一律 ``fs_path_escape``。
        """
        require_operator(ctx)
        assert ctx.operator is not None
        path = str(params.get("path") or "").strip()
        try:
            return fsmod.personal_stat(ctx.operator.personal_root, path)
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e

    def _owner_ids(self, ctx: AuthContext) -> tuple[int | None, int | None]:
        """Operator unix uid/gid so Claude (non-root) can write workspace files."""
        op = ctx.operator
        if op is None:
            return None, None
        return op.unix_uid, op.unix_gid

    def _quota_check(self, ctx: AuthContext, delta: int = 0) -> None:
        """L1 gate: reject writes that would push the personal workspace over quota."""
        if ctx.operator is None:
            return
        from awb_common.quota import disk as quota_mod

        try:
            quota_mod.ensure_can_write(ctx.operator, self.settings, delta=delta)
        except quota_mod.QuotaError as e:
            raise RpcError(e.message, e.code, 403) from e

    def _quota_invalidate(self, ctx: AuthContext) -> None:
        """Drop the cached usage after a server-side write/delete changes size."""
        if ctx.operator is None:
            return
        from awb_common.quota import disk as quota_mod

        quota_mod.invalidate(ctx.operator.personal_root)

    @staticmethod
    def _payload_delta(raw: Any) -> int:
        """Approx decoded byte length of a base64 string / bytes payload."""
        if isinstance(raw, (bytes, bytearray)):
            return len(raw)
        if isinstance(raw, str):
            import base64

            try:
                return len(base64.b64decode(raw))
            except Exception:
                return len(raw)
        return 0

    def fs_write(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        root = self._workspace_root(ctx, params)
        rel = str(params.get("path") or "")
        if "content" not in params:
            raise RpcError("content required", "bad_params")
        content = params.get("content")
        if not isinstance(content, str):
            raise RpcError("content must be string", "bad_params")
        expected_target_id = params.get("expected_target_id")
        if expected_target_id is not None and not isinstance(expected_target_id, str):
            raise RpcError("expected_target_id must be string", "bad_params")
        self._quota_check(ctx, len(content.encode("utf-8")))
        uid, gid = self._owner_ids(ctx)
        try:
            result = fsmod.fs_write(
                root,
                rel,
                content,
                expected_target_id=expected_target_id,
                owner_uid=uid,
                owner_gid=gid,
                personal_root=Path(ctx.operator.personal_root) if ctx.operator else None,
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e
        self._quota_invalidate(ctx)
        return result

    def fs_write_bytes(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """Write base64-encoded binary content into workspace path."""
        import base64

        root = self._workspace_root(ctx, params)
        rel = str(params.get("path") or "")
        if not rel:
            raise RpcError("path required", "bad_params")
        b64 = params.get("content_base64")
        if b64 is None:
            b64 = params.get("content")
        if not isinstance(b64, str):
            raise RpcError("content_base64 required (base64 string)", "bad_params")
        try:
            data = base64.b64decode(b64, validate=False)
        except Exception as e:
            raise RpcError("invalid base64 content", "bad_params") from e
        # soft cap: 50 MiB decoded (multipart upload preferred for larger)
        if len(data) > 50 * 1024 * 1024:
            raise RpcError("file too large for fs_write_bytes (max 50MiB)", "fs_too_large", 413)
        self._quota_check(ctx, len(data))
        uid, gid = self._owner_ids(ctx)
        try:
            result = fsmod.fs_write_bytes(
                root,
                rel,
                data,
                owner_uid=uid,
                owner_gid=gid,
                personal_root=Path(ctx.operator.personal_root) if ctx.operator else None,
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e
        self._quota_invalidate(ctx)
        return result

    def fs_mkdir(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        root = self._workspace_root(ctx, params)
        rel = str(params.get("path") or "")
        uid, gid = self._owner_ids(ctx)
        try:
            return fsmod.fs_mkdir(
                root,
                rel,
                owner_uid=uid,
                owner_gid=gid,
                personal_root=Path(ctx.operator.personal_root) if ctx.operator else None,
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e

    def fs_rename(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        root = self._workspace_root(ctx, params)
        from_rel = str(params.get("from_path") or params.get("from") or "")
        to_rel = str(params.get("to_path") or params.get("to") or "")
        if not from_rel or not to_rel:
            raise RpcError("from_path and to_path required", "bad_params")
        try:
            return fsmod.fs_rename(
                root,
                from_rel,
                to_rel,
                personal_root=Path(ctx.operator.personal_root) if ctx.operator else None,
            )
        except fsmod.FsError as e:
            status = 409 if e.code == "fs_target_exists" else 400
            if e.code == "fs_not_found":
                status = 404
            raise RpcError(e.message, e.code, status) from e

    def fs_delete(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        root = self._workspace_root(ctx, params)
        rel = str(params.get("path") or "")
        try:
            result = fsmod.fs_delete(
                root,
                rel,
                personal_root=Path(ctx.operator.personal_root) if ctx.operator else None,
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e
        self._quota_invalidate(ctx)
        return result

    def fs_extract_archive(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """Extract a workspace-relative .zip into the workspace (optionally under dest_prefix)."""
        root = self._workspace_root(ctx, params)
        rel = str(params.get("path") or params.get("archive") or "").strip()
        if not rel:
            raise RpcError("path required (workspace-relative .zip)", "bad_params")
        dest_prefix = str(params.get("dest_prefix") or params.get("dest") or "").strip()
        delete_archive = bool(params.get("delete_archive") or params.get("delete") or False)
        # Compressed upload size and expanded bytes share the platform upload cap;
        # personal workspace quota is checked before and during extraction.
        upload_limit = fsmod._default_archive_max_bytes()
        self._quota_check(ctx, 0)
        uid, gid = self._owner_ids(ctx)
        try:
            result = fsmod.fs_extract_archive(
                root,
                rel,
                dest_prefix=dest_prefix,
                delete_archive=delete_archive,
                max_bytes=upload_limit,
                capacity_check=lambda delta: self._quota_check(ctx, delta),
                personal_root=Path(ctx.operator.personal_root) if ctx.operator else None,
                owner_uid=uid,
                owner_gid=gid,
            )
        except fsmod.FsError as e:
            status = 413 if e.code == "fs_too_large" else 400
            if e.code == "fs_not_found":
                status = 404
            raise RpcError(e.message, e.code, status) from e
        self._quota_invalidate(ctx)
        return result

    # --- sessions / turns ---

    def session_create(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        ws_key = str(params.get("workspace") or params.get("workspace_name") or "").strip()
        if not ws_key:
            raise RpcError("workspace required", "bad_params")
        w = self.store.get_workspace(ctx.operator, ws_key)
        if not w:
            raise RpcError("workspace not found", "not_found", 404)
        title = str(params.get("title") or "")
        # engine 必填：缺省成 claude 的话，一条 codex 会话会带着 engine='claude' 落库，
        # 之后每一处按它分流的判断（用量归属、resume id 归一化）都静默走进 Claude 分支
        # ——不报错，只是全程记错账。合法性由 store.create_session 校验（未知取值抛
        # ValueError → session_error），不在这里补第二道判断。
        engine = str(params.get("engine") or "").strip()
        if not engine:
            raise RpcError("engine required", "bad_params")
        try:
            return self.store.create_session(ctx.operator, w, title=title, engine=engine)
        except ValueError as e:
            raise RpcError(str(e), "session_error") from e

    def session_get(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        sid = str(params.get("session_id") or params.get("id") or "").strip()
        if not sid:
            raise RpcError("session_id required", "bad_params")
        s = self.store.get_session(ctx.operator, sid)
        if not s:
            raise RpcError("session not found", "not_found", 404)
        return s

    def session_interrupted_resume_candidates(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        from awb_node.session.startup_resume import resumable_session_ids

        require_operator(ctx)
        assert ctx.operator is not None
        ids = params.get("session_ids")
        if (
            not isinstance(ids, list) or not 1 <= len(ids) <= 100
            or any(not isinstance(sid, str) or not sid.strip() or len(sid) > 64 for sid in ids)
        ):
            raise RpcError("session_ids must contain 1 to 100 valid session ids", "bad_params")
        rows = [
            row for sid in dict.fromkeys(ids)
            if (row := self.store.get_session(ctx.operator, sid)) is not None
        ]
        eligible, unavailable = resumable_session_ids(ctx.operator, rows, self.ccmgr, self.codex)
        if not eligible and unavailable:
            raise RpcError("暂时无法确认中断任务，请稍后重试", "resume_probe_unavailable", 503)
        return {"session_ids": eligible}

    def workflow_progress_get(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """Read a Claude workflow ``wf_*.json`` from the operator Claude home.

        Desktop ``/workflows`` and AgentTaskCard use this on AWB sessions
        (``remoteHostId === 'awb'``) because the record lives in the container
        ``CLAUDE_CONFIG_DIR``, not the operator's laptop ``~/.claude``.

        Returns ``{"progress": <tree>|null}`` so the HTTP RPC envelope can
        still carry a result when the file is missing (desktop then falls
        back to the live event-stream card).
        """
        from awb_node.session import workflow_progress as wfprog

        require_operator(ctx)
        assert ctx.operator is not None
        task_id = str(params.get("task_id") or params.get("taskId") or "").strip()
        if not task_id:
            raise RpcError("task_id required", "bad_params")

        sid = str(params.get("session_id") or params.get("id") or "").strip()
        working_dir = str(params.get("working_dir") or params.get("workingDir") or "").strip()
        sdk_session_id = normalize_claude_resume_id(
            params.get("sdk_session_id") or params.get("sdkSessionId")
        )
        if sdk_session_id and not wfprog.is_valid_sdk_session_id(sdk_session_id):
            raise RpcError("invalid sdk_session_id", "bad_params")

        if sid:
            sess = self.store.get_session(ctx.operator, sid)
            if not sess:
                raise RpcError("session not found", "not_found", 404)
            ws_path = str(sess.get("workspace_path") or "").strip()
            if ws_path:
                working_dir = ws_path
            if not sdk_session_id:
                sdk_session_id = normalize_claude_resume_id(sess.get("resume_id"))
                if sdk_session_id and not wfprog.is_valid_sdk_session_id(sdk_session_id):
                    sdk_session_id = ""

        config_dir = wfprog.resolve_claude_config_dir(ctx.operator.home_dir)
        if config_dir is None or not working_dir:
            return {"progress": None}
        return {
            "progress": wfprog.read_workflow_progress_for_session(
                config_dir,
                working_dir,
                sdk_session_id,
                task_id,
            )
        }

    def task_output_get(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """Read the tail of a background Bash task's ``.output`` file.

        Desktop 的「后台任务」面板用它展示 ``run_in_background`` 命令的输出：
        文件在容器 operator HOME 的 Claude 临时目录下（工作区之外），``fs_read``
        够不着。路径来自任务事件的 ``output_file``，由 :func:`fsmod.read_task_output`
        做 HOME 归属 + ``tasks/<taskId>.output`` 形状校验。

        返回 ``{"output": {...}|null}``：文件尚未落盘时 null，桌面据此显示
        「暂无输出」而不是报错。
        """
        require_operator(ctx)
        assert ctx.operator is not None
        task_id = str(params.get("task_id") or params.get("taskId") or "").strip()
        path = str(params.get("path") or params.get("output_file") or "").strip()
        tail = params.get("tail_bytes") or params.get("tailBytes")
        try:
            return {
                "output": fsmod.read_task_output(
                    path,
                    task_id,
                    home_dir=ctx.operator.home_dir,
                    personal_root=ctx.operator.personal_root,
                    tail_bytes=int(tail) if tail else fsmod.TASK_OUTPUT_TAIL_BYTES,
                )
            }
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e
        except (TypeError, ValueError) as e:
            raise RpcError("invalid tail_bytes", "bad_params") from e

    def transcript_list(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """列出 operator 自己的某个引擎的会话记录文件元信息。

        桌面 Skillhub 的 skill 用量统计用它取样：AWB 会话跑在容器里，记录写在
        operator HOME 里（Claude 是 ``claude-home/projects``，codex 是
        ``codex-home/{sessions,archived_sessions}``），桌面本机什么都没有。
        只返回 path/size/mtime，内容由 ``transcript_read`` 增量取。

        params:
          - agent (**required**): ``claude-code`` | ``codex``。**没有默认值**：
            默认成 claude 的话，codex 会话的技能用量恒为 0，看起来像"没人用技能"。
        """
        require_operator(ctx)
        assert ctx.operator is not None
        since = params.get("since_ms") or params.get("sinceMs") or 0
        limit = params.get("max_files") or params.get("maxFiles") or 0
        try:
            return fsmod.list_agent_transcripts(
                agent=str(params.get("agent") or "").strip(),
                home_dir=ctx.operator.home_dir,
                personal_root=ctx.operator.personal_root,
                since_ms=int(since or 0),
                max_files=int(limit or fsmod.TRANSCRIPT_LIST_MAX_FILES),
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e
        except (TypeError, ValueError) as e:
            raise RpcError("invalid since_ms/max_files", "bad_params") from e

    def transcript_read(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """从 ``offset`` 起增量读取一个会话记录文件（整行边界对齐）。

        返回 ``{"transcript": {...}|null}``：文件已被删除时 null，桌面据此丢掉
        该文件的索引，而不是把整轮刷新判成失败。

        ``agent`` 与 ``transcript_list`` 同义、同样必填——可读范围按它选根目录。
        """
        require_operator(ctx)
        assert ctx.operator is not None
        path = str(params.get("path") or "").strip()
        offset = params.get("offset") or 0
        max_bytes = params.get("max_bytes") or params.get("maxBytes") or 0
        try:
            return {
                "transcript": fsmod.read_agent_transcript(
                    path,
                    agent=str(params.get("agent") or "").strip(),
                    home_dir=ctx.operator.home_dir,
                    personal_root=ctx.operator.personal_root,
                    offset=int(offset or 0),
                    max_bytes=int(max_bytes or fsmod.TRANSCRIPT_READ_MAX_BYTES),
                )
            }
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e
        except (TypeError, ValueError) as e:
            raise RpcError("invalid offset/max_bytes", "bad_params") from e

    # --- git worktree (Cindy-parity isolation inside a workspace) ---

    def worktree_detect(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """Probe the requested checkout within the workspace."""
        workspace = self._workspace_root(ctx, params)
        root = self._savepoint_repo_root(ctx, params)
        uid, gid = self._owner_ids(ctx)
        try:
            result = worktree_mod.detect(root, uid=uid, gid=gid)
            if result["repo_root"]:
                try:
                    result["repo_rel"] = Path(result["repo_root"]).relative_to(workspace).as_posix()
                    if result["repo_rel"] == ".":
                        result["repo_rel"] = ""
                except ValueError as e:
                    raise RpcError("repository outside workspace", "fs_path_escape") from e
            if result["base_repo_root"]:
                try:
                    base_rel = Path(result["base_repo_root"]).relative_to(workspace).as_posix()
                    result["base_repo_rel"] = "" if base_rel == "." else base_rel
                except ValueError as e:
                    raise RpcError("base repository outside workspace", "fs_path_escape") from e
            return result
        except worktree_mod.WorktreeError as e:
            raise RpcError(e.message, e.kind) from e

    def worktree_branches(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """Branch list + current branch; ``cwd`` (工作树会话传 `.kwork-worktrees/<name>`)
        reads that worktree's own checkout instead of the workspace root's."""
        root = self._savepoint_repo_root(ctx, params)
        uid, gid = self._owner_ids(ctx)
        try:
            return worktree_mod.list_branches(root, uid=uid, gid=gid)
        except worktree_mod.WorktreeError as e:
            raise RpcError(e.message, e.kind) from e

    def worktree_suggest_name(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        root = self._savepoint_repo_root(ctx, params)
        uid, gid = self._owner_ids(ctx)
        try:
            return {"name": worktree_mod.suggest_name(root, uid=uid, gid=gid)}
        except worktree_mod.WorktreeError as e:
            raise RpcError(e.message, e.kind) from e

    def worktree_create(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """Create a managed worktree ``<ws>/.kwork-worktrees/<name>`` (branch kwork/<name>)."""
        workspace = self._workspace_root(ctx, params)
        root = self._savepoint_repo_root(ctx, params)
        name = str(params.get("name") or "").strip()
        source_branch = str(params.get("source_branch") or "").strip() or "HEAD"
        # git worktree add 会全量 checkout：已超限直接拒绝，避免瞬间写爆配额。
        self._quota_check(ctx, 0)
        uid, gid = self._owner_ids(ctx)
        try:
            result = worktree_mod.create(root, name, source_branch, uid=uid, gid=gid)
        except worktree_mod.WorktreeError as e:
            raise RpcError(e.message, e.kind) from e
        result["rel"] = Path(result["path"]).relative_to(workspace).as_posix()
        self._quota_invalidate(ctx)
        return result

    def worktree_restore(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        root = self._savepoint_repo_root(ctx, params)
        name, directory, apply = params.get("name"), params.get("dir"), params.get("apply")
        if not isinstance(name, str) or not isinstance(directory, str) or not isinstance(apply, bool):
            raise RpcError("name, dir and apply required", "bad_params")
        if apply:
            self._quota_check(ctx, 0)
        uid, gid = self._owner_ids(ctx)
        try:
            result = worktree_mod.restore(root, name, dir_name=directory, apply=apply, uid=uid, gid=gid)
        except worktree_mod.WorktreeError as e:
            raise RpcError(e.message, e.kind) from e
        if apply and result["state"] == "present":
            self._quota_invalidate(ctx)
        return result

    def worktree_remove(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """Remove a managed worktree directory; keep its kwork/<name> branch.

        ``dir`` is the managed container the worktree lives in (legacy worktrees
        stay under `.cindy-worktrees` / `.xdt-worktrees`).
        """
        root = self._savepoint_repo_root(ctx, params)
        name = str(params.get("name") or "").strip()
        if not name:
            raise RpcError("name required", "bad_params")
        dir_name = str(params.get("dir") or "").strip()
        if not dir_name:
            raise RpcError("dir required", "bad_params")
        uid, gid = self._owner_ids(ctx)
        try:
            return {"removed": worktree_mod.remove(root, name, dir_name=dir_name, uid=uid, gid=gid)}
        except worktree_mod.WorktreeError as e:
            raise RpcError(e.message, e.kind) from e

    def session_set_resume(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """Bind a real engine session/thread identifier onto an AWB session row.

        Desktop original-path (cc-mgr / codex app-server) learns the resume id
        from the engine's own session-id events. Persist it here for
        Server-side resume bookkeeping. Format differs by ``sessions.engine``:
        Claude 是 SDK session uuid,codex 是 app-server ``threadId``——按session
        自己的 engine 分流校验/归一化,不按调用方声明的字段名猜。

        Passing an explicit ``resume_id: null`` (or empty string) **clears** the
        binding instead of setting one — desktop ``/clear`` uses this so the next
        message starts a fresh session instead of resuming a stale id
        (``No conversation found`` → SDK crash → socket hang up).
        """
        require_operator(ctx)
        assert ctx.operator is not None
        sid = str(params.get("session_id") or params.get("id") or "").strip()
        if not sid:
            raise RpcError("session_id required", "bad_params")
        s = self.store.get_session(ctx.operator, sid)
        if not s:
            raise RpcError("session not found", "not_found", 404)
        raw = params.get(
            "resume_id", params.get("resumeId", params.get("sdk_session_id"))
        )
        if raw is None or (isinstance(raw, str) and not raw.strip()):
            self.store.update_session(
                sid, clear_resume_id=True, operator_id=ctx.operator.id
            )
            return {"id": sid, "resume_id": None, "updated": True, "cleared": True}
        normalize = normalize_codex_resume_id if s.get("engine") == "codex" else normalize_claude_resume_id
        resume = normalize(raw)
        if not resume:
            raise RpcError("real resume_id required", "bad_params")
        prev = normalize(s.get("resume_id"))
        if self.codex is not None and is_codex_import(s, resume):
            # 导入重试可能再次提交旧编号。已续聊的任务继续使用绑定的历史。
            if prev and prev != resume:
                return {"id": sid, "resume_id": prev, "updated": False}
            try:
                migrated = self.codex.prepare_imported_resume(ctx.operator, s, resume)
            except CodexError as error:
                raise RpcError(error.message, error.code) from error
            if prev == migrated:
                return {"id": sid, "resume_id": migrated, "updated": False}
            updated = self.store.bind_migrated_codex_resume(ctx.operator, sid, s.get("resume_id"), migrated)
            if not updated:
                current = self.store.get_session(ctx.operator, sid)
                if not current or current.get("engine") != "codex" or current.get("resume_id") != migrated:
                    raise RpcError("会话的续接记录已变更，请重试", "session_resume_changed", 409)
            return {"id": sid, "resume_id": migrated, "updated": updated}
        if prev == resume:
            return {"id": sid, "resume_id": resume, "updated": False}
        self.store.update_session(sid, resume_id=resume, operator_id=ctx.operator.id)
        return {"id": sid, "resume_id": resume, "updated": True}

    def session_set_engine(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """切换会话的引擎，并让记账层跟着改口。

        桌面主动切换引擎时同步会话展示与恢复信息；执行入口也按实际引擎确认归属。
        """
        require_operator(ctx)
        assert ctx.operator is not None
        sid = str(params.get("session_id") or params.get("id") or "").strip()
        if not sid:
            raise RpcError("session_id required", "bad_params")
        # 引擎必填：缺省成 claude 会把一条 codex 会话记成 claude，静默记错账，
        # 与 ``session_create`` 同一口径。
        engine = str(params.get("engine") or "").strip()
        if not engine:
            raise RpcError("engine required", "bad_params")
        if engine not in VALID_ENGINES:
            raise RpcError(f"unknown engine: {engine!r}; expected one of {VALID_ENGINES}", "bad_params")
        s = self.store.get_session(ctx.operator, sid)
        if not s:
            raise RpcError("session not found", "not_found", 404)
        prev = str(s.get("engine") or "").strip()
        if prev == engine:
            return {"id": sid, "engine": engine, "updated": False}
        updated = self.store.set_session_engine(ctx.operator, sid, engine)
        if not updated:
            raise RpcError("session not found", "not_found", 404)
        return {"id": sid, "engine": engine, "previous_engine": prev, "updated": True}

    def quota_status(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """本账号这一档的额度：``{limit, used, windowStart, resetsAt(epoch 秒), exceeded}``。

        桌面在 agent 因额度被叫停后轮询它，恢复了（到点重置 / 管理员调高上限）就自动续跑。
        只读内存里的记账桶，不查订阅、不发网络请求；没有活动窗口时 ``windowStart`` /
        ``resetsAt`` 都是 None（这一段还没用过，调它不会开一档）。
        """
        require_operator(ctx)
        assert ctx.operator is not None
        from awb_common.quota import token as token_quota

        status = token_quota.status(ctx.operator, self.store)
        return {k: status[k] for k in ("limit", "used", "windowStart", "resetsAt", "exceeded")}

    def _operator_home(self, ctx: AuthContext) -> Path:
        """Operator personal HOME (skills default install target)."""
        require_operator(ctx)
        assert ctx.operator is not None
        op = ctx.operator
        if op.home_dir:
            return Path(op.home_dir).expanduser().resolve()
        return (Path(op.personal_root).resolve() / "home")

    def _optional_workspace_root(self, ctx: AuthContext, params: dict[str, Any]) -> Path | None:
        """Workspace root when ``workspace`` is provided; None otherwise."""
        require_operator(ctx)
        assert ctx.operator is not None
        ws_key = str(params.get("workspace") or params.get("workspace_name") or "").strip()
        if not ws_key:
            return None
        return self._workspace_root(ctx, params)

    def skill_list(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """List operator personal (+ optional workspace) skills/commands for one engine.

        params:
          - agent (**required**): ``claude-code`` | ``codex``。决定扫哪套目录：
            Claude 是 ``.claude/{skills,commands}`` + ``.agents/skills``，codex 是
            ``.codex/skills`` + ``.agents/skills``（不含 ``.claude/commands`` ——
            那是 Claude 专属的 slash 命令格式）。**没有默认值**：给了默认值，codex
            会话会拿到一份跑不了的 Claude 命令表，而调用方察觉不到自己漏传了。
          - scopes?: 默认 **user**；传 ``["user","project"]`` 并给 ``workspace``
            才含工作区技能。同名冲突 project 赢（与本机 palette-scanner 一致）。
        """
        require_operator(ctx)
        assert ctx.operator is not None
        agent = str(params.get("agent") or "").strip()
        raw_scopes = params.get("scopes")
        scopes: list[str] | None
        if raw_scopes is None:
            # Default: personal always; add project when workspace is present.
            ws_hint = str(params.get("workspace") or params.get("workspace_name") or "").strip()
            scopes = ["user", "project"] if ws_hint else ["user"]
        elif isinstance(raw_scopes, str):
            scopes = [raw_scopes]
        elif isinstance(raw_scopes, (list, tuple)):
            scopes = [str(s) for s in raw_scopes]
        else:
            raise RpcError("scopes must be string or string[]", "bad_params")

        workspace_root: Path | None = None
        if any(str(s).strip().lower() in ("project", "workspace") for s in scopes):
            workspace_root = self._optional_workspace_root(ctx, params)
            # Workspace missing but project requested: still return personal.
            if workspace_root is None and "user" not in {
                str(s).strip().lower() for s in scopes
            }:
                scopes = ["user", *scopes]

        try:
            return fsmod.list_agent_skills(
                workspace_root,
                agent=agent,
                scopes=scopes,
                **self._personal_home_kwargs(ctx),
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e

    def skill_install(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """Install a skill into operator personal HOME by default.

        params:
          - skill_md (required): full SKILL.md text
          - name?: override folder/name (else frontmatter name)
          - scope?: ``user`` (default) | ``project``
          - workspace?: required when scope=project
          - overwrite?: bool (default false)
        """
        require_operator(ctx)
        assert ctx.operator is not None
        skill_md = params.get("skill_md") or params.get("content")
        if not isinstance(skill_md, str) or not skill_md.strip():
            raise RpcError("skill_md required", "bad_params")
        scope = str(params.get("scope") or "user").strip().lower() or "user"
        name = params.get("name")
        overwrite = bool(params.get("overwrite") or False)
        workspace_root: Path | None = None
        if scope in ("project", "workspace"):
            workspace_root = self._optional_workspace_root(ctx, params)
            if workspace_root is None:
                raise RpcError("workspace required for project scope", "bad_params")
        uid, gid = self._owner_ids(ctx)
        try:
            # Ensure personal skill dirs exist before write.
            fsmod.ensure_claude_skill_dirs(
                personal_root=Path(ctx.operator.personal_root),
                home_dir=Path(ctx.operator.home_dir) if ctx.operator.home_dir else None,
                owner_uid=uid,
                owner_gid=gid,
            )
            return fsmod.install_claude_skill(
                name=str(name).strip() if name else None,
                skill_md=skill_md,
                personal_root=Path(ctx.operator.personal_root),
                home_dir=Path(ctx.operator.home_dir) if ctx.operator.home_dir else None,
                workspace_root=workspace_root,
                scope=scope,
                overwrite=overwrite,
                owner_uid=uid,
                owner_gid=gid,
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e

    def _personal_home_kwargs(self, ctx: AuthContext) -> dict[str, Any]:
        assert ctx.operator is not None
        uid, gid = self._owner_ids(ctx)
        return {
            "personal_root": Path(ctx.operator.personal_root),
            "home_dir": Path(ctx.operator.home_dir) if ctx.operator.home_dir else None,
            "owner_uid": uid,
            "owner_gid": gid,
        }

    def _resolve_plugin_agent(self, params: dict[str, Any]) -> str:
        """插件接口的 agent 参数：必填，且必须是已知引擎，不静默纠正成 claude-code。"""
        agent = str(params.get("agent") or "").strip()
        if agent not in AGENT_KINDS:
            raise RpcError(f"agent required, one of: {' | '.join(AGENT_KINDS)}", "bad_params")
        return agent

    def _optional_plugin_marketplace(self, params: dict[str, Any]) -> str | None:
        """插件的 marketplace，用于消歧同名插件；不传就是 None。

        可选而不是必填：目录导入的 Claude 插件没有 marketplace，而列表里同名插件
        来自不同 marketplace 是常见情况（平台 zip 装的在 ``kwork-local``，AI
        自己 ``codex plugin add`` 装的在它自己的 marketplace）。不传时 fs 层按列表
        顺序取第一个匹配，行为与用户看到的第一项一致。
        """
        raw = params.get("marketplace")
        if raw is None:
            return None
        market = str(raw).strip()
        return market or None

    def _apply_codex_plugin_change(self, ctx: AuthContext) -> dict[str, Any] | None:
        """把 codex 插件的改动推给活着的 daemon，不重启、不断别人的会话。

        只有 codex 走这条；Claude 的插件启用状态写在 ``settings.json``、插件目录
        每个会话重新解析，**不需要也不该碰 codex daemon**（返回 None，调用方原样
        返回结果）。

        落文件那步已经在 ``fsmod`` 里做完了（写的是 codex 自己那份
        ``$CODEX_HOME/config.toml``），这里只负责剩下两件事：让 daemon 重读、
        把插件 hook 的信任写进 ``[hooks.state.*]``。

        信任那步要跑两趟：hook 的 ``currentHash`` 在 codex 真的加载了这个插件之后
        才存在，所以顺序是「先让 codex 看见插件 → 读出各 hook 的 hash → 带着信任
        再重读一遍」。少了第一趟，新装的插件 hook 永远拿不到 hash，等于没装 hook。
        实测：hook 是 ``untrusted`` 时 codex 根本不执行它，所以这一步不是锦上添花。

        daemon 没在跑就直接跳过：没有读者，下一次 spawn 会自己读到同一份文件。
        """
        if self.codex is None or ctx.operator is None:
            return None
        op = ctx.operator
        try:
            if not self.codex.daemon_running(op):
                return {"applied": False, "reason": "daemon_not_running"}
        except Exception:  # noqa: BLE001 — 判活失败不该把装好的插件报成失败
            log.exception("codex daemon liveness check failed for plugin change")
            return {"applied": False, "reason": "daemon_check_failed"}

        uid, gid = self._owner_ids(ctx)

        first = self.codex.apply_plugin_config(op)
        if not first.get("applied"):
            return first

        trusted = 0
        try:
            home = Path(op.home_dir) if op.home_dir else Path(op.personal_root) / "home"
            trust = self.codex.trust_plugin_hooks(op)
            fsmod.write_codex_hook_trust(home, trust, owner_uid=uid, owner_gid=gid)
            trusted = len(trust)
        except Exception:  # noqa: BLE001 — 拿不到信任就别顺手把已有信任抹掉
            log.exception("codex plugin hook trust refresh failed")
            return {"applied": True, "trustedHooks": 0, "trustRefreshFailed": True}

        second = self.codex.apply_plugin_config(op)
        return {
            "applied": bool(second.get("applied")),
            "trustedHooks": trusted,
            **({} if second.get("applied") else {"reason": second.get("reason")}),
        }

    def skill_install_package(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """Install a zip skill package into operator personal HOME.

        两种入参：``archive_path``（推荐，桌面先流式传到工作区 uploads/）或旧的
        ``archive_base64``。路径必须落在该 operator 的个人目录里。
        """
        require_operator(ctx)
        assert ctx.operator is not None
        archive_path = str(params.get("archive_path") or "").strip()
        archive = params.get("archive_base64") or params.get("archive")
        if archive_path:
            root = Path(ctx.operator.personal_root).resolve()
            try:
                resolved = Path(archive_path).resolve(strict=True)
                resolved.relative_to(root)
            except (OSError, ValueError) as error:
                raise RpcError("archive_path must be inside the operator home", "bad_params") from error
            size = resolved.stat().st_size
            if size > fsmod.MAX_PACKAGE_BYTES:
                raise RpcError(f"archive too large ({size} > {fsmod.MAX_PACKAGE_BYTES})", "package_too_large")
            self._quota_check(ctx, size)
            archive = resolved.read_bytes()
        elif not archive:
            raise RpcError("archive_path or archive_base64 required", "bad_params")
        else:
            self._quota_check(ctx, self._payload_delta(archive))
        name = params.get("name")
        overwrite = bool(params.get("overwrite") or False)
        try:
            result = fsmod.install_claude_skill_package(
                archive=archive if isinstance(archive, (bytes, str)) else str(archive),
                name=str(name).strip() if name else None,
                overwrite=overwrite,
                **self._personal_home_kwargs(ctx),
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e
        self._quota_invalidate(ctx)
        return result

    def skill_uninstall(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        name = str(params.get("name") or "").strip()
        if not name:
            raise RpcError("name required", "bad_params")
        # 先清掉开关状态：卸了再装同名技能不该还是关着的。
        try:
            self._set_skill_enabled(ctx, name, True)
        except fsmod.FsError:
            pass
        try:
            return fsmod.uninstall_claude_skill(
                name=name,
                personal_root=Path(ctx.operator.personal_root),
                home_dir=Path(ctx.operator.home_dir) if ctx.operator.home_dir else None,
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e

    def skill_set_enabled(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """打开 / 关闭个人目录里的一个技能（两个引擎一起），见 ``fsmod.set_skill_enabled``。

        params: ``name``、``enabled``。对已经在跑的 codex daemon 立即生效，
        Claude 从下一个新会话起生效。
        """
        require_operator(ctx)
        assert ctx.operator is not None
        name = str(params.get("name") or "").strip()
        if not name or not isinstance(params.get("enabled"), bool):
            raise RpcError("name and enabled required", "bad_params")
        try:
            return self._set_skill_enabled(ctx, name, params["enabled"])
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e

    def _set_skill_enabled(self, ctx: AuthContext, name: str, enabled: bool) -> dict[str, Any]:
        result = fsmod.set_skill_enabled(name=name, enabled=enabled, **self._personal_home_kwargs(ctx))
        if "codex" in result["engines"] and self.codex is not None and ctx.operator is not None:
            try:
                if self.codex.daemon_running(ctx.operator):
                    result["live"] = self.codex.apply_plugin_config(ctx.operator)
            except Exception:  # noqa: BLE001 — 下一次 spawn 会读到同一份文件
                log.exception("codex skill config reload failed")
        return result

    def plugin_list(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """List plugins for one engine.

        params:
          - agent: ``claude-code`` | ``codex``（必填）。
        """
        require_operator(ctx)
        assert ctx.operator is not None
        agent = self._resolve_plugin_agent(params)
        try:
            if agent == "codex":
                return fsmod.list_codex_plugins(
                    personal_root=Path(ctx.operator.personal_root),
                    home_dir=Path(ctx.operator.home_dir) if ctx.operator.home_dir else None,
                )
            uid, gid = self._owner_ids(ctx)
            return fsmod.list_claude_plugins(
                personal_root=Path(ctx.operator.personal_root),
                home_dir=Path(ctx.operator.home_dir) if ctx.operator.home_dir else None,
                owner_uid=uid,
                owner_gid=gid,
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e

    def plugin_install_package(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        agent = self._resolve_plugin_agent(params)
        archive = params.get("archive_base64") or params.get("archive")
        if not archive:
            raise RpcError("archive_base64 required", "bad_params")
        name = params.get("name")
        overwrite = bool(params.get("overwrite") or False)
        self._quota_check(ctx, self._payload_delta(archive))
        installer = (
            fsmod.install_codex_plugin_package if agent == "codex" else fsmod.install_claude_plugin_package
        )
        try:
            result = installer(
                archive=archive if isinstance(archive, (bytes, str)) else str(archive),
                name=str(name).strip() if name else None,
                overwrite=overwrite,
                **self._personal_home_kwargs(ctx),
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e
        self._quota_invalidate(ctx)
        applied = self._apply_codex_plugin_change(ctx) if agent == "codex" else None
        return {**result, **({"live": applied} if applied is not None else {})}

    def plugin_uninstall(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        agent = self._resolve_plugin_agent(params)
        name = str(params.get("name") or "").strip()
        if not name:
            raise RpcError("name required", "bad_params")
        # marketplace 用于在多个 marketplace 有同名插件时选中用户点的那个。
        # 没有 marketplace 的插件（目录导入）不传，fs 层按列表顺序取第一个匹配。
        marketplace = self._optional_plugin_marketplace(params)
        try:
            if agent == "codex":
                result = fsmod.uninstall_codex_plugin(
                    name=name,
                    marketplace=marketplace,
                    **self._personal_home_kwargs(ctx),
                )
                applied = self._apply_codex_plugin_change(ctx)
                return {**result, **({"live": applied} if applied is not None else {})}
            return fsmod.uninstall_claude_plugin(
                name=name,
                marketplace=marketplace,
                personal_root=Path(ctx.operator.personal_root),
                home_dir=Path(ctx.operator.home_dir) if ctx.operator.home_dir else None,
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e

    # ── kwork_ssh: per-operator SSH host inventory ─────────────────────────

    def _ssh_home(self, ctx: AuthContext) -> tuple[Path, Path]:
        """Return (personal_root, ssh_dir) for the current operator."""
        require_operator(ctx)
        assert ctx.operator is not None
        root = Path(ctx.operator.personal_root).resolve()
        ssh_dir = root / "home" / ".ssh"
        return root, ssh_dir

    def _ssh_owner(self, ctx: AuthContext) -> dict[str, int | None]:
        assert ctx.operator is not None
        return {"uid": ctx.operator.unix_uid, "gid": ctx.operator.unix_gid}

    def ssh_host_list(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        _, ssh_dir = self._ssh_home(ctx)
        return {"hosts": fsmod.list_ssh_hosts(ssh_dir)}

    def ssh_host_secret(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        _, ssh_dir = self._ssh_home(ctx)
        payload = _params(params)
        try:
            return fsmod.get_ssh_host_secret(ssh_dir, id=str(payload.get("id") or ""))
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e

    def _ssh_repair(self, ctx: AuthContext, ssh_dir: Path) -> None:
        """Heal legacy root-owned files under the operator's ~/.ssh.

        Older builds ran the probe as root, leaving a 0600 root-owned
        known_hosts.json the operator's own processes could not write.
        """
        owner = self._ssh_owner(ctx)
        try:
            fsmod.repair_ssh_tree_to_operator(ssh_dir, uid=owner["uid"], gid=owner["gid"])
        except OSError:
            pass

    @property
    def ssh_helper(self) -> Any:
        """Lazily built per-operator SSH helper host (see sshhelper.py)."""
        helper = getattr(self, "_ssh_helper", None)
        if helper is None:
            from awb_node.tools.sshhelper import SshHelperHost

            helper = SshHelperHost(self.settings)
            self._ssh_helper = helper
        return helper

    def _ssh_call(self, ctx: AuthContext, method: str, args: dict[str, Any] | None = None) -> Any:
        """Run one helper op for the current operator, mapping errors to RPC."""
        from awb_node.tools.sshhelper import SshHelperError

        assert ctx.operator is not None
        try:
            return self.ssh_helper.call(ctx.operator, method, args or {})
        except SshHelperError as e:
            raise RpcError(e.message, e.code) from e

    def _ssh_probe(self, ctx: AuthContext, payload: dict[str, Any], ssh_dir: Path) -> Any:
        """Credential + reachability check, run inside the operator's sandbox.

        The helper owns the SSH connection, so the TOFU host key it records
        lands in the operator's own known_hosts.json — never root's.

        Input is validated here rather than in the helper: malformed input
        should fail immediately, not after a doomed connection attempt.
        """
        host = str(payload.get("host") or "")
        port = int(payload.get("port") or 22)
        user = str(payload.get("user") or "")
        auth = str(payload.get("auth") or "key")
        secret = str(payload.get("secret") or "")
        try:
            fsmod._validate_ssh_host("probe", host, port, user)
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e
        if not fsmod._is_valid_auth(auth, secret):
            raise RpcError("secret required for chosen auth method", "ssh_missing_secret")

        return self._ssh_call(
            ctx,
            "probe",
            {
                "host": host,
                "port": port,
                "user": user,
                "auth": auth,
                "secret": secret,
                "home": str(ssh_dir.parent),
            },
        )

    def _ssh_release(self, ctx: AuthContext, host_id: str) -> None:
        """Drop the pooled connection for a host whose credentials just changed."""
        if not host_id:
            return
        try:
            self._ssh_call(ctx, "release", {"host": host_id})
        except RpcError:
            # A helper that is down has no pooled connection to invalidate.
            pass

    def ssh_host_test(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        _, ssh_dir = self._ssh_home(ctx)
        payload = _params(params)
        secret = str(payload.get("secret") or "")
        host_id = str(payload.get("id") or "").strip()
        if not secret and host_id:
            secret = fsmod.read_ssh_host_secret(ssh_dir, host_id)
            payload = {**payload, "secret": secret}
            if not payload.get("host"):
                existing = next((h for h in fsmod.list_ssh_hosts(ssh_dir) if h["id"] == host_id), None)
                if existing:
                    payload = {**payload, **existing}
        self._ssh_repair(ctx, ssh_dir)
        return self._ssh_probe(ctx, payload, ssh_dir)

    def ssh_host_add(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        _, ssh_dir = self._ssh_home(ctx)
        payload = _params(params)
        self._ssh_repair(ctx, ssh_dir)
        probe_result = self._ssh_probe(ctx, payload, ssh_dir)
        login_shell = probe_result.get("loginShell") if isinstance(probe_result, dict) else None
        try:
            return fsmod.add_ssh_host(
                ssh_dir,
                id=str(payload.get("id") or ""),
                host=str(payload.get("host") or ""),
                port=int(payload.get("port") or 22),
                user=str(payload.get("user") or ""),
                auth=str(payload.get("auth") or "key"),
                secret=str(payload.get("secret") or ""),
                login_shell=login_shell,
                **self._ssh_owner(ctx),
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e

    def ssh_host_update(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        _, ssh_dir = self._ssh_home(ctx)
        payload = _params(params)
        self._ssh_repair(ctx, ssh_dir)
        host_id = str(payload.get("id") or "").strip()
        secret = str(payload.get("secret") or "")
        if not secret:
            secret = fsmod.read_ssh_host_secret(ssh_dir, host_id)
        probe_result = self._ssh_probe(ctx, {**payload, "secret": secret}, ssh_dir)
        login_shell = probe_result.get("loginShell") if isinstance(probe_result, dict) else None
        try:
            result = fsmod.update_ssh_host(
                ssh_dir,
                id=host_id,
                host=str(payload.get("host") or ""),
                port=int(payload.get("port") or 22),
                user=str(payload.get("user") or ""),
                auth=str(payload.get("auth") or "key"),
                secret=str(payload.get("secret") or ""),
                new_id=str(payload.get("new_id") or payload.get("id") or ""),
                login_shell=login_shell,
                **self._ssh_owner(ctx),
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e
        # Address or credentials may have moved; a pooled connection to the old
        # target would keep serving the stale host.
        self._ssh_release(ctx, host_id)
        return result

    # ── kwork_ssh: directories opened as sidebar projects ──────────────────

    def ssh_project_add(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        _, ssh_dir = self._ssh_home(ctx)
        payload = _params(params)
        try:
            return fsmod.add_ssh_project(
                ssh_dir,
                host_id=str(payload.get("host") or "").strip(),
                directory=str(payload.get("dir") or ""),
                name=str(payload.get("name") or ""),
                **self._ssh_owner(ctx),
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e

    def ssh_project_remove(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        _, ssh_dir = self._ssh_home(ctx)
        payload = _params(params)
        try:
            return fsmod.remove_ssh_project(
                ssh_dir,
                host_id=str(payload.get("host") or "").strip(),
                directory=str(payload.get("dir") or ""),
                **self._ssh_owner(ctx),
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e

    # ── kwork_ssh: remote filesystem (file tree / editor) ──────────────────

    def _ssh_fs(self, ctx: AuthContext, op: str, params: dict[str, Any], keys: tuple[str, ...]) -> Any:
        """Forward one fs op to the helper, passing only the keys it accepts.

        The helper owns the connection pool, so a file tree that expands ten
        directories pays one SSH handshake, not ten.
        """
        require_operator(ctx)
        payload = _params(params)
        host = str(payload.get("host") or "").strip()
        if not host:
            raise RpcError("host required", "bad_params")
        args: dict[str, Any] = {"host": host}
        for key in keys:
            if payload.get(key) is not None:
                args[key] = payload[key]
        # Both ends of a rename are paths on the same machine; `to` is expanded
        # the same way so a `~`-relative destination is not sent raw.
        for key in ("path", "to"):
            if key in args:
                args[key] = self._ssh_expand_path(ctx, host, str(args[key]))
        return self._ssh_call(ctx, op, args)

    def _ssh_expand_path(self, ctx: AuthContext, host: str, path: str) -> str:
        """Turn ``~`` / empty into the remote ``$HOME`` so a directory browser can start there.

        The helper's SFTP ops still require an absolute POSIX path. Expanding
        here keeps older helper bundles working: one ``echo $HOME`` on the
        pooled connection, then the original fs op.
        """
        raw = str(path or "").strip()
        if raw.startswith("/") and not raw.startswith("/~"):
            return raw
        if raw in ("~", "~/"):
            suffix = ""
        elif raw.startswith("~/"):
            suffix = raw[2:]
        else:
            raise RpcError("remote path must be absolute", "bad_params")
        home = self._ssh_remote_home(ctx, host)
        if not suffix:
            return home
        return f"{home.rstrip('/')}/{suffix.lstrip('/')}"

    def _ssh_remote_home(self, ctx: AuthContext, host: str) -> str:
        result = self._ssh_call(ctx, "exec", {"host": host, "command": "printf %s \"$HOME\""})
        if not isinstance(result, dict):
            raise RpcError("could not resolve remote home", "bad_params")
        home = str(result.get("stdout") or "").strip()
        if not home.startswith("/") or "\n" in home or "\0" in home:
            raise RpcError("could not resolve remote home", "bad_params")
        return home.rstrip("/") or "/"

    def ssh_fs_list(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        return self._ssh_fs(ctx, "fs_list", params, ("path",))

    def ssh_fs_tree(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        return self._ssh_fs(ctx, "fs_tree", params, ("path", "cap", "max_depth"))

    def ssh_fs_stat(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        return self._ssh_fs(ctx, "fs_stat", params, ("path",))

    def ssh_fs_read(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        return self._ssh_fs(ctx, "fs_read", params, ("path", "max_bytes", "editor_target"))

    def ssh_fs_read_chunk(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """One byte range of a remote file, base64.

        The text ``fs_read`` refuses binary and caps at 2MiB; a file download
        needs neither restriction, so it walks the file chunk by chunk instead.
        """
        return self._ssh_fs(ctx, "fs_read_chunk", params, ("path", "offset", "length"))

    def ssh_fs_write(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """Text save from the editor. With uploads off it may only overwrite an existing file."""
        from awb_common.admin import platform_settings as ps

        if not ps.ssh_upload_enabled():
            try:
                info = self._ssh_fs(ctx, "fs_stat", params, ("path",))
                kind = info.get("type") if isinstance(info, dict) else None
            except RpcError as e:
                if e.code == "bad_params":
                    raise
                kind = f"unavailable ({e})"
            if kind != "file":
                raise RpcError(
                    f"uploading to SSH projects is disabled by the platform admin; only existing files "
                    f"can be saved (target: {kind})",
                    "ssh_upload_disabled",
                    403,
                )
        return self._ssh_fs(ctx, "fs_write", params, ("path", "content", "expected_target_id"))

    def _require_ssh_upload(self) -> None:
        """Gate the ops that add, move or remove entries on the remote host.

        Server-side is the real gate — the desktop only hides the menu entries.
        ``ssh_fs_write`` is the editor's save: with the switch off it may still
        overwrite an existing file, never create one. The same line covers
        mkdir / rename / delete: they change what is on the customer's machine,
        which is what the admin switch decides.
        """
        from awb_common.admin import platform_settings as ps

        if not ps.ssh_upload_enabled():
            raise RpcError(
                "uploading to SSH projects is disabled by the platform admin",
                "ssh_upload_disabled",
                403,
            )

    def ssh_fs_write_chunk(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """One byte range of an upload, base64. Binary-safe and size-unbounded."""
        self._require_ssh_upload()
        return self._ssh_fs(ctx, "fs_write_chunk", params, ("path", "data_b64", "offset", "last"))

    def ssh_fs_mkdir(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        self._require_ssh_upload()
        return self._ssh_fs(ctx, "fs_mkdir", params, ("path",))

    def ssh_fs_rename(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """Rename or move one remote entry; refuses to overwrite."""
        self._require_ssh_upload()
        payload = _params(params)
        if not str(payload.get("to") or "").strip():
            raise RpcError("to required", "bad_params")
        return self._ssh_fs(ctx, "fs_rename", params, ("path", "to"))

    def ssh_fs_delete(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """Delete a remote file, symlink, or whole directory tree."""
        self._require_ssh_upload()
        return self._ssh_fs(ctx, "fs_delete", params, ("path",))

    # ── kwork_ssh: per-session default target ──────────────────────────────

    def _ssh_target_path(self, ctx: AuthContext, session_id: str) -> Path:
        """Where the session's bound target lives, next to the helper socket.

        The kwork_ssh MCP reads this file on every tool call, so a retarget
        from the UI takes effect without restarting the session.
        """
        assert ctx.operator is not None
        if not session_id or "/" in session_id or "\\" in session_id or session_id in (".", ".."):
            raise RpcError("session_id required", "bad_params")
        state = Path(ctx.operator.home_dir).parent / "state" / "ssh" / "targets"
        return state / f"{session_id}.json"

    def ssh_target_get(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        payload = _params(params)
        target_path = self._ssh_target_path(ctx, str(payload.get("session_id") or "").strip())
        try:
            data = json_codec.loads(target_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {"target": None}
        host = str(data.get("host") or "").strip() if isinstance(data, dict) else ""
        if not host:
            return {"target": None}
        cwd = str(data.get("cwd") or "").strip()
        return {"target": {"host": host, **({"cwd": cwd} if cwd else {})}}

    def ssh_target_set(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """Bind (or, with an empty host, unbind) this session's SSH target."""
        require_operator(ctx)
        assert ctx.operator is not None
        payload = _params(params)
        target_path = self._ssh_target_path(ctx, str(payload.get("session_id") or "").strip())
        host = str(payload.get("host") or "").strip()
        cwd = str(payload.get("cwd") or "").strip()

        if not host:
            target_path.unlink(missing_ok=True)
            return {"target": None}

        _, ssh_dir = self._ssh_home(ctx)
        known = {h["id"] for h in fsmod.list_ssh_hosts(ssh_dir)}
        if host not in known:
            raise RpcError(f'host "{host}" is not configured', "ssh_host_not_found")
        if cwd and not cwd.startswith("/"):
            raise RpcError("cwd must be an absolute path", "bad_params")

        owner = self._ssh_owner(ctx)
        target = {"host": host, **({"cwd": cwd} if cwd else {})}
        # state/ 归 operator，任何一级都可能被换成软链：逐级不跟软链打开再按名字写。
        # 目录 0700、文件 0600 与属主分开设（uid/gid 不明时 chown 是空操作）；MCP 以 operator 身份读。
        dir_fd = open_operator_dir(Path(ctx.operator.home_dir).parent, ("state", "ssh", "targets"),
                                   uid=owner["uid"], gid=owner["gid"], mode=0o700)
        try:
            os.fchmod(dir_fd, 0o700)
            chown_fd_to_operator(dir_fd, uid=owner["uid"], gid=owner["gid"])
            write_operator_file(dir_fd, target_path.name, json_codec.dump_bytes(target),
                                uid=owner["uid"], gid=owner["gid"], mode=0o600)
        finally:
            os.close(dir_fd)
        return {"target": target}

    def image_tool_attach(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """Claude 会话起引擎时调：节点能出图就写好 MCP 的访问文件。"""
        require_operator(ctx)
        assert ctx.operator is not None
        from awb_node import image_tool

        if not image_tool.available():
            return {"available": False}
        image_tool.write_access(self.settings, ctx.operator)
        return {"available": True}

    # ── Solo 会话的团队工具 ───────────────────────────────────────────────────

    def _team_solo_path(self, ctx: AuthContext, session_id: str) -> Path:
        """awb-team-mcp.py --session 每次调用读这个文件，令牌轮换 / 吊销不用重起引擎。"""
        assert ctx.operator is not None
        if not session_id or "/" in session_id or "\\" in session_id or session_id in (".", ".."):
            raise RpcError("session_id required", "bad_params")
        return Path(ctx.operator.home_dir).parent / "state" / "team" / "solo" / f"{session_id}.json"

    def team_solo_attach(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """写下本会话的团队工具令牌（控制面按用户登录态签发，桌面转交）；url 是本节点回环入口。"""
        require_operator(ctx)
        assert ctx.operator is not None
        payload = _params(params)
        path = self._team_solo_path(ctx, str(payload.get("session_id") or "").strip())
        token = str(payload.get("token") or "").strip()
        if not token:
            raise RpcError("token required", "bad_params")
        port = int(getattr(self.settings, "port", 8788) or 8788)
        owner = self._ssh_owner(ctx)
        # state/ 归 operator：逐级不跟软链打开，先写临时名再在同一目录 fd 上换名；MCP 以 operator 身份读
        dir_fd = open_operator_dir(Path(ctx.operator.home_dir).parent, ("state", "team", "solo"),
                                   uid=owner["uid"], gid=owner["gid"], mode=0o700)
        try:
            os.fchmod(dir_fd, 0o700)
            chown_fd_to_operator(dir_fd, uid=owner["uid"], gid=owner["gid"])
            tmp = path.name + ".tmp"
            write_operator_file(dir_fd, tmp, json_codec.dump_bytes({"url": f"http://127.0.0.1:{port}/internal/team",
                                                         "token": token}),
                                uid=owner["uid"], gid=owner["gid"], mode=0o600)
            os.replace(tmp, path.name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
        finally:
            os.close(dir_fd)
        return {"attached": True}

    def team_solo_detach(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        self._team_solo_path(ctx, str(_params(params).get("session_id") or "").strip()).unlink(missing_ok=True)
        return {"attached": False}

    # ── Kwork 记忆 ─────────────────────────────────────────────────────────

    def memory(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """读写本人在 Server 上的记忆：index / export / import / delete / reset。"""
        require_operator(ctx)
        assert ctx.operator is not None
        from awb_node.tools.memory import MemoryCliError, run_memory_cli

        try:
            return run_memory_cli(self.settings, ctx.operator, _params(params))
        except MemoryCliError as e:
            raise RpcError(e.message, e.code) from e

    def _ssh_uninstall_fileservice(self, ctx: AuthContext, host_id: str) -> None:
        """Stop a remote file-service daemon and remove ``~/.kwork-fs``.

        Runs via helper ``exec`` so it does not depend on a JS uninstall op.
        Failures are the caller's to swallow — the machine may already be gone.
        """
        if not host_id:
            return
        self._ssh_call(ctx, "exec", {"host": host_id, "command": _SSH_FILESERVICE_UNINSTALL})

    def ssh_host_remove(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        _, ssh_dir = self._ssh_home(ctx)
        payload = _params(params)
        host_id = str(payload.get("id") or "")
        # 清单里没有这台机器时,远端清理必须先跳过:helper 按 id 从同一份
        # hosts.json 解析主机,已经解析不到,这一趟只会白连一次并留下一条
        # "cleanup failed" 的假告警。删除本身由 fs 层保证幂等。
        if any(h["id"] == host_id for h in fsmod.list_ssh_hosts(ssh_dir)):
            try:
                self._ssh_uninstall_fileservice(ctx, host_id)
            except Exception as e:  # noqa: BLE001
                log.warning("remote fileservice cleanup failed for %s: %s", host_id, e)
        try:
            result = fsmod.remove_ssh_host(ssh_dir, id=host_id, **self._ssh_owner(ctx))
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e
        self._ssh_release(ctx, host_id)
        return result

    # ── Codex 智能调配 ──────────────────────────────────────────────────────
    #
    # 扩展开关 + 当前可用模型。目录本身由 ``codex_smart_subagent`` 在 daemon spawn
    # 时按**平台模型分组白名单**生成,不是客户端传什么就用什么 —— 这个 RPC 只读写
    # 一个布尔,拿到白名单外的模型没有通道。

    def subagent_settings_get(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        from awb_common.engine import codex_smart_subagent as smart

        return {
            "codexSmartSubagentRouting": smart.read_smart_routing_enabled(
                ctx.operator.personal_root
            ),
        }

    def subagent_settings_set(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        enabled = params.get("codexSmartSubagentRouting")
        if not isinstance(enabled, bool):
            raise RpcError(
                "codexSmartSubagentRouting required (boolean)", "bad_params"
            )
        from awb_common.engine import codex_smart_subagent as smart

        uid, gid = self._owner_ids(ctx)
        try:
            smart.write_smart_routing_enabled(
                ctx.operator.personal_root,
                enabled,
                uid=uid if uid is not None else 0,
                gid=gid if gid is not None else 0,
            )
        except OSError as e:
            raise RpcError(f"failed to persist subagent settings: {e}", "write_failed", 500) from e
        # 目录/提示词是 daemon 启动期冻结的,改开关要让 daemon 重新 spawn 才生效。
        # 停掉即可:下一次 ensure_daemon 按新开关重新起(app.py 的连接路径会 ensure)。
        restarted = False
        if self.codex is not None:
            try:
                restarted = bool(self.codex.stop_daemon(ctx.operator.id))
            except Exception:  # noqa: BLE001 — 开关已落盘,重启失败不该报成保存失败
                log.exception("codex daemon restart after smart-subagent toggle failed")
        return {
            "codexSmartSubagentRouting": enabled,
            "daemonRestarted": restarted,
        }

    def plugin_set_enabled(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        agent = self._resolve_plugin_agent(params)
        name = str(params.get("name") or "").strip()
        if not name:
            raise RpcError("name required", "bad_params")
        setter = fsmod.set_codex_plugin_enabled if agent == "codex" else fsmod.set_claude_plugin_enabled
        try:
            result = setter(
                name=name,
                enabled=bool(params.get("enabled")),
                marketplace=self._optional_plugin_marketplace(params),
                **self._personal_home_kwargs(ctx),
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e
        applied = self._apply_codex_plugin_change(ctx) if agent == "codex" else None
        return {**result, **({"live": applied} if applied is not None else {})}

    def skill_read(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        path = str(params.get("path") or "").strip()
        if not path:
            raise RpcError("path required", "bad_params")
        try:
            return fsmod.read_personal_skill_file(
                path,
                personal_root=Path(ctx.operator.personal_root),
                home_dir=Path(ctx.operator.home_dir) if ctx.operator.home_dir else None,
                strip_frontmatter=bool(params.get("strip_frontmatter")),
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e

    def skill_list_files(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        path = str(params.get("path") or "").strip()
        if not path:
            raise RpcError("path required", "bad_params")
        try:
            return fsmod.list_personal_skill_dir(
                path,
                personal_root=Path(ctx.operator.personal_root),
                home_dir=Path(ctx.operator.home_dir) if ctx.operator.home_dir else None,
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e

    def skill_write(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        path = str(params.get("path") or "").strip()
        if not path:
            raise RpcError("path required", "bad_params")
        if "content" not in params or not isinstance(params.get("content"), str):
            raise RpcError("content required", "bad_params")
        self._quota_check(ctx, len(params["content"].encode("utf-8")))
        uid, gid = self._owner_ids(ctx)
        try:
            result = fsmod.write_personal_skill_file(
                path,
                params["content"],
                personal_root=Path(ctx.operator.personal_root),
                home_dir=Path(ctx.operator.home_dir) if ctx.operator.home_dir else None,
                owner_uid=uid,
                owner_gid=gid,
            )
        except fsmod.FsError as e:
            raise RpcError(e.message, e.code) from e
        self._quota_invalidate(ctx)
        return result

    def ccmgr_status(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        if not self.ccmgr:
            raise RpcError("cc-mgr not configured", "ccmgr_unavailable", 500)
        if ctx.kind == "admin":
            return self.ccmgr.status()
        require_operator(ctx)
        assert ctx.operator is not None
        return self.ccmgr.status(ctx.operator.id)

    def codex_status(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        """codex daemon 状态，与 ccmgr_status 同形、同鉴权口径。

        operator 身份只看得到自己那一个 daemon，admin 才拿全量——这条不是
        对称性洁癖：少了它，operator 面能查 Claude daemon 却查不到 codex 的，
        排查「会话起不来」时两个引擎的可观测性不对等。
        """
        if not self.codex:
            raise RpcError("codex not configured", "codex_unavailable", 500)
        if ctx.kind == "admin":
            return self.codex.status()
        require_operator(ctx)
        assert ctx.operator is not None
        return self.codex.status(ctx.operator.id)

    def ccmgr_ensure(self, ctx: AuthContext, params: dict[str, Any]) -> Any:
        require_operator(ctx)
        assert ctx.operator is not None
        if not self.ccmgr:
            raise RpcError("cc-mgr not configured", "ccmgr_unavailable", 500)
        if not self.ccmgr.enabled:
            raise RpcError(
                "cc-mgr disabled (bundle missing or unix sockets unavailable)",
                "ccmgr_disabled",
            )
        try:
            sock = self.ccmgr.ensure_daemon(ctx.operator)
        except CcMgrError as e:
            raise RpcError(str(e), e.code, 500) from e
        return {
            "operator": ctx.operator.id,
            "socket": str(sock),
            # 与 ccmgr_status 同一口径：operator 身份只看得到自己这一个 daemon。
            "status": self.ccmgr.status(ctx.operator.id),
        }
