"""目标（ADR-0032、ADR-0036）控制面：接口、五段、暂停、账本、数字员工目标工具、任务挂目标。闭环和评估见
test_team_goal_engine.py。"""

from __future__ import annotations

import uuid
from datetime import date, timedelta
from typing import Any

from awb_cp.team import models as tm
from awb_cp.team.core import iso, iso_after, new_token, sha256_hex
from awb_cp.team.goals import enforce_after_run, goal_usage, tokens_used
from team_harness import TeamHarness


class Env:
    def __init__(self) -> None:
        self.h = h = TeamHarness()
        self.engine = h.ctx.services["goal_engine"]
        self.events: list[tuple[str, dict]] = []
        for name in ("goal.created", "goal.updated", "goal.commented"):
            h.ctx.bus.on(name, lambda session, _n=name, **kw: self.events.append((_n, kw)))
        self.alice, self.bob, self.carol = h.add_user("alice"), h.add_user("bob"), h.add_user("carol")
        self.space = self.post("/spaces", {"name": "Acme", "slug": "acme", "issue_prefix": "ACM"})["id"]
        for user, role in ((self.bob, "member"), (self.carol, "admin")):
            self.post(f"/spaces/{self.space}/members", {"user_id": user["id"], "role": role})
        self.emp = self.employee("Eve")
        self.emp2 = self.employee("Finn")

    def req(self, method: str, path: str, body: Any = None, user: dict | None = None) -> Any:
        return self.h.client.request(method, f"/team/v1{path}", json=body,
                                     headers=(user or self.alice)["headers"])

    def post(self, path: str, body: Any = None, user: dict | None = None) -> Any:
        r = self.req("POST", path, body, user)
        assert r.status_code == 200, r.text
        return r.json()["result"]

    def employee(self, name: str, *, access: str = "space", owner: dict | None = None, engine: str = "claude") -> str:
        ai = self.h.store.create_user(username=f"emp_{uuid.uuid4().hex[:8]}", password="x", kind="ai")
        self.h.store.assign_user(ai["id"], self.h.default_node["id"])
        with self.h.ctx.session() as s:
            s.add(tm.TeamEmployee(model="m", user_id=ai["id"], space_id=self.space, owner_id=(owner or self.alice)["id"],
                                  name=name, engine=engine, access=access, access_members_json=[],
                                  starters_json=[], custom_env_json={}, mcp_config_json={},
                                  created_at=iso(), updated_at=iso()))
        return ai["id"]

    def project(self, *, git_url: str = "https://gitlab.example.com/acme/app.git", source: str = "git") -> str:
        pid = f"tprj_{uuid.uuid4().hex}"
        with self.h.ctx.session() as s:
            s.add(tm.TeamProject(id=pid, space_id=self.space, title="App", created_by=self.alice["id"],
                                 created_at=iso(), updated_at=iso()))
            s.add(tm.TeamProjectResource(id=f"tprs_{uuid.uuid4().hex}", project_id=pid, space_id=self.space,
                                         kind="awb", ref_json={"source": source, "git_url": git_url}
                                         if source == "git" else {"source": source},
                                         created_by=self.alice["id"], created_at=iso()))
        return pid

    def goal(self, user: dict | None = None, **body: Any) -> dict:
        payload = {"title": "Ship A", "owner_type": "employee", "owner_id": self.emp, "token_budget": 100000,
                   "done_when": "pytest exits 0", **body}
        return self.post(f"/spaces/{self.space}/goals", payload, user)

    def detail(self, goal_id: str) -> dict:
        return self.req("GET", f"/goals/{goal_id}").json()["result"]

    def token(self, *, employee: str | None = None, goal_id: str | None = None, kind: str = "issue",
              issue_id: str | None = None, context: dict | None = None) -> tuple[str, str]:
        run_id, token = f"trun_{uuid.uuid4().hex}", new_token("trt")
        with self.h.ctx.session() as s:
            s.add(tm.TeamRun(id=run_id, space_id=self.space, employee_id=employee or self.emp, kind=kind,
                             issue_id=issue_id, goal_id=goal_id, status="running", trigger_source="assign",
                             coalesced_comment_ids_json=[], delivered_comment_ids_json=[], context_json=context or {},
                             issue_snapshot_json={}, engine="claude", originator_user_id=self.alice["id"],
                             created_at=iso()))
            s.add(tm.TeamRunToken(token_hash=sha256_hex(token), run_id=run_id, employee_id=employee or self.emp,
                                  space_id=self.space, expires_at=iso_after(3600), created_at=iso()))
        return token, run_id

    def call(self, token: str, name: str, args: dict | None = None) -> Any:
        return self.h.client.post("/team/node/v1/tool", json={"token": token, "name": name, "args": args or {}},
                                  headers=self.h.default_node["headers"])

    def tool(self, token: str, name: str, args: dict | None = None) -> Any:
        r = self.call(token, name, args)
        assert r.status_code == 200, r.text
        return r.json()["result"]

    def set_goal(self, goal_id: str, **values: Any) -> None:
        with self.h.ctx.session() as s:
            row = s.get(tm.TeamGoal, goal_id)
            for k, v in values.items():
                setattr(row, k, v)

    def get(self, goal_id: str) -> tm.TeamGoal:
        with self.h.ctx.session() as s:
            row = s.get(tm.TeamGoal, goal_id)
            s.expunge(row)
            return row

    def inbox(self, user: dict) -> list[tuple[str, str]]:
        with self.h.ctx.session() as s:
            return [(r.type, r.severity) for r in s.query(tm.TeamInboxItem).filter_by(recipient_id=user["id"])
                    .order_by(tm.TeamInboxItem.created_at).all()]


