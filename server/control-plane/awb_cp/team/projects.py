"""第 3 项：项目与项目资源（照 Multica projects / project-resources）。

- 项目：名称、图标、描述（进执行上下文）、状态、优先级、负责人（成员 / 数字员工）、起止日期；
  进度 = 已完成任务数 / 未取消任务数。成员可建可改，只有 owner / admin 能删，
  删除时任务解除关联后保留
- 资源替代 Multica 的 GitHub 仓库 / 本地目录，项目的共享状态（ADR-0038）：``awb`` + ``{"source": "shared"}``
  共享文件夹（Kwork 自己存，见 project_files；一个项目最多一个）、``awb`` + Git 仓库（按任务开 worktree；可以填已有
  仓库地址，也可以 ``{"source": "new"}`` 让平台在空间连的 GitLab 上新建，见 gitlab_repos）、``svn``（SVN 仓库：每名员工用
  自己的 SSH 账号在那台远程机器上 checkout 一份，见 ADR-0039）与 ``ssh``（一台远程机器：项目里存一份登录凭证，
  项目里的数字员工跑任务时都能用 ``kwork_ssh`` 连它，不当工作目录、不排队，见 ADR-0045）。一个项目可挂多个
- ``ctx.services["projects"]`` 就是本模块：第 6 项调 :func:`resource_execution` / :func:`issue_branch`
  决定工位、分支和串行锁；第 7 项的 MCP 工具调 :func:`create_project` 等写入函数（与 HTTP 同一套校验、
  事件），调用方负责先校验团队空间成员资格
"""

from __future__ import annotations

import base64
import hashlib
import json
import posixpath
import re
from datetime import date
from typing import Any
from urllib.parse import urlsplit

from fastapi import APIRouter, Body, Depends, Request
from sqlalchemy import and_, delete, func, or_, select, update
from sqlalchemy.orm import Session

from awb_cp import models as cm
from awb_cp.team import models as tm, project_access as access
from awb_cp.team.core import (
    LONG_TEXT_MAX,
    check_len,
    ACTOR_EMPLOYEE,
    ACTOR_MEMBER,
    INT32_MAX,
    TeamConflict,
    ROLE_ADMIN,
    ROLE_GUEST,
    ROLE_OWNER,
    TeamContext,
    TeamError,
    TeamForbidden,
    TeamNotFound,
    wake_job,
    iso,
    member_role,
    new_id,
    ok,
    parse_int,
    publish,
    require_member,
    user_dependency,
)
from awb_cp.team.project_progress import project_progress
from awb_cp.team.statuses import BUILTIN_CATEGORY, PRIORITIES, effective_status

PROJECT_STATUSES = ("planned", "in_progress", "paused", "completed", "cancelled")
AWB_SOURCES = ("shared", "git", "new")
RESOURCE_KINDS = ("awb", "svn", "ssh")
#: 能当工作目录的资源，按这个顺序取第一个；``ssh`` 只是一台机器，不在里面
WORKDIR_KINDS = ("awb", "svn")
SSH_AUTHS = ("password", "key")
SVN_SCHEMES = ("svn", "svn+ssh", "http", "https", "file")
GIT_REF_MAX = 255


# ---------------------------------------------------------------------------
# 视图
# ---------------------------------------------------------------------------


def _issue_stats(session: Session, space_id: str, project_ids: list[str]) -> dict[str, tuple[int, int, int]]:
    """Return total, completed and cancelled counts by project, including custom status categories."""
    if not project_ids:
        return {}
    rows = session.execute(
        select(tm.TeamIssue.project_id, tm.TeamIssue.status, func.count())
        .where(tm.TeamIssue.space_id == space_id, tm.TeamIssue.project_id.in_(project_ids))
        .group_by(tm.TeamIssue.project_id, tm.TeamIssue.status)
    ).all()
    effective: dict[str, str] = {}
    out: dict[str, tuple[int, int, int]] = {}
    for project_id, status, count in rows:
        if status not in effective:
            effective[status] = effective_status(session, space_id, status)
        total, done, cancelled = out.get(project_id, (0, 0, 0))
        state = effective[status]
        out[project_id] = (total + count, done + (count if state == "done" else 0),
                           cancelled + (count if state == "cancelled" else 0))
    return out


def _resource_counts(session: Session, project_ids: list[str]) -> dict[str, int]:
    if not project_ids:
        return {}
    rows = session.execute(
        select(tm.TeamProjectResource.project_id, func.count())
        .where(tm.TeamProjectResource.project_id.in_(project_ids))
        .group_by(tm.TeamProjectResource.project_id)
    ).all()
    return {project_id: count for project_id, count in rows}


def _view(row: tm.TeamProject, stats: tuple[int, int, int], resource_count: int, last_activity: str | None = None) -> dict[str, Any]:
    return {
        "id": row.id,
        "space_id": row.space_id,
        "title": row.title,
        "description": row.description,
        "icon": row.icon,
        "status": row.status,
        "priority": row.priority,
        "lead_type": row.lead_type,
        "lead_id": row.lead_id,
        "start_date": row.start_date,
        "due_date": row.due_date,
        "workflow_id": row.workflow_id,
        "visibility": row.visibility,
        "archived_at": row.archived_at,
        "created_by": row.created_by,
        "created_at": row.created_at,
        "updated_at": row.updated_at,
        "last_activity_at": max(row.updated_at, last_activity or row.updated_at),
        "issue_count": stats[0],
        "done_count": stats[1],
        "cancelled_count": stats[2],
        "resource_count": resource_count,
    }


def project_view(session: Session, project: tm.TeamProject) -> dict[str, Any]:
    stats = _issue_stats(session, project.space_id, [project.id]).get(project.id, (0, 0, 0))
    last_activity = session.scalar(select(func.max(tm.TeamIssue.last_activity_at))
                                   .where(tm.TeamIssue.project_id == project.id))
    return _view(project, stats, _resource_counts(session, [project.id]).get(project.id, 0), last_activity)


def resource_view(row: tm.TeamProjectResource) -> dict[str, Any]:
    return {
        "id": row.id,
        "project_id": row.project_id,
        "space_id": row.space_id,
        "kind": row.kind,
        "ref": {key: value for key, value in (row.ref_json or {}).items() if key != "ssh_fingerprint"},
        # SSH 机器的密码 / 私钥只存不回；老资源没存凭证，员工各自登记同 host_id 的主机去连
        **({"has_secret": bool(row.secret)} if row.kind == "ssh" else {}),
        "label": row.label,
        "position": int(row.position),
        "created_by": row.created_by,
        "created_at": row.created_at,
    }


PROJECT_ACTIVITY_ACTIONS = (
    "created", "status_changed", "assignee_changed", "project_changed", "priority_changed",
    "start_date_changed", "due_date_changed", "title_changed", "duplicate_marked",
)


def project_activity(session: Session, project: tm.TeamProject, principals: access.Principals,
                     before: str | None = None, *, visible_project_ids: set[str] | None = None) -> dict[str, Any]:
    from awb_cp.team.comments import _timeline_cursor
    from awb_cp.team.issues import identifier, status_map

    A, I = tm.TeamActivity, tm.TeamIssue
    query = select(A, I).join(I, I.id == A.issue_id).where(
        I.project_id == project.id, A.space_id == project.space_id, A.action.in_(PROJECT_ACTIVITY_ACTIONS)
    )
    if cursor := _timeline_cursor(before):
        at, entry_id = cursor
        query = query.where(or_(A.created_at < at, and_(A.created_at == at, A.id < entry_id)))
    rows = session.execute(query.order_by(A.created_at.desc(), A.id.desc()).limit(31)).all()

    def visible(issue_id: str) -> bool:
        issue = session.get(I, issue_id)
        return bool(issue and issue.space_id == project.space_id
                    and (issue.project_id in visible_project_ids if visible_project_ids is not None
                         else access.allows(session, issue.space_id, issue.project_id, principals)))

    statuses = status_map(session, project.space_id) if rows else {}
    entries = []
    for entry, issue in rows[:30]:
        details = access.redact_activity_references(entry.action, entry.details_json or {}, visible)
        if visible_project_ids is None:
            if not access.activity_visible(session, project.space_id, entry.action, details, principals):
                continue
        elif not access.activity_projects(session, entry.action, details).issubset(visible_project_ids):
            continue
        status = statuses.get(issue.status)
        entries.append({"id": entry.id, "action": entry.action, "created_at": entry.created_at,
                        "actor_id": entry.actor_id, "actor_type": entry.actor_type, "details": details,
                        "issue": {"id": issue.id, "identifier": identifier(session, issue), "title": issue.title,
                                  "status": issue.status,
                                  "status_category": status.category if status else BUILTIN_CATEGORY.get(issue.status)}})
    next_cursor = None
    if len(rows) > 30:
        last, _ = rows[29]
        next_cursor = base64.urlsafe_b64encode(json.dumps([last.created_at, last.id]).encode()).decode()
    return {"entries": entries, "next_cursor": next_cursor}


