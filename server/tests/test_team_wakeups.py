"""第 19 项：事件唤醒。经 HTTP 接口 / 数字员工工具登记，经真实的任务、评论、运行写入捕获，``tick`` 调度。"""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone
from typing import Any

from sqlalchemy import select

from awb_cp.team import models as tm
from awb_cp.team.core import iso, iso_after, new_token, now_dt, sha256_hex
from awb_cp.team.wakeups import cron_next
from team_harness import TeamHarness


class Env:
    def __init__(self) -> None:
        self.h = h = TeamHarness()
        self.alice, self.bob, self.carol = h.add_user("alice"), h.add_user("bob"), h.add_user("carol")
        self.space = h.client.post("/team/v1/spaces", json={"name": "Acme", "slug": "acme", "issue_prefix": "ACM"},
                                   headers=self.alice["headers"]).json()["result"]["id"]
        for user in (self.bob, self.carol):
            h.client.post(f"/team/v1/spaces/{self.space}/members", json={"user_id": user["id"], "role": "member"},
                          headers=self.alice["headers"])
        self.svc = h.ctx.services["wakeups"]
        self.emp = self.employee()

    def employee(self, access: str = "space") -> str:
        ai = self.h.store.create_user(username=f"emp_{uuid.uuid4().hex[:8]}", password="x", kind="ai")
        self.h.store.assign_user(ai["id"], self.h.default_node["id"])
        with self.h.ctx.session() as s:
            s.add(tm.TeamEmployee(model="m", user_id=ai["id"], space_id=self.space, owner_id=self.alice["id"], name="Bot",
                                  avatar="", engine="claude", access=access, access_members_json=[],
                                  starters_json=[], custom_env_json={}, mcp_config_json={},
                                  created_at=iso(), updated_at=iso()))
        return ai["id"]

    def call(self, method: str, path: str, user: dict | None = None, **kw: Any) -> Any:
        return self.h.client.request(method, f"/team/v1{path}", headers=(user or self.alice)["headers"], **kw)

    def req(self, method: str, path: str, user: dict | None = None, **kw: Any) -> Any:
        r = self.call(method, path, user, **kw)
        assert r.status_code == 200, r.text
        return r.json()["result"]

    def issue(self, **body: Any) -> dict:
        return self.req("POST", f"/spaces/{self.space}/issues", json={"title": "T", "allow_duplicate": True, **body})

    def wake(self, issue_id: str, user: dict | None = None, **body: Any) -> dict:
        return self.req("POST", f"/issues/{issue_id}/wakeups", user,
                        json={"employee_id": self.emp, "instruction": "check it", **body})

    def rule(self, wid: str) -> tm.TeamWakeup:
        with self.h.ctx.session() as s:
            row = s.get(tm.TeamWakeup, wid)
            s.expunge(row)
            return row

    def set_rule(self, wid: str, **fields: Any) -> None:
        with self.h.ctx.session() as s:
            row = s.get(tm.TeamWakeup, wid)
            for k, v in fields.items():
                setattr(row, k, v)

    def runs(self, issue_id: str, **where: Any) -> list[tm.TeamRun]:
        with self.h.ctx.session() as s:
            q = select(tm.TeamRun).where(tm.TeamRun.issue_id == issue_id)
            for k, v in where.items():
                q = q.where(getattr(tm.TeamRun, k) == v)
            rows = list(s.scalars(q.order_by(tm.TeamRun.created_at)))
            s.expunge_all()
            return rows

    def set_run(self, run_id: str, **fields: Any) -> None:
        with self.h.ctx.session() as s:
            run = s.get(tm.TeamRun, run_id)
            for k, v in fields.items():
                setattr(run, k, v)

    def receipts(self, wid: str) -> list[tm.TeamWakeupReceipt]:
        with self.h.ctx.session() as s:
            rows = list(s.scalars(select(tm.TeamWakeupReceipt).where(tm.TeamWakeupReceipt.wakeup_id == wid,
                                                                     tm.TeamWakeupReceipt.processed_at.is_(None))))
            s.expunge_all()
            return rows

    def activities(self, issue_id: str, action: str) -> list[dict]:
        with self.h.ctx.session() as s:
            return [a.details_json for a in s.scalars(select(tm.TeamActivity).where(
                tm.TeamActivity.issue_id == issue_id, tm.TeamActivity.action == action))]

    def tick(self) -> None:
        self.svc.tick()

    def comment(self, issue_id: str, content: str = "hi", user: dict | None = None) -> dict:
        return self.req("POST", f"/issues/{issue_id}/comments", user, json={"content": content})

    def run_token(self, issue_id: str, *, context: dict | None = None, employee: str | None = None,
                  originator: str | None = None) -> tuple[str, str]:
        run_id, token = f"trn_{uuid.uuid4().hex}", new_token("trt")
        ctx = context or {}
        with self.h.ctx.session() as s:
            s.add(tm.TeamRun(id=run_id, space_id=self.space, employee_id=employee or self.emp, kind="issue",
                             issue_id=issue_id, status="running", trigger_source="assign",
                             coalesced_comment_ids_json=[], delivered_comment_ids_json=[], context_json=ctx,
                             comment_thread_id=ctx.get("wakeup_id", ""), issue_snapshot_json={}, engine="claude",
                             originator_user_id=originator or self.alice["id"], started_at=iso(), created_at=iso()))
            s.add(tm.TeamRunToken(token_hash=sha256_hex(token), run_id=run_id, employee_id=employee or self.emp,
                                  space_id=self.space, expires_at=iso_after(3600), created_at=iso()))
        return token, run_id

    def tool(self, token: str, name: str, args: dict) -> Any:
        return self.h.client.post("/team/node/v1/tool", json={"token": token, "name": name, "args": args},
                                  headers=self.h.default_node["headers"])

    def past(self, wid: str, field: str = "next_fire_at") -> None:
        self.set_rule(wid, **{field: iso(now_dt() - timedelta(seconds=5))})


