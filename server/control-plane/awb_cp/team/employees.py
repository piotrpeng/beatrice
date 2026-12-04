"""第 2 项：数字员工。行为照 Multica agents / agents-create，身份照 ADR-0006。

数字员工 = ``users`` 里 ``kind='ai'`` 的一行（不可登录、归属节点 = 创建者的归属节点，节点上是独立的
Linux 用户和工位）+ ``team_employees`` 档案。``id`` 就是它的 ``users.id``。

- ``GET    /team/v1/spaces/{id}/employees?include_archived=``  我看得见的数字员工
- ``POST   /team/v1/spaces/{id}/employees``                    新建（任何成员）
- ``POST   /team/v1/spaces/{id}/employees/draft``              AI 多轮起草 ``{message, engine, model, session_id?, draft?}``：
  一句话开头、之后每句都带着当前表单草稿；用表单里选的模型跑（``team_draft``）；回 ``{session_id, reply, patch, messages}``
- ``GET    /team/v1/spaces/{id}/employees/draft-sessions``     我没建完的起草（新的在前）
- ``GET|DELETE /team/v1/employee-draft-sessions/{id}``         接着起草 ``{engine, messages, draft}`` / 丢弃
- ``PUT    /team/v1/employee-draft-sessions/{id}/draft``       自动保存表单里的整份草稿 ``{draft}``
- ``GET    /team/v1/spaces/{id}/models?engine=&employee_id=``  可选模型（Server 模型目录，按模型分组）
- ``GET    /team/v1/employees/{id}``                           详情
- ``PATCH  /team/v1/employees/{id}``                           改配置（所有者 / 空间 owner/admin；Access 只有所有者）
- ``POST   /team/v1/employees/{id}/archive`` | ``/restore``     归档 / 恢复
- ``GET    /team/v1/employees/{id}/disk-usage``                节点上它的个人目录占多少字节 ``{bytes}``（节点连不上为 null）
- ``DELETE /team/v1/employees/{id}``                           删除：清掉节点上的 Linux 用户和个人目录，不可恢复
- ``POST   /team/v1/employees/{id}/transfer``                  转交所有者 ``{owner_id}``（ADR-0006）
- ``POST   /team/v1/employees/{id}/copy``                      复制 ``{name?, with_skills?}``
- ``GET|PUT /team/v1/employees/{id}/env``                      环境变量（所有者 / 空间 owner/admin）
- ``GET|POST /team/v1/employees/{id}/ssh-hosts``、``POST .../ssh-hosts/test``、
  ``PUT|DELETE .../ssh-hosts/{host_id}``                       它自己 ``~/.ssh/`` 下的主机（所有者 / 空间 owner/admin）
- ``POST   /team/v1/employees/{id}/workspace-access``          打开它的工位 ``{run_id?}``（所有者 / 空间 owner/admin，
  ADR-0028）：回它归属节点的地址、一张只够文件和终端的短票、工作目录清单（还在的目录 + 能连的 SSH 项目）、
  它登记的 SSH 主机，带 ``run_id`` 时多回 ``focus`` 指到那次运行的目录
- ``POST   /team/v1/employees/{id}/workspace-events``          在工位里进了目录 / 开了终端
  ``{action: dir|terminal, workspace | ssh: {host, dir}}``，记进改动记录（同上权限）
"""

from __future__ import annotations

import json
import logging
import re
import secrets
import sys
import threading
import time
from datetime import timedelta
from typing import Any

from fastapi import APIRouter, Body, Depends, Header, Query, Request
from sqlalchemy import select, update
from sqlalchemy.orm import Session, load_only

from awb_common import json_codec
from awb_common.avatar import AvatarInvalid, AvatarTooLarge, check_avatar_value
from awb_common.credentials import hash_password
from awb_common.employee_draft import MAX_DRAFT_PROMPT_CHARS
from awb_common.store.types import is_team_chat_workspace
from awb_cp import avatar_store, models as cm
from awb_cp.control_store import iso_utc, new_id as cp_new_id
from awb_cp.team import models as tm, project_access as project_access
from awb_cp.team import revisions
from awb_cp.team.core import (
    ordered_runs,
    after_commit,
    iso_after,
    parse_iso,
    ACTOR_EMPLOYEE,
    authenticate_node,
    ACTOR_MEMBER,
    ACTOR_SYSTEM,
    USER_KIND_AI,
    USER_KIND_HUMAN,
    TeamConflict,
    TeamContext,
    TeamError,
    TeamForbidden,
    TeamNotFound,
    can_invoke_employee,
    can_manage_employee,
    can_view_employee,
    ROLE_ADMIN,
    ROLE_OWNER,
    display_name,
    iso,
    member_role,
    new_id,
    ok,
    publish,
    record_activity,
    require_member,
    space_member_ids,
    user_dependency,
    wake_job,
)
from awb_cp.team.mcp import NAME_RE, own_servers

log = logging.getLogger("awb.cp.team.employees")

