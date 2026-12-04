"""sessions 表：会话行的建、查、改，以及按账号整片清空。"""

from __future__ import annotations

from typing import Any

from sqlalchemy import delete, func, or_, select, update

from awb_common.engine import DEFAULT_ENGINE, VALID_ENGINES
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
    _row_dict,
)
from awb_common.store.types import Operator, Workspace, _now, new_id
from awb_common.store.usage_compaction import LEDGER_MAINTENANCE_LOCK


def _real_session_clause():
    """「真实会话」过滤条件：滤掉从头到尾没成为一次对话的占位行。

    sessions 表里混着几类行：真跑过的会话、建行后没发过消息的、`/clear` 主动解绑的、
    以及旧版用量记账留下的（engine 记成当时的 `oneshot`/`cc-mgr`、title 是 `usage:…`）。
    后几类 resume_id 为空、status 停在 idle，既不可续聊也没在跑，管理端列出来只是噪声。

    条件放在 SQL 里而不是取回后再筛：管理端要分页，先筛后分页会让 limit/offset 与
    total 全部错位。`status != 'idle'` 是给未来留的安全网——会话真被标记成非 idle
    （如 `interrupted`）时，即使还没绑上 resume_id 也不该被藏掉。
    """
    return or_(SessionRow.resume_id.is_not(None), SessionRow.status != "idle")