# ---------------------------------------------------------------------------
# 新建、视图、权限
# ---------------------------------------------------------------------------


def test_goal_starts_running_with_its_five_sections() -> None:
    e = Env()
    g = e.goal(description="the A module", scope="src/a/**", constraints="no new deps\nno migration scripts",
               done_when="pytest tests/a exits 0", stop_if="the API has to change", due_date="2026-12-31")
    assert g["status"] == "running" and g["proposer_name"] == "Alice"
    assert (g["owner_type"], g["owner_id"], g["owner_name"]) == ("employee", e.emp, "Eve")
    assert (g["scope"], g["constraints"], g["done_when"], g["stop_if"]) == (
        "src/a/**", "no new deps\nno migration scripts", "pytest tests/a exits 0", "the API has to change")
    assert "stall_threshold" not in g
    assert g["token_budget"] == 100000 and g["evaluation"] is None
    assert g["evaluated"] is None
    for key in ("iterations", "ledger", "wait", "usage", "issues", "updates", "merge_requests"):
        assert key in g, key
    assert not {"checks", "verifier", "verified_at", "verifier_confirmed_at", "parent_id", "protected_paths",
                "merge_policy", "auto_achieve"} & set(g)
    assert g["ledger"] == {"milestones": [], "attempts": [], "facts": []}
    assert g["wait"]["kind"] == "starting" and g["pending_reasons"] == ["created"]
    assert g["usage"]["budget"] == {"goal_id": g["id"], "limit": 100000, "used": 0}
    outsider = e.h.add_user("mallory")
    assert e.req("GET", f"/goals/{g['id']}", user=outsider).status_code == 404
    assert e.req("GET", f"/spaces/{e.space}/goals", user=outsider).status_code == 404
    listed = e.req("GET", f"/spaces/{e.space}/goals?status=running", user=e.bob).json()["result"]
    assert [x["id"] for x in listed] == [g["id"]]


