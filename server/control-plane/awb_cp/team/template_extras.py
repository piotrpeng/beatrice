"""团队模板里的任务标签、团队快捷操作与共享视图。空间引用在安装时解析。"""
from __future__ import annotations

from collections.abc import Callable, Iterable
from copy import deepcopy
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from awb_cp import models as cm
from awb_cp.team import issue_views, issues, models as tm, project_access as access, quick_actions, workflows
from awb_cp.team.core import ACTOR_MEMBER, TeamContext, TeamError, publish
from awb_cp.team.statuses import BUILTIN_KEYS


LABEL_TYPES = {"labels": "issue", "skill_labels": "skill"}


def _bad(message: str) -> TeamError:
    return TeamError(message, "template_invalid")


def binding_options(session: Session, space_id: str, kinds: Iterable[str],
                    principals: access.Principals) -> dict[str, list[dict[str, str]]]:
    result = {}
    for kind in set(kinds):
        if kind == "member":
            name = func.coalesce(func.nullif(cm.User.display_name, ""), cm.User.username)
            pairs = session.execute(select(cm.User.id, name).join(tm.TeamMember, tm.TeamMember.user_id == cm.User.id)
                                    .where(tm.TeamMember.space_id == space_id))
        elif kind == "project":
            p = tm.TeamProject
            pairs = session.execute(select(p.id, p.title).where(p.space_id == space_id, p.archived_at.is_(None),
                                                                 access.predicate(principals)))
        elif kind == "status":
            s = tm.TeamStatus
            pairs = session.execute(select(s.key, s.name).where(s.space_id == space_id, s.archived_at.is_(None)))
        elif kind.startswith("property_"):
            prop = tm.TeamProperty
            pairs = session.execute(select(prop.id, prop.name).where(prop.space_id == space_id,
                                    prop.type == kind.removeprefix("property_"), prop.archived_at.is_(None),
                                    prop.deleted_at.is_(None)))
        else:
            raise _bad(f"unknown view binding kind: {kind}")
        result[kind] = [{"id": oid, "name": name} for oid, name in sorted(pairs, key=lambda pair: pair[1])]
    return result


# 配置与桌面 viewConfig.ts 对应。泳道手排涉及具体历史任务，仅应用于原项目。
_DISPLAY = ("scope", "mode", "tab", "sort", "direction", "grouping", "swimlane", "columns", "column_widths",
            "table_grouping", "table_hierarchy", "card", "card_version", "card_property_ids", "show_sub_issues",
            "hidden_statuses", "collapse_empty", "gantt_zoom")
_LITERAL_FILTERS = ("priority", "project_status", "date", "working", "idle", "subscribed", "read_state", "archived")


def _map_config(config: dict, map_id: Callable, property_values: Callable) -> dict:
    """同一份字段清单做两个方向的转换（空间 id ↔ 模板 key）。"""
    out = {k: deepcopy(config[k]) for k in _DISPLAY if k in config}
    filters = config.get("filters") or {}
    if not isinstance(filters, dict):
        raise _bad("invalid shared view filters")
    unknown = filters.keys() - set(_LITERAL_FILTERS) - {"status", "label", "project", "assignee", "creator", "property"}
    if unknown:
        raise _bad(f"unsupported shared view filter: {', '.join(sorted(unknown))}")
    f = out["filters"] = {k: deepcopy(filters[k]) for k in _LITERAL_FILTERS if k in filters}

    def actor(value: str) -> str:
        if value == "none":
            return value
        kind, sep, oid = value.partition(":")
        if sep and kind == "system":
            return value
        if not sep or kind not in ("employee", "squad", "member"):
            raise _bad("invalid actor in shared view")
        return f"{kind}:{map_id(kind, oid)}"

    def status(key: str) -> str:
        return key if key in BUILTIN_KEYS else map_id("status", key)

    if "hidden_statuses" in out:
        out["hidden_statuses"] = [status(k) for k in out["hidden_statuses"]]
    for key in ("status", "label", "project", "assignee", "creator"):
        if key not in filters:
            continue
        if not isinstance(filters[key], list) or not all(isinstance(v, str) for v in filters[key]):
            raise _bad(f"invalid shared view filter: {key}")
        if key == "status":
            f[key] = [status(v) for v in filters[key]]
        elif key in ("assignee", "creator"):
            f[key] = [actor(v) for v in filters[key]]
        else:
            f[key] = [v if key == "project" and v == "none" else map_id(key, v) for v in filters[key]]

    def column(k: str) -> str:
        return "property:" + map_id("property", k[9:]) if k.startswith("property:") else k

    for k in ("sort", "table_grouping", "grouping"):
        if k in out:
            out[k] = column(out[k])
    if "columns" in out:
        out["columns"] = [column(k) for k in out["columns"]]
    if "column_widths" in out:
        out["column_widths"] = {column(k): v for k, v in out["column_widths"].items()}
    if "card_property_ids" in out:
        out["card_property_ids"] = [map_id("property", k) for k in out["card_property_ids"]]
    if props := filters.get("property"):
        f["property"] = {}
        for src, values in props.items():
            dst = map_id("property", src)
            if dst in f["property"]:
                raise _bad("two filter properties cannot use the same destination property")
            f["property"][dst] = property_values(src, dst, values, actor)
    return out