class SessionMixin:
    #: ``s.*`` 之外补的两列，管理端和桌面都直接读这两个键名。
    _SESSION_WS_COLS = (
        WorkspaceRow.name.label("workspace_name"),
        WorkspaceRow.path.label("workspace_path"),
    )

    def create_session(
        self,
        operator: Operator,
        workspace: Workspace,
        title: str = "",
        engine: str = DEFAULT_ENGINE,
        session_id: str | None = None,
    ) -> dict[str, Any]:
        if workspace.operator_id != operator.id:
            raise ValueError("workspace not owned by operator")
        # engine 不做枚举校验的话，"cODEX" 这种写法会原样落库，之后每一处按
        # `engine == "codex"` 分流的判断都静默走进 claude 分支——不报错，只是全程
        # 用错引擎。取值来自客户端，必须在写库前挡住。
        if engine not in VALID_ENGINES:
            raise ValueError(f"unknown engine: {engine!r}; expected one of {VALID_ENGINES}")
        # 调用方传确定性 id（合成记账桶）时，撞主键靠数据库自己拒，不额外查重。
        sid = session_id or new_id("sess_")
        now = _now()
        with self._session() as s:
            s.add(
                SessionRow(
                    id=sid,
                    operator_id=operator.id,
                    workspace_id=workspace.id,
                    title=title or "",
                    engine=engine,
                    resume_id=None,
                    status="idle",
                    created_at=now,
                    updated_at=now,
                )
            )
        return self.get_session(operator, sid)  # type: ignore[return-value]

    def list_sessions(self, operator: Operator) -> list[dict[str, Any]]:
        stmt = (
            select(SessionRow, *self._SESSION_WS_COLS)
            .join(WorkspaceRow, WorkspaceRow.id == SessionRow.workspace_id)
            .where(SessionRow.operator_id == operator.id)
            .order_by(SessionRow.updated_at.desc())
        )
        with self._session() as s:
            return [
                {**_row_dict(sess), "workspace_name": ws_name, "workspace_path": ws_path}
                for sess, ws_name, ws_path in s.execute(stmt).all()
            ]

    def list_sessions_all(
        self,
        operator_name: str | None = None,
        limit: int | None = None,
        offset: int = 0,
        real_only: bool = False,
        exclude_team_chats: bool = False,
    ) -> list[dict[str, Any]]:
        stmt = (
            select(SessionRow, *self._SESSION_WS_COLS, OperatorRow.name.label("operator"))
            .join(WorkspaceRow, WorkspaceRow.id == SessionRow.workspace_id)
            .join(OperatorRow, OperatorRow.id == SessionRow.operator_id)
            .order_by(SessionRow.updated_at.desc())
        )
        if operator_name:
            stmt = stmt.where(OperatorRow.name == operator_name)
        if exclude_team_chats:
            stmt = stmt.where(~SessionRow.title.startswith("[team] chat "), ~WorkspaceRow.name.startswith("team-chat-"))
        if real_only:
            stmt = stmt.where(_real_session_clause())
        if limit is not None:
            stmt = stmt.limit(limit).offset(offset)
        with self._session() as s:
            return [
                {
                    **_row_dict(sess),
                    "workspace_name": ws_name,
                    "workspace_path": ws_path,
                    "operator": op_name,
                }
                for sess, ws_name, ws_path, op_name in s.execute(stmt).all()
            ]

    def count_sessions_all(self, operator_name: str | None = None, real_only: bool = False, *,
                           exclude_team_chats: bool = False) -> int:
        stmt = (
            select(func.count())
            .select_from(SessionRow)
            .join(WorkspaceRow, WorkspaceRow.id == SessionRow.workspace_id)
            .join(OperatorRow, OperatorRow.id == SessionRow.operator_id)
        )
        if operator_name:
            stmt = stmt.where(OperatorRow.name == operator_name)
        if exclude_team_chats:
            stmt = stmt.where(~SessionRow.title.startswith("[team] chat "), ~WorkspaceRow.name.startswith("team-chat-"))
        if real_only:
            stmt = stmt.where(_real_session_clause())
        with self._session() as s:
            return int(s.scalar(stmt) or 0)

    def get_session(self, operator: Operator, session_id: str) -> dict[str, Any] | None:
        stmt = (
            select(SessionRow, *self._SESSION_WS_COLS)
            .join(WorkspaceRow, WorkspaceRow.id == SessionRow.workspace_id)
            .where(SessionRow.operator_id == operator.id, SessionRow.id == session_id)
        )
        with self._session() as s:
            row = s.execute(stmt).first()
            if not row:
                return None
            sess, ws_name, ws_path = row
            return {**_row_dict(sess), "workspace_name": ws_name, "workspace_path": ws_path}

    def get_session_any(self, session_id: str) -> dict[str, Any] | None:
        """按主键直查一条会话行,不带 operator 归属(带出 operator 名供路由)。

        为 ``session_stop`` 这类「只有 session_id、先查行再按 operator 路由」的
        管理端动作服务:旧实现为了找这一行把 ``list_sessions_all()`` 全表拉回
        Python 线性比对,会话表越大税越重。这里仍是主键单行查询;调用方拿到的
        ``operator_id`` 只用于路由,不作为授权边界(管理端 RPC 已在上游鉴权)。
        """
        stmt = (
            select(SessionRow, *self._SESSION_WS_COLS, OperatorRow.name.label("operator"))
            .join(WorkspaceRow, WorkspaceRow.id == SessionRow.workspace_id)
            .join(OperatorRow, OperatorRow.id == SessionRow.operator_id)
            .where(SessionRow.id == session_id)
        )
        with self._session() as s:
            row = s.execute(stmt).first()
            if not row:
                return None
            sess, ws_name, ws_path, op_name = row
            return {
                **_row_dict(sess),
                "workspace_name": ws_name,
                "workspace_path": ws_path,
                "operator": op_name,
            }

    def set_session_engine(self, operator: Operator, session_id: str, engine: str) -> bool:
        """改会话行的引擎，并清掉上一引擎留下来的 ``resume_id``。

        只在同一会话中途换引擎时用（桌面 agent-switch）。``resume_id`` 必须一起清：
        它存的是刚离开那个引擎的原生会话标识，格式与新引擎的合法值同形（两边都是裸
        uuid），读侧分不出来，交出去就是 "No conversation found" 整轮失败。

        返回是否命中（会话不存在或不属于该 operator 时为 False）。engine 合法性由
        调用方按 ``VALID_ENGINES`` 校验——这里不做第二道判断，与 ``create_session``
        同一分工。
        """
        with self._session() as s:
            rowcount = s.execute(
                update(SessionRow)
                .where(SessionRow.id == session_id, SessionRow.operator_id == operator.id)
                .values(engine=engine, resume_id=None, updated_at=_now())
            ).rowcount
        return bool(rowcount)

    def update_session(
        self,
        session_id: str,
        *,
        resume_id: str | None = None,
        clear_resume_id: bool = False,
        status: str | None = None,
        title: str | None = None,
        operator_id: str | None = None,
    ) -> None:
        """Update a session row. Pass ``operator_id`` to scope the update to one
        operator (defense-in-depth: a bare session_id must never mutate another
        tenant's session even if a caller forgets an ownership check).

        ``resume_id`` sets the column (only when not None); ``clear_resume_id``
        explicitly sets it to NULL — used by desktop ``/clear`` so the next
        message starts a fresh Claude session instead of resuming a stale uuid."""
        fields: dict[str, Any] = {"updated_at": _now()}
        if clear_resume_id:
            fields["resume_id"] = None
        elif resume_id is not None:
            fields["resume_id"] = resume_id
        if status is not None:
            fields["status"] = status
        if title is not None:
            fields["title"] = title
        stmt = update(SessionRow).where(SessionRow.id == session_id).values(**fields)
        if operator_id is not None:
            stmt = stmt.where(SessionRow.operator_id == operator_id)
        with self._session() as s:
            s.execute(stmt)

    def bind_migrated_codex_resume(
        self, operator: Operator, session_id: str, previous: str | None, migrated: str,
    ) -> bool:
        """Switch the binding only while it still points at the imported thread."""
        stmt = (
            update(SessionRow)
            .where(
                SessionRow.operator_id == operator.id,
                SessionRow.id == session_id,
                SessionRow.engine == "codex",
                SessionRow.resume_id == previous,
            )
            .values(resume_id=migrated, updated_at=_now())
        )
        with self._session() as s:
            return s.execute(stmt).rowcount == 1

    def clear_operator_session_rows(self, operator: Operator) -> dict[str, int]:
        """只删该账号的会话、工作区登记和记账绑定，用量明细与汇总一律不碰。

        迁移失败回滚清目标节点走这条：用量历史属于本节点，不能跟着回滚一起删。
        """
        with LEDGER_MAINTENANCE_LOCK, self._session() as s:
            s.execute(delete(UsageBindingRow).where(UsageBindingRow.operator_id == operator.id))
            s.execute(delete(UsageTurnBindingRow).where(UsageTurnBindingRow.operator_id == operator.id))
            sessions = s.execute(
                delete(SessionRow).where(SessionRow.operator_id == operator.id)
            ).rowcount
            workspaces = s.execute(
                delete(WorkspaceRow).where(WorkspaceRow.operator_id == operator.id)
            ).rowcount
        return {"sessions": int(sessions or 0), "workspaces": int(workspaces or 0)}

    def clear_operator_sessions(self, operator: Operator) -> dict[str, int]:
        """Delete one operator's session ledger, preserving workspaces.

        管理端「清理节点数据」选会话范围走这条：用量明细、raw compliance 与四张历史汇总
        一并清掉。整段与 compactor 串行并在一个事务内提交。
        """
        with LEDGER_MAINTENANCE_LOCK, self._session() as s:
            session_ids = s.scalars(
                select(SessionRow.id).where(SessionRow.operator_id == operator.id)
            ).all()
            turns = s.execute(delete(TurnRow).where(TurnRow.operator_id == operator.id)).rowcount
            hits = s.execute(
                delete(ComplianceHitRow).where(ComplianceHitRow.operator_id == operator.id)
            ).rowcount
            s.execute(delete(UsageBindingRow).where(UsageBindingRow.operator_id == operator.id))
            s.execute(delete(UsageTurnBindingRow).where(UsageTurnBindingRow.operator_id == operator.id))
            sessions = 0
            if session_ids:
                sessions = s.execute(
                    delete(SessionRow).where(SessionRow.id.in_(session_ids))
                ).rowcount
            summaries = 0
            for summary_model in (
                UsageDailyRow,
                UsageTurnGroupDayRow,
                UsageSessionDayRow,
                ComplianceDailyRow,
            ):
                summaries += s.execute(
                    delete(summary_model).where(summary_model.operator_id == operator.id)
                ).rowcount
        return {
            "turns": int(turns or 0),
            "compliance_hits": int(hits or 0),
            "sessions": int(sessions or 0),
            "summaries": int(summaries or 0),
        }
