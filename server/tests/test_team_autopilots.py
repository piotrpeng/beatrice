"""第 18 项：自动化（cron、CRUD 与权限、两种输出模式、时间表幂等、webhook、状态同步、自动暂停、工具）。"""

from __future__ import annotations

import hashlib
import hmac
import json
import re
import time
import uuid
from collections import deque
from datetime import datetime, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo

import pytest
from sqlalchemy import null, select

from awb_cp.team import models as tm
from awb_cp.team.core import iso, iso_after, new_token, sha256_hex
from awb_cp.team.cron import CronError, parse
from team_harness import TeamHarness

UTC = timezone.utc


def dt(text: str) -> datetime:
    return datetime.fromisoformat(text).replace(tzinfo=UTC)


# ---------------------------------------------------------------------------
# cron
# ---------------------------------------------------------------------------


def test_cron_fields_and_next_times() -> None:
    after = dt("2026-10-23T00:00:00")  # 周五
    assert [t.isoformat() for t in parse("0 9 * * 1-5").next_times("UTC", after, 3)] == [
        "2026-10-23T09:00:00+00:00", "2026-10-26T09:00:00+00:00", "2026-10-27T09:00:00+00:00"]
    assert parse("*/30 * * * *").next_times("UTC", after, 2)[1] == dt("2026-10-23T01:00:00")
    # 时区：上海 9:00 = UTC 1:00
    assert parse("0 9 * * *").next_times("Asia/Shanghai", after, 1)[0] == dt("2026-10-23T01:00:00")
    # 名字、带步长的单个值跑到上限（9/5 → 9,14,19）
    assert parse("0 9/5 * JAN-DEC MON").hours == [9, 14, 19]
    assert parse("0 0 * * SUN").next_times("UTC", after, 1)[0] == dt("2026-10-25T00:00:00")
    # 日与星期都限定时取并集（robfig），任一为 * 时取交集
    assert parse("0 0 1 * 1").next_times("UTC", after, 2) == [dt("2026-10-26T00:00:00"), dt("2026-11-01T00:00:00")]
    assert parse("0 0 1 * *").next_times("UTC", after, 1) == [dt("2026-11-01T00:00:00")]
    # 闰日；between 半开区间
    assert parse("0 0 29 2 *").next_times("UTC", after, 1) == [dt("2028-02-29T00:00:00")]
    assert parse("0 * * * *").between("UTC", dt("2026-10-23T01:00:00"), dt("2026-10-23T03:00:00")) == [
        dt("2026-10-23T02:00:00"), dt("2026-10-23T03:00:00")]


def test_cron_dst_gap_is_skipped() -> None:
    # 纽约 2027-03-14 02:30 不存在
    hits = parse("30 2 * * *").next_times("America/New_York", dt("2027-03-13T12:00:00"), 2)
    assert hits == [dt("2027-03-15T06:30:00"), dt("2027-03-16T06:30:00")]


@pytest.mark.parametrize("expr", ["", "* * * *", "60 * * * *", "* 24 * * *", "* * 0 * *", "* * * 13 *",
                                  "* * * * 7", "5-1 * * * *", "*/0 * * * *", "a * * * *", "1/2/3 * * * *"])
def test_cron_rejects_bad_expressions(expr: str) -> None:
    with pytest.raises(CronError):
        parse(expr)


# ---------------------------------------------------------------------------
# 环境
# ---------------------------------------------------------------------------


class Env:
    def __init__(self) -> None:
        self.h = h = TeamHarness()
        self.alice, self.bob, self.carol = h.add_user("alice"), h.add_user("bob"), h.add_user("carol")
        self.outsider = h.add_user("dave")
        self.space = self.call("POST", "/spaces", json={"name": "Acme", "slug": "acme", "issue_prefix": "ACM"})["id"]
        for user in (self.bob, self.carol):
            self.call("POST", f"/spaces/{self.space}/members", json={"user_id": user["id"], "role": "member"})
        self.emp = self.employee()

    def raw(self, method: str, path: str, user: dict | None = None, **kw: Any) -> Any:
        return self.h.client.request(method, f"/team/v1{path}", headers=(user or self.alice)["headers"], **kw)

    def call(self, method: str, path: str, user: dict | None = None, **kw: Any) -> Any:
        r = self.raw(method, path, user, **kw)
        assert r.status_code == 200, r.text
        return r.json()["result"]

    def employee(self, owner: dict | None = None, *, name: str = "Bot", access: str = "space") -> str:
        ai = self.h.store.create_user(username=f"emp_{uuid.uuid4().hex[:8]}", password="x", kind="ai")
        with self.h.ctx.session() as s:
            s.add(tm.TeamEmployee(model="m", user_id=ai["id"], space_id=self.space, owner_id=(owner or self.alice)["id"],
                                  name=name, avatar="", engine="claude", access=access, access_members_json=[],
                                  starters_json=[], custom_env_json={}, mcp_config_json={},
                                  created_at=iso(), updated_at=iso()))
        return ai["id"]

    def autopilot(self, user: dict | None = None, **body: Any) -> dict:
        return self.call("POST", f"/spaces/{self.space}/autopilots", user, json={
            "title": "Daily digest", "description": "Summarise yesterday.", "assignee_type": "employee",
            "assignee_id": self.emp, "execution_mode": "create_issue", **body})

    def webhook(self, ap_id: str, **body: Any) -> dict:
        return self.call("POST", f"/autopilots/{ap_id}/triggers", json={"kind": "webhook", **body})

    def hook(self, path: str, payload: Any = None, *, raw: bytes | None = None, headers: dict | None = None) -> Any:
        data = raw if raw is not None else json.dumps(payload).encode()
        return self.h.client.post(path, content=data, headers={"Content-Type": "application/json", **(headers or {})})

    def runs(self, ap_id: str) -> list[dict]:
        return self.call("GET", f"/autopilots/{ap_id}/runs")

    def task(self, run_id: str) -> tm.TeamRun:
        with self.h.ctx.session() as s:
            row = s.get(tm.TeamRun, run_id)
            s.expunge(row)
            return row

    def tool(self, token: str, name: str, args: dict) -> Any:
        return self.h.client.post("/team/node/v1/tool", json={"token": token, "name": name, "args": args},
                                  headers=self.h.default_node["headers"])

    def token(self) -> str:
        run_id = f"trun_{uuid.uuid4().hex}"
        token = new_token("trt")
        with self.h.ctx.session() as s:
            s.add(tm.TeamRun(id=run_id, space_id=self.space, employee_id=self.emp, kind="chat", status="running",
                             trigger_source="chat", coalesced_comment_ids_json=[], delivered_comment_ids_json=[],
                             context_json={}, issue_snapshot_json={}, engine="claude",
                             originator_user_id=self.alice["id"], created_at=iso()))
            s.add(tm.TeamRunToken(token_hash=sha256_hex(token), run_id=run_id, employee_id=self.emp,
                                  space_id=self.space, expires_at=iso_after(3600), created_at=iso()))
        return token


# ---------------------------------------------------------------------------
# CRUD 与权限
# ---------------------------------------------------------------------------


def test_crud_and_permissions() -> None:
    e = Env()
    ap = e.autopilot(e.bob, subscriber_ids=[e.carol["id"]], issue_title_template="Digest {{date}}")
    assert ap["created_by"] == e.bob["id"] and ap["status"] == "active" and ap["can_write"]
    assert [s["user_id"] for s in ap["subscribers"]] == [e.carol["id"]]
    # 外人看不到；别的成员看得到但改不了、跑不了
    assert e.raw("GET", f"/autopilots/{ap['id']}", e.outsider).status_code == 404
    assert e.call("GET", f"/autopilots/{ap['id']}", e.carol)["can_write"] is False
    assert e.raw("PATCH", f"/autopilots/{ap['id']}", e.carol, json={"title": "x"}).status_code == 403
    assert e.raw("POST", f"/autopilots/{ap['id']}/trigger", e.carol).status_code == 403
    # 协作者可改，但不能再授权；owner 可改
    assert e.raw("POST", f"/autopilots/{ap['id']}/collaborators", e.carol, json={"user_id": e.carol["id"]}).status_code == 403
    e.call("POST", f"/autopilots/{ap['id']}/collaborators", e.bob, json={"user_id": e.carol["id"]})
    assert e.call("PATCH", f"/autopilots/{ap['id']}", e.carol, json={"title": "New"})["title"] == "New"
    assert e.raw("POST", f"/autopilots/{ap['id']}/collaborators", e.carol, json={"user_id": e.alice["id"]}).status_code == 403
    e.call("PATCH", f"/autopilots/{ap['id']}", e.alice, json={"status": "paused"})
    # 校验
    assert e.raw("POST", f"/spaces/{e.space}/autopilots", json={"title": "x", "assignee_id": e.emp,
                                                                  "execution_mode": "nope"}).status_code == 400
    bad = e.raw("POST", f"/spaces/{e.space}/autopilots", json={"title": "x", "assignee_id": e.emp,
                                                                 "execution_mode": "run_only",
                                                                 "issue_title_template": "{{title}}"})
    assert bad.status_code == 400 and "unknown template variable" in bad.json()["error"]
    # 照 Multica：保存时不判直接指派的员工（派发时才判），小队的私有 leader 保存时就拦
    private = e.employee(e.alice, access="private")
    saved = e.call("POST", f"/spaces/{e.space}/autopilots", e.bob, json={
        "title": "x", "assignee_id": private, "execution_mode": "run_only"})
    e.call("DELETE", f"/autopilots/{saved['id']}", e.bob)
    # 删除 = 归档，列表里不再出现，历史可读
    e.call("DELETE", f"/autopilots/{ap['id']}", e.bob)
    assert e.call("GET", f"/spaces/{e.space}/autopilots") == []
    assert e.call("GET", f"/autopilots/{ap['id']}")["status"] == "archived"
    assert sorted(a["id"] for a in e.call("GET", f"/spaces/{e.space}/autopilots?status=archived")) == sorted([ap["id"], saved["id"]])


