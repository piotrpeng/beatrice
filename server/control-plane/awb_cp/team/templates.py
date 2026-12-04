"""第 31 项：团队模板（ADR-0026，参照 Paperclip Ready-Made Teams）。

- ``POST /team/v1/spaces/{id}/templates``          owner / admin 选对象发布 → 存快照（``content_json``），第 1 版
- ``POST /team/v1/templates/{id}/versions``        来源团队空间 owner / admin 重新选对象，快照换新、版本加 1
- ``GET  /team/v1/templates?mine=``                 全公司已发布的（任何登录的真人）；``mine=1`` 带上自己发布的已撤回
- ``GET  /team/v1/templates/{id}``                  详情（快照内容、``needs`` 依赖、来源选择）
- ``POST /team/v1/templates/{id}/withdraw``         发布人或来源团队空间 owner / admin
- ``POST /team/v1/templates/{id}/preview``          ``{space_id}`` → 每项建议名、撞名的已有对象、依赖；本空间可接上的对象
- ``POST /team/v1/templates/{id}/install``          ``{space_id, items: {key: create|use|skip}}`` → 一个事务里新建
- ``GET  /team/v1/spaces/{id}/template-installs``   本空间的安装记录，每项现在还在不在
- ``POST /team/v1/template-installs/{id}/undo``     撤销：没被用起来的删掉，用起来的留下并写明原因

快照按白名单抄字段，对象之间用模板内 key（``e1`` / ``s1`` / ``q1`` / ``p1`` / ``a1`` / ``g1`` / ``w1``）互相引用。
模板从不保存环境变量值（只留键名）、MCP 配置、自定义启动参数、GitLab 令牌 / VCS 连接、SSH 主机、项目资源、记忆、
Access 指定成员名单、真人 ID、Webhook 触发器与密钥。

实时：``template:published|updated|withdrawn`` 发到来源团队空间；``template:installed|install_undone`` 发到目标团队
空间，安装、撤销另照各对象既有的 ``*:created`` / ``*:deleted``。数字员工的 ``template_*`` 工具在文件末尾注册。
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Body, Depends, Query
from sqlalchemy import func, or_, select, true, update
from sqlalchemy.orm import Session

from awb_cp import avatar_store, models as cm
from awb_cp.team import employees, models as tm, project_access as access, projects, skills, squads, template_extras, workflows
from awb_cp.team.core import (
    ACTOR_EMPLOYEE,
    ACTOR_MEMBER,
    ACTOR_SQUAD,
    ROLE_ADMIN,
    ROLE_OWNER,
    RunIdentity,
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
    publish,
    require_admin,
    require_member,
    user_dependency,
)
from awb_cp.team.statuses import BUILTIN_CATEGORY

#: 快照里的对象种类（顺序即安装顺序：被引用的先建）
KINDS = ("skill_labels", "skills", "employees", "squads", "workflows", "labels", "quick_actions", "views", "autopilots")
PREFIX = {"employees": "e", "skills": "s", "squads": "q", "projects": "p", "autopilots": "a", "goals": "g",
          "workflows": "w", "labels": "l", "skill_labels": "sl", "quick_actions": "qa", "views": "v"}
#: kind → (表, 主键列, 名称列)
MODEL = {
    "employees": (tm.TeamEmployee, "user_id", "name"),
    "skills": (tm.TeamSkill, "id", "name"),
    "squads": (tm.TeamSquad, "id", "name"),
    "projects": (tm.TeamProject, "id", "title"),
    "autopilots": (tm.TeamAutopilot, "id", "title"),
    "workflows": (tm.TeamWorkflow, "id", "name"),
    "quick_actions": (tm.TeamQuickAction, "id", "name"),
    "skill_labels": (tm.TeamLabel, "id", "name"),
    "labels": (tm.TeamLabel, "id", "name"),
    "views": (tm.TeamIssueView, "id", "name"),
    "goals": (tm.TeamGoal, "id", "title"),
}
#: 能「用本空间已有的」接上的种类；自动化只能新建或不装
LEGACY_KINDS = ("skills", "employees", "squads", "projects", "autopilots", "goals")
USABLE = ("skill_labels", "skills", "employees", "squads", "workflows", "labels", "quick_actions", "views")
NAME_LIMITS = {"workflows": 64, "quick_actions": 32, "labels": 64, "skill_labels": 64, "views": 80}
MAX_NAME = 128
#: 和桌面「发布模板」弹窗的输入上限一致
MAX_DESCRIPTION = 2000
INSTALL_PAUSE_REASON = "template_install"


def _install_kinds(content: dict[str, Any]) -> tuple[str, ...]:
    """已发布快照保留发布时的安装内容；下一次发布使用当前种类。"""
    return LEGACY_KINDS if "projects" in content or "goals" in content else KINDS


def _usable_kinds(content: dict[str, Any]) -> tuple[str, ...]:
    return ("skills", "employees", "squads", "projects") if _install_kinds(content) == LEGACY_KINDS else USABLE


def _singular(kind: str) -> str:
    return kind[:-1]


def _text(raw: Any, field: str, limit: int | None = None, *, required: bool = False) -> str:
    if raw is None:
        raw = ""
    if not isinstance(raw, str):
        raise TeamError(f"{field} must be a string", "template_invalid")
    value = raw.strip()
    if required and not value:
        raise TeamError(f"{field} is required", "template_invalid")
    if limit is not None and len(value) > limit:
        raise TeamError(f"{field} must be {limit} characters or fewer", "template_invalid")
    return value


def _ids(raw: Any, field: str) -> list[str]:
    if raw is None:
        return []
    if not isinstance(raw, list) or not all(isinstance(x, str) for x in raw):
        raise TeamError(f"{field} must be a list of ids", "template_invalid")
    return list(dict.fromkeys(raw))


def _object_scope(kind: str, space_id: str, principals: access.Principals) -> Any:
    if kind == "projects":
        return access.predicate(principals)
    if kind == "autopilots":
        return access.project_reference(space_id, tm.TeamAutopilot.project_id, principals)
    if kind == "workflows":
        return tm.TeamWorkflow.is_default.is_(False)
    if kind in template_extras.LABEL_TYPES:
        return tm.TeamLabel.resource_type == template_extras.LABEL_TYPES[kind]
    if kind == "quick_actions":
        return (tm.TeamQuickAction.visibility == "public") & (tm.TeamQuickAction.status == "active")
    if kind == "views":
        return (tm.TeamIssueView.shared.is_(True)
                & (func.coalesce(tm.TeamIssueView.config_json["scope"].as_string(), "issues") == "issues"))
    return true()


# ---------------------------------------------------------------------------
# 发布：快照
# ---------------------------------------------------------------------------


def build_snapshot(session: Session, space_id: str, body: dict[str, Any],
                   principals: access.Principals) -> dict[str, Any]:
    """按选中的对象生成快照，跨对象引用转成模板内的 key。"""
    if "goal_ids" in body or "project_ids" in body:
        raise TeamError("projects and goals cannot be published in a template", "template_invalid")
    rows: dict[str, list[Any]] = {}
    for kind in KINDS:
        field = f"{_singular(kind)}_ids"
        ids = _ids(body.get(field), field)
        model, pk, _ = MODEL[kind]
        found = {getattr(r, pk): r for r in session.scalars(
            select(model).where(getattr(model, pk).in_(ids), model.space_id == space_id,
                                _object_scope(kind, space_id, principals)))} if ids else {}
        if missing := [i for i in ids if i not in found]:
            raise TeamError(f"{field}: {missing[0]} is not in this team space", "template_invalid")
        rows[kind] = [found[i] for i in ids]
    # 头像对象丢了还照发，空头像就永久进了模板：先让人把头像传回来
    if lost := [r.name for kind in ("employees", "squads") for r in rows[kind] if avatar_store.is_lost(session, r)]:
        raise TeamError(f"avatar lost from object storage, upload it again: {', '.join(lost)}",
                        "template_avatar_lost", data={"names": lost})
    keys = {(kind, getattr(r, MODEL[kind][1])): f"{PREFIX[kind]}{n}"
            for kind in KINDS for n, r in enumerate(rows[kind], 1)}
    missing: list[dict[str, Any]] = []

    def name_of(kind: str, obj_id: str) -> str:
        model, pk, attr = MODEL[kind]
        name = session.scalar(select(getattr(model, attr)).where(getattr(model, pk) == obj_id,
                              model.space_id == space_id, _object_scope(kind, space_id, principals)))
        return name or obj_id

    def ref(kind: str, obj_id: str | None, by_kind: str, by_row: Any, *, required: bool) -> str | None:
        if not obj_id:
            return None
        key = keys.get((kind, obj_id))
        if key is None and required:
            pk, attr = MODEL[by_kind][1], MODEL[by_kind][2]
            missing.append({"kind": _singular(kind), "id": obj_id, "name": name_of(kind, obj_id),
                            "required_by": {"kind": _singular(by_kind), "id": getattr(by_row, pk),
                                            "name": getattr(by_row, attr)}})
        return key

    def owner_ref(a_type: str, a_id: str, by_kind: str, by_row: Any) -> dict[str, Any]:
        kind = "squads" if a_type == ACTOR_SQUAD else "employees"
        return {"type": a_type, "key": ref(kind, a_id, by_kind, by_row, required=True)}

    content: dict[str, Any] = {kind: [] for kind in KINDS}
    skill_labels = skills._labels(session, [s.id for s in rows["skills"]])
    for s in rows["skills"]:
        files = session.scalars(select(tm.TeamSkillFile).where(tm.TeamSkillFile.skill_id == s.id)
                                .order_by(tm.TeamSkillFile.path))
        content["skills"].append({"key": keys[("skills", s.id)], "name": s.name, "description": s.description,
                                  "label_keys": [ref("skill_labels", label["id"], "skills", s, required=True)
                                                 for label in skill_labels.get(s.id, [])],
                                  "content": s.content, "files": [{"path": f.path, "content": f.content} for f in files]})
    for e in rows["employees"]:
        mounted = list(session.scalars(select(tm.TeamEmployeeSkill.skill_id).where(
            tm.TeamEmployeeSkill.employee_id == e.user_id, tm.TeamEmployeeSkill.enabled.is_(True))))
        content["employees"].append({
            "key": keys[("employees", e.user_id)], "name": e.name, "avatar": e.avatar, "description": e.description,
            "instructions": e.instructions, "starters": list(e.starters_json or []), "engine": e.engine,
            "effort": e.effort, "max_concurrent": int(e.max_concurrent), "access": e.access,
            "memory_enabled": bool(e.memory_enabled),
            "ssh_enabled": bool(e.ssh_enabled), "docs_enabled": bool(e.docs_enabled),
            "host_enabled": bool(e.host_enabled),
            # 挂着的 Skill 没选进模板就是缺件（员工装起来少了能力），和小队成员一样报 template_incomplete
            "skill_keys": [k for sid in mounted if (k := ref("skills", sid, "employees", e, required=True))],
            "env_keys": sorted(e.custom_env_json or {}),
        })
    for q in rows["squads"]:
        members = session.scalars(select(tm.TeamSquadMember).where(
            tm.TeamSquadMember.squad_id == q.id, tm.TeamSquadMember.member_type == ACTOR_EMPLOYEE,
            tm.TeamSquadMember.member_id != q.leader_id).order_by(tm.TeamSquadMember.created_at))
        content["squads"].append({
            "key": keys[("squads", q.id)], "name": q.name, "description": q.description,
            "instructions": q.instructions, "avatar": q.avatar,
            "leader_key": ref("employees", q.leader_id, "squads", q, required=True),
            "members": [{"employee_key": ref("employees", m.member_id, "squads", q, required=True), "role": m.role}
                        for m in members],
        })
    for wf in rows["workflows"]:
        content["workflows"].append(_workflow_snapshot(session, wf, keys[("workflows", wf.id)], ref))
    for kind in ("quick_actions", "labels", "skill_labels", "views"):
        for obj in rows[kind]:
            content[kind].append(template_extras.snapshot(session, kind, obj, keys, ref, principals,
                                                         content["workflows"]))
    for a in rows["autopilots"]:
        triggers = session.scalars(select(tm.TeamAutopilotTrigger).where(
            tm.TeamAutopilotTrigger.autopilot_id == a.id, tm.TeamAutopilotTrigger.kind == "schedule")
            .order_by(tm.TeamAutopilotTrigger.created_at))
        content["autopilots"].append({
            "key": keys[("autopilots", a.id)], "title": a.title, "description": a.description,
            "assignee": owner_ref(a.assignee_type, a.assignee_id, "autopilots", a),
            "execution_mode": a.execution_mode, "issue_title_template": a.issue_title_template,
            "bindings": ([{"key": "project", "kind": "project", "name": "project", "required": False}]
                         if a.project_id else []),
            "triggers": [{"label": t.label, "cron_expression": t.cron_expression, "timezone": t.timezone,
                          "enabled": bool(t.enabled)} for t in triggers],
        })
    if missing:
        names = "; ".join(f"{m['kind']} {m['name']!r} (needed by {m['required_by']['kind']} "
                          f"{m['required_by']['name']!r})" for m in missing)
        raise TeamError(f"add these to the template too: {names}", "template_incomplete", data={"missing": missing})
    return content


def _workflow_snapshot(session: Session, wf: tm.TeamWorkflow, key: str, ref: Any) -> dict:
    catalog = workflows.status_map(session, wf.space_id)
    steps = []
    bindings = {}
    for step in workflows.flow_of(wf).steps:
        handler = step["handler"]
        typ = handler["type"]
        if typ in (ACTOR_EMPLOYEE, ACTOR_SQUAD):
            target = ref(f"{typ}s", handler["id"], "workflows", wf, required=True)
            handler = {"type": typ, f"{typ}_key": target}
        elif typ == ACTOR_MEMBER:
            slot = bindings.setdefault(handler["id"], f"member{len(bindings) + 1}")
            handler = {"type": typ, "binding": slot}
        out: dict[str, Any] = {
            "status_key": step["status_key"],
            "handler": handler,
            "instructions": step.get("instructions", ""),
        }
        status = catalog.get(step["status_key"])
        if step["status_key"] not in BUILTIN_CATEGORY and status is not None:
            out["status"] = {"name": status.name, "category": status.category, "color": status.color}
        for ref_key in ("next_status_key", "back_status_key"):
            if step.get(ref_key):
                out[ref_key] = step[ref_key]
        steps.append(out)
    return {"key": key, "name": wf.name, "description": wf.description, "steps": steps,
            "bindings": [{"key": slot, "kind": "member", "name": ", ".join(
                step.get("status", {}).get("name", step["status_key"]) for step in steps
                if step["handler"].get("binding") == slot), "required": False} for slot in bindings.values()]}


def _summary(content: dict[str, Any]) -> dict[str, int]:
    return {kind: len(content.get(kind) or []) for kind in KINDS}


# ---------------------------------------------------------------------------
# 视图、权限
# ---------------------------------------------------------------------------


def template_view(session: Session, row: tm.TeamTemplate, *, detail: bool = False) -> dict[str, Any]:
    space = session.get(tm.TeamSpace, row.source_space_id)
    view = {
        "id": row.id, "name": row.name, "description": row.description,
        "source_space_id": row.source_space_id, "source_space_name": space.name if space else "",
        "published_by": row.published_by, "published_by_name": display_name(session, row.published_by),
        "status": row.status, "summary": dict(row.summary_json or {}), "install_count": int(row.install_count),
        "version": int(row.version),
        "withdrawn_at": row.withdrawn_at, "withdrawn_by": row.withdrawn_by,
        "created_at": row.created_at, "updated_at": row.updated_at,
    }
    if detail:
        view["content"] = row.content_json
        view["needs"] = needs_of(row.content_json or {})
        # 发布时选的对象，来源团队空间里「发布新版本」预先勾上；存量模板没有
        view["source_ids"] = row.source_ids_json or {}
    return view


def _can_withdraw(session: Session, row: tm.TeamTemplate, user_id: str) -> bool:
    return row.published_by == user_id or member_role(session, row.source_space_id, user_id) in (ROLE_OWNER, ROLE_ADMIN)


def _load(session: Session, template_id: str, user_id: str) -> tm.TeamTemplate:
    """已撤回的从库里消失：只有发布人和来源团队空间 owner / admin 还看得见。"""
    row = session.get(tm.TeamTemplate, template_id)
    if row is None or (row.status != "published" and not _can_withdraw(session, row, user_id)):
        raise TeamNotFound("template not found", "template_not_found")
    return row


def _published(session: Session, template_id: str, user_id: str) -> tm.TeamTemplate:
    row = _load(session, template_id, user_id)
    if row.status != "published":
        raise TeamNotFound("template not found", "template_not_found")
    return row


# ---------------------------------------------------------------------------
# 预览与安装
# ---------------------------------------------------------------------------


def _name_field(kind: str) -> str:
    return MODEL[kind][2]


def _taken(session: Session, space_id: str, kind: str, principals: access.Principals) -> set[str]:
    model, _, attr = MODEL[kind]
    q = select(getattr(model, attr)).where(model.space_id == space_id, _object_scope(kind, space_id, principals))
    if kind == "employees":
        q = q.where(model.deleted_at.is_(None))  # 删掉的员工把名字让出来（已归档的照旧占着）
    elif kind == "squads":
        q = q.where(model.archived_at.is_(None))
    elif kind == "autopilots":
        q = q.where(model.status != "archived")
    return set(session.scalars(q))


def _existing(session: Session, space_id: str, kind: str, principals: access.Principals) -> list[dict[str, str]]:
    """目标空间里能被「用已有的」接上的对象：没归档、没删的。"""
    model, pk, attr = MODEL[kind]
    q = select(getattr(model, pk), getattr(model, attr)).where(model.space_id == space_id,
                                                             _object_scope(kind, space_id, principals))
    if kind == "employees":
        q = q.where(model.deleted_at.is_(None), model.archived_at.is_(None))
    elif kind == "squads":
        q = q.where(model.archived_at.is_(None))
    return [{"id": i, "name": n} for i, n in session.execute(q.order_by(getattr(model, attr)))]


def needs_of(content: dict[str, Any]) -> dict[str, list[str]]:
    """新建每个对象时必须保留或映射的模板项。"""
    out: dict[str, list[str]] = {}

    def put(key: str, refs: list[Any]) -> None:
        out[key] = list(dict.fromkeys(r for r in refs if r))

    for skill in content.get("skills") or []:
        if skill.get("label_keys"):
            put(skill["key"], skill["label_keys"])
    for employee in content.get("employees") or []:
        if employee.get("skill_keys"):
            put(employee["key"], employee["skill_keys"])
    for q in content.get("squads") or []:
        put(q["key"], [q.get("leader_key"), *(m.get("employee_key") for m in q.get("members") or [])])
    for a in content.get("autopilots") or []:
        put(a["key"], [(a.get("assignee") or {}).get("key")])
    if "workflows" in _install_kinds(content):
        for w in content.get("workflows", []):
            handlers = [step["handler"] for step in w["steps"]]
            put(w["key"], [h.get("employee_key") or h.get("squad_key") for h in handlers])
    for kind in ("quick_actions", "views"):
        for obj in content.get(kind) or []:
            put(obj["key"], template_extras.needs(obj))
    for g in content.get("goals") or []:
        put(g["key"], [(g.get("owner") or {}).get("key")])
    return out


def plan(session: Session, space_id: str, content: dict[str, Any], principals: access.Principals) -> list[dict[str, Any]]:
    """与目标团队空间里可见的对象或本模板中已分配的名字重复时，建议「名称 (2)」。"""
    items = []
    for kind in _install_kinds(content):
        occupied = {v.casefold() for v in _taken(session, space_id, kind, principals)}
        for obj in content.get(kind) or []:
            name = obj[_name_field(kind)]
            new, n = name, 2
            while new.casefold() in occupied:
                suffix = f" ({n})"
                new, n = name[:NAME_LIMITS.get(kind, MAX_NAME) - len(suffix)] + suffix, n + 1
            occupied.add(new.casefold())
            items.append({"kind": _singular(kind), "key": obj["key"], "name": name, "new_name": new,
                          "conflict": new != name})
    return items


def preview(session: Session, space_id: str, row: tm.TeamTemplate, principals: access.Principals) -> dict[str, Any]:
    """安装前看一眼：每项的建议名、撞名时同名的已有对象（``existing_id``，可以直接接上）、它离不开哪些项（``needs``），
    数字员工还带模板里的引擎和要填的环境变量名；``existing`` 是本空间里能接上的已有对象。"""
    content = row.content_json or {}
    existing = {kind: _existing(session, space_id, kind, principals) for kind in _usable_kinds(content)}
    by_name = {kind: {o["name"].casefold(): o["id"] for o in objs} for kind, objs in existing.items()}
    needs = needs_of(content)
    objects = {o["key"]: o for k in _install_kinds(content) for o in content.get(k, [])}
    binding_kinds = set()
    items = []
    for item in plan(session, space_id, content, principals):
        kind = f"{item['kind']}s"
        item["needs"] = needs.get(item["key"], [])
        item["existing_id"] = by_name[kind].get(item["name"].casefold()) if kind in existing and item["conflict"] else None
        obj = objects[item["key"]]
        if kind == "employees":
            item["engine"], item["env_keys"] = obj.get("engine") or "", list(obj.get("env_keys") or [])
        item["bindings"] = obj.get("bindings", [])
        binding_kinds.update(b["kind"] for b in item["bindings"])
        items.append(item)
    options = template_extras.binding_options(session, space_id, binding_kinds, principals)
    return {"version": int(row.version), "items": items,
            "existing": {**{_singular(kind): objs for kind, objs in existing.items()}, **options}}


_CHOICE_FIELDS = {
    "create": {"action", "name", "engine", "model", "effort", "env", "bindings"},
    "use": {"action", "id"},
    "skip": {"action"},
}


def _choices(session: Session, space_id: str, content: dict[str, Any], raw: Any,
             principals: access.Principals) -> dict[str, dict[str, Any]]:
    """校验安装请求的 ``items``：模板里每一项都要给，``create`` 带最后的名字（员工另带引擎、模型、思考强度、环境变量值），
    ``use`` 带本空间里已有对象的 id，``skip`` 不装。装的项离不开的项被 skip 了报 ``template_dependency_skipped``。"""
    if not isinstance(raw, dict):
        raise TeamError("items must be an object of {key: {action, ...}}", "template_invalid")
    objs = {obj["key"]: (kind, obj) for kind in _install_kinds(content) for obj in content.get(kind) or []}
    if unknown := sorted(set(raw) - set(objs)):
        raise TeamError(f"items.{unknown[0]} is not in this template", "template_invalid")
    if missing := [k for k in objs if k not in raw]:
        raise TeamError(f"items.{missing[0]} is required: create, use or skip it", "template_invalid")
    usable = {kind: {o["id"] for o in _existing(session, space_id, kind, principals)} for kind in _usable_kinds(content)}
    taken = {kind: {n.casefold() for n in _taken(session, space_id, kind, principals)} for kind in _install_kinds(content)}
    out: dict[str, dict[str, Any]] = {}
    for key, (kind, obj) in objs.items():
        field = f"items.{key}"
        choice = raw[key]
        action = choice.get("action") if isinstance(choice, dict) else None
        if action not in _CHOICE_FIELDS:
            raise TeamError(f"{field}.action must be create, use or skip", "template_invalid")
        if extra := sorted(set(choice) - _CHOICE_FIELDS[action]):
            raise TeamError(f"{field}.{extra[0]} is not allowed with action {action}", "template_invalid")
        if action == "use":
            if kind not in usable:
                raise TeamError(f"{field}: a {_singular(kind)} can only be created or skipped", "template_invalid")
            obj_id = _text(choice.get("id"), f"{field}.id", required=True)
            if obj_id not in usable[kind]:
                raise TeamError(f"{field}.id: {obj_id} is not a {_singular(kind)} in this team space",
                                "template_invalid")
            out[key] = {"action": "use", "id": obj_id}
        elif action == "skip":
            out[key] = {"action": "skip"}
        else:
            name = _text(choice.get("name"), f"{field}.name", NAME_LIMITS.get(kind, MAX_NAME), required=True)
            if name.casefold() in taken[kind]:
                raise TeamConflict(f"{_singular(kind)} name {name!r} is already taken in this team space",
                                   "template_name_taken", data={"key": key, "name": name})
            taken[kind].add(name.casefold())
            made: dict[str, Any] = {"action": "create", "name": name}
            if kind == "employees":
                if "bindings" in choice:
                    raise TeamError(f"{field}: employee does not take bindings", "template_invalid")
                env = employees._env(choice.get("env"))
                allowed = list(obj.get("env_keys") or [])
                if stray := sorted(set(env) - set(allowed)):
                    raise TeamError(f"{field}.env.{stray[0]} is not an environment variable of this employee",
                                    "template_invalid")
                made.update(engine=employees._engine(choice.get("engine")),
                            model=employees._text(choice.get("model"), f"{field}.model", 256, required=True),
                            effort=employees._text(choice.get("effort"), f"{field}.effort", 32),
                            env={k: env.get(k, "") for k in allowed})
            elif obj.get("bindings") or "bindings" in choice:
                slots = {slot["key"]: slot for slot in obj.get("bindings", [])}
                values = choice.get("bindings", {})
                if not isinstance(values, dict) or set(values) - set(slots) or set(choice) - {"action", "name", "bindings"}:
                    raise TeamError(f"{field}: invalid bindings", "template_invalid")
                options = template_extras.binding_options(session, space_id, {s["kind"] for s in slots.values()}, principals)
                for slot_key, slot in slots.items():
                    value = values.get(slot_key)
                    if value is None and not slot["required"]:
                        continue
                    if not isinstance(value, str) or not any(o["id"] == value for o in options[slot["kind"]]):
                        raise TeamError(f"{field}: select a local {slot['kind']} for {slot_key}", "template_invalid")
                made["bindings"] = values
            elif set(choice) - {"action", "name"}:
                raise TeamError(f"{field}: only a digital employee takes engine / model / effort / env",
                                "template_invalid")
            out[key] = made
    for key, needs in needs_of(content).items():
        if key not in out or out[key]["action"] != "create":
            continue
        if skipped := [n for n in needs if n in out and out[n]["action"] == "skip"]:
            raise TeamError(f"{key} needs {', '.join(skipped)}: install it, use an existing one, or skip {key} too",
                            "template_dependency_skipped", data={"key": key, "needs": skipped})
    if not any(c["action"] == "create" for c in out.values()):
        raise TeamError("nothing to install: every item is skipped or uses an existing one",
                        "template_nothing_to_install")
    return out


def install(ctx: TeamContext, session: Session, tpl: tm.TeamTemplate, *, space_id: str, user_id: str,
            items: Any, principals: access.Principals) -> dict[str, Any]:
    """一个事务里按 ``items`` 新建；任何一步失败整笔回滚。所有者 / 创建者 / 提出人都是安装人。
    「用已有的」直接接上本空间的对象，不改它；可有可无的引用指向不装的项时不带。"""
    content = tpl.content_json or {}
    choices = _choices(session, space_id, content, items, principals)
    ids: dict[str, str] = {k: c["id"] for k, c in choices.items() if c["action"] == "use"}
    created: dict[str, list[dict[str, Any]]] = {kind: [] for kind in _install_kinds(content)}

    def todo(kind: str) -> list[tuple[dict[str, Any], dict[str, Any]]]:
        if kind not in created:
            return []
        return [(obj, choices[obj["key"]]) for obj in content.get(kind) or []
                if choices[obj["key"]]["action"] == "create"]

    def done(kind: str, key: str, obj_id: str, **extra: Any) -> None:
        ids[key] = obj_id
        created[kind].append({"key": key, "id": obj_id, "name": choices[key]["name"], **extra})

    employee_choices = todo("employees")
    catalogs = {engine: employees._model_catalog(ctx, user_id, engine)
                for engine in dict.fromkeys(choice["engine"] for _, choice in employee_choices)}
    for _, choice in employee_choices:
        employees._require_model_listed(catalogs[choice["engine"]], choice["model"])

    for obj, choice in todo("skill_labels"):
        label_id = template_extras.install(ctx, session, "skill_labels", space_id, user_id, obj, choice, ids, principals)
        done("skill_labels", obj["key"], label_id)

    for s, c in todo("skills"):
        # 第 29 项的版本在 create_skill 里写（REST 新建同一入口）
        row = skills.create_skill(session, space_id=space_id, creator_id=user_id, name=c["name"],
                                  description=s["description"], content=s["content"],
                                  files={f["path"]: f["content"] for f in s.get("files") or []})
        for label_id in dict.fromkeys(ids[k] for k in s.get("label_keys") or []):
            skills.set_label(session, row, label_id, True, actor_type=ACTOR_MEMBER, actor_id=user_id)
        done("skills", s["key"], row.id)

    for e, c in employee_choices:
        fields = {
            "name": c["name"], "avatar": e["avatar"], "description": e["description"],
            "instructions": e["instructions"], "starters_json": list(e.get("starters") or []), "engine": c["engine"],
            "model": c["model"], "effort": c["effort"],
            "access": e["access"], "access_members_json": [], "memory_enabled": bool(e.get("memory_enabled", True)),
            # 老模板内容没有这两项，按产品默认（开）装
            "ssh_enabled": bool(e.get("ssh_enabled", True)), "docs_enabled": bool(e.get("docs_enabled", True)),
            "host_enabled": bool(e.get("host_enabled", True)),
            "max_concurrent": int(e["max_concurrent"]), "custom_env_json": c["env"], "mcp_config_json": {},
        }
        row = employees._create(ctx, session, space_id=space_id, owner_id=user_id, fields=fields,
                                skill_ids=list(dict.fromkeys(ids[k] for k in e.get("skill_keys") or [])))
        done("employees", e["key"], row.user_id, username=session.get(cm.User, row.user_id).username)

    for q, c in todo("squads"):
        view = squads.create_squad(session, space_id, user_id, {
            "name": c["name"], "description": q["description"], "instructions": q["instructions"],
            "avatar": q["avatar"], "leader_id": ids[q["leader_key"]]})
        squad = session.get(tm.TeamSquad, view["id"])
        seen = {squad.leader_id}
        for m in q.get("members") or []:
            member_id = ids.get(m.get("employee_key") or "")
            if member_id and member_id not in seen:
                seen.add(member_id)
                squads.add_member(session, squad, user_id, ACTOR_EMPLOYEE, member_id, m["role"])
        done("squads", q["key"], squad.id)

    made_workflows: dict[str, str] = {}
    workflows_by_key = {w["key"]: w for w in content.get("workflows") or []}
    for p, c in todo("projects"):
        lead = ids.get(p.get("lead_key") or "")
        row = projects.create_project(session, ctx, space_id=space_id, actor_type=ACTOR_MEMBER, actor_id=user_id,
                                      fields={"title": c["name"], "description": p["description"],
                                              "icon": p["icon"], "priority": p["priority"],
                                              "lead_type": ACTOR_EMPLOYEE if lead else None, "lead_id": lead})
        if (wf_key := p.get("workflow_key")) in workflows_by_key:
            if wf_key not in made_workflows:
                made_workflows[wf_key] = _install_workflow(session, space_id, user_id, workflows_by_key[wf_key], ids,
                                                            {"name": workflows_by_key[wf_key]["name"]}, legacy=True)
            row.workflow_id = made_workflows[wf_key]
            publish(session, "project:updated", {"project": projects.project_view(session, row)},
                    space_id=space_id, actor_type=ACTOR_MEMBER, actor_id=user_id)
        done("projects", p["key"], row.id)

    for w, c in todo("workflows"):
        done("workflows", w["key"], _install_workflow(session, space_id, user_id, w, ids, c))
    for kind in ("labels", "quick_actions", "views"):
        for obj, choice in todo(kind):
            done(kind, obj["key"], template_extras.install(ctx, session, kind, space_id, user_id,
                                                           obj, choice, ids, principals))

    autopilots = ctx.services["autopilots"]
    for a, c in todo("autopilots"):
        project_id = ids.get(a["project_key"]) if a.get("project_key") else c.get("bindings", {}).get("project")
        view = autopilots.create(session, space_id, user_id, {
            "title": c["name"], "description": a["description"], "execution_mode": a["execution_mode"],
            "issue_title_template": a["issue_title_template"], "assignee_type": a["assignee"]["type"],
            "assignee_id": ids[a["assignee"]["key"]], "project_id": project_id,
            "triggers": [{"kind": "schedule", **t} for t in a.get("triggers") or []]})
        ap = session.get(tm.TeamAutopilot, view["id"])
        # 装完先暂停，安装人看过 Runbook、执行方再手动启用
        ap.status, ap.pause_reason = "paused", INSTALL_PAUSE_REASON
        done("autopilots", a["key"], ap.id)

    for g, c in todo("goals"):
        done("goals", g["key"], _install_goal(ctx, session, space_id, user_id, g, c["name"], ids).id)

    session.execute(update(tm.TeamTemplate).where(tm.TeamTemplate.id == tpl.id)
                    .values(install_count=tm.TeamTemplate.install_count + 1))
    record = tm.TeamTemplateInstall(
        id=new_id("ttpi"), template_id=tpl.id, space_id=space_id, installed_by=user_id,
        template_version=int(tpl.version), status="installed",
        created_json={**{kind: {c["key"]: c["id"] for c in entries} for kind, entries in created.items()},
                      **({"workflows": made_workflows} if made_workflows else {})},
        created_at=iso())
    session.add(record)
    session.flush()
    publish(session, "template:installed", {"install_id": record.id, "template_id": tpl.id}, space_id=space_id,
            actor_type=ACTOR_MEMBER, actor_id=user_id)
    return {"install_id": record.id, "created": created}


# ---------------------------------------------------------------------------
# 安装记录与撤销
# ---------------------------------------------------------------------------


def _live(session: Session, kind: str, space_id: str, obj_id: str,
          principals: access.Principals) -> tuple[str, bool] | None:
    """(现在的名字, 还在不在)：员工删了 / 归档了、小队归档了、自动化归档了都算不在。"""
    model, _, attr = MODEL[kind]
    row = session.get(model, obj_id)
    if row is None:
        return "", False
    if row.space_id != space_id:
        return None
    if (kind == "views" and (not row.shared or (row.config_json or {}).get("scope") == "my")
            or kind == "quick_actions" and row.visibility != "public"):
        return None
    if kind == "projects" and not access.project_visible(session, row, principals):
        return None
    if kind == "autopilots" and not access.allows(session, space_id, row.project_id, principals):
        return None
    gone = ((kind == "employees" and (row.deleted_at or row.archived_at))
            or (kind == "squads" and row.archived_at) or (kind in ("autopilots", "quick_actions") and row.status == "archived"))
    return getattr(row, attr), not gone


def install_view(session: Session, rec: tm.TeamTemplateInstall, principals: access.Principals) -> dict[str, Any]:
    tpl = session.get(tm.TeamTemplate, rec.template_id)
    content = (tpl.content_json if tpl else None) or {}
    names = {obj["key"]: obj[_name_field(kind)] for kind in MODEL for obj in content.get(kind) or []}
    made = rec.created_json or {}
    items = []
    for kind in MODEL:
        for key, obj_id in (made.get(kind) or {}).items():
            live = _live(session, kind, rec.space_id, obj_id, principals)
            if live is None:
                continue
            name, present = live
            items.append({"kind": _singular(kind), "key": key, "id": obj_id, "name": name or names.get(key, ""),
                          "present": present})
    return {
        "id": rec.id, "template_id": rec.template_id, "template_name": tpl.name if tpl else "",
        "template_version": int(rec.template_version),
        # 模板还在库里时它现在的版本：比装的新就是「有新版本」
        "latest_version": int(tpl.version) if tpl is not None and tpl.status == "published" else None,
        "installed_by": rec.installed_by, "installed_by_name": display_name(session, rec.installed_by),
        "created_at": rec.created_at, "status": rec.status, "undone_at": rec.undone_at, "undone_by": rec.undone_by,
        "items": items,
    }


def _count(session: Session, model: Any, *conds: Any) -> int:
    return int(session.scalar(select(func.count()).select_from(model).where(*conds)) or 0)


def undo(ctx: TeamContext, session: Session, rec: tm.TeamTemplateInstall, user_id: str, principals: access.Principals
         ) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[str]]:
    """撤销一次安装：这次新建、之后没被用起来的东西删掉（自动化归档），用起来了的留下并写明原因。
    返回 (删掉的, 留下的, 要在提交后删的数字员工)：删员工要先让节点清工位，不能在这个事务里做。"""
    from awb_cp.team import goals as goals_mod

    made = rec.created_json or {}
    removed: list[dict[str, Any]] = []
    kept: list[dict[str, Any]] = []

    def rows(kind: str) -> list[tuple[str, Any]]:
        ids = made.get(kind) or {}
        if not ids:
            return []
        model, pk, _ = MODEL[kind]
        visible = {getattr(r, pk): r for r in session.scalars(
            select(model).where(model.space_id == rec.space_id, getattr(model, pk).in_(ids.values()),
                                _object_scope(kind, rec.space_id, principals)))}
        return [(key, visible[obj_id]) for key, obj_id in ids.items() if obj_id in visible]

    def note(bucket: list, kind: str, row: Any, reason: str | None = None) -> None:
        item = {"kind": _singular(kind), "id": getattr(row, MODEL[kind][1]), "name": getattr(row, MODEL[kind][2])}
        bucket.append({**item, "reason": reason} if reason else item)

    for _k, g in rows("goals"):
        if g.pause_reason != "installed" or _count(session, tm.TeamIssue, tm.TeamIssue.goal_id == g.id) \
                or _count(session, tm.TeamRun, tm.TeamRun.goal_id == g.id):
            note(kept, "goals", g, "started")
            continue
        note(removed, "goals", g)
        goals_mod.delete_goal(session, ctx, g, actor_type=ACTOR_MEMBER, actor_id=user_id)

    autopilot_svc = ctx.services["autopilots"]
    for _k, a in rows("autopilots"):
        if a.status == "archived":
            continue
        if _count(session, tm.TeamAutopilotRun, tm.TeamAutopilotRun.autopilot_id == a.id):
            note(kept, "autopilots", a, "has_runs")
            continue
        note(removed, "autopilots", a)
        autopilot_svc.archive(session, a, user_id)

    for _k, p in rows("projects"):
        if _count(session, tm.TeamIssue, tm.TeamIssue.project_id == p.id):
            note(kept, "projects", p, "has_issues")
            continue
        note(removed, "projects", p)
        projects.delete_project(session, ctx, p.id, actor_type=ACTOR_MEMBER, actor_id=user_id)

    for kind in ("views", "quick_actions", "labels"):
        for _, row in rows(kind):
            reason = template_extras.undo(session, kind, row, user_id)
            note(kept if reason else removed, kind, row, reason)
        session.flush()

    for _, wf in rows("workflows"):
        if _count(session, tm.TeamProject, tm.TeamProject.workflow_id == wf.id) or wf.updated_at != wf.created_at:
            note(kept, "workflows", wf, "in_use")
        else:
            note(removed, "workflows", wf)
            session.delete(wf)
            workflows._workflow_changed(session, rec.space_id, user_id, "deleted")
    session.flush()

    def busy(actor_type: str, actor_id: str) -> str | None:
        """还有人在用：有任务、没归档的自动化、目标。"""
        if template_extras.view_uses_actor(session, rec.space_id, actor_type, actor_id):
            return "in_use"
        if _count(session, tm.TeamQuickAction, tm.TeamQuickAction.target_type == actor_type,
                  tm.TeamQuickAction.target_id == actor_id, tm.TeamQuickAction.status == "active"):
            return "in_use"
        for wf in session.scalars(select(tm.TeamWorkflow).where(tm.TeamWorkflow.space_id == rec.space_id)):
            if any(step["handler"] == {"type": actor_type, "id": actor_id} for step in workflows.flow_of(wf).steps):
                return "in_use"
        if _count(session, tm.TeamIssue, tm.TeamIssue.assignee_type == actor_type, tm.TeamIssue.assignee_id == actor_id):
            return "has_issues"
        if _count(session, tm.TeamAutopilot, tm.TeamAutopilot.assignee_type == actor_type,
                  tm.TeamAutopilot.assignee_id == actor_id, tm.TeamAutopilot.status != "archived") \
                or _count(session, tm.TeamGoal, tm.TeamGoal.owner_type == actor_type, tm.TeamGoal.owner_id == actor_id):
            return "in_use"
        return None

    for _k, q in rows("squads"):
        if q.archived_at:
            continue
        if reason := busy(ACTOR_SQUAD, q.id):
            note(kept, "squads", q, reason)
            continue
        note(removed, "squads", q)
        squads.delete_squad(session, ctx, q, user_id)

    doomed: list[str] = []
    active_squad_members = set(session.scalars(select(tm.TeamSquadMember.member_id).join(
        tm.TeamSquad, tm.TeamSquad.id == tm.TeamSquadMember.squad_id).where(
            tm.TeamSquad.space_id == rec.space_id, tm.TeamSquad.archived_at.is_(None),
            tm.TeamSquadMember.member_type == ACTOR_EMPLOYEE)))
    for _k, e in rows("employees"):
        if e.deleted_at:
            continue
        reason = ("has_runs" if _count(session, tm.TeamRun, tm.TeamRun.employee_id == e.user_id) else
                  busy(ACTOR_EMPLOYEE, e.user_id) or
                  ("leads_squad" if _count(session, tm.TeamSquad, tm.TeamSquad.leader_id == e.user_id,
                                           tm.TeamSquad.archived_at.is_(None)) else None))
        if reason or e.user_id in active_squad_members:
            note(kept, "employees", e, reason or "in_use")
        else:
            doomed.append(e.user_id)

    for _k, s in rows("skills"):
        users = set(session.scalars(select(tm.TeamEmployeeSkill.employee_id).where(
            tm.TeamEmployeeSkill.skill_id == s.id)))
        live_users = {u for u in users - set(doomed)
                      if (emp := session.get(tm.TeamEmployee, u)) is not None and not emp.deleted_at}
        if live_users:
            note(kept, "skills", s, "in_use")
            continue
        note(removed, "skills", s)
        skills.delete_skill(session, s, actor_type=ACTOR_MEMBER, actor_id=user_id)

    for _, label in rows("skill_labels"):
        reason = template_extras.undo(session, "skill_labels", label, user_id)
        note(kept if reason else removed, "skill_labels", label, reason)

    return removed, kept, doomed


def _install_workflow(session: Session, space_id: str, user_id: str, w: dict[str, Any], ids: dict[str, str],
                      choice: dict[str, Any], *, legacy: bool = False) -> str:
    """安装独立工作流，把步骤的状态和处理人解析为目标空间里的对象。"""
    workflows.ensure_default(session, space_id)  # 先存 Default，这次新建的状态不进它（同 create_workflow）
    inputs = []
    for step in w["steps"]:
        handler = step["handler"]
        typ = handler["type"]
        if typ in (ACTOR_EMPLOYEE, ACTOR_SQUAD):
            target_id = ids.get(handler.get(f"{typ}_key"))
            handler = {"type": typ, "id": target_id} if target_id else {"type": "none"}
        elif typ == ACTOR_MEMBER:
            member_id = choice.get("bindings", {}).get(handler["binding"])
            handler = {"type": typ, "id": member_id} if member_id else {"type": "none"}
        raw = {"handler": handler, "instructions": step.get("instructions", "")}
        raw.update({"new_status": step["status"]} if step.get("status") else {"status_key": step["status_key"]})
        inputs.append(raw)
    steps, created_status = workflows._resolve_inputs(session, space_id, inputs, allow_create=True)
    key_map = {src["status_key"]: dst["status_key"] for src, dst in zip(w["steps"], steps)}
    for src, dst in zip(w["steps"], steps):
        for ref_key in ("next_status_key", "back_status_key"):
            if src.get(ref_key) in key_map:
                dst[ref_key] = key_map[src[ref_key]]
    steps = workflows.arrange(steps)
    name = choice["name"]
    if legacy:
        n = 2
        while workflows._name_taken(session, space_id, name):
            suffix = f" ({n})"
            name = choice["name"][:workflows.MAX_NAME - len(suffix)] + suffix
            n += 1
    elif workflows._name_taken(session, space_id, name):
        raise TeamConflict("workflow name already taken", "template_name_taken")
    workflows._check_handlers(session, space_id, steps, [], user_id)
    workflows.validate(name, w.get("description", ""), steps, False, workflows.status_map(session, space_id))
    now = iso()
    row = tm.TeamWorkflow(id=new_id("twf"), space_id=space_id, name=name, description=w.get("description", ""),
                          initial_status_key=workflows.START_STATUS, steps_json=workflows.encode_steps(steps),
                          is_default=False, created_at=now, updated_at=now)
    session.add(row)
    session.flush()
    if created_status:
        workflows._status_changed(session, space_id, user_id, "created")
    workflows._workflow_changed(session, space_id, user_id, "created")
    return row.id


def _install_goal(ctx: TeamContext, session: Session, space_id: str, user_id: str, g: dict[str, Any], title: str,
                  ids: dict[str, str]) -> tm.TeamGoal:
    """目标装成暂停（``installed``）、提出人是安装人：等安装人看过五段和额度、点恢复才开工。
    这里直接写表，照 goals.py 的口径发 ``goal.created`` 领域事件和 ``goal:created`` 实时事件。"""
    now = iso()
    goal = tm.TeamGoal(
        id=new_id("tgoal"), space_id=space_id, title=title, description=g["description"], scope=g.get("scope") or "",
        constraints=g.get("constraints") or "", done_when=g.get("done_when") or "", stop_if=g.get("stop_if") or "",
        status="running",
        owner_type=g["owner"]["type"], owner_id=ids[g["owner"]["key"]], proposer_id=user_id,
        created_by_type=ACTOR_MEMBER, created_by_id=user_id,
        created_at=now, updated_at=now, token_budget=g["token_budget"], ladder_level=0, no_progress=0, best_passed=0,
        evaluation_streak=0, pending_reasons_json=[], paused_at=now, pause_reason="installed",
        pause_detail_json={},
    )
    session.add(goal)
    session.flush()
    ctx.bus.emit(session, "goal.created", goal=goal, actor_type=ACTOR_MEMBER, actor_id=user_id)
    goals_svc = ctx.services.get("goals")
    view = (goals_svc.goal_view(session, goal) if hasattr(goals_svc, "goal_view")
            else {"id": goal.id, "space_id": space_id, "title": goal.title, "status": goal.status})
    publish(session, "goal:created", {"goal": view}, space_id=space_id, actor_type=ACTOR_MEMBER, actor_id=user_id)
    return goal


# ---------------------------------------------------------------------------
# 路由
# ---------------------------------------------------------------------------


def _source_ids(body: dict[str, Any]) -> dict[str, list[str]]:
    return {f"{_singular(kind)}_ids": _ids(body.get(f"{_singular(kind)}_ids"), f"{_singular(kind)}_ids")
            for kind in KINDS}


def _snapshot_or_empty(session: Session, space_id: str, body: dict[str, Any],
                       principals: access.Principals) -> dict[str, Any]:
    content = build_snapshot(session, space_id, body, principals)
    if not any(content[kind] for kind in KINDS):
        raise TeamError("pick at least one thing to put in the template", "template_empty")
    return content


def _install_record(session: Session, install_id: str) -> tm.TeamTemplateInstall:
    rec = session.get(tm.TeamTemplateInstall, install_id)
    if rec is None:
        raise TeamNotFound("template install not found", "template_install_not_found")
    return rec


def undo_install(ctx: TeamContext, install_id: str, user_id: str, principals: access.Principals) -> dict[str, Any]:
    """撤销一次安装（权限：目标团队空间 owner / admin）。数字员工在提交后逐个走删除流程，节点那步失败的留在已归档。"""
    with ctx.session() as session:
        rec = _install_record(session, install_id)
        require_admin(session, rec.space_id, user_id)
        if rec.status == "undone":
            raise TeamConflict("this install was already undone", "template_install_undone")
        removed, kept, doomed = undo(ctx, session, rec, user_id, principals)
        rec.status, rec.undone_at, rec.undone_by = "undone", iso(), user_id
        names = {e: session.get(tm.TeamEmployee, e).name for e in doomed}
        space_id = rec.space_id
    for emp_id in doomed:
        item = {"kind": "employee", "id": emp_id, "name": names[emp_id]}
        try:
            employees.delete_employee_flow(ctx, emp_id, actor_type=ACTOR_MEMBER, actor_id=user_id)
            removed.append(item)
        except TeamError:
            kept.append({**item, "reason": "delete_failed"})
    with ctx.session() as session:
        publish(session, "template:install_undone", {"install_id": install_id}, space_id=space_id,
                actor_type=ACTOR_MEMBER, actor_id=user_id)
        return {**install_view(session, _install_record(session, install_id), principals), "removed": removed, "kept": kept}


def register(router: APIRouter, ctx: TeamContext) -> None:
    current_user = user_dependency(ctx)
    _register_tools(ctx)

    @router.post("/v1/spaces/{space_id}/templates")
    def publish_template(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                         user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_admin(session, space_id, user["id"])
            name = _text(body.get("name"), "name", MAX_NAME, required=True)
            content = _snapshot_or_empty(session, space_id, body, access.member(user["id"]))
            now = iso()
            row = tm.TeamTemplate(id=new_id("ttpl"), name=name, description=_text(body.get("description"), "description", MAX_DESCRIPTION),
                                  source_space_id=space_id, published_by=user["id"], status="published",
                                  content_json=content, summary_json=_summary(content), install_count=0, version=1,
                                  source_ids_json=_source_ids(body), created_at=now, updated_at=now)
            session.add(row)
            session.flush()
            view = template_view(session, row)
            publish(session, "template:published", {"template": view}, space_id=space_id,
                    actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok(template_view(session, row, detail=True))

    @router.post("/v1/templates/{template_id}/versions")
    def publish_version(template_id: str, body: dict[str, Any] = Body(default_factory=dict),
                        user: dict = Depends(current_user)):
        """用来源团队空间现在的样子重新拍一份快照，版本加 1；装过的空间不受影响，只在安装记录里看到「有新版本」。"""
        with ctx.session() as session:
            row = _published(session, template_id, user["id"])
            require_admin(session, row.source_space_id, user["id"])
            row.name = _text(body.get("name"), "name", MAX_NAME, required=True)
            row.description = _text(body.get("description"), "description", MAX_DESCRIPTION)
            row.content_json = _snapshot_or_empty(session, row.source_space_id, body, access.member(user["id"]))
            row.summary_json = _summary(row.content_json)
            row.source_ids_json = _source_ids(body)
            row.version, row.updated_at = int(row.version) + 1, iso()
            publish(session, "template:updated", {"template": template_view(session, row)},
                    space_id=row.source_space_id, actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok({**template_view(session, row, detail=True), "can_withdraw": True})

    @router.get("/v1/templates")
    def list_templates(mine: bool = Query(default=False), user: dict = Depends(current_user)):
        with ctx.session() as session:
            cond = tm.TeamTemplate.status == "published"
            if mine:
                cond = or_(cond, tm.TeamTemplate.published_by == user["id"])
            rows = session.scalars(select(tm.TeamTemplate).where(cond).order_by(tm.TeamTemplate.updated_at.desc()))
            return ok([{**template_view(session, r), "can_withdraw": _can_withdraw(session, r, user["id"])}
                       for r in rows])

    @router.get("/v1/templates/{template_id}")
    def get_template(template_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            row = _load(session, template_id, user["id"])
            return ok({**template_view(session, row, detail=True),
                       "can_withdraw": _can_withdraw(session, row, user["id"])})

    @router.post("/v1/templates/{template_id}/withdraw")
    def withdraw_template(template_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            row = session.get(tm.TeamTemplate, template_id)
            if row is None:
                raise TeamNotFound("template not found", "template_not_found")
            if not _can_withdraw(session, row, user["id"]):
                raise TeamForbidden("only the publisher or an owner / admin of the source team space can withdraw it",
                                    "template_withdraw_forbidden")
            if row.status != "withdrawn":
                row.status, row.withdrawn_at, row.withdrawn_by = "withdrawn", iso(), user["id"]
                row.updated_at = row.withdrawn_at
                publish(session, "template:withdrawn", {"template": template_view(session, row)},
                        space_id=row.source_space_id, actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok(template_view(session, row))

    @router.post("/v1/templates/{template_id}/preview")
    def preview_template(template_id: str, body: dict[str, Any] = Body(default_factory=dict),
                         user: dict = Depends(current_user)):
        space_id = _text(body.get("space_id"), "space_id", required=True)
        with ctx.session() as session:
            row = _published(session, template_id, user["id"])
            require_member(session, space_id, user["id"])
            return ok(preview(session, space_id, row, access.member(user["id"])))

    @router.post("/v1/templates/{template_id}/install")
    def install_template(template_id: str, body: dict[str, Any] = Body(default_factory=dict),
                         user: dict = Depends(current_user)):
        space_id = _text(body.get("space_id"), "space_id", required=True)
        with ctx.session() as session:
            row = _published(session, template_id, user["id"])
            require_admin(session, space_id, user["id"])
            result = install(ctx, session, row, space_id=space_id, user_id=user["id"], items=body.get("items"),
                             principals=access.member(user["id"]))
        # 提交后再把新 AI 用户推给归属节点（节点据此建 Linux 用户、工位）
        result["warnings"] = sorted(set(employees._push_projections(
            ctx, [c["id"] for c in result["created"]["employees"]])))
        return ok(result)

    @router.get("/v1/spaces/{space_id}/template-installs")
    def list_installs(space_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            rows = session.scalars(select(tm.TeamTemplateInstall).where(tm.TeamTemplateInstall.space_id == space_id)
                                   .order_by(tm.TeamTemplateInstall.created_at.desc()))
            return ok([install_view(session, r, access.member(user["id"])) for r in rows])

    @router.post("/v1/template-installs/{install_id}/undo")
    def undo_install_route(install_id: str, user: dict = Depends(current_user)):
        return ok(undo_install(ctx, install_id, user["id"], access.member(user["id"])))


# ---------------------------------------------------------------------------
# 数字员工工具（和界面同一套服务函数；装、撤销按令牌背后的人判 owner / admin）
# ---------------------------------------------------------------------------


def _register_tools(ctx: TeamContext) -> None:
    from awb_cp.team.tools import _may_manage_employees, _owner_role, _p

    template_ref = _p("string", "Template id (from template_list)")

    def tool(name: str, description: str, props: dict[str, Any], required: tuple[str, ...] = (),
             visible: Any = None):
        schema: dict[str, Any] = {"type": "object", "properties": props, "additionalProperties": False}
        if required:
            schema["required"] = list(required)

        def deco(fn: Any) -> Any:
            from awb_cp.team.tools import _checked

            ctx.tools.register(name, category="template", description=description, input_schema=schema,
                               visible=visible)(_checked(schema, fn))
            return fn

        return deco

    def acting_admin(session: Session, ident: RunIdentity) -> str:
        user_id, role = _owner_role(session, ident)
        if role not in (ROLE_OWNER, ROLE_ADMIN):
            raise TeamForbidden("only a team-space owner / admin can install templates or undo an install "
                                "(for an employee: its owner, or the person it is working for)",
                                "template_install_forbidden")
        return user_id

    def reader(session: Session, ident: RunIdentity) -> str:
        return _owner_role(session, ident)[0]

    @tool("template_list", "Templates in the company-wide template library: name, description, how many of each "
          "kind (employees, skills, squads, workflows, task labels, Skill labels, quick actions, shared views, autopilots) it has, version and install count.", {})
    def template_list(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        rows = session.scalars(select(tm.TeamTemplate).where(tm.TeamTemplate.status == "published")
                               .order_by(tm.TeamTemplate.updated_at.desc()))
        return {"templates": [template_view(session, r) for r in rows]}

    @tool("template_get", "One template with its full content snapshot; objects refer to each other by template "
          "keys (e1, s1, q1, w1, l1, sl1, qa1, v1, a1). needs lists, per key, the keys it cannot be installed without.",
          {"template_id": template_ref}, ("template_id",))
    def template_get(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        return template_view(session, _published(session, args["template_id"], reader(session, ident)), detail=True)

    @tool("template_preview", "What installing a template into this team space would create: each item's key, "
          "suggested name (\"Name (2)\" when taken), existing_id of the same-named object already here, needs, and "
          "for employees the template's engine and the environment variable names to fill. existing lists the "
          "reusable objects and local binding options you can access that template items can be mapped onto.",
          {"template_id": template_ref}, ("template_id",))
    def template_preview(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        return preview(session, ident.space_id, _published(session, args["template_id"], reader(session, ident)),
                       access.for_identity(session, ident))

    @tool("template_install", "Install a template into this team space. Every item is created unless listed in "
          "skip (not installed) or use (mapped onto a reusable object here by id). "
          "Created items get the suggested name unless names gives one. Created employees all use engine / model / "
          "effort; env gives their environment variable values by employee key. Autopilots arrive paused. "
          "Fails with template_dependency_skipped if a "
          "new item needs a skipped one. Reused objects keep their own dependencies. Owner / admin only.",
          {"template_id": template_ref,
           "engine": _p("string", "Engine for created employees", enum=["claude", "codex"]),
           "model": _p("string", "Model id from that engine's catalog, for created employees"),
           "effort": _p("string", "Reasoning effort for created employees"),
           "skip": _p("array", "Template keys not to install", items={"type": "string"}),
           "use": _p("object", "{template key: id of an existing object in this team space}"),
           "names": _p("object", "{template key: name for the created object}"),
           "bindings": _p("object", "{item key: {slot key from preview: local object id or null}}"),
           "env": _p("object", "{employee key: {VARIABLE: value}}")},
          ("template_id",), visible=_may_manage_employees)
    def template_install(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        user_id = acting_admin(session, ident)
        row = _published(session, args["template_id"], user_id)
        skip, use = set(args.get("skip") or []), dict(args.get("use") or {})
        names, env = dict(args.get("names") or {}), dict(args.get("env") or {})
        items: dict[str, Any] = {}
        principals = access.for_identity(session, ident)
        for item in plan(session, ident.space_id, row.content_json or {}, principals):
            key = item["key"]
            if key in skip:
                items[key] = {"action": "skip"}
            elif key in use:
                items[key] = {"action": "use", "id": use[key]}
            else:
                items[key] = {"action": "create", "name": names.get(key, item["new_name"])}
                if key in (args.get("bindings") or {}):
                    items[key]["bindings"] = args["bindings"][key]
                if item["kind"] == "employee":
                    items[key].update(engine=args.get("engine"), model=args.get("model"),
                                      effort=args.get("effort") or "", env=env.get(key) or {})
        result = install(ctx, session, row, space_id=ident.space_id, user_id=user_id, items=items, principals=principals)
        employees.push_after_commit(ctx, session, [c["id"] for c in result["created"]["employees"]])
        return result

    @tool("template_installs_list", "Templates installed into this team space: when, by whom, which version (and "
          "the template's latest version), and the objects you can access with whether they are still there.", {})
    def template_installs_list(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        rows = session.scalars(select(tm.TeamTemplateInstall).where(tm.TeamTemplateInstall.space_id == ident.space_id)
                               .order_by(tm.TeamTemplateInstall.created_at.desc()))
        principals = access.for_identity(session, ident)
        return {"installs": [install_view(session, r, principals) for r in rows]}

    @tool("template_install_undo", "Undo one template install in this team space: objects it created that nobody "
          "has used yet are deleted (autopilots archived) if you can access them; ones already in use are listed with "
          "the reason. Owner / admin only.",
          {"install_id": _p("string", "Install id (from template_installs_list)")}, ("install_id",),
          visible=_may_manage_employees)
    def template_install_undo(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        user_id = acting_admin(session, ident)
        rec = _install_record(session, args["install_id"])
        if rec.space_id != ident.space_id:
            raise TeamNotFound("template install not found", "template_install_not_found")
        return undo_install(ctx, rec.id, user_id, access.for_identity(session, ident))