def _property_values(prop: tm.TeamProperty, values: list, actor: Callable, *, installing: bool) -> list:
    # 单选/多选的选项 id 同样是本地的；模板里保存可读的选项名。
    options = (prop.config_json or {}).get("options") or []
    by_value = {o["name"] if installing else o["id"]: o["id"] if installing else o["name"] for o in options}
    mapped = []
    for value in values:
        if value == issues.NO_PROPERTY_VALUE:
            mapped.append(value)
        elif prop.type in ("select", "multi_select"):
            if installing:
                value = value.get("option_name") if isinstance(value, dict) else None
            if not isinstance(value, str) or value not in by_value:
                raise _bad(f"property {prop.name!r} has no selected option {value!r}")
            mapped.append(by_value[value] if installing else {"option_name": by_value[value]})
        elif prop.type in ("actor", "multi_actor"):
            mapped.append(actor(value))
        else:
            mapped.append(deepcopy(value))
    return mapped


def snapshot(session: Session, kind: str, row: Any, keys: dict, ref: Callable,
             principals: access.Principals, workflow_items: Iterable[dict] = ()) -> dict:
    item = {"key": keys[(kind, row.id)], "name": row.name}
    if kind in LABEL_TYPES:
        if row.resource_type != LABEL_TYPES[kind]:
            raise _bad("label resource type does not match the template item")
        return {**item, "color": row.color, "description": row.description}
    if kind == "quick_actions":
        if row.visibility != "public" or row.status != "active":
            raise _bad("only active team quick actions can be published")
        key = (ref(f"{row.target_type}s", row.target_id, kind, row, required=True) if row.target_type else None)
        return {**item, "target_type": row.target_type, "target_key": key, "description": row.description,
                "prompt": row.prompt}
    if kind != "views" or not row.shared or (row.config_json or {}).get("scope", "issues") != "issues":
        raise _bad("only shared team issue views can be published")

    workflow_by_status = {step["status_key"]: w["key"] for w in reversed(list(workflow_items))
                          for step in w["steps"] if step.get("status")}
    bindings: list[dict] = []
    refs: list[str] = []
    mapped: dict[tuple[str, str], str] = {}
    catalogs: dict[str, dict[str, str]] = {}

    def map_id(ref_kind: str, oid: str) -> str:
        if ref_kind in ("employee", "label", "squad"):
            key = ref(f"{ref_kind}s", oid, kind, row, required=True)
            if key and key not in refs:
                refs.append(key)
            return key or ""
        if ref_kind == "property":
            prop = session.get(tm.TeamProperty, oid)
            if prop is None or prop.space_id != row.space_id or prop.archived_at or prop.deleted_at:
                raise _bad(f"shared view {row.name!r} uses an unavailable property")
            ref_kind = f"property_{prop.type}"
        if (ref_kind, oid) in mapped:
            return mapped[(ref_kind, oid)]
        if ref_kind not in catalogs:
            options = binding_options(session, row.space_id, [ref_kind], principals)[ref_kind]
            catalogs[ref_kind] = {o["id"]: o["name"] for o in options}
        if oid not in catalogs[ref_kind]:
            raise _bad(f"shared view {row.name!r} uses an unavailable {ref_kind}")
        key = f"b{len(bindings) + 1}"
        slot = {"key": key, "kind": ref_kind, "name": catalogs[ref_kind][oid], "required": True}
        if ref_kind == "status" and oid in workflow_by_status:
            slot["workflow_key"] = workflow_by_status[oid]
            slot["required"] = False
            if slot["workflow_key"] not in refs:
                refs.append(slot["workflow_key"])
        bindings.append(slot)
        mapped[(ref_kind, oid)] = key
        return key

    def values(src: str, _dst: str, filters: list, actor: Callable) -> list:
        return _property_values(session.get(tm.TeamProperty, src), filters, actor, installing=False)

    try:
        config = _map_config(row.config_json or {}, map_id, values)
    except (TypeError, ValueError, KeyError, AttributeError) as error:
        raise _bad(f"shared view {row.name!r} has invalid configuration") from error
    return {**item, "config": config, "needs": refs, "bindings": bindings}


