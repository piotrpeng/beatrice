"""控制面空间清理：参数校验、清理单逐账号执行与状态、取消、重启收尾、清理规则与定时触发。

真 ControlStore（SQLite 内存库）；账号、节点视图和节点调用是假的。
"""

from __future__ import annotations

from datetime import datetime
from typing import Any

import pytest
from sqlalchemy import create_engine
from sqlalchemy.pool import StaticPool

from awb_cp.control_store import ControlStore
from awb_cp.service import ControlPlaneError
from awb_cp.space_cleanup import DEFAULT_RULES, RULE_COOLDOWN_SEC, RULE_TZ, SpaceCleanup, SpaceError

USERS = [
    {"id": "u1", "username": "alice", "home_node_id": "n1", "kind": "human"},
    {"id": "u2", "username": "bob", "home_node_id": "n1", "kind": "human"},
    {"id": "u3", "username": "emp-x", "home_node_id": "n2", "kind": "ai"},
]
TMP = {"tmp_other": {"days": 3}}


class FakeService:
    def __init__(self) -> None:
        self.nodes = [
            {"id": "n1", "status": "online", "resource": {"disk_percent": 50.0}},
            {"id": "n2", "status": "online", "resource": {"disk_percent": 50.0}},
        ]
        self.quota: dict[str, float] = {}

    def operator_view(self, ident: str) -> dict[str, Any]:
        for user in USERS:
            if ident in (user["id"], user["username"]):
                return dict(user)
        raise ControlPlaneError(f"user not found: {ident}")

    def list_operators(self) -> list[dict[str, Any]]:
        return [dict(u) for u in USERS]

    def list_nodes_with_user_counts(self) -> list[dict[str, Any]]:
        return self.nodes

    def list_nodes(self) -> list[dict[str, Any]]:
        rows = [{"operator_id": u["username"], "disk": {"quota_used_percent": self.quota.get(u["id"])}} for u in USERS]
        return [{"id": "n1", "metadata": {"resources": {"operators": rows}}}]


@pytest.fixture
def env():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool, future=True)
    store = ControlStore(engine=engine)
    calls: list[tuple[str, str, dict[str, Any]]] = []
    failing: set[str] = set()
    hooks: dict[str, Any] = {}

    def node_call(node_id: str, method: str, params: dict[str, Any], timeout: float = 0) -> Any:
        calls.append((node_id, method, params))
        if params.get("user_id") in failing:
            raise ControlPlaneError("execution node unavailable")
        if hook := hooks.get(method):
            hook(params)
        if method == "space_clean":
            return {"cleaned": ["home/tmp/a"], "skipped": [], "failed": [], "freed_bytes": 10}
        return {"ok": True}

    clock = {"now": datetime(2026, 11, 7, 3, 10, tzinfo=RULE_TZ).timestamp()}
    service = FakeService()
    cleanup = SpaceCleanup(store=store, service=service, node_call=node_call, run_async=lambda fn: fn(), clock=lambda: clock["now"])

    class Env:
        pass

    e = Env()
    e.store, e.cleanup, e.calls, e.failing, e.hooks, e.clock, e.service = store, cleanup, calls, failing, hooks, clock, service
    return e


def _code(fn) -> str:
    with pytest.raises(SpaceError) as exc:
        fn()
    return exc.value.code


def test_clean_validates_targets(env) -> None:
    clean = env.cleanup.clean
    assert _code(lambda: clean({"targets": [{"user_id": "u1", "paths": ["../etc"]}]})) == "space_path_invalid"
    assert _code(lambda: clean({"targets": [{"user_id": "u1", "paths": ["/etc"]}]})) == "space_path_invalid"
    assert _code(lambda: clean({"targets": [{"node_id": "n1", "items": TMP}]})) == "bad_params"
    assert _code(lambda: clean({"targets": [{"node_id": "n1", "user_id": "u1", "paths": ["logs"]}]})) == "bad_params"
    assert _code(lambda: clean({"targets": [{"user_id": "u1", "items": {"nope": {}}}]})) == "space_items_invalid"
    assert _code(lambda: clean({"targets": [{"user_id": "u1", "items": TMP, "paths": ["home/tmp"]}]})) == "bad_params"
    assert env.calls == []


