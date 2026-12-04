"""operator_usage 的 slim 口径：桌面用量页只要它真正渲染的四组序列。

slim 存在的理由是省查询，所以这里盯的就是「跑了几条 SQL、跑在多长的窗口上」，
外加管理端口径不能被顺手削掉。不连真库，用假 Session 把执行过的 SQL 记下来。
"""

from contextlib import contextmanager
from datetime import datetime, timedelta

import pytest

from awb_common.store.base import Store
from awb_common.store.usage import _model_expr

#: 「按模型那一条」的识别标志。取模块里真正拼进去的那段表达式，不抄一份 SQL 文本
#: —— 模型 id 的归一化（剥 `[1m]` 后缀）改一次口径，抄的那份就悄悄失效了。
BY_MODEL_MARK = _model_expr()


class _FakeResult:
    def mappings(self):
        return self

    def all(self):
        return []

    def first(self):
        return None


class _FakeSession:
    def __init__(self, log: list[tuple[str, dict]]):
        self._log = log

    def execute(self, stmt, params=None):
        self._log.append((" ".join(str(stmt).split()), params or {}))
        return _FakeResult()

    def get(self, _model, _key):
        # 高水位读走 platform_settings 主键点查；假会话没表，返回「未配置」。
        return None


class _Op:
    id = "op_test"
    name = "tester"


def _run(*, slim: bool, days: int = 280):
    log: list[tuple[str, dict]] = []
    store = Store.__new__(Store)

    @contextmanager
    def _session():
        yield _FakeSession(log)

    store._session = _session  # type: ignore[method-assign]
    store.get_operator_by_name = lambda name: _Op()  # type: ignore[method-assign]
    data = store.operator_usage("tester", days=days, slim=slim)
    assert data is not None
    return data, log


SERIES_KEYS = {"daily", "daily_by_model", "hourly", "hourly_by_model"}
ADMIN_KEYS = {"totals", "models", "recent_turns"}


def _joined(log):
    return " || ".join(sql for sql, _ in log)


def test_slim_只跑四条查询():
    # 桌面只发 1/7/30 天，窗口起点不早于保留窗口前沿，汇总侧为空 → 零汇总查询。
    _, log = _run(slim=True, days=30)
    assert len(log) == 4, [sql[:70] for sql, _ in log]
    joined = _joined(log)
    assert "turns_with_usage" not in joined  # totals 那条
    assert "ORDER BY created_at DESC" not in joined  # recent_turns 那条
    # models 那条按 (engine, model) 分组、不带天；daily_by_model 的 GROUP BY 前面是日期
    assert f"GROUP BY engine, {BY_MODEL_MARK}" not in joined


def test_全量口径仍然跑满七条():
    _, log = _run(slim=False, days=30)
    assert len(log) == 7, [sql[:70] for sql, _ in log]
    joined = _joined(log)
    assert "turns_with_usage" in joined
    assert "ORDER BY created_at DESC" in joined
    assert "GROUP BY engine, " + BY_MODEL_MARK in joined


def test_窗口伸进保留窗口外时补读汇总():
    """窗口超过保留窗口（30 天）时必须读汇总表：封闭日只剩汇总，raw 里没有那些行。

    这里不设高水位——正是要覆盖「新节点 / 迁移导入的封闭日汇总早于本节点高水位」
    的场景：按高水位门控会让导入的汇总永远读不到（用量显示为 0）。
    """
    slim_data, slim_log = _run(slim=True, days=280)
    slim_sql = _joined(slim_log)
    assert "usage_daily" in slim_sql and "usage_turn_group_days" in slim_sql
    assert len(slim_data["daily"]) == 280

    _, full_log = _run(slim=False, days=280)
    full_sql = _joined(full_log)
    assert "usage_session_days" in full_sql and "usage_daily" in full_sql


def test_slim_把按天乘模型收到三十天_按天汇总仍是整段():
    _, log = _run(slim=True, days=280)
    by_day = next(a for sql, a in log if sql.startswith("SELECT SUBSTR(created_at, 1, 10) AS day, COALESCE(SUM"))
    by_model = next(
        a for sql, a in log if BY_MODEL_MARK in sql and "SUBSTR(created_at, 1, 10)" in sql
    )

    def span(since: str) -> int:
        return (datetime.now().astimezone() - datetime.fromisoformat(since)).days

    assert span(by_day["since"]) == 280
    assert span(by_model["since"]) == 30


def test_全量口径下按天乘模型不收窄():
    _, log = _run(slim=False, days=280)
    by_model = next(
        a for sql, a in log if BY_MODEL_MARK in sql and "SUBSTR(created_at, 1, 10)" in sql
    )
    assert (datetime.now().astimezone() - datetime.fromisoformat(by_model["since"])).days == 280


def test_slim_载荷只有四组序列_全量载荷带齐管理端字段():
    slim_data, _ = _run(slim=True)
    assert SERIES_KEYS <= set(slim_data)
    assert not (ADMIN_KEYS & set(slim_data))

    full, _ = _run(slim=False)
    assert SERIES_KEYS <= set(full)
    assert ADMIN_KEYS <= set(full)
    assert {"turns", "sessions", "turns_with_usage"} <= set(full["totals"])


@pytest.mark.parametrize("slim", [True, False])
def test_两种口径的日序列都补齐到整段(slim):
    data, _ = _run(slim=slim, days=280)
    assert len(data["daily"]) == 280
    assert len(data["hourly"]) == 24
    yesterday = (datetime.now() - timedelta(days=1)).date().isoformat()
    assert any(p["day"] == yesterday for p in data["daily"])


def test_rpc层days参数非法值转bad_params而不是裸500():
    """operator_usage RPC 的 days 要和文件里其它数值参数一样，解析失败给 bad_params。"""
    from awb_common.store.types import AuthContext, Operator
    from awb_node.rpc import RpcError, RpcRouter

    router = RpcRouter.__new__(RpcRouter)
    operator = Operator(
        id="op_1",
        name="alice",
        display_name="Alice",
        personal_root="/tmp/does-not-matter",
        created_at="2026-01-01T00:00:00+08:00",
        active=True,
        home_dir="/tmp/does-not-matter/home",
    )
    ctx = AuthContext(kind="operator", operator=operator)
    with pytest.raises(RpcError) as excinfo:
        router.operator_usage(ctx, {"days": "abc"})
    assert excinfo.value.code == "bad_params"