def project_resources(session: Session, project_id: str) -> list[tm.TeamProjectResource]:
    return list(
        session.scalars(
            select(tm.TeamProjectResource)
            .where(tm.TeamProjectResource.project_id == project_id)
            .order_by(tm.TeamProjectResource.position, tm.TeamProjectResource.created_at)
        )
    )


# ---------------------------------------------------------------------------
# 第 6 项用：资源怎么执行、分支名
# ---------------------------------------------------------------------------


def _short(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:10]


def resource_workspace(resource: tm.TeamProjectResource) -> str:
    """资源在数字员工工位里的工作区名：稳定、只含 [a-z0-9-]（节点工作区名不能含 / \\ ..）。"""
    return f"tp-{_short(resource.project_id)}-{_short(resource.id)}"


def resource_execution(resource: tm.TeamProjectResource, *, employee_id: str) -> dict[str, Any]:
    """照 Multica 两种执行模式：

    - awb + git → ``worktree``：每个任务一条 ``agent/<员工>/<任务>`` 分支、独立 worktree，可并发
    - awb + shared → ``parallel``：不同员工同时跑（各自工位里一份，运行结束传回，撞上由节点合并或另存副本）；
      同一员工在同一资源上同时只一次运行（工位目录是同一个），锁 key 带 employee
    - svn → ``per_employee``：每名员工在远程机器上自己的账号下一份工作副本，员工之间并发，
      同一员工在同一资源上同时只一次运行
    """
    workspace = resource_workspace(resource)
    if resource.kind == "svn":
        return {"type": "svn", "mode": "per_employee", "lock": f"svn:{employee_id}:{resource.id}",
                "workspace": workspace}
    if (resource.ref_json or {}).get("source") == "git":
        return {"type": "git", "mode": "worktree", "lock": None, "workspace": workspace}
    return {"type": "shared", "mode": "parallel", "lock": f"shared:{employee_id}:{resource.id}", "workspace": workspace}


def primary_resource(resources: list[tm.TeamProjectResource]) -> tm.TeamProjectResource | None:
    """准备成工作目录的那个资源：第一个 AWB，没有就第一个 SVN；SSH 机器不当工作目录。"""
    for kind in WORKDIR_KINDS:
        hit = next((r for r in resources if r.kind == kind), None)
        if hit is not None:
            return hit
    return None


def _branch_segment(value: str, fallback: str) -> str:
    """Multica sanitizeName：小写、非字母数字换成 -、去首尾 -、最长 30。"""
    s = re.sub(r"[^a-z0-9]+", "-", (value or "").strip().lower()).strip("-")
    s = s[:30].rstrip("-")
    return s or fallback


def issue_branch(session: Session, employee_id: str, identifier: str) -> str:
    """``agent/e<工号>/<任务编号>``，如 ``agent/e7/eng-12``。

    工号上线前已按登录名起过分支（``agent/emp-alice/eng-12``）的同一员工同一任务，接着用那条，
    不把一条线拆成两截。
    """
    tail = _branch_segment(identifier, "task")
    employee = session.get(tm.TeamEmployee, employee_id)
    branch = f"agent/e{employee.number if employee else 0}/{tail}"
    user = session.get(cm.User, employee_id)
    if user is not None:
        legacy = f"agent/{_branch_segment(user.username, 'agent')}/{tail}"
        if session.scalar(select(tm.TeamRun.id).where(tm.TeamRun.employee_id == employee_id,
                                                      tm.TeamRun.branch_name == legacy).limit(1)):
            return legacy
    return branch


# ---------------------------------------------------------------------------
# 校验
# ---------------------------------------------------------------------------


def _str(body: dict[str, Any], key: str) -> str:
    value = body.get(key)
    if value is None:
        return ""
    if not isinstance(value, str):
        raise TeamError(f"{key} must be a string", "team_invalid")
    return value.strip()


def _enum(value: str, field: str, allowed: tuple[str, ...]) -> str:
    if value not in allowed:
        raise TeamError(f"invalid {field} {value!r}; valid values: {', '.join(allowed)}", "team_invalid")
    return value


def _date(body: dict[str, Any], key: str) -> str | None:
    value = _str(body, key)
    if not value:
        return None
    try:
        if date.fromisoformat(value).isoformat() != value:  # 拒 ISO 周日期（2026-W01-1 也是 10 个字符）
            raise ValueError(value)
    except ValueError:
        raise TeamError(f"invalid {key} format, expected YYYY-MM-DD", "team_invalid") from None
    return value


def _lead(session: Session, space_id: str, lead_type: str | None, lead_id: str | None) -> tuple[str | None, str | None]:
    if not lead_type and not lead_id:
        return None, None
    if not lead_type or not lead_id:
        raise TeamError("lead_type and lead_id go together", "team_invalid")
    if lead_type == ACTOR_MEMBER:
        if member_role(session, space_id, lead_id) is None:
            raise TeamError("lead is not a member of this team space", "team_invalid")
    elif lead_type == ACTOR_EMPLOYEE:
        emp = session.get(tm.TeamEmployee, lead_id)
        if emp is None or emp.space_id != space_id or emp.archived_at:
            raise TeamError("lead is not a digital employee of this team space", "team_invalid")
    else:
        raise TeamError("lead_type must be member or employee", "team_invalid")
    return lead_type, lead_id


def valid_git_url(url: str) -> bool:
    """Multica isValidGitRepoURL：http(s) / ssh / git URL，或 scp 形式 ``user@host:path``。"""
    parts = urlsplit(url)
    if parts.netloc:
        return parts.scheme in ("http", "https", "ssh", "git") and bool(parts.hostname)
    if " " in url or "://" in url or url.startswith("-"):
        return False
    colon = url.find(":")
    if colon <= 0 or colon == len(url) - 1:
        return False
    at = url.find("@")
    if at >= colon:
        return False
    return bool(url[at + 1 : colon]) and bool(url[colon + 1 :])


def valid_git_ref(ref: str) -> bool:
    """Multica validateGitRef：分支、tag 或 commit。"""
    if not ref:
        return True
    if len(ref) > GIT_REF_MAX or any(c <= " " or c == "\x7f" or c in "~^:?*[\\" for c in ref):
        return False
    if ".." in ref or "@{" in ref or ref == "@" or ref.startswith("/") or ref.endswith("/") or "//" in ref:
        return False
    if ref.endswith("."):
        return False
    return not any(seg.startswith(".") or seg.endswith(".lock") for seg in ref.split("/"))


