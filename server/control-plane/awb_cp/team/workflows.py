"""第 15 项：工作流与自定义状态（照 Multica ``issueworkflow`` / ``handler/issue_workflow*.go`` / ``issue_status.go``）。

状态库（``team_statuses``；列表在 issues.py ``GET /team/v1/spaces/{id}/statuses``）：

- ``POST   /team/v1/spaces/{id}/statuses``          新建（owner/admin）``{name, category, color, description?, icon?, key?}``；
  不给 key 时按名称派生（:func:`derive_key`），分类建后不可改；新状态同时加进已存的 Default（工作流编辑器里建的不加）
- ``PATCH  /team/v1/statuses/{id}``                  改名称 / 颜色 / 描述 / 图标 / 分类内位置（owner/admin；内置不可改）
- ``PATCH  /team/v1/spaces/{id}/statuses/reorder``  ``{category, ids, include_system?}`` 分类内重排，必须给全
- ``DELETE /team/v1/statuses/{id}``                  归档；有任务在用（含已完成）或有命名工作流列着时拒绝

工作流（``team_workflows``；读和建任何成员（建的人成为 owner），改 / 删 / 改交接限 owner 与空间 owner/admin，
Default 没有 owner、只限 owner/admin；建状态只限 owner/admin，复用已有状态不限）：

- ``GET    /team/v1/spaces/{id}/workflows``          ``{workflows, total}``，首次读取时把 Default 存成一行
- ``POST   /team/v1/spaces/{id}/workflows``          ``{name, description?, steps:[{status_key | new_status{name,category?,color?,icon?},
  handler?{type: none|employee|squad|member|project_lead, id?}, instructions?, next_status_key?, back_status_key?}]}``；
  小队由当前队长接手步骤。
- ``GET|PATCH|DELETE /team/v1/workflows/{id}``       PATCH 多 ``status_mapping{被移除状态: 目标}``、``dry_run``；
  DELETE 要求没有项目在用
- ``PUT    /team/v1/workflows/{id}/handoffs/{status}``  只改一列的交接（看板列头、完整流程面板用）；
  ``copy_for_project_id`` 时改在给这个项目复制的副本上（副本 owner 是操作者，且操作者要能管这个项目），项目随即改用副本
- ``POST   /team/v1/workflows/{id}/brief``           预览某一步处理人收到的说明（步骤草稿 + ``project_id?``）
- ``POST   /team/v1/projects/{id}/workflow``          项目切换工作流 ``{workflow_id|null, status_mapping?, dry_run?}``
  （owner/admin 或身为项目负责人的成员；管理操作，不交接、不起运行）
- ``GET    /team/v1/issues/{id}/workflow-handoff?status=``  交接预览

与任务的交互：issues.py 写入前调 :func:`prepare_issue_write`（同一事务内拒绝工作流外的状态、数字员工运行在
别人移走步骤后改状态报 409、进入有交接的步骤改写负责人、新建任务无负责人时交给初始列的处理人）；
``ctx.services["triggers"].issue_hooks`` 让交接按「重新分配」入队；``issue.updated`` 收尾（推进运行的步骤、
``stop_previous_assignee_runs``、记一条 ``workflow_handoff`` 动态）；每轮说明追加 ``[Project workflow]`` 块。
"""

from __future__ import annotations

import re
import sys
from dataclasses import dataclass, field
from types import SimpleNamespace
from typing import Any, Callable

from fastapi import APIRouter, Body, Depends, Request
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from awb_cp.team import models as tm, project_access as access
from awb_cp.team.core import (
    ACTOR_EMPLOYEE,
    ACTOR_MEMBER,
    ACTOR_SQUAD,
    ROLE_ADMIN,
    ROLE_OWNER,
    TeamConflict,
    TeamContext,
    TeamError,
    TeamForbidden,
    TeamNotFound,
    display_name,
    iso,
    member_role,
    new_id,
    ok,
    parse_position,
    publish,
    record_activity,
    require_admin,
    require_member,
    str_id,
    user_dependency,
)
from awb_cp.team.issues import identifier, is_blocked, issue_view, load_issue_for_user, status_map, status_view, validate_assignee
from awb_cp.team.statuses import BUILTIN_CATEGORY, BUILTIN_KEYS, CATEGORIES, is_terminal

# ---------------------------------------------------------------------------
# 状态库
# ---------------------------------------------------------------------------

KEY_RE = re.compile(r"^[a-z0-9][a-z0-9_]{0,31}$")
COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
MAX_KEY = 32
ICONS = ("", "dotted", "circle", "half", "three_quarters", "check", "slash", "cross")
#: 工作流里顺手新建的状态按分类取默认色（状态六色表，ADR-0037；和内置状态同色：未开始灰、已开始琥珀、已完成蓝、已关闭灰）
NEW_STATUS_COLORS = {"unstarted": "#6b7280", "started": "#f59e0b", "done": "#3b82f6", "closed": "#6b7280"}
CATEGORY_RANK = {c: i for i, c in enumerate(CATEGORIES)}


def _bad(message: str, code: str = "team_status_invalid") -> TeamError:
    return TeamError(message, code)


def _reserved(key: str) -> bool:
    return key in BUILTIN_KEYS or key in CATEGORIES


def validate_key(key: str) -> str:
    key = (key or "").strip().lower()
    if not key:
        raise _bad("status key is required")
    if not KEY_RE.match(key):
        raise _bad("status key must be 1-32 characters of lowercase letters, digits or underscore, "
                   "starting with a letter or digit")
    if _reserved(key):
        raise _bad(f"{key!r} is a reserved status or category key and cannot be reused")
    return key


def _slugify(name: str) -> str:
    out: list[str] = []
    for ch in (name or "").strip().lower():
        if ("a" <= ch <= "z") or ("0" <= ch <= "9"):
            out.append(ch)
        elif out and out[-1] != "_":
            out.append("_")
    return "".join(out).strip("_")[:MAX_KEY].strip("_")


def derive_key(name: str, category: str, taken: set[str]) -> str:
    """Multica DeriveKey：名称能转成 ASCII slug 就用它，否则用 ``<分类>_<n>``；与已有 key（含归档的）去重。"""
    slug = _slugify(name)
    if slug:
        if _reserved(slug):
            raise _bad(f"{slug!r} is a reserved status or category key and cannot be reused; "
                       "rename the status or pass an explicit key")
        base = slug
    elif category in CATEGORIES:
        base = category
    else:
        raise _bad("category must be one of: " + ", ".join(CATEGORIES))
    if base not in taken and not _reserved(base):
        return validate_key(base)
    n = 2
    while True:  # 候选互不相同，最多 len(taken)+保留字+2 次必有空位
        suffix = f"_{n}"
        candidate = base[: MAX_KEY - len(suffix)].rstrip("_") + suffix
        if candidate not in taken and not _reserved(candidate):
            return validate_key(candidate)
        n += 1


def _color(value: Any) -> str:
    color = str(value or "").strip()
    if not COLOR_RE.match(color):
        raise _bad("color must look like #rrggbb", "team_color_invalid")
    return color.lower()


def _name(value: Any) -> str:
    name = str(value or "").strip()
    if not name or len(name) > 64:
        raise _bad("name must be 1-64 characters")
    return name


def _description(value: Any) -> str:
    text = str(value or "")
    if len(text) > 256:
        raise _bad("description must be at most 256 characters")
    return text


def ordered_statuses(session: Session, space_id: str, *, include_archived: bool = False) -> list[tm.TeamStatus]:
    """看板顺序：分类、分类内位置。"""
    rows = [s for s in status_map(session, space_id).values() if include_archived or not s.archived_at]
    return sorted(rows, key=lambda s: (CATEGORY_RANK.get(s.category, 9), s.position, s.created_at, s.key))


def _new_position(session: Session, space_id: str, category: str) -> float:
    """排在本分类最后。位置先按分类解释，再按数值排序。"""
    rows = list(status_map(session, space_id).values())
    rank = CATEGORY_RANK[category]
    mine = [s.position for s in rows if s.category == category]
    later = [s.position for s in rows if CATEGORY_RANK.get(s.category, 9) > rank]
    low = max(mine) if mine else max([s.position for s in rows if CATEGORY_RANK.get(s.category, 9) < rank] or [-1.0])
    high = min(later) if later else low + 2
    return low / 2 + high / 2 if high > low else low + 1


def create_status(
    session: Session, space_id: str, *, name: Any, category: Any, color: Any = "", description: Any = "",
    icon: Any = "", key: Any = None,
) -> tm.TeamStatus:
    name = _name(name)
    if category not in CATEGORIES:
        raise _bad("category must be one of: " + ", ".join(CATEGORIES))
    if icon not in ICONS:
        raise _bad("invalid status icon")
    catalog = status_map(session, space_id)
    if any(s.name.lower() == name.lower() and not s.archived_at for s in catalog.values()):
        raise TeamConflict("a status with this key or name already exists", "team_status_exists")
    key = validate_key(str(key)) if key else derive_key(name, category, set(catalog))
    if key in catalog:
        raise TeamConflict("a status with this key or name already exists", "team_status_exists")
    now = iso()
    row = tm.TeamStatus(
        id=new_id("tst"), space_id=space_id, key=key, name=name, description=_description(description),
        category=category, color=_color(color or NEW_STATUS_COLORS[category]), icon=icon or "", is_system=False,
        position=_new_position(session, space_id, category), created_at=now, updated_at=now,
    )
    session.add(row)
    session.flush()
    return row