# ---------------------------------------------------------------------------
# 输出模式
# ---------------------------------------------------------------------------


def test_create_issue_mode_builds_issue_and_enqueues() -> None:
    e = Env()
    ap = e.autopilot(subscriber_ids=[e.carol["id"]], issue_title_template="Digest {{ date }}")
    run = e.call("POST", f"/autopilots/{ap['id']}/trigger")
    assert run["status"] == "issue_created" and run["source"] == "manual" and run["issue_identifier"] == "ACM-1"
    with e.h.ctx.session() as s:
        issue = s.get(tm.TeamIssue, run["issue_id"])
        today = datetime.now(UTC).astimezone(__import__("zoneinfo").ZoneInfo("Asia/Shanghai")).strftime("%Y-%m-%d")
        assert issue.title == f"Digest {today}"
        assert issue.description.startswith("Summarise yesterday.\n\n---\n*Autopilot run triggered at ")
        assert issue.description.endswith(" Asia/Shanghai. After starting work, rename this issue to accurately "
                                          "reflect what you are doing.*")
        assert (issue.status, issue.priority, issue.assignee_type, issue.assignee_id) == ("todo", "none", "employee", e.emp)
        assert (issue.creator_type, issue.creator_id, issue.origin_type, issue.origin_id) == (
            "employee", e.emp, "autopilot", ap["id"])
        sub = s.get(tm.TeamSubscriber, (issue.id, e.carol["id"]))
        assert sub is not None and sub.reason == "autopilot"
        assert s.scalar(select(tm.TeamInboxItem).where(tm.TeamInboxItem.recipient_id == e.carol["id"],
                                                       tm.TeamInboxItem.type == "issue_subscribed")) is not None
        tasks = list(s.scalars(select(tm.TeamRun).where(tm.TeamRun.issue_id == issue.id)))
        assert len(tasks) == 1 and tasks[0].id == run["run_id"]
        assert (tasks[0].kind, tasks[0].originator_user_id, tasks[0].max_attempts) == ("issue", e.alice["id"], 2)
    # 60 秒内同标题：跳过
    again = e.call("POST", f"/autopilots/{ap['id']}/trigger")
    assert again["status"] == "skipped" and again["failure_reason"].startswith("recent duplicate autopilot issue")
    assert again["reason_code"] == "already_active" and run["reason_code"] is None
    rows = {r["id"]: r for r in e.runs(ap["id"])}  # 历史列表里 reason_code 也落库
    assert rows[again["id"]]["reason_code"] == "already_active" and rows[run["id"]]["reason_code"] is None


def test_create_issue_for_private_employee_and_squad() -> None:
    e = Env()
    private = e.employee(e.alice, access="private")
    ap = e.autopilot(assignee_id=private)
    run = e.call("POST", f"/autopilots/{ap['id']}/trigger")
    assert run["status"] == "issue_created" and e.task(run["run_id"]).employee_id == private
    # 小队：任务负责人留在小队，运行落到 leader
    squad = e.call("POST", f"/spaces/{e.space}/squads", json={"name": "Core", "leader_id": e.emp})["id"]
    ap2 = e.autopilot(assignee_type="squad", assignee_id=squad, title="Squad job")
    run2 = e.call("POST", f"/autopilots/{ap2['id']}/trigger")
    task = e.task(run2["run_id"])
    assert (task.employee_id, task.is_leader, task.squad_id) == (e.emp, True, squad)
    with e.h.ctx.session() as s:
        assert s.get(tm.TeamIssue, run2["issue_id"]).assignee_type == "squad"


def test_run_only_mode_and_sync_from_task() -> None:
    e = Env()
    ap = e.autopilot(execution_mode="run_only")
    run = e.call("POST", f"/autopilots/{ap['id']}/trigger")
    assert run["status"] == "running" and run["issue_id"] is None
    task = e.task(run["run_id"])
    assert (task.kind, task.autopilot_run_id, task.max_attempts, task.trigger_source) == (
        "autopilot", run["id"], 1, "autopilot")
    runs = e.h.ctx.services["runs"]
    with e.h.ctx.session() as s:  # 可重试的原因也不重试
        assert runs.fail(s, s.get(tm.TeamRun, task.id), "timeout", "boom") is None
    assert e.runs(ap["id"])[0]["status"] == "failed" and e.runs(ap["id"])[0]["failure_reason"] == "boom"
    assert e.runs(ap["id"])[0]["failure_code"] == "timeout"
    second = e.call("POST", f"/autopilots/{ap['id']}/trigger")
    with e.h.ctx.session() as s:
        runs._set_status(s, s.get(tm.TeamRun, second["run_id"]), "completed", result_output="all good")
    latest = e.runs(ap["id"])[0]
    assert latest["status"] == "completed" and latest["result"] == "all good"
    # 被停止的也记失败，但不是任务运行失败：没有失败分类，仅运行也没有「重试」
    third = e.call("POST", f"/autopilots/{ap['id']}/trigger")
    e.call("POST", f"/runs/{third['run_id']}/cancel")
    stopped = e.runs(ap["id"])[0]
    assert (stopped["status"], stopped["failure_reason"], stopped["failure_code"], stopped["retry_run_id"]) == (
        "failed", "cancelled", None, None)


def test_unavailable_executor_is_skipped() -> None:
    e = Env()
    ap = e.autopilot(execution_mode="run_only")
    with e.h.ctx.session() as s:
        s.get(tm.TeamEmployee, e.emp).archived_at = iso()
    run = e.call("POST", f"/autopilots/{ap['id']}/trigger")
    assert run["status"] == "skipped" and run["failure_reason"] == "assignee employee is archived"
    assert run["reason_code"] == "target_unavailable"
    e.call("PATCH", f"/autopilots/{ap['id']}", json={"status": "paused"})
    assert e.raw("POST", f"/autopilots/{ap['id']}/trigger").status_code == 400


def test_offline_node_skips_the_run_instead_of_queueing_it() -> None:
    """执行节点离线：立即运行（两种模式）直接记成 skipped / target_unavailable，不排进离线节点的队列（BEAT-58）。"""
    e = Env()
    e.h.store.assign_user(e.emp, e.h.default_node["id"])  # 员工归属默认节点（Env 建的员工默认没有节点）
    run_only = e.autopilot(execution_mode="run_only")
    create = e.autopilot(execution_mode="create_issue")
    e.h.ctx.services["runs"].node_seen[e.h.default_node["id"]] = -1e9  # 节点很久没来长轮询
    for ap in (run_only, create):
        run = e.call("POST", f"/autopilots/{ap['id']}/trigger")
        assert run["status"] == "skipped", run
        assert run["failure_reason"] == "assignee node is offline"
        assert run["reason_code"] == "target_unavailable" and run["run_id"] is None
    with e.h.ctx.session() as s:
        assert s.query(tm.TeamRun).filter(tm.TeamRun.employee_id == e.emp).count() == 0
        assert s.query(tm.TeamIssue).count() == 0
    # 节点回来了就照常入队
    e.h.ctx.services["runs"].node_seen[e.h.default_node["id"]] = time.monotonic()
    assert e.call("POST", f"/autopilots/{run_only['id']}/trigger")["status"] == "running"


def test_run_only_title_expands_date_like_create_issue() -> None:
    """仅运行模式的标题里 {{date}} 展开成触发当天（与建任务的标题同一口径）；详情里的标题仍是原文。"""
    e = Env()
    ap = e.autopilot(execution_mode="run_only", title="Digest {{date}}")
    run = e.call("POST", f"/autopilots/{ap['id']}/trigger")
    summary = e.task(run["run_id"]).context_json["trigger_summary"]
    assert re.fullmatch(r"Digest \d{4}-\d{2}-\d{2}", summary), summary
    assert e.call("GET", f"/autopilots/{ap['id']}")["title"] == "Digest {{date}}"