def test_create_validation() -> None:
    e = Env()
    base = {"title": "x", "owner_type": "employee", "owner_id": e.emp, "done_when": "it works"}
    unlimited = e.post(f"/spaces/{e.space}/goals", base)  # 不给额度就是不限
    assert (unlimited["token_budget"], unlimited["usage"]["budget"]) == (None, None)
    for bad in (0, -1, "10", True, 1.5):
        r = e.req("POST", f"/spaces/{e.space}/goals", {**base, "token_budget": bad})
        assert (r.status_code, r.json()["code"]) == (400, "team_goal_budget_invalid"), bad
    r = e.req("POST", f"/spaces/{e.space}/goals", {**base, "token_budget": 10, "checks": []})
    assert (r.status_code, r.json()["code"]) == (400, "team_goal_invalid")  # 没有判据这回事了
    for done in (None, "", "   "):
        r = e.req("POST", f"/spaces/{e.space}/goals", {**base, "token_budget": 10, "done_when": done})
        assert (r.status_code, r.json()["code"]) == (400, "team_goal_done_when_required"), done
    r = e.req("POST", f"/spaces/{e.space}/goals", {**base, "owner_type": "member", "owner_id": e.bob["id"],
                                                   "token_budget": 10})
    assert (r.status_code, r.json()["code"]) == (400, "team_goal_owner_invalid")
    private = e.employee("Priv", access="private")  # alice 私有
    r = e.req("POST", f"/spaces/{e.space}/goals", {**base, "owner_id": private, "token_budget": 10}, e.bob)
    assert (r.status_code, r.json()["code"]) == (403, "team_invoke_forbidden")
    g = e.goal(e.bob)
    assert e.req("PATCH", f"/goals/{g['id']}", {"owner_type": "employee", "owner_id": private}, e.bob).status_code == 403
    assert e.req("PATCH", f"/goals/{g['id']}", {"status": "achieved"}, e.bob).status_code == 400
    assert e.req("PATCH", f"/goals/{g['id']}", {"token_budget": 0}, e.bob).json()["code"] == "team_goal_budget_invalid"
    assert e.req("PATCH", f"/goals/{g['id']}", {"token_budget": None}, e.bob).json()["result"]["token_budget"] is None
    assert e.req("PATCH", f"/goals/{g['id']}", {"done_when": ""}, e.bob).json()["code"] == \
        "team_goal_done_when_required"
    for gone in ({"checks": []}, {"merge_policy": "approve"}, {"protected_paths": ["tests/"]}):
        assert e.req("PATCH", f"/goals/{g['id']}", gone, e.bob).status_code == 400, gone
    for path in (f"/goals/{g['id']}/confirm-verifier", f"/goals/{g['id']}/checks", f"/goals/{g['id']}/run-checks"):
        assert e.req("POST", path).status_code in (404, 405), path


def test_pause_resume_reopen_cancel_and_permissions() -> None:
    e = Env()
    g = e.goal()
    gid = g["id"]
    assert e.req("POST", f"/goals/{gid}/reopen").status_code == 409  # 只有已达成的能重开
    assert e.req("POST", f"/goals/{gid}/achieve").status_code == 404  # 达成只由评估判（ADR-0042）
    assert e.req("POST", f"/goals/{gid}/pause", user=e.bob).status_code == 403
    paused = e.post(f"/goals/{gid}/pause", user=e.carol)
    assert (paused["paused"], paused["pause_reason"]) == (True, "manual")
    assert e.req("POST", f"/goals/{gid}/pause").json()["code"] == "team_goal_already_paused"
    assert ("goal_paused", "action_required") in e.inbox(e.alice)  # 提出人收到，暂停的 carol 自己不收
    assert not any(t == "goal_paused" for t, _ in e.inbox(e.carol))
    assert e.post(f"/goals/{gid}/resume")["paused"] is False
    # 评估判达成后人可以重开
    e.set_goal(gid, status="achieved", achieved_at="2026-11-09T00:00:00Z", evaluation_streak=2, ladder_level=1)
    back = e.post(f"/goals/{gid}/reopen", {"content": "not yet: the demo crashes"})
    assert back["status"] == "running" and back["achieved_at"] is None and back["evaluation_streak"] == 0
    assert "reopened" in e.get(gid).pending_reasons_json and e.get(gid).ladder_level == 0
    assert e.post(f"/goals/{gid}/cancel")["status"] == "cancelled"
    assert e.req("POST", f"/goals/{gid}/cancel").status_code == 409
    assert e.req("POST", f"/goals/{gid}/pause").json()["code"] == "team_goal_status_invalid"
    events = [u["event"] or u["kind"] for u in e.detail(gid)["updates"]]
    assert events == ["paused", "resumed", "reopened", "comment", "cancelled"]


