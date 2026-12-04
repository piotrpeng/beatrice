"""节点组长的只读用量报表；权限每次按控制面当前归属重新判定。"""
from __future__ import annotations

from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo
import re
from typing import Any, Callable

from awb_cp.control_store import NotFoundError
from awb_cp.service import ValidationError
from awb_cp.team.core import TeamForbidden


def leader_key(node_id: str) -> str:
    return f"node.usage_leader.{node_id}"


def leader_config(service: Any, node_id: str, *, user_id: str | None = None, save: bool = False) -> dict:
    if service.store.get_node(node_id) is None:
        raise NotFoundError("node not found")
    candidates = [u for u in service.store.list_users() if u.get("home_node_id") == node_id
                  and u.get("kind") == "human" and u.get("active") and u.get("lifecycle") in (None, "active")]
    if save:
        if user_id is not None and (not isinstance(user_id, str) or not user_id or len(user_id) > 80):
            raise ValidationError("user_id 必须是账号 id，取消组长传 null")
        if user_id is not None and user_id not in {u["id"] for u in candidates}:
            raise ValidationError("组长必须是本节点的在用真人成员")
        service.store.set_platform_setting(leader_key(node_id), user_id, updated_by="admin")
    configured = service.store.get_platform_setting(leader_key(node_id))
    return {"leader_id": configured if configured in {u["id"] for u in candidates} else None,
            "candidates": [{"id": u["id"], "name": u.get("display_name") or u["username"]} for u in candidates]}


def access(service: Any, user: dict) -> dict:
    # 忽略票里可能过期的归属和角色，重新读取当前账号和 assignment。
    current = service.store.get_user(user["id"])
    assignment = service.store.get_user_assignment(user["id"])
    nid = assignment["node_id"] if assignment else None
    allowed = bool(current and current.get("active") and current.get("kind") == "human"
                   and current.get("lifecycle") in (None, "active") and nid
                   and service.store.get_platform_setting(leader_key(nid)) == user["id"])
    node = service.store.get_node(nid) if allowed else None
    return {"allowed": bool(node), "node": {"id": node["id"], "name": node["name"]} if node else None}


def require_leader(service: Any, user: dict) -> dict:
    result = access(service, user)
    if not result["allowed"]:
        raise TeamForbidden("仅本节点当前组长可查看节点用量", "node_usage_forbidden")
    return result["node"]


