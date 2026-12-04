"""删号 / 停用前先收掉数字员工在节点上的 Team 运行：否则运行线程收尾时按旧账号把个人目录建回来。"""

from __future__ import annotations

import threading
from types import SimpleNamespace

from awb_common.admin import admin_service
from awb_node.team.runner import TeamRunner


class FakeExecution(threading.Thread):
    """取消前一直跑着；取消后再过一会儿才结束，模拟运行线程的收尾。"""

    def __init__(self, user_id: str) -> None:
        super().__init__(daemon=True)
        self.payload = {"employee": {"user_id": user_id}}
        self.cancelled = threading.Event()
        self.finished = False

    def cancel(self) -> None:
        self.cancelled.set()

    def run(self) -> None:
        self.cancelled.wait(10)
        threading.Event().wait(0.2)
        self.finished = True


def test_stop_operator_cancels_and_waits_only_for_that_employee() -> None:
    runner = TeamRunner(resources=lambda: None, settings=SimpleNamespace(), store=None, ccmgr=None, codex=None, credential="")
    mine, other = FakeExecution("user_emp"), FakeExecution("user_other")
    runner.executions = {"r1": mine, "r2": other}
    mine.start()
    other.start()
    runner.stop_operator(SimpleNamespace(id="op_1", name="user_emp"))
    assert mine.finished, "没等运行线程收尾就返回了"
    assert not other.cancelled.is_set(), "别的数字员工的运行被误停"
    other.cancel()


def test_stop_runtime_calls_hooks_before_engines() -> None:
    calls: list[str] = []
    ccmgr = SimpleNamespace(stop_daemon=lambda op_id: calls.append("ccmgr") or True)
    admin_service.OPERATOR_STOP_HOOKS.append(lambda op: calls.append(f"hook:{op.id}"))
    try:
        admin_service.AdminService._stop_operator_runtime(SimpleNamespace(ccmgr=ccmgr, codex=None),
                                                          SimpleNamespace(id="op_1"))
    finally:
        admin_service.OPERATOR_STOP_HOOKS.pop()
    assert calls == ["hook:op_1", "ccmgr"]