ENGINES = ("claude", "codex")
ACCESS_LEVELS = ("private", "members", "space")
MAX_NAME = 128
MAX_DESCRIPTION = 255
MAX_INSTRUCTIONS = 32_000
MAX_STARTERS = 3
MAX_STARTER_LABEL = 80
MAX_STARTER_PROMPT = 4000
MIN_CONCURRENT, MAX_CONCURRENT, DEFAULT_CONCURRENT = 1, 50, 6
MAX_DRAFT_INPUT = 2000
ENV_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
#: 运行环境和平台凭证相关的变量不许覆盖（照 Multica 不让覆盖 PATH / HOME / MULTICA_*）：
#: 引擎凭证走 env，放开 ANTHROPIC_BASE_URL 之类就等于把平台 token 送到别处
RESERVED_ENV = frozenset({"PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "PWD", "LD_PRELOAD", "LD_LIBRARY_PATH"})
RESERVED_ENV_PREFIXES = ("AWB_", "KWORK_", "ANTHROPIC_", "CLAUDE_", "OPENAI_", "CODEX_")
SSH_FIELDS = ("id", "new_id", "host", "port", "user", "auth", "secret")


# ---------------------------------------------------------------------------
# 校验
# ---------------------------------------------------------------------------


def _text(raw: Any, field: str, limit: int | None = None, *, required: bool = False) -> str:
    if raw is None:
        raw = ""
    if not isinstance(raw, str):
        raise TeamError(f"{field} must be a string", "team_employee_invalid")
    value = raw.strip()
    if required and not value:
        raise TeamError(f"{field} is required", "team_employee_invalid")
    if limit is not None and len(value) > limit:
        raise TeamError(f"{field} must be {limit} characters or fewer", "team_employee_invalid")
    return value


def _avatar(raw: Any) -> str:
    """员工头像：表情 / 文字 / ``preset:`` 预设原样存；图片 data URL 按统一规则校验格式和大小。"""
    try:
        return check_avatar_value(_text(raw, "avatar"))
    except AvatarTooLarge as error:
        raise TeamError(str(error), "team_avatar_too_large") from error
    except AvatarInvalid as error:
        raise TeamError(str(error), "team_avatar_invalid") from error


def _engine(raw: Any) -> str:
    engine = str(raw or "").strip()
    if engine not in ENGINES:
        raise TeamError("engine must be claude or codex", "team_employee_engine_invalid")
    return engine


def _starters(raw: Any) -> list[dict[str, str]]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise TeamError("starters must be a list", "team_employee_invalid")
    if len(raw) > MAX_STARTERS:
        raise TeamError(f"starters must contain at most {MAX_STARTERS} items", "team_employee_invalid")
    out = []
    for i, item in enumerate(raw):
        item = item if isinstance(item, dict) else {}
        out.append({
            "label": _text(item.get("label"), f"starters[{i}].label", MAX_STARTER_LABEL, required=True),
            "prompt": _text(item.get("prompt"), f"starters[{i}].prompt", MAX_STARTER_PROMPT, required=True),
        })
    return out


def _access(raw: Any) -> str:
    if raw not in ACCESS_LEVELS:
        raise TeamError("access must be private, members or space", "team_employee_access_invalid")
    return str(raw)


def _access_members(session: Session, space_id: str, raw: Any) -> list[str]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise TeamError("access_members must be a list", "team_employee_access_invalid")
    out: list[str] = []
    for user_id in raw:
        user_id = str(user_id or "")
        if user_id in out:
            continue
        user = session.get(cm.User, user_id)
        if user is None or user.kind != USER_KIND_HUMAN or member_role(session, space_id, user_id) is None:
            raise TeamError(f"not a member of this team space: {user_id}", "team_employee_access_invalid")
        out.append(user_id)
    return out


def _concurrency(raw: Any) -> int:
    if raw is None:
        return DEFAULT_CONCURRENT
    if isinstance(raw, bool) or not isinstance(raw, int) or not MIN_CONCURRENT <= raw <= MAX_CONCURRENT:
        raise TeamError(f"max_concurrent must be between {MIN_CONCURRENT} and {MAX_CONCURRENT}", "team_employee_invalid")
    return raw


def _env(raw: Any) -> dict[str, str]:
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise TeamError("env must be an object", "team_employee_env_invalid")
    out: dict[str, str] = {}
    for key, value in raw.items():
        if not ENV_NAME_RE.match(str(key)):
            raise TeamError(f"invalid environment variable name: {key}", "team_employee_env_invalid")
        if key in RESERVED_ENV or str(key).startswith(RESERVED_ENV_PREFIXES):
            raise TeamError(f"environment variable cannot be overridden: {key}", "team_employee_env_reserved")
        if not isinstance(value, str):
            raise TeamError(f"environment variable {key} must be a string", "team_employee_env_invalid")
        out[str(key)] = value
    return out


def _mcp(raw: Any) -> dict[str, Any]:
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise TeamError("mcp_config must be an object", "team_employee_invalid")
    if any(not NAME_RE.match(name) for name in own_servers(raw)):  # 和 MCP 库条目同一条名字规则
        raise TeamError("MCP server names may only contain letters, digits, hyphens, and underscores "
                        "(at most 128 characters)", "team_employee_invalid")
    return raw


def _bool(raw: Any, field: str) -> bool:
    if not isinstance(raw, bool):
        raise TeamError(f"{field} must be a boolean", "team_employee_invalid")
    return raw


def _skill_ids(session: Session, space_id: str, raw: Any) -> list[str]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise TeamError("skill_ids must be a list", "team_employee_invalid")
    ids = list(dict.fromkeys(str(s) for s in raw))
    found = set(session.scalars(select(tm.TeamSkill.id).where(tm.TeamSkill.space_id == space_id,
                                                              tm.TeamSkill.id.in_(ids))))
    if missing := [s for s in ids if s not in found]:
        raise TeamError(f"skill not found: {missing[0]}", "team_skill_not_found")
    return ids


def _check_name_free(session: Session, space_id: str, name: str, exclude: str | None = None) -> None:
    # 照 Multica：空间内唯一，已归档的也占着名字；删掉的让出来
    # ponytail: 库里没有唯一约束，并发同名建会都成功；要严格就给 team_employees 加 (space_id, name) 唯一索引
    row = session.scalar(select(tm.TeamEmployee.user_id).where(tm.TeamEmployee.space_id == space_id,
                                                              tm.TeamEmployee.name == name,
                                                              tm.TeamEmployee.deleted_at.is_(None)))
    if row is not None and row != exclude:
        raise TeamConflict(f"a digital employee named {name!r} already exists in this team space",
                           "team_employee_name_taken")


# ---------------------------------------------------------------------------
# 视图
# ---------------------------------------------------------------------------


def _skills_by_employee(session: Session, employee_ids: list[str]) -> dict[str, list[dict[str, Any]]]:
    out: dict[str, list[dict[str, Any]]] = {}
    if not employee_ids:
        return out
    rows = session.execute(
        select(tm.TeamEmployeeSkill, tm.TeamSkill)
        .join(tm.TeamSkill, tm.TeamSkill.id == tm.TeamEmployeeSkill.skill_id)
        .where(tm.TeamEmployeeSkill.employee_id.in_(employee_ids))
        .order_by(tm.TeamSkill.name)
    ).all()
    for link, skill in rows:
        out.setdefault(link.employee_id, []).append(
            {"id": skill.id, "name": skill.name, "description": skill.description, "enabled": bool(link.enabled)}
        )
    return out


def employee_view(
    session: Session,
    row: tm.TeamEmployee,
    viewer_id: str | None = None,
    skills: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """``viewer_id`` 为空时是广播版：MCP 配置一律脱敏、不带按人的权限标记。环境变量从不出现，只给个数。"""
    user = session.get(cm.User, row.user_id)
    secrets_ok = viewer_id is not None and can_manage_employee(session, row, viewer_id)
    mcp = row.mcp_config_json or {}
    view: dict[str, Any] = {
        "id": row.user_id,
        "space_id": row.space_id,
        "username": user.username if user else "",
        "number": int(row.number),
        "owner_id": row.owner_id,
        "owner_name": display_name(session, row.owner_id),
        "name": row.name,
        "avatar": row.avatar,
        "description": row.description,
        "instructions": row.instructions,
        "starters": list(row.starters_json or []),
        "engine": row.engine,
        "model": row.model,
        "effort": row.effort,
        "access": row.access,
        "access_members": list(row.access_members_json or []),
        "memory_enabled": bool(row.memory_enabled),
        "ssh_enabled": bool(row.ssh_enabled),
        "docs_enabled": bool(row.docs_enabled),
        "host_enabled": bool(row.host_enabled),
        "max_concurrent": int(row.max_concurrent),
        "allow_manage_employees": bool(row.allow_manage_employees),
        "system_key": row.system_key,
        "custom_env_count": len(row.custom_env_json or {}),
        "mcp_config": mcp if secrets_ok else None,
        "mcp_config_redacted": bool(mcp) and not secrets_ok,
        "skills": skills if skills is not None else _skills_by_employee(session, [row.user_id]).get(row.user_id, []),
        "archived_at": row.archived_at,
        "archived_by": row.archived_by,
        "created_at": row.created_at,
        "updated_at": row.updated_at,
        "deleted_at": row.deleted_at,
    }
    if viewer_id is not None:
        view["can_manage"] = secrets_ok
        view["can_invoke"] = can_invoke_employee(session, row, actor_type=ACTOR_MEMBER, actor_id=viewer_id)
        view["is_owner"] = row.owner_id == viewer_id
        view["is_space_admin"] = member_role(session, row.space_id, viewer_id) in (ROLE_OWNER, ROLE_ADMIN)
    return view


def _publish(session: Session, event_type: str, row: tm.TeamEmployee, actor_id: str,
             actor_type: str = ACTOR_MEMBER) -> None:
    viewers = space_member_ids(session, row.space_id)
    payload = {"employee": employee_view(session, row)}
    for viewer in viewers:
        if can_view_employee(session, row, viewer):
            publish(session, event_type, payload, space_id=row.space_id, user_id=viewer,
                    actor_type=actor_type, actor_id=actor_id)


# ---------------------------------------------------------------------------
# 读取与权限
# ---------------------------------------------------------------------------


def _visible(session: Session, employee_id: str, user_id: str) -> tm.TeamEmployee:
    """空间外的人 404；空间成员看不见的私有员工 403（Multica GetAgent 的 canAccessPrivateAgent）。"""
    row = session.get(tm.TeamEmployee, employee_id)
    if row is None or row.deleted_at:
        raise TeamNotFound("digital employee not found", "team_employee_not_found")
    require_member(session, row.space_id, user_id)
    if not can_view_employee(session, row, user_id):
        raise TeamForbidden("you do not have access to this digital employee", "team_employee_access_forbidden")
    return row


def _managed(session: Session, employee_id: str, user_id: str) -> tm.TeamEmployee:
    row = _visible(session, employee_id, user_id)
    if not can_manage_employee(session, row, user_id):
        raise TeamForbidden("only the employee owner or a team space owner/admin can manage this employee",
                            "team_employee_manage_forbidden")
    return row


# ---------------------------------------------------------------------------
# AI 用户、节点
# ---------------------------------------------------------------------------


def _home_node(session: Session, user_id: str) -> str:
    row = session.get(cm.UserNodeAssignment, user_id)
    if row is None:
        raise TeamError("your account has no home execution node", "team_no_home_node")
    return row.node_id


def _new_ai_user(session: Session, *, name: str, node_id: str) -> cm.User:
    """和真人账号一样的 users 行 + 节点归属，只是 kind='ai'、密码随机且不可知（登录本就拒绝 ai）。"""
    now = iso_utc()
    slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:20].strip("-") or "ai"
    user = cm.User(
        id=cp_new_id("user_"), username=f"emp-{slug}-{secrets.token_hex(3)}", display_name=name,
        password_hash=hash_password(secrets.token_urlsafe(32)), active=True, lifecycle="active",
        kind=USER_KIND_AI, created_at=now, updated_at=now,
    )
    session.add(user)
    session.flush()
    session.add(cm.UserNodeAssignment(user_id=user.id, node_id=node_id, revision=1, assigned_at=now, updated_at=now))
    return user


def _push_projections(ctx: TeamContext, user_ids: list[str]) -> list[str]:
    """把投影推给归属节点（节点据此建 / 停 Linux 用户）。推不到只告警，心跳会对账补上。"""
    warnings: list[str] = []
    for user_id in user_ids:
        user, assignment = ctx.store.get_user(user_id), ctx.store.get_user_assignment(user_id)
        if ctx.push_projection is None or user is None or assignment is None:
            continue
        try:
            result = ctx.push_projection(str(assignment["node_id"]), user)
        except Exception as error:  # noqa: BLE001 - 推送失败不能让写入失败
            result = {"ok": False, "error": str(error)}
        if isinstance(result, dict) and result.get("ok") is False:
            log.warning("projection push for employee %s failed: %s", user_id, result.get("error"))
            warnings.append("node_projection_pending")
    return warnings


def push_after_commit(ctx: TeamContext, session: Session, user_ids: list[str]) -> None:
    """总线订阅者在别人的事务里，提交后再推投影。"""
    after_commit(session, lambda: _push_projections(ctx, user_ids))


def in_background(fn: Any, *args: Any) -> None:
    """测试里替换成同步调用。"""
    threading.Thread(target=fn, args=args, name="team-purge-ai-users", daemon=True).start()


def purge_ai_users(ctx: TeamContext, user_ids: list[str]) -> None:
    """空间删除后的 AI 账号：节点删 Linux 用户和个人目录，成功了再删控制面账号（同管理端删遗留账号的顺序）。"""
    for user_id in user_ids:
        try:
            assignment = ctx.store.get_user_assignment(user_id)
            if assignment is not None:
                ctx.node_call(str(assignment["node_id"]), "user_delete", {"user_id": user_id}, timeout=600)
            ctx.service.delete_operator(user_id)
        except Exception:  # noqa: BLE001 - 清不掉的留在管理端「遗留员工」里
            log.warning("cleanup of digital employee %s after space deletion failed", user_id, exc_info=True)


def _node(ctx: TeamContext, user_id: str, method: str, params: dict[str, Any], timeout: float = 30) -> Any:
    """以 ``user_id`` 的身份调它归属节点上的 team_* 管理操作。不要在开着的事务里调。"""
    assignment = ctx.store.get_user_assignment(user_id)
    if assignment is None:
        raise TeamError("no home execution node", "team_no_home_node")
    try:
        return ctx.node_call(str(assignment["node_id"]), method, {**params, "user_id": user_id}, timeout=timeout)
    except TeamError:
        raise
    except Exception as error:  # noqa: BLE001 - 节点错误转成可读的 4xx/5xx
        raise TeamError(str(error) or "execution node call failed", "team_node_error", status=502) from error


def ssh_host_call(ctx: TeamContext, employee_id: str, method: str, params: dict[str, Any]) -> Any:
    """跨项服务：以员工身份管它 ``~/.ssh`` 下的主机清单（``team_ssh_host_*``）。权限由调用方判；
    添加 / 修改 / 测试会实际连一次，最长几十秒，不要在开着的事务里调。"""
    return _node(ctx, employee_id, method, {k: v for k, v in params.items() if k in SSH_FIELDS}, timeout=90)


def read_solo_ssh_host(ctx: TeamContext, user_id: str, source_host_id: Any) -> dict[str, Any]:
    """读取登录者自己的 Solo 配置，仅在控制面内传递登录信息。"""
    if not isinstance(source_host_id, str) or not re.fullmatch(r"[^\s*?!\x00]{1,64}", source_host_id):
        raise TeamError("invalid Solo SSH host id", "team_invalid")
    host = _node(ctx, user_id, "team_solo_ssh_host_read", {"id": source_host_id})
    if not host or not host.get("secret"):
        raise TeamNotFound("Solo SSH host or its login information is missing", "team_solo_ssh_host_not_found")
    return {key: host[key] for key in ("id", "host", "port", "user", "auth", "secret")}


# ---------------------------------------------------------------------------
# 工位（ADR-0028）
# ---------------------------------------------------------------------------

#: 同一个人一小时内反复打开（含票到期续签）只在历史里记一条；进同一个目录、在同一个目录开终端也一样
WORKSPACE_OPEN_DEDUP_SECONDS = 3600
#: 节点回收工位的默认口径（``awb_node/team/gc.py`` ``DEFAULT_TTL``）：任务 / 目标关闭、对话归档后 24 小时
WORKSPACE_GC_TTL_SECONDS = 24 * 3600
#: 每个员工都有、团队运行从不往里写的默认工作区，清单里不列
DEFAULT_WORKSPACE = "default"
WORKSPACE_EVENTS = {"dir": "workspace_dir", "terminal": "workspace_terminal"}
_ACTIVE_RUN = ("dispatched", "running")


def _cleanup_at(updated_at: str | None) -> str | None:
    at = parse_iso(updated_at)
    return iso(at + timedelta(seconds=WORKSPACE_GC_TTL_SECONDS)) if at else None


def _run_subject(session: Session, run: tm.TeamRun) -> tuple[str, str, str | None, str | None]:
    """(kind, title, identifier, cleanup_at)：cleanup_at 是节点预计回收这个目录的时间，不会回收的为 None。"""
    from awb_cp.team.goals import CLOSED as GOAL_CLOSED
    from awb_cp.team.issues import identifier
    from awb_cp.team.statuses import effective_status

    if run.issue_id and (issue := session.get(tm.TeamIssue, run.issue_id)) is not None:
        closed = effective_status(session, issue.space_id, issue.status) in ("done", "cancelled")
        return "issue", issue.title, identifier(session, issue), _cleanup_at(issue.updated_at) if closed else None
    if run.goal_id and (goal := session.get(tm.TeamGoal, run.goal_id)) is not None:
        return "goal", goal.title, None, _cleanup_at(goal.updated_at) if goal.status in GOAL_CLOSED else None
    return "other", "", None, None


def _under(path: str, root: str) -> str | None:
    """``path`` 在 ``root`` 下时回相对路径（根本身回 ''），否则 None。"""
    root = root.rstrip("/")
    if path == root:
        return ""
    return path[len(root) + 1:] if path.startswith(root + "/") else None


def _entry(name: str, **kw: Any) -> dict[str, Any]:
    return {"name": name, "kind": "other", "title": "", "identifier": None, "running": False, "last_run_at": None,
            "cleanup_at": None, "ssh": None, "scratch": True, **kw}


def _svn_copy(session: Session, row: tm.TeamEmployee, resource: tm.TeamProjectResource) -> str:
    """SVN 资源：员工在远程机上那份工作副本的路径，取最近一次运行报上来的（还没跑过就没有）。"""
    if resource.kind != "svn":
        return ""
    for run in ordered_runs(session, select(tm.TeamRun.id).where(
            tm.TeamRun.lock_key == f"svn:{row.user_id}:{resource.id}", tm.TeamRun.completed_at.is_not(None))
            .order_by(tm.TeamRun.completed_at.desc()).limit(20)):
        path = str(((run.context_json or {}).get("svn") or {}).get("path") or "")
        if path.startswith("/"):
            return path
    return ""


def workspace_entries(session: Session, row: tm.TeamEmployee, node_rows: list[dict[str, Any]],
                      ssh_host_ids: set[str], focus_run_id: str | None, principals: project_access.Principals = None,
                      blocked: frozenset[str] = frozenset(),
                      ) -> tuple[list[dict[str, Any]], dict[str, str] | None]:
    """员工手里的工作目录 → 人看得懂的清单。

    节点上还在的目录：挂项目的叫项目名，其余按最近一次在里面跑的任务 / 对话 / 目标起名；
    老的 SSH 资源只要员工登记了那台主机就列（远程目录本来就在），SVN 项目在员工跑过、知道它那份工作副本在哪之后列；
    Server 侧还没有临时目录的 ``scratch=False``。
    """
    from awb_cp.team.projects import resource_workspace

    rows = [r for r in node_rows if r.get("exists") and r.get("name") and r.get("path")
            and r["name"] not in blocked and not is_team_chat_workspace(r["name"])]
    entries = {str(r["name"]): _entry(str(r["name"])) for r in rows}
    for resource, project in session.execute(
            select(tm.TeamProjectResource, tm.TeamProject)
            .join(tm.TeamProject, tm.TeamProject.id == tm.TeamProjectResource.project_id)
            .where(tm.TeamProjectResource.space_id == row.space_id, project_access.predicate(principals))).all():
        original_name = resource_workspace(resource)
        name = project_access.public_workspace_name(original_name, blocked)
        ref = dict(resource.ref_json or {})
        host = str(ref.get("host_id") or "")
        if resource.kind == "ssh" and host not in ssh_host_ids:
            continue  # 项目上存凭证的 SSH 机器只在运行里给（ADR-0045），工位里够不着
        remote_dir = str(ref.get("dir") or "") if resource.kind == "ssh" else _svn_copy(session, row, resource)
        entry = entries.get(name)
        if entry is None:
            if not remote_dir or host not in ssh_host_ids:
                continue
            entry = entries[name] = _entry(name, scratch=False)
        entry.update(kind="project", title=project.title)
        if remote_dir and host in ssh_host_ids:
            entry["ssh"] = {"host": host, "dir": remote_dir}
    focus = None
    runs = session.scalars(
        select(tm.TeamRun)
        .options(load_only(tm.TeamRun.id, tm.TeamRun.work_dir, tm.TeamRun.status, tm.TeamRun.started_at,
                           tm.TeamRun.created_at, tm.TeamRun.issue_id, tm.TeamRun.chat_id, tm.TeamRun.goal_id))
        .where(tm.TeamRun.employee_id == row.user_id, tm.TeamRun.work_dir.is_not(None), tm.TeamRun.chat_id.is_(None))
        .order_by(tm.TeamRun.created_at.desc(), tm.TeamRun.id.desc()).limit(1000)
    )
    for run in runs:
        for r in rows:
            rel = _under(str(run.work_dir), str(r["path"]))
            if rel is None:
                continue
            entry = entries[str(r["name"])]
            if run.status in _ACTIVE_RUN:
                entry["running"] = True
            if entry["last_run_at"] is None:
                entry["last_run_at"] = run.started_at or run.created_at
                if entry["kind"] == "other":
                    entry["kind"], entry["title"], entry["identifier"], entry["cleanup_at"] = _run_subject(session, run)
            if run.id == focus_run_id:
                focus = {"workspace": entry["name"], "path": rel}
            break
    items = [e for e in entries.values() if not (e["kind"] == "other" and e["name"] == DEFAULT_WORKSPACE)]
    for e in items:
        if e["running"]:
            e["cleanup_at"] = None
    # 运行中的在前，其余按最近运行新→旧，没跑过的按名字垫底
    ordered = ([e for e in items if e["running"]]
               + sorted([e for e in items if not e["running"] and e["last_run_at"]],
                        key=lambda e: e["last_run_at"], reverse=True)
               + sorted([e for e in items if not e["running"] and not e["last_run_at"]], key=lambda e: e["name"]))
    return ordered, focus


def _recently_recorded(session: Session, row: tm.TeamEmployee, actor_id: str, action: str,
                       new: dict[str, Any] | None) -> bool:
    recent = session.scalars(select(tm.TeamEmployeeRevision).where(
        tm.TeamEmployeeRevision.employee_id == row.user_id,
        tm.TeamEmployeeRevision.action == action,
        tm.TeamEmployeeRevision.actor_id == actor_id,
        tm.TeamEmployeeRevision.created_at >= iso_after(-WORKSPACE_OPEN_DEDUP_SECONDS)))
    where = None if new is None else {k: v for k, v in new.items() if k != "title"}
    return any(where is None or {k: v for k, v in dict(r.new_json or {}).items() if k != "title"} == where
               for r in recent)


def record_workspace_open(session: Session, row: tm.TeamEmployee, actor_id: str) -> None:
    if not _recently_recorded(session, row, actor_id, "workspace_open", None):
        revisions._add(session, row, actor_type=ACTOR_MEMBER, actor_id=actor_id, run_id=None,  # noqa: SLF001
                       action="workspace_open", field="workspace", old=None, new=None)


def record_workspace_event(session: Session, row: tm.TeamEmployee, actor_id: str, body: dict[str, Any]) -> None:
    """桌面在「工位」里进了一个目录 / 开了终端时报上来：谁、哪个目录（SSH 的是主机:目录）。

    写文件是桌面直连节点，控制面看不到，不记。
    """
    action = WORKSPACE_EVENTS.get(str(body.get("action") or ""))
    if action is None:
        raise TeamError("action must be dir or terminal", "team_invalid")
    workspace, ssh = body.get("workspace"), body.get("ssh")
    if isinstance(ssh, dict) and isinstance(ssh.get("host"), str) and isinstance(ssh.get("dir"), str) \
            and ssh["host"] and ssh["dir"].startswith("/") and workspace is None:
        new: dict[str, Any] = {"host": ssh["host"], "dir": ssh["dir"]}
    elif isinstance(workspace, str) and workspace and "/" not in workspace and ssh is None:
        new = {"workspace": workspace}
    else:
        raise TeamError("either workspace or ssh {host, dir} is required", "team_invalid")
    if not _recently_recorded(session, row, actor_id, action, new):
        revisions._add(session, row, actor_type=ACTOR_MEMBER, actor_id=actor_id, run_id=None,  # noqa: SLF001
                       action=action, field="workspace", old=None, new=new)


def _managed_workspace(session: Session, employee_id: str, actor_id: str) -> tm.TeamEmployee:
    """工位票有整个数字员工目录的权限，按工位里已有和即将写入的项目判断。"""
    employee = _managed(session, employee_id, actor_id)
    actor = session.get(cm.User, actor_id)
    if actor is None or not actor.active:
        raise TeamForbidden("workspace access was withdrawn", "team_employee_workspace_forbidden")
    hidden = project_access.hidden_projects(session, employee.space_id, project_access.member(actor_id))
    if hidden:
        runs = session.scalars(select(tm.TeamRun).where(tm.TeamRun.employee_id == employee_id))
        if any(not hidden.isdisjoint(project_access.run_projects(session, run)) for run in runs):
            raise TeamForbidden("you do not have access to this workspace", "team_employee_workspace_forbidden")
    return employee


def issue_workspace_access(ctx: TeamContext, employee_id: str, actor_id: str) -> dict[str, Any]:
    """给管理者签一张只够这个数字员工工位文件和终端的票（节点只在文件 / 终端接口上认它）。"""
    user, assignment = ctx.store.get_user(employee_id), ctx.store.get_user_assignment(employee_id)
    if user is None or assignment is None:
        raise TeamError("no home execution node", "team_no_home_node")
    node = ctx.store.get_node(str(assignment["node_id"]))
    if node is None or not node.get("public_url"):
        raise TeamError("the employee's execution node is unavailable", "team_node_error", status=502)
    token, expires_at = ctx.signer.issue_workspace_token(
        user_id=employee_id, actor_id=actor_id, node_id=str(node["id"]),
        ttl_seconds=int(ctx.service.node_access_ttl_seconds),
        assignment_revision=int(assignment["revision"]),
        session_epoch=int(user.get("session_epoch") or 1),
    )
    return {"node": {"id": node["id"], "url": node["public_url"]}, "token": token,
            "expires_at": ctx.service._timestamp(expires_at)}  # noqa: SLF001


# ---------------------------------------------------------------------------
# 写入
# ---------------------------------------------------------------------------


def _delete(ctx: TeamContext, session: Session, row: tm.TeamEmployee, actor_id: str,
            actor_type: str = ACTOR_MEMBER) -> None:
    """节点已清完之后：打删除标记，没做完的任务清空负责人、它负责的自动化暂停、它当负责人的项目清空负责人、
    移出小队，AI 用户停用并摘掉节点归属（心跳就不会再把它投影回节点）。评论、运行、用量里的历史照旧按 AI 用户的名字显示。"""
    from awb_cp.team.projects import project_view
    from awb_cp.team.statuses import effective_status

    now = iso()
    row.deleted_at = row.updated_at = now
    issues_svc = ctx.services.get("issues")
    for issue in session.scalars(select(tm.TeamIssue).where(tm.TeamIssue.assignee_type == ACTOR_EMPLOYEE,
                                                            tm.TeamIssue.assignee_id == row.user_id)):
        if effective_status(session, issue.space_id, issue.status) in ("done", "cancelled"):
            continue
        prev = {"assignee_type": issue.assignee_type, "assignee_id": issue.assignee_id}
        issue.assignee_type = issue.assignee_id = None
        issue.revision = int(issue.revision) + 1
        issue.updated_at = now
        if issues_svc is not None:
            publish(session, "issue:updated", {"issue": issues_svc.issue_view(session, issue),
                                               "issue_revision": int(issue.revision),
                                               "changes": ["assignee_id", "assignee_type"], "prev": prev},
                    space_id=issue.space_id, actor_type=actor_type, actor_id=actor_id)
    for autopilot in session.scalars(select(tm.TeamAutopilot).where(
            tm.TeamAutopilot.assignee_type == ACTOR_EMPLOYEE, tm.TeamAutopilot.assignee_id == row.user_id,
            tm.TeamAutopilot.status == "active")):
        autopilot.status, autopilot.updated_at = "paused", now
        publish(session, "autopilot:updated", {"autopilot_id": autopilot.id}, space_id=autopilot.space_id,
                actor_type=actor_type, actor_id=actor_id)
    for project in session.scalars(select(tm.TeamProject).where(
            tm.TeamProject.lead_type == ACTOR_EMPLOYEE, tm.TeamProject.lead_id == row.user_id)):
        project.lead_type = project.lead_id = None
        project.updated_at = now
        publish(session, "project:updated", {"project": project_view(session, project)}, space_id=project.space_id,
                actor_type=actor_type, actor_id=actor_id)
    for member in session.scalars(select(tm.TeamSquadMember).where(
            tm.TeamSquadMember.member_type == ACTOR_EMPLOYEE, tm.TeamSquadMember.member_id == row.user_id)):
        squad = session.get(tm.TeamSquad, member.squad_id)
        if squad is not None and squad.leader_id == row.user_id:
            continue  # 已归档小队的队长：留着给历史显示
        session.delete(member)
    ai_user = session.get(cm.User, row.user_id)
    if ai_user is not None and ai_user.kind == USER_KIND_AI:
        ai_user.active, ai_user.lifecycle, ai_user.updated_at = False, "archived", iso_utc()
    assignment = session.get(cm.UserNodeAssignment, row.user_id)
    if assignment is not None:
        session.delete(assignment)
    publish(session, "employee:deleted", {"employee_id": row.user_id}, space_id=row.space_id,
            actor_type=actor_type, actor_id=actor_id)


def _create(
    ctx: TeamContext, session: Session, *, space_id: str, owner_id: str, fields: dict[str, Any],
    skill_ids: list[str],
) -> tm.TeamEmployee:
    _check_name_free(session, space_id, fields["name"])
    user = _new_ai_user(session, name=fields["name"], node_id=_home_node(session, owner_id))
    now = iso()
    session.execute(update(tm.TeamSpace).where(tm.TeamSpace.id == space_id)
                    .values(employee_counter=tm.TeamSpace.employee_counter + 1))
    number = int(session.scalar(select(tm.TeamSpace.employee_counter).where(tm.TeamSpace.id == space_id)))
    row = tm.TeamEmployee(user_id=user.id, space_id=space_id, owner_id=owner_id, number=number, created_at=now,
                          updated_at=now, **fields)
    session.add(row)
    for skill_id in skill_ids:
        session.add(tm.TeamEmployeeSkill(employee_id=user.id, skill_id=skill_id, enabled=True, created_at=now))
    session.flush()
    session.expire(row, ["avatar"])  # 复制来的是 ``avatar:<sha>`` 引用：重读一次，往外给的才是图
    _publish(session, "employee:created", row, owner_id)
    return row


def create_from_body(ctx: TeamContext, session: Session, *, space_id: str, owner_id: str, body: dict[str, Any]
                     ) -> tm.TeamEmployee:
    """跨项服务：按新建接口的 body 校验并建数字员工，``owner_id`` 是所有者（也决定落哪个节点）。权限由调用方判。"""
    access = _access(body.get("access", "private"))
    fields = {
        "name": _text(body.get("name"), "name", MAX_NAME, required=True),
        "avatar": _avatar(body.get("avatar")),
        "description": _text(body.get("description"), "description", MAX_DESCRIPTION),
        "instructions": _text(body.get("instructions"), "instructions", MAX_INSTRUCTIONS),
        "starters_json": _starters(body.get("starters")),
        "engine": _engine(body.get("engine")),
        "model": _text(body.get("model"), "model", 256, required=True),
        "effort": _text(body.get("effort"), "effort", 32),
        "access": access,
        "access_members_json": (_access_members(session, space_id, body.get("access_members"))
                                if access == "members" else []),
        "memory_enabled": _bool(body.get("memory_enabled", True), "memory_enabled"),
        "ssh_enabled": _bool(body.get("ssh_enabled", True), "ssh_enabled"),
        "docs_enabled": _bool(body.get("docs_enabled", True), "docs_enabled"),
        "host_enabled": _bool(body.get("host_enabled", True), "host_enabled"),
        "max_concurrent": _concurrency(body.get("max_concurrent")),
        "custom_env_json": _env(body.get("custom_env")),
        "mcp_config_json": _mcp(body.get("mcp_config")),
    }
    skill_ids = _skill_ids(session, space_id, body.get("skill_ids"))
    _require_model_listed(_model_catalog(ctx, owner_id, fields["engine"]), fields["model"])
    return _create(ctx, session, space_id=space_id, owner_id=owner_id, fields=fields, skill_ids=skill_ids)


def read_env(session: Session, row: tm.TeamEmployee, user_id: str) -> dict[str, str]:
    """跨项服务：读环境变量（留读取记录）。权限由调用方判（_managed / can_manage_employee）。"""
    env = dict(row.custom_env_json or {})
    log.info("employee %s env read by %s", row.user_id, user_id)
    revisions.record_env_read(session, row, actor_type=ACTOR_MEMBER, actor_id=user_id, keys=env)
    return env


def write_env(session: Session, row: tm.TeamEmployee, user_id: str, raw: Any) -> dict[str, str]:
    """跨项服务：整体替换环境变量。权限由调用方判。"""
    env = _env(raw)
    revisions.record(session, row, actor_type=ACTOR_MEMBER, actor_id=user_id,
                     changes={"custom_env": (row.custom_env_json, env)})
    row.custom_env_json, row.updated_at = env, iso()
    record_activity(session, space_id=row.space_id, issue_id=None, actor_type=ACTOR_MEMBER,
                    actor_id=user_id, action="employee_env_updated",
                    details={"employee_id": row.user_id, "keys": sorted(env)})
    _publish(session, "employee:updated", row, user_id)
    return env


def archive_row(ctx: TeamContext, session: Session, row: tm.TeamEmployee, actor_id: str,
                actor_type: str = ACTOR_MEMBER, *, space_deleted: bool = False) -> None:
    """跨项服务：归档（取消它的运行）。已归档的原样返回。
    团队空间的内置助手不能单独归档，只有整个团队空间删了才跟着归档（``space_deleted``）。"""
    if row.archived_at:
        return
    if row.system_key and not space_deleted:
        raise TeamConflict("the built-in team assistant cannot be archived", "team_employee_builtin")
    row.archived_at = row.updated_at = iso()
    row.archived_by = actor_id or None
    _publish(session, "employee:archived", row, actor_id, actor_type)
    ctx.bus.emit(session, "employee.archived", employee=row, actor_id=actor_id, actor_type=actor_type)


def restore_row(session: Session, row: tm.TeamEmployee, actor_id: str, actor_type: str = ACTOR_MEMBER) -> None:
    """跨项服务：恢复归档。没归档的原样返回。"""
    if not row.archived_at:
        return
    row.archived_at = row.archived_by = None
    row.updated_at = iso()
    _publish(session, "employee:restored", row, actor_id, actor_type)


def _require_not_leading(session: Session, row: tm.TeamEmployee) -> None:
    """正在带未归档小队的员工不能归档 / 删除：小队没了 leader 就没法转交任务。"""
    if leading := list(session.scalars(select(tm.TeamSquad.name).where(
            tm.TeamSquad.leader_id == row.user_id, tm.TeamSquad.archived_at.is_(None)))):
        raise TeamConflict(f"this digital employee leads squad {', '.join(leading)}; "
                           "change the leader or delete the squad first", "team_employee_leads_squad")


def delete_employee_flow(ctx: TeamContext, employee_id: str, *, actor_type: str, actor_id: str) -> None:
    """删除 = 归档（取消运行）→ 节点删 Linux 用户和个人目录 → 控制面打删除标记、清引用。权限由调用方判。

    节点那步失败就停在「已归档」，磁盘没动，节点恢复后再删一次（同管理端删号的顺序）。
    """
    with ctx.session() as session:
        row = session.get(tm.TeamEmployee, employee_id)
        if row is None or row.deleted_at:
            raise TeamNotFound("digital employee not found", "team_employee_not_found")
        if row.system_key:
            raise TeamConflict("the built-in team assistant cannot be deleted", "team_employee_builtin")
        _require_not_leading(session, row)
        archive_row(ctx, session, row, actor_id, actor_type)
        assignment = session.get(cm.UserNodeAssignment, row.user_id)
        node_id = assignment.node_id if assignment else ""
    if node_id:
        try:
            ctx.node_call(node_id, "user_delete", {"user_id": employee_id}, timeout=600)
        except Exception as error:  # noqa: BLE001 - 节点错误转成可读的 5xx
            raise TeamError(f"could not clean up the execution node, the employee stays archived: {error}",
                            "team_employee_node_cleanup_failed", status=502) from error
    with ctx.session() as session:
        _delete(ctx, session, session.get(tm.TeamEmployee, employee_id), actor_id, actor_type)


def transfer_row(session: Session, row: tm.TeamEmployee, owner_id: str, *, actor_type: str, actor_id: str) -> None:
    """ADR-0006：只改所有者；工位、记忆、额度、GitLab 账号、SSH 主机、Access 名单都不动。权限由调用方判。"""
    target = session.get(cm.User, owner_id) if owner_id else None
    if (target is None or target.kind != USER_KIND_HUMAN or not target.active
            or member_role(session, row.space_id, owner_id) is None):
        raise TeamError("the new owner must be an active member of this team space",
                        "team_employee_owner_invalid")
    if owner_id == row.owner_id:
        return
    previous = row.owner_id
    row.owner_id, row.updated_at = owner_id, iso()
    if not can_view_employee(session, row, previous):
        publish(session, "employee:access_changed", {}, space_id=row.space_id, user_id=previous)
    wake_job(session, "team-runs-access", key=row.space_id)
    revisions.record(session, row, actor_type=actor_type, actor_id=actor_id, changes={"owner": (previous, owner_id)})
    record_activity(session, space_id=row.space_id, issue_id=None, actor_type=actor_type, actor_id=actor_id,
                    action="employee_owner_transferred",
                    details={"employee_id": row.user_id, "from_owner_id": previous, "to_owner_id": owner_id})
    _publish(session, "employee:updated", row, actor_id, actor_type)


#: 副本默认名的后缀，和桌面「复制」预填的 teamEmployees.create.duplicateSuffix 一致
COPY_SUFFIX = "（副本）"


def with_suffix(base: str, suffix: str) -> str:
    """原名加后缀，超长时截原名、保住后缀（照 ``workflows.copy_name``）。"""
    return base[:MAX_NAME - len(suffix)] + suffix


def free_name(session: Session, space_id: str, base: str) -> str:
    """这个空间里还没被占的名字：原名、``原名（副本）``、``原名（副本 2）``…"""
    for i in range(100):
        name = base if i == 0 else with_suffix(base, COPY_SUFFIX if i == 1 else f"（副本 {i}）")
        if session.scalar(select(tm.TeamEmployee.user_id).where(
                tm.TeamEmployee.space_id == space_id, tm.TeamEmployee.name == name,
                tm.TeamEmployee.deleted_at.is_(None))) is None:
            return name
    raise TeamConflict(f"no free name for {base!r} in this team space", "team_employee_name_taken")


def skills_into(session: Session, skill_ids: list[str], space_id: str, creator_id: str) -> list[str]:
    """把别的团队空间的 Skill 接到 ``space_id``：同名的接上目标空间已有的那个，没有就连文件一起复制一份（照模板安装）。"""
    from awb_cp.team import skills

    out: list[str] = []
    for skill_id in skill_ids:
        src = session.get(tm.TeamSkill, skill_id)
        if src is None:
            continue
        if src.space_id == space_id:
            out.append(src.id)
            continue
        same = session.scalar(select(tm.TeamSkill).where(tm.TeamSkill.space_id == space_id,
                                                         tm.TeamSkill.name == src.name))
        if same is None:
            files = {f.path: f.content for f in session.scalars(
                select(tm.TeamSkillFile).where(tm.TeamSkillFile.skill_id == src.id))}
            same = skills.create_skill(session, space_id=space_id, creator_id=creator_id, name=src.name,
                                       description=src.description, content=src.content, files=files,
                                       config=dict(src.config_json or {}))
        out.append(same.id)
    return list(dict.fromkeys(out))


def copy_row(ctx: TeamContext, session: Session, src: tm.TeamEmployee, *, owner_id: str, name: str | None,
             with_skills: bool, space_id: str | None = None) -> tm.TeamEmployee:
    """跨项服务：复制出一个新数字员工，``owner_id`` 是新员工的所有者（也决定它落在哪个节点）。
    ``space_id`` 给了别的团队空间就复制到那里（#4019）：Skill 同名的接上、没有的复制一份；「指定成员」名单只留
    目标空间里也是成员的人；名字撞了加 ``（副本）``。环境变量、MCP 配置、记忆、「允许管理员工」永不复制。权限由调用方判。"""
    target = space_id or src.space_id
    cross = target != src.space_id
    if name is not None:
        name = _text(name, "name", MAX_NAME, required=True)
    else:
        name = free_name(session, target, src.name) if cross else with_suffix(src.name, COPY_SUFFIX)
    skill_ids = []
    if with_skills:
        # 只带启用着的挂载：源员工关掉的技能不会在副本里被重新打开
        skill_ids = list(session.scalars(select(tm.TeamEmployeeSkill.skill_id).where(
            tm.TeamEmployeeSkill.employee_id == src.user_id, tm.TeamEmployeeSkill.enabled.is_(True))))
        if cross:
            skill_ids = skills_into(session, skill_ids, target, owner_id)
    members = list(src.access_members_json or [])
    if cross:
        members = [m for m in members if member_role(session, target, str(m)) is not None]
    fields = {
        # 头像照搬列里的引用，不经对象存储：源员工的头像对象丢了，补回来后副本也跟着好
        "name": name, "avatar": avatar_store.stored(session, src), "description": src.description,
        "instructions": src.instructions, "starters_json": list(src.starters_json or []),
        "engine": src.engine, "model": src.model, "effort": src.effort, "access": src.access,
        "access_members_json": members,
        "memory_enabled": bool(src.memory_enabled), "max_concurrent": int(src.max_concurrent),
        "ssh_enabled": bool(src.ssh_enabled), "docs_enabled": bool(src.docs_enabled),
        "host_enabled": bool(src.host_enabled),
        "custom_env_json": {}, "mcp_config_json": {},
    }
    return _create(ctx, session, space_id=target, owner_id=owner_id, fields=fields, skill_ids=skill_ids)


def _default_model(ctx: TeamContext, user_id: str, engine: str) -> tuple[str, str]:
    """这个人目录里该引擎的默认模型和推荐档（照 Solo：目录默认，没有就第一个）。"""
    catalog = _node(ctx, user_id, "team_models", {"engine": engine}, timeout=30) or {}
    models = catalog.get("models") or []
    pick = next((m for m in models if m["id"] == catalog.get("default_model")), models[0] if models else None)
    if pick is None:
        raise TeamError(f"no {engine} model is available to you", "team_employee_no_model")
    return pick["id"], pick.get("default_effort") or ""


def _model_catalog(ctx: TeamContext, user_id: str, engine: str) -> list[dict[str, Any]]:
    """这个人的目录里该引擎可用的模型（问他的节点）。"""
    return (_node(ctx, user_id, "team_models", {"engine": engine}, timeout=30) or {}).get("models") or []


def _require_model_listed(catalog: list[dict[str, Any]], model: str) -> None:
    """模型必须在目录里，否则 400 team_employee_model_invalid。"""
    if model not in {m["id"] for m in catalog}:
        raise TeamError(f"model is not available to you: {model}", "team_employee_model_invalid")


def _kwork_options(body: dict[str, Any]) -> tuple[str, str, str, str]:
    """启用 Amadeus 的参数：(引擎, 语言, 模型, 思考强度)；模型为空表示取启用人目录里的默认。"""
    from awb_cp.team import kwork

    engine = _engine(body.get("engine"))
    language = body.get("language")
    if language not in kwork.DESCRIPTIONS:
        raise TeamError(f"language must be one of {sorted(kwork.DESCRIPTIONS)}", "team_employee_language_invalid")
    # 模型和思考强度一起给（照模板安装，强度可以是空：有的模型没有档位），或都不给、取启用人目录里的默认
    model = _text(body.get("model"), "model", 256)
    if bool(model) != ("effort" in body):
        raise TeamError("model and effort must be given together", "team_employee_invalid")
    return engine, language, model, _text(body.get("effort"), "effort", 32)


def _create_kwork(ctx: TeamContext, session: Session, space_id: str, owner_id: str, *, engine: str, language: str,
                     model: str, effort: str) -> tuple[tm.TeamEmployee, bool]:
    from awb_cp.team import kwork

    # 同一空间串行建：两个人同时点「启用」不会建出两个
    session.get(tm.TeamSpace, space_id, with_for_update=True)
    existing = kwork.find(session, space_id)
    if existing is not None:
        return existing, False
    return _create(ctx, session, space_id=space_id, owner_id=owner_id, skill_ids=[],
                   fields=kwork.creation_fields(engine=engine, model=model, effort=effort, language=language)), True


def ensure_kwork(ctx: TeamContext, space_id: str, user_id: str, body: dict[str, Any]) -> tuple[str, bool]:
    """团队空间的内置助手：有就原样返回，没有就以调用人为所有者建一个。返回 (员工 id, 是否新建)。"""
    from awb_cp.team import kwork

    engine, language, model, effort = _kwork_options(body)
    with ctx.session() as session:
        require_member(session, space_id, user_id)
        existing = kwork.find(session, space_id)
        if existing is not None:
            return existing.user_id, False
    # 取默认模型或校验显式模型都问节点，不占着事务
    if model:
        _require_model_listed(_model_catalog(ctx, user_id, engine), model)
    else:
        model, effort = _default_model(ctx, user_id, engine)
    with ctx.session() as session:
        require_member(session, space_id, user_id)
        row, created = _create_kwork(ctx, session, space_id, user_id, engine=engine, language=language,
                                        model=model, effort=effort)
        return row.user_id, created


def ensure_kwork_in(ctx: TeamContext, session: Session, *, space_id: str, owner_id: str, body: dict[str, Any]
                       ) -> tuple[tm.TeamEmployee, bool]:
    """跨项服务（MCP 工具 employee_assistant_enable）：同 ensure_kwork，用调用方的事务。权限由调用方判。"""
    from awb_cp.team import kwork

    engine, language, model, effort = _kwork_options(body)
    existing = kwork.find(session, space_id)
    if existing is not None:
        return existing, False
    if model:
        _require_model_listed(_model_catalog(ctx, owner_id, engine), model)
    else:
        model, effort = _default_model(ctx, owner_id, engine)
    return _create_kwork(ctx, session, space_id, owner_id, engine=engine, language=language, model=model,
                            effort=effort)


#: PATCH 能改的配置（Access 另行处理，只有所有者能改；环境变量走 /env）
EDITABLE_FIELDS = ("name", "avatar", "description", "instructions", "starters", "engine", "model", "effort",
                   "memory_enabled", "ssh_enabled", "docs_enabled", "host_enabled", "max_concurrent", "allow_manage_employees", "mcp_config")
#: 给 MCP 工具（第 7 项）的 update_employee 只放这几项：环境变量、MCP 留给人；Access 只有所有者能改（_apply_access）
SERVICE_FIELDS = frozenset({"name", "avatar", "description", "instructions", "starters", "engine", "model", "effort",
                            "max_concurrent", "access", "access_members"})
#: 只有人自己（Solo 会话里的 employee_update）能经工具改的：工具开关（数字员工不能给自己或别人开工具）、
#: 「允许管理员工」（另要空间 owner / admin）、它自己那份 MCP（常带令牌）
PERSON_FIELDS = frozenset({"memory_enabled", "ssh_enabled", "docs_enabled", "host_enabled", "allow_manage_employees", "mcp_config"})
_COLUMNS = {"starters": "starters_json", "mcp_config": "mcp_config_json"}


def _apply_fields(session: Session, row: tm.TeamEmployee, fields: dict[str, Any], ctx: TeamContext,
                  catalog_user_id: str) -> bool:
    """校验并写入配置字段，返回是否改了名字（改名要同步 AI 用户的显示名、推投影）。
    改了模型或换了引擎时，新的模型要在 ``catalog_user_id`` 的目录里（引擎取变更后的值）。"""
    renamed = False
    engine_model_before = (row.engine, row.model)
    if "name" in fields:
        name = _text(fields["name"], "name", MAX_NAME, required=True)
        if name != row.name:
            _check_name_free(session, row.space_id, name, exclude=row.user_id)
            row.name, renamed = name, True
            ai_user = session.get(cm.User, row.user_id)
            if ai_user is not None:
                ai_user.display_name, ai_user.updated_at = name, iso_utc()
    if "engine" in fields:
        engine = _engine(fields["engine"])
        if engine != row.engine:
            # 模型、思考强度都按引擎分桶：换引擎必须同一请求里带上新引擎的模型，强度不带就清空
            if "model" not in fields:
                raise TeamError("model is required when the engine changes", "team_employee_invalid")
            row.engine, row.effort = engine, ""
    parsers = {
        "avatar": _avatar,
        "description": lambda v: _text(v, "description", MAX_DESCRIPTION),
        "instructions": lambda v: _text(v, "instructions", MAX_INSTRUCTIONS),
        "starters": _starters,
        "model": lambda v: _text(v, "model", 256, required=True),
        "effort": lambda v: _text(v, "effort", 32),
        "memory_enabled": lambda v: _bool(v, "memory_enabled"),
        "ssh_enabled": lambda v: _bool(v, "ssh_enabled"),
        "docs_enabled": lambda v: _bool(v, "docs_enabled"),
        "host_enabled": lambda v: _bool(v, "host_enabled"),
        "max_concurrent": lambda v: _concurrency(v if v is not None else row.max_concurrent),
        "allow_manage_employees": lambda v: _bool(v, "allow_manage_employees"),
        "mcp_config": _mcp,
    }
    for key, parse in parsers.items():
        if key in fields:
            setattr(row, _COLUMNS.get(key, key), parse(fields[key]))
    if (row.engine, row.model) != engine_model_before:
        _require_model_listed(_model_catalog(ctx, catalog_user_id, row.engine), row.model)
    return renamed


def _apply_access(session: Session, row: tm.TeamEmployee, fields: dict[str, Any], actor_user_id: str) -> None:
    """照 Multica UpdateAgent：Access 只有所有者能改，空间 owner/admin 也不行；原样重交不算改。
    员工经工具改时 ``actor_user_id`` 是它的所有者（Multica 任务令牌的 user_id 是运行时所有者）。"""
    if "access" not in fields and "access_members" not in fields:
        return
    access = _access(fields.get("access", row.access))
    members = (_access_members(session, row.space_id, fields.get("access_members", row.access_members_json))
               if access == "members" else [])
    if (access, sorted(members)) == (row.access, sorted(row.access_members_json or [])):
        return
    if actor_user_id != row.owner_id:
        raise TeamForbidden("only the employee owner can change access", "team_employee_access_owner_only")
    previous = {uid for uid in space_member_ids(session, row.space_id) if can_view_employee(session, row, uid)}
    row.access, row.access_members_json = access, members
    for uid in previous:
        if not can_view_employee(session, row, uid):
            publish(session, "employee:access_changed", {}, space_id=row.space_id, user_id=uid)
    wake_job(session, "team-runs-access", key=row.space_id)


def update_employee(
    session: Session, ctx: TeamContext, employee_id: str, *, actor_user_id: str, fields: dict[str, Any],
    actor_type: str = ACTOR_MEMBER, actor_id: str | None = None, run_id: str | None = None,
    allowed: frozenset[str] = SERVICE_FIELDS,
) -> tm.TeamEmployee:
    """跨项服务（``ctx.services["employees"]``）：改配置。权限由调用方判（can_manage_employee）。
    ``actor_*`` / ``run_id`` 进改动记录（工具 employee_update 传数字员工和它那次运行），缺省记 ``actor_user_id``。"""
    row = session.get(tm.TeamEmployee, employee_id)
    if row is None or row.deleted_at:
        raise TeamNotFound("digital employee not found", "team_employee_not_found")
    if unknown := sorted(set(fields) - allowed):
        raise TeamError(f"cannot change {', '.join(unknown)} here", "team_employee_invalid")
    before = revisions.snapshot(row)
    if _apply_fields(session, row, fields, ctx, actor_user_id):
        push_after_commit(ctx, session, [row.user_id])
    _apply_access(session, row, fields, actor_user_id)
    revisions.record(session, row, actor_type=actor_type, actor_id=actor_id or actor_user_id, run_id=run_id,
                     changes=revisions.since(before, row))
    row.updated_at = iso()
    _publish(session, "employee:updated", row, actor_user_id)
    return row


def update_own_mcp(session: Session, ctx: TeamContext, employee_id: str, doc: dict[str, Any], *,
                   run_id: str | None) -> tm.TeamEmployee:
    """跨项服务：数字员工经 ``my_mcp_*`` 工具改它自己那份 MCP（ADR-0024 第 10 条），改动记录算在它和这次运行头上。"""
    row = session.get(tm.TeamEmployee, employee_id)
    if row is None or row.deleted_at:
        raise TeamNotFound("digital employee not found", "team_employee_not_found")
    before = revisions.snapshot(row)
    row.mcp_config_json = _mcp(doc)
    revisions.record(session, row, actor_type=ACTOR_EMPLOYEE, actor_id=employee_id, run_id=run_id,
                     changes=revisions.since(before, row))
    row.updated_at = iso()
    _publish(session, "employee:updated", row, employee_id, ACTOR_EMPLOYEE)
    return row


DRAFT_PROMPT = """You are helping a team set up a "digital employee": an AI coding agent that teammates assign tasks to, \
@mention in issue comments, or chat with. It runs {engine} on its own Linux account and reports back in the team space.

You talk with a teammate over several turns and keep their draft up to date. Your job is to propose and refine the \
configuration, never to create anything yourself; the teammate reviews the draft and creates it in the UI.
Reply with ONLY one JSON object and nothing else:
{{"reply": "...", "name": "...", "description": "...", "instructions": "...", \
"starters": [{{"label": "...", "prompt": "..."}}], "skill_ids": ["..."], "model": "...", \
"access": "private", "access_members": ["..."]}}

Rules:
- Write every value in the same language as the teammate's messages.
- reply: one to three short sentences saying what you set or changed. Ask at most two questions, and only ones that \
change how the employee behaves; make a reasonable draft first rather than asking up front.
- Include a draft field only when you set or change it; leave the others out. The teammate may have edited the current \
draft by hand, so keep what is already good unless asked to change it.
- name: a short role name, at most 40 characters.
- description: one sentence telling teammates what it is good at, at most 100 characters.
- instructions: a complete Markdown system prompt: its role, what it is responsible for and what not, what to check \
first when it gets work, its workflow, what it may change, how to deliver results, and when to ask a teammate.
- starters: up to 3 example requests a teammate could send it; label at most 30 characters, prompt one sentence. \
Each should be a useful first task for this specific employee, never generic filler.
- skill_ids: only ids listed under Available skills, and only skills that clearly fit.
- model: only when the teammate asks for a different model, and exactly one id listed under Available models.
- access: who may use it — "private" (only its owner), "space" (everyone in the team space) or "members" \
(only access_members). Leave it out unless the teammate asks to share it.
- access_members: only with access "members", and only ids listed under Team space members.
- Never put secrets, tokens or passwords in the draft.

Current draft:
{draft}

Available skills:
{skills}

Available models:
{models}

Team space members:
{members}

Conversation so far:
{history}

Teammate's new message:
{message}"""

#: 起草对话：一句话最长、对话最多留多少条、塞进提示词的历史最多多少字
MAX_DRAFT_MESSAGES = 60
DRAFT_HISTORY_CHARS = 8000
#: 可选目录与历史的合计上限。大草稿只扩大正文预算。
DRAFT_CONTEXT_CHARS = 24_000
#: 对话回复存进历史。放宽整份 JSON 回包时，保留原来的回复字数上限。
MAX_DRAFT_REPLY_CHARS = 16_000
#: 列给 AI 挑的成员最多几个
DRAFT_MEMBERS = 100
MAX_DRAFT_BYTES = 1024 * 1024
#: 草稿里 AI 会改的几项，别的（头像、引擎、思考强度、记忆、并发……）它碰不到；改模型时思考强度跟着换成那个模型的推荐档
DRAFT_AI_FIELDS = ("name", "description", "instructions", "starters", "skill_ids", "model", "access", "access_members")


def _parse_draft(text: str, valid_skills: set[str], models: dict[str, str], valid_members: set[str]) -> dict[str, Any]:
    """读 AI 的回复：``reply`` 加上它这次给出的那几项（没给的不在 ``patch`` 里）。
    ``models`` 是模型 id → 推荐档：只认目录里的模型，改了模型就把思考强度一起换成它的推荐档。"""
    start, end = text.find("{"), text.rfind("}")
    try:
        data = json_codec.loads(text[start:end + 1]) if 0 <= start < end else None
    except ValueError:
        data = None
    if not isinstance(data, dict):
        raise TeamError("the AI draft could not be read; try again or fill in the form yourself",
                        "team_employee_draft_invalid", status=502)
    patch: dict[str, Any] = {}
    for key, limit in (("name", MAX_NAME), ("description", MAX_DESCRIPTION)):
        if isinstance(data.get(key), str):
            patch[key] = data[key].strip()[:limit]
    if isinstance(data.get("instructions"), str):
        instructions = data["instructions"].strip()
        if len(instructions) > MAX_INSTRUCTIONS:
            raise TeamError(f"instructions must be {MAX_INSTRUCTIONS} characters or fewer",
                            "team_employee_draft_invalid", status=502)
        patch["instructions"] = instructions
    if isinstance(data.get("starters"), list):
        patch["starters"] = [
            {"label": str(i["label"]).strip()[:MAX_STARTER_LABEL], "prompt": str(i["prompt"]).strip()[:MAX_STARTER_PROMPT]}
            for i in data["starters"]
            if isinstance(i, dict) and str(i.get("label") or "").strip() and str(i.get("prompt") or "").strip()
        ][:MAX_STARTERS]
    if isinstance(data.get("skill_ids"), list):
        patch["skill_ids"] = [s for s in dict.fromkeys(str(s) for s in data["skill_ids"]) if s in valid_skills]
    model = str(data.get("model") or "").strip()
    if model in models:
        patch["model"], patch["effort"] = model, models[model]
    if data.get("access") in ACCESS_LEVELS:
        patch["access"] = data["access"]
        members = data.get("access_members") if data["access"] == "members" else []
        patch["access_members"] = [m for m in dict.fromkeys(str(m) for m in members or []) if m in valid_members]
    reply = str(data.get("reply") or "").strip()
    if len(reply) > MAX_DRAFT_REPLY_CHARS or not (patch or reply):
        raise TeamError("the AI draft could not be read; try again or fill in the form yourself",
                        "team_employee_draft_invalid", status=502)
    return {"reply": reply, "patch": patch}


def _draft_history(messages: list[dict[str, Any]], budget: int) -> str:
    """最近的几句，从后往前装到字数用完为止。"""
    lines: list[str] = []
    used = 0
    for m in reversed(messages):
        line = f"{'Teammate' if m['role'] == 'user' else 'You'}: {m['text']}"
        length = len(line) + (1 if lines else 0)
        if used + length > budget:
            break
        lines.append(line)
        used += length
    if lines:
        return "\n".join(reversed(lines))
    placeholder = "(none yet)"
    return placeholder if len(placeholder) <= budget else ""


def _draft_choices(items: list[dict[str, Any]], budget: int) -> tuple[list[dict[str, Any]], str]:
    """Choose complete entries within the space available beyond the JSON brackets."""
    shown, encoded = [], []
    for item in items:
        entry = json.dumps(item, ensure_ascii=False)
        length = len(entry) + (2 if encoded else 0)
        if length <= budget:
            shown.append(item)
            encoded.append(entry)
            budget -= length
    return shown, "[" + ", ".join(encoded) + "]"


#: 用户点了「停止」的起草轮（(user_id, turn_id) → 过期时刻）。CP 是单进程，放内存即可；
#: 多进程部署时取消不会互通，退化成只靠客户端丢弃这一轮的结果。
_CANCELLED_TURNS: dict[tuple[str, str], float] = {}
CANCELLED_TURN_TTL = 600.0


def cancel_draft_turn(user_id: str, turn_id: str) -> None:
    now = time.monotonic()
    for key in [k for k, exp in _CANCELLED_TURNS.items() if exp <= now]:
        del _CANCELLED_TURNS[key]
    _CANCELLED_TURNS[(user_id, turn_id)] = now + CANCELLED_TURN_TTL


def _draft_turn_cancelled(user_id: str, turn_id: str) -> bool:
    return bool(turn_id) and _CANCELLED_TURNS.get((user_id, turn_id), 0.0) > time.monotonic()


def _draft_session(session: Session, session_id: str, user_id: str) -> tm.TeamEmployeeDraftSession:
    """别人的、不存在的、我已不在空间里的一律 404。"""
    row = session.get(tm.TeamEmployeeDraftSession, session_id)
    if row is None or row.user_id != user_id or member_role(session, row.space_id, user_id) is None:
        raise TeamNotFound("draft not found", "team_employee_draft_not_found")
    return row


def _draft_blob(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict) or len(json.dumps(raw, ensure_ascii=False)) > MAX_DRAFT_BYTES:
        raise TeamError("draft must be an object of at most 1MB", "team_employee_invalid")
    return raw


def register(router: APIRouter, ctx: TeamContext) -> None:
    current_user = user_dependency(ctx)
    # 跨项服务：update_employee、employee_view（第 7 项 MCP 工具用）
    ctx.services["employees"] = sys.modules[__name__]

    # ------------------------------------------------------------------ 列表、新建

    @router.get("/v1/spaces/{space_id}/employees")
    def list_employees(space_id: str, include_archived: bool = Query(default=False),
                       include_deleted: bool = Query(default=False), user: dict = Depends(current_user)):
        """``include_deleted``：团队字典用，已删除的数字员工仍按 id 给出名字（带 ``deleted_at``），历史评论、运行照旧显示。"""
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            q = select(tm.TeamEmployee).where(tm.TeamEmployee.space_id == space_id)
            if not include_deleted:
                q = q.where(tm.TeamEmployee.deleted_at.is_(None))
            if not include_archived:
                q = q.where(tm.TeamEmployee.archived_at.is_(None))
            rows = [r for r in session.scalars(q.order_by(tm.TeamEmployee.created_at))
                    if can_view_employee(session, r, user["id"])]
            skills = _skills_by_employee(session, [r.user_id for r in rows])
            return ok([employee_view(session, r, user["id"], skills.get(r.user_id, [])) for r in rows])

    @router.post("/v1/spaces/{space_id}/employees")
    def create_employee(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                        user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            row = create_from_body(ctx, session, space_id=space_id, owner_id=user["id"], body=body)
            employee_id = row.user_id
        warnings = _push_projections(ctx, [employee_id])
        with ctx.session() as session:
            return ok({**employee_view(session, session.get(tm.TeamEmployee, employee_id), user["id"]),
                       "warnings": warnings})

    @router.post("/v1/spaces/{space_id}/employees/kwork")
    def enable_kwork(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                        user: dict = Depends(current_user)):
        employee_id, created = ensure_kwork(ctx, space_id, user["id"], body)
        warnings = _push_projections(ctx, [employee_id]) if created else []
        with ctx.session() as session:
            return ok({**employee_view(session, session.get(tm.TeamEmployee, employee_id), user["id"]),
                       "created": created, "warnings": warnings})

    @router.post("/v1/spaces/{space_id}/employees/draft")
    def draft_employee(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                       user: dict = Depends(current_user)):
        message = _text(body.get("message"), "message", MAX_DRAFT_INPUT, required=True)
        engine = _engine(body.get("engine"))
        model = _text(body.get("model"), "model", 256, required=True)
        session_id = _text(body.get("session_id"), "session_id", 64)
        turn_id = _text(body.get("turn_id"), "turn_id", 64)
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            history, saved = [], {}
            if session_id:
                row = _draft_session(session, session_id, user["id"])
                if row.space_id != space_id:
                    raise TeamNotFound("draft not found", "team_employee_draft_not_found")
                history, saved = list(row.messages_json or []), dict(row.draft_json or {})
            skills = [{"id": s.id, "name": s.name, "description": (s.description or "")[:100]}
                      for s in session.scalars(select(tm.TeamSkill).where(tm.TeamSkill.space_id == space_id)
                                               .order_by(tm.TeamSkill.name).limit(50))]
            # 所有者本来就能用，不列给 AI 挑
            members = [{"id": u.id, "name": u.display_name or u.username}
                       for u in session.scalars(select(cm.User).join(tm.TeamMember, tm.TeamMember.user_id == cm.User.id)
                                                .where(tm.TeamMember.space_id == space_id, cm.User.id != user["id"],
                                                       cm.User.kind == USER_KIND_HUMAN)
                                                .order_by(cm.User.username).limit(DRAFT_MEMBERS))]
        catalog = _model_catalog(ctx, user["id"], engine)
        models = {m["id"]: m.get("default_effort") or "" for m in catalog}
        _require_model_listed(catalog, model)
        draft = _draft_blob(body["draft"]) if isinstance(body.get("draft"), dict) else saved
        shown = {k: draft.get(k) for k in DRAFT_AI_FIELDS if k not in ("skill_ids", "access_members") and draft.get(k)}
        _text(shown.get("instructions"), "instructions", MAX_INSTRUCTIONS)
        shown["skill_ids"] = draft.get("skill_ids") or []
        shown["access_members"] = draft.get("access_members") or []
        fill = {
            "engine": engine, "draft": json.dumps(shown, ensure_ascii=False),
            "skills": "[]", "models": "[]", "members": "[]", "message": message,
        }
        room = MAX_DRAFT_PROMPT_CHARS - len(DRAFT_PROMPT.format(**fill, history=""))
        if room < 0:
            raise TeamError("draft is too large", "team_employee_invalid")
        room = min(DRAFT_CONTEXT_CHARS, room)
        model_choices = [{"id": m["id"], "name": m.get("display_name") or m["id"]} for m in catalog]
        model_choices.sort(key=lambda choice: choice["id"] != model)
        shown_models, fill["models"] = _draft_choices(model_choices, room)
        room -= len(fill["models"]) - 2
        shown_skills, fill["skills"] = _draft_choices(skills, room)
        room -= len(fill["skills"]) - 2
        shown_members, fill["members"] = _draft_choices(members, room)
        room -= len(fill["members"]) - 2
        prompt = DRAFT_PROMPT.format(**fill, history=_draft_history(history, min(DRAFT_HISTORY_CHARS, room)))
        # 以创建者身份、用他在表单里选的模型跑：用量记在他名下，按他的模型分组选模型
        result = _node(ctx, user["id"], "team_draft", {"engine": engine, "model": model, "prompt": prompt}, timeout=180)
        # 用户在等待期间点了「停止」：这一轮作废，不写会话，免得对话里留下用户没看到的一轮
        if _draft_turn_cancelled(user["id"], turn_id):
            raise TeamError("draft turn cancelled", "team_employee_draft_cancelled", status=409)
        out = _parse_draft(
            str((result or {}).get("text") or ""),
            {s["id"] for s in shown_skills},
            {m["id"]: models[m["id"]] for m in shown_models},
            {m["id"] for m in shown_members},
        )
        now = iso()
        turn = [{"role": "user", "text": message, "at": now}, {"role": "assistant", "text": out["reply"], "at": now}]
        with ctx.session() as session:
            # 模型回来之前对话可能已被丢弃：当作新的一段重建，不让这一轮白费。
            # 加锁重读：同一段对话并发的两轮各自在最新历史上追加，不互相覆盖
            row = (session.get(tm.TeamEmployeeDraftSession, session_id, with_for_update=True, populate_existing=True)
                   if session_id else None)
            if row is not None:
                history = list(row.messages_json or [])
            else:
                row = tm.TeamEmployeeDraftSession(id=new_id("tds"), space_id=space_id, user_id=user["id"],
                                                  engine=engine, created_at=now)
                session.add(row)
            row.engine, row.updated_at = engine, now
            row.messages_json = (history + turn)[-MAX_DRAFT_MESSAGES:]
            row.draft_json = {**draft, **out["patch"]}
            return ok({"session_id": row.id, "reply": out["reply"], "patch": out["patch"], "messages": row.messages_json})

    @router.post("/v1/spaces/{space_id}/employees/draft/cancel")
    def cancel_draft(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                     user: dict = Depends(current_user)):
        turn_id = _text(body.get("turn_id"), "turn_id", 64, required=True)
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
        cancel_draft_turn(user["id"], turn_id)
        return ok({"cancelled": True})

    @router.get("/v1/spaces/{space_id}/employees/draft-sessions")
    def list_draft_sessions(space_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            rows = session.scalars(select(tm.TeamEmployeeDraftSession).where(
                tm.TeamEmployeeDraftSession.space_id == space_id, tm.TeamEmployeeDraftSession.user_id == user["id"])
                .order_by(tm.TeamEmployeeDraftSession.updated_at.desc()))
            return ok([{
                "id": r.id, "engine": r.engine, "name": str((r.draft_json or {}).get("name") or ""),
                "last_message": (r.messages_json or [{}])[-1].get("text", ""), "updated_at": r.updated_at,
            } for r in rows])

    @router.get("/v1/employee-draft-sessions/{session_id}")
    def get_draft_session(session_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            row = _draft_session(session, session_id, user["id"])
            return ok({"id": row.id, "space_id": row.space_id, "engine": row.engine,
                       "messages": row.messages_json or [], "draft": row.draft_json or {}})

    @router.put("/v1/employee-draft-sessions/{session_id}/draft")
    def save_draft_session(session_id: str, body: dict[str, Any] = Body(default_factory=dict),
                           user: dict = Depends(current_user)):
        draft = _draft_blob(body.get("draft"))
        with ctx.session() as session:
            row = _draft_session(session, session_id, user["id"])
            row.draft_json, row.updated_at = draft, iso()
        return ok({"saved": True})

    @router.delete("/v1/employee-draft-sessions/{session_id}")
    def discard_draft_session(session_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            row = session.get(tm.TeamEmployeeDraftSession, session_id)
            if row is None or row.user_id != user["id"]:
                raise TeamNotFound("draft not found", "team_employee_draft_not_found")
            session.delete(row)
        return ok({"deleted": True})

    @router.get("/v1/spaces/{space_id}/models")
    def list_models(space_id: str, engine: str = Query(default=""), employee_id: str = Query(default=""),
                    user: dict = Depends(current_user)):
        engine = _engine(engine)
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            target = user["id"]
            if employee_id:
                row = _visible(session, employee_id, user["id"])
                if row.space_id != space_id:
                    raise TeamNotFound("digital employee not found", "team_employee_not_found")
                target = row.user_id
        return ok(_node(ctx, target, "team_models", {"engine": engine}))

    # ------------------------------------------------------------------ 单个

    @router.get("/v1/employees/{employee_id}")
    def get_employee(employee_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(employee_view(session, _visible(session, employee_id, user["id"]), user["id"]))

    @router.patch("/v1/employees/{employee_id}")
    def patch_employee(employee_id: str, body: dict[str, Any] = Body(default_factory=dict),
                       user: dict = Depends(current_user)):
        with ctx.session() as session:
            row = _managed(session, employee_id, user["id"])
            if ("allow_manage_employees" in body
                    and _bool(body["allow_manage_employees"], "allow_manage_employees") != bool(row.allow_manage_employees)
                    and member_role(session, row.space_id, user["id"]) not in (ROLE_OWNER, ROLE_ADMIN)):
                raise TeamForbidden("only a team space owner/admin can change whether this employee may manage "
                                    "employees", "team_employee_manage_employees_admin_only")
            before = revisions.snapshot(row)
            if _apply_fields(session, row, {k: v for k, v in body.items() if k in EDITABLE_FIELDS}, ctx, user["id"]):
                push_after_commit(ctx, session, [row.user_id])
            _apply_access(session, row, body, user["id"])
            revisions.record(session, row, actor_type=ACTOR_MEMBER, actor_id=user["id"],
                             changes=revisions.since(before, row))
            row.updated_at = iso()
            _publish(session, "employee:updated", row, user["id"])
            return ok(employee_view(session, row, user["id"]))

    @router.post("/v1/employees/{employee_id}/archive")
    def archive_employee(employee_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            row = _managed(session, employee_id, user["id"])
            if not row.archived_at:
                _require_not_leading(session, row)
            archive_row(ctx, session, row, user["id"])
            return ok(employee_view(session, row, user["id"]))

    @router.post("/v1/employees/{employee_id}/restore")
    def restore_employee(employee_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            row = _managed(session, employee_id, user["id"])
            restore_row(session, row, user["id"])
            return ok(employee_view(session, row, user["id"]))

    @router.get("/v1/employees/{employee_id}/disk-usage")
    def employee_disk_usage(employee_id: str, user: dict = Depends(current_user)):
        """删除确认框里给「将释放约 X」。节点连不上、还没建过工位都回 null，不挡删除。"""
        with ctx.session() as session:
            _managed(session, employee_id, user["id"])
        try:
            size = _node(ctx, employee_id, "user_data_size", {}, timeout=15)
        except TeamError:
            return ok({"bytes": None})
        return ok({"bytes": size.get("bytes") if isinstance(size, dict) else None})

    @router.delete("/v1/employees/{employee_id}")
    def delete_employee(employee_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            _managed(session, employee_id, user["id"])
        delete_employee_flow(ctx, employee_id, actor_type=ACTOR_MEMBER, actor_id=user["id"])
        return ok({"id": employee_id, "deleted": True})

    @router.post("/v1/employees/{employee_id}/transfer")
    def transfer_employee(employee_id: str, body: dict[str, Any] = Body(default_factory=dict),
                          user: dict = Depends(current_user)):
        with ctx.session() as session:
            row = _managed(session, employee_id, user["id"])
            transfer_row(session, row, str(body.get("owner_id") or ""), actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok(employee_view(session, row, user["id"]))

    @router.post("/v1/employees/{employee_id}/copy")
    def copy_employee(employee_id: str, body: dict[str, Any] = Body(default_factory=dict),
                      user: dict = Depends(current_user)):
        """照 Multica ``agent copy``：新建一个数字员工（新的 AI 用户），复制者是所有者。默认在同一团队空间；
        给 ``target_space_id`` 就复制到那个空间（复制者要是那里的成员，#4019）。环境变量和 MCP 配置永不复制。"""
        with ctx.session() as session:
            src = _visible(session, employee_id, user["id"])
            target = str(body.get("target_space_id") or "") or None
            if target:
                require_member(session, target, user["id"])
            row = copy_row(ctx, session, src, owner_id=user["id"], name=body.get("name"),
                           with_skills=_bool(body.get("with_skills", True), "with_skills"), space_id=target)
            new_id = row.user_id
        warnings = _push_projections(ctx, [new_id])
        with ctx.session() as session:
            return ok({**employee_view(session, session.get(tm.TeamEmployee, new_id), user["id"]),
                       "warnings": warnings})

    # ------------------------------------------------------------------ 环境变量

    @router.get("/v1/employees/{employee_id}/env")
    def get_env(employee_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            row = _managed(session, employee_id, user["id"])
            return ok({"env": read_env(session, row, user["id"])})

    @router.put("/v1/employees/{employee_id}/env")
    def put_env(employee_id: str, body: dict[str, Any] = Body(default_factory=dict),
                user: dict = Depends(current_user)):
        with ctx.session() as session:
            row = _managed(session, employee_id, user["id"])
            return ok({"env": write_env(session, row, user["id"], body.get("env"))})

    # ------------------------------------------------------------------ SSH 主机（它自己的 ~/.ssh）

    def _ssh(employee_id: str, user: dict, method: str, params: dict[str, Any]) -> Any:
        with ctx.session() as session:
            _managed(session, employee_id, user["id"])
        return ssh_host_call(ctx, employee_id, method, params)

    @router.get("/v1/employees/{employee_id}/ssh-hosts")
    def list_ssh_hosts(employee_id: str, user: dict = Depends(current_user)):
        return ok(_ssh(employee_id, user, "team_ssh_host_list", {}))

    @router.post("/v1/employees/{employee_id}/ssh-hosts")
    def add_ssh_host(employee_id: str, body: dict[str, Any] = Body(default_factory=dict),
                     user: dict = Depends(current_user)):
        if "source_host_id" in body:
            with ctx.session() as session:
                _managed(session, employee_id, user["id"])
            body = read_solo_ssh_host(ctx, user["id"], body["source_host_id"])
        return ok(_ssh(employee_id, user, "team_ssh_host_add", body))

    @router.post("/v1/employees/{employee_id}/ssh-hosts/test")
    def test_ssh_host(employee_id: str, body: dict[str, Any] = Body(default_factory=dict),
                      user: dict = Depends(current_user)):
        return ok(_ssh(employee_id, user, "team_ssh_host_test", body))

    @router.put("/v1/employees/{employee_id}/ssh-hosts/{host_id}")
    def update_ssh_host(employee_id: str, host_id: str, body: dict[str, Any] = Body(default_factory=dict),
                        user: dict = Depends(current_user)):
        return ok(_ssh(employee_id, user, "team_ssh_host_update", {**body, "id": host_id}))

    @router.delete("/v1/employees/{employee_id}/ssh-hosts/{host_id}")
    def remove_ssh_host(employee_id: str, host_id: str, user: dict = Depends(current_user)):
        return ok(_ssh(employee_id, user, "team_ssh_host_remove", {"id": host_id}))

    # ------------------------------------------------------------------ 工位（ADR-0028）

    @router.post("/v1/employees/{employee_id}/workspace-access")
    def workspace_access(employee_id: str, body: dict[str, Any] = Body(default_factory=dict),
                         user: dict = Depends(current_user)):
        run_id = body.get("run_id")
        if run_id is not None and not isinstance(run_id, str):
            raise TeamError("run_id must be a string", "team_invalid")
        with ctx.session() as session:
            _managed_workspace(session, employee_id, user["id"])
        listed = _node(ctx, employee_id, "user_workspace_list", {}, timeout=15)
        hosts = [{"id": str(h["id"]), "user": str(h.get("user") or ""), "host": str(h.get("host") or "")}
                 for h in (_node(ctx, employee_id, "team_ssh_host_list", {}, timeout=15) or {}).get("hosts") or []
                 if h.get("id")]
        with ctx.session() as session:
            row = _managed_workspace(session, employee_id, user["id"])
            blocked, ssh_denied = project_access.private_workspace_scope(session, row.user_id)
            if ssh_denied:
                hosts = []
            entries, focus = workspace_entries(session, row, list((listed or {}).get("workspaces") or []),
                                               {h["id"] for h in hosts}, run_id, project_access.member(user["id"]), blocked)
            access = issue_workspace_access(ctx, employee_id, user["id"])
            record_workspace_open(session, row, user["id"])
        return ok({**access, "workspaces": entries, "ssh_hosts": hosts, "focus": focus})

    @router.post("/node/v1/employees/{employee_id}/workspace-permission")
    def workspace_permission(employee_id: str, request: Request, body: dict = Body(...),
                             authorization: str | None = Header(default=None)):
        node_id = authenticate_node(ctx, request, authorization)
        actor = body.get("actor_id")
        with ctx.session() as session:
            assigned = session.get(cm.UserNodeAssignment, employee_id)
            if not isinstance(actor, str) or assigned is None or assigned.node_id != node_id:
                return ok({"allowed": False})
            try:
                row = _managed_workspace(session, employee_id, actor)
            except (TeamNotFound, TeamForbidden):
                return ok({"allowed": False})
            blocked, ssh_denied = project_access.private_workspace_scope(session, row.user_id)
            return ok({"allowed": True, "blocked_workspaces": sorted(blocked), "ssh_denied": ssh_denied})

    @router.post("/v1/employees/{employee_id}/workspace-events")
    def workspace_event(employee_id: str, body: dict[str, Any] = Body(default_factory=dict),
                        user: dict = Depends(current_user)):
        with ctx.session() as session:
            row = _managed_workspace(session, employee_id, user["id"])
            blocked, ssh_denied = project_access.private_workspace_scope(session, row.user_id)
            workspace = body.get("workspace")
            if (isinstance(workspace, str) and (is_team_chat_workspace(workspace) or workspace in blocked)
                    or body.get("ssh") is not None and ssh_denied):
                raise TeamForbidden("workspace access was withdrawn", "team_employee_workspace_forbidden")
            record_workspace_event(session, row, user["id"], body)
        return ok({"recorded": True})

    # ------------------------------------------------------------------ 总线

    def on_member_removed(session: Session, space_id: str, user_id: str, actor_id: str = "",
                          actor_type: str = ACTOR_MEMBER, **_: Any) -> None:
        """照 Multica revokeAndRemoveMember：他拥有的数字员工归档（没结束的运行随之取消），他从所有 Access 名单里
        去掉。还要用的员工由团队空间 owner/admin 恢复、转交给别人，工位和记忆都还在。
        团队空间的内置助手不跟着归档：它属于团队空间，不属于碰巧启用它的人，由 owner/admin 转交。"""
        for row in session.scalars(select(tm.TeamEmployee).where(tm.TeamEmployee.space_id == space_id)):
            if row.owner_id == user_id and not row.deleted_at and not row.system_key:
                archive_row(ctx, session, row, actor_id, actor_type if actor_id else ACTOR_SYSTEM)
            members = list(row.access_members_json or [])
            if user_id in members:
                row.access_members_json = [m for m in members if m != user_id]
                revisions.record(session, row, actor_type=actor_type if actor_id else ACTOR_SYSTEM,
                                 actor_id=actor_id, changes={"access_members": (sorted(members),
                                                                                sorted(row.access_members_json))})
                row.updated_at = iso()
                _publish(session, "employee:updated", row, actor_id, actor_type)

    def on_space_deleted(session: Session, space_id: str, actor_id: str = "", actor_type: str = ACTOR_MEMBER,
                         **_: Any) -> None:
        """团队空间删了：数字员工全部归档（运行随之取消），AI 用户停用并推给节点让它停；
        提交后在后台删掉它们在节点上的 Linux 用户和工位、再删 AI 账号。清不掉的留在管理端「遗留员工」里手动删。"""
        user_ids = []
        for row in session.scalars(select(tm.TeamEmployee).where(tm.TeamEmployee.space_id == space_id)):
            archive_row(ctx, session, row, actor_id, actor_type, space_deleted=True)
            ai_user = session.get(cm.User, row.user_id)
            if ai_user is not None and ai_user.kind == USER_KIND_AI:
                ai_user.active, ai_user.lifecycle, ai_user.updated_at = False, "archived", iso_utc()
                user_ids.append(ai_user.id)
        if user_ids:
            push_after_commit(ctx, session, user_ids)
            after_commit(session, lambda: in_background(purge_ai_users, ctx, user_ids))

    ctx.bus.on("member.removed", on_member_removed)
    ctx.bus.on("space.deleted", on_space_deleted)
