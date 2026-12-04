"""用户跨节点迁移的编排：预检 → 供给目标 → 预拷贝 → 冻结 → 补增量 → 落位 → 校验 → 翻归属 → 驱逐源。

这是「管理端归属节点改派」的真迁移实现。原来的改派只改 ``user_node_assignments``
一行、让目标节点从零 provision，源节点数据一概不动；本编排在翻归属之前把账号的
落盘数据与账本行整个搬到目标节点，用户在客户端无需重登、无需改地址，只经历一次
短暂断连后自动重连到新节点。

编排与传输分开：``MigrationTransport`` 协议负责「怎么跟节点说话」（HTTP/流式），
本模块只负责「先做什么后做什么、失败怎么回滚」。测试用假 transport 就能把阶段机、
翻归属时序、回滚方向全部覆盖，不必真起节点。

**为什么能搬几十 GB**：数据按「清单比对 → 只传差异」一轮轮同步到目标节点的暂存树
（协议见 ``awb_common/admin/operator_transfer.py``），控制面只做流式转发、不落盘，
没有整体超时，只认「多久没有数据流动」。大头在**预拷贝**阶段搬完，那时用户照常在用；
**冻结**之后只补这段时间的改动，停机时间跟改动量走，不跟账号体积走。失败时暂存保留，
再发起一次迁移只补缺的部分。

**关键时序**：冻结阶段把账号从源节点摘掉（停运行时 + 撤投影，旧票当场失效），之后
心跳也不再把它下发回源节点——否则客户端会重连回源节点接着写，最后一轮之后写的
东西翻完归属就丢了。全部数据落地（commit/verify）必须发生在翻归属（flip）**之前**，
顺序倒了用户会「连回空源站」。失败回滚方向由 ``flipped`` 决定：翻之前失败把投影推回
源节点（落位过就先清目标）；翻之后失败反向 flip 回源（源数据没动过，秒级恢复）。
"""

from __future__ import annotations

import logging
import time
from typing import Any, Callable, Protocol

log = logging.getLogger("awb.cp.migration")

#: 各类节点调用的超时（秒）。传输类调用不设整体超时，这里是「多久没有任何数据
#: 流动就判卡死」：目标节点比对完清单要先删掉多余条目才回包，百万文件要几十秒。
STALL_TIMEOUT = 300.0
#: 落位：导入账本行 + 改名 + 数一遍文件 + 隔离修复，都在冻结之后、一次 RPC 里做完。
COMMIT_TIMEOUT = 1800.0
STOP_TIMEOUT = 60.0
STATUS_TIMEOUT = 20.0
#: 预检算账号体积要遍历整个个人目录，GB 级工作区比普通状态查询慢得多。
SIZE_TIMEOUT = 120.0

#: 节点至少要会这一版迁移协议（按清单增量同步）。
MIGRATION_PROTOCOL = 2

#: 预拷贝最多跑几轮；一轮要传的少于这个数就去冻结，剩下的交给冻结后那一轮。
PRECOPY_MAX_ROUNDS = 3
PRECOPY_SETTLE_BYTES = 256 * 1024 * 1024

#: 进度最多每秒写一次库。
PROGRESS_INTERVAL_SEC = 1.0

#: 迁移跑完后目标盘至少还要剩这么多：节点盘是所有账号共用的，迁移不能把它吃满。
DISK_HEADROOM_BYTES = 1024 * 1024 * 1024

PHASES = (
    "preflight",
    "provision",
    "precopy",
    "freeze",
    "final",
    "commit",
    "verify",
    "flip",
    "evict",
    "done",
)

#: 落位已经动过目标节点上的账号目录与账本行：从这里起失败要清目标。
_TOUCHED_TARGET_PHASES = ("commit", "verify", "flip")


class MigrationError(RuntimeError):
    def __init__(self, message: str, code: str = "migration_failed") -> None:
        super().__init__(message)
        self.code = code


class MigrationCancelled(MigrationError):
    def __init__(self) -> None:
        super().__init__("迁移已取消", "cancelled")