def test_create_issue_run_settles_from_its_dispatch_task() -> None:
    """MUL-8200：create_issue 运行跟的是自动化自己的派发，不是任务的业务结论。

    - 派发任务跑完 → 运行完成；之后任务再被标 blocked / cancelled 都不回头。
    - ``in_review`` 来了但派发还在排队 → 等着，由任务结果决定。
    - ``blocked`` 不再是失败：评审受阻是正常结果，算失败还会推高失败率触发自动暂停。
    - 派发被取消后再交付 → 按任务状态完成（不会再有任务结果了）。
    """
    e = Env()
    ap = e.autopilot()
    runs = e.h.ctx.services["runs"]

    first = e.call("POST", f"/autopilots/{ap['id']}/trigger")
    # 中途标 in_review 不结算：派发任务还排在队里
    e.call("PATCH", f"/issues/{first['issue_id']}", json={"status": "in_review"})
    assert e.runs(ap["id"])[0]["status"] == "issue_created"
    with e.h.ctx.session() as s:
        runs._set_status(s, s.get(tm.TeamRun, first["run_id"]), "completed")
    assert e.runs(ap["id"])[0]["status"] == "completed"
    # 完成后任务再被标 blocked，运行不回头
    e.call("PATCH", f"/issues/{first['issue_id']}", json={"status": "blocked"})
    assert e.runs(ap["id"])[0]["status"] == "completed"

    # 只标 blocked：不结算（不是失败，也不是完成）
    e.call("PATCH", f"/autopilots/{ap['id']}", json={"issue_title_template": "Blocked only"})
    blocked = e.call("POST", f"/autopilots/{ap['id']}/trigger")
    e.call("PATCH", f"/issues/{blocked['issue_id']}", json={"status": "blocked"})
    assert e.runs(ap["id"])[0]["status"] == "issue_created"

    # 派发被取消后交付：不会再有任务结果，按任务状态完成
    e.call("PATCH", f"/autopilots/{ap['id']}", json={"issue_title_template": "Cancelled dispatch"})
    stopped = e.call("POST", f"/autopilots/{ap['id']}/trigger")
    e.call("POST", f"/runs/{stopped['run_id']}/cancel")
    e.call("PATCH", f"/issues/{stopped['issue_id']}", json={"status": "in_review"})
    assert e.runs(ap["id"])[0]["status"] == "completed"

    # 派发任务终态失败 → 运行失败，原因取任务上的报错
    e.call("PATCH", f"/autopilots/{ap['id']}", json={"issue_title_template": "Crashed"})
    crashed = e.call("POST", f"/autopilots/{ap['id']}/trigger")
    with e.h.ctx.session() as s:
        runs.fail(s, s.get(tm.TeamRun, crashed["run_id"]), "agent_error.unknown", "crashed hard")
    assert e.runs(ap["id"])[0]["status"] == "failed" and e.runs(ap["id"])[0]["failure_reason"] == "crashed hard"

    # 任务运行失败：会自动重试时不动，最后一次失败才判失败
    e.call("PATCH", f"/autopilots/{ap['id']}", json={"issue_title_template": "Third"})
    third = e.call("POST", f"/autopilots/{ap['id']}/trigger")
    runs = e.h.ctx.services["runs"]
    with e.h.ctx.session() as s:
        retry = runs.fail(s, s.get(tm.TeamRun, third["run_id"]), "timeout", "")
        assert retry is not None
        retry_id = retry.id
    assert e.runs(ap["id"])[0]["status"] == "issue_created"
    with e.h.ctx.session() as s:
        runs.fail(s, s.get(tm.TeamRun, retry_id), "agent_error.unknown", "crashed")
    assert e.runs(ap["id"])[0]["status"] == "failed" and e.runs(ap["id"])[0]["failure_reason"] == "crashed"
    # 失败分类取任务上最后一次失败的运行（客户端用任务页同一套文案）；不是任务运行失败的没有分类
    history = e.runs(ap["id"])
    assert history[0]["failure_code"] == "agent_error.unknown"
    assert history[0]["retry_run_id"] == retry_id
    # 还挂着的运行（只标过 blocked）没有失败分类，也没有可重试的任务运行
    still_open = next(r for r in history if r["issue_id"] == blocked["issue_id"])
    assert (still_open["status"], still_open["failure_code"], still_open["retry_run_id"]) == ("issue_created", None, None)
    # 列表「上次运行」带失败原因和任务
    view = e.call("GET", f"/autopilots/{ap['id']}")
    assert (view["last_run_status"], view["last_run_failure_code"], view["last_run_issue_id"]) == (
        "failed", "agent_error.unknown", third["issue_id"])
    # 重试后这次运行回到「已创建任务」，重试也失败才再判失败
    e.call("POST", f"/runs/{retry_id}/retry", json={"fresh": False})
    reopened = e.runs(ap["id"])[0]
    assert (reopened["status"], reopened["failure_reason"], reopened["retry_run_id"]) == ("issue_created", None, None)
    assert e.call("GET", f"/autopilots/{ap['id']}")["last_run_status"] == "issue_created"
    with e.h.ctx.session() as s:
        rerun = s.scalars(select(tm.TeamRun).where(tm.TeamRun.rerun_of_run_id == retry_id)).one()
        runs.fail(s, rerun, "agent_error.unknown", "again")
    assert e.runs(ap["id"])[0]["status"] == "failed" and e.runs(ap["id"])[0]["failure_reason"] == "again"


def test_create_issue_run_ignores_tasks_outside_its_dispatch() -> None:
    """MUL-8200：只有自动化自己的派发（和它的重试 / 重跑）结算运行；同一任务上 @ 出来的运行不算。"""
    e = Env()
    ap = e.autopilot()
    runs = e.h.ctx.services["runs"]
    first = e.call("POST", f"/autopilots/{ap['id']}/trigger")

    # 同一任务上被 @ 出来的另一个员工的运行失败：不影响这次自动化运行
    other = e.employee(name="Guest")
    with e.h.ctx.session() as s:
        mention = runs.enqueue(s, employee_id=other, trigger_source="mention",
                               issue_id=first["issue_id"])["run_id"]
        runs.fail(s, s.get(tm.TeamRun, mention), "agent_error.unknown", "mention crashed")
    assert e.runs(ap["id"])[0]["status"] == "issue_created"

    # 派发任务自己跑完才算完成
    with e.h.ctx.session() as s:
        runs._set_status(s, s.get(tm.TeamRun, first["run_id"]), "completed")
    assert e.runs(ap["id"])[0]["status"] == "completed"


def test_create_issue_run_waits_for_pending_retry() -> None:
    """MUL-8200：派发失败但还会自动重试时运行继续等；重试那次成功就完成，不再翻成失败。"""
    e = Env()
    ap = e.autopilot()
    runs = e.h.ctx.services["runs"]
    first = e.call("POST", f"/autopilots/{ap['id']}/trigger")
    with e.h.ctx.session() as s:
        retry = runs.fail(s, s.get(tm.TeamRun, first["run_id"]), "timeout", "first try timed out")
        assert retry is not None
        retry_id = retry.id
    assert e.runs(ap["id"])[0]["status"] == "issue_created"
    with e.h.ctx.session() as s:
        runs._set_status(s, s.get(tm.TeamRun, retry_id), "completed")
    assert e.runs(ap["id"])[0]["status"] == "completed"


def test_retry_comes_back_to_run_history_and_list() -> None:
    """运行历史点「重试」：这次运行马上是「在跑」、时间换成重试的时间，重试又失败了按新原因再判失败，
    各次尝试都列出来；列表「上次运行」也取最近一次尝试。任务上 @ 出来的别的运行不算尝试。"""
    e = Env()
    ap = e.autopilot()
    first = e.call("POST", f"/autopilots/{ap['id']}/trigger")
    runs = e.h.ctx.services["runs"]
    old = iso(datetime.now(UTC) - timedelta(minutes=9))
    with e.h.ctx.session() as s:
        s.get(tm.TeamRun, first["run_id"]).created_at = old
        s.get(tm.TeamAutopilotRun, first["id"]).triggered_at = old
        s.get(tm.TeamAutopilot, ap["id"]).last_run_at = old
        runs.fail(s, s.get(tm.TeamRun, first["run_id"]), "environment_prepare_failed", "fatal: clone")
    row = e.runs(ap["id"])[0]
    assert (row["status"], row["active"], row["last_attempt_at"]) == ("failed", False, old)
    assert [a["status"] for a in row["attempts"]] == ["failed"]

    e.call("POST", f"/runs/{first['run_id']}/retry", json={"fresh": False})
    row = e.runs(ap["id"])[0]
    assert (row["status"], row["active"], len(row["attempts"])) == ("issue_created", True, 2)
    assert row["last_attempt_at"] == row["attempts"][1]["at"] > old
    view = e.call("GET", f"/autopilots/{ap['id']}")
    assert (view["last_run_active"], view["last_run_at"]) == (True, row["last_attempt_at"])

    with e.h.ctx.session() as s:
        rerun = s.scalars(select(tm.TeamRun).where(tm.TeamRun.rerun_of_run_id == first["run_id"])).one()
        runs.fail(s, rerun, "environment_prepare_failed", "fatal: clone again")
        assert runs.enqueue(s, employee_id=e.emp, trigger_source="mention", issue_id=first["issue_id"])["run_id"]
    row = e.runs(ap["id"])[0]
    assert (row["status"], row["active"], row["failure_code"]) == ("failed", False, "environment_prepare_failed")
    assert [(a["status"], a["failure_code"], a["failure_reason"]) for a in row["attempts"]] == [
        ("failed", "environment_prepare_failed", "fatal: clone"),
        ("failed", "environment_prepare_failed", "fatal: clone again")]
    view = e.call("GET", f"/autopilots/{ap['id']}")
    assert (view["last_run_status"], view["last_run_active"], view["last_run_at"]) == (
        "failed", False, row["attempts"][1]["at"])


# ---------------------------------------------------------------------------
# 时间表
# ---------------------------------------------------------------------------


