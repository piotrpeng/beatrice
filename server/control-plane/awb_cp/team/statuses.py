"""内置状态与生命周期分类（Multica issuestatus），全模块共用。"""

from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.orm import Session

from awb_cp.team import models as tm
from awb_cp.team.core import iso, new_id

CATEGORY_UNSTARTED = "unstarted"
CATEGORY_STARTED = "started"
CATEGORY_DONE = "done"
CATEGORY_CLOSED = "closed"
CATEGORIES = (CATEGORY_UNSTARTED, CATEGORY_STARTED, CATEGORY_DONE, CATEGORY_CLOSED)

#: (key, name, category, color, description) —— 顺序即看板默认列序。
#: 颜色取状态六色表（ADR-0037）：灰=没在动、琥珀=进行中、绿=做完了等验收、红=出问题、蓝=彻底结束；
#: 绿、红和 Solo 的完成 / 出错同一个色号（Multica 默认是 #22c55e / #ef4444）。
BUILTIN_STATUSES = (
    ("backlog", "Backlog", CATEGORY_UNSTARTED, "#6b7280", "Parked. Assigning an issue here never starts an agent run."),
    ("todo", "Todo", CATEGORY_UNSTARTED, "#6b7280", "Queued for work. Moving an issue here starts the assigned agent."),
    ("in_progress", "In Progress", CATEGORY_STARTED, "#f59e0b", ""),
    ("in_review", "In Review", CATEGORY_STARTED, "#2aae5b", "Work delivered, waiting on human review. Finalizes the autopilot run."),
    ("blocked", "Blocked", CATEGORY_STARTED, "#d91f37", "Stalled on an external dependency."),
    ("done", "Done", CATEGORY_DONE, "#3b82f6", ""),
    ("cancelled", "Cancelled", CATEGORY_CLOSED, "#6b7280", ""),
)
BUILTIN_KEYS = tuple(s[0] for s in BUILTIN_STATUSES)
#: 内置状态以前的默认色 → 现在的。控制面启动时把还是旧默认色的内置状态改过来，用户改过颜色的不动
RECOLORED_BUILTINS = {"in_review": ("#22c55e", "#2aae5b"), "blocked": ("#ef4444", "#d91f37")}
BUILTIN_CATEGORY = {s[0]: s[2] for s in BUILTIN_STATUSES}

PRIORITIES = ("urgent", "high", "medium", "low", "none")
PRIORITY_INT = {"urgent": 4, "high": 3, "medium": 2, "low": 1, "none": 0}


def seed_builtin_statuses(session: Session, space_id: str) -> None:
    now = iso()
    for position, (key, name, category, color, description) in enumerate(BUILTIN_STATUSES):
        session.add(
            tm.TeamStatus(
                id=new_id("tst"), space_id=space_id, key=key, name=name, description=description,
                category=category, color=color, is_system=True, position=float(position),
                created_at=now, updated_at=now,
            )
        )


def status_category(session: Session, space_id: str, key: str) -> str | None:
    if key in BUILTIN_CATEGORY:
        return BUILTIN_CATEGORY[key]
    row = session.scalar(select(tm.TeamStatus).where(tm.TeamStatus.space_id == space_id, tm.TeamStatus.key == key))
    return row.category if row else None


def effective_status(session: Session, space_id: str, key: str) -> str:
    """自定义状态只继承终态语义：done 类 → done，closed 类 → cancelled，其余原样。"""
    if key in BUILTIN_CATEGORY:
        return key
    category = status_category(session, space_id, key)
    if category == CATEGORY_DONE:
        return "done"
    if category == CATEGORY_CLOSED:
        return "cancelled"
    return key


def is_terminal(session: Session, space_id: str, key: str) -> bool:
    return effective_status(session, space_id, key) in ("done", "cancelled")