def _status_changed(session: Session, space_id: str, user_id: str, action: str) -> None:
    publish(session, "status:changed", {"action": action}, space_id=space_id, actor_type=ACTOR_MEMBER, actor_id=user_id)


def _workflow_changed(session: Session, space_id: str, user_id: str, action: str) -> None:
    publish(session, "workflow:changed", {"action": action}, space_id=space_id, actor_type=ACTOR_MEMBER,
            actor_id=user_id)


# ---------------------------------------------------------------------------
# 工作流定义（Multica issueworkflow）
# ---------------------------------------------------------------------------

DEFAULT_NAME = "Default"
START_STATUS = "todo"
MAX_STEPS = 50
MAX_INSTRUCTIONS = 8000
FIXED_HEAD = ("backlog", "todo")
FIXED_TAIL = ("blocked", "done", "cancelled")
REQUIRED = ("todo", "done", "cancelled")
NEVER_HANDS_OFF = ("backlog", "done", "cancelled")
H_NONE, H_EMPLOYEE, H_MEMBER, H_SQUAD, H_LEAD = "none", ACTOR_EMPLOYEE, ACTOR_MEMBER, ACTOR_SQUAD, "project_lead"
NAMED_HANDLERS = (H_EMPLOYEE, H_MEMBER, H_SQUAD)
HANDLERS = (H_NONE, *NAMED_HANDLERS, H_LEAD)


def _invalid(message: str) -> TeamError:
    return TeamError(message, "invalid_workflow")


def normalize_step(raw: Any) -> dict[str, Any]:
    """去空白、补 handler、丢掉 handler 类型用不到的字段（Multica NormalizeHandoff）。"""
    raw = raw if isinstance(raw, dict) else {}
    handler = raw.get("handler") if isinstance(raw.get("handler"), dict) else {}
    h_type = str(handler.get("type") or "").strip() or H_NONE
    h_id = str(handler.get("id") or "").strip() if h_type in NAMED_HANDLERS else ""
    step: dict[str, Any] = {
        "status_key": str(raw.get("status_key") or "").strip(),
        "handler": {"type": h_type, **({"id": h_id} if h_id else {})},
        "instructions": "" if h_type == H_NONE else str(raw.get("instructions") or "").strip(),
    }
    for ref in ("next_status_key", "back_status_key"):
        value = str(raw.get(ref) or "").strip()
        if value:
            step[ref] = value
    return step


def hands_off(step: dict[str, Any] | None) -> bool:
    return bool(step) and step["handler"]["type"] in (*NAMED_HANDLERS, H_LEAD)


def encode_steps(steps: list[dict[str, Any]]) -> list[dict[str, Any]]:
    out = []
    for s in steps:
        stored: dict[str, Any] = {"status_key": s["status_key"]}
        if hands_off(s):
            stored["handler"] = dict(s["handler"])
            if s["instructions"]:
                stored["instructions"] = s["instructions"]
        for ref in ("next_status_key", "back_status_key"):
            if s.get(ref):
                stored[ref] = s[ref]
        out.append(stored)
    return out


