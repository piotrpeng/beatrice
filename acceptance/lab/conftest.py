from __future__ import annotations

import fcntl
import os
import signal
import sys
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Callable, Iterator

import pytest

sys.path.insert(0, str(Path(__file__).parent))

from lab import CP_URL, Cp, Node, TmpAccount, acc_name, http  # noqa: E402
from sweep import sweep  # noqa: E402

#: 单条用例（不含收尾）的时限，秒。快档 180、每周档 600；标了 slow(秒数) 的用例按自己的。
CASE_TIMEOUT = int(os.environ.get("ACC_CASE_TIMEOUT", "600"))
#: 收尾（fixture teardown）的时限，秒。
TEARDOWN_TIMEOUT = 120


def pytest_configure(config: pytest.Config) -> None:
    config.addinivalue_line("markers", "case(id): 对应 acceptance/用例清单.md 里的编号")
    config.addinivalue_line("markers", "weekly: 只在每周全量和发版前跑")
    config.addinivalue_line("markers", "slow(seconds): 要等很久的用例，放到最后跑，时限按给定秒数")


def pytest_collection_modifyitems(items: list[pytest.Item]) -> None:
    # 长等待的用例排到最后：卡住了也不耽误别的用例出结果。
    items.sort(key=lambda item: item.get_closest_marker("slow") is not None)


def _unhealthy() -> str | None:
    """CP 和公用账号的节点都能连上、能登录，返回 None；否则返回原因。"""
    try:
        r = http("GET", f"{CP_URL}/ready", timeout=5)
        if r.status != 200:
            return f"控制面 /ready 返回 {r.status}"
        node = Cp().login()
        r = http("GET", f"{node.url}/ready", timeout=5)
        if r.status != 200:
            return f"节点 {node.url} /ready 返回 {r.status}"
    except Exception as e:  # noqa: BLE001 —— 连不上、登录失败都算环境不可用
        return f"{type(e).__name__}: {e}"
    return None


def _check_env() -> None:
    """环境坏了就整轮停下，不让后面每条用例各自等到超时。"""
    reason = _unhealthy()
    if reason:
        time.sleep(10)  # 容器重启、网络抖一下，给一次机会
        reason = _unhealthy()
    if reason:
        pytest.exit(f"环境不可用，停止本轮：{reason}", returncode=3)


#: 整轮持有的 lab 锁；进程退出时系统自动释放。
_lab_lock = None


def _take_lab_lock() -> None:
    """lab 只有一套：整轮用例期间持有 lab 锁。重建 lab 的 ci/lab_deploy.sh 抢的是同一把，会等这轮跑完。

    等满 ACC_LOCK_WAIT 秒（默认 1800）仍拿不到就以 75 退出：这是「没跑」，不是失败。
    """
    global _lab_lock
    # 外层脚本已经整段持有 lab 锁（例如「切到开发分支 → 重建 → 跑用例 → 切回 Kwork 重建」一气呵成），
    # 这里再抢会和自己死锁；由外层声明 ACC_LOCK_HELD=1。
    if os.environ.get("ACC_LOCK_HELD") == "1":
        return
    locks = Path.home() / ".kwork-locks"
    locks.mkdir(exist_ok=True)
    owner = locks / "lab.owner"
    wait = int(os.environ.get("ACC_LOCK_WAIT", "1800"))
    f = open(locks / "lab.lock", "a")
    try:
        fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        who = owner.read_text(encoding="utf-8").strip() if owner.exists() else "未知"
        print(f"\nlab 正被占用：{who}；排队等待，最多 {wait} 秒", flush=True)
        deadline = time.monotonic() + wait
        while True:
            time.sleep(5)
            try:
                fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    pytest.exit(f"等了 {wait} 秒 lab 仍被占用，本轮没跑", returncode=75)
    who = os.environ.get("ACC_LOCK_OWNER") or os.environ.get("CI_JOB_URL") or "未署名的手动运行"
    owner.write_text(f"{who}（{time.strftime('%m-%d %H:%M')} 起，跑用例）\n", encoding="utf-8")
    _lab_lock = f


def pytest_sessionstart(session: pytest.Session) -> None:
    if session.config.option.collectonly:  # 只收集不跑：不碰 lab（不抢锁、不改设置）
        return
    _take_lab_lock()
    _check_env()
    if os.environ.get("ACC_SWEEP") == "1":
        cp = Cp()
        try:
            gone = sweep(cp, cp.login())
        except Exception as e:  # noqa: BLE001 —— 管理接口都用不了，后面的用例也跑不起来
            pytest.exit(f"环境不可用，开跑前清扫失败：{e}", returncode=3)
        if gone:
            print("\n开跑前清掉了之前留下的数据：\n  " + "\n  ".join(gone))


def pytest_sessionfinish(session: pytest.Session, exitstatus: int) -> None:
    if session.config.option.collectonly:
        return
    if os.environ.get("ACC_SWEEP") != "1" or exitstatus == 3:
        return
    cp = Cp()
    gone = sweep(cp, cp.login())
    if gone:
        print("\n用例跑完还有遗留（已清掉），有用例没收拾干净，本轮判失败：\n  " + "\n  ".join(gone))
        session.exitstatus = 1


@contextmanager
def _time_limit(seconds: int, what: str) -> Iterator[None]:
    def expire(*_: object) -> None:
        raise TimeoutError(f"{what}超过 {seconds} 秒上限")

    old = signal.signal(signal.SIGALRM, expire)
    signal.alarm(seconds)
    try:
        yield
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, old)


def _limit(item: pytest.Item) -> int:
    slow = item.get_closest_marker("slow")
    return int(slow.args[0]) if slow and slow.args else CASE_TIMEOUT


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_setup(item: pytest.Item) -> Iterator[None]:
    _check_env()
    with _time_limit(_limit(item), "用例准备"):
        yield


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_call(item: pytest.Item) -> Iterator[None]:
    with _time_limit(_limit(item), "用例"):
        yield


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_teardown(item: pytest.Item) -> Iterator[None]:
    with _time_limit(TEARDOWN_TIMEOUT, "用例收尾"):
        yield


@pytest.fixture(scope="session")
def cp() -> Cp:
    return Cp()


@pytest.fixture(scope="session")
def me(cp: Cp) -> Node:
    """公用测试账号 marcus 在自己归属节点上的会话。"""
    return cp.login()


@pytest.fixture
def tmp_account(cp: Cp) -> Iterator[Callable[..., TmpAccount]]:
    made: list[TmpAccount] = []

    def make(node_id: str = "node_a") -> TmpAccount:
        acct = TmpAccount(cp, node_id)
        made.append(acct)
        return acct

    yield make
    for acct in made:
        acct.delete()


@pytest.fixture
def workspace(me: Node) -> Iterator[str]:
    """marcus 名下的临时 AWB 工作区，返回工作区名。"""
    name = acc_name("ws")
    me.must("workspace_create", {"name": name})
    yield name
    me.rpc("workspace_delete", {"name": name, "confirm_name": name})
