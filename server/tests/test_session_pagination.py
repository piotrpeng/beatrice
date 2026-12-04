"""管理端会话列表分页：SQL 拼接与 limit/offset 限幅。"""

from __future__ import annotations

from contextlib import contextmanager
from typing import Any

from awb_common.node_ops import NodeOperations
from awb_common.store.base import Store


class _FakeResult:
    def __init__(self, rows: list[Any]) -> None:
        self._rows = rows

    def all(self) -> list[Any]:
        return self._rows


class _FakeSession:
    """记录最后一次执行的语句，供断言检查。"""

    def __init__(self, sink: dict[str, Any], rows: list[Any]) -> None:
        self._sink = sink
        self._rows = rows

    def execute(self, stmt: Any, params: Any = None) -> _FakeResult:
        self._sink["stmt"] = stmt
        return _FakeResult(self._rows)

    def scalar(self, stmt: Any) -> int:
        self._sink["stmt"] = stmt
        return len(self._rows)


def _store(rows: list[Any] | None = None) -> tuple[Store, dict[str, Any]]:
    """不连库的 Store：只替换 _session，语句拼接逻辑保持真实。"""
    sink: dict[str, Any] = {}
    store = Store.__new__(Store)

    @contextmanager
    def fake_session():
        yield _FakeSession(sink, rows if rows is not None else [])

    store._session = fake_session  # type: ignore[method-assign]
    return store, sink


def _sql(sink: dict[str, Any]) -> str:
    """编译成带字面值的 SQL：分页参数直接读得出来。"""
    return " ".join(
        str(sink["stmt"].compile(compile_kwargs={"literal_binds": True})).split()
    )


def test_不传_limit_时不加_LIMIT_子句() -> None:
    store, sink = _store()
    store.list_sessions_all()
    assert "LIMIT" not in _sql(sink)


def test_传_limit_时拼上_LIMIT_OFFSET() -> None:
    store, sink = _store()
    store.list_sessions_all(limit=50, offset=100)
    assert _sql(sink).endswith("LIMIT 50 OFFSET 100")


def test_按账号过滤和分页可以同时生效() -> None:
    store, sink = _store()
    store.list_sessions_all("alice", limit=20, offset=40)
    sql = _sql(sink)
    assert "operators.name = 'alice'" in sql
    assert sql.index("operators.name") < sql.index("LIMIT")
    assert sql.endswith("LIMIT 20 OFFSET 40")


def test_count_不带分页参数() -> None:
    store, sink = _store([("a",), ("b",)])
    assert store.count_sessions_all("alice") == 2
    sql = _sql(sink)
    assert "LIMIT" not in sql
    assert "operators.name = 'alice'" in sql


class _RecordingStore:
    """记录 list_sessions_all / count_sessions_all 收到的参数。"""

    def __init__(self) -> None:
        self.calls: list[tuple[int | None, int]] = []
        self.list_real_only: list[bool] = []
        self.count_real_only: list[bool] = []

    def list_sessions_all(
        self,
        operator_name: str | None = None,
        limit: int | None = None,
        offset: int = 0,
        real_only: bool = False,
        exclude_team_chats: bool = False,
    ) -> list[dict[str, Any]]:
        assert exclude_team_chats
        self.calls.append((limit, offset))
        self.list_real_only.append(real_only)
        return [{"id": "s1"}]

    def count_sessions_all(self, operator_name: str | None = None, real_only: bool = False, *,
                           exclude_team_chats: bool = False) -> int:
        assert exclude_team_chats
        self.count_real_only.append(real_only)
        return 137


def _ops(store: Any) -> NodeOperations:
    ops = NodeOperations.__new__(NodeOperations)
    ops.store = store
    return ops


def test_limit_限幅在_1_到_200_之间() -> None:
    store = _RecordingStore()
    ops = _ops(store)
    ops.session_list({"limit": 5000})
    ops.session_list({"limit": 0})
    assert store.calls[0][0] == 200
    assert store.calls[1][0] == 1


