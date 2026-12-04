"""控制面调过来的数字员工管理操作。

参数里的 ``user_id`` 是控制面 ``users.id``，由控制面鉴权后传来（节点管理票）：

- ``team_oneshot``：以这个用户的身份走 ``model_oneshot`` 的辅助模型（对话起标题、快捷操作，用量记在他名下）
- ``team_draft``：以这个用户的身份、用他在表单里选的模型走 ``model_oneshot`` 的 long_form（AI 起草数字员工配置）
- ``team_models``：这个用户按模型分组能用的模型目录（新建 / 编辑数字员工时选模型）
- ``team_quota_charge``：把数字员工的一段用量记到叫它干活的人（这里的 ``user_id``）头上，并回答他额度用完没有。
  ``tokens=0`` 是运行开跑前的放行检查，和 Solo 发消息一样会替他开活动窗口
- ``team_ssh_host_list|add|update|remove|test``：以数字员工自己的身份读写它 ``~/.ssh/`` 下的主机清单。
  直接复用桌面「远程控制 · SSH」那套实现（``RpcRouter.ssh_host_*``），探测在它自己的沙箱里跑，
  ``hosts.json`` / 密钥落盘时按它的 UID/GID 收归
"""

from __future__ import annotations

from pathlib import Path
from typing import Any, Callable

from awb_common.engine import VALID_ENGINES
from awb_common.node_ops import NodeOpsError
from awb_common.store.types import AuthContext
from awb_node.workspace import fs as fsmod

#: 起标题、快捷操作给到 model_oneshot 的上限
ONESHOT_MAX_TOKENS = 1024
#: 起草要一次回整份配置（指令可能上千字），走 long_form 的上限
DRAFT_MAX_TOKENS = 8192

_SSH_METHODS = ("list", "add", "update", "remove", "test")


def node_router(node_ops: Any) -> Any:
    """节点上的 ``RpcRouter``。数字员工不登录桌面，它的 SSH helper 只由团队管理操作拉起：
    没有现成的就自建一份挂在 ``node_ops.rpc_router``，各模块共用同一份（helper 的拉起锁在 router 里）。"""
    router = getattr(node_ops, "rpc_router", None)
    if router is None:
        from awb_node.rpc import RpcRouter

        router = RpcRouter(node_ops.store, ccmgr=node_ops.ccmgr, codex=node_ops.codex, settings=node_ops.settings)
        node_ops.rpc_router = router
    return router


