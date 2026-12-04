"""operators 表：账号行的增删改查、UID 绑定、personal_root。"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from sqlalchemy import delete, select, update
from sqlalchemy.exc import IntegrityError

from awb_common.store.models import (
    ComplianceDailyRow,
    ComplianceHitRow,
    OperatorRow,
    SessionRow,
    TurnRow,
    UsageBindingRow,
    UsageTurnBindingRow,
    UsageDailyRow,
    UsageSessionDayRow,
    UsageTurnGroupDayRow,
    WorkspaceRow,
)
from awb_common.store.types import UNCHANGED, Operator, _now, new_id
from awb_common.store.usage_compaction import LEDGER_MAINTENANCE_LOCK


class OperatorMixin:
    def used_unix_uids(self, *, exclude_operator_id: str | None = None) -> set[int]:
        """UIDs already bound in the operators table (any lifecycle, non-NULL)."""
        stmt = select(OperatorRow.unix_uid).where(OperatorRow.unix_uid.is_not(None))
        if exclude_operator_id:
            stmt = stmt.where(OperatorRow.id != exclude_operator_id)
        with self._session() as s:
            uids = s.scalars(stmt).all()
        return {int(uid) for uid in uids if uid is not None}

    def find_operators_by_unix_uid(self, uid: int) -> list[Operator]:
        with self._session() as s:
            rows = s.scalars(
                select(OperatorRow)
                .where(OperatorRow.unix_uid == int(uid))
                .order_by(OperatorRow.created_at, OperatorRow.name)
            ).all()
            return [self._row_operator(row) for row in rows]

    def create_operator(
        self,
        name: str,
        display_name: str | None = None,
        *,
        personal_root: str | Path | None = None,
        unix_user: str | None = None,
        unix_uid: int | None = None,
        unix_gid: int | None = None,
        home_dir: str | None = None,
        credential_mode: str = "inherit",
        lifecycle: str = "active",
        created_unix: bool = False,
        workspace_quota_bytes: int | None = None,
    ) -> Operator:
        name = name.strip()
        if not name or "/" in name or "\\" in name or ".." in name:
            raise ValueError("invalid operator name")
        if credential_mode not in ("inherit", "operator_file", "operator_env"):
            raise ValueError("invalid credential_mode")
        op_id = new_id("op_")
        operators_root = self.operators_root.resolve()
        root = Path(personal_root).resolve() if personal_root is not None else (operators_root / name).resolve()
        if root.parent != operators_root:
            raise ValueError("personal_root must be a direct child of operators_root")
        root.mkdir(parents=True, exist_ok=True)
        (root / "workspaces").mkdir(exist_ok=True)
        dn = name
        created = _now()
        with self._session() as s:
            s.add(
                OperatorRow(
                    id=op_id,
                    name=name,
                    display_name=dn,
                    personal_root=str(root),
                    created_at=created,
                    active=True,
                    unix_user=unix_user,
                    unix_uid=unix_uid,
                    unix_gid=unix_gid,
                    home_dir=home_dir,
                    credential_mode=credential_mode,
                    lifecycle=lifecycle,
                    created_unix=bool(created_unix),
                    workspace_quota_bytes=workspace_quota_bytes,
                )
            )
            try:
                s.flush()
            except IntegrityError as e:
                raise ValueError(f"operator already exists: {name}") from e
        return Operator(
            op_id,
            name,
            dn,
            str(root),
            created,
            True,
            unix_user,
            unix_uid,
            unix_gid,
            home_dir,
            credential_mode,
            lifecycle,
            created_unix,
            workspace_quota_bytes,
        )

    def get_operator_by_name(self, name: str) -> Operator | None:
        with self._session() as s:
            row = s.scalars(select(OperatorRow).where(OperatorRow.name == name)).first()
            return self._row_operator(row) if row else None

    def get_operator(self, op_id: str) -> Operator | None:
        with self._session() as s:
            row = s.get(OperatorRow, op_id)
            return self._row_operator(row) if row else None

    def list_operators(self) -> list[Operator]:
        with self._session() as s:
            rows = s.scalars(select(OperatorRow).order_by(OperatorRow.name)).all()
            return [self._row_operator(r) for r in rows]

    def update_operator(
        self,
        name_or_id: str,
        *,
        display_name: str | None = None,
        workspace_quota_bytes: int | None | object = UNCHANGED,
        token_quota_5h: int | None | object = UNCHANGED,
    ) -> Operator | None:
        op = self.get_operator_by_name(name_or_id) or self.get_operator(name_or_id)
        if not op:
            return None
        fields: dict[str, Any] = {}
        if display_name is not None:
            fields["display_name"] = display_name
        if workspace_quota_bytes is not UNCHANGED:
            fields["workspace_quota_bytes"] = (
                None if workspace_quota_bytes is None else int(workspace_quota_bytes)
            )
        if token_quota_5h is not UNCHANGED:
            fields["token_quota_5h"] = None if token_quota_5h is None else int(token_quota_5h)
        if not fields:
            return op
        fields["updated_at"] = _now()
        with self._session() as s:
            s.execute(update(OperatorRow).where(OperatorRow.id == op.id).values(**fields))
        return self.get_operator(op.id)

    def set_operator_model_group(self, name_or_id: str, group_id: str | None) -> Operator | None:
        """记下 CP 投影下来的模型分组。分组定义本身在运行时配置里，这里只存归属。"""
        op = self.get_operator_by_name(name_or_id) or self.get_operator(name_or_id)
        if not op:
            return None
        with self._session() as s:
            s.execute(
                update(OperatorRow)
                .where(OperatorRow.id == op.id)
                .values(model_group_id=group_id or None, updated_at=_now())
            )
        return self.get_operator(op.id)

    def set_operator_kind(self, name_or_id: str, kind: str) -> Operator | None:
        """记下 CP 投影下来的账号种类（human / ai）。"""
        op = self.get_operator_by_name(name_or_id) or self.get_operator(name_or_id)
        if not op:
            return None
        with self._session() as s:
            s.execute(
                update(OperatorRow).where(OperatorRow.id == op.id).values(kind=kind, updated_at=_now())
            )
        return self.get_operator(op.id)

    def set_operator_active(self, name_or_id: str, active: bool) -> Operator | None:
        op = self.get_operator_by_name(name_or_id) or self.get_operator(name_or_id)
        if not op:
            return None
        with self._session() as s:
            s.execute(
                update(OperatorRow).where(OperatorRow.id == op.id).values(active=bool(active))
            )
        return self.get_operator(op.id)

    def set_operator_lifecycle(self, name_or_id: str, lifecycle: str) -> Operator | None:
        op = self.get_operator_by_name(name_or_id) or self.get_operator(name_or_id)
        if not op:
            return None
        lifecycle = lifecycle.strip().lower()
        allowed = {
            "provisioning",
            "active",
            "suspended",
            "isolation_degraded",
            "archived",
        }
        if lifecycle not in allowed:
            raise ValueError(f"invalid lifecycle: {lifecycle}")
        with self._session() as s:
            s.execute(
                update(OperatorRow)
                .where(OperatorRow.id == op.id)
                .values(lifecycle=lifecycle, updated_at=_now())
            )
            # suspended/archived operators cannot authenticate
            s.execute(
                update(OperatorRow)
                .where(OperatorRow.id == op.id)
                .values(active=lifecycle == "active")
            )
        return self.get_operator(op.id)

    def delete_operator(self, name_or_id: str, *, keep_history: bool = False) -> Operator | None:
        """物理删除一个 operator 的业务数据行。

        ``keep_history`` 留下用量明细（turns / compliance_hits）和四张历史汇总：账号迁走后，
        它在本节点的历史用量仍属于本节点，管理端把各节点相加才得到全历史。节点账号 id 随账号
        记录一起没了，所以这些行的 operator_id 改写成账号名（控制面的用户 id），控制面才认得出
        是谁，孤儿清理也才知道它还有主。

        调用方负责先停 runtime、再删 Linux 用户与 personal_root 目录。
        返回删除前的 Operator 行；不存在返回 None。

        历史汇总表（usage_daily / usage_turn_group_days / usage_session_days /
        compliance_daily）必须一起删：它们的 operator_id 没有外键约束（迁移要按原
        id 整片搬运，加外键会挡住「先建行再落账本」的顺序），漏删就留下永久孤儿行，
        报表按 operator_id 聚合时会把已删账号的数算进全局。
        """
        op = self.get_operator_by_name(name_or_id) or self.get_operator(name_or_id)
        if not op:
            return None
        with LEDGER_MAINTENANCE_LOCK, self._session() as s:
            if not keep_history:
                s.execute(delete(TurnRow).where(TurnRow.operator_id == op.id))
                s.execute(delete(ComplianceHitRow).where(ComplianceHitRow.operator_id == op.id))
            s.execute(delete(UsageBindingRow).where(UsageBindingRow.operator_id == op.id))
            s.execute(delete(UsageTurnBindingRow).where(UsageTurnBindingRow.operator_id == op.id))
            s.execute(delete(SessionRow).where(SessionRow.operator_id == op.id))
            s.execute(delete(WorkspaceRow).where(WorkspaceRow.operator_id == op.id))
            if not keep_history:
                for summary_model in (
                    UsageDailyRow,
                    UsageTurnGroupDayRow,
                    UsageSessionDayRow,
                    ComplianceDailyRow,
                ):
                    s.execute(delete(summary_model).where(summary_model.operator_id == op.id))
            if keep_history and op.name != op.id:
                self._rekey_usage_history(s, old_id=op.id, new_id=op.name)
            s.execute(delete(OperatorRow).where(OperatorRow.id == op.id))
        return op

    @staticmethod
    def _rekey_usage_history(s: Any, *, old_id: str, new_id: str) -> None:
        # usage_session_days 有 (day, operator_id, session_id) 唯一键：新 id 下已有同一天同一会话
        # 的行（来回迁移留下的）时，旧行是重复的集合元素，直接丢；其余几张表重复行汇总时照样求和。
        existing = set(
            s.execute(
                select(UsageSessionDayRow.day, UsageSessionDayRow.session_id).where(
                    UsageSessionDayRow.operator_id == new_id
                )
            ).all()
        )
        for day, session_id in s.execute(
            select(UsageSessionDayRow.day, UsageSessionDayRow.session_id).where(
                UsageSessionDayRow.operator_id == old_id
            )
        ).all():
            if (day, session_id) in existing:
                s.execute(
                    delete(UsageSessionDayRow).where(
                        UsageSessionDayRow.operator_id == old_id,
                        UsageSessionDayRow.day == day,
                        UsageSessionDayRow.session_id == session_id,
                    )
                )
        for model in (
            TurnRow,
            ComplianceHitRow,
            UsageDailyRow,
            UsageTurnGroupDayRow,
            UsageSessionDayRow,
            ComplianceDailyRow,
        ):
            s.execute(
                update(model).where(model.operator_id == old_id).values(operator_id=new_id)
            )

    def purge_orphan_usage_history(self, known_ids: set[str]) -> int:
        """删掉账号已不在本节点、控制面也已删除的账号留下的用量明细与汇总，返回删掉的行数。

        账号迁走后源节点留着它的历史用量；控制面删号之后这些行就没有主了，由孤儿清理收走。
        """
        with LEDGER_MAINTENANCE_LOCK, self._session() as s:
            keep = set(known_ids) | set(s.scalars(select(OperatorRow.id)).all())
            removed = 0
            for model in (
                TurnRow,
                ComplianceHitRow,
                UsageDailyRow,
                UsageTurnGroupDayRow,
                UsageSessionDayRow,
                ComplianceDailyRow,
            ):
                orphans = set(s.scalars(select(model.operator_id).distinct()).all()) - keep
                if orphans:
                    removed += s.execute(
                        delete(model).where(model.operator_id.in_(orphans))
                    ).rowcount
        return int(removed)

    def set_operator_os_binding(
        self,
        name_or_id: str,
        *,
        unix_user: str | None,
        unix_uid: int | None,
        unix_gid: int | None,
        home_dir: str | None,
        created_unix: bool,
    ) -> Operator | None:
        op = self.get_operator_by_name(name_or_id) or self.get_operator(name_or_id)
        if not op:
            return None
        with self._session() as s:
            s.execute(
                update(OperatorRow)
                .where(OperatorRow.id == op.id)
                .values(
                    unix_user=unix_user,
                    unix_uid=unix_uid,
                    unix_gid=unix_gid,
                    home_dir=home_dir,
                    created_unix=bool(created_unix),
                    updated_at=_now(),
                )
            )
        return self.get_operator(op.id)

    @staticmethod
    def _row_operator(row: OperatorRow) -> Operator:
        try:
            quota = (
                int(row.workspace_quota_bytes) if row.workspace_quota_bytes is not None else None
            )
        except (TypeError, ValueError):
            quota = None
        try:
            token_quota = int(row.token_quota_5h) if row.token_quota_5h is not None else None
        except (TypeError, ValueError):
            token_quota = None
        return Operator(
            id=row.id,
            name=row.name,
            display_name=row.display_name,
            personal_root=row.personal_root,
            created_at=row.created_at,
            active=bool(row.active),
            unix_user=row.unix_user,
            unix_uid=row.unix_uid,
            unix_gid=row.unix_gid,
            home_dir=row.home_dir,
            credential_mode=str(row.credential_mode or "inherit"),
            lifecycle=str(row.lifecycle or "active"),
            created_unix=bool(row.created_unix),
            workspace_quota_bytes=quota,
            token_quota_5h=token_quota,
            model_group_id=row.model_group_id or None,
            kind=str(row.kind or "human"),
        )

    def ensure_personal_root(self, op: Operator) -> Path:
        root = Path(op.personal_root)
        root.mkdir(parents=True, exist_ok=True)
        (root / "workspaces").mkdir(exist_ok=True)
        return root
