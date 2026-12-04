"""控制面：节点记账转来的运行用量记进运行、算到叫它干活的人（payer）头上，他额度用完时通知他、到点重跑。"""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

from awb_cp.team import models as tm
from awb_cp.team.quota import parse_payer, parse_resets_at
from awb_cp.team.runs import RESUME_UNSAFE
from team_harness import TeamHarness
from test_team_runs import enqueue, node, poll, setup

R1 = "2026-10-26T15:00:00+08:00"
PASSED = {"exhausted": False, "message": "", "resets_at": None}


def harness(answer: dict[str, Any]) -> tuple[TeamHarness, SimpleNamespace, list[tuple[str, dict[str, Any]]]]:
    """``answer`` 是 payer 节点 ``team_quota_charge`` 的返回，测试里随时改；``answer["raise"]`` 模拟节点不通。"""
    calls: list[tuple[str, dict[str, Any]]] = []

    def handler(node_id: str, method: str, params: dict[str, Any]) -> Any:
        if method != "team_quota_charge":
            return {"ok": True}
        calls.append((params["user_id"], params))
        if answer.get("raise"):
            raise RuntimeError("node down")
        return {k: v for k, v in answer.items() if k != "raise"}

    h = TeamHarness(node_handler=handler)
    return h, setup(h, access="space"), calls


def started(h: TeamHarness, x: SimpleNamespace, **kw: Any) -> str:
    run_id = enqueue(h, x, **kw)["run_id"]
    poll(h)
    return run_id


def usage(i: int = 0, o: int = 0, cr: int = 0, cc: int = 0) -> dict[str, int]:
    return {"input_tokens": i, "output_tokens": o, "cache_read_tokens": cr, "cache_creation_tokens": cc}


def charge(h: TeamHarness, run_id: str, tokens: Any, *, body: Any = None) -> Any:
    return h.client.post(f"/team/node/v1/runs/{run_id}/payer-quota",
                         json={"total": usage(tokens)} if body is None else body, headers=h.default_node["headers"])


def inbox(h: TeamHarness, user_id: str) -> list[tm.TeamInboxItem]:
    with h.ctx.session() as s:
        rows = s.query(tm.TeamInboxItem).filter(tm.TeamInboxItem.recipient_id == user_id,
                                                tm.TeamInboxItem.type == "quota_exhausted").all()
        s.expunge_all()
        return rows


def test_usage_goes_to_the_person_who_triggered_the_run_not_the_owner() -> None:
    h, x, calls = harness(dict(PASSED))
    run_id = started(h, x, originator_user_id=x.bob["id"])  # bob 叫了 alice 的员工
    assert charge(h, run_id, 0).json()["result"] == {**PASSED, "payer": x.bob["id"]}
    charge(h, run_id, 0, body={"total": usage(100, 15, 4, 1)})
    assert [(who, p["tokens"]) for who, p in calls] == [(x.bob["id"], 0), (x.bob["id"], 120)]


def test_no_originator_charges_the_owner() -> None:
    h, x, calls = harness(dict(PASSED))
    run_id = started(h, x)
    charge(h, run_id, 5)
    assert calls[0][0] == x.alice["id"]


def test_used_up_names_the_payer() -> None:
    h, x, _ = harness({"exhausted": True, "message": "本档 token 额度已用完（1,000 / 1,000），15:00 重置",
                       "resets_at": 1_790_000_000})
    run_id = started(h, x, originator_user_id=x.bob["id"])
    got = charge(h, run_id, 300).json()["result"]
    assert got["exhausted"] is True and got["payer"] == x.bob["id"] and got["resets_at"] == 1_790_000_000
    assert got["message"] == "Bob 的本档 token 额度已用完（1,000 / 1,000），15:00 重置"


def test_payer_node_down_lets_the_run_go_on() -> None:
    h, x, _ = harness({"raise": True})
    run_id = started(h, x, originator_user_id=x.bob["id"])
    assert charge(h, run_id, 300).json()["result"]["exhausted"] is False


def test_only_the_run_node_can_charge_and_tokens_must_be_valid() -> None:
    h, x, _ = harness(dict(PASSED))
    run_id = started(h, x)
    assert charge(h, "trn_missing", 1).status_code == 404
    for bad in ({"tokens": 5}, {"usage": usage(5)}, {"total": None}, {"total": {"input_tokens": 5}},
                {"total": usage(-1)}, {"total": {**usage(), "input_tokens": "5"}},
                {"total": {**usage(), "output_tokens": True}}, {"total": {**usage(), "cost_usd": 1}}):
        assert charge(h, run_id, 0, body=bad).status_code == 400, bad