def test_changes_are_noted_on_the_timeline() -> None:
    e = Env()
    g = e.goal()
    e.req("PATCH", f"/goals/{g['id']}", {"constraints": "no new deps", "stop_if": "a schema change",
                                         "token_budget": 5000})
    updates = e.detail(g["id"])["updates"]
    assert (updates[-1]["event"], updates[-1]["content"]) == ("goal_changed", "constraints, stop_if, token_budget")
    assert "goal_changed" in e.get(g["id"]).pending_reasons_json


def test_human_events_reset_the_ladder() -> None:
    e = Env()
    g = e.goal()
    e.set_goal(g["id"], ladder_level=2, no_progress=1, next_iteration_at=iso_after(3600),
               pending_reasons_json=[])
    e.post(f"/goals/{g['id']}/comments", {"content": "try the cache"}, e.bob)
    row = e.get(g["id"])
    assert (row.ladder_level, row.no_progress, row.next_iteration_at) == (0, 0, None)
    assert row.pending_reasons_json == ["comment"]
    e.set_goal(g["id"], ladder_level=2, pending_reasons_json=[])
    with e.h.ctx.session() as s:
        e.engine.mark_event(s, s.get(tm.TeamGoal, g["id"]), "issue_done")  # 不是人发起的：不清阶梯
    assert e.get(g["id"]).ladder_level == 2


# ---------------------------------------------------------------------------
# 暂停与继续
# ---------------------------------------------------------------------------


def finished_run(e: Env, goal_id: str, *, tokens: int = 0, files: list | None = None) -> str:
    run_id = f"trun_{uuid.uuid4().hex}"
    with e.h.ctx.session() as s:
        s.add(tm.TeamRun(id=run_id, space_id=e.space, employee_id=e.emp, kind="issue", goal_id=goal_id,
                         status="completed", trigger_source="assign", coalesced_comment_ids_json=[],
                         delivered_comment_ids_json=[], context_json={}, issue_snapshot_json={}, engine="claude",
                         originator_user_id=e.alice["id"], input_tokens=tokens, changed_files_json=files,
                         created_at=iso(), completed_at=iso()))
    with e.h.ctx.session() as s:
        enforce_after_run(s, e.h.ctx, s.get(tm.TeamRun, run_id))
    return run_id


def test_budget_pause_and_resume() -> None:
    e = Env()
    g = e.goal(token_budget=100)
    finished_run(e, g["id"], tokens=60)
    assert e.detail(g["id"])["paused"] is False
    finished_run(e, g["id"], tokens=50)
    d = e.detail(g["id"])
    assert (d["paused"], d["pause_reason"], d["pause_detail"]) == (True, "budget", {"used": 110, "budget": 100})
    assert d["wait"] == {"kind": "paused", "reason": "budget"}
    assert ("goal_paused", "action_required") in e.inbox(e.alice)
    r = e.req("POST", f"/goals/{g['id']}/resume")
    assert (r.status_code, r.json()["code"]) == (409, "team_goal_budget_exceeded")
    # 调高但还不够：仍暂停
    assert e.req("PATCH", f"/goals/{g['id']}", {"token_budget": 105}).json()["result"]["paused"] is True
    # 调高到够用：自动接着跑，不用再点继续
    assert e.req("PATCH", f"/goals/{g['id']}", {"token_budget": 1000}).json()["result"]["paused"] is False
    assert "resumed" in e.get(g["id"]).pending_reasons_json
    # 调低到已用量以下：立即暂停；改成不限：自动接着跑
    d = e.req("PATCH", f"/goals/{g['id']}", {"token_budget": 50}).json()["result"]
    assert (d["paused"], d["pause_reason"]) == (True, "budget")
    assert e.req("PATCH", f"/goals/{g['id']}", {"token_budget": None}).json()["result"]["paused"] is False
    finished_run(e, g["id"], tokens=10_000)  # 不限额度的目标用多少都不暂停
    assert e.detail(g["id"])["paused"] is False