def normalize_resource_ref(session: Session, space_id: str, kind: str, ref: Any) -> dict[str, Any]:
    if not isinstance(ref, dict):
        raise TeamError("ref must be an object", "team_invalid")
    if kind == "ssh":
        host, user = _str(ref, "host"), _str(ref, "user")
        if not host or not user:
            raise TeamError("ssh: host and user are required", "team_invalid")
        if re.search(r"[\s/@]", host) or re.search(r"[\s@:]", user):
            raise TeamError("ssh: host or user has invalid characters", "team_invalid")
        port = parse_int(ref.get("port", 22), "ssh: port", lo=1, hi=65535)
        auth = _enum(_str(ref, "auth"), "ssh: auth", SSH_AUTHS)
        # kwork_ssh 里这台机器的 id：一个账号一台机器一个，员工按它指定连哪台
        out: dict[str, Any] = {"host_id": f"{user}@{host}" + (f":{port}" if port != 22 else ""),
                               "host": host, "port": port, "user": user, "auth": auth}
        directory = _str(ref, "dir")
        if directory:
            # 常用目录：员工连上去默认在这里。与节点 add_ssh_project 同口径：去尾部 /，必须是绝对路径
            if not directory.startswith("/"):
                raise TeamError("ssh: dir must be an absolute path", "team_invalid")
            out["dir"] = posixpath.normpath("/" + directory.lstrip("/"))
        return out
    if kind == "svn":
        host_id = _str(ref, "host_id")
        if not host_id:
            raise TeamError("svn: host_id is required", "team_invalid")
        url = _str(ref, "url").rstrip("/")
        parts = urlsplit(url)
        if parts.scheme not in SVN_SCHEMES or not (parts.netloc or parts.scheme == "file") or not parts.path.strip("/"):
            raise TeamError(f"svn: url must be a repository URL ({', '.join(SVN_SCHEMES)})", "team_invalid")
        if parts.password:
            # 资源表全团队可见；SVN 登录用数字员工那个远程账号自己的（登录缓存或 svn+ssh 密钥）
            raise TeamError("svn: url must not embed a password", "team_invalid")
        out = {"host_id": host_id, "url": url}
        if _str(ref, "host_label"):
            out["host_label"] = _str(ref, "host_label")
        return out
    if kind != "awb":
        raise TeamError(f"unknown kind {kind!r}; valid values: {', '.join(RESOURCE_KINDS)}", "team_invalid")
    source = _enum(_str(ref, "source"), "source", AWB_SOURCES)
    if source == "new":
        raise TeamError("a new GitLab repository can only be created when adding a resource", "team_invalid")
    if source == "shared":
        return {"source": "shared"}
    git_url = _str(ref, "git_url")
    if not git_url or not valid_git_url(git_url):
        raise TeamError("git: git_url must be a valid http(s) or ssh git URL", "team_invalid")
    if urlsplit(git_url).password:
        # 资源表全团队可见；凭据用数字员工自己的（环境变量 GITLAB_TOKEN / ~/.ssh），不写进 URL
        raise TeamError("git: git_url must not embed a password or token", "team_invalid")
    git_ref = _str(ref, "ref")
    if not valid_git_ref(git_ref):
        raise TeamError("git: ref is not a valid branch, tag, or commit", "team_invalid")
    out = {"source": "git", "git_url": git_url}
    if git_ref:
        out["ref"] = git_ref
    if _str(ref, "default_branch_hint"):
        out["default_branch_hint"] = _str(ref, "default_branch_hint")
    return out


# ---------------------------------------------------------------------------
# 读取 + 权限
# ---------------------------------------------------------------------------


def _identity(kind: str, ref: dict[str, Any]) -> tuple[Any, ...]:
    """判重口径：SSH 看机器（同一个账号连同一台算一个，kwork_ssh 里的 id 不能撞），SVN 看主机 + 地址，
    AWB 看来源参数（显示用的 host_label / default_branch_hint 不算）。"""
    if kind == "ssh":
        return (kind, ref.get("host_id"))
    skip = ("host_label", "default_branch_hint", "converted_from")
    return (kind, tuple(sorted((k, v) for k, v in ref.items() if k not in skip)))


def _check_duplicate(session: Session, project_id: str, kind: str, ref: dict[str, Any], exclude_id: str = "") -> None:
    for other in project_resources(session, project_id):
        if other.id != exclude_id and _identity(other.kind, other.ref_json or {}) == _identity(kind, ref):
            raise TeamConflict("this resource is already attached to the project", "team_resource_duplicate")


def _load_project(session: Session, project_id: str, user_id: str) -> tm.TeamProject:
    row = session.get(tm.TeamProject, project_id)
    if row is None:
        raise TeamNotFound("project not found", "team_project_not_found")
    require_member(session, row.space_id, user_id)
    access.require_project(session, row, access.member(user_id))
    return row


def _load_resource(session: Session, resource_id: str, user_id: str) -> tm.TeamProjectResource:
    row = session.get(tm.TeamProjectResource, resource_id)
    if row is None:
        raise TeamNotFound("project resource not found", "team_project_resource_not_found")
    require_member(session, row.space_id, user_id)
    access.require_resource(session, row, access.member(user_id))
    return row


def _publish(session: Session, event: str, payload: dict[str, Any], space_id: str, actor_type: str, actor_id: str) -> None:
    publish(session, event, payload, space_id=space_id, actor_type=actor_type, actor_id=actor_id)


def _get_project(session: Session, project_id: str) -> tm.TeamProject:
    row = session.get(tm.TeamProject, project_id)
    if row is None:
        raise TeamNotFound("project not found", "team_project_not_found")
    return row


def _get_resource(session: Session, resource_id: str) -> tm.TeamProjectResource:
    row = session.get(tm.TeamProjectResource, resource_id)
    if row is None:
        raise TeamNotFound("project resource not found", "team_project_resource_not_found")
    return row


def _require_delete_role(session: Session, space_id: str, actor_type: str, actor_id: str) -> None:
    """只有 owner / admin 能删项目；数字员工按它的所有者判（Multica 同口径）。"""
    user_id = actor_id
    if actor_type == ACTOR_EMPLOYEE:
        emp = session.get(tm.TeamEmployee, actor_id)
        user_id = emp.owner_id if emp else ""
    if member_role(session, space_id, user_id) not in (ROLE_OWNER, ROLE_ADMIN):
        raise TeamForbidden("owner or admin required", "team_admin_required")


def _require_machine_role(session: Session, project: tm.TeamProject, actor_type: str, actor_id: str,
                          *, action: str = "set up") -> None:
    """SSH 机器的凭证给项目里所有数字员工用：只有 owner / admin 和真人项目负责人能填、能改。数字员工按它的所有者判，
    它自己当负责人不算（同工作流切换，只认真人负责人）。"""
    user_id = actor_id
    if actor_type == ACTOR_EMPLOYEE:
        emp = session.get(tm.TeamEmployee, actor_id)
        user_id = emp.owner_id if emp else ""
    if project.lead_type == "member" and project.lead_id == user_id:
        return
    if member_role(session, project.space_id, user_id) not in (ROLE_OWNER, ROLE_ADMIN):
        raise TeamForbidden(f"only team-space owners or admins, or the project lead, can {action} an SSH machine",
                            "team_ssh_machine_forbidden")


def _ssh_secret(fields: dict[str, Any]) -> str:
    value = fields.get("secret")
    if value is None:
        return ""
    if not isinstance(value, str):
        raise TeamError("secret must be a string", "team_invalid")
    return check_len(value, "secret", LONG_TEXT_MAX) if value.strip() else ""


def _resolve_solo_ssh_source(ctx: TeamContext, user_id: str, fields: dict[str, Any]) -> dict[str, Any]:
    from awb_cp.team.employees import read_solo_ssh_host

    host = read_solo_ssh_host(ctx, user_id, fields["source_host_id"])
    ref = {key: host[key] for key in ("host", "port", "user", "auth")}
    raw_ref = fields.get("ref")
    if isinstance(raw_ref, dict) and "dir" in raw_ref:
        ref["dir"] = raw_ref["dir"]
    return {**fields, "ref": ref, "secret": host["secret"]}


def _login_once(ctx: TeamContext, actor_id: str, ref: dict[str, Any], secret: str) -> str:
    """以操作人自己的身份实际登录一次，登不上就不保存（同员工登记 SSH 主机）。最长几十秒，调用方先结束事务。"""
    from awb_cp.team.employees import ssh_host_call

    try:
        result = ssh_host_call(ctx, actor_id, "team_ssh_host_test",
                               {"host": ref["host"], "port": ref["port"], "user": ref["user"], "auth": ref["auth"],
                                "secret": secret})
        fingerprint = (result or {}).get("fingerprint", "")
        if not re.fullmatch(r"[A-Za-z0-9+/]{43}=", fingerprint):
            raise TeamError("missing SSH host fingerprint", "team_ssh_login_failed")
        return fingerprint
    except TeamError as error:
        raise TeamError(f"SSH login to {ref['host_id']} failed: {error}", "team_ssh_login_failed") from error