def _schedule(e: Env, ap_id: str, cron: str, *, created_ago: timedelta, last_planned: datetime | None = None) -> str:
    trig = e.call("POST", f"/autopilots/{ap_id}/triggers", json={"kind": "schedule", "cron_expression": cron,
                                                                  "timezone": "UTC"})
    with e.h.ctx.session() as s:
        row = s.get(tm.TeamAutopilotTrigger, trig["id"])
        row.created_at = iso(datetime.now(UTC) - created_ago)
        row.last_planned_at = iso(last_planned) if last_planned else None
    return trig["id"]


def test_schedule_dispatch_is_idempotent_and_collapses_missed_fires() -> None:
    e = Env()
    ap = e.autopilot(execution_mode="run_only")
    now = datetime.now(UTC).replace(second=30, microsecond=0)
    trig = _schedule(e, ap["id"], "* * * * *", created_ago=timedelta(hours=2), last_planned=now - timedelta(hours=1))
    svc = e.h.ctx.services["autopilots"]
    assert svc.schedule_tick(now) == 1
    assert svc.schedule_tick(now) == 0  # 同一计划时刻不重复派发
    runs = e.runs(ap["id"])
    assert len(runs) == 1 and runs[0]["source"] == "schedule"
    assert runs[0]["planned_at"] == iso(now.replace(second=0)) and runs[0]["trigger_id"] == trig
    # 下一分钟又派一次
    assert svc.schedule_tick(now + timedelta(minutes=1)) == 1
    # 即使 last_planned_at 被回拨，(trigger, planned_at) 也挡住重复
    with e.h.ctx.session() as s:
        s.get(tm.TeamAutopilotTrigger, trig).last_planned_at = None
    assert svc.schedule_tick(now + timedelta(minutes=1)) == 0
    assert len(e.runs(ap["id"])) == 2


def test_schedule_lateness_window_and_pause() -> None:
    e = Env()
    ap = e.autopilot(execution_mode="run_only")
    now = datetime.now(UTC).replace(second=0, microsecond=0)
    late = now - timedelta(minutes=10)
    _schedule(e, ap["id"], f"{late.minute} {late.hour} * * *", created_ago=timedelta(days=1))
    svc = e.h.ctx.services["autopilots"]
    assert svc.schedule_tick(now) == 0  # 错过超过 5 分钟不补
    ontime = now - timedelta(minutes=3)
    _schedule(e, ap["id"], f"{ontime.minute} {ontime.hour} * * *", created_ago=timedelta(days=1))
    e.call("PATCH", f"/autopilots/{ap['id']}", json={"status": "paused"})
    assert svc.schedule_tick(now) == 0
    e.call("PATCH", f"/autopilots/{ap['id']}", json={"status": "active"})
    assert svc.schedule_tick(now) == 1


def test_cron_preview_and_trigger_validation() -> None:
    e = Env()
    out = e.call("POST", f"/spaces/{e.space}/autopilots/cron-preview",
                 json={"cron_expression": "0 9 * * 1-5", "timezone": "Asia/Shanghai", "count": 3})
    assert len(out["next_runs"]) == 3 and all(t.endswith("T01:00:00Z") for t in out["next_runs"])
    assert e.raw("POST", f"/spaces/{e.space}/autopilots/cron-preview",
                 json={"cron_expression": "0 9 * *", "timezone": "UTC"}).status_code == 400
    ap = e.autopilot()
    assert e.raw("POST", f"/autopilots/{ap['id']}/triggers", json={"kind": "schedule", "cron_expression": "0 9 * * *",
                                                                    "timezone": "Mars/Base"}).status_code == 400
    trig = e.call("POST", f"/autopilots/{ap['id']}/triggers", json={"kind": "schedule", "cron_expression": "0 9 * * *"})
    assert trig["timezone"] == "Asia/Shanghai" and trig["next_run_at"]
    assert e.call("GET", f"/autopilots/{ap['id']}")["next_run_at"] == trig["next_run_at"]

    def local_hm(cron: str, count: int) -> list[tuple[int, int]]:
        runs = e.call("POST", f"/spaces/{e.space}/autopilots/cron-preview",
                      json={"cron_expression": cron, "timezone": "Asia/Shanghai", "count": count})["next_runs"]
        assert len(runs) == count, runs
        local = [datetime.fromisoformat(r.replace("Z", "+00:00")).astimezone(ZoneInfo("Asia/Shanghai")) for r in runs]
        return [(t.hour, t.minute) for t in local]

    assert set(local_hm("0 9-18/2 * * *", 10)) <= {(h, 0) for h in (9, 11, 13, 15, 17)}
    assert all(9 <= h <= 17 for h, _ in local_hm("*/15 9-17 * * *", 12))


def test_strict_params_and_archived_autopilot_rejects_trigger_changes() -> None:
    e = Env()
    path = f"/spaces/{e.space}/autopilots/cron-preview"
    for count in ("abc", 0, 21, True, 2.5):
        assert e.raw("POST", path, json={"cron_expression": "0 9 * * *", "timezone": "UTC", "count": count}
                     ).status_code == 400
    assert len(e.call("POST", path, json={"cron_expression": "0 9 * * *", "timezone": "UTC"})["next_runs"]) == 5
    ap = e.autopilot()
    assert e.raw("POST", f"/autopilots/{ap['id']}/triggers", json={"kind": "webhook", "enabled": "false"}
                 ).status_code == 400
    trig = e.webhook(ap["id"], label="acc-hook")
    assert e.raw("PATCH", f"/autopilots/{ap['id']}/triggers/{trig['id']}", json={"enabled": "false"}).status_code == 400
    e.call("DELETE", f"/autopilots/{ap['id']}")  # 归档

    def triggers() -> list[tuple[str, bool, str]]:
        return [(t["id"], t["enabled"], t["label"]) for t in e.call("GET", f"/autopilots/{ap['id']}")["triggers"]]

    before = triggers()
    base = f"/autopilots/{ap['id']}/triggers"
    for method, path, body in (
            ("POST", base, {"kind": "webhook"}),
            ("PATCH", f"{base}/{trig['id']}", {"enabled": False}),
            ("PATCH", f"{base}/{trig['id']}", {"enabled": False, "label": "acc-x"}),
            ("PATCH", f"{base}/{trig['id']}", {"label": "acc-x"}),
            ("DELETE", f"{base}/{trig['id']}", None),
            ("POST", f"{base}/{trig['id']}/rotate-webhook-token", None),
            ("PUT", f"{base}/{trig['id']}/signing-secret", {"signing_secret": "x" * 32})):
        r = e.raw(method, path, json=body) if body is not None else e.raw(method, path)
        assert (r.status_code, r.json()["code"]) == (400, "team_autopilot_archived"), (method, path, r.text)
    assert triggers() == before == [(trig["id"], True, "acc-hook")], "归档的自动化触发器被改了"


# ---------------------------------------------------------------------------
# Webhook
# ---------------------------------------------------------------------------


def test_webhook_token_is_shown_once_and_rotates() -> None:
    e = Env()
    ap = e.autopilot()
    trig = e.webhook(ap["id"])
    token = trig["webhook_token"]
    assert token.startswith("awt_") and len(token) == 47 and trig["webhook_path"] == f"/team/hooks/autopilots/{token}"
    detail = e.call("GET", f"/autopilots/{ap['id']}")["triggers"][0]
    assert "webhook_token" not in detail and detail["has_webhook_token"] and detail["webhook_token_hint"] == token[-4:]
    with e.h.ctx.session() as s:
        stored = s.get(tm.TeamAutopilotTrigger, trig["id"])
        assert stored.webhook_token_hash == sha256_hex(token) and token not in json.dumps(
            {c.name: getattr(stored, c.name) for c in stored.__table__.columns}, default=str)
    rotated = e.call("POST", f"/autopilots/{ap['id']}/triggers/{trig['id']}/rotate-webhook-token")
    assert e.hook(trig["webhook_path"], {"a": 1}).status_code == 404
    assert e.hook(rotated["webhook_path"], {"a": 1}).json()["status"] == "accepted"
    assert e.hook("/team/hooks/autopilots/awt_nope", {"a": 1}).status_code == 404


def test_webhook_dedupe_payload_and_bindings() -> None:
    e = Env()
    other = e.employee(name="Other")
    project = e.call("POST", f"/spaces/{e.space}/projects", json={"title": "P"})["id"]
    ap = e.autopilot(project_id=project)
    path = e.webhook(ap["id"])["webhook_path"]
    # 请求里塞执行方 / Runbook / 项目也改不了它们
    body = {"event": "build.completed", "eventPayload": {"status": "success"}, "assignee_id": other,
            "description": "rm -rf /", "project_id": None, "execution_mode": "run_only"}
    r = e.hook(path, body, headers={"Idempotency-Key": "demo-001"})
    assert r.status_code == 200 and r.json()["status"] == "accepted", r.text
    dup = e.hook(path, body, headers={"Idempotency-Key": "demo-001"})
    assert dup.json() == {"status": "duplicate", "delivery_id": r.json()["delivery_id"], "run_id": r.json()["run_id"]}
    runs = e.runs(ap["id"])
    assert len(runs) == 1 and runs[0]["event"] == "build.completed" and runs[0]["dedupe_key"] == "demo-001"
    assert runs[0]["trigger_payload"]["eventPayload"] == {"status": "success"}
    with e.h.ctx.session() as s:
        issue = s.get(tm.TeamIssue, runs[0]["issue_id"])
        assert (issue.assignee_id, issue.project_id) == (e.emp, project)
        assert issue.description.startswith("Summarise yesterday.")
        assert issue.description.endswith('\n\nWebhook event: build.completed\n\nWebhook payload:\n```json\n'
                                          '{\n  "status": "success"\n}\n```')
        assert e.task(runs[0]["run_id"]).employee_id == e.emp


