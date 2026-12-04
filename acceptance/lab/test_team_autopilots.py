"""Team · 自动化：W-61 ~ W-64、W-101、W-403、W-810、W-811、W-982。只经控制面 /team/v1 和公开 webhook 入口 /team/hooks/autopilots/<token>。

自动化触发出来的运行断言完立刻停掉，不让数字员工在节点上真跑；W-101 等数字员工在对话里真跑完（[双]）。
"""

from __future__ import annotations

import hashlib
import hmac
import json
import re
import time
from datetime import datetime, timezone
from typing import Any
from zoneinfo import ZoneInfo

import pytest

from lab import CP_URL, Cp, Node, acc_name, http
from test_team_chat import new_chat, send, wait_reply
from test_team_employees import add_member, must, new_employee, space_with_employees, team
from test_team_tools import ENGINES, team_space

UNFINISHED = ("deferred", "queued", "dispatched", "running", "waiting_local_directory")


def my_id(node: Node, sid: str) -> str:
    return next(x["user_id"] for x in must(team("GET", f"/spaces/{sid}/members", node), "列成员") if x["role"] == "owner")


def new_autopilot(node: Node, sid: str, emp: str, **body: Any) -> dict[str, Any]:
    return must(team("POST", f"/spaces/{sid}/autopilots", node, {
        "title": acc_name("ap"), "description": "acc：这是验收用例，什么都不用做。", "assignee_type": "employee",
        "assignee_id": emp, "execution_mode": "run_only", **body}), "建自动化")


def ap_runs(node: Node, ap_id: str) -> list[dict[str, Any]]:
    return must(team("GET", f"/autopilots/{ap_id}/runs", node), "列运行历史")


def stop_runs(node: Node, ap_id: str) -> None:
    """停掉这条自动化触发出来的所有运行（仅运行的 run_id、创建任务的任务运行）。"""
    for row in ap_runs(node, ap_id):
        ids = [row["run_id"]] if row.get("run_id") else []
        if row.get("issue_id"):
            ids += [r["id"] for r in must(team("GET", f"/issues/{row['issue_id']}/runs", node), "列任务运行")]
        for run_id in ids:
            run = must(team("GET", f"/runs/{run_id}", node), "读运行")
            if run["status"] in UNFINISHED:
                must(team("POST", f"/runs/{run_id}/cancel", node), "停止运行")


def hook(path: str, body: Any = None, *, raw: bytes | None = None, headers: dict[str, str] | None = None) -> Any:
    data = raw if raw is not None else json.dumps(body).encode()
    return http("POST", f"{CP_URL}{path}", data=data, headers={"Content-Type": "application/json", **(headers or {})})


@pytest.mark.case("W-61")
def test_autopilot_permissions(cp: Cp, me: Node, tmp_account) -> None:
    acct, other_acct = tmp_account(), tmp_account()
    member, other = acct.login(), other_acct.login()
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, acct.user_id)
        add_member(me, sid, other_acct.user_id)
        open_ = new_employee(me, sid, made, access="space")["id"]
        private = new_employee(me, sid, made, access="private")["id"]
        # 照 Multica：保存时不判直接指派的员工，立即运行时按点的人判，调不动就记「已跳过」
        blocked = new_autopilot(member, sid, private)
        run = must(team("POST", f"/autopilots/{blocked['id']}/trigger", member), "立即运行调不动的员工")
        assert (run["status"], run["reason_code"]) == ("skipped", "invocation_not_allowed"), run
        must(team("DELETE", f"/autopilots/{blocked['id']}", member), "删掉调不动员工的自动化")
        ap = new_autopilot(member, sid, open_)
        assert ap["created_by"] == acct.user_id and ap["can_write"] is True
        assert team("PATCH", f"/autopilots/{ap['id']}", other, {"title": "acc-hack"}).status == 403
        assert team("POST", f"/autopilots/{ap['id']}/trigger", other).status == 403
        must(team("POST", f"/autopilots/{ap['id']}/collaborators", member, {"user_id": other_acct.user_id}), "加协作者")
        assert must(team("PATCH", f"/autopilots/{ap['id']}", other, {"title": "acc-renamed"}), "协作者改标题")["title"] \
            == "acc-renamed"
        r = team("POST", f"/autopilots/{ap['id']}/collaborators", other, {"user_id": my_id(me, sid)})
        assert r.status == 403, r.body
        try:
            must(team("POST", f"/autopilots/{ap['id']}/trigger", member), "立即运行")
        finally:
            stop_runs(me, ap["id"])
        must(team("DELETE", f"/autopilots/{ap['id']}", member), "删除自动化")
        assert ap["id"] not in [a["id"] for a in must(team("GET", f"/spaces/{sid}/autopilots", me), "列自动化")]
        assert must(team("GET", f"/autopilots/{ap['id']}", me), "读自动化")["status"] == "archived"
        assert len(ap_runs(me, ap["id"])) == 1