def test_budget_pauses_when_usage_arrives_after_the_run_finished() -> None:
    """节点的用量在运行结束之后才补报到：补报时再判一次，用完照样暂停；还在跑的运行补报不判（只在运行结束后判）。"""
    e = Env()
    g = e.goal(token_budget=100)
    run_id = finished_run(e, g["id"], tokens=0)
    running = finished_run(e, g["id"], tokens=0)
    with e.h.ctx.session() as s:
        s.get(tm.TeamRun, run_id).node_id = e.h.default_node["id"]
        live = s.get(tm.TeamRun, running)
        live.node_id, live.status = e.h.default_node["id"], "running"
    assert e.detail(g["id"])["paused"] is False

    def charge(rid: str, tokens: int) -> None:
        r = e.h.client.post(f"/team/node/v1/runs/{rid}/payer-quota", headers=e.h.default_node["headers"], json={
            "total": {"input_tokens": tokens, "output_tokens": 0, "cache_read_tokens": 0, "cache_creation_tokens": 0}})
        assert r.status_code == 200, r.text

    charge(running, 500)
    assert e.detail(g["id"])["paused"] is False
    with e.h.ctx.session() as s:
        s.get(tm.TeamRun, running).input_tokens = 0
    charge(run_id, 240)
    d = e.detail(g["id"])
    assert (d["paused"], d["pause_reason"], d["pause_detail"]) == (True, "budget", {"used": 240, "budget": 100})


def test_budget_warning_at_80_percent_once() -> None:
    e = Env()
    g = e.goal(token_budget=100)
    finished_run(e, g["id"], tokens=79)
    assert ("goal_budget_warning", "attention") not in e.inbox(e.alice)
    finished_run(e, g["id"], tokens=1)
    assert ("goal_budget_warning", "attention") in e.inbox(e.alice)
    finished_run(e, g["id"], tokens=5)
    with e.h.ctx.session() as s:
        warns = s.query(tm.TeamInboxItem).filter_by(recipient_id=e.alice["id"], type="goal_budget_warning").all()
        assert len(warns) == 1 and "80%" in warns[0].title
    # 改了额度重新算：调到 105，已用 85 ≥ 84，下一次运行结束再提醒一次
    e.req("PATCH", f"/goals/{g['id']}", {"token_budget": 105})
    finished_run(e, g["id"], tokens=1)
    with e.h.ctx.session() as s:
        assert s.query(tm.TeamInboxItem).filter_by(recipient_id=e.alice["id"], type="goal_budget_warning").count() == 2


def test_goal_usage_reads_runs_once_and_keeps_the_24h_burn() -> None:
    from sqlalchemy import event

    e = Env()
    g = e.goal(token_budget=1000)
    old = finished_run(e, g["id"], tokens=300)
    finished_run(e, g["id"], tokens=40)
    with e.h.ctx.session() as s:
        s.get(tm.TeamRun, old).created_at = iso_after(-3 * 86400)
    with e.h.ctx.session() as s:
        goal = s.get(tm.TeamGoal, g["id"])
        seen: list[str] = []
        engine = s.get_bind()
        listener = lambda *a: seen.append(a[2])  # noqa: E731
        event.listen(engine, "before_cursor_execute", listener)
        try:
            usage = goal_usage(s, goal)
        finally:
            event.remove(engine, "before_cursor_execute", listener)
        assert (usage["total_tokens"], usage["burn_per_day"], usage["budget"]) == \
            (340, 40, {"goal_id": g["id"], "limit": 1000, "used": 340})
        assert usage["projected_exhaust_at"] is not None
        assert sum("team_runs" in sql for sql in seen) == 1
        assert not any("context_json" in sql for sql in seen)
        assert tokens_used(s, goal) == 340


def test_deadline_pause() -> None:
    e = Env()
    g = e.goal(due_date=(date.today() - timedelta(days=2)).isoformat())
    with e.h.ctx.session() as s:
        e.engine.housekeeping(s)
    assert e.detail(g["id"])["pause_reason"] == "deadline"
    assert e.detail(g["id"])["updates"][-1]["details"]["text"] == "pause.deadline"
    assert e.req("POST", f"/goals/{g['id']}/resume").json()["code"] == "team_goal_overdue"
    e.req("PATCH", f"/goals/{g['id']}", {"due_date": (date.today() + timedelta(days=7)).isoformat()})
    assert e.post(f"/goals/{g['id']}/resume")["paused"] is False


