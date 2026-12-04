"""Team · 补齐：W-80 ~ W-81、W-97。只经控制面 /team/v1 和公开 webhook 入口 /team/hooks/autopilots/<token>。

唤醒、自动化起的运行断言完立刻停掉，不让数字员工在节点上真跑。
"""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone

import pytest

from lab import Cp, Node, acc_name
from test_team_autopilots import ap_runs, hook, new_autopilot, stop_runs
from test_team_employees import must, new_employee, space_with_employees, team
from test_team_wakeups import new_issue, stop_all, until, wake, wakeup_runs


@pytest.mark.case("W-80")
def test_wakeup_summaries_and_resolved_event(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")["id"]
        iid = new_issue(me, sid)["id"]
        other = new_issue(me, sid)["id"]
        try:
            at = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()
            timed = wake(me, iid, emp, kind="at", at=at)
            resolved = wake(me, iid, emp, event_types=["comment.resolved"])
            out = must(team("GET", f"/spaces/{sid}/wakeup-summaries?issue_ids={iid},{other}", me), "读唤醒摘要")
            assert list(out) == [iid], out
            assert (out[iid]["active_count"], out[iid]["event_count"]) == (2, 1)
            previews = out[iid]["previews"]
            assert [p["id"] for p in previews] == [timed["id"], resolved["id"]]  # 有下次时间的排前面
            assert all("instruction" not in p for p in previews)
            assert must(team("GET", f"/spaces/{sid}/wakeups/paused", me), "读已暂停清单") == []
            # 讨论被标为已解决 → 订阅 comment.resolved 的规则起一次唤醒运行
            c = must(team("POST", f"/issues/{iid}/comments", me, {"content": "acc-讨论"}), "发评论")
            must(team("POST", f"/comments/{c['id']}/resolve", me), "标为已解决")
            (run,) = until(lambda: wakeup_runs(me, iid), "解决讨论后起一次唤醒运行")
            assert run["employee_id"] == emp
            stop_all(me, iid)
            out = must(team("GET", f"/spaces/{sid}/wakeup-summaries", me), "读唤醒摘要")
            assert out[iid]["active_count"] == 1  # 一次性的事件规则触发后关了，只剩定时
        finally:
            stop_all(me, iid)


@pytest.mark.case("W-81")
def test_skill_labels_delivery_replay_and_rule_versions(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")["id"]
        # Skill 标签和任务标签分开
        label = must(team("POST", f"/spaces/{sid}/labels", me,
                          {"name": acc_name("lbl"), "color": "#3b82f6", "resource_type": "skill"}), "建 skill 标签")
        assert label["resource_type"] == "skill"
        assert label["id"] not in [x["id"] for x in must(team("GET", f"/spaces/{sid}/labels", me), "列任务标签")]
        skill = must(team("POST", f"/spaces/{sid}/skills", me, {"name": acc_name("skill")}), "建 skill")
        must(team("POST", f"/skills/{skill['id']}/labels", me, {"label_id": label["id"]}), "挂标签")
        listed = next(s for s in must(team("GET", f"/spaces/{sid}/skills", me), "列 skill") if s["id"] == skill["id"])
        assert [x["id"] for x in listed["labels"]] == [label["id"]]
        issue = new_issue(me, sid)["id"]
        r = team("PATCH", f"/issues/{issue}", me, {"label_ids": [label["id"]]})
        assert r.body.get("code") == "team_label_not_found", r.body

        ap = new_autopilot(me, sid, emp)
        try:
            trig = must(team("POST", f"/autopilots/{ap['id']}/triggers", me, {"kind": "webhook"}), "加 webhook")
            path = trig["webhook_path"]
            # 暂停时进来的投递被忽略；恢复后重放 → 同一份 payload 起一次新运行
            must(team("PATCH", f"/autopilots/{ap['id']}", me, {"status": "paused"}), "暂停")
            ignored = hook(path, {"event": "acc.ping", "eventPayload": {"n": 1}}, headers={"Idempotency-Key": "acc-k"})
            assert ignored.body["status"] == "ignored", ignored.body
            must(team("PATCH", f"/autopilots/{ap['id']}", me, {"status": "active"}), "启用")
            replayed = must(team("POST", f"/autopilots/{ap['id']}/runs/{ignored.body['delivery_id']}/replay", me), "重放")
            assert replayed["replayed_from"] == ignored.body["delivery_id"] and replayed["status"] == "running"
            assert replayed["dedupe_key"] is None and replayed["trigger_payload"]["eventPayload"] == {"n": 1}
            listed = {x["id"]: x for x in ap_runs(me, ap["id"])}  # 关联落库：运行历史里也指向原投递
            assert listed[replayed["id"]]["replayed_from"] == ignored.body["delivery_id"], listed[replayed["id"]]
            # 签名失败的投递不能重放
            must(team("PUT", f"/autopilots/{ap['id']}/triggers/{trig['id']}/signing-secret", me,
                      {"signing_secret": "acc-signing-secret-0001"}), "设签名密钥")
            rejected = hook(path, raw=json.dumps({"event": "ping"}).encode())
            assert rejected.status == 401
            r = team("POST", f"/autopilots/{ap['id']}/runs/{rejected.body['delivery_id']}/replay", me)
            assert r.body.get("code") == "team_autopilot_replay_rejected", r.body
            # 规则版本照 Multica：建、加触发器、暂停、启用、改 Runbook 各一条，换签名密钥不算；摘要不存 Runbook
            must(team("PATCH", f"/autopilots/{ap['id']}", me, {"description": "acc：新的 Runbook。"}), "改 Runbook")
            versions = must(team("GET", f"/autopilots/{ap['id']}", me), "读自动化")["rule_versions"]
            assert [v["changed"] for v in versions][:4] == [["description"], ["status"], ["status"], ["triggers"]]
            assert len(versions) == 5, versions
            assert set(versions[0]["config_summary"]) == {"assignee_type", "assignee_id", "status", "execution_mode"}
        finally:
            stop_runs(me, ap["id"])


def retry_after(resp: Any) -> int:
    return int({k.lower(): v for k, v in resp.headers.items()}["retry-after"])