def _prepare_machine(session: Session, ctx: TeamContext, project: tm.TeamProject, ref: dict[str, Any],
                     secret: str, actor_type: str, actor_id: str, *, keep: str = "") -> str:
    """SSH 机器落库前：判权限、补凭证（改的时候不填 = 沿用 ``keep``，只在登录方式没变时）、登录一次。回存的凭证。"""
    _require_machine_role(session, project, actor_type, actor_id)
    if not secret:
        if not keep:
            raise TeamError("ssh: secret (password or private key) is required", "team_invalid")
        return keep
    session.commit()  # 登录最长几十秒，不占着事务（同 employee_ssh_host_add）
    ref["ssh_fingerprint"] = _login_once(ctx, actor_id, ref, secret)
    return secret


# ---------------------------------------------------------------------------
# 写入（HTTP 路由与 MCP 工具共用）
# ---------------------------------------------------------------------------


def _members(session: Session, project: tm.TeamProject) -> list[tm.TeamProjectMember]:
    M, S = tm.TeamProjectMember, tm.TeamMember
    return list(session.scalars(select(M).join(S, (S.space_id == M.space_id) & (S.user_id == M.user_id))
                                .where(M.project_id == project.id, M.space_id == project.space_id)
                                .order_by(M.created_at, M.user_id)))


def access_manager(project: tm.TeamProject, members: list[tm.TeamProjectMember]) -> str | None:
    if project.visibility != access.PRIVATE or not members:
        return None
    ids = {member.user_id for member in members}
    if project.lead_type == ACTOR_MEMBER and project.lead_id in ids:
        return project.lead_id
    if project.created_by in ids:
        return project.created_by
    return min(members, key=lambda member: (member.created_at, member.added_by != member.user_id, member.user_id)).user_id


def _human(actor_type: str) -> None:
    if actor_type != ACTOR_MEMBER:
        raise TeamForbidden("only people can change project access", "team_project_access_human_required")


def _require_access_manager(session: Session, project: tm.TeamProject, actor_type: str, actor_id: str) -> None:
    _human(actor_type)
    role = require_member(session, project.space_id, actor_id)
    access.require_project(session, project, access.member(actor_id))
    if role not in (ROLE_OWNER, ROLE_ADMIN) and actor_id != access_manager(project, _members(session, project)):
        raise TeamForbidden("you cannot manage access to this project", "team_project_access_forbidden")


def _member_ids(raw: Any, field: str) -> list[str]:
    if not isinstance(raw, list) or any(not isinstance(uid, str) or not 1 <= len(uid) <= 64 for uid in raw):
        raise TeamError(f"{field} must be an array of member IDs", "team_project_member_invalid")
    return list(dict.fromkeys(raw))


def _add_members(session: Session, project: tm.TeamProject, requested: list[str], actor_id: str) -> list[str]:
    ids = list(dict.fromkeys(requested))
    if not ids:
        return []
    S = tm.TeamMember
    found = set(session.scalars(select(S.user_id).join(cm.User, cm.User.id == S.user_id)
                                .where(S.space_id == project.space_id, S.user_id.in_(ids), cm.User.kind == "human")
                                .with_for_update()))
    if found != set(ids):
        raise TeamError("all project members must be people in this team space", "team_project_member_invalid")
    existing = {member.user_id for member in _members(session, project)}
    added = [uid for uid in ids if uid not in existing]
    now = iso()
    session.add_all(tm.TeamProjectMember(project_id=project.id, space_id=project.space_id,
                                         user_id=uid, added_by=actor_id, created_at=now) for uid in added)
    return added


def _members_changed(session: Session, project: tm.TeamProject, actor_id: str, affected: list[str]) -> None:
    if not affected:
        return
    publish(session, "project:members_changed", {"project_id": project.id},
            space_id=project.space_id, actor_type=ACTOR_MEMBER, actor_id=actor_id)
    if project.visibility == access.PRIVATE:
        wake_job(session, "team-runs-access", key=project.space_id)
        wake_job(session, "chat-wakeups", key=f"space:{project.space_id}")
        wake_job(session, "wakeups", key=f"space:{project.space_id}")
        for uid in affected:
            publish(session, "project_access:changed", {}, space_id=project.space_id, user_id=uid)


def _member_payload(project: tm.TeamProject, rows: list[tm.TeamProjectMember]) -> dict[str, Any]:
    return {
        "members": [{"user_id": row.user_id, "added_by": row.added_by, "created_at": row.created_at} for row in rows],
        "manager_id": access_manager(project, rows),
    }


def add_members(session: Session, project_id: str, raw_ids: Any, actor_id: str) -> dict[str, Any]:
    project = _locked_project(session, project_id)
    _require_access_manager(session, project, ACTOR_MEMBER, actor_id)
    requested = _member_ids(raw_ids, "user_ids")
    if not requested:
        raise TeamError("user_ids is required", "team_project_member_invalid")
    added = _add_members(session, project, requested, actor_id)
    _members_changed(session, project, actor_id, added)
    return _member_payload(project, _members(session, project))


def remove_member(session: Session, project_id: str, member_id: str, actor_id: str) -> dict[str, bool]:
    project = _locked_project(session, project_id)
    _require_access_manager(session, project, ACTOR_MEMBER, actor_id)
    member = session.get(tm.TeamProjectMember, (project.id, member_id))
    if member is None:
        raise TeamNotFound("project member not found", "team_project_member_not_found")
    if project.lead_type == ACTOR_MEMBER and project.lead_id == member_id:
        raise TeamConflict("change the project lead before removing them", "team_project_lead_member")
    session.delete(member)
    guest = session.get(tm.TeamMember, (project.space_id, member_id), with_for_update=True, populate_existing=True)
    if guest and guest.role == ROLE_GUEST:
        guest.guest_project_ids = [project_id for project_id in (guest.guest_project_ids or []) if project_id != project.id]
    session.flush()
    _members_changed(session, project, actor_id, [member_id])
    return {"deleted": True}


def _locked_project(session: Session, project_id: str) -> tm.TeamProject:
    row = session.get(tm.TeamProject, project_id, with_for_update=True, populate_existing=True)
    if row is None:
        raise TeamNotFound("project not found", "team_project_not_found")
    return row


def create_project(
    session: Session, ctx: TeamContext, *, space_id: str, actor_type: str, actor_id: str,
    fields: dict[str, Any], allow_solo_source: bool = False,
) -> tm.TeamProject:
    title = _str(fields, "title").replace("\x00", "").strip()
    if not title:
        raise TeamError("title is required", "team_invalid")
    lead_type, lead_id = _lead(session, space_id, fields.get("lead_type"), fields.get("lead_id"))
    visibility = _enum(fields.get("visibility", access.WORKSPACE), "visibility", (access.WORKSPACE, access.PRIVATE))
    requested = _member_ids(fields.get("member_ids", []), "member_ids")
    if visibility == access.PRIVATE:
        _human(actor_type)
        requested.append(actor_id)
        if lead_type == ACTOR_MEMBER and lead_id:
            requested.append(lead_id)
    elif requested:
        raise TeamError("member_ids only adds members to a private project", "team_project_member_invalid")
    now = iso()
    row = tm.TeamProject(
        id=new_id("tpj"),
        space_id=space_id,
        title=check_len(title, "title", 256),
        description=check_len(_str(fields, "description").replace("\x00", "").strip(), "description", LONG_TEXT_MAX),
        icon=check_len(_str(fields, "icon"), "icon", 256),
        status=_enum(_str(fields, "status") or "planned", "status", PROJECT_STATUSES),
        priority=_enum(_str(fields, "priority") or "none", "priority", PRIORITIES),
        lead_type=lead_type,
        lead_id=lead_id,
        visibility=visibility,
        start_date=_date(fields, "start_date"),
        due_date=_date(fields, "due_date"),
        created_by=actor_id,
        created_at=now,
        updated_at=now,
    )
    resources = fields.get("resources") or []
    if not isinstance(resources, list):
        raise TeamError("resources must be an array", "team_invalid")
    # SSH 机器先判权限、登录，全过了再写库：登录要在事务外做（最长几十秒），写到一半再登录失败就会留下半个项目
    machines = [(i, res) for i, res in enumerate(resources) if isinstance(res, dict) and _str(res, "kind") == "ssh"]
    resources = list(resources)
    for _, res in machines:
        _require_machine_role(session, row, actor_type, actor_id)
        if allow_solo_source and "source_host_id" in res:
            continue
        if not _ssh_secret(res):
            raise TeamError("ssh: secret (password or private key) is required", "team_invalid")
        normalize_resource_ref(session, space_id, "ssh", res.get("ref"))
    fingerprints: dict[int, str] = {}
    if machines:
        session.commit()  # 还没写任何东西，只是不占着读事务
        for i, res in machines:
            if allow_solo_source and "source_host_id" in res:
                res = resources[i] = _resolve_solo_ssh_source(ctx, actor_id, res)
            ref = normalize_resource_ref(session, space_id, "ssh", res.get("ref"))
            fingerprints[i] = _login_once(ctx, actor_id, ref, _ssh_secret(res))
    session.add(row)
    _add_members(session, row, requested, actor_id)
    session.flush()
    added = [_insert_resource(session, ctx, row, res, actor_type, actor_id, i, fingerprint=fingerprints.get(i, ""))
             for i, res in enumerate(resources)]
    _publish(session, "project:created", {"project": project_view(session, row)}, space_id, actor_type, actor_id)
    for res in added:
        _publish(session, "project_resource:created", {"project_id": row.id, "resource": resource_view(res)},
                 space_id, actor_type, actor_id)
    return row


