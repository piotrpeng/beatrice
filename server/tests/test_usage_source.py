"""记账来源标签：写进 note 的格式和过滤用的 LIKE 模式必须对得上。

用户可见口径（桌面用量页、5 小时额度）靠 note 里的来源标签把平台内部的辅助调用
排除掉。两边一旦漂开，过滤会**静默失效**——辅助用量重新出现在用户账上、重新啃
用户额度，不报错、没人发现。这条测试把写和读钉在一起。
"""

from __future__ import annotations

import re
import sys
import tempfile
from pathlib import Path

from awb_common.store.types import _days_ago_iso
from awb_common.store.usage import (
    INTERNAL_ONESHOT_SOURCE,
    USER_TURN_NOTE_LIKE,
    USER_TURN_SOURCE,
    _USER_TURNS_ONLY,
    usage_note,
)

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from test_mysql_util import store_for_test  # noqa: E402


def like(pattern: str, value: str) -> bool:
    """MySQL LIKE 的最小实现：只有 ``%`` 和 ``_`` 是通配符。"""
    rx = "".join(
        "." if ch == "_" else ".*" if ch == "%" else re.escape(ch) for ch in pattern
    )
    return re.fullmatch(rx, value, re.DOTALL) is not None


def matches_user_turn(note: str) -> bool:
    return like(USER_TURN_NOTE_LIKE, note)


def test_user_turn_note_matches() -> None:
    assert matches_user_turn(usage_note(USER_TURN_SOURCE))


def test_user_turn_note_matches_with_session_suffixes() -> None:
    note = usage_note(USER_TURN_SOURCE, "desk_abc", "11111111-2222-3333-4444-555555555555")
    assert matches_user_turn(note)


def test_session_label_follows_engine() -> None:
    """codex 的会话标识是 app-server 的 threadId,不是 Claude 的 --resume uuid。

    标成 ``claude_session=`` 会让管理端照着去查一条不存在的 Claude 会话。
    两种引擎的 note 都必须仍然算用户对话(额度过滤不受标签影响)。
    """
    thread = "11111111-2222-3333-4444-555555555555"
    claude_note = usage_note(USER_TURN_SOURCE, "desk_abc", thread)
    codex_note = usage_note(USER_TURN_SOURCE, "desk_abc", thread, "codex")
    assert f"claude_session={thread}" in claude_note
    assert f"codex_session={thread}" in codex_note
    assert "claude_session" not in codex_note
    assert matches_user_turn(claude_note)
    assert matches_user_turn(codex_note)


def test_oneshot_note_is_excluded() -> None:
    assert not matches_user_turn(usage_note(INTERNAL_ONESHOT_SOURCE))


def test_future_internal_source_is_excluded_by_default() -> None:
    """白名单方向：以后新增的内部来源不用回来改口径就自动被排除。"""
    for source in ("embedding", "memory-review", "cc-mgr-internal"):
        assert not matches_user_turn(usage_note(source)), source


def test_sql_fragment_keeps_like_pattern_verbatim() -> None:
    """拼进 ``text()`` 的片段必须原样带着模式，``%`` 不能翻倍。

    DBAPI 那层的百分号转义由 SQLAlchemy 按方言处理。这里自己再翻一遍会让模式变成
    ``%%source=cc-mgr]%%``，一行都匹配不上——不报错，用量口径静默变成 0。
    """
    assert _USER_TURNS_ONLY == f" AND note LIKE '{USER_TURN_NOTE_LIKE}'"
    assert "%%" not in _USER_TURNS_ONLY


def test_额度口径在真库上只算用户对话() -> None:
    """字符串比对挡不住 DBAPI 那层的百分号转义，得真跑一次。

    模式被多转义一次不会报错，只会一行都匹配不上——额度静默变成永远用不完。
    """
    store = store_for_test(Path(tempfile.mkdtemp(prefix="awb-usage-source-")) / "ops")
    op = store.create_operator("usagesource", "UsageSource")
    sess = store.create_session(operator=op, workspace=store.create_workspace(op, "default"))
    store.record_usage(
        op, input_tokens=100, output_tokens=10, session_id=sess["id"], source=USER_TURN_SOURCE
    )
    store.record_usage(op, input_tokens=7000, source=INTERNAL_ONESHOT_SOURCE, engine="codex")

    since = _days_ago_iso(1)
    assert store.token_usage_since(op.id, since) == 110
    assert store.token_usage_since_all(since)[op.id] == 110
    # slim 是桌面用量页的口径，同样只该看见用户自己的对话。
    slim = store.operator_usage("usagesource", days=2, slim=True)
    assert sum(d["total_tokens"] for d in slim["daily"]) == 110
    # 管理端全量口径照旧带上内部调用。
    full = store.operator_usage("usagesource", days=2, slim=False)
    assert full["totals"]["total_tokens"] == 7110