def test_done_when_missing_and_installed_pauses_need_the_sections() -> None:
    e = Env()
    g = e.goal()
    e.set_goal(g["id"], done_when="", paused_at=iso(), pause_reason="done_when_missing")
    assert e.req("POST", f"/goals/{g['id']}/resume").json()["code"] == "team_goal_done_when_required"
    e.req("PATCH", f"/goals/{g['id']}", {"done_when": "the report is in docs/"})
    assert e.post(f"/goals/{g['id']}/resume")["paused"] is False


def test_changed_files_do_not_pause_the_goal() -> None:
    """范围和约束交给评估判，平台不按文件拦。"""
    e = Env()
    g = e.goal(scope="src/**", constraints="do not touch tests/")
    finished_run(e, g["id"], files=["tests/test_a.py", "infra/main.tf"])
    assert e.detail(g["id"])["paused"] is False


# ---------------------------------------------------------------------------
# 员工工具
# ---------------------------------------------------------------------------


def test_ledger_update() -> None:
    e = Env()
    g = e.goal()
    token, _ = e.token(goal_id=g["id"], kind="goal")
    out = e.tool(token, "goal_ledger_update", {
        "milestones": [{"title": "A"}, {"title": "B", "status": "doing"}],
        "attempts": [{"title": "cache the login", "result": "failed", "detail": "stale tokens"}],
        "facts": ["CI runs on node 3"]})
    by_kind = {e_["kind"]: e_ for e_ in out["entries"]}
    assert set(by_kind) == {"milestone", "attempt", "fact"}
    assert not {"options", "default", "answer", "answered_by"} & set(by_kind["fact"])
    a = next(x for x in out["entries"] if x["title"] == "A")
    e.tool(token, "goal_ledger_update", {"milestones": [{"id": a["id"], "status": "done"},
                                                         {"title": "A.1", "parent_id": a["id"]}],
                                         "remove_fact_ids": [by_kind["fact"]["id"]]})
    ledger = e.detail(g["id"])["ledger"]
    assert set(ledger) == {"milestones", "attempts", "facts"}  # 没有待定决策（ADR-0041）
    assert [(m["title"], m["status"], m["parent_id"]) for m in ledger["milestones"]] == [
        ("A", "done", None), ("B", "doing", None), ("A.1", "todo", a["id"])]
    assert ledger["facts"] == [] and ledger["attempts"][0]["status"] == "failed"
    assert not [t for t, _ in e.inbox(e.alice) if t == "goal_decision"]
    for bad in ({"attempts": [{"title": "x", "result": "meh"}]}, {"decisions": [{"title": "x", "default": "y"}]},
                {"milestones": [{"id": "tgl_missing", "status": "done"}]}, {"milestones": [{"status": "todo"}]}):
        assert e.call(token, "goal_ledger_update", bad).status_code in (400, 404), bad
    assert e.req("POST", f"/goal-ledger/{a['id']}/answer", {"answer": "x"}).status_code in (404, 405)


def test_question_and_escalate_pause_until_a_human_answers() -> None:
    e = Env()
    g = e.goal()
    token, _ = e.token(goal_id=g["id"], kind="goal")
    out = e.tool(token, "goal_question_ask", {"question": "delete the prod table?"})
    assert out["paused"] is True and e.detail(g["id"])["pause_reason"] == "question"
    e.post(f"/goals/{g['id']}/comments", {"content": "no"})
    assert e.detail(g["id"])["paused"] is False
    out = e.tool(token, "goal_escalate", {"summary": "stuck on flaky CI", "tried": "retries, pinning",
                                          "options": ["drop the test", "fix CI first"], "recommendation": "fix CI"})
    d = e.detail(g["id"])
    assert d["pause_reason"] == "escalated" and d["pause_detail"]["options"] == ["drop the test", "fix CI first"]
    assert d["pause_detail"]["recommendation"] == "fix CI" and "decision_id" not in d["pause_detail"]
    assert [u["event"] for u in d["updates"]][-1] == "escalated"
    assert d["updates"][-1]["details"] == {"text": "pause.escalated", "summary": "stuck on flaky CI"}
    assert d["ledger"] == {"milestones": [], "attempts": [], "facts": []}  # 决策包只在暂停详情里，不进账本
    e.post(f"/goals/{g['id']}/comments", {"content": "fix CI first"})
    d = e.detail(g["id"])
    assert d["paused"] is False and d["updates"][-1]["content"] == "fix CI first"