def test_webhook_event_inference_filters_and_ignored() -> None:
    e = Env()
    ap = e.autopilot(execution_mode="run_only")
    trig = e.webhook(ap["id"], event_filters=[{"event": "workflow_run", "actions": ["completed", "failed"]}])
    path = trig["webhook_path"]
    gh = {"X-GitHub-Event": "workflow_run"}
    r = e.hook(path, {"action": "requested"}, headers=gh)
    assert r.json() == {"status": "ignored", "delivery_id": r.json()["delivery_id"], "reason": "event_filtered",
                        "event": "github.workflow_run.requested"}
    assert e.hook(path, {"action": "completed"}, headers=gh).json()["status"] == "accepted"
    assert e.hook(path, {"conclusion": "failed"}, headers=gh).json()["status"] == "accepted"
    assert e.hook(path, {"type": "workflow_run.failed"}).json()["status"] == "accepted"
    assert e.hook(path, {"type": "push"}).json()["status"] == "ignored"
    # 停用触发器 / 暂停 / 归档 → 200 ignored，不建运行
    e.call("PATCH", f"/autopilots/{ap['id']}/triggers/{trig['id']}", json={"enabled": False})
    assert e.hook(path, {"action": "completed"}, headers=gh).json()["reason"] == "trigger_disabled"
    e.call("PATCH", f"/autopilots/{ap['id']}/triggers/{trig['id']}", json={"enabled": True})
    e.call("PATCH", f"/autopilots/{ap['id']}", json={"status": "paused"})
    assert e.hook(path, {"action": "completed"}, headers=gh).json()["reason"] == "autopilot_paused"
    e.call("DELETE", f"/autopilots/{ap['id']}")
    r = e.hook(path, {"action": "completed"}, headers=gh)
    assert r.status_code == 200 and r.json()["reason"] == "autopilot_archived"
    statuses = [x["status"] for x in e.runs(ap["id"])]
    assert statuses.count("running") == 3 and statuses.count("ignored") == 5
    with e.h.ctx.session() as s:
        assert s.scalar(select(tm.TeamRun).where(tm.TeamRun.kind == "autopilot").limit(1)) is not None
        assert len(list(s.scalars(select(tm.TeamRun)))) == 3


@pytest.mark.parametrize(("event", "kind", "action", "body"), [
    ("Merge Request Hook", "merge_request", "merge", {"object_attributes": {"action": "merge"}}),
    ("Issue Hook", "issue", "closed", {"object_attributes": {"state": "closed"}}),
    ("Pipeline Hook", "pipeline", "success", {"object_attributes": {"status": "success"}}),
    ("Job Hook", "build", "failed", {"build_status": "failed"}),
])
def test_gitlab_webhook_filters_nested_actions_and_statuses(event, kind, action, body) -> None:
    e = Env()
    ap = e.autopilot(execution_mode="run_only")
    path = e.webhook(ap["id"], event_filters=[{"event": event, "actions": [action]}])["webhook_path"]
    headers = {"X-Gitlab-Event": event}
    assert e.hook(path, {"object_kind": kind}, headers=headers).json()["status"] == "ignored"
    assert e.hook(path, {"object_kind": kind, **body}, headers=headers).json()["status"] == "accepted"


def test_webhook_payload_conditions_gate_dispatch_and_validate() -> None:
    e = Env()
    ap = e.autopilot(execution_mode="run_only")
    rules = [{"event": "push", "conditions": [
        {"path": "ref", "op": "equals", "value": "main", "ignore_case": True},
        {"path": "commits.*.approved", "op": "equals", "value": True},
    ]}]
    trg = e.webhook(ap["id"], event_filters=rules)
    path = trg["webhook_path"]
    excluded = e.hook(path, {"type": "push", "ref": "main", "commits": [{"approved": 1}]}).json()
    assert excluded["status"] == "ignored" and excluded["reason"] == "payload_filtered"
    e.call("PATCH", f"/autopilots/{ap['id']}/triggers/{trg['id']}", json={"event_filters": [{"event": "push"}]})
    details = e.call("GET", f"/autopilots/{ap['id']}/runs/{excluded['delivery_id']}")
    assert details["payload_condition_failure"] == {
        "filter_index": 0, "condition_index": 1, "condition": rules[0]["conditions"][1],
        "actual_values": ["1"], "missing": False, "truncated": False,
    }
    e.call("PATCH", f"/autopilots/{ap['id']}/triggers/{trg['id']}", json={"event_filters": rules})
    assert e.hook(path, {"type": "push", "ref": "MAIN", "commits": [{"approved": True}]}).json()["status"] == "accepted"
    bad = {"event_filters": [{"event": "push", "conditions": [{"path": "x..y", "op": "exists"}]}]}
    assert e.raw("PATCH", f"/autopilots/{ap['id']}/triggers/{trg['id']}", json=bad).status_code == 400


def test_project_archive_pauses_autopilot_and_blocks_resume() -> None:
    e = Env()
    project = e.call("POST", f"/spaces/{e.space}/projects", json={"title": "Launch"})["id"]
    ap = e.autopilot(project_id=project)
    unchanged = e.autopilot(project_id=project)
    e.call("PATCH", f"/autopilots/{unchanged['id']}", json={"status": "paused"})
    archive_path = f"/projects/{project}/archive"
    assert e.call("PUT", archive_path, json={"archived": True})["paused_autopilot_ids"] == [ap["id"]]
    assert e.call("PUT", archive_path, json={"archived": True})["paused_autopilot_ids"] == []
    path = f"/autopilots/{ap['id']}"
    assert e.call("GET", path)["pause_reason"] == "project_archived"
    assert e.call("GET", f"/autopilots/{unchanged['id']}")["pause_reason"] != "project_archived"
    assert e.raw("PATCH", path, json={"status": "active"}).status_code == 400
    assert e.call("PUT", archive_path, json={"archived": False})["paused_autopilot_ids"] == []
    assert e.call("GET", path)["status"] == "paused"
    assert e.call("PATCH", path, json={"status": "active"})["status"] == "active"


def test_webhook_signature_body_rules_and_size() -> None:
    e = Env()
    ap = e.autopilot(execution_mode="run_only")
    assert e.raw("POST", f"/autopilots/{ap['id']}/triggers", json={"kind": "webhook", "signing_secret": "short"}).status_code == 400
    path = e.webhook(ap["id"], signing_secret="s3cret-s3cret-s3cret")["webhook_path"]
    body = json.dumps({"event": "ping"}).encode()
    good = "sha256=" + hmac.new(b"s3cret-s3cret-s3cret", body, hashlib.sha256).hexdigest()
    missing = e.hook(path, raw=body, headers={"Idempotency-Key": "k1"})
    assert missing.status_code == 401 and missing.json()["reason"] == "missing_signature"
    bad = e.hook(path, raw=body, headers={"X-Hub-Signature-256": "sha256=00", "Idempotency-Key": "k1"})
    assert bad.status_code == 401 and bad.json()["status"] == "rejected"
    # 拒收的不占去重键
    ok_ = e.hook(path, raw=body, headers={"X-Hub-Signature-256": good, "Idempotency-Key": "k1"})
    assert ok_.status_code == 200 and ok_.json()["status"] == "accepted"
    plain = e.webhook(ap["id"])["webhook_path"]
    assert e.hook(plain, raw=b"").status_code == 400
    assert e.hook(plain, raw=b"{nope").status_code == 400
    assert e.hook(plain, raw=b'"hello"').status_code == 400
    assert e.hook(plain, raw=b"\xef\xbb\xbf[1,2]").json()["status"] == "accepted"
    big = json.dumps({"x": "a" * (256 * 1024)}).encode()
    assert e.hook(plain, raw=big).status_code == 413


# ---------------------------------------------------------------------------
# 失败自动暂停
# ---------------------------------------------------------------------------


def _seed_runs(e: Env, ap_id: str, failed: int, completed: int) -> None:
    with e.h.ctx.session() as s:
        for i in range(failed + completed):
            s.add(tm.TeamAutopilotRun(id=f"tapr_{uuid.uuid4().hex}", autopilot_id=ap_id, source="schedule",
                                      status="failed" if i < failed else "completed", triggered_at=iso(),
                                      created_at=iso()))


def test_failure_monitor_pauses_and_notifies_creator() -> None:
    e = Env()
    noisy = e.autopilot(e.bob, execution_mode="run_only", title="Noisy")
    fine = e.autopilot(e.bob, execution_mode="run_only", title="Few")
    _seed_runs(e, noisy["id"], failed=45, completed=5)
    _seed_runs(e, fine["id"], failed=49, completed=0)
    assert e.h.ctx.services["autopilots"].failure_monitor() == [noisy["id"]]
    got = e.call("GET", f"/autopilots/{noisy['id']}")
    assert (got["status"], got["pause_reason"]) == ("paused", "auto_paused_high_failure_rate")
    assert e.call("GET", f"/autopilots/{fine['id']}")["status"] == "active"
    with e.h.ctx.session() as s:
        item = s.scalar(select(tm.TeamInboxItem).where(tm.TeamInboxItem.recipient_id == e.bob["id"],
                                                       tm.TeamInboxItem.type == "autopilot_paused"))
        assert item.title == "Autopilot paused: Noisy"
        assert item.body == ("Auto-paused after 45 of 50 runs failed (90.0%) in the last 7 days. Investigate the "
                             "failures, fix the root cause, then re-enable from the autopilot page.")
    # 恢复后清掉暂停原因
    assert e.call("PATCH", f"/autopilots/{noisy['id']}", e.bob, json={"status": "active"})["pause_reason"] is None