def _add_current_lead(session: Session, row: tm.TeamProject, lead: tuple[str | None, str | None],
                                became_private: bool) -> bool:
    if lead[1] is None:
        return False
    if lead != (row.lead_type, row.lead_id):
        return True
    return became_private and member_role(session, row.space_id, lead[1]) is not None


def update_project(
    session: Session, ctx: TeamContext, project_id: str, *, actor_type: str, actor_id: str, fields: dict[str, Any]
) -> tm.TeamProject:
    """只改传了的字段；description / icon / lead / 日期传 null 即清空。"""
    row = _locked_project(session, project_id)
    old_visibility = row.visibility
    visibility = _enum(fields.get("visibility", old_visibility), "visibility", (access.WORKSPACE, access.PRIVATE))
    lead = row.lead_type, row.lead_id
    if "lead_type" in fields or "lead_id" in fields:
        lead = _lead(session, row.space_id, fields.get("lead_type", row.lead_type), fields.get("lead_id", row.lead_id))
    if lead != (row.lead_type, row.lead_id) and session.scalar(
        select(tm.TeamProjectResource.id).where(
            tm.TeamProjectResource.project_id == row.id, tm.TeamProjectResource.kind == "ssh",
        ).limit(1).with_for_update()
    ):
        # A change of lead can grant access to the project's shared SSH login.
        _require_machine_role(session, row, actor_type, actor_id, action="change the lead of a project with")
    requested = _member_ids(fields.get("member_ids", []), "member_ids")
    if visibility != old_visibility or (old_visibility == access.PRIVATE and (requested or lead != (row.lead_type, row.lead_id))):
        _require_access_manager(session, row, actor_type, actor_id)
    if visibility == access.WORKSPACE:
        if requested and set(requested) - {member.user_id for member in _members(session, row)}:
            raise TeamError("member_ids only adds members to a private project", "team_project_member_invalid")
        requested = []
    else:
        if old_visibility != visibility:
            requested.append(actor_id)
        if lead[0] == ACTOR_MEMBER and lead[1] and _add_current_lead(session, row, lead, old_visibility != visibility):
            requested.append(lead[1])
    added = _add_members(session, row, requested, actor_id)
    row.visibility = visibility
    row.lead_type, row.lead_id = lead
    if "title" in fields:
        title = _str(fields, "title").replace("\x00", "").strip()
        if not title:
            raise TeamError("title must not be empty", "team_invalid")
        row.title = check_len(title, "title", 256)
    if "description" in fields:
        row.description = check_len(_str(fields, "description").replace("\x00", "").strip(), "description", LONG_TEXT_MAX)
    if "icon" in fields:
        row.icon = check_len(_str(fields, "icon"), "icon", 256)
    if "status" in fields:
        row.status = _enum(_str(fields, "status"), "status", PROJECT_STATUSES)
    if "priority" in fields:
        row.priority = _enum(_str(fields, "priority"), "priority", PRIORITIES)
    if "start_date" in fields:
        row.start_date = _date(fields, "start_date")
    if "due_date" in fields:
        row.due_date = _date(fields, "due_date")
    row.updated_at = iso()
    session.flush()
    _members_changed(session, row, actor_id, added)
    if visibility != old_visibility:
        wake_job(session, "team-runs-access", key=row.space_id)
        wake_job(session, "chat-wakeups", key=f"space:{row.space_id}")
        wake_job(session, "wakeups", key=f"space:{row.space_id}")
        publish(session, "project_access:changed", {}, space_id=row.space_id)
        for guest in session.scalars(select(tm.TeamMember).where(
                tm.TeamMember.space_id == row.space_id, tm.TeamMember.role == ROLE_GUEST)):
            if row.id in (guest.guest_project_ids or []):
                publish(session, "guest:scope_changed", {}, space_id=row.space_id, user_id=guest.user_id)
    _publish(session, "project:updated", {"project": project_view(session, row)}, row.space_id, actor_type, actor_id)
    return row


def set_project_archived(session: Session, ctx: TeamContext, project: tm.TeamProject, archived: bool,
                         *, actor_type: str, actor_id: str) -> dict[str, Any]:
    project = session.get(tm.TeamProject, project.id, with_for_update=True, populate_existing=True)
    if project is None:
        raise TeamNotFound("project not found", "team_project_not_found")
    if bool(project.archived_at) == archived:
        return {**project_view(session, project), "paused_autopilot_ids": []}
    project.archived_at = iso() if archived else None
    project.updated_at = iso()
    paused_ids: list[str] = []
    if archived:
        service = ctx.services.get("autopilots")
        for ap in session.scalars(select(tm.TeamAutopilot).where(
            tm.TeamAutopilot.project_id == project.id, tm.TeamAutopilot.execution_mode == "create_issue",
            tm.TeamAutopilot.status == "active",
        ).with_for_update()):
            paused_ids.append(ap.id)
            if service is not None:
                service.pause_for_archived_project(session, ap)
            else:
                ap.status = "paused"
                ap.pause_reason = "project_archived"
                ap.updated_at = iso()
    session.flush()
    view = project_view(session, project)
    _publish(session, "project:updated", {"project": view}, project.space_id, actor_type, actor_id)
    return {**view, "paused_autopilot_ids": paused_ids}


def delete_project(session: Session, ctx: TeamContext, project_id: str, *, actor_type: str, actor_id: str) -> None:
    row = _locked_project(session, project_id)
    access.require_project(session, row, access.for_actor(session, actor_type, actor_id))
    _require_delete_role(session, row.space_id, actor_type, actor_id)
    from awb_cp.team.issues import issue_view

    # 任务、对话、自动化解除关联后保留；资源、置顶随项目删除（Multica DeleteProject）。
    # 任务逐条改：要涨 revision 并发 issue:updated，开着这个任务的人才会刷新、不会拿旧版本去保存
    now = iso()
    for issue in list(session.scalars(select(tm.TeamIssue).where(tm.TeamIssue.project_id == row.id))):
        issue.project_id = None
        issue.revision = int(issue.revision) + 1
        issue.updated_at = now
        _publish(session, "issue:updated", {"issue": issue_view(session, issue), "issue_revision": int(issue.revision),
                                            "changes": ["project_id"]}, issue.space_id, actor_type, actor_id)
    for model in (tm.TeamChat, tm.TeamAutopilot, tm.TeamBlob):
        session.execute(update(model).where(model.project_id == row.id).values(project_id=None))
    from awb_cp.team.project_files import drop_resource_files

    for res in project_resources(session, row.id):
        if (res.ref_json or {}).get("source") == "shared":
            drop_resource_files(session, ctx, res.id)
    session.execute(delete(tm.TeamProjectResource).where(tm.TeamProjectResource.project_id == row.id))
    session.execute(delete(tm.TeamProjectSubscriber).where(tm.TeamProjectSubscriber.project_id == row.id))
    private_members = {row.id: [member.user_id for member in _members(session, row)]} if row.visibility == access.PRIVATE else None
    session.execute(delete(tm.TeamProjectMember).where(tm.TeamProjectMember.project_id == row.id))
    session.execute(delete(tm.TeamPin).where(tm.TeamPin.item_type == "project", tm.TeamPin.item_id == row.id))
    space_id = row.space_id
    session.delete(row)
    publish(session, "project:deleted", {"project_id": project_id}, space_id=space_id, actor_type=actor_type,
            actor_id=actor_id, deleted_projects=private_members)


