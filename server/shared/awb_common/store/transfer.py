"""账号跨节点迁移：把一个 operator 的账本行整片导出/原样导入。

文件树那半边在 ``admin/operator_transfer.py``；这一层只管 MySQL 行。

导入是「替换」语义：先清掉目标节点上该 operator 的 workspaces/sessions，再按外键顺序把源行
插进去，id 原样保留（session 的 id 被引擎会话映射引用，重新生成 id 会断链）。

用量明细（turns / compliance_hits）和四张历史汇总（usage_daily / usage_turn_group_days /
usage_session_days / compliance_daily）按节点各存各的：不导出、不导入、不清理。历史用量属于
它发生时所在的节点，管理端把各节点用量相加，搬一份过去就双计了。``operators`` 行不重建——它由控制面投影在目标节点
先建好，这里只覆盖业务字段，绝不碰 ``unix_user/unix_uid/unix_gid``：那是目标节点
自己 useradd 出来的身份，覆盖成源 uid 会让目录属主和 passwd 对不上。
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from sqlalchemy import delete, select, update

from awb_common.store.models import (
    OperatorRow,
    SessionRow,
    WorkspaceRow,
    _row_dict,
)
from awb_common.store.types import Operator, _now
from awb_common.store.usage_compaction import LEDGER_MAINTENANCE_LOCK

#: 从源 ``operators`` 行带过来、且允许覆盖目标行的业务字段。``id``/``name``/
#: ``personal_root``/``unix_*``/``created_at`` 由目标节点的投影与 useradd 决定，
#: 不在其列——带了就会把目标身份写坏。
OPERATOR_TRANSFER_FIELDS = (
    "display_name",
    "credential_mode",
    "lifecycle",
    "workspace_quota_bytes",
    "token_quota_5h",
    "model_group_id",
    "kind",
)

#: 值为 NOT NULL 的字段：只有源行显式给了非空值才覆盖，避免把 None 写进约束列。
OPERATOR_REQUIRED_FIELDS = frozenset({"display_name", "credential_mode", "lifecycle", "kind"})

#: 可空字段：None 是合法取值（配额/分组 None = 跟随全局），照写。
OPERATOR_NULLABLE_FIELDS = frozenset(
    {"workspace_quota_bytes", "token_quota_5h", "model_group_id"}
)

#: 表 → 需要重写绝对路径的列。路径按「源 personal_root 前缀 → 目标前缀」改写：
#: 两节点 operators_root 相同时是恒等变换，但预检允许不同时也不至于写错。
_PATH_COLUMNS = {
    "workspaces": ("path",),
}


class TransferError(ValueError):
    def __init__(self, message: str, code: str = "transfer_failed") -> None:
        super().__init__(message)
        self.code = code


def _rewrite_path(value: str, *, source_root: Path, target_root: Path) -> str:
    """把源节点上的绝对路径改写为目标节点前缀。

    源路径不在 ``source_root`` 内就直接报错——静默保留旧路径会让目标节点的
    ``workspaces.path`` 指向一个不存在的目录，表现是「工作区列表有、点进去空」。
    """
    path = Path(str(value))
    try:
        rel = path.relative_to(source_root)
    except ValueError as error:
        raise TransferError(
            f"path outside source personal root: {value}", "transfer_path_escape"
        ) from error
    return str((target_root / rel).resolve())


class TransferMixin:
    def export_operator_rows(self, operator: Operator) -> dict[str, Any]:
        """导出该 operator 的全部账本行（不含 operators 行本身的身份字段）。"""
        with LEDGER_MAINTENANCE_LOCK, self._session() as s:
            op = s.get(OperatorRow, operator.id)
            if op is None:
                raise TransferError("operator not found", "not_found")
            operator_row = {name: getattr(op, name) for name in OPERATOR_TRANSFER_FIELDS}
            workspaces = [
                _row_dict(r)
                for r in s.scalars(
                    select(WorkspaceRow)
                    .where(WorkspaceRow.operator_id == operator.id)
                    .order_by(WorkspaceRow.name)
                ).all()
            ]
            sessions = [
                _row_dict(r)
                for r in s.scalars(
                    select(SessionRow)
                    .where(SessionRow.operator_id == operator.id)
                    .order_by(SessionRow.created_at)
                ).all()
            ]
        return {
            "operator": operator_row,
            "workspaces": workspaces,
            "sessions": sessions,
        }

    def replace_operator_rows(
        self,
        operator: Operator,
        rows: dict[str, Any],
        *,
        source_root: str,
        target_root: str,
    ) -> dict[str, int]:
        """清空该 operator 的账本行后导入源行（id 原样保留，路径重写）。

        ``source_root`` / ``target_root`` 是两边 ``personal_root`` 的绝对路径。
        整段在一个事务里跑：任一行插不进去就全部回滚，不留下半套数据。
        """
        source = Path(str(source_root)).resolve()
        target = Path(str(target_root)).resolve()

        workspaces_in = list(rows.get("workspaces") or [])
        sessions_in = list(rows.get("sessions") or [])

        workspace_ids = {str(r.get("id") or "") for r in workspaces_in}
        for sess in sessions_in:
            if str(sess.get("workspace_id") or "") not in workspace_ids:
                raise TransferError(
                    f"session {sess.get('id')} references unknown workspace",
                    "transfer_orphan_session",
                )

        deleted = {"sessions": 0, "workspaces": 0}
        with LEDGER_MAINTENANCE_LOCK, self._session() as s:
            deleted["sessions"] = s.execute(
                delete(SessionRow).where(SessionRow.operator_id == operator.id)
            ).rowcount
            deleted["workspaces"] = s.execute(
                delete(WorkspaceRow).where(WorkspaceRow.operator_id == operator.id)
            ).rowcount
            operator_row = dict(rows.get("operator") or {})
            fields: dict[str, Any] = {}
            for name in OPERATOR_REQUIRED_FIELDS:
                value = operator_row.get(name)
                if value not in (None, ""):
                    fields[name] = value
            for name in OPERATOR_NULLABLE_FIELDS:
                if name in operator_row:
                    fields[name] = operator_row.get(name)
            lifecycle = str(fields.get("lifecycle") or operator.lifecycle or "active")
            # active 由 lifecycle 推出，别信源行里的 active —— 归档账号搬过来后
            # 仍要能登录，靠的就是 lifecycle=active 这一条。
            fields["lifecycle"] = lifecycle
            fields["active"] = lifecycle == "active"
            fields["updated_at"] = _now()
            s.execute(
                update(OperatorRow).where(OperatorRow.id == operator.id).values(**fields)
            )

            for row in workspaces_in:
                values = dict(row)
                values["operator_id"] = operator.id
                for column in _PATH_COLUMNS["workspaces"]:
                    raw = values.get(column)
                    if raw:
                        values[column] = _rewrite_path(
                            str(raw), source_root=source, target_root=target
                        )
                s.add(WorkspaceRow(**values))
            s.flush()
            for row in sessions_in:
                values = dict(row)
                values["operator_id"] = operator.id
                # 源里遗留的 running 在目标节点是悬空的（没有对应进程），一律降为 idle。
                if str(values.get("status") or "") == "running":
                    values["status"] = "idle"
                s.add(SessionRow(**values))

        return {
            "workspaces": len(workspaces_in),
            "sessions": len(sessions_in),
            "replaced": deleted,
        }