# ---------------------------------------------------------------------------
# 工具
# ---------------------------------------------------------------------------


def test_history_keeps_the_project_scope_at_dispatch() -> None:
    e = Env()
    private = e.call("POST", f"/spaces/{e.space}/projects",
                     json={"title": "Private", "visibility": "private"})
    shared = e.call("POST", f"/spaces/{e.space}/projects", json={"title": "Shared"})
    ap = e.autopilot(project_id=private["id"])
    root = f"/autopilots/{ap['id']}"
    trigger = e.webhook(ap["id"])
    assert e.hook(trigger["webhook_path"], {"secret": "Private payload"}).status_code == 200
    old, = e.runs(ap["id"])
    e.call("PATCH", root, json={"project_id": shared["id"]})
    assert e.call("GET", f"{root}/runs", e.bob) == []
    assert e.raw("GET", f"{root}/runs/{old['id']}", e.bob).status_code == 404
    assert e.call("GET", f"{root}/runs/{old['id']}")["raw_body"] == '{"secret": "Private payload"}'
    assert e.raw("POST", f"{root}/runs/{old['id']}/replay").status_code == 403


def test_amadeus_automation_and_squad_tools_use_the_initiating_member() -> None:
    from awb_cp.team.core import RunIdentity, TeamForbidden

    e = Env()
    ap = e.autopilot()
    squad = e.call("POST", f"/spaces/{e.space}/squads", json={"name": "Restricted", "leader_id": e.emp})
    with e.h.ctx.session() as session:
        session.get(tm.TeamEmployee, e.emp).system_key = "kwork"
        identity = RunIdentity(run_id=None, employee_id=e.emp, space_id=e.space, issue_id=None,
                               chat_id=None, originator_user_id=e.bob["id"])
        for tool, args in (
            ("autopilot_update", {"autopilot_id": ap["id"], "title": "Restricted update"}),
            ("autopilot_delete", {"autopilot_id": ap["id"]}),
            ("squad_update", {"squad_id": squad["id"], "name": "Restricted update"}),
            ("squad_delete", {"squad_id": squad["id"]}),
        ):
            with pytest.raises(TeamForbidden):
                e.h.ctx.tools.get(tool).handler(session, e.h.ctx, identity, args)


def test_autopilot_tools() -> None:
    e = Env()
    token = e.token()

    def call(name: str, args: dict) -> Any:
        r = e.tool(token, name, args)
        assert r.status_code == 200, r.text
        return r.json()["result"]

    created = call("autopilot_create", {"title": "Audit", "employee": "Bot", "mode": "run_only",
                                        "subscriber": ["bob"]})
    assert created["created_by"] == e.alice["id"] and created["subscribers"][0]["user_id"] == e.bob["id"]
    secret = e.webhook(created["id"])["webhook_token"]
    got = call("autopilot_get", {"autopilot_id": created["id"]})
    assert secret not in json.dumps(got) and "webhook_token" not in got["triggers"][0] and got["triggers"][0]["has_webhook_token"] is True
    assert [a["title"] for a in call("autopilot_list", {})["autopilots"]] == ["Audit"]
    assert call("autopilot_update", {"autopilot_id": created["id"], "title": "Audit 2"})["title"] == "Audit 2"
    run = call("autopilot_trigger", {"autopilot_id": created["id"]})
    assert run["status"] == "running"
    assert [r["id"] for r in call("autopilot_runs", {"autopilot_id": created["id"]})["runs"]] == [run["id"]]
    assert e.tool(token, "autopilot_get", {"autopilot_id": "tap_missing"}).status_code == 404


def test_downstream_error_records_failed_run_and_rolls_back(monkeypatch: pytest.MonkeyPatch) -> None:
    e = Env()
    ap = e.autopilot()
    issues = e.h.ctx.services["issues"]

    def boom(*_a: Any, **_k: Any) -> Any:
        raise RuntimeError("issue store down")

    monkeypatch.setattr(issues, "create_issue", boom)
    run = e.call("POST", f"/autopilots/{ap['id']}/trigger")
    assert (run["status"], run["failure_reason"], run["run_id"]) == ("failed", "issue store down", None)
    with e.h.ctx.session() as s:  # 先排的运行随保存点一起回滚
        assert list(s.scalars(select(tm.TeamRun))) == []


def test_webhook_reports_failed_when_downstream_dispatch_errors(monkeypatch: pytest.MonkeyPatch) -> None:
    e = Env()
    ap = e.autopilot()
    trig = e.webhook(ap["id"])

    def boom(*_a: Any, **_k: Any) -> Any:
        raise RuntimeError("issue store down")

    monkeypatch.setattr(e.h.ctx.services["issues"], "create_issue", boom)
    r = e.hook(trig["webhook_path"], {"a": 1})
    assert r.status_code == 200 and r.json()["status"] == "failed"


# ---------------------------------------------------------------------------
# 投递重放、限流、规则版本
# ---------------------------------------------------------------------------


def test_replay_delivery_bypasses_dedupe_and_refuses_rejected_or_queued() -> None:
    e = Env()
    ap = e.autopilot(execution_mode="run_only")
    trig = e.webhook(ap["id"], signing_secret="s3cret-s3cret-s3cret")
    body = json.dumps({"event": "ping", "eventPayload": {"n": 1}}).encode()
    sig = "sha256=" + hmac.new(b"s3cret-s3cret-s3cret", body, hashlib.sha256).hexdigest()
    rejected = e.hook(trig["webhook_path"], raw=body).json()["delivery_id"]
    first = e.hook(trig["webhook_path"], raw=body, headers={"X-Hub-Signature-256": sig, "Idempotency-Key": "k"}).json()
    base = f"/autopilots/{ap['id']}/runs"
    assert e.raw("POST", f"{base}/{rejected}/replay").json()["code"] == "team_autopilot_replay_rejected"
    assert e.raw("POST", f"{base}/{first['delivery_id']}/replay").json()["code"] == "team_autopilot_replay_queued"
    with e.h.ctx.session() as s:
        s.get(tm.TeamRun, e.runs(ap["id"])[0]["run_id"]).status = "completed"
    assert e.raw("POST", f"{base}/{first['delivery_id']}/replay", e.bob).status_code == 403
    replayed = e.call("POST", f"{base}/{first['delivery_id']}/replay")
    assert replayed["replayed_from"] == first["delivery_id"] and replayed["status"] == "running"
    listed = {r["id"]: r for r in e.runs(ap["id"])}  # 关联落库，运行历史里也带着
    assert listed[replayed["id"]]["replayed_from"] == first["delivery_id"]
    assert listed[first["delivery_id"]]["replayed_from"] is None
    assert replayed["dedupe_key"] is None and replayed["trigger_payload"]["eventPayload"] == {"n": 1}
    assert replayed["run_id"] != e.runs(ap["id"])[1]["run_id"]
    manual = e.call("POST", f"/autopilots/{ap['id']}/trigger")
    assert e.raw("POST", f"{base}/{manual['id']}/replay").status_code == 404  # 只有 webhook 投递能重放
    e.call("PATCH", f"/autopilots/{ap['id']}/triggers/{trig['id']}", json={"enabled": False})
    with e.h.ctx.session() as s:
        s.get(tm.TeamRun, replayed["run_id"]).status = "completed"
    assert e.raw("POST", f"{base}/{replayed['id']}/replay").json()["code"] == "team_autopilot_trigger_disabled"


def test_delivery_detail_keeps_request_response_and_attempts() -> None:
    e = Env()
    ap = e.autopilot(execution_mode="run_only")
    trig = e.webhook(ap["id"], signing_secret="s3cret-s3cret-s3cret")
    body = json.dumps({"event": "ping", "eventPayload": {"n": 1}}).encode()
    sig = "sha256=" + hmac.new(b"s3cret-s3cret-s3cret", body, hashlib.sha256).hexdigest()
    headers = {"X-Hub-Signature-256": sig, "Idempotency-Key": "k", "User-Agent": "acc-agent",
               "Authorization": "Bearer secret", "X-GitHub-Event": "ping"}
    first = e.hook(trig["webhook_path"], raw=body, headers=headers).json()
    assert e.hook(trig["webhook_path"], raw=body, headers=headers).json()["status"] == "duplicate"
    rejected = e.hook(trig["webhook_path"], raw=body, headers={"X-Hub-Signature-256": "sha256=00"}).json()
    base = f"/autopilots/{ap['id']}/runs"
    listed = {r["id"]: r for r in e.runs(ap["id"])}
    row = listed[first["delivery_id"]]
    assert (row["signature_status"], row["response_status"], row["attempt_count"]) == ("valid", 200, 2)
    assert row["last_received_at"] >= row["triggered_at"] and "raw_body" not in row  # 请求体只在详情里
    detail = e.call("GET", f"{base}/{first['delivery_id']}")
    assert detail["raw_body"] == body.decode()
    # 只留白名单里的头；签名头只记有没有，Authorization 不存
    assert detail["selected_headers"] == {"user-agent": "acc-agent", "x-github-event": "ping", "idempotency-key": "k",
                                          "x-hub-signature-256-present": True}
    assert json.loads(detail["response_body"]) == first
    bad = e.call("GET", f"{base}/{rejected['delivery_id']}")
    assert (bad["signature_status"], bad["response_status"]) == ("invalid", 401)
    assert json.loads(bad["response_body"])["reason"] == "invalid_signature"
    with e.h.ctx.session() as s:
        s.get(tm.TeamRun, row["run_id"]).status = "completed"
    again = e.call("POST", f"{base}/{first['delivery_id']}/replay")["id"]
    replayed = e.call("GET", f"{base}/{again}")
    assert (replayed["signature_status"], replayed["response_status"], replayed["response_body"]) == ("not_required", None, None)
    assert replayed["raw_body"] == detail["raw_body"] and replayed["selected_headers"] == detail["selected_headers"]
    assert e.raw("GET", f"{base}/{first['delivery_id']}", e.outsider).status_code in (403, 404)
    assert e.raw("GET", f"{base}/nope").status_code == 404