def test_tools_scope_to_owner_side() -> None:
    e = Env()
    g = e.goal()
    other = e.goal(owner_id=e.emp2)
    token, _ = e.token(goal_id=g["id"], kind="goal")
    listed = e.tool(token, "goal_list", {})["goals"]
    assert [x["id"] for x in listed] == [g["id"]]
    assert e.call(token, "goal_get", {"goal_id": other["id"]}).status_code == 403
    assert e.tool(token, "goal_get", {})["id"] == g["id"]
    # 在目标运行里建的任务自动挂上目标；子任务跟父任务
    issue = e.tool(token, "issue_create", {"title": "write tests"})
    assert issue["goal_id"] == g["id"]
    child = e.tool(token, "issue_create", {"title": "sub", "parent": issue["id"]})
    assert child["goal_id"] == g["id"]
    assert [i["title"] for i in e.detail(g["id"])["issues"]] == ["write tests", "sub"]


def test_delete_goal_cleans_everything() -> None:
    e = Env()
    g = e.goal()
    token, _ = e.token(goal_id=g["id"], kind="goal")
    issue = e.tool(token, "issue_create", {"title": "x"})
    e.tool(token, "goal_ledger_update", {"facts": ["f"]})
    assert e.req("DELETE", f"/goals/{g['id']}").status_code == 200
    assert e.req("GET", f"/goals/{g['id']}").status_code == 404
    assert e.req("GET", f"/issues/{issue['id']}").json()["result"]["goal_id"] is None
    with e.h.ctx.session() as s:
        for model in (tm.TeamGoalLedgerEntry, tm.TeamGoalUpdate, tm.TeamGoalIteration):
            assert s.query(model).filter_by(goal_id=g["id"]).count() == 0, model


def test_startup_backfills_null_goal_sections() -> None:
    """启动补列把 NOT NULL 的段按可空加上：存量目标的段是 NULL，回填成空串，接口不再吐 null（详情页 .trim() 会崩）。
    已经这样补过、留着 NULL 的库，下次启动同样回填。"""
    from sqlalchemy import text

    from team_harness import sqlite_control_store

    store = sqlite_control_store()
    with store._session() as s:
        s.add(tm.TeamGoal(id="tg_old", space_id="s", title="old", owner_type="employee", owner_id="e",
                          proposer_id="u", created_by_id="u", created_at=iso(), updated_at=iso()))
    with store.engine.begin() as conn:
        for col in ("scope", "constraints", "stop_if"):
            conn.execute(text(f"ALTER TABLE team_goals DROP COLUMN {col}"))
    sections = "SELECT scope, constraints, stop_if FROM team_goals WHERE id = 'tg_old'"
    store._add_missing_team_columns()
    with store.engine.connect() as conn:
        assert tuple(conn.execute(text(sections)).one()) == ("", "", "")
    with store.engine.begin() as conn:
        conn.execute(text("UPDATE team_goals SET scope = NULL, stop_if = NULL WHERE id = 'tg_old'"))
    store._add_missing_team_columns()
    with store.engine.connect() as conn:
        assert tuple(conn.execute(text(sections)).one()) == ("", "", "")


def test_goal_runs_match_the_usage_scope() -> None:
    e = Env()
    g = e.goal(token_budget=None)
    own = finished_run(e, g["id"], tokens=10)
    issue = e.post(f"/spaces/{e.space}/issues", {"title": "child", "goal_id": g["id"]})
    other = e.post(f"/spaces/{e.space}/issues", {"title": "unrelated"})
    _, on_issue = e.token(issue_id=issue["id"])
    e.token(issue_id=other["id"])
    r = e.req("GET", f"/goals/{g['id']}/runs")
    assert r.status_code == 200, r.text
    runs = r.json()["result"]
    assert {x["id"] for x in runs} == {own, on_issue}
    assert len(runs) == e.detail(g["id"])["usage"]["run_count"]
    assert runs[0]["employee_name"] == "Eve"
    # 外人和不存在的目标同样 404
    outsider = e.h.add_user("dave")
    assert e.req("GET", f"/goals/{g['id']}/runs", user=outsider).status_code == 404
    # 工具同口径，带 limit
    token, _ = e.token(goal_id=g["id"], kind="goal")
    assert len(e.tool(token, "goal_runs", {"limit": 1})["runs"]) == 1