@pytest.mark.case("W-62")
def test_create_issue_mode(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")["id"]
        me_id = my_id(me, sid)
        ap = new_autopilot(me, sid, emp, execution_mode="create_issue", issue_title_template="acc-日报 {{date}}",
                           subscriber_ids=[me_id])
        try:
            run = must(team("POST", f"/autopilots/{ap['id']}/trigger", me), "立即运行")
            assert run["status"] == "issue_created", run
            issue = must(team("GET", f"/issues/{run['issue_id']}", me), "读任务")
            today = datetime.now(timezone.utc).astimezone(ZoneInfo("Asia/Shanghai")).strftime("%Y-%m-%d")
            assert issue["title"] == f"acc-日报 {today}"
            assert issue["description"].startswith(ap["description"]) and "Autopilot run triggered at" in issue["description"]
            assert (issue["status"], issue["assignee_type"], issue["assignee_id"]) == ("todo", "employee", emp)
            subs = must(team("GET", f"/issues/{issue['id']}/subscribers", me), "订阅者")
            assert any(s["user_id"] == me_id for s in subs)
            assert [r["employee_id"] for r in must(team("GET", f"/issues/{issue['id']}/runs", me), "列任务运行")] == [emp]
            again = must(team("POST", f"/autopilots/{ap['id']}/trigger", me), "再次立即运行")
            assert again["status"] == "skipped" and again["failure_reason"].startswith("recent duplicate"), again
        finally:
            stop_runs(me, ap["id"])
        must(team("PATCH", f"/issues/{run['issue_id']}", me, {"status": "done"}), "任务改 done")
        row = next(r for r in ap_runs(me, ap["id"]) if r["id"] == run["id"])
        assert row["status"] == "completed"


@pytest.mark.case("W-63")
def test_webhook_trigger(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")["id"]
        other = new_employee(me, sid, made, access="space")["id"]
        project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj")}), "建项目")["id"]
        ap = new_autopilot(me, sid, emp, execution_mode="create_issue", project_id=project)
        try:
            trig = must(team("POST", f"/autopilots/{ap['id']}/triggers", me, {"kind": "webhook"}), "加 webhook")
            path = trig["webhook_path"]
            assert path.startswith("/team/hooks/autopilots/awt_")
            detail = must(team("GET", f"/autopilots/{ap['id']}", me), "读自动化")["triggers"][0]
            assert "webhook_token" not in detail and detail["webhook_token_hint"] == path[-4:]
            body = {"event": "build.completed", "eventPayload": {"status": "success"}, "assignee_id": other,
                    "description": "acc-hijack", "project_id": None}
            key = acc_name("idem")
            r = hook(path, body, headers={"Idempotency-Key": key})
            assert r.status == 200 and r.body["status"] == "accepted", r.body
            dup = hook(path, body, headers={"Idempotency-Key": key})
            assert dup.body["status"] == "duplicate" and dup.body["delivery_id"] == r.body["delivery_id"]
            row = next(x for x in ap_runs(me, ap["id"]) if x["id"] == r.body["run_id"])
            issue = must(team("GET", f"/issues/{row['issue_id']}", me), "读任务")
            assert (issue["assignee_id"], issue["project_id"]) == (emp, project)
            assert issue["description"].startswith(ap["description"])
            assert issue["description"].endswith('Webhook event: build.completed\n\nWebhook payload:\n```json\n'
                                                 '{\n  "status": "success"\n}\n```')
            secret = "acc-signing-secret-0001"
            must(team("PUT", f"/autopilots/{ap['id']}/triggers/{trig['id']}/signing-secret", me,
                      {"signing_secret": secret}), "设签名密钥")
            raw = json.dumps({"event": "ping", "eventPayload": {"n": 1}}).encode()
            unsigned = hook(path, raw=raw)
            assert unsigned.status == 401 and unsigned.body["status"] == "rejected"
            sig = "sha256=" + hmac.new(secret.encode(), raw, hashlib.sha256).hexdigest()
            signed = hook(path, raw=raw, headers={"X-Hub-Signature-256": sig}).body
            # 签名通过即可；60 秒内同标题的任务会按 Multica 的近期去重记成 skipped
            assert signed["status"] == "accepted" or (
                signed["status"] == "skipped" and "recent duplicate" in signed.get("reason", "")), signed
            must(team("PUT", f"/autopilots/{ap['id']}/triggers/{trig['id']}/signing-secret", me,
                      {"signing_secret": ""}), "清签名密钥")
            must(team("PATCH", f"/autopilots/{ap['id']}/triggers/{trig['id']}", me,
                      {"event_filters": [{"event": "workflow_run", "actions": ["completed"]}]}), "设事件过滤")
            r = hook(path, {"action": "requested"}, headers={"X-GitHub-Event": "workflow_run"})
            assert (r.status, r.body["status"], r.body["reason"]) == (200, "ignored", "event_filtered"), r.body
            must(team("PATCH", f"/autopilots/{ap['id']}", me, {"status": "paused"}), "暂停")
            r = hook(path, {"action": "completed"}, headers={"X-GitHub-Event": "workflow_run"})
            assert (r.status, r.body["reason"]) == (200, "autopilot_paused"), r.body
            assert hook(path, raw=json.dumps({"x": "a" * (256 * 1024)}).encode()).status == 413
            rotated = must(team("POST", f"/autopilots/{ap['id']}/triggers/{trig['id']}/rotate-webhook-token", me), "轮换")
            assert hook(path, {"a": 1}).status == 404
            assert hook(rotated["webhook_path"], {"a": 1}).body["status"] == "ignored"
        finally:
            stop_runs(me, ap["id"])


@pytest.mark.case("W-403")
def test_webhook_delivery_detail(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")["id"]
        ap = new_autopilot(me, sid, emp)
        try:
            secret = "acc-signing-secret-0403"
            trig = must(team("POST", f"/autopilots/{ap['id']}/triggers", me,
                             {"kind": "webhook", "signing_secret": secret}), "加 webhook")
            must(team("PATCH", f"/autopilots/{ap['id']}", me, {"status": "paused"}), "暂停")
            raw = json.dumps({"event": "acc.ping", "eventPayload": {"n": 403}}).encode()
            headers = {"X-Hub-Signature-256": "sha256=" + hmac.new(secret.encode(), raw, hashlib.sha256).hexdigest(),
                       "Idempotency-Key": acc_name("idem"), "User-Agent": "acc-agent/1.0",
                       "Authorization": "Bearer acc-should-not-be-kept"}
            first = hook(trig["webhook_path"], raw=raw, headers=headers)
            assert (first.status, first.body["status"]) == (200, "ignored"), first.body
            assert hook(trig["webhook_path"], raw=raw, headers=headers).body["status"] == "duplicate"
            rejected = hook(trig["webhook_path"], raw=raw)
            assert rejected.status == 401, rejected.body
            rows = {r["id"]: r for r in ap_runs(me, ap["id"])}
            row = rows[first.body["delivery_id"]]
            assert (row["signature_status"], row["response_status"], row["attempt_count"]) == ("valid", 200, 2), row
            assert "raw_body" not in row and row["last_received_at"] >= row["triggered_at"]
            base = f"/autopilots/{ap['id']}/runs"
            detail = must(team("GET", f"{base}/{row['id']}", me), "读投递详情")
            assert detail["raw_body"] == raw.decode()
            assert detail["selected_headers"] == {"user-agent": "acc-agent/1.0", "idempotency-key": headers["Idempotency-Key"],
                                                  "x-hub-signature-256-present": True}, detail["selected_headers"]
            assert json.loads(detail["response_body"]) == first.body
            bad = must(team("GET", f"{base}/{rejected.body['delivery_id']}", me), "读拒收的投递")
            assert (bad["signature_status"], bad["response_status"]) == ("missing", 401)
            assert json.loads(bad["response_body"])["reason"] == "missing_signature"
            must(team("PATCH", f"/autopilots/{ap['id']}", me, {"status": "active"}), "恢复")
            replayed = must(team("POST", f"{base}/{row['id']}/replay", me), "重放")
            stop_runs(me, ap["id"])
            again = must(team("GET", f"{base}/{replayed['id']}", me), "读重放的投递")
            assert (again["signature_status"], again["response_status"], again["response_body"]) == ("not_required", None, None)
            assert again["raw_body"] == detail["raw_body"] and again["selected_headers"] == detail["selected_headers"]
            assert team("GET", f"{base}/acc-no-such-run", me).status == 404
        finally:
            stop_runs(me, ap["id"])


@pytest.mark.case("W-64")
def test_schedule_trigger(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")["id"]
        ap = new_autopilot(me, sid, emp)
        try:
            for bad in ({"cron_expression": "* * * *", "timezone": "UTC"},
                        {"cron_expression": "* * * * *", "timezone": "Mars/Base"}):
                assert team("POST", f"/autopilots/{ap['id']}/triggers", me, {"kind": "schedule", **bad}).status == 400
            preview = must(team("POST", f"/spaces/{sid}/autopilots/cron-preview", me,
                                {"cron_expression": "* * * * *", "timezone": "UTC", "count": 5}), "cron 预览")
            assert len(preview["next_runs"]) == 5
            trig = must(team("POST", f"/autopilots/{ap['id']}/triggers", me,
                             {"kind": "schedule", "cron_expression": "* * * * *", "timezone": "UTC"}), "加时间表")
            assert must(team("GET", f"/autopilots/{ap['id']}", me), "读自动化")["next_run_at"] == trig["next_run_at"]
            deadline = time.time() + 150
            rows: list[dict[str, Any]] = []
            while time.time() < deadline and not rows:
                time.sleep(5)
                rows = [r for r in ap_runs(me, ap["id"]) if r["source"] == "schedule"]
                stop_runs(me, ap["id"])
            assert rows, "过了一个整分还没有时间表运行"
            assert rows[0]["planned_at"].endswith(":00Z") and rows[0]["trigger_id"] == trig["id"]
            must(team("PATCH", f"/autopilots/{ap['id']}", me, {"status": "paused"}), "暂停")
            time.sleep(5)
            count = len([r for r in ap_runs(me, ap["id"]) if r["source"] == "schedule"])
            time.sleep(75)
            planned = [r["planned_at"] for r in ap_runs(me, ap["id"]) if r["source"] == "schedule"]
            assert len(planned) == count, "暂停后还在派时间表运行"
            assert len(planned) == len(set(planned)), "同一个计划时刻派了不止一次"
        finally:
            stop_runs(me, ap["id"])


@pytest.mark.case("W-101")
@pytest.mark.weekly
@pytest.mark.slow(900)
@pytest.mark.parametrize("engine", ENGINES)
def test_employee_creates_scheduled_autopilot_in_chat(cp: Cp, me: Node, engine: str) -> None:
    title = acc_name("ap-chat")
    with team_space(cp, me, engine) as (sid, emp):
        cid = new_chat(me, sid, emp)["id"]
        send(me, cid, f"帮我建一个自动化：每年 1 月 1 日 09:00（上海），由你来跑，名字叫 {title}，"
                      "输出模式用创建任务，Runbook 写“验收用例，什么都不用做”。")
        reply = wait_reply(me, cid, 1)
        assert not reply["failure_reason"], reply
        made = [a for a in must(team("GET", f"/spaces/{sid}/autopilots", me), "列自动化") if a["title"] == title]
        assert len(made) == 1, made
        ap = must(team("GET", f"/autopilots/{made[0]['id']}", me), "读自动化")
        assert (ap["assignee_id"], ap["execution_mode"]) == (emp["id"], "create_issue")
        sched = [(t["cron_expression"], t["timezone"], t["enabled"], bool(t["next_run_at"]))
                 for t in ap["triggers"] if t["kind"] == "schedule"]
        assert sched == [("0 9 1 1 *", "Asia/Shanghai", True, True)], ap["triggers"]
        assert (ap["created_by"], ap["created_via_employee_id"]) == (my_id(me, sid), emp["id"])
        first = ap["rule_versions"][-1]
        assert (first["actor_type"], first["actor_name"]) == ("employee", emp["name"]) and first["on_behalf_of_name"]
        # 自动化名称是 [名称](mention://autopilot/<id>) 链接，界面上只显示名称：按显示出来的文字查
        text = re.sub(r"\[([^\]]*)\]\(mention://[^)]*\)", r"\1", reply["content"])
        assert "1 月 1 日" in text.replace("1月1日", "1 月 1 日") and "09:00" in text, text
        for word in ("tap_", "next_run_at", "autopilot_create", "cron"):
            assert word not in text, (word, text)


@pytest.mark.case("W-102")
@pytest.mark.weekly
@pytest.mark.slow(900)
@pytest.mark.parametrize("engine", ENGINES)
def test_chat_automation_request_is_not_turned_into_a_wakeup(cp: Cp, me: Node, engine: str) -> None:
    """换一种说法（「建一个自动化，名字叫 X：每年…，让 <员工> 检查…」）也建成自动化，不建任务 + 唤醒。"""
    title = acc_name("ap-chat2")
    with team_space(cp, me, engine) as (sid, emp):
        cid = new_chat(me, sid, emp)["id"]
        send(me, cid, f"建一个自动化，名字叫 {title}：每年 1 月 1 日 09:00（上海时间），让 {emp['name']} 检查一遍项目依赖"
                      "有没有过期的，结果写在任务评论里，不要改代码。这是验收用例，建好就行。")
        reply = wait_reply(me, cid, 1)
        assert not reply["failure_reason"], reply
        made = [a for a in must(team("GET", f"/spaces/{sid}/autopilots", me), "列自动化") if a["title"] == title]
        assert len(made) == 1, made
        ap = must(team("GET", f"/autopilots/{made[0]['id']}", me), "读自动化")
        sched = [(t["cron_expression"], t["timezone"], t["enabled"]) for t in ap["triggers"] if t["kind"] == "schedule"]
        assert sched == [("0 9 1 1 *", "Asia/Shanghai", True)], ap["triggers"]
        wakeups = must(team("GET", f"/spaces/{sid}/wakeups?scope=active", me), "列空间唤醒")
        assert wakeups["total"] == 0, wakeups
        assert "唤醒" not in reply["content"], reply["content"]


@pytest.mark.case("W-982")
def test_private_employee_runs_follow_its_visibility(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    member = acct.login()
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, acct.user_id)
        private = new_employee(me, sid, made, access="private")["id"]
        ap = new_autopilot(me, sid, private)
        try:
            run_id = must(team("POST", f"/autopilots/{ap['id']}/trigger", me), "立即运行")["run_id"]
            assert run_id
            # 照 Multica：看不见的员工，运行不出现在空间列表里，按员工列 403，不挂任务的运行也停不了
            assert run_id not in [r["id"] for r in must(team("GET", f"/spaces/{sid}/runs", member), "成员列运行")]
            r = team("GET", f"/spaces/{sid}/runs?employee_id={private}", member)
            assert (r.status, r.code) == (403, "team_employee_access_forbidden"), r.body
            mine = must(team("GET", f"/spaces/{sid}/runs?employee_id={private}", me), "所有者列运行")
            assert run_id in [r["id"] for r in mine]
            r = team("POST", f"/runs/{run_id}/cancel", member)
            assert (r.status, r.code) == (403, "team_employee_access_forbidden"), r.body
        finally:
            stop_runs(me, ap["id"])