def test_order_runs_each_account_and_records_results(env) -> None:
    order = env.cleanup.clean({"targets": [{"user_id": "u1", "items": TMP}, {"user_id": "bob", "items": TMP}]})
    done = env.cleanup.order_get({"order_id": order["id"]})
    assert done["status"] == "done" and done["source"] == "manual" and done["freed_bytes"] == 20
    assert [r["username"] for r in done["results"]] == ["alice", "bob"]
    node, method, params = env.calls[0]
    assert (node, method) == ("n1", "space_clean")
    assert params == {"user_id": "u1", "order_id": order["id"], "items": TMP}
    assert done["finished_at"]


def test_unselected_account_gets_no_clean_call(env) -> None:
    order = env.cleanup.clean({"targets": [{"user_id": "u1", "items": TMP}]})
    done = env.cleanup.order_get({"order_id": order["id"]})
    assert done["status"] == "done"
    assert [r["username"] for r in done["results"]] == ["alice"]
    assert [p.get("user_id") for _, m, p in env.calls if m == "space_clean"] == ["u1"]


def test_paths_order_is_browse_and_failures_are_partial(env) -> None:
    env.failing.add("u2")
    order = env.cleanup.clean({"targets": [{"user_id": "u1", "paths": ["home/x"]}, {"user_id": "u2", "paths": ["home/y"]}]})
    done = env.cleanup.order_get({"order_id": order["id"]})
    assert done["source"] == "browse" and done["status"] == "partial"
    assert done["results"][1]["status"] == "failed" and "unavailable" in done["results"][1]["error"]
    env.failing.add("u1")
    again = env.cleanup.order_get({"order_id": env.cleanup.clean({"targets": [{"user_id": "u1", "paths": ["home/x"]}]})["id"]})
    assert again["status"] == "failed"


def test_node_target_goes_to_that_node(env) -> None:
    order = env.cleanup.clean({"targets": [{"node_id": "n2", "paths": ["logs/a.log", "operators/gone"]}]})
    done = env.cleanup.order_get({"order_id": order["id"]})
    assert env.calls[-1] == ("n2", "space_clean", {"scope": "node", "order_id": order["id"], "paths": ["logs/a.log", "operators/gone"]})
    assert done["status"] == "done" and done["source"] == "browse"
    assert (done["results"][0]["node_id"], done["results"][0]["user_id"], done["freed_bytes"]) == ("n2", None, 10)


def test_cancel_stops_before_next_account(env) -> None:
    env.hooks["space_clean"] = lambda params: env.store.update_space_order(params["order_id"], cancel_requested=True)
    order = env.cleanup.clean({"targets": [{"user_id": "u1", "items": TMP}, {"user_id": "u2", "items": TMP}]})
    done = env.cleanup.order_get({"order_id": order["id"]})
    assert done["status"] == "cancelled" and len(done["results"]) == 1


def test_restart_fails_running_orders(env) -> None:
    order = env.store.create_space_order(id="sco_x", source="manual", rule_id=None, targets=[], client_ip=None)
    assert order["status"] == "running"
    SpaceCleanup(store=env.store, service=env.service, node_call=lambda *a, **k: None)
    stale = env.store.get_space_order("sco_x")
    assert stale["status"] == "failed" and stale["error"]


def test_list_routes_to_account_or_node(env) -> None:
    env.cleanup.list({"user_id": "alice", "path": "home"})
    env.cleanup.list({"node_id": "n2", "path": "", "refresh": True})
    assert env.calls == [
        ("n1", "space_list", {"user_id": "u1", "path": "home", "refresh": False}),
        ("n2", "space_list", {"scope": "node", "path": "", "refresh": True}),
    ]
    assert _code(lambda: env.cleanup.list({"user_id": "u1", "path": "a/../b"})) == "space_path_invalid"


def test_node_listing_maps_account_name_to_control_id(env) -> None:
    entries = [{"name": "alice", "reason": "account", "account": "u1"}, {"name": "gone", "reason": None}]
    original = env.cleanup.node_call
    env.cleanup.node_call = lambda *a, **k: {"path": "operators", "entries": [dict(e) for e in entries]}
    try:
        listing = env.cleanup.list({"node_id": "n1", "path": "operators"})
    finally:
        env.cleanup.node_call = original
    assert listing["entries"][0]["account_id"] == "u1" and "account" not in listing["entries"][0]
    assert "account_id" not in listing["entries"][1]


