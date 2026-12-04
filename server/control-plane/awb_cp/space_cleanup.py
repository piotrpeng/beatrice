"""管理端空间清理：扫描、清理单、浏览、清理规则。删除不进回收站，直接删。

判定和执行都在执行节点（``awb_node.space_ops``），这里只做三件事：校验参数、把一张清理单
按目标（账号或节点数据目录）逐个转给节点并记进度、按规则定时 / 按阈值自动发起清理单。

浏览、扫描不建清理单，记一行 ``space-audit`` 日志。
"""

from __future__ import annotations

import logging
import re
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from typing import Any, Callable
from zoneinfo import ZoneInfo

from awb_common import space
from awb_cp.service import ControlPlaneError, NotFoundError

log = logging.getLogger("awb.control.space")

RULES_KEY = "space.cleanup.rules"
RULE_STATE_KEY = "space.cleanup.rule_state"
#: 同一条规则对同一节点 / 同一账号的阈值触发，隔这么久才再来一次
RULE_COOLDOWN_SEC = 6 * 3600
#: 「每天几点」按北京时间
RULE_TZ = ZoneInfo("Asia/Shanghai")

SCAN_TIMEOUT = 600
CLEAN_TIMEOUT = 1900
LIST_TIMEOUT = 300
SCAN_WORKERS = 4

_RULE_ID = re.compile(r"^[A-Za-z0-9_-]{1,80}$")
RULE_NAME_MAX = 100
TRIGGERS = ("daily", "node_disk", "user_quota")

DEFAULT_RULES: list[dict[str, Any]] = [
    {
        "id": "default-node-disk",
        "name": "节点磁盘超过 85% 时清理临时文件",
        "enabled": True,
        "trigger": {"kind": "node_disk", "percent": 85},
        "scope": {},
        "exclude_user_ids": [],
        "items": space.normalize_items({key: {} for key in sorted(space.LOW_RISK_KEYS)}),
    }
]


class SpaceError(ControlPlaneError):
    def __init__(self, message: str, code: str) -> None:
        super().__init__(message)
        self.code = code


