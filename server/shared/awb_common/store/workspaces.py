"""workspaces 表：工作区账本行与磁盘目录。"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError

from awb_common.store.models import OperatorRow, SessionRow, TurnRow, WorkspaceRow, _row_dict
from awb_common.store.types import Operator, Workspace, _now, new_id


WORKSPACE_NAME_MAX = 128


class WorkspaceMixin:
    def create_workspace(self, operator: Operator, name: str) -> Workspace:
        name = name.strip()
        if not name or "/" in name or "\\" in name or ".." in name or name in (".",):
            raise ValueError("invalid workspace name")
        # 列是 VARCHAR(128)、目录名最多 255 字节：先拦住，不然目录建了、写库失败，留下没人认的目录
        if len(name) > WORKSPACE_NAME_MAX or len(name.encode("utf-8")) > 255:
            raise ValueError(f"workspace name must be {WORKSPACE_NAME_MAX} characters (255 bytes) or fewer")
        root = self.ensure_personal_root(operator)
        ws_path = (root / "workspaces" / name).resolve()
        try:
            ws_path.relative_to(root)
        except ValueError as e:
            raise ValueError("workspace path escapes personal root") from e
        ws_path.mkdir(parents=True, exist_ok=True)
        # Isolation: Claude runs as operator uid. Workspace created by root server
        # must be chowned so the agent can write README etc. under cwd (not $HOME/docs).
        try:
            from awb_common.ownership import chown_path_to_operator

            chown_path_to_operator(
                ws_path,
                uid=operator.unix_uid,
                gid=operator.unix_gid,
                mode=0o755,
            )
            chown_path_to_operator(
                root / "workspaces",
                uid=operator.unix_uid,
                gid=operator.unix_gid,
                mode=0o700,
            )
        except Exception:
            pass
        ws_id = new_id("ws_")
        created = _now()
        with self._session() as s:
            s.add(
                WorkspaceRow(
                    id=ws_id,
                    operator_id=operator.id,
                    name=name,
                    path=str(ws_path),
                    created_at=created,
                )
            )
            try:
                s.flush()
            except IntegrityError as e:
                raise ValueError(f"workspace already exists: {name}") from e
        return Workspace(ws_id, operator.id, name, str(ws_path), created)

    @staticmethod
    def _row_workspace(row: WorkspaceRow) -> Workspace:
        return Workspace(row.id, row.operator_id, row.name, row.path, row.created_at)

    def list_workspaces(self, operator: Operator) -> list[Workspace]:
        with self._session() as s:
            rows = s.scalars(
                select(WorkspaceRow)
                .where(WorkspaceRow.operator_id == operator.id)
                .order_by(WorkspaceRow.name)
            ).all()
            return [self._row_workspace(r) for r in rows]

    def list_workspaces_all(self, operator_name: str | None = None) -> list[dict[str, Any]]:
        stmt = (
            select(WorkspaceRow, OperatorRow.name.label("operator"))
            .join(OperatorRow, OperatorRow.id == WorkspaceRow.operator_id)
            .order_by(OperatorRow.name, WorkspaceRow.name)
        )
        if operator_name:
            stmt = stmt.where(OperatorRow.name == operator_name)
        with self._session() as s:
            return [
                {**_row_dict(ws), "operator": operator}
                for ws, operator in s.execute(stmt).all()
            ]

    def get_workspace(self, operator: Operator, name_or_id: str) -> Workspace | None:
        with self._session() as s:
            row = s.scalars(
                select(WorkspaceRow).where(
                    WorkspaceRow.operator_id == operator.id,
                    (WorkspaceRow.name == name_or_id) | (WorkspaceRow.id == name_or_id),
                )
            ).first()
            return self._row_workspace(row) if row else None

    def delete_workspace(self, operator: Operator, name_or_id: str) -> Workspace | None:
        """删除一个工作区：先清挂在上面的 session，再删账本行和磁盘目录。

        仅给蒸馏临时工作区这类可丢弃目录用。调用方负责限制可删范围。
        """
        w = self.get_workspace(operator, name_or_id)
        if not w:
            return None
        if w.operator_id != operator.id:
            raise ValueError("workspace not owned by operator")
        with self._session() as s:
            sess_ids = s.scalars(
                select(SessionRow.id).where(SessionRow.workspace_id == w.id)
            ).all()
            if sess_ids:
                s.execute(delete(TurnRow).where(TurnRow.session_id.in_(sess_ids)))
                s.execute(delete(SessionRow).where(SessionRow.id.in_(sess_ids)))
            s.execute(
                delete(WorkspaceRow).where(
                    WorkspaceRow.id == w.id, WorkspaceRow.operator_id == operator.id
                )
            )
        ws_path = Path(w.path)
        personal = Path(operator.personal_root).resolve()
        try:
            resolved = ws_path.resolve()
            resolved.relative_to(personal)
            if resolved.is_dir() and resolved.name == w.name:
                import shutil

                shutil.rmtree(resolved, ignore_errors=True)
        except (OSError, ValueError):
            pass
        return w

    def clear_operator_workspaces(self, operator: Operator) -> dict[str, int]:
        """Delete one operator's sessions and workspace records/directories."""
        session_counts = self.clear_operator_sessions(operator)
        workspaces = self.list_workspaces(operator)
        removed = 0
        for workspace in workspaces:
            if self.delete_workspace(operator, workspace.id):
                removed += 1
        return {**session_counts, "workspaces": removed}

    def get_workspace_by_id(self, workspace_id: str) -> Workspace | None:
        with self._session() as s:
            row = s.get(WorkspaceRow, workspace_id)
            return self._row_workspace(row) if row else None