def test_relayed_usage_is_the_runs_usage_even_after_it_was_stopped() -> None:
    """运行的用量只来自节点记账：节点报的是累计；运行停掉之后补到的尾巴也照记。"""
    h, x, _ = harness(dict(PASSED))
    run_id = started(h, x)
    node(h, f"runs/{run_id}/start", {})
    charge(h, run_id, 0, body={"total": usage(100, 20, 300, 40)})
    with h.ctx.session() as s:
        assert x.runs.cancel(s, run_id, actor_type="member", actor_id=x.alice["id"])
    h.delivered.clear()
    charge(h, run_id, 0, body={"total": usage(105, 21, 300, 40)})
    charge(h, run_id, 0, body={"total": usage(105, 21, 300, 40)})
    assert [event["payload"] for event in h.delivered if event["type"] == "run:usage"] == [
        {"run_id": run_id, "chat_id": None},
    ]
    assert [event["user_id"] for event in h.delivered if event["type"] == "personal_quota:changed"] == [x.alice["id"]]
    got = h.client.get(f"/team/v1/runs?ids={run_id}", headers=x.alice["headers"]).json()["result"][0]["usage"]
    assert {k: got[k] for k in usage()} == usage(105, 21, 300, 40)


def test_resent_total_is_not_charged_twice() -> None:
    """节点没收到回包、重发同一个累计：运行用量不变，付费人只被扣一次；之后的累计只扣多出来的。"""
    h, x, calls = harness(dict(PASSED))
    run_id = started(h, x, originator_user_id=x.bob["id"])
    for _ in range(2):
        charge(h, run_id, 0, body={"total": usage(100, 20)})
    charge(h, run_id, 0, body={"total": usage(130, 20)})
    assert [p["tokens"] for _who, p in calls] == [120, 0, 30]
    with h.ctx.session() as s:
        run = s.get(tm.TeamRun, run_id)
        assert (run.input_tokens, run.output_tokens) == (130, 20)


def test_payer_used_up_reruns_at_their_reset_and_notifies_only_them_once() -> None:
    assert "quota.window_exhausted" not in RESUME_UNSAFE  # 重跑接着原会话
    h, x, _ = harness(dict(PASSED))
    error = f"Bob 的本档 token 额度已用完，15:00 重置 [quota.window_exhausted resets_at={R1} payer={x.bob['id']}]"
    assert parse_resets_at(error) == R1 and parse_payer(error) == x.bob["id"]
    for _ in range(2):  # 同一档里两次运行被停，只通知一次
        run_id = started(h, x, originator_user_id=x.bob["id"])
        node(h, f"runs/{run_id}/start", {})
        node(h, f"runs/{run_id}/fail", {"failure_reason": "quota.window_exhausted", "error": error})
        with h.ctx.session() as s:
            failed = s.get(tm.TeamRun, run_id)
            retry = s.query(tm.TeamRun).filter(tm.TeamRun.retry_of_run_id == run_id).one()
            assert retry.status == "deferred" and retry.attempt == failed.attempt  # 到恢复时刻重跑，不占重试次数
            assert retry.fire_at and retry.originator_user_id == x.bob["id"]
            retry.status = "cancelled"  # 让下一次能直接开跑
    items = inbox(h, x.bob["id"])
    assert len(items) == 1 and items[0].severity == "attention"
    assert items[0].title == "你的 Kwork 5 小时额度已用完"
    assert "15:00 恢复" in items[0].body and "Eve 替你跑的运行已暂停，额度恢复后自动接着跑" in items[0].body
    assert inbox(h, x.alice["id"]) == []  # 员工所有者不被打扰


def test_provider_quota_limit_notifies_nobody() -> None:
    h, x, _ = harness(dict(PASSED))
    run_id = started(h, x, originator_user_id=x.bob["id"])
    node(h, f"runs/{run_id}/start", {})
    node(h, f"runs/{run_id}/fail", {"failure_reason": "agent_error.provider_quota_limit",
                                    "error": "403 Insufficient account balance"})
    assert inbox(h, x.bob["id"]) == [] and inbox(h, x.alice["id"]) == []
