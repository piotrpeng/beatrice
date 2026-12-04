"""operator_usage 的 history 口径：桌面「设置 → 用量历史」按引擎、按会话的两组数据。"""

from __future__ import annotations

import sys
import time
import tempfile
from pathlib import Path

from awb_common.store.usage import INTERNAL_ONESHOT_SOURCE

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from test_mysql_util import store_for_test  # noqa: E402


def test_history_按引擎与按会话出数_不含内部辅助调用() -> None:
    store = store_for_test(Path(tempfile.mkdtemp(prefix="awb-usage-history-")) / "ops")
    op = store.create_operator("usagehistory", "UsageHistory")
    ws = store.create_workspace(op, "default")
    cc = store.create_session(operator=op, workspace=ws, title="claude 任务", engine="claude")
    cx = store.create_session(operator=op, workspace=ws, title="codex 任务", engine="codex")
    store.record_usage(op, input_tokens=100, output_tokens=10, cache_read_tokens=5,
                       model="claude-x[1m]", session_id=cc["id"], resume_id="uuid-cc")
    store.record_usage(op, input_tokens=40, model="gpt-y", session_id=cx["id"], resume_id="thread-cx")
    store.record_usage(op, input_tokens=9000, source=INTERNAL_ONESHOT_SOURCE, engine="codex")

    data = store.operator_usage("usagehistory", days=280, slim=True, history=True)
    assert data is not None
    # 页面只读这三组，日/小时序列不查也不发。
    assert not {"daily", "daily_by_model", "hourly", "hourly_by_model"} & set(data)

    by_engine = {(r["engine"], r["model"]): r["total_tokens"] for r in data["daily_by_engine_model"]}
    assert by_engine == {("claude", "claude-x"): 115, ("codex", "gpt-y"): 40}

    tasks = {t["session_id"]: t for t in data["tasks"]}
    assert set(tasks) == {cc["id"], cx["id"]}
    assert tasks[cc["id"]]["title"] == "claude 任务"
    assert tasks[cc["id"]]["model"] == "claude-x"
    assert tasks[cx["id"]]["engine"] == "codex"
    assert tasks[cx["id"]]["resume_id"] == "thread-cx"
    assert tasks[cx["id"]]["last_active_at"]
    assert {(r["session_id"], r["total_tokens"]) for r in data["task_daily"]} == {
        (cc["id"], 115), (cx["id"], 40),
    }

    # 不带 history 时载荷保持原样，旧客户端口径不变。
    plain = store.operator_usage("usagehistory", days=30, slim=True)
    assert not {"daily_by_engine_model", "task_daily", "tasks"} & set(plain)


def test_每一轮记下当时的认证模式_任务取最后一轮的() -> None:
    """供应商列靠它：Claude / Codex 各自的认证模式是平台设置，管理员随时能切，
    所以必须在记账那一刻按引擎落进 turns，事后再查当前模式会把切换前的轮次标错。"""
    from awb_common.engine.engine_auth import mode_key

    store = store_for_test(Path(tempfile.mkdtemp(prefix="awb-usage-auth-")) / "ops")
    op = store.create_operator("usageauth", "UsageAuth")
    ws = store.create_workspace(op, "default")
    cc = store.create_session(operator=op, workspace=ws, title="cc", engine="claude")
    cx = store.create_session(operator=op, workspace=ws, title="cx", engine="codex")

    # 没设置时两个引擎都是网关。
    store.record_usage(op, input_tokens=1, model="claude-x", session_id=cc["id"])
    store.record_usage(op, input_tokens=1, model="gpt-y", session_id=cx["id"])
    time.sleep(1.1)  # created_at 精确到秒，隔开才分得出哪一轮在后
    # 只把 Codex 切到订阅：Claude 不受影响。
    store.set_platform_setting(mode_key("codex"), {"mode": "claude_subscription"}, updated_by="t")
    store.record_usage(op, input_tokens=1, model="gpt-y", session_id=cx["id"])
    store.record_usage(op, input_tokens=1, model="claude-x", session_id=cc["id"])

    data = store.operator_usage("usageauth", days=30, slim=True, history=True)
    tasks = {t["session_id"]: t for t in data["tasks"]}
    assert tasks[cc["id"]]["auth_mode"] == "gateway"
    assert tasks[cx["id"]]["auth_mode"] == "claude_subscription"
