"""节点侧：数字员工没有自己的额度，用量经控制面记到叫它干活的人（payer）头上。

- 开跑前问控制面 payer 额度够不够（``admit_payer``），用完了按 ``quota.window_exhausted`` 失败、尾巴带 payer
- 每轮记账后把各会话新入账的 token 分项转给控制面（``relay_payer_usage``）：记进运行的用量、算到 payer 头上，
  payer 用完了只停这一次运行
- 控制面调过来的 ``team_quota_charge``：放行检查 / 记账，和 Solo 同一个桶
"""

from __future__ import annotations

import re
from datetime import datetime
from types import SimpleNamespace

import pytest

from awb_common.quota import token as token_quota
from awb_node.team import employee_ops
from awb_node.team.engines import EngineError, classify_error
from awb_node.team.runner import CPError, TeamRunner

RESETS_AT = 1_790_000_000  # epoch 秒
USED_UP = {"exhausted": True, "message": "marcus 的本档 token 额度已用完（120 / 100），15:00 重置",
           "resets_at": RESETS_AT, "payer": "u_marcus"}
ZERO = {"input_tokens": 0, "output_tokens": 0, "cache_read_tokens": 0, "cache_creation_tokens": 0}


def U(i: int = 0, o: int = 0, cr: int = 0, cc: int = 0) -> dict[str, int]:  # noqa: N802
    return {"input_tokens": i, "output_tokens": o, "cache_read_tokens": cr, "cache_creation_tokens": cc}


PASSED = {"exhausted": False, "message": "", "resets_at": None, "payer": "u_marcus"}


class FakeCP:
    def __init__(self, *answers):  # noqa: ANN002
        self.answers = list(answers)
        self.calls: list[tuple[str, dict]] = []

    def post(self, path, body, *, timeout=30.0):  # noqa: ANN001
        self.calls.append((path, dict(body)))
        answer = self.answers.pop(0) if self.answers else PASSED
        if isinstance(answer, Exception):
            raise answer
        return answer


def _runner(cp: FakeCP) -> TeamRunner:
    runner = TeamRunner(resources=lambda: None, settings=SimpleNamespace(), store=object(), ccmgr=None, codex=None,
                        credential="")
    runner.cp = cp  # type: ignore[assignment]
    return runner


class FakeExecution:
    status = "running"

    def __init__(self) -> None:
        self.stopped: list[str] = []

    def stop_for_payer(self, error: str) -> None:
        self.stopped.append(error)


def test_admit_payer_used_up_fails_with_payer_and_resets_at() -> None:
    cp = FakeCP(USED_UP)
    with pytest.raises(EngineError) as info:
        _runner(cp).admit_payer("trn_1", "sess_1")
    assert cp.calls == [("/node/v1/runs/trn_1/payer-quota", {"total": ZERO})]
    assert info.value.reason == "quota.window_exhausted"
    m = re.search(r"\[quota\.window_exhausted resets_at=(\S+) payer=u_marcus\]$", str(info.value))
    assert m, str(info.value)
    assert datetime.fromisoformat(m.group(1)).timestamp() == RESETS_AT
    assert str(info.value).startswith("marcus 的本档 token 额度已用完")


def test_relay_charges_payer_per_run_and_stops_only_that_run() -> None:
    cp = FakeCP(PASSED, PASSED, USED_UP)
    runner = _runner(cp)
    runner.admit_payer("trn_1", "sess_1")
    mine, other = FakeExecution(), FakeExecution()
    runner.executions.update({"trn_1": mine, "trn_2": other})  # type: ignore[dict-item]
    # 不是数字员工运行的会话（Solo）不转
    runner.relay_payer_usage({"sess_1": U(200, 60, 30, 10), "sess_solo": U(999)})
    assert cp.calls[-1] == ("/node/v1/runs/trn_1/payer-quota", {"total": U(200, 60, 30, 10)})
    runner.relay_payer_usage({"sess_1": U(o=50)})  # 报的是这次运行的累计
    assert cp.calls[-1] == ("/node/v1/runs/trn_1/payer-quota", {"total": U(200, 110, 30, 10)})
    assert len(mine.stopped) == 1 and "payer=u_marcus" in mine.stopped[0]
    assert other.stopped == []


def test_relay_keeps_tokens_when_control_plane_is_down() -> None:
    cp = FakeCP(PASSED, CPError("down", status=503), PASSED)
    runner = _runner(cp)
    runner.admit_payer("trn_1", "sess_1")
    runner.executions["trn_1"] = FakeExecution()  # type: ignore[assignment]
    runner.relay_payer_usage({"sess_1": U(300, 10)})
    runner.relay_payer_usage({"sess_1": U(20, cr=5)})
    # 上一轮没转出去：这一轮转的累计里已经含着它
    assert cp.calls[-1] == ("/node/v1/runs/trn_1/payer-quota", {"total": U(320, 10, 5)})
    runner.relay_payer_usage({})
    assert len(cp.calls) == 3