class MigrationTransport(Protocol):
    """编排需要节点侧提供的能力。实现方负责鉴权、寻址、流式收发。"""

    def node_status(self, node_id: str) -> dict[str, Any]: ...

    def user_data_size(self, node_id: str, user_id: str) -> dict[str, Any]: ...

    def evict_source(self, node_id: str, user_id: str) -> Any: ...

    def push_projection(self, node_id: str, user: dict[str, Any]) -> Any: ...

    def sync_round(
        self,
        source_node_id: str,
        target_node_id: str,
        user_id: str,
        *,
        with_rows: bool,
        on_plan: Callable[[dict[str, Any]], None],
        on_progress: Callable[[int], None],
    ) -> dict[str, Any]:
        """跑一轮同步：源清单 → 目标比对 → 源按 need 出内容 → 目标落暂存。

        比对结果先交给 ``on_plan``，传输中按已转发字节数回调 ``on_progress``。
        返回 ``{"plan": 目标比对结果, "stage": 目标落暂存结果}``。
        """
        ...

    def commit(self, node_id: str, user_id: str) -> dict[str, Any]: ...

    def clear_staging(self, node_id: str, user_id: str) -> Any: ...

    def clear_user_data(self, node_id: str, user_id: str) -> Any: ...

    def remove_user(self, node_id: str, user_id: str) -> Any: ...


def build_plan(service: Any, params: dict[str, Any]) -> dict[str, Any]:
    """预检：只读校验，不落任何改动。返回带 ``warnings`` / ``blockers`` 的计划。

    出现 ``blockers`` 时调用方应拒绝启动迁移。``warnings`` 不阻断。
    """
    from awb_cp.service import ControlPlaneError, operator_identifier

    user_id = operator_identifier(params)
    current = service.operator_view(user_id)
    source_node_id = str(current.get("home_node_id") or "")
    target_node_id = str(params.get("home_node_id") or params.get("node_id") or "")
    blockers: list[str] = []
    warnings: list[str] = []
    if not target_node_id:
        blockers.append("target_node_required")
    if source_node_id == target_node_id:
        blockers.append("already_on_target_node")

    source_node = service.get_node(source_node_id) if source_node_id else None
    target_node = service.get_node(target_node_id) if target_node_id else None
    if source_node_id and source_node is None:
        blockers.append("source_node_missing")
    if target_node_id and target_node is None:
        blockers.append("target_node_missing")
    for node, prefix in ((source_node, "source"), (target_node, "target")):
        if node is None:
            continue
        if str(node.get("status") or "") != "online":
            blockers.append(f"{prefix}_node_offline")
        sync = str(node.get("config_sync_status") or "")
        if sync not in ("", "applied"):
            blockers.append(f"{prefix}_config_not_applied")

    plan: dict[str, Any] = {
        "user_id": current["id"],
        "username": current.get("username"),
        "source_node_id": source_node_id,
        "target_node_id": target_node_id,
        "source_node": source_node,
        "target_node": target_node,
        "blockers": blockers,
        "warnings": warnings,
    }
    if blockers:
        return plan

    # 两边 operators_root 必须一致：账号目录绝对路径变了，Claude transcript
    # （claude-home/projects 按 cwd 编码）与 Codex rollout 的查找就会落空，
    # 续聊静默断掉。路径一致是「用户无感知」的硬前提。
    try:
        source_status = service.migration_transport.node_status(source_node_id)
        target_status = service.migration_transport.node_status(target_node_id)
    except ControlPlaneError as error:
        plan["blockers"] = blockers + [f"node_status_unreachable:{error}"]
        return plan
    for status, prefix in ((source_status, "source"), (target_status, "target")):
        if int(status.get("migration_protocol") or 0) < MIGRATION_PROTOCOL:
            blockers.append(f"{prefix}_node_outdated")
    src_root = str(source_status.get("operators_root") or "")
    dst_root = str(target_status.get("operators_root") or "")
    if src_root and dst_root and src_root != dst_root:
        blockers.append("operators_root_mismatch")
    plan["source_operators_root"] = src_root
    plan["target_operators_root"] = dst_root
    _check_disk(service, plan, current["id"], target_status)
    return plan