def test_a_cancelled_goal_is_not_shown_as_paused() -> None:
    """暂停中的目标被取消：详情和列表里都不再算暂停（暂停横幅不该挂在已结束的目标上）。"""
    e = Env()
    gid = e.goal()["id"]
    e.post(f"/goals/{gid}/pause")
    assert e.detail(gid)["paused"] is True
    e.post(f"/goals/{gid}/cancel")
    assert e.detail(gid)["paused"] is False
    listed = e.req("GET", f"/spaces/{e.space}/goals?status=cancelled").json()["result"]
    assert [g["paused"] for g in listed if g["id"] == gid] == [False]


def test_people_hear_about_goal_issues_only_on_the_goal() -> None:
    e = Env()
    g = e.goal()
    token, _ = e.token(goal_id=g["id"], kind="goal")
    a = e.tool(token, "issue_create", {"title": "a"})
    b = e.tool(token, "issue_create", {"title": "b"})
    # 数字员工不把目标下的任务分给人
    r = e.call(token, "issue_update", {"issue_id": a["id"], "assignee": e.bob["id"]})
    assert r.status_code == 400 and r.json()["code"] == "team_goal_issue_member_assignee", r.text
    assert e.call(token, "issue_create", {"title": "c", "assignee": e.bob["id"]}).json()["code"] \
        == "team_goal_issue_member_assignee"
    # 要人做事：通知挂在目标上，一个目标只挂一条没读的
    for issue, ask in ((a, "grant prod access"), (b, "fix the env")):
        e.tool(token, "issue_status", {"issue_id": issue["id"], "status": "blocked", "unblock_owner_type": "member",
                                       "unblock_owner_id": e.bob["id"], "unblock_ask": ask})
    with e.h.ctx.session() as s:
        rows = s.query(tm.TeamInboxItem).filter_by(recipient_id=e.bob["id"], type="unblock_request").all()
        assert [(r.issue_id, r.details_json["goal_id"], r.body) for r in rows] == [(None, g["id"], "grant prod access")]
        assert "Ship A" in rows[0].title
        rows[0].read = True
    # 读过之后又有新的事，再挂一条
    e.tool(token, "issue_status", {"issue_id": a["id"], "status": "blocked", "unblock_owner_type": "member",
                                   "unblock_owner_id": e.bob["id"], "unblock_ask": "approve the budget"})
    assert [t for t, _ in e.inbox(e.bob)].count("unblock_request") == 2
    # 人自己分给人照常
    r = e.req("PATCH", f"/issues/{b['id']}", {"assignee_type": "member", "assignee_id": e.bob["id"]})
    assert r.status_code == 200, r.text


def test_goal_driving_tools_only_for_the_owner_in_a_goal_run() -> None:
    """推进目标的工具只给负责人一方、在挂着这个目标的运行里（ADR-0032）：目标下替它干活的别的员工、
    不挂目标的运行、评估运行都看不到，硬调回 404 UNKNOWN_TOOL。"""
    e = Env()
    g = e.goal()
    driving = {"goal_ledger_update", "goal_question_ask", "goal_escalate", "goal_submit", "goal_stop"}

    def names(token: str) -> set[str]:
        r = e.h.client.post("/team/node/v1/tools/list", json={"token": token, "category": "goal"},
                            headers=e.h.default_node["headers"])
        return {t["name"] for t in r.json()["result"]["tools"]}

    owner, _ = e.token(goal_id=g["id"])
    assert driving <= names(owner)
    worker, _ = e.token(employee=e.emp2, goal_id=g["id"])
    assert not driving & names(worker)
    r = e.call(worker, "goal_submit", {"goal_id": g["id"], "audit": "all done"})
    assert r.status_code == 404 and r.json()["code"] == "UNKNOWN_TOOL"
    plain, _ = e.token()
    assert not driving & names(plain)
    evaluation, _ = e.token(goal_id=g["id"], kind="goal", context={"goal_role": "evaluate"})
    assert not driving & names(evaluation) and "goal_evaluation_report" in names(evaluation)