def test_relay_keeps_charging_after_the_run_ends() -> None:
    """最后几轮的用量往往在运行结束后（停掉、崩掉也一样）才被扫到，照样记进这次运行。"""
    cp = FakeCP(PASSED, PASSED)
    runner = _runner(cp)
    runner.admit_payer("trn_1", "sess_1")
    runner.relay_payer_usage({"sess_1": U(40, 4)})
    assert cp.calls[-1] == ("/node/v1/runs/trn_1/payer-quota", {"total": U(40, 4)})


def test_lost_reply_resends_the_same_total_not_a_bigger_delta() -> None:
    """控制面已经记上、回包却丢了（超时）：下一轮重发同一个累计，不是把这段再加一遍；控制面按累计去重。"""
    cp = FakeCP(PASSED, TimeoutError("read timed out"), PASSED, PASSED)
    runner = _runner(cp)
    runner.admit_payer("trn_1", "sess_1")
    runner.executions["trn_1"] = FakeExecution()  # type: ignore[assignment]
    runner.relay_payer_usage({"sess_1": U(100)})
    runner.relay_payer_usage({})
    assert cp.calls[-2:] == [("/node/v1/runs/trn_1/payer-quota", {"total": U(100)})] * 2
    runner.relay_payer_usage({})  # 确认收到之后没新用量就不再发
    assert len(cp.calls) == 3


def test_meter_pass_retries_payer_usage_without_new_calls() -> None:
    from awb_node.app import _meter_usage_pass

    cp = FakeCP(PASSED, TimeoutError("read timed out"), PASSED)
    runner = _runner(cp)
    runner.admit_payer("trn_1", "sess_1")
    scans = iter([{"sess_1": U(100)}, {}, {}])
    meter = SimpleNamespace(charged=[])
    meter.scan_once = lambda: setattr(meter, "charged_sessions", next(scans))
    refresher = SimpleNamespace(tick=lambda _: None)
    for _ in range(3):
        _meter_usage_pass(meter, refresher, None, runner)

    request = ("/node/v1/runs/trn_1/payer-quota", {"total": U(100)})
    assert cp.calls[1:] == [request, request]


def test_provider_balance_stays_provider_quota_limit() -> None:
    assert classify_error("API Error: 403 Insufficient account balance") == "agent_error.provider_quota_limit"
    assert classify_error("402 Payment Required") == "agent_error.provider_quota_limit"


def _charge(monkeypatch, op, **params):  # noqa: ANN001, ANN003
    ops = SimpleNamespace(store="store", ccmgr=None, codex=None, settings=None, extra_handlers={},
                          _operator=lambda p: op)
    return employee_ops.admin_handlers(ops)["team_quota_charge"]({"user_id": "u_marcus", **params})


def test_charge_zero_is_the_send_gate(monkeypatch) -> None:
    op = SimpleNamespace(id="op_marcus")
    monkeypatch.setattr(token_quota, "ensure_can_send", lambda o, store: None)
    assert _charge(monkeypatch, op, tokens=0) == {"exhausted": False, "message": "", "resets_at": None}

    def deny(o, store):  # noqa: ANN001
        raise token_quota.TokenQuotaError("used up", resets_at=RESETS_AT)

    monkeypatch.setattr(token_quota, "ensure_can_send", deny)
    assert _charge(monkeypatch, op, tokens=0) == {"exhausted": True, "message": "used up", "resets_at": RESETS_AT}


def test_charge_records_into_payer_bucket_then_checks(monkeypatch) -> None:
    op = SimpleNamespace(id="op_marcus")
    recorded = []
    monkeypatch.setattr(token_quota, "record", lambda o, *, tokens: recorded.append((o, tokens)))
    monkeypatch.setattr(token_quota, "check_exceeded", lambda o, store: ("used up", RESETS_AT))
    assert _charge(monkeypatch, op, tokens=120) == {"exhausted": True, "message": "used up", "resets_at": RESETS_AT}
    assert recorded == [(op, 120)]


@pytest.mark.parametrize("tokens", [-1, "5", True, None])
def test_charge_rejects_bad_tokens(monkeypatch, tokens) -> None:  # noqa: ANN001
    from awb_common.node_ops import NodeOpsError

    with pytest.raises(NodeOpsError):
        _charge(monkeypatch, SimpleNamespace(id="op_marcus"), tokens=tokens)