def arrange(steps: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """固定位置：backlog、todo 在前，blocked、done、cancelled 在后；todo/done/cancelled 缺了就补（不交接）。"""
    fixed: dict[str, dict[str, Any]] = {}
    middle = []
    for s in steps:
        if s["status_key"] in FIXED_HEAD + FIXED_TAIL:
            fixed.setdefault(s["status_key"], s)
        else:
            middle.append(s)

    def place(keys: tuple[str, ...]) -> list[dict[str, Any]]:
        return [fixed[k] if k in fixed else normalize_step({"status_key": k}) for k in keys
                if k in fixed or k in REQUIRED]

    return place(FIXED_HEAD) + middle + place(FIXED_TAIL)


@dataclass
class Flow:
    """解码后的工作流。``id`` 为空表示还没存成行的内置 Default。"""

    name: str
    is_default: bool
    steps: list[dict[str, Any]] = field(default_factory=list)
    id: str | None = None

    @property
    def keys(self) -> list[str]:
        return [s["status_key"] for s in self.steps]

    @property
    def limits(self) -> bool:
        """命名工作流一律限制状态；Default 只在存过（有行）时限制，没存过的内置 Default 不限（照上游 Limits）。"""
        return not self.is_default or self.id is not None

    def step(self, key: str) -> dict[str, Any] | None:
        return next((s for s in self.steps if s["status_key"] == key), None)

    def has(self, key: str) -> bool:
        return self.step(key) is not None

    def hands_off_anywhere(self) -> bool:
        return any(hands_off(s) for s in self.steps)

    def next_status(self, key: str) -> str:
        step = self.step(key)
        if step is None:
            return ""
        if step.get("next_status_key"):
            return step["next_status_key"]
        keys = self.keys
        return next((k for k in keys[keys.index(key) + 1:] if k != "blocked"), "")


def flow_of(row: tm.TeamWorkflow) -> Flow:
    return Flow(row.name, bool(row.is_default), [normalize_step(s) for s in (row.steps_json or [])], row.id)


def builtin_default() -> Flow:
    return Flow(DEFAULT_NAME, True, arrange([normalize_step({"status_key": k}) for k in BUILTIN_KEYS]))


def validate_handoff(step: dict[str, Any], flow: Flow) -> None:
    key = step["status_key"]
    if not flow.has(key):
        raise _invalid(f"status {key!r} is not part of this workflow")
    h_type = step["handler"]["type"]
    if h_type not in HANDLERS:
        raise _invalid(f"unknown handler type {h_type!r}")
    if h_type in NAMED_HANDLERS and not step["handler"].get("id"):
        raise _invalid(f"choose a {h_type} to hand off to")
    if hands_off(step) and key in NEVER_HANDS_OFF:
        raise _invalid(f"issues entering {key!r} cannot be handed off")
    if len(step["instructions"]) > MAX_INSTRUCTIONS:
        raise _invalid(f"instructions must be at most {MAX_INSTRUCTIONS} characters")
    for ref in (step.get("next_status_key"), step.get("back_status_key")):
        if ref and (ref == key or not flow.has(ref)):
            raise _invalid(f"{ref!r} is not another status of this workflow")


def validate(name: str, description: str, steps: list[dict[str, Any]], is_default: bool,
             catalog: dict[str, tm.TeamStatus]) -> None:
    if not is_default:
        if not name or len(name) > 64:
            raise _invalid("name must be 1-64 characters")
        if name.lower() == DEFAULT_NAME.lower():
            raise _invalid(f"{DEFAULT_NAME!r} is reserved for the team space default workflow")
    if len(description) > 256:
        raise _invalid("description must be at most 256 characters")
    if len(steps) > MAX_STEPS:
        raise _invalid(f"a workflow can have at most {MAX_STEPS} statuses")
    seen: set[str] = set()
    for key in (s["status_key"] for s in steps):
        entry = catalog.get(key)
        if entry is None and key not in BUILTIN_CATEGORY:
            raise _invalid(f"status {key!r} does not exist")
        if entry is not None and entry.archived_at:
            raise _invalid(f"status {key!r} is archived")
        if key in seen:
            raise _invalid(f"status {key!r} appears more than once")
        seen.add(key)
    flow = Flow(name, is_default, steps)
    for s in steps:
        validate_handoff(s, flow)


# ---------------------------------------------------------------------------
# 读取：Default、项目的工作流、处理人
# ---------------------------------------------------------------------------


def _default_rows(session: Session, space_id: str) -> list[tm.TeamWorkflow]:
    return list(session.scalars(select(tm.TeamWorkflow)
                                .where(tm.TeamWorkflow.space_id == space_id, tm.TeamWorkflow.is_default.is_(True))
                                .order_by(tm.TeamWorkflow.created_at, tm.TeamWorkflow.id)))


def _default_row(session: Session, space_id: str) -> tm.TeamWorkflow | None:
    """最早存的那行 Default。两个请求同时第一次用到时可能各存了一行，一律认最早的（ensure_default 会删掉多余的）。"""
    rows = _default_rows(session, space_id)
    return rows[0] if rows else None


def default_for(session: Session, space_id: str) -> Flow:
    row = _default_row(session, space_id)
    return flow_of(row) if row else builtin_default()


def ensure_default(session: Session, space_id: str) -> tm.TeamWorkflow:
    """Multica EnsureDefault：第一次用到时存一行 Default，列出内置状态 + 没被命名工作流占用的启用中自定义状态。"""
    rows = _default_rows(session, space_id)
    if rows:
        # ponytail: 没有唯一约束挡并发首建，靠这里事后去重；项目用 Default 时 workflow_id 存的是空，删掉多余的行不影响项目
        for extra in rows[1:]:
            session.delete(extra)
        if len(rows) > 1:
            session.flush()
        return rows[0]
    claimed: set[str] = set()
    for steps in session.scalars(select(tm.TeamWorkflow.steps_json).where(tm.TeamWorkflow.space_id == space_id)):
        claimed |= {str((s or {}).get("status_key")) for s in (steps or [])}
    keys = [s.key for s in ordered_statuses(session, space_id) if s.key in BUILTIN_CATEGORY or s.key not in claimed]
    now = iso()
    row = tm.TeamWorkflow(
        id=new_id("twf"), space_id=space_id, name=DEFAULT_NAME, description="", initial_status_key=START_STATUS,
        steps_json=encode_steps(arrange([normalize_step({"status_key": k}) for k in keys])), is_default=True,
        created_at=now, updated_at=now,
    )
    session.add(row)
    session.flush()
    return row


def add_to_default(session: Session, space_id: str, key: str) -> bool:
    """设置里新建的状态加进已存的 Default（照上游 AddToDefault），让没项目的任务和用 Default 的项目能用它。
    没存过 Default 的空间不动（那时还不限）。返回是否改动了 Default。"""
    row = _default_row(session, space_id)
    if row is None:
        return False
    steps = flow_of(row).steps
    if any(s["status_key"] == key for s in steps):
        return False
    row.steps_json, row.updated_at = encode_steps(arrange(steps + [normalize_step({"status_key": key})])), iso()
    return True


def flow_for_project(session: Session, project: tm.TeamProject) -> Flow:
    """项目用的工作流；没选或指向已删的工作流时用 Default。"""
    if project.workflow_id:
        row = session.get(tm.TeamWorkflow, project.workflow_id)
        if row is not None and row.space_id == project.space_id:
            return flow_of(row)
    return default_for(session, project.space_id)


def resolve_handler(step: dict[str, Any] | None, project: tm.TeamProject | None) -> tuple[str, str] | None:
    """步骤的处理人落到具体负责人；项目负责人没设时返回 None（不交接）。"""
    if not hands_off(step):
        return None
    h = step["handler"]
    if h["type"] in NAMED_HANDLERS:
        return (h["type"], h["id"]) if h.get("id") else None
    if project is not None and project.lead_type and project.lead_id:
        return project.lead_type, project.lead_id
    return None


def actor_label(session: Session, actor_type: str | None, actor_id: str | None) -> str:
    if not actor_type or not actor_id:
        return ""
    if actor_type == ACTOR_EMPLOYEE:
        emp = session.get(tm.TeamEmployee, actor_id)
        return emp.name if emp else actor_type
    if actor_type == ACTOR_SQUAD:
        squad = session.get(tm.TeamSquad, actor_id)
        return squad.name if squad else actor_type
    return display_name(session, actor_id) or actor_type


def move_target(flow: Flow, key: str, category_of: Callable[[str], str | None]) -> str:
    """任务移进用这个工作流的项目时保留的状态：列着就不动，否则同分类的第一列，否则 todo。"""
    if flow.has(key):
        return key
    category = category_of(key)
    return next((k for k in flow.keys if category and category_of(k) == category), START_STATUS)


def check_status(flow: Flow | None, key: str, *, outside: bool = False) -> None:
    """工作流只收它列的状态（照上游 CheckStatus）。没存过的 Default 不限。

    调用方负责只在状态真的要变（或移进来）时才查：保持当前状态的写入从不被拒，哪怕工作流已不列它。
    ``outside`` 为真表示没项目的任务（只按 Default 收）。
    """
    if flow is None or not flow.limits or flow.has(key):
        return
    where = "issues outside a project use" if outside else "this project's workflow"
    raise TeamError(
        f"status {key!r} is not part of {where} {flow.name!r}; use one of: {', '.join(flow.keys)}",
        "status_not_in_workflow", data={"workflow_name": flow.name, "allowed_statuses": flow.keys},
    )


def _status_label(name: str, key: str) -> str:
    return f'"{key}"' if not name or name == key else f'"{name}" ({key})'


def _last_status_mover(session: Session, issue: tm.TeamIssue) -> str:
    last = session.scalar(select(tm.TeamActivity).where(tm.TeamActivity.issue_id == issue.id,
                                                        tm.TeamActivity.action == "status_changed")
                          .order_by(tm.TeamActivity.created_at.desc()).limit(1))
    return actor_label(session, last.actor_type, last.actor_id) if last else ""


def step_moved_error(session: Session, issue: tm.TeamIssue, step: str) -> TeamError:
    catalog = status_map(session, issue.space_id)
    mover = _last_status_mover(session, issue)
    name = lambda key: catalog[key].name if key in catalog else key  # noqa: E731
    return TeamConflict(
        f"{identifier(session, issue)} is no longer at {_status_label(name(step), step)}: {mover or 'someone else'} "
        f"moved it to {_status_label(name(issue.status), issue.status)} while this run was working, so this status "
        "change was not applied. Do not change the status again in this run; leave a comment if something still "
        "needs attention.",
        "workflow_step_moved", data={"step": step, "current_status": issue.status},
    )


# ---------------------------------------------------------------------------
# 说明（Multica issueworkflow.Brief，命令换成 MCP 工具）
# ---------------------------------------------------------------------------

_CTRL = re.compile("[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029]")


def _brief_text(text: str) -> str:
    return _CTRL.sub("", (text or "").replace("\r\n", "\n")).strip()


def _brief_line(text: str) -> str:
    return " ".join(_brief_text(text).split())


def _status_cmd(ident: str, status: str) -> str:
    from awb_cp.team.prompts import call

    return call("issue_status", issue_id=ident, status=status)


def _handlerless_span(flow: Flow, key: str) -> dict[str, str] | None:
    """从 ``key`` 起、连续没有处理人的步骤是同一个人的一段工作（Multica issueworkflow.handlerlessSpan）。

    返回 ``start``（段里经过 in_progress 时是它，否则空）、``deliver``（做完交付到哪一步；空表示停在 ``key``，
    done 留给人）、``until``（段尾：下一个交接步骤、done / cancelled，或空）。``key`` 本身有处理人、或是
    blocked / done / cancelled 时返回 None。
    """
    if hands_off(flow.step(key)) or flow.step(key) is None or key in ("blocked", "done", "cancelled"):
        return None
    passed: list[str] = []
    seen = {key}
    at, until = key, ""
    while nxt := flow.next_status(at):
        if nxt in seen:
            break
        seen.add(nxt)
        if hands_off(flow.step(nxt)) or nxt in ("done", "cancelled"):
            until = nxt
            break
        passed.append(nxt)
        at = nxt
    start = "in_progress" if "in_progress" in passed else ""
    if hands_off(flow.step(until)):
        return {"start": start, "deliver": until, "until": until}
    for k in reversed(passed):
        if k != "in_progress":
            return {"start": start, "deliver": k, "until": until}
    # 前面只剩 done：从 backlog / todo / in_progress 出发，done 就是出路；从交付态（如 in_review）出发，done 留给人
    deliver = until if key in ("backlog", "todo", "in_progress") else ""
    return {"start": start, "deliver": deliver, "until": until}


def brief(
    flow: Flow, *, project_name: str, status_key: str, ident: str, status_name: Callable[[str], str],
    handler_name: Callable[[dict[str, Any]], str] | None, observer: bool = False, assignee_name: str = "",
    bound_step: str = "", moved_by: str = "", terminal: bool = False,
    status_info: Callable[[str], tuple[str, str]] | None = None,
) -> str:
    """工作流说明（Multica issueworkflow.Brief）。

    运行时说明已经把内置状态规则换成「状态只认本块的命令」（MUL-8145），所以这页不再声明自己取代谁，也不再点名
    ``in_progress`` / ``in_review`` —— 工作流可能压根没有这两个 key。
    """
    step = flow.step(status_key) or normalize_step({"status_key": status_key})

    def name(key: str) -> str:
        return _brief_line(status_name(key)) or key

    def hands_off_to(key: str) -> str:
        """这条动作会把任务交给谁（Multica Brief 的 handsOffTo）。"""
        target = flow.step(key)
        if target is None or not hands_off(target) or handler_name is None:
            return ""
        who = _brief_line(handler_name(target))
        return f" — hands off to {who}" if who else ""

    title = _brief_line(flow.name)
    if project := _brief_line(project_name):
        title = f"{title} ({project})"
    out = [f"This project's workflow — {title}\n"]
    step_moved = bool(bound_step and bound_step != status_key)
    span = None if observer or step_moved or terminal else _handlerless_span(flow, status_key)
    until = span["until"] if span else ""
    if step_moved:
        out.append(f"This run remains bound to {_status_label(name(bound_step), bound_step)}, but {ident} is now at "
                   f"{_status_label(name(status_key), status_key)} (last moved by "
                   f"{_brief_line(moved_by) or 'someone else'}).\n"
                   "Leave the issue at its current status for the rest of this run. If it needs attention, leave "
                   "a comment. A member can review the current step and explicitly rerun the work.\n")
    elif observer:
        who = _brief_line(assignee_name)
        out.append(f'{ident} is at the "{name(status_key)}" step and '
                   f"{'is assigned to ' + who if who else 'is unassigned'}. You are not its assignee: leave the status "
                   "to them unless you are explicitly asked to change it.\n")
    elif span is not None:
        # 没有处理人的步骤是进度标记，不是岗位：它的负责人一直做到交接步骤，而不是只做这一列（MUL-8231）
        out.append(f'You are handling {ident}. Its "{name(status_key)}" step has no handler, so the work the issue '
                   "asks for is yours ")
        if hands_off(flow.step(until)):
            out.append(f'until it reaches the "{name(until)}" step{hands_off_to(until)}.\n')
        else:
            out.append("to finish.\n")
    else:
        out.append(f'You are handling the "{name(status_key)}" step of {ident}.\n')
        if instructions := _brief_text(step["instructions"]):
            out.append("\nStep instructions:\n" + "".join(f"> {line}\n" for line in instructions.split("\n")))
    out.append("\nStatuses in this workflow:\n")
    for s in flow.steps:
        line = f"- `{s['status_key']}`"
        key = s["status_key"]
        if (n := name(key)) != key:
            line += f" {n}"
        category, description = status_info(key) if status_info else (key, "")
        if category in ("done", "closed") or key == "cancelled":
            line += " (done, completed)" if category == "done" else " (closed, cancelled)"
        if description := _brief_line(description):
            line += f" — {description}"
        if handler_name is not None and (who := _brief_line(handler_name(s))):
            line += f" — hands off to {who}"
            if key != status_key and (hint := next((line for line in _brief_text(s["instructions"]).splitlines()
                                                    if line.strip()), "")):
                line += f". What they receive: {hint[:160]}"
        if s["status_key"] == status_key:
            line += "   ← current"
        out.append(line + "\n")
        destination = s.get("next_status_key") or (
            flow.next_status(key) if hands_off(s) and category not in ("done", "closed") and key != "cancelled" else ""
        )
        routes = [f"{label} `{target}`" for label, target in (
            ("next", destination), ("send back", s.get("back_status_key"))
        ) if target]
        if routes:
            out.append(f"  Routes: {', '.join(routes)}.\n")
    if step_moved:
        return "".join(out)
    if observer:
        out.append("\nMoving the issue into a step that hands off reassigns it to that step's handler and starts "
                   "their run.\n")
        return "".join(out)

    if terminal:
        next_key = step.get("next_status_key")
        back_key = step.get("back_status_key")
        if not next_key and not back_key:
            out.append("\nLeave the issue at its terminal status unless a member explicitly asks you to reopen it.\n")
            return "".join(out)
        out.append("\nYour moves:\n")
        if next_key:
            out.append(f"Step done      → {_status_cmd(ident, next_key)}{hands_off_to(next_key)}\n")
        if back_key:
            out.append(f"Needs changes  → {_status_cmd(ident, back_key)}{hands_off_to(back_key)}\n")
        return "".join(out)

    # 每条动作自己带「交给谁」，所以不再需要一段讲交接的开场白
    out.append("\nYour moves:\n")
    if span is not None:
        if span["start"]:
            out.append(f"Starting work  → {_status_cmd(ident, span['start'])}\n")
        if span["deliver"]:
            out.append(f"Step done      → {_status_cmd(ident, span['deliver'])}{hands_off_to(span['deliver'])}\n")
        else:
            out.append(f"Step done      → leave the issue at `{status_key}`; `done` is set by a human\n")
    elif nxt := flow.next_status(status_key):
        out.append(f"Step done      → {_status_cmd(ident, nxt)}{hands_off_to(nxt)}\n")
    if back := step.get("back_status_key"):
        out.append(f"Needs changes  → {_status_cmd(ident, back)}{hands_off_to(back)}\n")
    if flow.has("blocked"):
        out.append(f"Can't proceed  → {_status_cmd(ident, 'blocked')} plus who unblocks it and what they must do "
                   "(unblock_owner_type / unblock_owner_id / unblock_ask) or waiting_issue_ids, then comment why\n")
    elif back:
        out.append("Can't proceed  → comment why, then run Needs changes\n")
    else:
        out.append("Can't proceed  → comment why and leave the status as it is\n")
    if span is not None:
        out.append("Steps without a handler hand nothing off and start no run: finish all of the issue's work in this "
                   "run before Step done.\n")
    out.append("The system does not advance the status when your run ends.\n")
    out.append("When the issue enters a step you handle, you get a run automatically — do not add a wakeup for that. "
               "Wakeups for anything else (a time, a PR, another issue, a step someone else handles) are fine.\n")
    return "".join(out)


def _step_handler_name(session: Session, project: tm.TeamProject | None) -> Callable[[dict[str, Any]], str]:
    def fn(step: dict[str, Any]) -> str:
        if not hands_off(step):
            return ""
        resolved = resolve_handler(step, project)
        if resolved is None:
            return "the project lead (none set)" if project is not None else "the project lead"
        label = actor_label(session, *resolved)
        return f"{label} (project lead)" if step["handler"]["type"] == H_LEAD else label
    return fn


def issue_brief(session: Session, flow: Flow, project: tm.TeamProject | None, issue: Any, *, status_key: str,
                observer: bool = False, bound_step: str = "") -> str:
    catalog = status_map(session, issue.space_id)

    def status_info(key: str) -> tuple[str, str]:
        row = catalog.get(key)
        return (row.category, row.description or "") if row else ("", "")

    return brief(
        flow, project_name=project.title if project else "", status_key=status_key, status_info=status_info,
        ident=identifier(session, issue) if getattr(issue, "number", None) else
        f"{_prefix(session, issue.space_id)}-123",
        status_name=lambda k: catalog[k].name if k in catalog else k,
        handler_name=_step_handler_name(session, project), observer=observer,
        terminal=is_terminal(session, issue.space_id, status_key),
        assignee_name=actor_label(session, issue.assignee_type, issue.assignee_id) if observer else "",
        bound_step=bound_step, moved_by=_last_status_mover(session, issue) if bound_step else "",
    )


def _prefix(session: Session, space_id: str) -> str:
    space = session.get(tm.TeamSpace, space_id)
    return space.issue_prefix if space else ""


def _runs_for_assignee(issue: tm.TeamIssue, run: tm.TeamRun) -> bool:
    if issue.assignee_type == ACTOR_EMPLOYEE:
        return run.employee_id == issue.assignee_id
    if issue.assignee_type == ACTOR_SQUAD:
        return bool(run.is_leader and run.squad_id == issue.assignee_id)
    return False


def has_project_workflow(session: Session, run: tm.TeamRun) -> bool:
    """这次运行是否带 ``[Project workflow]`` 块（Multica taskHasProjectWorkflow）。

    提示词里「先标 in_progress」「交付标 in_review」这些内置状态句子必须和这个块同生共死：块在，状态只认块里的
    命令（工作流可能根本不含那两个 key，服务器会 400）；块不在，才回落到内置状态规则。判据只写这一处，免得以后
    一边改了另一边没跟上（MUL-8145）。
    """
    issue = session.get(tm.TeamIssue, run.issue_id) if run.issue_id else None
    project = session.get(tm.TeamProject, issue.project_id) if issue and issue.project_id else None
    if project is None:
        return False
    flow = flow_for_project(session, project)
    return not (flow.is_default and not flow.hands_off_anywhere())


def _step_has_moved(flow: Flow, issue: tm.TeamIssue, run: tm.TeamRun | None) -> bool:
    return bool(run is not None and run.issue_id == issue.id and run.workflow_step and run.workflow_step != issue.status
                and (not flow.is_default or flow.hands_off_anywhere()))


def turn_block(session: Session, run: tm.TeamRun) -> str | None:
    """每轮 prompt 的 ``[Project workflow]`` 块（Multica claimProjectWorkflow + buildProjectWorkflowBlock）。"""
    if not has_project_workflow(session, run):
        return None
    issue = session.get(tm.TeamIssue, run.issue_id)
    project = session.get(tm.TeamProject, issue.project_id)
    flow = flow_for_project(session, project)
    text = issue_brief(session, flow, project, issue, status_key=issue.status,
                       observer=not _runs_for_assignee(issue, run),
                       bound_step=run.workflow_step if _step_has_moved(flow, issue, run) else "")
    return "[Project workflow]\n" + text.strip()


# ---------------------------------------------------------------------------
# 任务写入（issues.py 调用，同一事务）
# ---------------------------------------------------------------------------

#: session.info 里本次事务进入交接步骤的任务：{issue_id: {...}}
STASH = "team_workflow_handoffs"


def prepare_issue_write(
    session: Session, issue: tm.TeamIssue, f: dict[str, Any], *, is_create: bool, actor_type: str, actor_id: str,
    run_id: str | None = None, stop_previous_assignee_runs: bool = False, preview: bool = False,
) -> None:
    """Multica applyIssueWorkflow：写入前校验状态、可能改写 ``f`` 里的状态（移进项目）和负责人（交接）。

    没项目的任务只按已存的 Default 校验状态，不交接、不移动（照上游 OutsideProject）。
    """
    project_id = (f.get("project_id") or None) if "project_id" in f else issue.project_id
    project = session.get(tm.TeamProject, project_id) if project_id else None
    if project_id and (project is None or project.space_id != issue.space_id):
        return
    if project is None:
        _check_outside_project(session, issue, f, is_create=is_create)
        return
    flow = flow_for_project(session, project)
    assignee_touched = "assignee_type" in f or "assignee_id" in f
    if is_create:
        status = str(f.get("status") or START_STATUS)
        check_status(flow, status)
        if not (f.get("assignee_type") or f.get("assignee_id")):
            if resolved := resolve_handler(flow.step(status), project):
                f["assignee_type"], f["assignee_id"] = resolved
        return
    moving = project_id != issue.project_id
    explicit = "status" in f
    if moving and not explicit and not flow.is_default and not flow.has(issue.status):
        catalog = status_map(session, issue.space_id)
        f["status"] = move_target(flow, issue.status,
                                  lambda k: catalog[k].category if k in catalog else BUILTIN_CATEGORY.get(k))
    new_status = str(f.get("status") or "")
    # 保持当前状态不算写入状态：工作流已不列它也照常保存；移进命名工作流的项目时才要求它列着
    if new_status and (new_status != issue.status or (moving and not flow.is_default)):
        check_status(flow, new_status)
    run = session.get(tm.TeamRun, run_id) if run_id and actor_type == ACTOR_EMPLOYEE else None
    if _step_has_moved(flow, issue, run) and explicit and new_status and new_status != issue.status:
        raise step_moved_error(session, issue, run.workflow_step)
    if assignee_touched or moving or not explicit or not new_status or new_status == issue.status:
        return
    step = flow.step(new_status)
    resolved = resolve_handler(step, project)
    if resolved is None:
        return
    f["assignee_type"], f["assignee_id"] = resolved
    if preview:
        return
    session.info.setdefault(STASH, {})[issue.id] = {
        "workflow": flow.name, "status": new_status, "stop_previous": bool(stop_previous_assignee_runs),
    }


def _check_outside_project(session: Session, issue: tm.TeamIssue, f: dict[str, Any], *, is_create: bool) -> None:
    """没项目的任务：建时状态、或改成别的状态时，只收已存的 Default 列着的状态。"""
    if is_create:
        status = str(f.get("status") or START_STATUS)
    elif "status" in f and str(f.get("status") or "") != issue.status:
        status = str(f.get("status") or "")
    else:
        return
    if status:
        check_status(default_for(session, issue.space_id), status, outside=True)


def _trigger_hook(session: Session, change: Any) -> None:
    """triggers.decide_issue 之前：交接算一次新分配（处理人本来就是负责人也起运行）。预览时自己算交接。"""
    if not change.preview:
        if (session.info.get(STASH) or {}).get(change.issue.id):
            change.assignee_changed = change.entered_handoff_step = True
        return
    post = change.issue
    project = session.get(tm.TeamProject, post.project_id) if post.project_id else None
    if project is None or project.space_id != post.space_id:
        return
    flow = flow_for_project(session, project)
    if change.is_create:
        if not post.assignee_id and (resolved := resolve_handler(flow.step(post.status), project)):
            post.assignee_type, post.assignee_id = resolved
        return
    if change.status_changed and not change.assignee_changed:
        if resolved := resolve_handler(flow.step(post.status), project):
            post.assignee_type, post.assignee_id = resolved
            change.assignee_changed = change.entered_handoff_step = True


def _assignee_runs(session: Session, issue_id: str, a_type: str | None, a_id: str | None) -> list[tm.TeamRun]:
    """负责人在这个任务上的活动运行：数字员工自己的，或代表小队的全部。"""
    if a_type not in (ACTOR_EMPLOYEE, ACTOR_SQUAD) or not a_id:
        return []
    col = tm.TeamRun.employee_id if a_type == ACTOR_EMPLOYEE else tm.TeamRun.squad_id
    return list(session.scalars(select(tm.TeamRun).where(
        tm.TeamRun.issue_id == issue_id, col == a_id,
        tm.TeamRun.status.in_(("queued", "deferred", "dispatched", "running", "waiting_local_directory")),
    ).order_by(tm.TeamRun.created_at)))


def _register_issue_effects(ctx: TeamContext) -> None:
    def on_run_status(session: Session, run: tm.TeamRun, prev_status: str | None, **_: Any) -> None:
        # 入队时任务所在的状态 = 这次运行处理的步骤
        if prev_status is None and run.issue_id and run.workflow_step is None:
            issue = session.get(tm.TeamIssue, run.issue_id)
            if issue is not None:
                run.workflow_step = issue.status

    def on_issue_updated(session: Session, issue: tm.TeamIssue, prev: dict[str, Any], changes: set[str],
                         actor_type: str, actor_id: str, run_id: str | None = None,
                         outcomes: list[Any] | None = None, **_: Any) -> None:
        # 运行自己改了状态：它的步骤跟着走，下一次改动按它放下的位置判断
        own = session.get(tm.TeamRun, run_id) if run_id and actor_type == ACTOR_EMPLOYEE else None
        if own is not None and own.issue_id == issue.id and own.workflow_step and "status" in changes:
            own.workflow_step = issue.status
        hand = (session.info.get(STASH) or {}).pop(issue.id, None)
        if hand is None:
            return
        prev_assignee = (prev.get("assignee_type"), prev.get("assignee_id"))
        if hand["stop_previous"] and prev_assignee != (issue.assignee_type, issue.assignee_id):
            runs = ctx.services.get("runs")
            for run in _assignee_runs(session, issue.id, *prev_assignee):
                if runs is not None and not (actor_type == ACTOR_EMPLOYEE and run.employee_id == actor_id):
                    runs.cancel(session, run.id, actor_type=actor_type, actor_id=actor_id)
        started = next((o for o in (outcomes or []) if o.get("target_id") == issue.assignee_id
                        and o.get("status") in ("queued", "coalesced", "deferred")
                        and o.get("reason_code") not in ("issue_in_backlog", "run_suppressed")), None)
        record_activity(session, space_id=issue.space_id, issue_id=issue.id, actor_type=actor_type, actor_id=actor_id,
                        action="workflow_handoff", details={
                            "workflow": hand["workflow"], "status": hand["status"], "to_type": issue.assignee_type,
                            "to_id": issue.assignee_id, "run": started is not None})

    ctx.bus.on("run.status_changed", on_run_status)
    # 在第 9 项的订阅之后注册（MODULES 里 triggers 在前），能看到入队结果
    ctx.bus.on("issue.updated", on_issue_updated)


# ---------------------------------------------------------------------------
# 视图、映射计划
# ---------------------------------------------------------------------------


def _projects_by_workflow(session: Session, space_id: str, principals: access.Principals = None) -> dict[str, list[str]]:
    rows = list(session.scalars(select(tm.TeamWorkflow).where(tm.TeamWorkflow.space_id == space_id)))
    known = {r.id for r in rows}
    default = _default_row(session, space_id)
    default_id = default.id if default else ""
    out: dict[str, list[str]] = {}
    for pid, wid in session.execute(select(tm.TeamProject.id, tm.TeamProject.workflow_id)
                                    .where(tm.TeamProject.space_id == space_id, access.predicate(principals))
                                    .order_by(tm.TeamProject.created_at)):
        key = wid if wid in known else default_id
        if key:
            out.setdefault(key, []).append(pid)
    return out


def workflow_view(row: tm.TeamWorkflow, project_ids: list[str] | None = None) -> dict[str, Any]:
    return {
        "id": row.id, "space_id": row.space_id, "name": row.name, "description": row.description,
        "is_default": bool(row.is_default), "owner_id": row.owner_id or None, "steps": flow_of(row).steps,
        "project_ids": project_ids or [],
        "created_at": row.created_at, "updated_at": row.updated_at,
    }


def _view_one(session: Session, row: tm.TeamWorkflow, principals: access.Principals = None) -> dict[str, Any]:
    return workflow_view(row, _projects_by_workflow(session, row.space_id, principals).get(row.id, []))


def _census(session: Session, space_id: str, project_ids: list[str]) -> list[tuple[str, int]]:
    if not project_ids:
        return []
    return [(s, int(n)) for s, n in session.execute(
        select(tm.TeamIssue.status, func.count()).where(tm.TeamIssue.space_id == space_id,
                                                        tm.TeamIssue.project_id.in_(project_ids))
        .group_by(tm.TeamIssue.status).order_by(tm.TeamIssue.status))]


def mapping_plan(counts: list[tuple[str, int]], allowed: Callable[[str], bool],
                 suggest: Callable[[str], str]) -> dict[str, Any]:
    plan: dict[str, Any] = {"required": [], "unchanged": [], "total_issues": 0, "affected_issues": 0}
    for status, n in counts:
        plan["total_issues"] += n
        if allowed(status):
            plan["unchanged"].append({"status_key": status, "issue_count": n})
            continue
        plan["affected_issues"] += n
        plan["required"].append({"status_key": status, "issue_count": n, "suggested_status_key": suggest(status)})
    plan["required"].sort(key=lambda r: r["status_key"])
    return plan


def _check_mapping(plan: dict[str, Any], mapping: Any, accepts: Callable[[str], bool]) -> None:
    mapping = mapping if isinstance(mapping, dict) else {}
    for req in plan["required"]:
        target = mapping.get(req["status_key"]) or ""
        if not target:
            msg = f"choose a destination status for the {req['issue_count']} issue(s) on {req['status_key']!r}"
        elif not accepts(target):
            msg = f"destination status {target!r} for {req['status_key']!r} is not part of the target workflow"
        else:
            continue
        raise TeamConflict(msg, "workflow_status_mapping_required", data={"plan": plan})


def _remap(session: Session, space_id: str, project_ids: list[str], plan: dict[str, Any], mapping: dict[str, str],
           user_id: str) -> int:
    """管理性移动：只发快照事件，不触发交接、不起运行。"""
    now, moved = iso(), 0
    for req in plan["required"]:
        target = mapping[req["status_key"]]
        top = session.scalar(select(func.min(tm.TeamIssue.position)).where(
            tm.TeamIssue.space_id == space_id, tm.TeamIssue.status == target))
        position = float(top or 0) - 1
        for issue in list(session.scalars(select(tm.TeamIssue).where(
                tm.TeamIssue.space_id == space_id, tm.TeamIssue.project_id.in_(project_ids),
                tm.TeamIssue.status == req["status_key"]))):
            issue.status, issue.position = target, position
            changes = ["position", "status"]
            if issue.unblock_json is not None and not is_blocked(session, space_id, target):
                issue.unblock_json = None  # 目标状态不是 blocked，等待说明随之作废
                changes.append("unblock_json")
            issue.revision = int(issue.revision) + 1
            issue.updated_at = now
            session.flush()
            publish(session, "issue:updated", {"issue": issue_view(session, issue), "issue_revision": int(issue.revision),
                                               "changes": changes},
                    space_id=space_id, actor_type=ACTOR_MEMBER, actor_id=user_id)
            moved += 1
    return moved


def _dry_run(session: Session, result: dict[str, Any]) -> dict[str, Any]:
    """预演不落库：撤掉这次事务里的改动（如步骤里顺带新建的状态）。"""
    session.rollback()  # 连带撤掉这次事务里攒着、还没推送的事件
    return result


# ---------------------------------------------------------------------------
# 步骤输入
# ---------------------------------------------------------------------------


def _resolve_inputs(session: Session, space_id: str, inputs: Any, *,
                    allow_create: bool) -> tuple[list[dict[str, Any]], bool]:
    """步骤输入 → 步骤；``new_status`` 按名称复用已有状态，没有就建（返回是否建过）。
    ``allow_create`` 为假（非 owner/admin 的成员）时，名字对不上已有状态的 ``new_status`` 直接 403。"""
    if not isinstance(inputs, list):
        raise _invalid("steps must be an array")
    steps, created = [], False
    for raw in inputs:
        raw = raw if isinstance(raw, dict) else {}
        new = raw.get("new_status")
        key = raw.get("status_key")
        if isinstance(new, dict):
            name = _name(new.get("name"))
            existing = next((s for s in status_map(session, space_id).values()
                             if not s.archived_at and s.name.lower() == name.lower()), None)
            if existing is None:
                if not allow_create:
                    raise TeamForbidden("only team space owners and admins can create statuses",
                                        "status_create_forbidden")
                category = new.get("category") if new.get("category") in CATEGORIES else "started"
                existing = create_status(session, space_id, name=name, category=category,
                                         color=new.get("color") or "", icon=new.get("icon", ""))
                created = True
            key = existing.key
        steps.append(normalize_step({**raw, "status_key": key}))
    return steps, created


def _check_handlers(session: Session, space_id: str, steps: list[dict[str, Any]], previous: list[dict[str, Any]],
                    user_id: str) -> None:
    """改动过的具体处理人要在团队空间里、且当前用户能把活派给它（与分配同一道门）。"""
    before = {(s["handler"]["type"], s["handler"].get("id")) for s in previous}
    for s in steps:
        h = s["handler"]
        if h["type"] not in NAMED_HANDLERS or (h["type"], h.get("id")) in before:
            continue
        try:
            validate_assignee(session, space_id, h["type"], h["id"], actor_type=ACTOR_MEMBER, actor_id=user_id)
        except TeamError as error:
            raise TeamError(error.message, "invalid_handoff", status=error.status) from error


def _name_taken(session: Session, space_id: str, name: str, exclude: str | None = None) -> bool:
    q = select(tm.TeamWorkflow.id).where(tm.TeamWorkflow.space_id == space_id,
                                         func.lower(tm.TeamWorkflow.name) == name.lower())
    if exclude:
        q = q.where(tm.TeamWorkflow.id != exclude)
    return session.scalar(q) is not None


MAX_NAME = 64


def copy_name(session: Session, source: tm.TeamWorkflow, project: str) -> str:
    """Multica projectCopyName：「工作流 (项目)」，重名时编号「(项目 2)」，超长截掉工作流名。"""
    taken = {n.lower() for n in session.scalars(select(tm.TeamWorkflow.name)
                                                 .where(tm.TeamWorkflow.space_id == source.space_id))}
    n = 1
    while True:
        suffix = f" ({project})" if n == 1 else f" ({project} {n})"
        room = MAX_NAME - len(suffix)
        if room < 1:
            suffix, room = f" {n}", MAX_NAME - len(f" {n}")
        name = source.name[:room].strip() + suffix
        if name.lower() not in taken:
            return name
        n += 1


def _load_workflow(session: Session, workflow_id: str, user_id: str) -> tm.TeamWorkflow:
    row = session.get(tm.TeamWorkflow, workflow_id)
    if row is None:
        raise TeamNotFound("workflow not found", "team_workflow_not_found")
    require_member(session, row.space_id, user_id)
    return row


def _load_editable(session: Session, workflow_id: str, user_id: str) -> tuple[tm.TeamWorkflow, str]:
    """改 / 删 / 改交接的入口：Default 只限 owner/admin；命名工作流限它的 owner 和 owner/admin。返回 (行, 操作者角色)。"""
    row = _load_workflow(session, workflow_id, user_id)
    role = member_role(session, row.space_id, user_id) or ""
    if role in (ROLE_OWNER, ROLE_ADMIN):
        return row, role
    if row.is_default:
        raise TeamForbidden("owner or admin required", "team_admin_required")
    if row.owner_id != user_id:
        raise TeamForbidden("only the workflow owner and team space admins can change this workflow",
                            "workflow_owner_required")
    return row, role


def _can_manage_project(session: Session, project: tm.TeamProject, user_id: str) -> bool:
    """切换项目的工作流（含为它复制一份）：owner/admin 和身为项目负责人的成员。"""
    role = member_role(session, project.space_id, user_id)
    is_lead = project.lead_type == ACTOR_MEMBER and project.lead_id == user_id
    return role in (ROLE_OWNER, ROLE_ADMIN) or is_lead


def _load_status(session: Session, status_id: str, user_id: str) -> tm.TeamStatus:
    row = session.get(tm.TeamStatus, status_id)
    if row is None:
        raise TeamNotFound("issue status not found", "team_status_not_found")
    require_admin(session, row.space_id, user_id)
    locked = session.get(tm.TeamStatus, status_id, with_for_update=True, populate_existing=True)
    if locked is None:
        raise TeamNotFound("issue status not found", "team_status_not_found")
    return locked


def _check_status_editable(row: tm.TeamStatus) -> None:
    if row.is_system:
        raise TeamForbidden("built-in statuses cannot be modified", "team_status_builtin")
    if row.archived_at:
        raise TeamConflict("archived statuses cannot be modified", "team_status_archived")


def resolve_status(session: Session, space_id: str, ref: str) -> tm.TeamStatus:
    """Multica 的解析顺序是 ID、key、名称；重用的名称优先指向活跃状态。"""
    ref = ref.strip()
    folded = ref.casefold()
    catalog = status_map(session, space_id)
    by_id = next((s for s in catalog.values() if s.id == ref), None)
    if by_id is not None:
        return by_id
    by_key = catalog.get(folded)
    if by_key is not None:
        return by_key
    matches = [s for s in catalog.values() if s.name.casefold() == folded]
    matches = [s for s in matches if not s.archived_at] or matches
    if len(matches) > 1:
        raise _bad(f"status name {ref!r} is ambiguous; use a key or ID: "
                   + ", ".join(sorted(s.key for s in matches)), "team_status_ambiguous")
    if matches:
        return matches[0]
    raise TeamNotFound("issue status not found", "team_status_not_found")


def list_statuses_for(session: Session, space_id: str, user_id: str, *,
                      include_archived: bool = False) -> list[dict[str, Any]]:
    require_member(session, space_id, user_id)
    return [status_view(s) for s in ordered_statuses(session, space_id, include_archived=include_archived)]


def get_status_for(session: Session, space_id: str, user_id: str, ref: str) -> dict[str, Any]:
    require_member(session, space_id, user_id)
    return status_view(resolve_status(session, space_id, ref))


def create_status_for(session: Session, space_id: str, user_id: str, body: dict[str, Any]) -> dict[str, Any]:
    require_admin(session, space_id, user_id)
    row = create_status(session, space_id, name=body.get("name"), category=body.get("category"),
                        color=body.get("color"), description=body.get("description") or "",
                        icon=body.get("icon") or "", key=body.get("key") or None)
    if add_to_default(session, space_id, row.key):
        _workflow_changed(session, space_id, user_id, "updated")
    _status_changed(session, space_id, user_id, "created")
    return status_view(row)


def update_status_for(session: Session, status_id: str, user_id: str, body: dict[str, Any]) -> dict[str, Any]:
    row = _load_status(session, status_id, user_id)
    _check_status_editable(row)
    if "name" in body:
        name = _name(body["name"])
        if any(s.id != row.id and not s.archived_at and s.name.lower() == name.lower()
               for s in status_map(session, row.space_id).values()):
            raise TeamConflict("a status with this name already exists", "team_status_exists")
        row.name = name
    if "description" in body:
        row.description = _description(body["description"])
    if "color" in body:
        row.color = _color(body["color"])
    if "icon" in body:
        if body["icon"] not in ICONS:
            raise _bad("invalid status icon")
        row.icon = body["icon"]
    if "position" in body:
        row.position = parse_position(body["position"], code="team_status_invalid")
    row.updated_at = iso()
    _status_changed(session, row.space_id, user_id, "updated")
    return status_view(row)


def archive_status_for(session: Session, status_id: str, user_id: str) -> dict[str, Any]:
    row = _load_status(session, status_id, user_id)
    if row.is_system:
        raise TeamForbidden("built-in statuses cannot be archived", "team_status_builtin")
    if row.archived_at:
        return status_view(row)
    count = session.scalar(select(func.count()).select_from(tm.TeamIssue).where(
        tm.TeamIssue.space_id == row.space_id, tm.TeamIssue.status == row.key)) or 0
    if count:
        raise TeamConflict(f"cannot archive status: {count} issues still use it; move them to another status "
                           "first", "issue_status_in_use", data={"issue_count": int(count)})
    named = [w.name for w in session.scalars(select(tm.TeamWorkflow).where(
        tm.TeamWorkflow.space_id == row.space_id, tm.TeamWorkflow.is_default.is_(False))
        .order_by(tm.TeamWorkflow.name)) if flow_of(w).has(row.key)]
    if named:
        raise TeamConflict(f"cannot archive status: workflow {named[0]!r} still uses it; remove it from the "
                           "workflow first", "issue_status_in_workflow", data={"workflows": named})
    row.archived_at = row.updated_at = iso()
    default = _default_row(session, row.space_id)
    if default is not None and flow_of(default).has(row.key):
        # 其他步骤的「完成后去 / 退回到」不能再指向已归档的状态
        default.steps_json = [
            {k: v for k, v in s.items() if not (k in ("next_status_key", "back_status_key") and v == row.key)}
            for s in (default.steps_json or []) if s.get("status_key") != row.key]
        default.updated_at = iso()
    _status_changed(session, row.space_id, user_id, "archived")
    _workflow_changed(session, row.space_id, user_id, "updated")
    return status_view(row)


def set_status_icon_for(session: Session, space_id: str, status_key: str, user_id: str, icon: str) -> dict[str, Any]:
    require_admin(session, space_id, user_id)
    row = status_map(session, space_id).get(status_key)
    if row is None:
        raise TeamNotFound("issue status not found", "team_status_not_found")
    return update_status_for(session, row.id, user_id, {"icon": icon})


# ---------------------------------------------------------------------------
# 工作流的读写（HTTP 路由和 MCP 工具共用；``user_id`` 是操作的人）
# ---------------------------------------------------------------------------


def list_for(session: Session, space_id: str, user_id: str, principals: access.Principals = None) -> dict[str, Any]:
    require_member(session, space_id, user_id)
    ensure_default(session, space_id)
    rows = list(session.scalars(select(tm.TeamWorkflow).where(tm.TeamWorkflow.space_id == space_id)))
    rows.sort(key=lambda r: (not r.is_default, r.name.lower(), r.created_at))
    used = _projects_by_workflow(session, space_id, access.member(user_id) if principals is None else principals)
    views = [workflow_view(r, used.get(r.id, [])) for r in rows]
    return {"workflows": views, "total": len(views)}


def create_for(session: Session, space_id: str, user_id: str, body: dict[str, Any]) -> dict[str, Any]:
    role = require_member(session, space_id, user_id)
    ensure_default(session, space_id)  # 先存 Default，这次新建的状态不进它
    steps, created = _resolve_inputs(session, space_id, body.get("steps") or [],
                                     allow_create=role in (ROLE_OWNER, ROLE_ADMIN))
    name, description = str(body.get("name") or "").strip(), str(body.get("description") or "").strip()
    steps = arrange(steps)
    validate(name, description, steps, False, status_map(session, space_id))
    _check_handlers(session, space_id, steps, [], user_id)
    if _name_taken(session, space_id, name):
        raise TeamConflict("a workflow with this name already exists", "workflow_name_taken")
    now = iso()
    row = tm.TeamWorkflow(id=new_id("twf"), space_id=space_id, name=name, description=description,
                          initial_status_key=START_STATUS, steps_json=encode_steps(steps), is_default=False,
                          owner_id=user_id, created_at=now, updated_at=now)
    session.add(row)
    session.flush()
    if created:
        _status_changed(session, space_id, user_id, "created")
    _workflow_changed(session, space_id, user_id, "created")
    return _view_one(session, row, access.member(user_id))


def update_for(session: Session, workflow_id: str, user_id: str, body: dict[str, Any]) -> dict[str, Any]:
    row, role = _load_editable(session, workflow_id, user_id)
    current = flow_of(row)
    name = row.name if row.is_default or "name" not in body else str(body.get("name") or "").strip()
    description = str(body["description"] or "").strip() if "description" in body else row.description
    steps, created = current.steps, False
    if "steps" in body:
        steps, created = _resolve_inputs(session, row.space_id, body.get("steps") or [],
                                         allow_create=role in (ROLE_OWNER, ROLE_ADMIN))
    steps = arrange(steps)
    catalog = status_map(session, row.space_id)
    validate(name, description, steps, bool(row.is_default), catalog)
    _check_handlers(session, row.space_id, steps, current.steps, user_id)
    if not row.is_default and _name_taken(session, row.space_id, name, exclude=row.id):
        raise TeamConflict("a workflow with this name already exists", "workflow_name_taken")
    # Default 改它不搬任务（它不做映射，只改交接和步骤）
    project_ids = [] if row.is_default else _projects_by_workflow(session, row.space_id).get(row.id, [])
    nxt = Flow(name, False, steps, row.id)
    plan = mapping_plan(
        _census(session, row.space_id, project_ids), nxt.has,
        lambda k: move_target(nxt, k, lambda x: catalog[x].category if x in catalog else BUILTIN_CATEGORY.get(x)),
    )
    if body.get("dry_run"):
        return _dry_run(session, {"dry_run": True, "plan": plan})
    _check_mapping(plan, body.get("status_mapping"), nxt.has)
    row.name, row.description, row.steps_json, row.updated_at = name, description, encode_steps(steps), iso()
    _remap(session, row.space_id, project_ids, plan, body.get("status_mapping") or {}, user_id)
    if created:
        _status_changed(session, row.space_id, user_id, "created")
    _workflow_changed(session, row.space_id, user_id, "updated")
    return _view_one(session, row, access.member(user_id))


def delete_for(session: Session, workflow_id: str, user_id: str) -> dict[str, Any]:
    row, _ = _load_editable(session, workflow_id, user_id)
    if row.is_default:
        raise TeamError("the Default workflow cannot be deleted", "workflow_is_default")
    count = session.scalar(select(func.count()).select_from(tm.TeamProject).where(
        tm.TeamProject.workflow_id == row.id)) or 0
    if count:
        raise TeamConflict(f"{count} project(s) still use this workflow; switch them to another workflow first",
                           "workflow_in_use", data={"project_count": int(count)})
    space_id = row.space_id
    session.delete(row)
    _workflow_changed(session, space_id, user_id, "deleted")
    return {"deleted": True}


def set_handoff_for(session: Session, ctx: TeamContext, workflow_id: str, status_key: str, user_id: str,
                    body: dict[str, Any]) -> dict[str, Any]:
    """Multica SetIssueWorkflowHandoff：只改一列的交接，对所有用它的项目生效；带 ``copy_for_project_id`` 时
    工作流不动，复制一份「名称 (项目)」改在副本上并让这个项目改用它（列一样，任务不搬）。"""
    row, _ = _load_editable(session, workflow_id, user_id)
    flow = flow_of(row)
    step = normalize_step({**body, "status_key": status_key})
    validate_handoff(step, flow)
    _check_handlers(session, row.space_id, [step], flow.steps, user_id)
    steps = encode_steps([step if s["status_key"] == status_key else s for s in flow.steps])
    copy_for = body.get("copy_for_project_id") or None
    if not copy_for:
        row.steps_json, row.updated_at = steps, iso()
        _workflow_changed(session, row.space_id, user_id, "updated")
        return _view_one(session, row, access.member(user_id))
    if row.is_default:
        raise TeamError("the Default workflow cannot be copied for one project", "invalid_handoff")
    project = session.get(tm.TeamProject, copy_for)
    if project is None or project.space_id != row.space_id:
        raise TeamNotFound("project not found", "team_project_not_found")
    access.require_project(session, project, access.member(user_id))
    if not _can_manage_project(session, project, user_id):
        raise TeamForbidden("only team space admins and the project lead can change this project's workflow",
                            "team_admin_required")
    if project.workflow_id != row.id:
        raise TeamConflict("the project does not use this workflow", "invalid_handoff")
    now = iso()
    copy = tm.TeamWorkflow(id=new_id("twf"), space_id=row.space_id, name=copy_name(session, row, project.title),
                           description=row.description, initial_status_key=START_STATUS, steps_json=steps,
                           is_default=False, owner_id=user_id, created_at=now, updated_at=now)
    session.add(copy)
    project.workflow_id, project.updated_at = copy.id, now
    session.flush()
    _workflow_changed(session, row.space_id, user_id, "created")
    publish(session, "project:updated", {"project": ctx.services["projects"].project_view(session, project)},
            space_id=row.space_id, actor_type=ACTOR_MEMBER, actor_id=user_id)
    return _view_one(session, copy, access.member(user_id))


def set_project_workflow_for(session: Session, ctx: TeamContext, project_id: str, user_id: str,
                             body: dict[str, Any]) -> dict[str, Any]:
    project = session.get(tm.TeamProject, project_id)
    if project is None:
        raise TeamNotFound("project not found", "team_project_not_found")
    require_member(session, project.space_id, user_id)
    access.require_project(session, project, access.member(user_id))
    if not _can_manage_project(session, project, user_id):
        raise TeamForbidden("only team space admins and the project lead can change this project's workflow",
                            "team_admin_required")
    target: Flow | None = None
    target_id = str_id(body.get("workflow_id"), "workflow_id")
    if target_id:
        row = session.get(tm.TeamWorkflow, target_id)
        if row is None or row.space_id != project.space_id:
            raise TeamError("workflow not found in this team space", "team_workflow_not_found")
        if row.is_default:
            target_id = None  # 选 Default 行 = 回到 Default
        else:
            target = flow_of(row)
    catalog = status_map(session, project.space_id)
    if target is None:
        allowed = lambda k: k in catalog or k in BUILTIN_CATEGORY  # noqa: E731
        accepts = lambda k: (k in catalog and not catalog[k].archived_at) or k in BUILTIN_CATEGORY  # noqa: E731
        suggest: Callable[[str], str] = lambda _k: START_STATUS  # noqa: E731
    else:
        allowed = accepts = target.has
        suggest = lambda k: move_target(  # noqa: E731
            target, k, lambda x: catalog[x].category if x in catalog else BUILTIN_CATEGORY.get(x))
    plan = mapping_plan(_census(session, project.space_id, [project.id]), allowed, suggest)
    if body.get("dry_run"):
        return _dry_run(session, {"dry_run": True, "plan": plan})
    _check_mapping(plan, body.get("status_mapping"), accepts)
    project.workflow_id, project.updated_at = target_id, iso()
    moved = _remap(session, project.space_id, [project.id], plan, body.get("status_mapping") or {}, user_id)
    view = ctx.services["projects"].project_view(session, project)
    publish(session, "project:updated", {"project": view}, space_id=project.space_id,
            actor_type=ACTOR_MEMBER, actor_id=user_id)
    return {"project": view, "updated_issues": moved, "plan": plan}


# ---------------------------------------------------------------------------
# 路由
# ---------------------------------------------------------------------------


def register(router: APIRouter, ctx: TeamContext) -> None:
    ctx.services["workflows"] = sys.modules[__name__]
    triggers = ctx.services.get("triggers")
    if triggers is not None:
        triggers.issue_hooks.append(_trigger_hook)
    prompts = ctx.services.get("prompts")
    if prompts is not None:
        prompts.register_turn_extension(turn_block)
    _register_issue_effects(ctx)
    current_user = user_dependency(ctx)

    # ---- 状态库 ----

    @router.post("/v1/spaces/{space_id}/statuses")
    def create_status_route(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                            user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(create_status_for(session, space_id, user["id"], body))

    @router.patch("/v1/spaces/{space_id}/statuses/reorder")
    def reorder_statuses(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                         user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_admin(session, space_id, user["id"])
            category, ids = body.get("category"), body.get("ids")
            if category not in CATEGORIES:
                raise _bad("category must be one of: " + ", ".join(CATEGORIES))
            if (not isinstance(ids, list) or not ids or not all(isinstance(i, str) for i in ids)
                    or len(set(ids)) != len(ids)):
                raise _bad("ids must be a non-empty list of strings without duplicates")
            rows = [s for s in ordered_statuses(session, space_id)
                    if s.category == category and (body.get("include_system") or not s.is_system)]
            by_id = {s.id: s for s in rows}
            if set(ids) != set(by_id):
                raise TeamConflict("ids must list every active status of the category", "team_status_reorder_stale")
            slots = sorted(s.position for s in rows)
            now = iso()
            for position, sid in zip(slots, ids):
                by_id[sid].position, by_id[sid].updated_at = position, now
            _status_changed(session, space_id, user["id"], "reordered")
            return ok([status_view(s) for s in ordered_statuses(session, space_id)])

    @router.patch("/v1/statuses/{status_id}")
    def update_status(status_id: str, body: dict[str, Any] = Body(default_factory=dict),
                      user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(update_status_for(session, status_id, user["id"], body))

    @router.delete("/v1/statuses/{status_id}")
    def archive_status(status_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(archive_status_for(session, status_id, user["id"]))

    # ---- 工作流 ----

    @router.get("/v1/spaces/{space_id}/workflows")
    def list_workflows(space_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(list_for(session, space_id, user["id"]))

    @router.post("/v1/spaces/{space_id}/workflows")
    def create_workflow(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                        user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(create_for(session, space_id, user["id"], body))

    @router.get("/v1/workflows/{workflow_id}")
    def get_workflow(workflow_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(_view_one(session, _load_workflow(session, workflow_id, user["id"]), access.member(user["id"])))

    @router.patch("/v1/workflows/{workflow_id}")
    def update_workflow(workflow_id: str, body: dict[str, Any] = Body(default_factory=dict),
                        user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(update_for(session, workflow_id, user["id"], body))

    @router.delete("/v1/workflows/{workflow_id}")
    def delete_workflow(workflow_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(delete_for(session, workflow_id, user["id"]))

    @router.post("/v1/workflows/{workflow_id}/brief")
    def preview_brief(workflow_id: str, body: dict[str, Any] = Body(default_factory=dict),
                      user: dict = Depends(current_user)):
        """编辑中的某一步（不用先保存）处理人会收到的说明。"""
        with ctx.session() as session:
            row = _load_workflow(session, workflow_id, user["id"])
            flow = flow_of(row)
            step = normalize_step(body)
            if not flow.has(step["status_key"]):
                raise TeamError("status_key is not a column of this workflow", "invalid_workflow")
            # 说明里会写出处理人名字：不能借此读到团队空间外的人
            _check_handlers(session, row.space_id, [step], flow.steps, user["id"])
            flow.steps = [step if s["status_key"] == step["status_key"] else s for s in flow.steps]
            pid = str_id(body.get("project_id"), "project_id")
            project = session.get(tm.TeamProject, pid) if pid else None
            if project is not None and (project.space_id != row.space_id
                    or not access.project_visible(session, project, access.member(user["id"]))):
                project = None
            catalog = status_map(session, row.space_id)

            def handler_name(s: dict[str, Any]) -> str:
                h = s["handler"]
                if h["type"] in (H_EMPLOYEE, H_MEMBER):
                    return actor_label(session, h["type"], h.get("id"))
                return "the project lead" if h["type"] == H_LEAD else ""

            text = brief(flow, project_name=project.title if project else "", status_key=step["status_key"],
                         ident=f"{_prefix(session, row.space_id)}-123",
                         status_name=lambda k: catalog[k].name if k in catalog else k, handler_name=handler_name,
                         terminal=is_terminal(session, row.space_id, step["status_key"]))
            return ok({"brief": text})

    @router.put("/v1/workflows/{workflow_id}/handoffs/{status_key}")
    def set_handoff(workflow_id: str, status_key: str, body: dict[str, Any] = Body(default_factory=dict),
                    user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(set_handoff_for(session, ctx, workflow_id, status_key, user["id"], body))

    @router.post("/v1/projects/{project_id}/workflow")
    def set_project_workflow(project_id: str, body: dict[str, Any] = Body(default_factory=dict),
                             user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(set_project_workflow_for(session, ctx, project_id, user["id"], body))

    @router.get("/v1/issues/{issue_id}/workflow-handoff")
    def preview_handoff(issue_id: str, request: Request, user: dict = Depends(current_user)):
        """改到某状态会不会交接、交给谁、上一位还有哪些运行、新处理人收到的说明。不写库。"""
        status = request.query_params.get("status") or ""
        if not status:
            raise TeamError("status is required", "team_invalid")
        with ctx.session() as session:
            issue, _ = load_issue_for_user(session, issue_id, user["id"])
            out: dict[str, Any] = {"handoff": False, "from_status": issue.status, "to_status": status,
                                   "previous_assignee_type": issue.assignee_type,
                                   "previous_assignee_id": issue.assignee_id, "previous_runs": []}
            project = session.get(tm.TeamProject, issue.project_id) if issue.project_id else None
            if project is None:
                return ok(out)
            flow = flow_for_project(session, project)
            check_status(flow, status)
            step = flow.step(status)
            resolved = resolve_handler(step, project) if status != issue.status else None
            if resolved is None:
                return ok(out)
            out.update(handoff=True, workflow_name=flow.name, handler_type=resolved[0], handler_id=resolved[1])
            if resolved[0] in (ACTOR_EMPLOYEE, ACTOR_SQUAD):
                after = SimpleNamespace(space_id=issue.space_id, number=issue.number, assignee_type=resolved[0],
                                        assignee_id=resolved[1])  # 交接后的任务形态，只用于拼说明
                out["brief"] = issue_brief(session, flow, project, after, status_key=status)
            if (issue.assignee_type, issue.assignee_id) != resolved:
                out["previous_runs"] = [
                    {"run_id": r.id, "employee_id": r.employee_id, "status": r.status,
                     "started_at": r.started_at or r.created_at}
                    for r in _assignee_runs(session, issue.id, issue.assignee_type, issue.assignee_id)]
            return ok(out)
