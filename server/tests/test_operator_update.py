"""update_operator 的字段写入。

display_name 曾经把 op.name（也就是 CP 的 user_id）写进 display_name 列，改名
永远不生效、管理端和 whoami 一律显示 user_… —— 没有任何用例盯着，一直没人发现。
"""

from __future__ import annotations

from contextlib import contextmanager
from typing import Any

from awb_common.store.base import Store
from awb_common.store.types import Operator


class _FakeSession:
    def __init__(self, calls: list[Any]) -> None:
        self._calls = calls

    def execute(self, stmt: Any, params: Any = None) -> None:
        self._calls.append(stmt)


def _store_with_capture(op: Operator) -> tuple[Store, list[Any]]:
    store = Store.__new__(Store)  # 不连库：只测语句怎么拼
    calls: list[Any] = []

    @contextmanager
    def fake_session():
        yield _FakeSession(calls)

    store._session = fake_session  # type: ignore[method-assign]
    store.get_operator_by_name = lambda _n: op  # type: ignore[method-assign]
    store.get_operator = lambda _i: op  # type: ignore[method-assign]
    return store, calls


def _op() -> Operator:
    return Operator(
        id="op_1",
        name="user_abc123",  # 节点侧 operator.name 就是 CP 的 user_id
        display_name="旧名",
        personal_root="/data/operators/alice",
        created_at="2026-01-01T00:00:00+08:00",
    )


def test_update_operator_writes_the_given_display_name() -> None:
    store, calls = _store_with_capture(_op())
    store.update_operator("op_1", display_name="Alice")
    stmt = next(s for s in calls if str(s).startswith("UPDATE operators SET"))
    params = stmt.compile().params
    assert params["display_name"] == "Alice"
    assert "user_abc123" not in params.values()


def test_update_operator_quota_only_leaves_display_name_alone() -> None:
    store, calls = _store_with_capture(_op())
    store.update_operator("op_1", workspace_quota_bytes=1024)
    stmt = next(s for s in calls if str(s).startswith("UPDATE operators SET"))
    assert "display_name" not in str(stmt)
    assert stmt.compile().params["workspace_quota_bytes"] == 1024
