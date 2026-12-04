"""daemon 启动锁按 operator 分：A 卡在冷启动时，B 的 ensure_daemon 不排队。"""

from __future__ import annotations

import threading
from pathlib import Path

import pytest

from awb_node.session.ccmgr import CcMgrHost
from awb_node.session.codex_host import CodexHost
from awb_node.session.spawn_locks import OperatorSpawnLocks


@pytest.mark.parametrize("host_type", [CcMgrHost, CodexHost])
def test_ensure_daemon_locks_per_operator(host_type: type, monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    host = object.__new__(host_type)
    host._spawn_locks = OperatorSpawnLocks()
    host.update_gate = None
    monkeypatch.setattr(host_type, "enabled", property(lambda self: True))
    monkeypatch.setattr(host, "socket_path", lambda op_id, op: tmp_path / f"{op_id}.sock")
    monkeypatch.setattr(host, "_daemon_running", lambda op_id, op: True)
    if host_type is CodexHost:  # codex 连平台侧目录里的真 socket，不经 socket_path
        monkeypatch.setattr(host, "control_socket", lambda op_id: tmp_path / f"{op_id}.sock")

    def ensure_in_thread(op_id: str) -> threading.Event:
        done = threading.Event()
        threading.Thread(target=lambda: (host.ensure_daemon(op_id), done.set()), daemon=True).start()
        return done

    with host._spawn_locks.lock("op_a"):  # 模拟 op_a 正在冷启动
        assert ensure_in_thread("op_b").wait(2), "别的 operator 不该等 op_a 的启动锁"
        same = ensure_in_thread("op_a")
        assert not same.wait(0.2), "同一 operator 必须串行"
    assert same.wait(2)


def test_all_takes_every_lock_and_releases() -> None:
    locks = OperatorSpawnLocks()
    with locks.all(["b", "a", "b"]):
        assert locks.lock("a").locked() and locks.lock("b").locked()
    assert not locks.lock("a").locked() and not locks.lock("b").locked()