def _check_disk(
    service: Any,
    plan: dict[str, Any],
    user_id: str,
    target_status: dict[str, Any],
) -> None:
    """按账号体积查目标盘够不够，迁完至少还剩 ``DISK_HEADROOM_BYTES``。

    数据只在目标节点 operators_root 那块盘上多一份（暂存树落位靠改名），源节点和
    控制面只做流式转发，不占盘。节点没报可用空间、或算不出账号体积时只给警告，不拦。
    """
    try:
        size = int(service.migration_transport.user_data_size(plan["source_node_id"], user_id).get("bytes") or 0)
    except Exception:  # noqa: BLE001 — 遍历超时之类，不拦
        plan["warnings"].append("disk_check_unavailable")
        return
    plan["user_bytes"] = size
    free = target_status.get("operators_root_free_bytes")
    if free is None:
        plan["warnings"].append("disk_check_unavailable")
    elif int(free) - size < DISK_HEADROOM_BYTES:
        plan["blockers"].append("target_disk_insufficient")


def run_migration(service: Any, store: Any, migration: dict[str, Any]) -> None:
    """跑一次迁移，按阶段推进并把进度写回 store。异常一律落成 failed / cancelled + 回滚。"""
    migration_id = migration["id"]
    user_id = migration["user_id"]
    source_node_id = migration["source_node_id"]
    target_node_id = migration["target_node_id"]
    transport = service.migration_transport
    frozen = False

    def phase(name: str) -> None:
        store.update_migration(migration_id, phase=name, bytes_total=None, bytes_done=None)

    def check_cancel() -> None:
        if not frozen and (store.get_migration(migration_id) or {}).get("cancel_requested"):
            raise MigrationCancelled()

    def sync(with_rows: bool) -> dict[str, Any]:
        last = [0.0]

        def on_plan(planned: dict[str, Any]) -> None:
            store.update_migration(
                migration_id,
                bytes_total=int(planned.get("stream_bytes") or 0),
                bytes_done=0,
                files_total=int(planned.get("total_files") or 0),
            )
            check_cancel()

        def on_progress(done: int) -> None:
            now = time.monotonic()
            if now - last[0] < PROGRESS_INTERVAL_SEC:
                return
            last[0] = now
            store.update_migration(migration_id, bytes_done=done)
            check_cancel()

        result = transport.sync_round(
            source_node_id,
            target_node_id,
            user_id,
            with_rows=with_rows,
            on_plan=on_plan,
            on_progress=on_progress,
        )
        planned = result.get("plan") or {}
        store.update_migration(migration_id, bytes_done=int(planned.get("stream_bytes") or 0))
        return result

    try:
        user = store.get_user(user_id)
        if user is None:
            raise MigrationError("user disappeared before migration", "user_missing")

        # 1) 目标节点供给同名账号（建行 + useradd + 目录树），暂存树要按它的 uid/gid 落属主。
        phase("provision")
        provisioned = transport.push_projection(target_node_id, user)
        if isinstance(provisioned, dict) and provisioned.get("ok") is False:
            raise MigrationError(
                f"target provision failed: {provisioned.get('error') or 'unknown'}", "provision_failed"
            )

        # 2) 预拷贝：用户照常在用，大头在这里搬完。一轮要传的已经不多就收手。
        phase("precopy")
        for _ in range(PRECOPY_MAX_ROUNDS):
            check_cancel()
            planned = sync(with_rows=False)["plan"]
            if int(planned.get("need_bytes") or 0) <= PRECOPY_SETTLE_BYTES:
                break
        check_cancel()

        # 3) 冻结：停源节点运行时并撤掉投影，旧票当场失效，客户端连不回源节点接着写
        #    （心跳对账在冻结后也不会把它下发回去）。最后一轮因此是一致快照。
        phase("freeze")
        frozen = True
        transport.evict_source(source_node_id, user_id)

        # 4) 最后一轮：补齐预拷贝期间的改动，带上账本行。
        phase("final")
        final = sync(with_rows=True)
        expected_rows = (final.get("stage") or {}).get("rows") or {}
        expected_files = (final.get("plan") or {}).get("total_files")

        # 5) 目标节点落位（改名 + 导入账本行 + 隔离修复）。
        phase("commit")
        committed = transport.commit(target_node_id, user_id)
        if not committed.get("ok", True):
            raise MigrationError(str(committed.get("error") or "target commit failed"), "commit_failed")

        phase("verify")
        _verify_counts(expected_rows, committed.get("rows") or {})
        _verify_files(expected_files, committed.get("files_total"))

        # 6) 全部数据落地后才翻归属。``assign_user`` 一成功就立刻落 flipped=True：
        #    那一刻是真正的不可逆点，之后任何失败（哪怕只是推投影失败）都该走
        #    「翻回源」而不是「清目标」——否则归属已指目标、数据却被清掉。
        phase("flip")
        store.assign_user(user_id, target_node_id)
        store.update_migration(migration_id, flipped=True)
        refreshed = store.get_user(user_id) or user
        transport.push_projection(target_node_id, refreshed)

        # 7) 翻完再驱逐一次源节点：冻结之后到翻归属之间若有推送把投影挂回去过，
        #    这里兜底摘掉。失败只告警——心跳对账也会摘，只是慢一点。
        phase("evict")
        try:
            transport.evict_source(source_node_id, user_id)
        except Exception:  # noqa: BLE001
            log.warning("migration %s: evict source projection failed (non-fatal)", migration_id)

        phase("done")
        store.update_migration(
            migration_id,
            state="succeeded",
            finished_at=_now(store),
        )
        log.info("migration %s succeeded: user=%s %s -> %s",
                 migration_id, user_id, source_node_id, target_node_id)
    except Exception as error:  # noqa: BLE001 — 任何失败都要回收 + 记账
        cancelled = isinstance(error, MigrationCancelled)
        reached = str((store.get_migration(migration_id) or {}).get("phase") or "")
        # 先落终态：账号不再算「迁移中」，回滚推回源节点的投影才不会被挡掉，
        # 心跳对账也会照常下发。
        store.update_migration(
            migration_id,
            state="cancelled" if cancelled else "failed",
            error_text=None if cancelled else str(error)[:2000],
            finished_at=_now(store),
        )
        _rollback(
            service,
            store,
            migration_id,
            user_id,
            source_node_id,
            target_node_id,
            touched_target=reached in _TOUCHED_TARGET_PHASES,
            drop_staging=cancelled,
        )
        if cancelled:
            log.info("migration %s cancelled", migration_id)
        else:
            log.exception("migration %s failed", migration_id)