def admin_handlers(node_ops: Any) -> dict[str, Callable[[dict[str, Any]], Any]]:
    def operator(params: dict[str, Any]) -> Any:
        if not str(params.get("user_id") or "").strip():
            raise NodeOpsError("user_id required", "bad_params")
        return node_ops._operator({"user_id": params["user_id"]})  # noqa: SLF001

    def engine_of(params: dict[str, Any]) -> str:
        engine = str(params.get("engine") or "").strip()
        if engine not in VALID_ENGINES:
            raise NodeOpsError(f"engine must be one of {VALID_ENGINES}", "bad_params")
        return engine

    def team_oneshot(params: dict[str, Any]) -> Any:
        from awb_node.model_oneshot import OneShotError, run_oneshot

        op = operator(params)
        try:
            return run_oneshot(
                node_ops.store,
                op,
                prompt=params.get("prompt"),
                max_tokens=ONESHOT_MAX_TOKENS,
                engine=engine_of(params),
            )
        except OneShotError as error:
            raise NodeOpsError(error.message, error.code) from error

    def team_draft(params: dict[str, Any]) -> Any:
        from awb_node.model_oneshot import OneShotError, run_oneshot

        model = str(params.get("model") or "").strip()
        if not model:
            raise NodeOpsError("model required", "bad_params")
        op = operator(params)
        try:
            return run_oneshot(
                node_ops.store,
                op,
                prompt=params.get("prompt"),
                model=model,
                max_tokens=DRAFT_MAX_TOKENS,
                engine=engine_of(params),
                long_form=True,
            )
        except OneShotError as error:
            raise NodeOpsError(error.message, error.code) from error

    def team_models(params: dict[str, Any]) -> Any:
        from awb_common.engine import models as modelsmod

        engine = engine_of(params)
        catalog = modelsmod.list_models(operator=operator(params), engine=engine)
        return {
            "engine": engine,
            "models": [
                {
                    "id": m["id"],
                    "display_name": m.get("display_name") or m.get("name") or m["id"],
                    "efforts": m.get("efforts") or [],
                    "default_effort": m.get("default_effort") or "",
                }
                for m in catalog.get("models") or []
            ],
            "default_model": catalog.get("default_model") or "",
            "error": catalog.get("error"),
        }

    def team_quota_charge(params: dict[str, Any]) -> Any:
        from awb_common.quota import token as token_quota

        op = operator(params)
        tokens = params.get("tokens")
        if isinstance(tokens, bool) or not isinstance(tokens, int) or tokens < 0:
            raise NodeOpsError("tokens must be a non-negative integer", "bad_params")
        if tokens == 0:
            try:
                token_quota.ensure_can_send(op, node_ops.store)
                hit = None
            except token_quota.TokenQuotaError as error:
                hit = (error.message, error.resets_at)
        else:
            token_quota.record(op, tokens=tokens)
            hit = token_quota.check_exceeded(op, node_ops.store)
        if hit is None:
            return {"exhausted": False, "message": "", "resets_at": None}
        return {"exhausted": True, "message": hit[0], "resets_at": hit[1]}

    def ssh_handler(name: str) -> Callable[[dict[str, Any]], Any]:
        def handle(params: dict[str, Any]) -> Any:
            from awb_node.rpc import RpcError

            op = operator(params)
            ssh_dir = Path(op.personal_root).resolve() / "home" / ".ssh"
            if name != "list":
                # HOME 由 provision 建好并归它；还没建好就别替它建（会落成 root 的）
                if not ssh_dir.parent.is_dir():
                    raise NodeOpsError("employee home is not provisioned yet, retry shortly", "team_employee_unprovisioned")
                # ~/.ssh 缺了就补成它的 0700；它被换成软链时这里就报错，不会顺着链接替 root 建 / 改别处
                try:
                    with fsmod.ssh_dir_fd(ssh_dir, create=True, uid=op.unix_uid, gid=op.unix_gid):
                        pass
                except fsmod.FsError as error:
                    raise NodeOpsError(error.message, error.code) from error
            rpc_params = {k: v for k, v in params.items() if k != "user_id"}
            try:
                return getattr(node_router(node_ops), f"ssh_host_{name}")(AuthContext(kind="operator", operator=op), rpc_params)
            except RpcError as error:
                raise NodeOpsError(error.message, error.code) from error

        return handle

    def team_solo_ssh_host_read(params: dict[str, Any]) -> Any:
        op = operator(params)
        ssh_dir = Path(op.personal_root).resolve() / "home" / ".ssh"
        try:
            return fsmod.get_ssh_host_secret(ssh_dir, id=params["id"])
        except fsmod.FsError as error:
            if error.code == "ssh_not_found":
                return None
            raise NodeOpsError(error.message, error.code) from error

    def team_project_ssh_files(params: dict[str, Any]) -> Any:
        from awb_node.tools.sshhelper import SshHelperError

        op = operator(params)
        args = {key: params[key] for key in ("host", "secret", "root", "path", "action", "max_bytes", "fingerprint")}
        if args["action"] == "chunk":
            args["offset"] = params["offset"]
        try:
            return node_router(node_ops).ssh_helper.project_files(op, args, resource_id=params.get("resource_id"))
        except SshHelperError as error:
            raise NodeOpsError(error.message, error.code) from error

    handlers: dict[str, Callable[[dict[str, Any]], Any]] = {
        "team_oneshot": team_oneshot,
        "team_draft": team_draft,
        "team_models": team_models,
        "team_quota_charge": team_quota_charge,
        "team_project_ssh_files": team_project_ssh_files,
        "team_solo_ssh_host_read": team_solo_ssh_host_read,
    }
    for name in _SSH_METHODS:
        handlers[f"team_ssh_host_{name}"] = ssh_handler(name)
    return handlers