def test_validation_rules() -> None:
    e = Env()
    i = e.issue()["id"]
    bad = [
        {"kind": "at", "after_seconds": 60, "expires_in_seconds": 600},
        {"kind": "every", "interval_seconds": 30},
        {"kind": "cron", "cron_expression": "61 * * * *"},
        {"kind": "event", "event_types": ["issue.created"]},
        {"kind": "event", "event_types": ["nope"]},
        {"kind": "event", "event_types": ["task.completed"], "filter_actor_type": "member",
         "filter_actor_id": e.bob["id"]},
        {"kind": "event", "event_types": ["comment.created"], "after_seconds": 5},
        {"kind": "event", "event_types": ["comment.created"], "max_fires": 3},
        {"kind": "event", "condition": {"type": "children_done", "each_stage": True}},
        {"kind": "event", "event_types": ["comment.created"], "on_timeout": "wake"},
        {"kind": "every", "interval_seconds": 3600, "expires_in_seconds": 600, "on_timeout": "wake"},
        {"kind": "at", "after_seconds": 60, "instruction": ""},
    ]
    for body in bad:
        r = e.call("POST", f"/issues/{i}/wakeups", json={"employee_id": e.emp, "instruction": "x", **body})
        assert r.status_code == 400, (body, r.text)
    # 私有员工：登记的人调不动 → 403；不是成员看不到任务 → 404
    private = e.employee(access="private")
    r = e.call("POST", f"/issues/{i}/wakeups", e.bob, json={"employee_id": private, "instruction": "x",
                                                             "kind": "at", "after_seconds": 60})
    assert r.status_code == 403
    outsider = e.h.add_user("mallory")
    assert e.call("GET", f"/issues/{i}/wakeups", outsider).status_code == 404
    w = e.wake(i, kind="event", event_types=["comment.created"], mode="continuous")
    assert (w["mode"], w["max_fires"], w["enabled"], w["source"]) == ("continuous", 20, True, "member")
    # 容量：每任务最多 32 条启用中的规则
    for _ in range(31):
        e.wake(i, kind="at", after_seconds=600)
    r = e.call("POST", f"/issues/{i}/wakeups", json={"employee_id": e.emp, "instruction": "x", "kind": "at",
                                                      "after_seconds": 60})
    assert r.status_code == 400 and r.json()["code"] == "wakeup_capacity_exceeded"