def _new_repo(session: Session, ctx: TeamContext, project: tm.TeamProject, ref: dict[str, Any],
              actor_type: str, actor_id: str) -> dict[str, Any]:
    """``{"source": "new", "name"?, "blob_id"?}`` → 在空间连的 GitLab 上建仓库，存成普通 Git 资源。"""
    from awb_cp.team import gitlab_repos
    from awb_cp.team.blobs import read_blob

    name = _str(ref, "name") or project.title
    path = gitlab_repos.repo_path(name) or f"project-{project.id[-8:]}"
    files = None
    blob_id = _str(ref, "blob_id")
    if blob_id:
        blob = session.get(tm.TeamBlob, blob_id)
        if blob is None or blob.space_id != project.space_id or not access.allows_blob(
            session, blob, access.for_actor(session, actor_type, actor_id)):
            raise TeamError("blob_id must be a file uploaded to this team space", "team_invalid")
        if not blob.filename.lower().endswith(".zip"):
            raise TeamError("the uploaded file must be a .zip archive", "team_invalid")
        files = gitlab_repos.zip_files(read_blob(ctx, blob_id))
    conn = gitlab_repos.repo_connection(session, project.space_id)
    created = gitlab_repos.create_repo(conn, name=name[:255], path=path, files=files)
    return {"source": "git", "git_url": created["git_url"]}


def _insert_resource(
    session: Session, ctx: TeamContext, project: tm.TeamProject, fields: Any, actor_type: str, actor_id: str,
    position: int, *, fingerprint: str = "",
) -> tm.TeamProjectResource:
    if not isinstance(fields, dict):
        raise TeamError("resource must be an object", "team_invalid")
    kind = _str(fields, "kind")
    raw = fields.get("ref")
    if kind == "awb" and isinstance(raw, dict) and raw.get("source") == "new":
        ref = _new_repo(session, ctx, project, raw, actor_type, actor_id)
    else:
        ref = normalize_resource_ref(session, project.space_id, kind, raw)
    if kind == "ssh" and not fingerprint:
        _require_machine_role(session, project, actor_type, actor_id)  # 先判权限，再判重
    _check_duplicate(session, project.id, kind, ref)
    if fields.get("position") is not None:
        position = parse_int(fields["position"], "position", lo=-INT32_MAX)
    secret = None
    if kind == "ssh":
        secret = _ssh_secret(fields)
        if fingerprint:
            ref["ssh_fingerprint"] = fingerprint
        else:
            project_id = project.id
            lead = (project.lead_type, project.lead_id)
            secret = _prepare_machine(session, ctx, project, ref, secret, actor_type, actor_id)
            # The login probe released the transaction. Serialize with lead
            # changes before granting the project access to the remote machine.
            project = _locked_project(session, project_id)
            _require_machine_role(session, project, actor_type, actor_id)
            if lead != (project.lead_type, project.lead_id):
                raise TeamConflict("the project lead changed; review and retry", "team_ssh_project_lead_changed")
            _check_duplicate(session, project.id, kind, ref)
    row = tm.TeamProjectResource(
        id=new_id("tpr"),
        project_id=project.id,
        space_id=project.space_id,
        kind=kind,
        ref_json=ref,
        secret=secret,
        label=check_len(_str(fields, "label"), "label", 256),
        position=position,
        created_by=actor_id,
        created_at=iso(),
    )
    session.add(row)
    session.flush()
    if ref.get("source") == "shared" and isinstance(raw, dict) and _str(raw, "blob_id"):
        _seed_shared(session, ctx, project, row, _str(raw, "blob_id"), actor_type=actor_type, actor_id=actor_id)
    return row


def _seed_shared(session: Session, ctx: TeamContext, project: tm.TeamProject, row: tm.TeamProjectResource,
                 blob_id: str, *, actor_type: str, actor_id: str) -> None:
    """新加的共享文件夹带了本机文件夹（zip）：解开作初始内容。"""
    from awb_cp.team.blobs import read_blob
    from awb_cp.team.project_files import import_zip

    blob = session.get(tm.TeamBlob, blob_id)
    if (blob is None or blob.space_id != project.space_id or not blob.filename.lower().endswith(".zip")
            or not access.allows_blob(session, blob, access.for_actor(session, actor_type, actor_id))):
        raise TeamError("blob_id must be a .zip uploaded to this team space", "team_invalid")
    import_zip(session, ctx, row, read_blob(ctx, blob_id), actor_type=actor_type, actor_id=actor_id)


def add_resource(
    session: Session, ctx: TeamContext, project_id: str, *, actor_type: str, actor_id: str, fields: dict[str, Any]
) -> tm.TeamProjectResource:
    project = _get_project(session, project_id)
    row = _insert_resource(session, ctx, project, fields, actor_type, actor_id, len(project_resources(session, project.id)))
    _publish(session, "project_resource:created", {"project_id": project.id, "resource": resource_view(row)},
             project.space_id, actor_type, actor_id)
    return row


def update_resource(
    session: Session, ctx: TeamContext, resource_id: str, *, actor_type: str, actor_id: str, fields: dict[str, Any]
) -> tm.TeamProjectResource:
    """``ref`` 整体替换（重新校验），``kind`` 不能改。"""
    row = _get_resource(session, resource_id)
    if "ref" in fields:
        if row.kind == "ssh":
            # A directory-only edit must retain a fingerprint pinned by a
            # concurrent first read of a previously saved resource.
            session.refresh(row, with_for_update=True)
        ref = normalize_resource_ref(session, row.space_id, row.kind, fields["ref"])
        if (ref.get("source") == "shared") != ((row.ref_json or {}).get("source") == "shared"):
            # 共享文件夹里有文件：换成别的就丢了；要换就加一个新资源、删掉旧的
            raise TeamError("a shared folder cannot be turned into another kind of resource or back; add a new "
                            "resource instead", "team_invalid")
        project = _get_project(session, row.project_id)
        if row.kind == "ssh":
            _require_machine_role(session, project, actor_type, actor_id)  # 先判权限，再判重
        _check_duplicate(session, row.project_id, row.kind, ref, exclude_id=row.id)
        if row.kind == "ssh":
            old = dict(row.ref_json or {})
            same_login = all(old.get(k) == ref[k] for k in ("host", "port", "user", "auth"))
            supplied = _ssh_secret(fields)
            secret = _prepare_machine(session, ctx, project, ref, supplied,
                                      actor_type, actor_id, keep=(row.secret or "") if same_login else "")
            if same_login and not supplied and old.get("ssh_fingerprint"):
                ref["ssh_fingerprint"] = old["ssh_fingerprint"]
            row.secret = secret
        row.ref_json = ref
    if "label" in fields:
        row.label = check_len(_str(fields, "label"), "label", 256)
    if fields.get("position") is not None:
        row.position = parse_int(fields["position"], "position", lo=-INT32_MAX)
    session.flush()
    _publish(session, "project_resource:updated", {"project_id": row.project_id, "resource": resource_view(row)},
             row.space_id, actor_type, actor_id)
    return row


def remove_resource(session: Session, ctx: TeamContext, resource_id: str, *, actor_type: str, actor_id: str) -> None:
    row = _get_resource(session, resource_id)
    project_id, space_id = row.project_id, row.space_id
    if (row.ref_json or {}).get("source") == "shared":
        from awb_cp.team.project_files import drop_resource_files

        drop_resource_files(session, ctx, row.id)
    session.delete(row)
    _publish(session, "project_resource:deleted", {"project_id": project_id, "resource_id": resource_id},
             space_id, actor_type, actor_id)


# ---------------------------------------------------------------------------
# 路由
# ---------------------------------------------------------------------------