def needs(obj: dict) -> list[str]:
    return [obj["target_key"]] if obj.get("target_key") else list(obj.get("needs") or [])


def install(ctx: TeamContext, session: Session, kind: str, space_id: str, user_id: str, obj: dict,
            choice: dict, ids: dict[str, str], principals: access.Principals) -> str:
    if kind in LABEL_TYPES:
        return issues.create_label(session, ctx, space_id=space_id, actor_type=ACTOR_MEMBER, actor_id=user_id,
                                   fields={"name": choice["name"], "color": obj["color"],
                                           "description": obj["description"], "resource_type": LABEL_TYPES[kind]}).id
    if kind == "quick_actions":
        return quick_actions.create_quick_action(session, space_id, user_id, {
            "name": choice["name"], "visibility": "public", "prompt": obj["prompt"], "description": obj["description"],
            "target_type": obj["target_type"], "target_id": ids.get(obj["target_key"])}).id
    assert kind == "views"
    specs = obj.get("bindings") or []
    # 调用方已校验显式选择的类型和空间。随工作流创建的新状态须等工作流安装后取本地 key。
    selected = dict(choice.get("bindings") or {})
    for slot in specs:
        if not selected.get(slot["key"]) and slot.get("workflow_key"):
            wf = session.get(tm.TeamWorkflow, ids[slot["workflow_key"]])
            statuses = workflows.status_map(session, space_id)
            match = next((key for step in workflows.flow_of(wf).steps if (key := step["status_key"]) in statuses
                          and statuses[key].name.casefold() == slot["name"].casefold()), None)
            if match is None:
                raise _bad(f"select a local status for {slot['name']!r}; the chosen workflow has no matching step")
            selected[slot["key"]] = match

    def map_id(ref_kind: str, key: str) -> str:
        return ids[key] if ref_kind in ("employee", "squad", "label") else selected[key]

    def values(_src: str, dst: str, filters: list, actor: Callable) -> list:
        return _property_values(session.get(tm.TeamProperty, dst), filters, actor, installing=True)

    config = _map_config(obj["config"], map_id, values)
    return issue_views.create_saved_view(session, space_id, {"name": choice["name"], "shared": True,
                                                            "config": config}, user_id)["id"]


def _view_filters_contain(session: Session, space_id: str, value: str, fields: tuple[str, ...]) -> bool:
    configs = session.scalars(select(tm.TeamIssueView.config_json).where(tm.TeamIssueView.space_id == space_id))
    for config in configs:
        filters = (config or {}).get("filters")
        if isinstance(filters, dict):
            for field in fields:
                selected = filters.get(field)
                if isinstance(selected, list) and value in selected:
                    return True
    return False


def view_uses_actor(session: Session, space_id: str, actor_type: str, actor_id: str) -> bool:
    return _view_filters_contain(session, space_id, f"{actor_type}:{actor_id}", ("assignee", "creator"))


def undo(session: Session, kind: str, row: Any, user_id: str) -> str | None:
    if row.created_at != row.updated_at:
        return "in_use"
    if kind == "views":
        pinned = select(tm.TeamPin.user_id).where(tm.TeamPin.item_type == "view", tm.TeamPin.item_id == row.id)
        if row.revision != 1 or session.scalar(pinned):
            return "in_use"
        issue_views.delete_saved_view(session, row.id, user_id)
    elif kind == "quick_actions":
        if row.use_count or row.last_used_at:
            return "in_use"
        quick_actions._emit(session, "quick_action:deleted", row, user_id)
        session.delete(row)
    else:
        if kind == "skill_labels":
            assigned = select(tm.TeamSkillLabel.skill_id).where(tm.TeamSkillLabel.label_id == row.id)
        else:
            assert kind == "labels"
            assigned = select(tm.TeamIssueLabel.issue_id).where(tm.TeamIssueLabel.label_id == row.id)
            if _view_filters_contain(session, row.space_id, row.id, ("label",)):
                return "in_use"
        if session.scalar(assigned):
            return "in_use"
        session.delete(row)
        publish(session, "label:deleted", {"label_id": row.id}, space_id=row.space_id,
                actor_type=ACTOR_MEMBER, actor_id=user_id)
    session.flush()
    return None
