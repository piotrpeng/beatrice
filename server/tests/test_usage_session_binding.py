"""用量存储的会话归属契约（SQLite 内存库，全用例可本机真跑）。

两引擎显式上报 ``sess_*`` 后，服务端以它为唯一鉴权关联：用户对话必须解析到该
operator 名下真实存在的会话行，engine 从绑定会话行派生；绑定不到直接拒绝记账，
没有任何 title 扫描 / desktop id 兜底。辅助调用没有会话号，落按
(operator, source) 键控的合成桶，``engine`` 必填。
"""

from __future__ import annotations

import sys
import re
from pathlib import Path

import pytest
from sqlalchemy import create_engine, event, select, text
from sqlalchemy.pool import StaticPool

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_common.engine import ENGINE_CODEX  # noqa: E402
from awb_common.store.base import Store  # noqa: E402
from awb_common.store.models import NodeBase, TurnRow  # noqa: E402
from awb_common.store.types import Operator  # noqa: E402
from awb_common.store.usage import (  # noqa: E402
    INTERNAL_ONESHOT_SOURCE,
    USER_TURN_SOURCE,
)


def sqlite_node_store(operators_root: Path) -> Store:
    """真 Store，只把库换成 SQLite 内存库（建表绕过 MySQL 专用 migration）。

    跟随 ``test_operator_transfer.py`` 的既有模式；这里额外注册 turns 报表 SQL
    用到的 ``REGEXP_REPLACE``（SQLite 没有该内置函数，MySQL 才有）。
    """
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
        future=True,
    )

    @event.listens_for(engine, "connect")
    def _register_dialect_functions(dbapi_connection, _record) -> None:
        dbapi_connection.execute("PRAGMA foreign_keys=ON")
        # turns 报表 SQL 里的模式按 MySQL 字面量写（``\[`` 两道解析后是正则的
        # ``\[``）；SQLite 字符串字面量不消化反斜杠，这里剥掉一层再交给 re。
        def _regexp_replace(value, pattern, repl):
            return re.sub(pattern.replace("\\\\", "\\"), repl, value or "")

        dbapi_connection.create_function("REGEXP_REPLACE", 3, _regexp_replace)

    @event.listens_for(engine, "connect")
    def _enable_foreign_keys(dbapi_connection, _record) -> None:
        pass  # PRAGMA 已在上面注册；保留钩子位置以便阅读

    store = Store.__new__(Store)
    store.mysql = None
    store.operators_root = Path(operators_root)
    store.operators_root.mkdir(parents=True, exist_ok=True)
    store.engine = engine
    from awb_common.db import make_sessionmaker

    store._sessionmaker = make_sessionmaker(engine)
    NodeBase.metadata.create_all(engine)
    return store


def _operator(store: Store, name: str = "alice") -> Operator:
    return store.create_operator(name, name.title())


def _turn_count(store: Store) -> int:
    with store._session() as s:
        return int(s.scalar(select(__import__("sqlalchemy").func.count()).select_from(TurnRow)) or 0)


def test_用户轮缺session_id直接拒绝() -> None:
    """A2 硬判据：无 session_id 的用户轮不再做任何兜底（usage: 合成桶 / title 扫描
    全部删除），直接拒绝记账。"""
    import tempfile

    store = sqlite_node_store(Path(tempfile.mkdtemp(prefix="awb-bind-")) / "ops")
    op = _operator(store)
    ws = store.create_workspace(op, "default")
    store.create_session(op, ws, title="有标题的真实会话", engine=ENGINE_CODEX)

    with pytest.raises(ValueError, match="session_id is required"):
        store.record_usage(op, input_tokens=10, output_tokens=2, source=USER_TURN_SOURCE)

    assert _turn_count(store) == 0, "拒绝记账 = 不落任何 turns 行"