def test_负数_offset_归零() -> None:
    store = _RecordingStore()
    ops = _ops(store)
    ops.session_list({"limit": 50, "offset": -10})
    assert store.calls[0] == (50, 0)


def test_分页时_total_取全量计数而非本页条数() -> None:
    store = _RecordingStore()
    result = _ops(store).session_list({"limit": 50})
    # 本页只有 1 条，total 必须是 count_sessions_all 的 137，否则翻页按钮会算错
    assert len(result["sessions"]) == 1
    assert result["total"] == 137


def test_不分页时_total_等于返回条数() -> None:
    store = _RecordingStore()
    result = _ops(store).session_list({})
    assert store.calls[0] == (None, 0)
    assert result["total"] == 1


def test_默认只列真实会话() -> None:
    """没传 include_placeholders 时，查询和计数都要带上过滤，否则翻页数会多出占位行。"""
    store = _RecordingStore()
    _ops(store).session_list({"limit": 50})
    assert store.list_real_only == [True]
    assert store.count_real_only == [True]


def test_显式要求时才列出占位行() -> None:
    store = _RecordingStore()
    _ops(store).session_list({"limit": 50, "include_placeholders": True})
    assert store.list_real_only == [False]
    assert store.count_real_only == [False]


def test_列表与计数的过滤口径必须一致() -> None:
    """两边口径不一致会让「共 N 条」和翻到的页数对不上。"""
    store = _RecordingStore()
    _ops(store).session_list({"limit": 50, "include_placeholders": True})
    _ops(store).session_list({"limit": 50, "include_placeholders": False})
    assert store.list_real_only == store.count_real_only == [False, True]


def _where_clause(sink: dict[str, Any]) -> str:
    """取 WHERE 之后、ORDER BY 之前那段，过滤条件只在这里能看出来。"""
    sql = _sql(sink)
    return sql.split("WHERE", 1)[-1].split("ORDER BY", 1)[0] if "WHERE" in sql else ""


def test_真实会话过滤拼进_SQL() -> None:
    """过滤必须落在 SQL 里：取回后再筛会让 limit/offset 与 total 全部错位。"""
    store, sink = _store()
    store.list_sessions_all(real_only=True)
    where = _where_clause(sink)
    assert "resume_id IS NOT NULL" in where
    assert "sessions.status != 'idle'" in where
    assert " OR " in where


def test_不过滤时不拼过滤条件() -> None:
    """会话停止、节点快照还在用这个方法，默认必须保持原样。"""
    store, sink = _store()
    store.list_sessions_all()
    where = _where_clause(sink)
    assert "resume_id" not in where


def test_过滤与分页可以同时生效() -> None:
    store, sink = _store()
    store.list_sessions_all(limit=50, offset=100, real_only=True)
    sql = _sql(sink)
    assert "resume_id IS NOT NULL" in sql
    # 过滤要在 LIMIT 之前，否则分页只对未过滤结果生效
    assert sql.index("resume_id") < sql.index("LIMIT")
    assert sql.endswith("LIMIT 50 OFFSET 100")


def test_计数也支持真实会话过滤() -> None:
    store, sink = _store([("a",), ("b",)])
    assert store.count_sessions_all(real_only=True) == 2
    assert "resume_id IS NOT NULL" in _sql(sink)


def test_用户公开的_session_list_RPC_已删除() -> None:
    """用户侧 session_list 全量返回且仓内没有生产调用方（审计 A4b），已删除。

    管理端仍走 NodeOperations.session_list（强制分页路径，上面各用例守着）；
    这里守的是「别把它加回 RpcRouter」：加回来就是全量返回的用户公开方法。
    """
    from awb_node.rpc import RpcRouter

    assert "session_list" not in RpcRouter.__dict__, (
        "RpcRouter.session_list 已删除（A4b）；用户侧会话列表一律走管理端分页路径"
    )