def test_rate_limiter_sliding_window_and_peek() -> None:
    svc = Env().h.ctx.services["autopilots"]
    assert all(svc.rate_limited("k", now=100.0 + i * 0.1) == 0 for i in range(60))
    assert svc.rate_limited("k", now=106.5) == 54
    assert svc.rate_limited("other", now=106.5) == 0
    assert svc.rate_limited("k", now=160.05) == 0  # 最早那次滑出窗口
    assert all(svc.rate_limited("p", 2, consume=False, now=1.0) == 0 for _ in range(5))  # 只看不扣
    assert svc.rate_limited("p", 2, now=1.0) == svc.rate_limited("p", 2, now=1.0) == 0
    assert svc.rate_limited("p", 2, consume=False, now=1.0) == 60


def test_webhook_bad_credentials_exhaust_ip_budget() -> None:
    """照 Multica：同一 IP 每分钟 30 次坏凭证（token 不存在、签名不对），满了这个 IP 连正常投递也 429。"""
    e = Env()
    ap = e.autopilot(execution_mode="run_only")
    good = e.webhook(ap["id"])["webhook_path"]
    signed = e.webhook(ap["id"], signing_secret="s3cret-s3cret-s3cret")["webhook_path"]
    assert e.hook(signed, {"a": 1}).status_code == 401
    assert [e.hook(f"/team/hooks/autopilots/awt_nope{i}", {"a": 1}).status_code for i in range(28)] == [404] * 28
    assert e.hook(good, {"a": 1}).json()["status"] == "accepted"  # 正常投递不扣坏凭证额度
    assert e.hook("/team/hooks/autopilots/awt_nope", {"a": 1}).status_code == 404  # 第 30 次坏凭证
    r = e.hook("/team/hooks/autopilots/awt_nope", {"a": 1})
    assert r.status_code == 429 and r.json() == {"error": "rate limit exceeded"} and int(r.headers["Retry-After"]) >= 1
    assert e.hook(good, {"a": 1}).status_code == 429


def test_paused_webhook_is_ignored_and_the_ip_window_reopens() -> None:
    e = Env()
    ap = e.autopilot(execution_mode="run_only")
    good = e.webhook(ap["id"])["webhook_path"]
    e.call("PATCH", f"/autopilots/{ap['id']}", json={"status": "paused"})
    assert e.hook(good, {"a": 1}).json()["status"] == "ignored"  # 暂停的投递只记成忽略
    for i in range(40):  # 坏凭证打满这个 IP 的额度
        if e.hook(f"/team/hooks/autopilots/awt_nope{i}", {"a": 1}).status_code == 429:
            break
    else:
        raise AssertionError("bad-credential budget never hit 429")
    r = e.hook(good, {"a": 1})
    assert r.status_code == 429 and 1 <= int(r.headers["Retry-After"]) <= 60
    # 把窗口里的命中时间都往前推过一分钟，等同于窗口滑过去
    svc = e.h.ctx.services["autopilots"]
    for key in list(svc._hits):  # noqa: SLF001
        svc._hits[key] = deque(t - 61 for t in svc._hits[key])  # noqa: SLF001
    assert e.hook(good, {"a": 1}).json()["status"] == "ignored"


def test_webhook_absolute_ip_ceiling_counts_every_request() -> None:
    e = Env()
    ap = e.autopilot(execution_mode="run_only")
    path = e.webhook(ap["id"])["webhook_path"]
    svc = e.h.ctx.services["autopilots"]
    for _ in range(599):
        svc.rate_limited("ip:testclient", 600)
    assert e.hook(path, {"a": 1}).json()["status"] == "accepted"
    r = e.hook(path, {"a": 1})
    assert r.status_code == 429 and int(r.headers["Retry-After"]) >= 1


def test_webhook_per_trigger_budget_counts_only_dispatched_deliveries() -> None:
    e = Env()
    ap = e.autopilot(execution_mode="run_only")
    trig = e.webhook(ap["id"])
    svc = e.h.ctx.services["autopilots"]
    for _ in range(60):
        svc.rate_limited(f"trigger:{trig['id']}")
    e.call("PATCH", f"/autopilots/{ap['id']}", json={"status": "paused"})
    assert e.hook(trig["webhook_path"], {"a": 1}).json()["status"] == "ignored"  # 被忽略的不扣额度
    e.call("PATCH", f"/autopilots/{ap['id']}", json={"status": "active"})
    r = e.hook(trig["webhook_path"], {"a": 1})
    assert r.status_code == 429 and int(r.headers["Retry-After"]) >= 1
    assert [x["status"] for x in e.runs(ap["id"])] == ["ignored"]  # 超额的投递不落库


def test_rule_versions_follow_multica_publishes() -> None:
    e = Env()
    ap = e.autopilot()
    e.call("PATCH", f"/autopilots/{ap['id']}", json={"title": "Renamed", "project_id": None})  # 标题、项目不算
    e.call("PATCH", f"/autopilots/{ap['id']}", json={"description": "New runbook", "execution_mode": "run_only"})
    e.call("PATCH", f"/autopilots/{ap['id']}", json={"issue_title_template": "Digest {{date}}"})
    trig = e.webhook(ap["id"])
    e.call("PATCH", f"/autopilots/{ap['id']}/triggers/{trig['id']}", json={"label": "only a label"})  # 标签不算
    e.call("PATCH", f"/autopilots/{ap['id']}/triggers/{trig['id']}", json={"enabled": False})
    e.call("PUT", f"/autopilots/{ap['id']}/triggers/{trig['id']}/signing-secret",
           json={"signing_secret": "s3cret-s3cret-s3cret"})  # 换密钥不算
    e.call("DELETE", f"/autopilots/{ap['id']}/triggers/{trig['id']}")
    e.call("PATCH", f"/autopilots/{ap['id']}", json={"status": "paused"})
    e.call("DELETE", f"/autopilots/{ap['id']}")
    versions = e.call("GET", f"/autopilots/{ap['id']}")["rule_versions"]
    assert [v["changed"] for v in versions] == [
        ["status"], ["status"], ["triggers"], ["triggers"], ["triggers"], ["issue_title_template"],
        ["execution_mode", "description"],
        ["assignee_type", "assignee_id", "status", "execution_mode", "description", "issue_title_template"]]
    assert versions[0]["config_summary"] == {"assignee_type": "employee", "assignee_id": e.emp, "status": "archived",
                                             "execution_mode": "run_only"}
    assert versions[0]["actor_type"] == "member" and versions[0]["actor_name"]


def test_auto_pause_records_system_rule_version() -> None:
    e = Env()
    noisy = e.autopilot(execution_mode="run_only")
    _seed_runs(e, noisy["id"], failed=50, completed=0)
    assert e.h.ctx.services["autopilots"].failure_monitor() == [noisy["id"]]
    latest = e.call("GET", f"/autopilots/{noisy['id']}")["rule_versions"][0]
    assert (latest["actor_type"], latest["changed"], latest["config_summary"]["status"]) == ("system", ["status"],
                                                                                             "paused")


# ---------------------------------------------------------------------------
# 员工在对话里建自动化：一次带上触发器，回人话
# ---------------------------------------------------------------------------


def test_describe_schedule_in_plain_words() -> None:
    from awb_cp.team.autopilots import describe_schedule, format_local

    assert describe_schedule("0 9 1 1 *", "Asia/Shanghai") == "每年 1 月 1 日 09:00（上海）"
    assert describe_schedule("0 9 * * 1-5", "Asia/Shanghai") == "工作日 09:00（上海）"
    assert describe_schedule("30 17 * * 1,3", "UTC") == "每周一、周三 17:30（UTC）"
    assert describe_schedule("0 8 * * 0-2", "Asia/Tokyo") == "每周日至周二 08:00（东京）"
    assert describe_schedule("0 10 15 * *", "Europe/Berlin") == "每月 15 日 10:00（Berlin）"
    assert describe_schedule("0 */2 * * *", "Asia/Shanghai") == "每 2 小时（第 0 分）（上海）"
    assert describe_schedule("*/15 * * * 1-5", "Asia/Shanghai") == "工作日 每 15 分钟（上海）"
    assert describe_schedule("0 9 1-7 * 1", "Asia/Shanghai") == "cron 0 9 1-7 * 1（上海）"
    assert format_local("2027-01-01T01:00:00+00:00", "Asia/Shanghai") == "2027 年 1 月 1 日 09:00"