def test_绑定不到会话直接拒绝() -> None:
    import tempfile

    store = sqlite_node_store(Path(tempfile.mkdtemp(prefix="awb-bind-")) / "ops")
    op = _operator(store)
    ws = store.create_workspace(op, "default")
    store.create_session(op, ws, title="真实会话", engine="claude")

    with pytest.raises(ValueError, match="not found"):
        store.record_usage(
            op, input_tokens=10, session_id="sess_missing", source=USER_TURN_SOURCE
        )
    assert _turn_count(store) == 0


def test_记账热路径不再调用list_sessions() -> None:
    """A2 mutation 判据：list_sessions 调用数 = 0。

    旧实现每轮记账先 title 扫描再全表找 usage: 桶（两次 list_sessions 全量拉会话）；
    新实现按 (operator, id) 点查 + (operator, title) 点查，一次全量都不做。
    这里用计数 spy 钉死。
    """
    import tempfile

    store = sqlite_node_store(Path(tempfile.mkdtemp(prefix="awb-bind-")) / "ops")
    op = _operator(store)
    ws = store.create_workspace(op, "default")
    sess = store.create_session(op, ws, title="usage-report", engine="claude")

    calls = {"list_sessions": 0}
    original = store.list_sessions

    def _spy(operator):
        calls["list_sessions"] += 1
        return original(operator)

    store.list_sessions = _spy  # type: ignore[method-assign]

    for _ in range(3):
        store.record_usage(
            op, input_tokens=5, session_id=sess["id"], source=USER_TURN_SOURCE
        )
    # 记账桶已存在时连合成桶创建都不发生——整个过程零次 list_sessions。
    assert calls["list_sessions"] == 0

    # 辅助调用首次要找/建合成桶：也只允许 (operator, title) 点查，不许全量拉。
    store.record_usage(op, input_tokens=1, source=INTERNAL_ONESHOT_SOURCE, engine="claude")
    store.record_usage(op, input_tokens=1, source=INTERNAL_ONESHOT_SOURCE, engine="claude")
    assert calls["list_sessions"] == 0, "辅助记账同样不许全量拉会话"


def test_engine从绑定会话行派生() -> None:
    """engine 以绑定会话行为准：codex 会话的轮次落 codex，claude 落 claude。"""
    import tempfile

    store = sqlite_node_store(Path(tempfile.mkdtemp(prefix="awb-bind-")) / "ops")
    op = _operator(store)
    ws = store.create_workspace(op, "default")
    codex_sess = store.create_session(op, ws, title="cx", engine=ENGINE_CODEX)
    claude_sess = store.create_session(op, ws, title="cc", engine="claude")

    codex_row = store.record_usage(
        op, input_tokens=1, session_id=codex_sess["id"], source=USER_TURN_SOURCE
    )
    claude_row = store.record_usage(
        op, input_tokens=1, session_id=claude_sess["id"], source=USER_TURN_SOURCE
    )
    assert codex_row["engine"] == ENGINE_CODEX
    assert codex_row["session_id"] == codex_sess["id"]
    assert claude_row["engine"] == "claude"

    with store._session() as s:
        engines = dict(
            s.execute(
                text("SELECT id, engine FROM turns WHERE id IN (:a, :b)"),
                {"a": codex_row["turn_id"], "b": claude_row["turn_id"]},
            ).all()
        )
    assert engines[codex_row["turn_id"]] == ENGINE_CODEX
    assert engines[claude_row["turn_id"]] == "claude"


