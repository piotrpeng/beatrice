"""RPC 以 operator 身份访问文件（awb_common.fs_identity）。

节点以 root 运行；operator 能改自己目录里的任何一级，root 按路径读写就可能顺着软链落到别人的目录。
RPC 入口把线程的文件身份换成 operator 之后，由内核按普通用户检查。

带 ``needs_root`` 的用例要在节点容器里以 root 跑（开发机不是 root，自动跳过）：
``docker exec kwork-node-a sh -c 'cd /opt/awb && python -m pytest -q tests/test_fs_identity.py'``。
"""

from __future__ import annotations

import os
import platform
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace

import pytest

from awb_common import fs_identity
from awb_common.ownership import chown_tree_to_operator, repair_ssh_tree_to_operator, write_operator_file
from awb_node.rpc import OPERATOR_FS_RPC_METHODS, PLATFORM_RPC_METHODS, RpcRouter

needs_root = pytest.mark.skipif(
    platform.system() != "Linux" or os.geteuid() != 0, reason="切换文件身份要在 Linux 上以 root 跑"
)

A, B = 39001, 39002


@pytest.fixture()
def trees():
    """A、B 两个 operator 的个人目录（0700，各归各），B 里放一个哨兵文件。

    不用 pytest 的 tmp_path：它的上级目录是 root 0700，A 连自己的目录都进不去，用例会因为错的原因通过。
    """
    import shutil
    import tempfile

    base = Path(tempfile.mkdtemp(prefix="acc-fsid-", dir="/tmp"))
    os.chmod(base, 0o755)
    a, b = base / "a", base / "b"
    for root, uid in ((a, A), (b, B)):
        root.mkdir(mode=0o700)
        os.chown(root, uid, uid)
    secret = b / "secret"
    secret.write_text("B-SECRET")
    os.chown(secret, B, B)
    os.chmod(secret, 0o600)
    yield a, b, secret
    shutil.rmtree(base)


def _ctx(uid: int) -> SimpleNamespace:
    return SimpleNamespace(operator=SimpleNamespace(unix_uid=uid, unix_gid=uid, username=f"u{uid}"))


def _router_with(method: str, handler, monkeypatch) -> RpcRouter:
    router = RpcRouter(object(), settings=object())
    router._methods[method] = handler
    monkeypatch.setattr("awb_node.rpc.OPERATOR_FS_RPC_METHODS", OPERATOR_FS_RPC_METHODS | {method})
    return router


@needs_root
def test_rpc_handlers_cannot_follow_links_into_another_operator(trees, monkeypatch) -> None:
    a, b, secret = trees
    (a / "link").symlink_to(secret)
    (a / "dirlink").symlink_to(b)
    os.chown(a / "link", A, A, follow_symlinks=False)

    def read(ctx, params):
        return Path(params["path"]).read_text()

    router = _router_with("acc_read", read, monkeypatch)
    mine = a / "mine"
    mine.write_text("A-OWN")
    os.chown(mine, A, A)
    assert router.dispatch(_ctx(A), "acc_read", {"path": str(mine)}) == "A-OWN"  # 自己的文件照常读得到
    for path in (a / "link", a / "dirlink" / "secret", secret):
        with pytest.raises(PermissionError):
            router.dispatch(_ctx(A), "acc_read", {"path": str(path)})
    # 线程回到 root：同一线程之后照样读得到
    assert secret.read_text() == "B-SECRET"


@needs_root
def test_files_created_in_a_handler_belong_to_the_operator_without_chown(trees, monkeypatch) -> None:
    a, _, _ = trees

    def write(ctx, params):
        Path(params["path"]).write_text("x")
        return os.stat(params["path"]).st_uid

    assert _router_with("acc_write", write, monkeypatch).dispatch(_ctx(A), "acc_write", {"path": str(a / "new")}) == A


@needs_root
def test_root_chown_walk_cannot_be_redirected_into_another_tree(trees) -> None:
    """repair 以 root 改属主：A 在自己的树里放指向 B 的软链，B 的属主不能变（OWN-001 / OWN-002）。"""
    a, b, secret = trees
    ssh = a / "ssh"
    ssh.mkdir()
    (ssh / "to-b").symlink_to(b)
    (a / "sshlink").symlink_to(b)
    chown_tree_to_operator(a, uid=A, gid=A)
    repair_ssh_tree_to_operator(ssh, uid=A, gid=A)
    repair_ssh_tree_to_operator(a / "sshlink", uid=A, gid=A)  # 根本身是软链：整个不修
    assert (os.stat(b).st_uid, os.stat(secret).st_uid) == (B, B)
    assert not (b / "keys").exists()


@needs_root
def test_write_refuses_a_fifo_without_blocking(trees) -> None:
    """检查之后叶子被换成没人读的 FIFO：写入立刻失败，不把 RPC 线程挂住（OWN-003）。"""
    a, _, _ = trees
    os.mkfifo(a / "pipe")
    fd = os.open(a, os.O_RDONLY | os.O_DIRECTORY)
    try:
        with pytest.raises(OSError):
            write_operator_file(fd, "pipe", b"payload", uid=A, gid=A)
    finally:
        os.close(fd)


@needs_root
def test_threads_started_inside_operator_context_start_as_root(trees) -> None:
    """降权线程里第一次往线程池提交任务，新建的 worker 不能继承 operator 身份去服务别人。"""
    _, _, secret = trees
    fs_identity.install_thread_reset()
    pool = ThreadPoolExecutor(max_workers=1)
    try:
        with fs_identity.as_operator(A, A):
            future = pool.submit(lambda: secret.read_text())
        assert future.result(timeout=10) == "B-SECRET"
    finally:
        pool.shutdown()


@needs_root
def test_other_threads_keep_root_while_one_thread_is_switched(trees) -> None:
    _, _, secret = trees
    started, done = threading.Event(), threading.Event()
    seen: dict[str, str] = {}

    def other() -> None:
        started.wait(5)
        seen["other"] = secret.read_text()
        done.set()

    t = threading.Thread(target=other)
    t.start()
    with fs_identity.as_operator(A, A):
        started.set()
        done.wait(5)
        with pytest.raises(PermissionError):
            secret.read_text()
    t.join()
    assert seen["other"] == "B-SECRET"


def test_every_rpc_method_is_classified_exactly_once() -> None:
    """每个 RPC 都要想清楚：读写 operator 目录（以 operator 身份）还是平台操作（root）。漏分类就红。"""
    methods = set(RpcRouter(object(), settings=object())._methods)
    assert not (OPERATOR_FS_RPC_METHODS & PLATFORM_RPC_METHODS)
    assert methods - OPERATOR_FS_RPC_METHODS - PLATFORM_RPC_METHODS == set()
    assert (OPERATOR_FS_RPC_METHODS | PLATFORM_RPC_METHODS) - methods == set()


def test_dispatch_switches_identity_only_for_operator_fs_methods(monkeypatch) -> None:
    entered: list[tuple[int, int]] = []

    class Recorder:
        def __init__(self, uid, gid):
            entered.append((uid, gid))

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    monkeypatch.setattr(fs_identity, "as_operator", Recorder)
    router = RpcRouter(object(), settings=object())
    router._methods["fs_read"] = lambda ctx, params: "ok"
    router._methods["model_list"] = lambda ctx, params: "ok"
    router.dispatch(_ctx(A), "fs_read", {})
    router.dispatch(_ctx(A), "model_list", {})
    assert entered == [(A, A)]