def test_one_shot_time_must_be_in_the_future() -> None:
    """一次性唤醒的时间必须是将来：过去的时间不建规则（立即触发并停用，还会白烧一次运行）。员工的唤醒工具同一条路径（BEAT-34）。"""
    e = Env()
    i = e.issue()["id"]
    past = (datetime.now(timezone.utc) - timedelta(minutes=5)).isoformat()
    r = e.call("POST", f"/issues/{i}/wakeups", json={"employee_id": e.emp, "instruction": "x", "kind": "at", "at": past})
    assert r.status_code == 400 and "choose a future time" in r.text, r.text
    token, _reg_run = e.run_token(i)
    r = e.tool(token, "issue_wakeup_create", {"issue_id": i, "at": past, "kind": "at", "instruction": "x"})
    assert "choose a future time" in r.text, r.text
    future = (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat()
    assert e.wake(i, kind="at", at=future)["enabled"] is True


def test_int_field_rejects_overflow_and_non_numbers() -> None:
    import pytest

    from awb_cp.team.core import TeamError
    from awb_cp.team.wakeups import _int

    assert _int({"n": "60"}, "n") == 60 and _int({}, "n") == 0
    for bad in (float("inf"), float("nan"), "x", [1], True):
        with pytest.raises(TeamError):
            _int({"n": bad}, "n")


def test_cron_next() -> None:
    after = now_dt().replace(year=2026, month=10, day=24, hour=10, minute=0, second=0, microsecond=0)  # 周六
    assert cron_next("0 9 * * 1-5", "Asia/Shanghai", after).isoformat() == "2026-10-26T01:00:00+00:00"
    assert cron_next("*/15 * * * *", "UTC", after).isoformat() == "2026-10-24T10:15:00+00:00"
    assert cron_next("0 0 1,15 * 0", "UTC", after).isoformat() == "2026-10-25T00:00:00+00:00"  # 日、周任一满足


def test_at_wakeup_fires_an_ordinary_run_once() -> None:
    e = Env()
    i = e.issue()["id"]
    w = e.wake(i, kind="at", after_seconds=600)
    e.tick()
    assert e.runs(i) == []
    e.past(w["id"])
    e.tick()
    (run,) = e.runs(i)
    assert (run.trigger_source, run.originator_user_id, run.comment_thread_id) == ("wakeup", e.alice["id"], w["id"])
    assert run.context_json["wakeup_id"] == w["id"] and run.context_json["wakeup_revision"] == 1
    assert run.handoff_note.startswith(f"Wakeup {w['id']} triggered. Instruction:\ncheck it\nTrigger facts")
    assert "time.due" in run.handoff_note
    rule = e.rule(w["id"])
    assert (rule.enabled, rule.disabled_at, rule.last_run_id, rule.fire_count) == (False, None, run.id, 1)
    assert e.activities(i, "wakeup_triggered")[0]["run_id"] == run.id
    e.tick()
    assert len(e.runs(i)) == 1
    # 已触发的一次性：重新打开要带 rearm 且给未来时间；上次运行还没结束 → 409
    r = e.call("POST", f"/issues/{i}/wakeups/{w['id']}/enable", json={"revision": 1})
    assert r.status_code == 400
    r = e.call("POST", f"/issues/{i}/wakeups/{w['id']}/enable", json={"revision": 1, "rearm": True,
                                                                       "at": iso_after(600)})
    assert r.status_code == 409
    e.set_run(run.id, status="completed")
    again = e.req("POST", f"/issues/{i}/wakeups/{w['id']}/enable", json={"revision": 1, "rearm": True,
                                                                          "at": iso_after(600)})
    assert (again["enabled"], again["revision"], again["last_run_id"]) == (True, 2, None)


def test_every_rule_checkin_skips_fallback_comment() -> None:
    e = Env()
    i = e.issue()["id"]
    w = e.wake(i, kind="every", interval_seconds=3600)
    e.past(w["id"])
    e.tick()
    (run,) = e.runs(i)
    assert "This is a scheduled check" in run.handoff_note and "issue_wakeup_checkin" in run.handoff_note
    assert e.rule(w["id"]).enabled and e.activities(i, "wakeup_triggered") == []  # 定期检查只显示成运行
    # 只有这条规则自己起的运行能打卡
    other, _ = e.run_token(i)
    assert e.tool(other, "issue_wakeup_checkin", {"issue_id": i, "wakeup_id": w["id"], "note": "x"}).status_code == 403
    token, run_id = e.run_token(i, context={"wakeup_id": w["id"]})
    r = e.tool(token, "issue_wakeup_checkin", {"issue_id": "ACM-1", "wakeup_id": w["id"], "note": "CI still running"})
    assert r.status_code == 200, r.text
    assert e.rule(w["id"]).last_checkin_note == "CI still running"
    with e.h.ctx.session() as s:
        run2 = s.get(tm.TeamRun, run_id)
        run2.node_id = e.h.default_node["id"]
    e.h.ctx.services["runs"].report_complete(e.h.default_node["id"], run_id, {"output": "nothing new"})
    with e.h.ctx.session() as s:
        assert s.scalar(select(tm.TeamComment.id).where(tm.TeamComment.issue_id == i)) is None
    runs = e.req("GET", f"/issues/{i}/wakeups/{w['id']}/runs")
    assert {r["id"]: r["checkin_note"] for r in runs}[run_id] == "CI still running"


def test_comment_event_with_member_filter_and_coalescing() -> None:
    e = Env()
    i = e.issue()["id"]
    w = e.wake(i, event_types=["comment.created"], filter_actor_type="member", filter_actor_id=e.bob["id"])
    e.comment(i, "carol here", e.carol)
    assert e.receipts(w["id"]) == []
    e.comment(i, "one", e.bob)
    e.comment(i, "two", e.bob)
    (rec,) = e.receipts(w["id"])
    assert rec.coalesced_count == 2 and rec.payload_json["actor_id"] == e.bob["id"]
    e.tick()
    (run,) = e.runs(i, trigger_source="wakeup")
    assert "comment.created" in run.handoff_note and "Some trigger details were omitted" in run.handoff_note
    rule = e.rule(w["id"])
    assert (rule.enabled, rule.last_run_id) == (False, run.id)
    e.comment(i, "three", e.bob)
    assert e.receipts(w["id"]) == []


def test_self_events_are_skipped_or_acknowledged() -> None:
    e = Env()
    i = e.issue()["id"]
    token, reg_run = e.run_token(i)
    created = e.tool(token, "issue_wakeup_create", {"issue_id": i, "event": "comment.created",
                                                     "mode": "continuous", "instruction": "reply"})
    assert created.status_code == 200, created.text
    w = created.json()["result"]
    assert (w["employee_id"], w["created_by"], w["source_run_id"], w["source"]) == (e.emp, e.alice["id"], reg_run,
                                                                                     "employee")
    # 登记它的那次运行发的评论不算
    assert e.tool(token, "issue_comment_add", {"issue_id": i, "content": "registered"}).status_code == 200
    assert e.receipts(w["id"]) == []
    # 数字员工别的运行发的评论：输入全来自它自己 → acknowledged，不起运行
    token2, _ = e.run_token(i)
    e.tool(token2, "issue_comment_add", {"issue_id": i, "content": "me again"})
    assert len(e.receipts(w["id"])) == 1
    e.tick()
    assert e.runs(i, trigger_source="wakeup") == []
    assert e.activities(i, "wakeup_triggered")[0]["outcome"] == "acknowledged"
    # 人的评论照常唤醒
    e.comment(i, "human", e.bob)
    e.tick()
    assert len(e.runs(i, trigger_source="wakeup")) == 1


def test_condition_status_and_children_done() -> None:
    e = Env()
    i = e.issue()["id"]
    w = e.wake(i, condition={"type": "issue_field", "field": "status", "value": "in_review"})
    assert w["event_types"] == ["issue.status_changed"] and w["kind"] == "event"
    e.tick()
    assert e.runs(i) == []
    e.req("PATCH", f"/issues/{i}", json={"status": "in_review"})
    e.tick()
    (run,) = e.runs(i, trigger_source="wakeup")
    assert "condition.met" in run.handoff_note and '"status":"in_review"' in run.handoff_note
    # 子任务全部关闭
    parent = e.issue()["id"]
    kids = [e.issue(parent_id=parent, stage=1)["id"], e.issue(parent_id=parent, stage=2)["id"]]
    cw = e.wake(parent, condition={"type": "children_done", "stage": 1})
    e.tick()
    assert e.runs(parent, trigger_source="wakeup") == []
    e.req("PATCH", f"/issues/{kids[0]}", json={"status": "done"})
    assert any(r.event_type == "children.changed" for r in e.receipts(cw["id"]))
    e.tick()
    assert len(e.runs(parent, trigger_source="wakeup")) == 1
    # 另一个任务的状态
    other = e.issue()["id"]
    ow = e.wake(i, condition={"type": "other_issue", "issue_id": other, "state": "ended"})
    assert ow["condition"]["identifier"].startswith("ACM-")
    e.req("PATCH", f"/issues/{other}", json={"status": "cancelled"})
    e.set_run(run.id, status="completed")
    e.past(ow["id"])
    e.tick()
    assert len(e.runs(i, trigger_source="wakeup")) == 2


def test_deadline_end_and_wake() -> None:
    e = Env()
    i = e.issue()["id"]
    end = e.wake(i, event_types=["comment.created"], expires_in_seconds=600)
    wake = e.wake(i, event_types=["comment.created"], expires_in_seconds=600, on_timeout="wake")
    e.past(end["id"], "expires_at")
    e.past(wake["id"], "expires_at")
    e.tick()
    a, b = e.rule(end["id"]), e.rule(wake["id"])
    assert (a.enabled, bool(a.timed_out_at), a.disabled_at, a.last_run_id) == (False, True, None, None)
    assert (b.enabled, bool(b.timed_out_at)) == (False, True)
    (run,) = e.runs(i, trigger_source="wakeup")
    assert run.id == b.last_run_id and "wakeup.timeout" in run.handoff_note
    assert sorted(d["woke"] for d in e.activities(i, "wakeup_timed_out")) == [False, True]


def test_runaway_protection_max_fires_and_rate() -> None:
    e = Env()
    i = e.issue()["id"]
    w = e.wake(i, event_types=["comment.created"], mode="continuous", max_fires=2)
    for n in range(2):
        e.comment(i, f"c{n}", e.bob)
        e.tick()
        for run in e.runs(i, trigger_source="wakeup"):
            e.set_run(run.id, status="completed")
    rule = e.rule(w["id"])
    assert (rule.paused_reason, rule.enabled, rule.fire_count, rule.disabled_at) == ("max_fires", False, 2, None)
    assert e.activities(i, "wakeup_paused")[0]["reason"] == "max_fires"
    # 一小时内已起 12 次 → rate 暂停（立即唤醒不受限）
    j = e.issue()["id"]
    r = e.wake(j, event_types=["comment.created"], mode="continuous")
    with e.h.ctx.session() as s:
        for _ in range(12):
            s.add(tm.TeamRun(id=f"trn_{uuid.uuid4().hex}", space_id=e.space, employee_id=e.emp, kind="issue",
                             issue_id=j, status="completed", trigger_source="wakeup", coalesced_comment_ids_json=[],
                             delivered_comment_ids_json=[], context_json={"wakeup_id": r["id"]},
                             comment_thread_id=r["id"], issue_snapshot_json={}, engine="claude", created_at=iso()))
    e.req("POST", f"/issues/{j}/wakeups/{r['id']}/trigger")
    assert len(e.runs(j, status="queued")) == 1
    e.set_run(e.runs(j, status="queued")[0].id, status="completed")
    e.comment(j, "go", e.bob)
    e.tick()
    rule = e.rule(r["id"])
    assert (rule.paused_reason, rule.enabled, bool(rule.disabled_at)) == ("rate", False, True)
    assert e.runs(j, status="queued") == []
    # 手动重新打开清掉原因
    back = e.req("POST", f"/issues/{j}/wakeups/{r['id']}/enable", json={"revision": rule.revision})
    assert (back["enabled"], back["paused_reason"], back["fire_count"]) == (True, None, 0)


def test_loop_detection_pauses_third_pass() -> None:
    e = Env()
    i = e.issue()["id"]
    w = e.wake(i, event_types=["task.completed"], mode="continuous")
    token, run_id = e.run_token(i, context={"wakeup_id": "other", "wakeup_chain": [w["id"], "x", w["id"]]})
    e.set_run(run_id, status="completed")
    with e.h.ctx.session() as s:
        e.svc.capture(s, s.get(tm.TeamIssue, i), "task.completed", key=f"{run_id}:completed", run_id=run_id,
                      employee_id=e.emp, actor_type="employee", actor_id=e.emp)
    e.tick()
    rule = e.rule(w["id"])
    assert (rule.paused_reason, bool(rule.disabled_at)) == ("loop", True)


def test_closing_issue_disables_rules_and_cancels_unstarted_runs() -> None:
    e = Env()
    i = e.issue()["id"]
    w = e.wake(i, kind="every", interval_seconds=3600)
    e.past(w["id"])
    e.tick()
    (run,) = e.runs(i)
    e.req("PATCH", f"/issues/{i}", json={"status": "done"})
    rule = e.rule(w["id"])
    assert (rule.enabled, bool(rule.disabled_at)) == (False, True)
    assert e.runs(i)[0].status == "cancelled"
    e.req("PATCH", f"/issues/{i}", json={"status": "todo"})
    assert not e.rule(w["id"]).enabled  # 重开不自动恢复
    assert e.call("POST", f"/issues/{i}/wakeups", json={"employee_id": e.emp, "instruction": "x"}).status_code == 400


def test_waiting_run_joins_wakeup_inputs() -> None:
    e = Env()
    i = e.issue(assignee_type="employee", assignee_id=e.emp)["id"]
    (assign,) = e.runs(i)
    w = e.wake(i, kind="at", after_seconds=600)
    e.past(w["id"])
    e.tick()
    assert len(e.runs(i)) == 1 and e.rule(w["id"]).enabled  # 合并：不起第二次，规则还开着
    with e.h.ctx.session() as s:
        built = e.h.ctx.services["prompts"].build(s, s.get(tm.TeamRun, assign.id))
    assert "[WAKEUP — joined this run]" in built["prompt"] and w["id"] in built["prompt"]
    assert [r.run_id for r in e.receipts(w["id"])] == [assign.id]
    e.set_run(assign.id, status="running", started_at=iso())
    e.tick()
    rule = e.rule(w["id"])
    assert (rule.enabled, rule.last_run_id, rule.fire_count) == (False, assign.id, 1)
    assert e.activities(i, "wakeup_triggered")[-1]["outcome"] == "merged"


def test_manage_trigger_instruction_delete_and_permissions() -> None:
    e = Env()
    i = e.issue()["id"]
    w = e.wake(i, event_types=["comment.created"])
    assert e.call("POST", f"/issues/{i}/wakeups/{w['id']}/disable", e.bob).status_code == 403
    r = e.call("PATCH", f"/issues/{i}/wakeups/{w['id']}/instruction",
               json={"instruction": "new", "expected_instruction": "stale", "revision": 1})
    assert r.status_code == 409
    assert e.req("PATCH", f"/issues/{i}/wakeups/{w['id']}/instruction",
                 json={"instruction": "new", "expected_instruction": "check it", "revision": 1})["instruction"] == "new"
    e.req("POST", f"/issues/{i}/wakeups/{w['id']}/trigger")
    (run,) = e.runs(i)
    assert "wakeup.manual" in run.handoff_note and "Instruction:\nnew" in run.handoff_note
    e.req("POST", f"/issues/{i}/wakeups/{w['id']}/disable")
    assert e.call("POST", f"/issues/{i}/wakeups/{w['id']}/trigger").status_code == 400
    # 替换：修订 +1、重新启用、撤回没开始的运行
    replaced = e.req("PUT", f"/issues/{i}/wakeups/{w['id']}", json={"employee_id": e.emp, "instruction": "v2",
                                                                    "kind": "at", "after_seconds": 60})
    assert (replaced["revision"], replaced["enabled"], replaced["kind"]) == (2, True, "at")
    e.req("DELETE", f"/issues/{i}/wakeups/{w['id']}")
    assert e.req("GET", f"/issues/{i}/wakeups") == []
    assert e.call("POST", f"/issues/{i}/wakeups/{w['id']}/checkin", json={"note": "x"}).status_code == 403


def test_space_inventory_scopes() -> None:
    e = Env()
    a, b = e.issue()["id"], e.issue()["id"]
    active = e.wake(a, kind="at", after_seconds=600)
    paused = e.wake(b, event_types=["comment.created"], mode="continuous")
    e.set_rule(paused["id"], enabled=False, paused_reason="rate")
    ended = e.wake(b, event_types=["comment.created"])
    e.req("POST", f"/issues/{b}/wakeups/{ended['id']}/disable")
    out = e.req("GET", f"/spaces/{e.space}/wakeups?scope=active")
    assert out["counts"] == {"active": 1, "paused": 1, "ended": 1}
    assert [r["id"] for r in out["wakeups"]] == [active["id"]] and "instruction" not in out["wakeups"][0]
    assert out["wakeups"][0]["issue_identifier"] == "ACM-1" and out["wakeups"][0]["runs_7d"] == 0
    assert [r["id"] for r in e.req("GET", f"/spaces/{e.space}/wakeups?scope=paused")["wakeups"]] == [paused["id"]]
    assert e.call("GET", f"/spaces/{e.space}/wakeups?scope=bogus").status_code == 400
    # 筛选下拉的数字员工取清单里出现过的，不受其它筛选影响
    assert [x["id"] for x in out["employees"]] == [e.emp]
    none = e.req("GET", f"/spaces/{e.space}/wakeups?scope=active&search=nothing-matches")
    assert none["wakeups"] == [] and [x["id"] for x in none["employees"]] == [e.emp]
    # 搜索也匹配被唤醒的数字员工名
    by_name = e.req("GET", f"/spaces/{e.space}/wakeups?scope=active&search={out['employees'][0]['name']}")
    assert [r["id"] for r in by_name["wakeups"]] == [active["id"]]


def test_system_child_done_override() -> None:
    e = Env()
    parent = e.issue(assignee_type="employee", assignee_id=e.emp, status="in_progress")["id"]
    kid = e.issue(parent_id=parent)["id"]
    got = e.req("GET", f"/issues/{parent}/system-wakeups/child_done")
    assert (got["id"], got["enabled"], got["space_enabled"], got["customized"]) == (None, True, True, False)
    assert got["blocked"] == ""
    # Multica blocked：没有负责人 / 成员负责人 / 在 backlog 时不会起运行
    for body, why in (({"assignee_type": None, "assignee_id": None}, "no_assignee"),
                      ({"assignee_type": "member", "assignee_id": e.bob["id"]}, "member_assignee"),
                      ({"status": "backlog"}, "backlog")):
        other = e.issue(**{"assignee_type": "employee", "assignee_id": e.emp, "status": "in_progress", **body})["id"]
        e.issue(parent_id=other)
        assert e.req("GET", f"/issues/{other}/system-wakeups/child_done")["blocked"] == why
    put = e.req("PUT", f"/issues/{parent}/system-wakeups/child_done", json={"enabled": False, "instruction": "merge"})
    assert (put["enabled"], put["instruction"], put["customized"]) == (False, "merge", True)
    for run in e.runs(parent):
        e.set_run(run.id, status="completed")
    e.req("PATCH", f"/issues/{kid}", json={"status": "done"})
    assert e.runs(parent, trigger_source="child_done") == []  # 本任务关掉了
    e.req("PATCH", f"/issues/{kid}", json={"status": "todo"})
    e.req("PUT", f"/issues/{parent}/system-wakeups/child_done", json={"enabled": True})
    e.req("PATCH", f"/issues/{kid}", json={"status": "done"})
    (run,) = e.runs(parent, trigger_source="child_done")
    assert "Instruction:\nmerge" in run.handoff_note
    # 普通规则接口不能动系统规则
    assert e.call("POST", f"/issues/{parent}/wakeups/{put['id']}/disable").status_code == 403
    assert e.req("GET", f"/issues/{parent}/wakeups") == []


def test_space_child_done_defaults_page() -> None:
    """设置·唤醒页：内置指令原文、进行中的任务里单独改过这条规则的个数（结束的不算）；单条任务的指令最多 4000 字节。"""
    e = Env()
    got = e.req("GET", f"/spaces/{e.space}/system-wakeups/child_done")
    assert got["customized"] == 0 and got["instruction_max_bytes"] == 4000
    assert got["builtin_instruction"].startswith("这条任务的子任务已经结束")
    open_, closed, untouched = (e.issue(status="in_progress")["id"] for _ in range(3))
    for i in (open_, closed, untouched):
        e.issue(parent_id=i)
    e.req("PUT", f"/issues/{open_}/system-wakeups/child_done", json={"instruction": "merge"})
    e.req("PUT", f"/issues/{closed}/system-wakeups/child_done", json={"enabled": False})
    e.req("PUT", f"/issues/{untouched}/system-wakeups/child_done", json={"enabled": True})
    assert e.req("GET", f"/spaces/{e.space}/system-wakeups/child_done")["customized"] == 2
    e.req("PATCH", f"/issues/{closed}", json={"status": "done"})
    assert e.req("GET", f"/spaces/{e.space}/system-wakeups/child_done")["customized"] == 1
    too_long = e.call("PUT", f"/issues/{open_}/system-wakeups/child_done", json={"instruction": "字" * 1334})
    assert too_long.status_code == 400


def test_tools_conditions_and_listing() -> None:
    e = Env()
    i = e.issue()["id"]
    token, _ = e.run_token(i)
    r = e.tool(token, "issue_wakeup_create", {"issue_id": "ACM-1", "until_status": "in_review",
                                              "expires_in": "2h", "on_timeout": "end", "instruction": "review"})
    assert r.status_code == 200, r.text
    w = r.json()["result"]
    assert w["condition"] == {"type": "issue_field", "field": "status", "value": "in_review"}
    assert w["expiry_seconds"] == 7200
    r = e.tool(token, "issue_wakeup_create", {"issue_id": i, "every": "1h", "kind": "every", "instruction": "poll"})
    assert r.json()["result"]["interval_seconds"] == 3600
    assert len(e.tool(token, "issue_wakeup_list", {"issue_id": i}).json()["result"]) == 2
    assert "task.completed" in e.tool(token, "issue_wakeup_events", {}).json()["result"]["event_types"]
    bad = e.tool(token, "issue_wakeup_create", {"issue_id": i, "until_status": "done", "until_pr": "merged",
                                                "instruction": "x"})
    assert bad.status_code == 400
    assert e.tool(token, "issue_wakeup_delete", {"issue_id": i, "wakeup_id": w["id"]}).json()["result"]["deleted"]


def test_resolution_reaction_removed_and_detached_events_are_captured() -> None:
    e = Env()
    i = e.issue()["id"]
    events = ["comment.resolved", "comment.unresolved", "reaction.removed", "attachment.detached"]
    w = e.wake(i, event_types=events, mode="continuous")
    c = e.comment(i, "root", e.bob)
    e.req("POST", f"/comments/{c['id']}/resolve", e.bob)
    e.req("DELETE", f"/comments/{c['id']}/resolve", e.bob)
    e.req("POST", f"/comments/{c['id']}/reactions", e.bob, json={"emoji": "👍"})
    e.req("DELETE", f"/comments/{c['id']}/reactions", e.bob, json={"emoji": "👍"})
    blob = e.h.client.post(f"/team/v1/spaces/{e.space}/blobs", content=b"x",
                           headers={**e.bob["headers"], "X-Filename": "a.txt", "Content-Type": "text/plain"}
                           ).json()["result"]["id"]
    att = e.req("PATCH", f"/issues/{i}", e.bob, json={"attachment_ids": [blob]})["attachments"][0]
    e.req("DELETE", f"/attachments/{att['id']}", e.bob)
    got = {r.event_type: r.payload_json for r in e.receipts(w["id"])}
    assert sorted(got) == sorted(events)
    assert got["comment.resolved"]["comment_id"] == c["id"] and got["comment.resolved"]["actor_id"] == e.bob["id"]
    assert got["reaction.removed"]["emoji"] == "👍"
    assert got["attachment.detached"]["attachment_id"] == att["id"]
    assert set(events) <= set(e.tool(e.run_token(i)[0], "issue_wakeup_events", {}).json()["result"]["event_types"])


def test_metadata_set_and_delete_capture_metadata_changed() -> None:
    """Multica issue_metadata.go：单键写，值没变不算一次改动；事件只带改了哪些键。"""
    e = Env()
    i = e.issue()["id"]
    w = e.wake(i, event_types=["issue.updated", "issue.metadata_changed"], mode="continuous")
    got = e.req("PUT", f"/issues/{i}/metadata/pr_number", e.bob, json={"value": 42})
    assert got["metadata"] == {"pr_number": 42} and got["issue_revision"] == 2
    assert e.req("PUT", f"/issues/{i}/metadata/pr_number", e.bob, json={"value": 42})["issue_revision"] == 2
    got = {r.event_type: r.payload_json for r in e.receipts(w["id"])}
    assert got["issue.metadata_changed"]["changed_keys"] == ["pr_number"]
    assert got["issue.updated"]["changed_fields"] == ["metadata"]
    assert 42 not in got["issue.metadata_changed"].values()  # 不带值
    assert e.req("GET", f"/issues/{i}")["metadata"] == {"pr_number": 42}
    assert e.req("DELETE", f"/issues/{i}/metadata/pr_number", e.bob) == {"metadata": {}, "issue_revision": 3}
    assert e.req("DELETE", f"/issues/{i}/metadata/pr_number", e.bob)["issue_revision"] == 3
    for path, body in ((f"/issues/{i}/metadata/9bad", {"value": 1}), (f"/issues/{i}/metadata/k", {"value": None}),
                       (f"/issues/{i}/metadata/k", {"value": [1]})):
        r = e.call("PUT", path, e.bob, json=body)
        assert r.status_code == 400 and r.json()["code"] == "team_issue_metadata_invalid", r.text
    for n in range(50):
        e.req("PUT", f"/issues/{i}/metadata/k{n}", json={"value": True})
    assert e.call("PUT", f"/issues/{i}/metadata/k50", json={"value": True}).status_code == 400
    # 数字员工经工具写
    i = e.issue()["id"]
    token, _ = e.run_token(e.issue()["id"])
    out = e.tool(token, "issue_metadata_set", {"issue_id": i, "key": "waiting_on", "value": "ci"}).json()["result"]
    assert out["metadata"]["waiting_on"] == "ci"
    out = e.tool(token, "issue_metadata_delete", {"issue_id": i, "key": "waiting_on"}).json()["result"]
    assert "waiting_on" not in e.tool(token, "issue_metadata_list", {"issue_id": i}).json()["result"]["metadata"]
    assert "issue.metadata_changed" in e.tool(token, "issue_wakeup_events", {}).json()["result"]["event_types"]


def test_employee_update_from_registering_run_is_skipped() -> None:
    e = Env()
    i = e.issue()["id"]
    token, _ = e.run_token(i)
    added = e.tool(token, "issue_comment_add", {"issue_id": i, "content": "mine"}).json()["result"]
    w = e.tool(token, "issue_wakeup_create", {"issue_id": i, "event": "comment.updated,comment.resolved",
                                              "instruction": "x"}).json()["result"]
    e.tool(token, "issue_comment_update", {"comment_id": added["id"], "content": "edited"})
    e.tool(token, "issue_comment_resolve", {"comment_id": added["id"]})
    assert e.receipts(w["id"]) == []  # 登记它的那次运行自己的改动（带 run_id）不算
    e.req("DELETE", f"/comments/{added['id']}/resolve", e.bob)
    e.req("POST", f"/comments/{added['id']}/resolve", e.bob)
    assert [r.event_type for r in e.receipts(w["id"])] == ["comment.resolved"]


def test_wakeup_summaries_and_paused() -> None:
    e = Env()
    a, b, done = e.issue()["id"], e.issue()["id"], e.issue()["id"]
    rules = [e.wake(a, kind="at", after_seconds=s) for s in (900, 600, 300)]
    ev = e.wake(a, event_types=["comment.created"])
    e.wake(done, event_types=["comment.created"])
    paused = e.wake(b, event_types=["comment.created"], mode="continuous")
    e.set_rule(paused["id"], enabled=False, paused_reason="loop")
    e.req("PATCH", f"/issues/{done}", json={"status": "done"})
    out = e.req("GET", f"/spaces/{e.space}/wakeup-summaries?issue_ids={a},{b},{done}")
    assert list(out) == [a]
    assert (out[a]["active_count"], out[a]["event_count"]) == (4, 1)
    assert [p["id"] for p in out[a]["previews"]] == [rules[2]["id"], rules[1]["id"], rules[0]["id"]]
    assert "instruction" not in out[a]["previews"][0] and ev["id"] not in [p["id"] for p in out[a]["previews"]]
    assert list(e.req("GET", f"/spaces/{e.space}/wakeup-summaries")) == [a]
    assert e.req("GET", f"/spaces/{e.space}/wakeups/paused") == [
        {"issue_id": b, "id": paused["id"], "employee_id": e.emp, "paused_reason": "loop"}]
    outsider = e.h.add_user("zed")
    assert e.call("GET", f"/spaces/{e.space}/wakeup-summaries", outsider).status_code == 404


def test_tool_reply_says_wakeup_is_not_an_autopilot() -> None:
    e = Env()
    i = e.issue()["id"]
    token, _ = e.run_token(i)
    r = e.tool(token, "issue_wakeup_create", {"issue_id": i, "kind": "cron", "cron": "0 9 1 1 *",
                                              "timezone": "Asia/Shanghai", "instruction": "check deps"})
    assert r.status_code == 200, r.text
    reply = r.json()["result"]["for_reply"]
    assert reply["issue_link"] == f"[ACM-1](mention://issue/{i})"
    assert reply["when"] == "每年 1 月 1 日 09:00（上海）"
    assert reply["text"] == (f"已在任务 [ACM-1](mention://issue/{i}) 上设了唤醒，每年 1 月 1 日 09:00（上海）叫醒 "
                             f"{reply['employee']}；这不是自动化，不会出现在自动化列表里。")
    every = e.tool(token, "issue_wakeup_create", {"issue_id": i, "every": "1h", "kind": "every", "instruction": "poll"})
    assert every.json()["result"]["for_reply"]["when"] == "每小时"
    cond = e.tool(token, "issue_wakeup_create", {"issue_id": i, "until_status": "in_review", "instruction": "review"})
    assert cond.json()["result"]["for_reply"]["when"] == "条件满足时"


def test_squad_leader_wakeup_run_carries_leader_identity() -> None:
    """任务负责人是小队、唤醒的数字员工是小队 leader、小队未归档 → 运行带 is_leader / squad_id（照 issues.py 口径）。"""
    e = Env()
    other = e.employee()
    sq = e.req("POST", f"/spaces/{e.space}/squads", json={"name": "Delivery", "leader_id": e.emp})["id"]
    i = e.issue(assignee_type="squad", assignee_id=sq)["id"]
    for r in e.runs(i):  # 分配给小队时已排了一次 leader 的运行，这里先结束它，避免唤醒并进它里面
        e.set_run(r.id, status="completed")
    lead = e.wake(i, kind="at", after_seconds=600)
    follower = e.wake(i, kind="at", after_seconds=600, employee_id=other)
    e.past(lead["id"])
    e.past(follower["id"])
    e.tick()
    by_emp = {r.employee_id: r for r in e.runs(i, trigger_source="wakeup")}
    assert (by_emp[e.emp].is_leader, by_emp[e.emp].squad_id) == (True, sq)
    assert (by_emp[other].is_leader, by_emp[other].squad_id) == (False, None)
    # 小队归档后，leader 的唤醒运行不再带 leader 身份
    for r in e.runs(i):
        e.set_run(r.id, status="completed")
    with e.h.ctx.session() as s:
        s.get(tm.TeamSquad, sq).archived_at = iso()
    again = e.wake(i, kind="at", after_seconds=600)
    e.past(again["id"])
    e.tick()
    (run,) = [r for r in e.runs(i, trigger_source="wakeup") if r.comment_thread_id == again["id"]]
    assert (run.is_leader, run.squad_id) == (False, None)


def test_other_issue_blocked_condition_matches_only_blocked() -> None:
    """唤醒条件 other_issue 的 state=blocked：只认 blocked，不认 in_review（照 Multica #9553）。"""
    e = Env()
    project = e.req("POST", f"/spaces/{e.space}/projects", json={"title": "Release"})
    i, other = e.issue()["id"], e.issue(project_id=project["id"])["id"]
    w = e.wake(i, condition={"type": "other_issue", "issue_id": other, "state": "blocked"})
    assert w["condition"]["state"] == "blocked"
    assert e.call("POST", f"/issues/{i}/wakeups", json={"employee_id": e.emp, "instruction": "x", "condition": {
        "type": "other_issue", "issue_id": other, "state": "in_progress"}}).status_code == 400
    e.req("PATCH", f"/issues/{other}", json={"status": "in_review"})
    e.tick()
    assert e.runs(i, trigger_source="wakeup") == []
    e.req("PATCH", f"/issues/{other}", json={"status": "blocked"})
    e.tick()
    (run,) = e.runs(i, trigger_source="wakeup")
    assert '"status":"blocked"' in run.handoff_note
    assert run.context_json["access_project_ids"] == [project["id"]]


def test_other_issue_wakeup_checks_watched_project_on_save_read_and_dispatch() -> None:
    e = Env()
    project = e.req("POST", f"/spaces/{e.space}/projects", json={"title": "Release", "visibility": "private"})
    issue_id, watched_id = e.issue()["id"], e.issue(project_id=project["id"])["id"]
    path = f"/issues/{issue_id}/wakeups"
    project_members = f"/projects/{project['id']}/members"
    condition = {"type": "other_issue", "issue_id": watched_id, "state": "done"}
    denied = e.call("POST", path, e.bob, json={"employee_id": e.emp, "instruction": "check release", "condition": condition})
    assert denied.status_code == 400 and denied.json()["error"] == "invalid condition: unknown issue"

    e.req("POST", project_members, json={"user_ids": [e.bob["id"]]})
    wakeup = e.wake(issue_id, e.bob, condition=condition)
    assert e.req("GET", path, e.bob) == [wakeup]
    assert e.req("GET", path, e.carol) == []
    assert e.req("GET", f"/spaces/{e.space}/wakeups", e.carol)["wakeups"] == []
    assert e.req("GET", f"/spaces/{e.space}/wakeup-summaries?issue_ids={issue_id}", e.carol) == {}
    assert e.h.events_for(e.carol, "wakeup:") == []

    e.req("DELETE", project_members + "/" + e.alice["id"])
    token, _ = e.run_token(e.issue()["id"], originator=e.bob["id"])
    listing = e.tool(token, "issue_wakeup_list", {"issue_id": issue_id})
    assert listing.status_code == 200 and listing.json()["result"] == []
    e.req("PATCH", f"/issues/{watched_id}", e.bob, json={"status": "done"})
    e.tick()
    assert e.runs(issue_id, trigger_source="wakeup") == []
    assert not e.req("GET", path, e.bob)[0]["enabled"]


def test_newly_met_counts_linked_pr_keys() -> None:
    """照 Multica #9406：普通条件指纹变了才算新的；linked-PR 条件按 key 出现次数算，一个 PR 离开满足集合不算新的，
    同编号不同仓库的 PR（merged 键只有编号）第二个满足时仍算新的。"""
    from awb_cp.team.wakeups import _newly_met

    assert _newly_met("", "status:done") and not _newly_met("status:done", "status:done")
    assert _newly_met("", "pr:5") and not _newly_met("pr:5", "pr:5")
    assert _newly_met("pr:5", "pr:5,5")  # 另一个仓库的同号 PR 也满足
    assert not _newly_met("pr:5,5", "pr:5")  # 其中一个离开了
    assert _newly_met("pr:tpr_a@h:conflicting", "pr:tpr_a@h:conflicting,tpr_b@h:conflicting")
    assert not _newly_met("pr:tpr_a@h:conflicting,tpr_b@h:conflicting", "pr:tpr_b@h:conflicting")


def test_until_pr_conflicts_tool_maps_to_condition() -> None:
    e = Env()
    i = e.issue()["id"]
    token, _ = e.run_token(i)
    r = e.tool(token, "issue_wakeup_create", {"issue_id": i, "until_pr": "conflicts", "instruction": "fix conflicts"})
    assert r.status_code == 200, r.text
    assert r.json()["result"]["condition"] == {"type": "pull_request", "event": "conflicts"}
    assert e.tool(token, "issue_wakeup_create", {"issue_id": i, "until_pr": "stale", "instruction": "x"}).status_code == 400



def test_condition_check_clears_stale_error_keeps_disabled_note() -> None:
    """照 Multica #9069：条件检查跑通就清掉上一次的错误（tick 异常、起运行失败、旧的条件诊断）；「规则已停用」仍有效，保留；
    调度失败写的错误在检查给出诊断时不被覆盖。"""
    from awb_cp.team.wakeups import CONDITION_PREFIX, DISABLED_ERROR, WakeupService

    def rule(last_error: str | None) -> tm.TeamWakeup:
        return tm.TeamWakeup(last_error=last_error)

    for stale in ("Wakeup could not start a run: busy", "database is locked", CONDITION_PREFIX + "PR not linked"):
        w = rule(stale)
        WakeupService._diagnose(w, None)
        assert w.last_error is None, stale
    w = rule(DISABLED_ERROR)
    WakeupService._diagnose(w, None)
    assert w.last_error == DISABLED_ERROR
    w = rule("Wakeup could not start a run: busy")
    WakeupService._diagnose(w, "PR not linked")
    assert w.last_error == "Wakeup could not start a run: busy"
    w = rule(CONDITION_PREFIX + "old")
    WakeupService._diagnose(w, "new")
    assert w.last_error == CONDITION_PREFIX + "new"
    w = rule(None)
    WakeupService._diagnose(w, None)
    assert w.last_error is None


def test_run_status_capture_never_autoflushes_the_dirty_run() -> None:
    """运行状态变了（完成）时，捕获事件不能先把这条脏的 run 行 flush 进库：那条 UPDATE 会和节点轮询事务死锁。
    命中规则时要照常写回执。"""
    from sqlalchemy import event

    from awb_cp.team.core import new_id

    e = Env()
    issue_id = e.issue()["id"]
    e.wake(issue_id, event_types=["task.completed"])
    with e.h.ctx.session() as s:
        issue = s.get(tm.TeamIssue, issue_id)
        run_id = new_id("run")
        run = tm.TeamRun(id=run_id, space_id=issue.space_id, employee_id=e.emp, issue_id=issue_id,
                         status="running", engine="claude", model="m", created_at=iso())
        s.add(run)
        s.flush()
        run.status = "completed"  # _set_status 之后、bus 处理之前：这一行是脏的
        statements: list[str] = []

        def record(conn: Any, cursor: Any, statement: str, *args: Any) -> None:
            statements.append(statement)

        bind = s.get_bind()
        event.listen(bind, "before_cursor_execute", record)
        try:
            e.svc.on_run_status_changed(s, run, "running")
        finally:
            event.remove(bind, "before_cursor_execute", record)
        assert not [q for q in statements if q.lstrip().upper().startswith("UPDATE")], statements
        s.commit()
    with e.h.ctx.session() as s:
        receipts = list(s.scalars(select(tm.TeamWakeupReceipt).where(tm.TeamWakeupReceipt.event_type == "task.completed")))
        assert len(receipts) == 1
        assert receipts[0].payload_json["source_run_id"] == run_id


def test_manual_trigger_on_a_condition_rule_starts_a_run() -> None:
    """条件规则（字段变为某值）的「立即唤醒」也起一次运行，和定时规则一样；条件已经触发过一次后再点也一样。"""
    e = Env()
    i = e.issue()["id"]
    w = e.wake(i, condition={"type": "issue_field", "field": "status", "value": "in_review"}, mode="continuous")
    e.req("POST", f"/issues/{i}/wakeups/{w['id']}/trigger")
    e.tick()
    (first,) = e.runs(i, trigger_source="wakeup")
    assert "wakeup.manual" in first.handoff_note
    e.set_run(first.id, status="completed")
    e.req("PATCH", f"/issues/{i}", json={"status": "in_review"})
    e.tick()
    met = [r for r in e.runs(i, trigger_source="wakeup") if r.id != first.id]
    assert len(met) == 1 and "condition.met" in met[0].handoff_note
    e.set_run(met[0].id, status="completed")
    e.req("POST", f"/issues/{i}/wakeups/{w['id']}/trigger")
    e.tick()
    assert len(e.runs(i, trigger_source="wakeup")) == 3


def test_manual_trigger_on_a_fired_one_time_rule_is_refused() -> None:
    """只触发一次的规则触发过之后（不管是条件满足还是手动），再点「立即唤醒」回 400，不再回 200 却不起运行。"""
    e = Env()
    i = e.issue()["id"]
    w = e.wake(i, condition={"type": "issue_field", "field": "status", "value": "in_review"})
    e.req("PATCH", f"/issues/{i}", json={"status": "in_review"})
    e.tick()
    assert len(e.runs(i, trigger_source="wakeup")) == 1
    r = e.call("POST", f"/issues/{i}/wakeups/{w['id']}/trigger")
    assert r.status_code == 400 and "already fired" in r.text
    e.tick()
    assert len(e.runs(i, trigger_source="wakeup")) == 1


def test_once_rule_survives_its_employee_event_and_waits_for_a_member() -> None:
    e = Env()
    issue_id = e.issue()["id"]
    source, _ = e.run_token(issue_id)
    rule = e.tool(source, "issue_wakeup_create", {"issue_id": issue_id, "event": "comment.created",
                                                  "mode": "once", "instruction": "reply to next external event"})
    assert rule.status_code == 200
    rule_id = rule.json()["result"]["id"]
    same_employee, _ = e.run_token(issue_id)
    assert e.tool(same_employee, "issue_comment_add", {"issue_id": issue_id, "content": "from myself"}).status_code == 200
    e.tick()
    assert e.rule(rule_id).enabled and not e.runs(issue_id, trigger_source="wakeup")
    e.comment(issue_id, "from a member", e.bob)
    e.tick()
    assert not e.rule(rule_id).enabled and len(e.runs(issue_id, trigger_source="wakeup")) == 1
