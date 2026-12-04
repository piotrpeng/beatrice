"""模型网关限流的自动重试：指数退避加抖动，遵守 Retry-After，最多 3 次（ADR-0026 第 8 条）。"""

from __future__ import annotations

from awb_cp.team import models as tm
from awb_cp.team.runs import (
    RATE_LIMIT_BASE_SEC, RATE_LIMIT_MAX_DELAY_SEC, RATE_LIMITED, retry_after_sec, retry_ceiling, retry_delay,
)
from team_harness import TeamHarness
from test_team_runs import enqueue, setup


def test_rate_limit_backoff_grows_with_jitter_and_honours_retry_after() -> None:
    for n in (1, 2, 3):
        samples = {retry_delay(RATE_LIMITED, n) for _ in range(30)}
        base = RATE_LIMIT_BASE_SEC * 2 ** (n - 1)
        assert all(0.8 * base <= d <= 1.2 * base for d in samples) and len(samples) > 1
    assert retry_delay(RATE_LIMITED, 1, "429 Too Many Requests, retry-after: 200") >= 200
    assert retry_delay(RATE_LIMITED, 1, "Retry-After: 99999") == RATE_LIMIT_MAX_DELAY_SEC
    assert retry_after_sec("please retry after 1500ms") == 1.5 and retry_after_sec("boom") == 0
    assert retry_ceiling(RATE_LIMITED, 2) == 3
    # 别的原因照旧（Multica 的节奏）
    assert retry_delay("runtime_offline", 1) == 1.0 and retry_delay("agent_error.provider_network", 2) == 5.0


def test_rate_limited_run_is_retried_deferred_then_gives_up() -> None:
    h = TeamHarness()
    x = setup(h)
    run_id = enqueue(h, x)["run_id"]
    for attempt in (1, 2, 3):
        with h.ctx.session() as s:
            run = s.get(tm.TeamRun, run_id)
            run.status = "running"
            retry = x.runs.fail(s, run, RATE_LIMITED, "429 Too Many Requests")
            if attempt < 3:
                assert retry is not None and retry.status == "deferred" and retry.fire_at
                assert retry.attempt == attempt + 1 and retry.max_attempts == 3
                run_id = retry.id
            else:
                assert retry is None  # 第 3 次还限流：不再重试，留报错给人看