def _wrap(fn: Callable[[], Any]) -> Any:
    try:
        return fn()
    except space.SpaceError as error:
        raise SpaceError(str(error), error.code) from error


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class SpaceCleanup:
    def __init__(
        self,
        *,
        store: Any,
        service: Any,
        node_call: Callable[..., Any],
        run_async: Callable[[Callable[[], None]], None] | None = None,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self.store = store
        self.service = service
        self.node_call = node_call
        self.clock = clock
        self._run_async = run_async or (lambda fn: threading.Thread(target=fn, name="space-clean", daemon=True).start())
        self._rule_lock = threading.Lock()
        self.on_rules_changed: Callable[[], None] | None = None
        self.has_threshold_rules = self._has_threshold_rules(self.rules())
        # 控制面重启时还在跑的清理单不会再有人推进
        self.store.fail_running_space_orders("控制面重启，清理中断")

    # -- 账号 / 节点 ---------------------------------------------------------

    def _user(self, user_id: Any) -> dict[str, Any]:
        view = self.service.operator_view(str(user_id or ""))
        if not view.get("home_node_id"):
            raise ControlPlaneError(f"user has no assigned execution node: {view.get('username')}")
        return view

    def _call(self, user: dict[str, Any], method: str, params: dict[str, Any], timeout: float) -> Any:
        return self.node_call(str(user["home_node_id"]), method, {"user_id": user["id"], **params}, timeout=timeout)

    @staticmethod
    def _audit(action: str, ip: str | None, **detail: Any) -> None:
        log.info("space-audit action=%s ip=%s %s", action, ip or "-", " ".join(f"{k}={v}" for k, v in detail.items()))

    # -- 清单 / 扫描 / 浏览 -------------------------------------------------

    def catalog(self) -> dict[str, Any]:
        return {
            "items": [{k: v for k, v in item.items() if k != "roots"} | {"roots": list(item.get("roots", ()))} for item in space.CATALOG],
        }

    def scan(self, params: dict[str, Any], ip: str | None = None) -> dict[str, Any]:
        user_ids = params.get("user_ids")
        if not isinstance(user_ids, list) or not user_ids:
            raise SpaceError("user_ids required", "bad_params")
        items = _wrap(lambda: space.normalize_items(params.get("items")))
        top = bool(params.get("top_files"))
        self._audit("scan", ip, users=len(user_ids), items=",".join(items))

        def one(user_id: Any) -> dict[str, Any]:
            try:
                user = self._user(user_id)
            except ControlPlaneError as error:
                return {"user_id": str(user_id), "ok": False, "error": str(error)}
            base = {"user_id": user["id"], "username": user["username"], "node_id": user["home_node_id"]}
            try:
                result = self._call(user, "space_scan", {"items": items, "top_files": top}, SCAN_TIMEOUT)
            except ControlPlaneError as error:
                return {**base, "ok": False, "error": str(error)}
            return {**base, "ok": True, **result}

        with ThreadPoolExecutor(max_workers=SCAN_WORKERS) as pool:
            return {"users": list(pool.map(one, user_ids))}

    def list(self, params: dict[str, Any], ip: str | None = None) -> dict[str, Any]:
        rel = _wrap(lambda: space.normalize_rel(params.get("path")))
        if params.get("node_id"):
            node_id = str(params["node_id"])
            self._audit("browse", ip, node=node_id, path=rel or "/")
            body = {"scope": "node", "path": rel, "refresh": bool(params.get("refresh"))}
            listing = self.node_call(node_id, "space_list", body, timeout=LIST_TIMEOUT)
            # 节点上的账号名就是控制面的账号 id（节点自己的 id 是另一套），管理端拿它跳到账号页
            for entry in listing.get("entries") or []:
                if "account" in entry:
                    entry["account_id"] = entry.pop("account")
            return listing
        user = self._user(params.get("user_id"))
        self._audit("browse", ip, user=user["username"], path=rel or "/")
        return self._call(user, "space_list", {"path": rel, "refresh": bool(params.get("refresh"))}, LIST_TIMEOUT)

    # -- 清理单 -------------------------------------------------------------

    def _targets(self, raw: Any) -> list[dict[str, Any]]:
        if not isinstance(raw, list) or not raw:
            raise SpaceError("targets required", "bad_params")
        out = []
        for target in raw:
            if not isinstance(target, dict):
                raise SpaceError("target must be an object", "bad_params")
            if bool(target.get("node_id")) == bool(target.get("user_id")):
                raise SpaceError("each target needs exactly one of user_id / node_id", "bad_params")
            if target.get("node_id"):
                # 节点数据目录只能按路径删
                paths = target.get("paths")
                if target.get("items") is not None or not isinstance(paths, list) or not paths:
                    raise SpaceError("node target needs a non-empty paths list", "bad_params")
                out.append({"node_id": str(target["node_id"]), "paths": [_wrap(lambda p=p: space.normalize_rel(p)) for p in paths]})
                continue
            has_items, has_paths = target.get("items") is not None, target.get("paths") is not None
            if has_items == has_paths:
                raise SpaceError("each target needs exactly one of items / paths", "bad_params")
            entry: dict[str, Any] = {"user_id": str(target["user_id"])}
            if has_items:
                entry["items"] = _wrap(lambda: space.normalize_items(target["items"]))
            else:
                if not isinstance(target["paths"], list) or not target["paths"]:
                    raise SpaceError("paths must be a non-empty list", "bad_params")
                entry["paths"] = [_wrap(lambda p=p: space.normalize_rel(p)) for p in target["paths"]]
            out.append(entry)
        return out

    def clean(self, params: dict[str, Any], ip: str | None = None) -> dict[str, Any]:
        targets = self._targets(params.get("targets"))
        source = "browse" if any("paths" in t for t in targets) else "manual"
        return self._start(source=source, rule_id=None, targets=targets, ip=ip)

    def _start(self, *, source: str, rule_id: str | None, targets: list[dict[str, Any]], ip: str | None) -> dict[str, Any]:
        order_id = "sco_" + uuid.uuid4().hex[:20]
        order = self.store.create_space_order(id=order_id, source=source, rule_id=rule_id, targets=targets, client_ip=ip)
        self._audit("clean", ip, order=order_id, source=source, targets=len(targets))
        self._run_async(lambda: self._run(order_id))
        return order

    def _run(self, order_id: str) -> None:
        order = self.store.get_space_order(order_id)
        results: list[dict[str, Any]] = []
        cancelled = False
        for target in order["targets"]:
            if self.store.get_space_order(order_id)["cancel_requested"]:
                cancelled = True
                break
            results.append(self._run_one(order, target))
            self.store.update_space_order(order_id, results=results, freed_bytes=sum(r.get("freed_bytes") or 0 for r in results))
        errored = [r for r in results if r["status"] != "done"]
        if cancelled:
            status = "cancelled"
        elif results and len(errored) == len(results):
            status = "failed"
        elif errored or any(r.get("failed") for r in results):
            status = "partial"
        else:
            status = "done"
        self.store.update_space_order(order_id, status=status, finished_at=_now_iso())
        log.info("space order finished id=%s status=%s users=%d", order_id, status, len(results))

    def _run_one(self, order: dict[str, Any], target: dict[str, Any]) -> dict[str, Any]:
        base: dict[str, Any] = {"user_id": target.get("user_id"), "username": "", "node_id": target.get("node_id") or "",
                                "cleaned": [], "skipped": [], "failed": [], "freed_bytes": 0}
        try:
            if target.get("node_id"):
                body = {"scope": "node", "order_id": order["id"], "paths": target["paths"]}
                result = self.node_call(target["node_id"], "space_clean", body, timeout=CLEAN_TIMEOUT)
            else:
                user = self._user(target["user_id"])
                base.update(username=user["username"], node_id=user["home_node_id"])
                body = {"order_id": order["id"], **{k: v for k, v in target.items() if k != "user_id"}}
                result = self._call(user, "space_clean", body, CLEAN_TIMEOUT)
        except Exception as error:  # noqa: BLE001 — 一个目标失败不影响下一个
            log.warning("space clean failed order=%s target=%s: %s", order["id"], target.get("user_id") or target.get("node_id"), error)
            return {**base, "status": "failed", "error": str(error)}
        return {**base, **result, "status": "done"}

    def order_get(self, params: dict[str, Any]) -> dict[str, Any]:
        order = self.store.get_space_order(str(params.get("order_id") or ""))
        if order is None:
            raise NotFoundError(f"cleanup order not found: {params.get('order_id')}")
        return order

    def orders(self, params: dict[str, Any]) -> dict[str, Any]:
        limit = params.get("limit", 100)
        if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= 500:
            raise SpaceError("limit must be 1..500", "bad_params")
        return {"orders": self.store.list_space_orders(limit)}

    def order_cancel(self, params: dict[str, Any]) -> dict[str, Any]:
        order = self.order_get(params)
        if order["status"] == "running":
            self.store.update_space_order(order["id"], cancel_requested=True)
        return self.order_get(params)

    # -- 规则 ---------------------------------------------------------------

    def rules(self) -> list[dict[str, Any]]:
        stored = self.store.get_platform_setting(RULES_KEY)
        return DEFAULT_RULES if stored is None else list(stored)

    def rules_get(self) -> dict[str, Any]:
        return {"rules": self.rules(), "catalog": self.catalog()["items"]}

    @staticmethod
    def _has_threshold_rules(rules: list[dict[str, Any]]) -> bool:
        return any(rule["enabled"] and rule["trigger"]["kind"] != "daily" for rule in rules)

    def rules_set(self, params: dict[str, Any], ip: str | None = None) -> dict[str, Any]:
        raw = params.get("rules")
        if not isinstance(raw, list):
            raise SpaceError("rules must be a list", "bad_params")
        rules = [self._rule(r) for r in raw]
        if len({r["id"] for r in rules}) != len(rules):
            raise SpaceError("duplicate rule id", "space_rule_invalid")
        with self._rule_lock:
            self.store.set_platform_setting(RULES_KEY, rules, updated_by="admin")
            self.has_threshold_rules = self._has_threshold_rules(rules)
        if self.on_rules_changed is not None:
            self.on_rules_changed()
        self._audit("rules_set", ip, rules=len(rules))
        return {"rules": rules}

    def _rule(self, raw: Any) -> dict[str, Any]:
        def bad(message: str) -> SpaceError:
            return SpaceError(message, "space_rule_invalid")

        if not isinstance(raw, dict):
            raise bad("rule must be an object")
        rule_id = str(raw.get("id") or "")
        if not _RULE_ID.match(rule_id):
            raise bad("rule id must be 1-80 letters, digits, - or _")
        name = str(raw.get("name") or "").strip()
        if not name:
            raise bad("rule name required")
        if len(name) > RULE_NAME_MAX:
            raise bad(f"rule name must be {RULE_NAME_MAX} characters or fewer")
        trigger = raw.get("trigger") if isinstance(raw.get("trigger"), dict) else {}
        kind = trigger.get("kind")
        if kind not in TRIGGERS:
            raise bad(f"trigger.kind must be one of {TRIGGERS}")
        if kind == "daily":
            hour = trigger.get("hour")
            if isinstance(hour, bool) or not isinstance(hour, int) or not 0 <= hour <= 23:
                raise bad("trigger.hour must be 0..23")
            clean_trigger: dict[str, Any] = {"kind": kind, "hour": hour}
        else:
            percent = trigger.get("percent")
            if isinstance(percent, bool) or not isinstance(percent, int) or not 1 <= percent <= 100:
                raise bad("trigger.percent must be 1..100")
            clean_trigger = {"kind": kind, "percent": percent}
        scope_raw = raw.get("scope") if isinstance(raw.get("scope"), dict) else {}
        scope: dict[str, Any] = {}
        for key in ("node_ids", "user_ids"):
            if scope_raw.get(key):
                if not isinstance(scope_raw[key], list):
                    raise bad(f"scope.{key} must be a list")
                scope[key] = [str(v) for v in scope_raw[key]]
        if scope_raw.get("kind"):
            if scope_raw["kind"] not in ("human", "ai"):
                raise bad("scope.kind must be human or ai")
            scope["kind"] = scope_raw["kind"]
        exclude = raw.get("exclude_user_ids") or []
        if not isinstance(exclude, list):
            raise bad("exclude_user_ids must be a list")
        try:
            items = space.normalize_items(raw.get("items"))
        except space.SpaceError as error:
            raise bad(str(error)) from error
        return {
            "id": rule_id, "name": name, "enabled": bool(raw.get("enabled")), "trigger": clean_trigger,
            "scope": scope, "exclude_user_ids": [str(v) for v in exclude], "items": items,
        }

    def _rule_users(self, rule: dict[str, Any], *, node_id: str | None = None, user_id: str | None = None) -> list[dict[str, Any]]:
        scope, exclude = rule["scope"], set(rule["exclude_user_ids"])
        out = []
        for user in self.service.list_operators():
            if not user.get("home_node_id") or user["id"] in exclude or user.get("username") in exclude:
                continue
            if scope.get("user_ids") and user["id"] not in scope["user_ids"] and user.get("username") not in scope["user_ids"]:
                continue
            if scope.get("node_ids") and user["home_node_id"] not in scope["node_ids"]:
                continue
            if scope.get("kind") and user.get("kind") != scope["kind"]:
                continue
            if node_id and user["home_node_id"] != node_id:
                continue
            if user_id and user["id"] != user_id:
                continue
            out.append(user)
        return out

    def _run_rule(self, rule: dict[str, Any], users: list[dict[str, Any]], ip: str | None) -> dict[str, Any] | None:
        if not users:
            return None
        targets = [{"user_id": u["id"], "items": rule["items"]} for u in users]
        return self._start(source="rule", rule_id=rule["id"], targets=targets, ip=ip)

    def rule_run(self, params: dict[str, Any], ip: str | None = None) -> dict[str, Any]:
        rule_id = str(params.get("rule_id") or "")
        rule = next((r for r in self.rules() if r["id"] == rule_id), None)
        if rule is None:
            raise NotFoundError(f"cleanup rule not found: {rule_id}")
        order = self._run_rule(rule, self._rule_users(rule), ip)
        if order is None:
            raise SpaceError("no account matches this rule", "space_rule_no_targets")
        return order

    def tick(self, node_ids: set[str] | None = None, *, daily: bool = True) -> list[str]:
        """Evaluate daily rules and the nodes whose resource snapshots changed."""
        with self._rule_lock:
            return self._tick(node_ids, daily=daily)

    def next_daily_delay(self) -> float | None:
        local = datetime.fromtimestamp(self.clock(), RULE_TZ)
        deadlines = []
        for rule in self.rules():
            trigger = rule["trigger"]
            if rule["enabled"] and trigger["kind"] == "daily":
                today = local.replace(hour=trigger["hour"], minute=0, second=0, microsecond=0)
                deadlines.append(today if today > local else today + timedelta(days=1))
        return min((due - local).total_seconds() for due in deadlines) if deadlines else None

    def _tick(self, node_ids: set[str] | None, *, daily: bool) -> list[str]:
        rules = [
            rule for rule in self.rules() if rule.get("enabled") and
            (daily if rule["trigger"]["kind"] == "daily" else node_ids is None or bool(node_ids))
        ]
        if not rules:
            return []
        state = self.store.get_platform_setting(RULE_STATE_KEY) or {}
        now = self.clock()
        local = datetime.fromtimestamp(now, RULE_TZ)
        nodes = None
        snapshots = None
        changed = False
        started: list[str] = []

        def cooled(bucket: dict[str, Any], key: str) -> bool:
            return now - float(bucket.get(key) or 0) >= RULE_COOLDOWN_SEC

        for rule in rules:
            mine = state.setdefault(rule["id"], {})
            trigger = rule["trigger"]
            if trigger["kind"] == "daily":
                today = local.date().isoformat()
                if local.hour == trigger["hour"] and mine.get("daily") != today:
                    mine["daily"] = today
                    changed = True
                    order = self._run_rule(rule, self._rule_users(rule), "rule")
                    started += [order["id"]] if order else []
            elif trigger["kind"] == "node_disk":
                bucket = mine.setdefault("nodes", {})
                if nodes is None:
                    nodes = self.service.list_nodes_with_user_counts()
                for node in nodes:
                    if node_ids is not None and node["id"] not in node_ids:
                        continue
                    if node.get("status") != "online" or not cooled(bucket, node["id"]):
                        continue
                    percent = (node.get("resource") or {}).get("disk_percent")
                    if percent is not None and float(percent) >= trigger["percent"]:
                        bucket[node["id"]] = now
                        changed = True
                        order = self._run_rule(rule, self._rule_users(rule, node_id=node["id"]), "rule")
                        started += [order["id"]] if order else []
            else:
                bucket = mine.setdefault("users", {})
                by_name = {u["username"]: u for u in self._rule_users(rule)}
                if snapshots is None:
                    snapshots = self.service.list_nodes()
                for node in snapshots:
                    if node_ids is not None and node["id"] not in node_ids:
                        continue
                    rows = ((node.get("metadata") or {}).get("resources") or {}).get("operators") or []
                    for row in rows if isinstance(rows, list) else []:
                        user = by_name.get(str((row or {}).get("operator_id") or ""))
                        percent = ((row or {}).get("disk") or {}).get("quota_used_percent")
                        if user is None or percent is None or float(percent) < trigger["percent"] or not cooled(bucket, user["id"]):
                            continue
                        bucket[user["id"]] = now
                        changed = True
                        order = self._run_rule(rule, [user], "rule")
                        started += [order["id"]] if order else []
        if changed:
            self.store.set_platform_setting(RULE_STATE_KEY, state, updated_by="space-rules")
        return started


def control_methods(cleanup: SpaceCleanup, ip: Callable[[], str | None]) -> dict[str, Callable[[dict[str, Any]], Any]]:
    return {
        "admin_space_catalog": lambda p: cleanup.catalog(),
        "admin_space_scan": lambda p: cleanup.scan(p, ip()),
        "admin_space_list": lambda p: cleanup.list(p, ip()),
        "admin_space_clean": lambda p: cleanup.clean(p, ip()),
        "admin_space_orders": cleanup.orders,
        "admin_space_order_get": cleanup.order_get,
        "admin_space_order_cancel": cleanup.order_cancel,
        "admin_space_rules_get": lambda p: cleanup.rules_get(),
        "admin_space_rules_set": lambda p: cleanup.rules_set(p, ip()),
        "admin_space_rule_run": lambda p: cleanup.rule_run(p, ip()),
    }
