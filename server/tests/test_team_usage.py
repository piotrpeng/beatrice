"""第 21 项：用量统计（任务、数字员工、空间看板；受限员工合并；时间窗与时区）。"""

from __future__ import annotations

import uuid
from datetime import timedelta
from typing import Any

import pytest

from awb_cp.team import models as tm
from awb_cp.team import pricing
from awb_cp.team.core import iso, new_id, now_dt
from awb_cp.team.usage import RESTRICTED
from team_harness import TeamHarness

#: 测试用价目：只有输出计价，每个输出 token 0.25 美元，用例里的费用就是输出 tokens × 0.25
TEST_MODEL = "test-quarter"


@pytest.fixture(autouse=True)
def _test_price(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setitem(pricing.MODEL_PRICING, TEST_MODEL, (0, 250_000, 0, 0))


class Env:
    def __init__(self) -> None:
        self.h = h = TeamHarness()
        self.alice, self.bob = h.add_user("alice"), h.add_user("bob")
        self.outsider = h.add_user("dave")
        self.space = self.call("POST", "/spaces", json={"name": "Acme", "slug": "acme"})["id"]
        self.call("POST", f"/spaces/{self.space}/members", json={"user_id": self.bob["id"], "role": "member"})

    def raw(self, method: str, path: str, user: dict | None = None, **kw: Any) -> Any:
        return self.h.client.request(method, f"/team/v1{path}", headers=(user or self.alice)["headers"], **kw)

    def call(self, method: str, path: str, user: dict | None = None, **kw: Any) -> Any:
        r = self.raw(method, path, user, **kw)
        assert r.status_code == 200, r.text
        return r.json()["result"]

    def employee(self, owner: dict | None = None, *, access: str = "space", name: str = "Bot") -> str:
        ai = self.h.store.create_user(username=f"emp_{uuid.uuid4().hex[:8]}", password="x", kind="ai")
        with self.h.ctx.session() as s:
            s.add(tm.TeamEmployee(model="m", user_id=ai["id"], space_id=self.space, owner_id=(owner or self.alice)["id"],
                                  name=name, avatar="", engine="claude", access=access, access_members_json=[],
                                  starters_json=[], custom_env_json={}, mcp_config_json={},
                                  created_at=iso(), updated_at=iso()))
        return ai["id"]

    def project(self) -> str:
        return self.call("POST", f"/spaces/{self.space}/projects", json={"title": "P"})["id"]

    def issue(self, project_id: str | None = None) -> str:
        return self.call("POST", f"/spaces/{self.space}/issues", json={"title": "T", "project_id": project_id, "allow_duplicate": True})["id"]

    def run(self, emp: str, issue_id: str | None, *, status: str = "completed", cost: float = 1.0,
            tokens: tuple[int, int, int] = (100, 10, 5), seconds: int = 60, ago: timedelta = timedelta(0),
            reason: str | None = None, model: str = TEST_MODEL, output: int | None = None) -> str:
        """``cost`` 换算成测试价目下的输出 tokens；``tokens`` 是输入 / 缓存读 / 缓存写。"""
        end = now_dt() - ago
        rid = new_id("trun")
        with self.h.ctx.session() as s:
            s.add(tm.TeamRun(
                id=rid, space_id=self.space, employee_id=emp, kind="issue" if issue_id else "chat", issue_id=issue_id,
                status=status, trigger_source="assign", coalesced_comment_ids_json=[], delivered_comment_ids_json=[],
                context_json={}, issue_snapshot_json={}, engine="claude", model=model, failure_reason=reason,
                input_tokens=tokens[0], output_tokens=int(cost * 4) if output is None else output,
                cache_read_tokens=tokens[1], cache_creation_tokens=tokens[2],
                started_at=iso(end - timedelta(seconds=seconds)) if status != "queued" else None,
                completed_at=iso(end) if status in ("completed", "failed", "cancelled") else None,
                created_at=iso(end - timedelta(seconds=seconds + 5))))
        return rid


def test_issue_usage_totals_and_runs() -> None:
    e = Env()
    emp = e.employee(name="Coder")
    issue = e.issue()
    first = e.run(emp, issue, cost=0.5, seconds=30, ago=timedelta(hours=2))
    second = e.run(emp, issue, status="failed", cost=0.25, seconds=90, reason="agent_error.timeout")
    live = e.run(emp, issue, status="running", cost=0)
    out = e.call("GET", f"/issues/{issue}/usage", e.bob)
    t = out["totals"]
    assert (t["run_count"], t["all_run_count"], t["failed_count"], t["cost_usd"], t["input_tokens"],
            t["total_seconds"]) == (2, 3, 1, 0.75, 200, 120)
    assert [r["id"] for r in out["runs"]] == [first, second, live]
    assert (out["runs"][0]["employee_name"], out["runs"][0]["duration_seconds"], out["runs"][1]["failure_reason"]) == (
        "Coder", 30, "agent_error.timeout")
    assert e.raw("GET", f"/issues/{issue}/usage", e.outsider).status_code == 404


def test_space_daily_window_project_and_tz() -> None:
    e = Env()
    emp = e.employee()
    p = e.project()
    in_p, other = e.issue(p), e.issue()
    e.run(emp, in_p, cost=1.0)
    e.run(emp, other, cost=2.0, status="failed", reason="queued_expired")
    e.run(emp, None, cost=4.0)  # 对话运行也计入空间
    e.run(emp, other, cost=8.0, ago=timedelta(days=3))
    e.run(emp, other, cost=100.0, ago=timedelta(days=40))  # 窗口外
    e.run(emp, other, status="running", cost=50.0)  # 未结束不计
    rows = e.call("GET", f"/spaces/{e.space}/usage/overview")["daily"]
    assert sum(r["cost_usd"] for r in rows) == 15.0
    today = rows[-1]
    assert (today["run_count"], today["failed_count"], today["issue_count"], today["input_tokens"]) == (3, 1, 2, 300)
    assert len(rows) == 2 and rows[0]["date"] < today["date"]
    assert sum(r["cost_usd"] for r in e.call("GET", f"/spaces/{e.space}/usage/overview", params={"days": 2})["daily"]) == 7.0
    proj = e.call("GET", f"/spaces/{e.space}/usage/overview", params={"project_id": p})["daily"]
    assert [r["cost_usd"] for r in proj] == [1.0]
    tz_rows = e.call("GET", f"/spaces/{e.space}/usage/overview", params={"tz": "Asia/Shanghai"})["daily"]
    assert sum(r["cost_usd"] for r in tz_rows) == 15.0
    for bad in ({"days": 0}, {"days": 366}, {"tz": "Mars/Base"}):
        assert e.raw("GET", f"/spaces/{e.space}/usage/overview", params=bad).status_code == 400
    assert e.raw("GET", f"/spaces/{e.space}/usage/overview", e.outsider).status_code == 404


def test_by_employee_folds_restricted() -> None:
    e = Env()
    shared = e.employee(name="Shared")
    secret = e.employee(e.alice, access="private", name="Secret")
    secret2 = e.employee(e.alice, access="private", name="Secret2")
    issue = e.issue()
    e.run(shared, issue, cost=1.0)
    e.run(secret, issue, cost=2.0)
    e.run(secret2, issue, cost=3.0, status="failed", reason="agent_error.unknown")
    # 所有者 / admin 看得到每个人
    rows = e.call("GET", f"/spaces/{e.space}/usage/overview")["by_employee"]
    assert [(r["name"], r["cost_usd"]) for r in rows] == [("Secret2", 3.0), ("Secret", 2.0), ("Shared", 1.0)]
    # 普通成员：私有员工合并成一栏，总数不变
    rows = e.call("GET", f"/spaces/{e.space}/usage/overview", e.bob)["by_employee"]
    assert {r["employee_id"]: r["cost_usd"] for r in rows} == {RESTRICTED: 5.0, shared: 1.0}
    restricted = next(r for r in rows if r["employee_id"] == RESTRICTED)
    assert (restricted["name"], restricted["run_count"], restricted["failed_count"]) == ("", 2, 1)
    fails = e.call("GET", f"/spaces/{e.space}/usage/overview", e.bob)["failures_by_employee"]
    assert {(r["employee_id"], r["status"], r["failure_reason"], r["run_count"]) for r in fails} == {
        (shared, "completed", "", 1), (RESTRICTED, "completed", "", 1),
        (RESTRICTED, "failed", "agent_error.unknown", 1)}
    assert all(r["employee_id"] not in (secret, secret2) for r in fails)


def test_failures_daily_classifies_outcomes() -> None:
    e = Env()
    emp = e.employee()
    issue = e.issue()
    e.run(emp, issue)
    e.run(emp, issue, status="failed", reason="agent_error.timeout")
    e.run(emp, issue, status="failed")
    e.run(emp, issue, status="cancelled", reason="cancelled")
    rows = e.call("GET", f"/spaces/{e.space}/usage/overview")["failures_daily"]
    assert {(r["status"], r["failure_reason"], r["run_count"]) for r in rows} == {
        ("completed", "", 1), ("failed", "agent_error.timeout", 1), ("failed", "unclassified", 1),
        ("cancelled", "cancelled", 1)}


def test_failed_runs_list_for_drilldown() -> None:
    """「错误」页签点原因 / 数字员工时列的失败运行：最新在前、带任务编号和归类后的原因；任务删了照样列；
    自己的私聊带对话名。没列出的按缘由计数：看不见的员工、别人的私聊、已删除的对话。"""
    e = Env()
    emp = e.employee(name="Bot")
    secret = e.employee(e.alice, access="private", name="Secret")
    project = e.project()
    in_project, other, doomed = e.issue(project), e.issue(), e.issue()
    e.run(emp, in_project)
    old = e.run(emp, in_project, status="failed", reason="environment_prepare_failed", ago=timedelta(hours=3))
    new = e.run(emp, other, status="failed", ago=timedelta(hours=1))
    gone_issue = e.run(emp, doomed, status="failed", ago=timedelta(hours=2))
    e.call("DELETE", f"/issues/{doomed}")
    hidden = e.run(secret, other, status="failed", reason="agent_error.timeout")
    e.run(emp, other, status="failed", ago=timedelta(days=40))
    with e.h.ctx.session() as s:
        for cid, owner in (("chat_alice", e.alice), ("chat_bob", e.bob)):
            s.add(tm.TeamChat(id=cid, space_id=e.space, employee_id=emp, user_id=owner["id"], title=f"{cid} title",
                              created_at=iso(), updated_at=iso()))
    alice_chat, bob_chat, gone_chat = (e.run(emp, None, status="failed") for _ in range(3))
    with e.h.ctx.session() as s:
        s.get(tm.TeamRun, alice_chat).chat_id = "chat_alice"
        s.get(tm.TeamRun, bob_chat).chat_id = "chat_bob"
        s.get(tm.TeamRun, gone_chat).chat_id = "chat_deleted"

    def get(user: dict | None = None, **params: Any) -> dict[str, Any]:
        return e.call("GET", f"/spaces/{e.space}/usage/overview", user, params=params)["failed_runs"]

    out = get()
    rows = out["runs"]
    # 所有者能看私有员工和已删任务的用量。私聊统计只计自己的有效对话。
    assert {r["id"] for r in rows} == {old, new, gone_issue, hidden, alice_chat}
    by_id = {r["id"]: r for r in rows}
    assert (by_id[new]["reason"], by_id[new]["failure_reason"]) == ("unclassified", None)
    assert by_id[old]["reason"] == "environment_prepare_failed"
    assert by_id[old]["issue_identifier"].endswith("-1") and by_id[old]["issue_title"] == "T"
    assert (by_id[gone_issue]["issue_deleted"], by_id[gone_issue]["issue_title"]) == (True, None)
    assert by_id[old]["issue_deleted"] is False
    assert (by_id[alice_chat]["issue_identifier"], by_id[alice_chat]["chat_title"]) == (None, "chat_alice title")
    assert [r["id"] for r in rows].index(new) < [r["id"] for r in rows].index(old)
    assert out["hidden"] == []
    # 列出的 + 没列出的 = failures_by_employee 里的失败数
    failed = sum(r["run_count"] for r in e.call("GET", f"/spaces/{e.space}/usage/overview")["failures_by_employee"]
                 if r["status"] == "failed")
    assert len(rows) + sum(h["run_count"] for h in out["hidden"]) == failed

    # 普通成员看不到私有员工的运行（合并成受限计数），也看不到别人的私聊
    bob = get(e.bob)
    assert {r["id"] for r in bob["runs"]} == {old, new, gone_issue, bob_chat}
    assert {(h["employee_id"], h["cause"], h["run_count"]) for h in bob["hidden"]} == {
        (RESTRICTED, "restricted_employee", 1)}
    # 跟其余几张表一样按项目筛
    assert [r["id"] for r in get(project_id=project)["runs"]] == [old]
    assert e.raw("GET", f"/spaces/{e.space}/usage/overview", e.outsider).status_code in (403, 404)


def test_failed_runs_over_the_limit_are_counted(monkeypatch: pytest.MonkeyPatch) -> None:
    from awb_cp.team import usage

    monkeypatch.setattr(usage, "FAILED_RUNS_LIMIT", 2)
    e = Env()
    emp = e.employee(name="Bot")
    issue = e.issue()
    ids = [e.run(emp, issue, status="failed", ago=timedelta(hours=h)) for h in (1, 2, 3)]
    out = e.call("GET", f"/spaces/{e.space}/usage/overview")["failed_runs"]
    assert [r["id"] for r in out["runs"]] == ids[:2]
    assert out["hidden"] == [{"employee_id": emp, "reason": "unclassified", "cause": "limit", "run_count": 1}]


def test_employee_usage_visibility() -> None:
    e = Env()
    emp = e.employee(name="Bot")
    secret = e.employee(e.alice, access="private")
    issue = e.issue()
    e.run(emp, issue, cost=1.5)
    e.run(emp, issue, cost=0.5, ago=timedelta(days=10))
    out = e.call("GET", f"/employees/{emp}/usage", e.bob, params={"days": 7})
    assert (out["totals"]["cost_usd"], out["totals"]["run_count"], len(out["daily"])) == (1.5, 1, 1)
    assert e.call("GET", f"/employees/{emp}/usage", e.bob)["totals"]["cost_usd"] == 2.0
    assert e.raw("GET", f"/employees/{secret}/usage", e.bob).status_code == 403
    assert e.raw("GET", f"/employees/{emp}/usage", e.outsider).status_code == 404
    assert e.call("GET", f"/employees/{secret}/usage")["totals"]["run_count"] == 0


def test_cost_is_estimated_from_the_price_table_and_unpriced_models_are_listed() -> None:
    """照 Multica estimateCost：tokens × 价目；表里没有的模型费用记 0、tokens 照计，任务用量列出它。"""
    e = Env()
    emp = e.employee()
    issue = e.issue()
    e.run(emp, issue, model="claude-sonnet-4-5-20250929", tokens=(1_000_000, 1_000_000, 1_000_000), output=1_000_000)
    e.run(emp, issue, model="gateway/acme-large", tokens=(500, 0, 0), output=500)
    e.run(emp, issue, model="acme-idle", tokens=(0, 0, 0), output=0, status="cancelled")  # 没 tokens 不提示
    out = e.call("GET", f"/issues/{issue}/usage")
    assert [r["cost_usd"] for r in out["runs"]] == [22.05, 0.0, 0.0]  # 3 + 15 + 0.3 + 3.75
    assert out["totals"]["cost_usd"] == 22.05 and out["totals"]["input_tokens"] == 1_000_500
    assert out["unpriced_models"] == ["gateway/acme-large"]


    runs = {r["model"]: r["usage"] for r in e.call("GET", f"/issues/{issue}/runs")}
    priced = runs["claude-sonnet-4-5-20250929"]
    breakdown = priced["cost_breakdown"]
    assert breakdown == {
        "input_usd": 3, "output_usd": 15, "cache_read_usd": 0.3, "cache_write_usd": 3.75,
        "cache_savings_usd": 2.7,
    }
    assert sum(breakdown[field] for field in ("input_usd", "output_usd", "cache_read_usd", "cache_write_usd")) == priced["cost_usd"]
    assert runs["gateway/acme-large"]["cost_breakdown"] is None
    assert runs["gateway/acme-large"]["input_tokens"] == 500


def test_price_lookup_tolerances_follow_multica() -> None:
    opus = pricing.MODEL_PRICING["claude-opus-4-7"]
    for model in ("claude-opus-4-7", "claude-opus-4.7", "anthropic/claude-opus-4.7", "custom:anthropic/claude-opus-4.7",
                  "claude-opus-4-7[1m]", "claude-opus-4-7-20260101", "claude-opus-4-7-latest"):
        assert pricing.price(model) == opus, model
    assert pricing.price("kimi/k3") == pricing.MODEL_PRICING["kimi/k3"]
    for model in ("gpt-5.5-mini", "gpt-5-4", "claude-opus", "", None):  # 不做前缀匹配；OpenAI 的点不换
        assert pricing.price(model) is None, model


def test_price_table_follows_multica_2026_11() -> None:
    """照 Multica pricing.go：GPT-5.6 Terra / Luna 改价，GPT-6.1 Terra 新增，DeepSeek Flash 系列及别名统一 0.30 / 1.20。"""
    assert pricing.price("gpt-5.6-terra") == (2, 12, 0.20, 2.50)
    assert pricing.price("gpt-5.6-luna") == (0.20, 1.20, 0.02, 0.25)
    assert pricing.price("gpt-6.1-terra") == (1, 5, 0.05, 1.25)
    for model in ("deepseek-v4.1-flash", "deepseek-v4-flash", "deepseek-chat", "deepseek-reasoner"):
        assert pricing.price(model) == (0.30, 1.20, 0.006, 0.30), model
    assert pricing.estimate_cost("deepseek-chat", 1_000_000, 1_000_000, 0, 0) == 1.5


def test_employee_activity_and_run_counts_follow_multica() -> None:
    """照 Multica agent-activity-30d / agent-run-counts：按（员工, 天）汇总已结束的运行，平均耗时只除真跑过的；
    运行数按建出时间、含进行中的；看不见的员工两张表里都不出。"""
    e = Env()
    emp, secret = e.employee(), e.employee(access="private", name="Secret")
    issue = e.issue()
    e.run(emp, issue, seconds=60)
    e.run(emp, issue, status="failed", seconds=30, reason="agent_error.timeout")
    e.run(emp, issue, status="cancelled", seconds=0)  # 没开始就停：不计耗时
    e.run(emp, issue, ago=timedelta(days=3), seconds=10)
    e.run(emp, issue, status="running")
    e.run(emp, issue, ago=timedelta(days=40))  # 窗口外
    e.run(secret, issue)
    rows = e.call("GET", f"/spaces/{e.space}/usage/employee-activity", e.bob)
    assert {r["employee_id"] for r in rows} == {emp}
    today = rows[-1]
    assert (today["run_count"], today["failed_count"], today["cancelled_count"], today["total_seconds"],
            today["duration_count"]) == (3, 1, 1, 90, 2)
    assert [r["run_count"] for r in rows] == [1, 3] and rows[0]["date"] < today["date"]
    assert {r["employee_id"] for r in e.call("GET", f"/spaces/{e.space}/usage/employee-activity")} == {emp, secret}
    counts = e.call("GET", f"/spaces/{e.space}/usage/employee-run-counts", e.bob)
    assert counts == [{"employee_id": emp, "run_count": 5}]
    mine = {r["employee_id"]: r["run_count"] for r in e.call("GET", f"/spaces/{e.space}/usage/employee-run-counts")}
    assert mine == {emp: 5, secret: 1}
    assert e.raw("GET", f"/spaces/{e.space}/usage/employee-run-counts", e.outsider).status_code == 404
    assert e.raw("GET", f"/spaces/{e.space}/usage/employee-activity", e.outsider).status_code == 404
    assert e.call("GET", f"/employees/{emp}/usage")["totals"]["duration_count"] == 3


def test_usage_overview_reads_the_window_once(monkeypatch) -> None:
    """用量页一次请求拿齐五张图：窗口内的运行只读一遍。"""
    from awb_cp.team import usage as usage_mod

    e = Env()
    emp = e.employee()
    e.run(emp, e.issue(), cost=1.0, status="failed", reason="queued_expired")
    calls = []
    real = usage_mod.ended_runs

    def counted(*a, **kw):
        calls.append(kw)
        return real(*a, **kw)

    monkeypatch.setattr(usage_mod, "ended_runs", counted)
    out = e.call("GET", f"/spaces/{e.space}/usage/overview")
    assert set(out) == {"daily", "by_employee", "by_squad", "failures_daily", "failures_by_employee", "failed_runs"}
    assert len(calls) == 1 and out["daily"][0]["failed_count"] == 1 and len(out["failed_runs"]["runs"]) == 1
    assert e.raw("GET", f"/spaces/{e.space}/usage/daily").status_code == 404


def test_squad_roster_rollup_follows_run_lineage_without_including_independent_runs() -> None:
    e = Env()
    emp, member = e.employee(name="Owner"), e.employee(name="Member")
    issue_id = e.issue()
    squad = e.call("POST", f"/spaces/{e.space}/squads", json={"name": "Review", "leader_id": emp})
    first = e.run(emp, issue_id, cost=1)
    second = e.run(member, issue_id, cost=2)
    e.run(member, issue_id, cost=3)
    with e.h.ctx.session() as session:
        session.get(tm.TeamRun, first).squad_id = squad["id"]
        session.get(tm.TeamRun, second).delegated_from_run_id = first
    report = e.call("GET", f"/spaces/{e.space}/usage/overview")
    assert [(row["squad_id"], row["run_count"], row["cost_usd"]) for row in report["by_squad"]] == [(squad["id"], 2, 3)]
    assert {(row["employee_id"], row["run_count"], row["cost_usd"]) for row in report["by_squad"][0]["members"]} == {
        (emp, 1, 1), (member, 1, 2),
    }
    assert sum(row["run_count"] for row in report["by_employee"]) == 3