# ---------------------------------------------------------------------------
# 规则
# ---------------------------------------------------------------------------


def _rule(**over: Any) -> dict[str, Any]:
    base = {
        "id": "r1", "name": "每天三点", "enabled": True, "trigger": {"kind": "daily", "hour": 3},
        "scope": {}, "exclude_user_ids": [], "items": TMP,
    }
    return {**base, **over}


def test_default_rules_until_saved(env) -> None:
    assert env.cleanup.rules_get()["rules"] == DEFAULT_RULES
    assert DEFAULT_RULES[0]["trigger"] == {"kind": "node_disk", "percent": 85}
    env.cleanup.rules_set({"rules": []})
    assert env.cleanup.rules_get()["rules"] == []


def test_rule_roundtrip_and_validation(env) -> None:
    rule = _rule(scope={"user_ids": ["u1", "u2"]}, exclude_user_ids=["u2"])
    assert env.cleanup.rules_set({"rules": [rule]})["rules"] == [rule]
    assert env.cleanup.rules_get()["rules"] == [rule]
    for bad in (
        _rule(id="bad id"), _rule(name=""), _rule(trigger={"kind": "weekly"}), _rule(trigger={"kind": "daily", "hour": 24}),
        _rule(trigger={"kind": "node_disk", "percent": 0}), _rule(items={"nope": {}}), _rule(scope={"kind": "robot"}),
    ):
        assert _code(lambda bad=bad: env.cleanup.rules_set({"rules": [bad]})) in ("space_rule_invalid", "bad_params")
    assert _code(lambda: env.cleanup.rules_set({"rules": [_rule(), _rule()]})) == "space_rule_invalid"


def test_rule_run_honours_scope_kind_and_exclusions(env) -> None:
    env.cleanup.rules_set({"rules": [_rule(scope={"kind": "human"}, exclude_user_ids=["bob"])]})
    order = env.cleanup.rule_run({"rule_id": "r1"})
    assert order["source"] == "rule" and order["rule_id"] == "r1"
    assert [t["user_id"] for t in order["targets"]] == ["u1"]
    env.cleanup.rules_set({"rules": [_rule(scope={"user_ids": ["u2"]}, exclude_user_ids=["u2"])]})
    assert _code(lambda: env.cleanup.rule_run({"rule_id": "r1"})) == "space_rule_no_targets"


def test_daily_rule_fires_once_at_its_hour(env) -> None:
    env.cleanup.rules_set({"rules": [_rule()]})
    first = env.cleanup.tick()
    assert len(first) == 1
    assert env.cleanup.tick() == []  # 同一天不再来
    env.clock["now"] += 3600  # 四点
    env.cleanup.rules_set({"rules": [_rule(id="r2", trigger={"kind": "daily", "hour": 3})]})
    assert env.cleanup.tick() == []


def test_disabled_rules_never_fire(env) -> None:
    env.cleanup.rules_set({"rules": [_rule(enabled=False)]})
    assert env.cleanup.tick() == []


def test_node_disk_rule_targets_that_node_with_cooldown(env) -> None:
    env.cleanup.rules_set({"rules": [_rule(trigger={"kind": "node_disk", "percent": 85})]})
    assert env.cleanup.tick() == []
    env.service.nodes[0]["resource"]["disk_percent"] = 91.0
    [order_id] = env.cleanup.tick()
    order = env.cleanup.order_get({"order_id": order_id})
    assert [t["user_id"] for t in order["targets"]] == ["u1", "u2"]
    assert env.cleanup.tick() == []  # 冷却中
    env.clock["now"] += RULE_COOLDOWN_SEC
    assert len(env.cleanup.tick()) == 1
    env.service.nodes[0]["status"] = "offline"
    env.clock["now"] += RULE_COOLDOWN_SEC
    assert env.cleanup.tick() == []


def test_user_quota_rule_targets_only_that_user(env) -> None:
    env.cleanup.rules_set({"rules": [_rule(trigger={"kind": "user_quota", "percent": 90})]})
    env.service.quota = {"u1": 95.0, "u2": 40.0}
    [order_id] = env.cleanup.tick()
    assert [t["user_id"] for t in env.cleanup.order_get({"order_id": order_id})["targets"]] == ["u1"]
    assert env.cleanup.tick() == []