def read(
    service: Any, user: dict, params: dict, call: Callable, *, include_avatars: bool = False,
) -> dict:
    node = require_leader(service, user)
    if params.get("view") not in ("quota", "history"):
        raise ValidationError("view must be quota or history")
    nid = node["id"]
    users = service.store.list_users()
    current = [u for u in users if u.get("home_node_id") == nid and u.get("kind") == "human"
               and u.get("active") and u.get("lifecycle") in (None, "active")]
    updated = datetime.now(timezone.utc).isoformat()
    if params["view"] == "quota":
        try:
            payload = call(nid, "user_quota_list", {})
            by_id = {r["name"]: r for r in payload["operators"]}
        except Exception:
            by_id = {}
        rows = []
        for u in current:
            q = by_id.get(u["id"])
            rows.append({"user_id": u["id"], "name": u.get("display_name") or u["username"],
                         "username": u["username"], "available": q is not None,
                         **{k: q.get(k) if q else None for k in ("token_quota_limit", "token_quota_used",
                            "token_quota_used_percent", "token_quota_resets_at")}})
        rows.sort(key=lambda r: (r["available"], -(r["token_quota_used_percent"] or 0), r["name"]))
        require_leader(service, user)
        return {"node": node, "updated_at": datetime.now(timezone.utc).isoformat(), "members": rows}

    try:
        if any(not isinstance(params.get(k), str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", params[k]) for k in ("start_date", "end_date")):
            raise ValueError("invalid date format")
        start, end = date.fromisoformat(params["start_date"]), date.fromisoformat(params["end_date"])
    except (ValueError, TypeError, KeyError) as e:
        raise ValidationError("请提供有效起止日期") from e
    today = datetime.now(ZoneInfo("Asia/Shanghai")).date()
    if start < today - timedelta(days=279) or end > today:
        raise ValidationError("请选择最近 280 天内的日期")
    days = (end - start).days + 1
    if days < 1 or days > 280:
        raise ValidationError("时间范围必须在 1–280 天内")
    user_by_ref = {str(ref): u for u in users for ref in (u["id"], u["username"])}
    if include_avatars:
        data = call(nid, "node_usage_daily", {"start_date": start.isoformat(), "end_date": end.isoformat()})
        members: dict[str, dict] = {}
        member_ids = {u["id"] for u in current}
        for row in data["per_operator"]:
            ref = str(row["operator"])
            found = user_by_ref.get(ref.removeprefix("op#"))
            key = found["id"] if found else ref
            if found:
                member_ids.add(key)
            member = members.setdefault(key, {
                "account_key": key, "user_id": key if found else None,
                "name": (found.get("display_name") or found["username"]) if found else "历史账号",
                "kind": found.get("kind", "human") if found else "historical",
                "daily": {},
            })
            for point in row["daily"]:
                day = point["day"]
                member["daily"][day] = member["daily"].get(day, 0) + point["total_tokens"]
        for member in members.values():
            member["daily"] = [{"day": day, "total_tokens": tokens}
                               for day, tokens in sorted(member["daily"].items())]
        avatars = service.store.get_user_avatars(member_ids)
        require_leader(service, user)
        return {"node": node, "updated_at": updated, "start_date": start.isoformat(), "end_date": end.isoformat(),
                "member_count": len(current), "members": list(members.values()),
                "daily_by_engine_model": data["daily_by_engine_model"], "avatars": avatars}

    old_end = start - timedelta(days=1)
    old_start = start - timedelta(days=days)
    def report(a: date, b: date, *, model_days: bool) -> dict:
        return call(nid, "usage_overview", {
            "start_date": a.isoformat(), "end_date": b.isoformat(), "model_days": model_days,
        })

    data = report(start, end, model_days=True)
    try:
        prev = report(old_start, old_end, model_days=False)
    except Exception:
        prev = None

    def sanitize(raw: dict | None) -> dict | None:
        if raw is None:
            return None
        rows = []
        for row in raw.get("per_operator", []):
            ref = str(row["operator"])
            found = user_by_ref.get(ref.removeprefix("op#"))
            buckets = {point["day"]: point for point in row.get("daily", [])}
            rows.append({**{k: row.get(k) for k in ("total_tokens", "input_tokens", "output_tokens",
                "cache_read_tokens", "cache_creation_tokens", "total_cost_usd", "turns", "daily")},
                "account_key": found["id"] if found else ref,
                "user_id": found["id"] if found else None,
                "name": (found.get("display_name") or found["username"]) if found else "历史账号",
                "kind": found.get("kind", "human") if found else "historical",
                "current": bool(found and found.get("home_node_id") == nid and found.get("active") and found.get("lifecycle") in (None, "active")),
                "daily": [buckets.get(point["day"], {"day": point["day"], "total_tokens": 0, "total_cost_usd": 0, "turns": 0}) for point in raw["daily"]]})
        # 账号迁回后旧账以稳定 user_id 留存，新账以节点 operator id 记账；展示时合回同一个人。
        merged = {}
        fields = ("total_tokens", "input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens", "total_cost_usd", "turns")
        for row in rows:
            key = row["account_key"]
            if key not in merged:
                merged[key] = row
                continue
            target = merged[key]
            for field in fields:
                target[field] = (target.get(field) or 0) + (row.get(field) or 0)
            by_day = {point["day"]: dict(point) for point in target["daily"]}
            for point in row["daily"]:
                bucket = by_day.setdefault(point["day"], {"day": point["day"]})
                for field in fields:
                    bucket[field] = (bucket.get(field) or 0) + (point.get(field) or 0)
            target["daily"] = [by_day[day] for day in sorted(by_day)]
        return {"totals": raw["totals"], "daily": raw["daily"], "models": raw.get("models", []),
                "members": sorted(merged.values(), key=lambda row: row.get("total_tokens") or 0, reverse=True)}
    current_report = sanitize(data)
    previous_report = sanitize(prev)
    require_leader(service, user)
    return {"node": node, "updated_at": updated, "start_date": start.isoformat(), "end_date": end.isoformat(),
            "granularity": data["granularity"], "member_count": len(current), "current": current_report,
            "daily_by_engine_model": data["daily_by_engine_model"], "previous": previous_report}