def _verify_counts(expected: dict[str, Any], actual: dict[str, Any]) -> None:
    """目标落盘的行数要和源导出的对得上，对不上说明搬丢了。"""
    for key in (
        "workspaces",
        "sessions",
    ):
        want = expected.get(key)
        if want is None:
            continue
        got = actual.get(key)
        if got is None or int(got) != int(want):
            raise MigrationError(
                f"row count mismatch on {key}: source={want} target={got}",
                "verify_mismatch",
            )


def _verify_files(want: Any, got: Any) -> None:
    """目标落位前暂存树里的普通文件数，要等于冻结后源清单里的普通文件数。"""
    if want is None or got is None or int(got) != int(want):
        raise MigrationError(
            f"file count mismatch: source={want} target={got}", "verify_mismatch"
        )


def _rollback(
    service: Any,
    store: Any,
    migration_id: str,
    user_id: str,
    source_node_id: str,
    target_node_id: str,
    *,
    touched_target: bool,
    drop_staging: bool,
) -> None:
    """失败回收。

    - 翻归属之后：反向 flip 回源（源数据没动过）。
    - 翻之前、已落位：目标账号目录与账本行被换过，清掉；暂存随落位已消失。
    - 翻之前、未落位：目标账号没动过，暂存留着给下次续传；取消则一并删掉暂存。

    冻结时把账号从源节点摘掉过，最后都把投影推回去让用户立刻能用；推不到有心跳兜底。
    """
    transport = service.migration_transport
    current = store.get_migration(migration_id) or {}
    if bool(current.get("flipped")):
        try:
            store.assign_user(user_id, source_node_id)
            user = store.get_user(user_id)
            if user is not None:
                transport.push_projection(source_node_id, user)
        except Exception:  # noqa: BLE001
            log.exception("migration %s: rollback flip back to source failed", migration_id)
        return
    if touched_target:
        try:
            transport.clear_user_data(target_node_id, user_id)
        except Exception:  # noqa: BLE001
            log.warning("migration %s: rollback cleanup on target failed", migration_id)
    if touched_target or drop_staging:
        try:
            transport.clear_staging(target_node_id, user_id)
        except Exception:  # noqa: BLE001
            log.warning("migration %s: clearing target staging failed", migration_id)
    try:
        user = store.get_user(user_id)
        if user is not None:
            transport.push_projection(source_node_id, user)
    except Exception:  # noqa: BLE001
        log.warning("migration %s: rollback re-projection on source failed", migration_id)


def _now(store: Any) -> str:
    from awb_cp.control_store import iso_utc

    return iso_utc()