def test_合成桶按operator与source复用() -> None:
    """辅助调用落 (operator, source) 一条合成桶：同源复用、异源分桶。"""
    import tempfile

    store = sqlite_node_store(Path(tempfile.mkdtemp(prefix="awb-bind-")) / "ops")
    op = _operator(store)
    op2 = _operator(store, "bob")

    first = store.record_usage(op, input_tokens=1, source=INTERNAL_ONESHOT_SOURCE, engine="claude")
    second = store.record_usage(op, input_tokens=1, source=INTERNAL_ONESHOT_SOURCE, engine="codex")
    assert second["session_id"] == first["session_id"], "同 (operator, source) 复用同一桶"

    other = store.record_usage(op2, input_tokens=1, source=INTERNAL_ONESHOT_SOURCE, engine="claude")
    assert other["session_id"] != first["session_id"], "不同 operator 不共桶"

    bucket = store.get_session(op, first["session_id"])
    assert bucket is not None
    assert bucket["title"] == "usage:oneshot"

    # 两个 operator 各只有一条合成桶会话。
    assert len([s for s in store.list_sessions(op) if s["title"] == "usage:oneshot"]) == 1


def test_合成桶复用旧版随机id的会话() -> None:
    """换成确定性 id 之前建的合成桶（随机 id）必须继续被找到复用，不能因为
    取 id 的方式变了就晾在一边、另起一条确定性 id 的新桶。"""
    import tempfile

    from awb_common.store.usage import synthetic_usage_session_title

    store = sqlite_node_store(Path(tempfile.mkdtemp(prefix="awb-bind-")) / "ops")
    op = _operator(store)
    ws = store.create_workspace(op, "default")
    title = synthetic_usage_session_title(INTERNAL_ONESHOT_SOURCE)
    legacy = store.create_session(op, ws, title=title, engine="claude")

    result = store.record_usage(op, input_tokens=1, source=INTERNAL_ONESHOT_SOURCE, engine="codex")

    assert result["session_id"] == legacy["id"]
    assert len([s for s in store.list_sessions(op) if s["title"] == title]) == 1


def test_合成桶建桶撞主键时回查已存在的那条而不是报错() -> None:
    """两次「查无 → 建」的建桶步骤撞同一个确定性主键时，要回查复用赢的那条，
    不能把 IntegrityError 直接甩给调用方（更不能建出第二条）。用一个在真正
    insert 前抢先插入同 id 竞争行的 create_session 包装，确定性地复现
    「SELECT 都没查到、两边都要建」这个竞态窗口，不依赖真线程调度。"""
    import tempfile

    from awb_common.store.models import SessionRow
    from awb_common.store.types import _now

    store = sqlite_node_store(Path(tempfile.mkdtemp(prefix="awb-bind-")) / "ops")
    op = _operator(store)

    original_create_session = store.create_session
    calls = {"n": 0}

    def _racy_create_session(operator, workspace, *, title="", engine="claude", session_id=None):
        calls["n"] += 1
        # 模拟另一个并发调用者已经用同一个确定性 id 抢先建好了桶。
        with store._session() as s:
            s.add(
                SessionRow(
                    id=session_id,
                    operator_id=operator.id,
                    workspace_id=workspace.id,
                    title=title,
                    engine=engine,
                    resume_id=None,
                    status="idle",
                    created_at=_now(),
                    updated_at=_now(),
                )
            )
        return original_create_session(operator, workspace, title=title, engine=engine, session_id=session_id)

    store.create_session = _racy_create_session  # type: ignore[method-assign]

    result = store._ensure_synthetic_usage_session(op, INTERNAL_ONESHOT_SOURCE, "claude")

    assert calls["n"] == 1  # 真撞上了主键，不是侥幸没触发竞态
    title = "usage:" + INTERNAL_ONESHOT_SOURCE
    rows = [s for s in store.list_sessions(op) if s["title"] == title]
    assert len(rows) == 1
    assert result == rows[0]["id"]


def test_辅助调用缺engine拒绝() -> None:
    """辅助调用没有会话行可派生 engine，缺了必须拒绝，绝不默认成 claude。"""
    import tempfile

    store = sqlite_node_store(Path(tempfile.mkdtemp(prefix="awb-bind-")) / "ops")
    op = _operator(store)

    with pytest.raises(ValueError, match="engine is required"):
        store.record_usage(op, input_tokens=1, source=INTERNAL_ONESHOT_SOURCE)
    assert _turn_count(store) == 0