def test_employee_creates_autopilot_with_triggers_in_one_call() -> None:
    e = Env()
    token = e.token()
    r = e.tool(token, "autopilot_create", {
        "title": "年度汇总", "employee": "Bot", "mode": "create_issue",
        "triggers": [{"kind": "schedule", "cron": "0 9 1 1 *"}, {"kind": "webhook"}]})
    assert r.status_code == 200, r.text
    created = r.json()["result"]
    sched, hook = created["triggers"]
    assert (sched["kind"], sched["cron_expression"], sched["timezone"]) == ("schedule", "0 9 1 1 *", "Asia/Shanghai")
    assert sched["next_run_at"] and hook["kind"] == "webhook"
    reply = created["for_reply"]
    assert reply["link"] == f"[年度汇总](mention://autopilot/{created['id']})"
    assert (reply["executor"], reply["mode"], reply["status"]) == ("Bot", "创建任务", "启用")
    first = datetime.fromisoformat(sched["next_run_at"]).astimezone(timezone(timedelta(hours=8)))
    assert reply["schedules"] == [{"schedule": "每年 1 月 1 日 09:00（上海）",
                                   "first_run": f"{first.year} 年 1 月 1 日 09:00"}]
    assert reply["webhook_urls"][0].endswith(hook["webhook_path"])
    # 员工代建：创建者仍是主人，详情带上代建的员工，规则版本记员工、代谁
    got = e.call("GET", f"/autopilots/{created['id']}")
    assert (got["created_by"], got["created_via_employee_id"], got["created_via_employee_name"]) == (
        e.alice["id"], e.emp, "Bot")
    version = got["rule_versions"][-1]
    assert (version["actor_type"], version["actor_name"], version["on_behalf_of_name"]) == ("employee", "Bot", "Alice")
    # 人在页面上建的没有代建人
    assert e.autopilot()["created_via_employee_id"] is None
    # 时间表缺 cron、webhook 带 cron 都拒；拒了不留半截自动化
    for bad in ({"kind": "schedule"}, {"kind": "webhook", "cron": "0 9 * * *"}, {"kind": "schedule", "cron": "bad"}):
        r = e.tool(token, "autopilot_create", {"title": "x", "employee": "Bot", "mode": "run_only", "triggers": [bad]})
        assert r.status_code == 400, (bad, r.text)
    assert [a["title"] for a in e.call("GET", f"/spaces/{e.space}/autopilots")] == ["Daily digest", "年度汇总"]


def test_employee_adds_trigger_to_existing_autopilot() -> None:
    e = Env()
    token = e.token()
    ap = e.autopilot()
    r = e.tool(token, "autopilot_trigger_add", {"autopilot_id": ap["id"], "kind": "schedule", "cron": "0 9 * * 1-5",
                                                "timezone": "UTC"})
    assert r.status_code == 200, r.text
    assert r.json()["result"]["for_reply"]["schedules"][0]["schedule"] == "工作日 09:00（UTC）"
    assert e.call("GET", f"/autopilots/{ap['id']}")["triggers"][0]["cron_expression"] == "0 9 * * 1-5"


def test_employee_manages_triggers_and_deletes_autopilot() -> None:
    """照 multica autopilot trigger-update / trigger-delete / trigger-rotate-url / delete；按所有者的写权限判。"""
    e = Env()
    token = e.token()

    def call(name: str, args: dict) -> Any:
        r = e.tool(token, name, args)
        assert r.status_code == 200, r.text
        return r.json()["result"]

    ap = e.autopilot()
    sched = e.call("POST", f"/autopilots/{ap['id']}/triggers", json={"kind": "schedule", "cron_expression": "0 9 * * *"})
    hook = e.webhook(ap["id"])
    got = call("autopilot_trigger_update", {"autopilot_id": ap["id"], "trigger_id": sched["id"], "cron": "0 10 * * *",
                                            "timezone": "UTC", "label": "早上"})
    assert (got["cron_expression"], got["timezone"], got["label"]) == ("0 10 * * *", "UTC", "早上")
    assert call("autopilot_trigger_update", {"autopilot_id": ap["id"], "trigger_id": sched["id"],
                                             "enabled": False})["next_run_at"] is None
    assert e.tool(token, "autopilot_trigger_update", {"autopilot_id": ap["id"], "trigger_id": sched["id"]}).status_code == 400
    # 新地址只在这次返回一次，旧地址立刻作废、新地址能投递
    rotated = call("autopilot_trigger_rotate_url", {"autopilot_id": ap["id"], "trigger_id": hook["id"]})
    assert rotated["webhook_url"].endswith(rotated["webhook_path"]) and rotated["webhook_path"] != hook["webhook_path"]
    assert e.hook(hook["webhook_path"], {}).status_code == 404
    assert e.hook(rotated["webhook_path"], {}).status_code == 200
    assert rotated["webhook_token"] not in json.dumps(call("autopilot_get", {"autopilot_id": ap["id"]}))
    assert e.tool(token, "autopilot_trigger_rotate_url",
                  {"autopilot_id": ap["id"], "trigger_id": sched["id"]}).status_code == 400
    assert call("autopilot_trigger_delete", {"autopilot_id": ap["id"], "trigger_id": hook["id"]}) == {"deleted": True}
    assert [t["id"] for t in e.call("GET", f"/autopilots/{ap['id']}")["triggers"]] == [sched["id"]]
    # 所有者没有写权限（别人建的、没被加为协作者）→ 403
    other = e.autopilot(e.bob)
    with e.h.ctx.session() as s:
        s.get(tm.TeamEmployee, e.emp).owner_id = e.carol["id"]
    assert e.tool(token, "autopilot_delete", {"autopilot_id": other["id"]}).status_code == 403
    with e.h.ctx.session() as s:
        s.get(tm.TeamEmployee, e.emp).owner_id = e.alice["id"]
    assert call("autopilot_delete", {"autopilot_id": ap["id"]})["status"] == "archived"
    assert ap["id"] not in [a["id"] for a in call("autopilot_list", {})["autopilots"]]


def test_tool_descriptions_route_automation_requests_to_autopilot_create() -> None:
    """说「自动化 / 定时 / 每年」又没指定已有任务时走建自动化；唤醒只挂在已有任务上，且回复说清它不是自动化。"""
    e = Env()
    tools = {t.name: t.description for t in e.h.ctx.tools.all()}
    assert "每年" in tools["autopilot_create"] and "not `issue_create` + `issue_wakeup_create`" in tools["autopilot_create"]
    wake = tools["issue_wakeup_create"]
    assert "EXISTING issue" in wake and "call `autopilot_create` instead" in wake and "for_reply.text" in wake

def test_independent_run_keeps_project_and_cannot_change_it_through_tools() -> None:
    e = Env()
    project = e.call("POST", f"/spaces/{e.space}/projects", json={"title": "One"})
    other = e.call("POST", f"/spaces/{e.space}/projects", json={"title": "Two"})
    rule = e.autopilot(project_id=project["id"], execution_mode="run_only")
    execution = e.call("POST", f"/autopilots/{rule['id']}/trigger")
    with e.h.ctx.session() as session:
        runs = e.h.ctx.services["runs"]
        run = session.get(tm.TeamRun, execution["run_id"])
        spec = runs._workspace_spec(session, run)
        assert spec["type"] == "scratch" and spec["project_id"] == project["id"]
        dispatch = runs._dispatch(session, run, e.h.default_node["id"], spec)
    token = dispatch["run_token"]
    body = {"title": "Scoped rule", "mode": "run_only", "employee": e.emp}
    created = e.tool(token, "autopilot_create", body)
    assert created.status_code == 200, created.text
    assert created.json()["result"]["project_id"] == project["id"]
    assert e.tool(token, "autopilot_create", {**body, "project": other["id"]}).status_code >= 400
    assert e.tool(token, "autopilot_update", {"autopilot_id": rule["id"], "project": ""}).status_code == 403
    e.call("PATCH", f"/autopilots/{rule['id']}", json={"project_id": other["id"]})
    assert e.tool(token, "autopilot_list", {}).status_code == 403


def test_legacy_history_backfill_uses_original_task_project() -> None:
    from awb_cp.team.autopilots import backfill_project_scope

    e = Env()
    private = e.call("POST", f"/spaces/{e.space}/projects", json={"title": "Private", "visibility": "private"})
    shared = e.call("POST", f"/spaces/{e.space}/projects", json={"title": "Shared"})
    rule = e.autopilot(project_id=private["id"])
    path = f"/autopilots/{rule['id']}"
    result = e.call("POST", f"{path}/trigger")
    e.call("PATCH", f"/issues/{result['issue_id']}", json={"project_id": shared["id"]})
    e.call("PATCH", path, json={"project_id": shared["id"]})
    with e.h.ctx.session() as session:
        session.get(tm.TeamAutopilotRun, result["id"]).project_scope_json = null()
        session.flush()
        backfill_project_scope(session)
        assert session.get(tm.TeamAutopilotRun, result["id"]).project_scope_json == [private["id"]]
    assert e.call("GET", f"{path}/runs", e.bob) == []
    assert [run["id"] for run in e.call("GET", f"{path}/runs")] == [result["id"]]