_PROJECT_SORT_DIRECTIONS = {"name": "asc", "priority": "desc", "status": "asc", "progress": "desc",
                            "start_date": "asc", "due_date": "asc", "created_at": "desc", "last_activity_at": "desc"}


def list_projects(session: Session, space_id: str, principals: access.Principals, params: Any) -> list[dict[str, Any]]:
    P, I = tm.TeamProject, tm.TeamIssue

    def values(key: str) -> list[str]:
        raw = params.getlist(key) if hasattr(params, "getlist") else params.get(key, [])
        return [item.strip() for value in (raw if isinstance(raw, list) else [raw]) if value
                for item in value.split(",") if item.strip()]

    stmt = select(P).where(P.space_id == space_id, access.predicate(principals))
    if str(params.get("archived") or "").lower() in ("true", "only"):
        stmt = stmt.where(P.archived_at.is_not(None))
    elif str(params.get("include_archived") or "").lower() != "true":
        stmt = stmt.where(P.archived_at.is_(None))
    if statuses := values("status"):
        for status in statuses:
            _enum(status, "status", PROJECT_STATUSES)
        stmt = stmt.where(P.status.in_(statuses))
    if priorities := values("priority"):
        for priority in priorities:
            _enum(priority, "priority", PRIORITIES)
        stmt = stmt.where(P.priority.in_(priorities))
    if leads := values("lead"):
        conditions = []
        for lead in leads:
            if lead == "none":
                conditions.append(P.lead_id.is_(None))
            else:
                kind, _, uid = lead.partition(":")
                if kind not in (ACTOR_MEMBER, ACTOR_EMPLOYEE) or not 1 <= len(uid) <= 64:
                    raise TeamError("lead must be member:<id>, employee:<id> or none", "team_invalid")
                conditions.append((P.lead_type == kind) & (P.lead_id == uid))
        stmt = stmt.where(or_(*conditions))
    if text := str(params.get("q") or "").strip().lower():
        stmt = stmt.where(or_(func.lower(P.title).contains(text, autoescape=True),
                              func.lower(P.description).contains(text, autoescape=True)))
    sort = params.get("sort") or "created_at"
    _enum(sort, "sort", tuple(_PROJECT_SORT_DIRECTIONS))
    direction = _enum(params.get("direction") or _PROJECT_SORT_DIRECTIONS[sort], "direction", ("asc", "desc"))
    rows = list(session.scalars(stmt.order_by(P.created_at.desc(), P.id.desc())))
    if not rows:
        return []
    ids = [row.id for row in rows]
    stats, counts = _issue_stats(session, space_id, ids), _resource_counts(session, ids)
    activity = dict(session.execute(select(I.project_id, func.max(I.last_activity_at))
                                    .where(I.project_id.in_(ids)).group_by(I.project_id)).all())
    views = [_view(row, stats.get(row.id, (0, 0, 0)), counts.get(row.id, 0), activity.get(row.id)) for row in rows]

    def sort_value(view: dict[str, Any]) -> Any:
        if sort == "name":
            return view["title"].casefold()
        if sort == "priority":
            return len(PRIORITIES) - PRIORITIES.index(view["priority"])
        if sort == "status":
            return PROJECT_STATUSES.index(view["status"])
        if sort == "progress":
            active = view["issue_count"] - view["cancelled_count"]
            return view["done_count"] / active if active else 0
        return view[sort]

    views.sort(key=lambda view: (view["title"].casefold(), view["id"]))
    present = [view for view in views if sort_value(view) is not None]
    missing = [view for view in views if sort_value(view) is None]
    present.sort(key=sort_value, reverse=direction == "desc")
    offset = parse_int(params.get("offset") or 0, "offset", lo=0)
    limit = parse_int(params["limit"], "limit", lo=1, hi=200) if params.get("limit") is not None else None
    return (present + missing)[offset:offset + limit if limit is not None else None]


def _preferences(body: dict[str, Any]) -> dict[str, Any]:
    enum_fields = {
        "mode": ("table", "board"), "group": ("none", "status", "priority", "lead"),
        "dir": ("asc", "desc"), "sort": tuple(_PROJECT_SORT_DIRECTIONS),
    }
    values = {key: _enum(body.get(key), key, allowed) for key, allowed in enum_fields.items()}
    hidden, filters = body.get("hidden"), body.get("filters")
    columns = ("priority", "progress", "lead", "issues", "created_at", "start_date", "due_date", "last_activity_at")
    if not isinstance(hidden, list) or any(column not in columns for column in hidden):
        raise TeamError("invalid hidden project columns", "team_project_preferences_invalid")
    if not isinstance(filters, dict) or set(filters) - {"status", "priority", "lead"}:
        raise TeamError("invalid project filters", "team_project_preferences_invalid")
    for name, choices in filters.items():
        limit = 80 if name == "lead" else 16
        if not isinstance(choices, list) or len(choices) > 200 or any(
                not isinstance(item, str) or not 1 <= len(item) <= limit for item in choices):
            raise TeamError("invalid project filter options", "team_project_preferences_invalid")
    return {**{key: values[key] for key in enum_fields}, "hidden": list(dict.fromkeys(hidden)), "filters": filters}


def register(router: APIRouter, ctx: TeamContext) -> None:
    import sys

    ctx.services["projects"] = sys.modules[__name__]
    current_user = user_dependency(ctx)

    def as_member(user: dict[str, Any]) -> dict[str, str]:
        return {"actor_type": ACTOR_MEMBER, "actor_id": user["id"]}

    @router.get("/v1/spaces/{space_id}/projects")
    def list_projects_route(space_id: str, request: Request, user: dict[str, Any] = Depends(current_user)) -> Any:
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            return ok(list_projects(session, space_id, access.member(user["id"]), request.query_params))

    @router.get("/v1/spaces/{space_id}/projects/preferences")
    def get_project_preferences(space_id: str, user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            row = session.get(tm.TeamProjectPreference, (space_id, user["id"]))
            return ok(row.config_json if row else None)

    @router.put("/v1/spaces/{space_id}/projects/preferences")
    def set_project_preferences(space_id: str, body: dict = Body(...), user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            config = _preferences(body)
            session.get(tm.TeamMember, (space_id, user["id"]), with_for_update=True, populate_existing=True)
            row = session.get(tm.TeamProjectPreference, (space_id, user["id"]), with_for_update=True, populate_existing=True)
            if row is None:
                row = tm.TeamProjectPreference(space_id=space_id, user_id=user["id"])
                session.add(row)
            row.config_json = config
            publish(session, "project_preferences:changed", {}, space_id=space_id, user_id=user["id"])
            return ok(config)

    @router.post("/v1/spaces/{space_id}/projects")
    def create_project_route(
        space_id: str, body: dict[str, Any] = Body(default_factory=dict), user: dict[str, Any] = Depends(current_user)
    ) -> Any:
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            row = create_project(session, ctx, space_id=space_id, fields=body, allow_solo_source=True, **as_member(user))
            view = project_view(session, row)
            if body.get("resources"):
                view["resources"] = [resource_view(r) for r in project_resources(session, row.id)]
            return ok(view)

    @router.get("/v1/projects/{project_id}")
    def get_project_route(project_id: str, user: dict[str, Any] = Depends(current_user)) -> Any:
        with ctx.session() as session:
            return ok(project_view(session, _load_project(session, project_id, user["id"])))

    @router.get("/v1/projects/{project_id}/progress")
    def project_progress_route(project_id: str, user: dict[str, Any] = Depends(current_user)) -> Any:
        with ctx.session() as session:
            return ok(project_progress(session, _load_project(session, project_id, user["id"])))

    @router.get("/v1/projects/{project_id}/activity")
    def project_activity_route(project_id: str, before: str | None = None,
                               user: dict[str, Any] = Depends(current_user)) -> Any:
        with ctx.session() as session:
            row = _load_project(session, project_id, user["id"])
            return ok(project_activity(session, row, access.member(user["id"]), before))

    @router.api_route("/v1/projects/{project_id}", methods=["PUT", "PATCH"])
    def update_project_route(
        project_id: str, body: dict[str, Any] = Body(default_factory=dict), user: dict[str, Any] = Depends(current_user)
    ) -> Any:
        with ctx.session() as session:
            _load_project(session, project_id, user["id"])
            return ok(project_view(session, update_project(session, ctx, project_id, fields=body, **as_member(user))))

    @router.put("/v1/projects/{project_id}/archive")
    def archive_project_route(project_id: str, body: dict[str, Any] = Body(...),
                              user: dict[str, Any] = Depends(current_user)) -> Any:
        if not isinstance(body.get("archived"), bool):
            raise TeamError("archived must be a boolean", "team_project_archive_invalid")
        with ctx.session() as session:
            project = _load_project(session, project_id, user["id"])
            return ok(set_project_archived(session, ctx, project, body["archived"], **as_member(user)))

    @router.delete("/v1/projects/{project_id}")
    def delete_project_route(project_id: str, user: dict[str, Any] = Depends(current_user)) -> Any:
        with ctx.session() as session:
            _load_project(session, project_id, user["id"])
            delete_project(session, ctx, project_id, **as_member(user))
            return ok({"id": project_id, "deleted": True})

    @router.get("/v1/projects/{project_id}/members")
    def list_project_members(project_id: str, user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            project = _load_project(session, project_id, user["id"])
            return ok(_member_payload(project, _members(session, project)))

    @router.post("/v1/projects/{project_id}/members")
    def add_project_members(project_id: str, body: dict = Body(...), user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            return ok(add_members(session, project_id, body.get("user_ids"), user["id"]))

    @router.delete("/v1/projects/{project_id}/members/{member_id}")
    def remove_project_member(project_id: str, member_id: str, user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            return ok(remove_member(session, project_id, member_id, user["id"]))

    def require_owner(session: Session, space_id: str, user_id: str) -> None:
        if require_member(session, space_id, user_id) != ROLE_OWNER:
            raise TeamForbidden("only team space owners can recover private projects", "team_project_owner_required")

    @router.get("/v1/spaces/{space_id}/private-projects")
    def list_private_projects(space_id: str, user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            require_owner(session, space_id, user["id"])
            P, M = tm.TeamProject, tm.TeamProjectMember
            projects = list(session.scalars(select(P).where(P.space_id == space_id, P.visibility == access.PRIVATE)
                                            .order_by(P.created_at.desc())))
            members: dict[str, list[str]] = {project.id: [] for project in projects}
            for pid, uid in session.execute(select(M.project_id, M.user_id)
                    .join(tm.TeamMember, (tm.TeamMember.space_id == M.space_id) & (tm.TeamMember.user_id == M.user_id))
                    .where(M.project_id.in_(members)).order_by(M.created_at, M.user_id)):
                members[pid].append(uid)
            return ok([{"id": p.id, "title": p.title, "icon": p.icon, "lead_type": p.lead_type,
                        "lead_id": p.lead_id, "archived_at": p.archived_at, "created_at": p.created_at,
                        "member_ids": members[p.id], "is_member": user["id"] in members[p.id]} for p in projects])

    @router.post("/v1/spaces/{space_id}/private-projects/{project_id}/join")
    def join_private_project(space_id: str, project_id: str, user: dict = Depends(current_user)) -> Any:
        with ctx.session() as session:
            uid = user["id"]
            require_owner(session, space_id, uid)
            project = _locked_project(session, project_id)
            if project.space_id != space_id or project.visibility != access.PRIVATE:
                raise TeamNotFound("private project not found", "team_project_not_found")
            previous = _members(session, project)
            added = _add_members(session, project, [uid], uid)
            if added:
                session.flush()
                _members_changed(session, project, uid, added)
                from awb_cp.team.inbox import notify
                for row in previous:
                    notify(session, space_id=space_id, recipient_id=row.user_id, type="project_owner_joined",
                           actor_type=ACTOR_MEMBER, actor_id=uid, title=project.title,
                           details={"project_id": project.id})
            return ok(project_view(session, project))

    @router.post("/v1/spaces/{space_id}/project-ssh-directories")
    def project_ssh_directories(space_id: str, body: dict[str, Any] = Body(...),
                                user: dict[str, Any] = Depends(current_user)) -> Any:
        from awb_cp.team.employees import _node

        user_id = user["id"]
        project_id = _str(body, "project_id")
        resource_id = _str(body, "resource_id")
        with ctx.session() as session:
            require_member(session, space_id, user_id)
            if project_id:
                project = _load_project(session, project_id, user_id)
                if project.space_id != space_id:
                    raise TeamNotFound("project not found", "team_project_not_found")
                _require_machine_role(session, project, ACTOR_MEMBER, user_id, action="browse")
            if "source_host_id" in body:
                if resource_id:
                    raise TeamError("Solo SSH sources can only be used when adding a machine", "team_invalid")
                session.commit()
                body = _resolve_solo_ssh_source(ctx, user_id, body)
            ref = normalize_resource_ref(session, space_id, "ssh", body.get("ref"))
            secret = _ssh_secret(body)
            fingerprint = ""
            if resource_id:
                row = _load_resource(session, resource_id, user_id)
                if not project_id or row.project_id != project_id or row.kind != "ssh":
                    raise TeamNotFound("project resource not found", "team_project_resource_not_found")
                saved = row.ref_json
                if all(ref[key] == saved.get(key) for key in ("host", "port", "user", "auth")):
                    if not secret:
                        secret = row.secret
                    fingerprint = saved.get("ssh_fingerprint", "")
            if not secret:
                raise TeamError("SSH login is required", "team_invalid")

        path = check_len(_str(body, "path"), "path", 4096)
        if "\x00" in path or (path != "~" and not path.startswith("/")):
            raise TeamError("SSH path must be absolute or ~", "team_invalid")
        result = _node(ctx, user_id, "team_project_ssh_files", {
            "host": {"id": ref["host_id"], **{key: ref[key] for key in ("host", "port", "user", "auth")}},
            "secret": secret,
            "root": "" if path == "~" else path,
            "path": "",
            "action": "list",
            "max_bytes": 0,
            "fingerprint": fingerprint,
        }, timeout=45)
        if result.get("error") == "host_key_changed":
            raise TeamError("SSH host key changed", "team_project_ssh_host_key_changed", status=502)
        if result.get("error"):
            raise TeamError("could not list SSH directories", "team_project_ssh_unavailable", status=502)
        return ok({"path": result["path"],
                   "entries": [{"name": entry["name"], "type": "dir"}
                               for entry in result["entries"] if entry["kind"] == "dir"]})

    @router.get("/v1/projects/{project_id}/resources")
    def list_resources_route(project_id: str, user: dict[str, Any] = Depends(current_user)) -> Any:
        with ctx.session() as session:
            row = _load_project(session, project_id, user["id"])
            return ok([resource_view(r) for r in project_resources(session, row.id)])

    @router.post("/v1/projects/{project_id}/resources")
    def create_resource_route(
        project_id: str, body: dict[str, Any] = Body(default_factory=dict), user: dict[str, Any] = Depends(current_user)
    ) -> Any:
        with ctx.session() as session:
            project = _load_project(session, project_id, user["id"])
            if _str(body, "kind") == "ssh" and "source_host_id" in body:
                _require_machine_role(session, project, ACTOR_MEMBER, user["id"])
                session.commit()
                body = _resolve_solo_ssh_source(ctx, user["id"], body)
                _load_project(session, project_id, user["id"])
            return ok(resource_view(add_resource(session, ctx, project_id, fields=body, **as_member(user))))

    @router.api_route("/v1/project-resources/{resource_id}", methods=["PUT", "PATCH"])
    def update_resource_route(
        resource_id: str, body: dict[str, Any] = Body(default_factory=dict), user: dict[str, Any] = Depends(current_user)
    ) -> Any:
        with ctx.session() as session:
            _load_resource(session, resource_id, user["id"])
            return ok(resource_view(update_resource(session, ctx, resource_id, fields=body, **as_member(user))))

    @router.delete("/v1/project-resources/{resource_id}")
    def delete_resource_route(resource_id: str, user: dict[str, Any] = Depends(current_user)) -> Any:
        with ctx.session() as session:
            _load_resource(session, resource_id, user["id"])
            remove_resource(session, ctx, resource_id, **as_member(user))
            return ok({"id": resource_id, "deleted": True})
