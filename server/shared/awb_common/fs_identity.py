"""线程级文件身份：root 进程里让「当前线程」按 operator 的权限读写文件。

节点以 root 运行。root 拿着路径操作 operator 自己能改的目录时，operator 只要把某一级换成软链，
root 就会顺着它读写到别人的目录（隔离不变量 1 / 4）。路径检查和 fd 逐级打开都只能一处处补。
这里换一个思路：操作 operator 目录前，把当前线程的文件系统身份（fsuid / fsgid / 附加组）换成该
operator。之后每一次 open / mkdir / unlink / chown 都由内核按普通用户检查——软链指到别人 0700
的目录只会 ``EACCES``，新建的文件天生归 operator，不用再事后 chown。

- Linux 上 fsuid / fsgid / 附加组都是**每个线程**各自一份（``setfsuid`` 不像 ``setuid`` 那样被
  glibc 广播到全进程；附加组直接走 ``SYS_setgroups`` 系统调用，同样绕开广播）。
  所以只影响当前线程，线程池里别的请求不受影响。
- fsuid 从 0 换成非 0 时，内核把 CAP_DAC_OVERRIDE / CAP_CHOWN / CAP_FOWNER 等文件能力从有效集里
  拿掉，换回 0 时恢复；euid 不变，起进程、setuid 这类非文件能力不受影响。
- 子进程 fork 时继承线程身份。要以 root 起进程（bwrap、setuid 降权）的地方用 :func:`as_root`
  包住。
- 非 root 进程（开发机、单测）或非 Linux：什么都不做。那些场景没有多租户边界。

换回 root 失败意味着这个线程以后会拿着错误身份服务别人的请求，直接终止进程，不带病运行。
"""

from __future__ import annotations

import ctypes
import functools
import logging
import os
import platform
import threading
from contextlib import contextmanager
from typing import Any, Callable, Iterator, TypeVar

_F = TypeVar("_F", bound=Callable[..., Any])

log = logging.getLogger("awb.fs_identity")

#: ``SYS_setgroups`` 系统调用号（glibc 的 ``setgroups`` 会广播到全进程，必须绕开）。
_SYS_SETGROUPS = {"x86_64": 116, "amd64": 116, "aarch64": 159, "arm64": 159}

_local = threading.local()
_libc: ctypes.CDLL | None = None
_root_groups: list[int] | None = None


def _enabled() -> bool:
    return os.name == "posix" and platform.system() == "Linux" and os.geteuid() == 0


def enabled() -> bool:
    """这个进程会不会真的切身份（Linux + root）。"""
    return _enabled()


def _lib() -> ctypes.CDLL:
    global _libc
    if _libc is None:
        _libc = ctypes.CDLL(None, use_errno=True)
    return _libc


def _setgroups_thread(groups: list[int]) -> None:
    nr = _SYS_SETGROUPS.get(platform.machine().lower())
    if nr is None:
        raise OSError(f"fs_identity: unsupported architecture {platform.machine()}")
    arr = (ctypes.c_uint * max(len(groups), 1))(*groups)
    if _lib().syscall(ctypes.c_long(nr), ctypes.c_size_t(len(groups)), arr) != 0:
        err = ctypes.get_errno()
        raise OSError(err, f"setgroups failed: {os.strerror(err)}")


def _setfs(uid: int, gid: int) -> None:
    lib = _lib()
    # gid 先换：fsuid 一旦不是 0，就没有能力再改 fsgid 了。
    lib.setfsgid(ctypes.c_uint(gid))
    lib.setfsuid(ctypes.c_uint(uid))
    # setfsuid / setfsgid 不报错，只返回旧值；传 -1（无效值）可读回当前值来核对。
    cur_gid = lib.setfsgid(ctypes.c_uint(0xFFFFFFFF))
    cur_uid = lib.setfsuid(ctypes.c_uint(0xFFFFFFFF))
    if (cur_uid, cur_gid) != (uid, gid):
        raise OSError(f"fs_identity: wanted fsuid/fsgid {uid}/{gid}, got {cur_uid}/{cur_gid}")


def _root_group_list() -> list[int]:
    """root 的附加组：按系统账号算，不读当前线程（当前线程可能正是降过权的）。"""
    global _root_groups
    if _root_groups is None:
        import pwd

        _root_groups = os.getgrouplist(pwd.getpwuid(0).pw_name, 0)
    return _root_groups


def _current() -> tuple[int, int, list[int]] | None:
    """当前线程已切换的身份；None 表示 root。"""
    return getattr(_local, "ident", None)


def _apply(ident: tuple[int, int, list[int]] | None) -> None:
    if ident is None:
        # 先回到 root（才有能力改附加组），再恢复附加组。
        _setfs(0, 0)
        _setgroups_thread(_root_group_list())
    else:
        uid, gid, groups = ident
        if _current() is not None:
            _setfs(0, 0)
        _setgroups_thread(groups)
        _setfs(uid, gid)
    _local.ident = ident


def _switch(ident: tuple[int, int, list[int]] | None) -> Iterator[None]:
    if not _enabled():
        yield
        return
    previous = _current()
    if previous == ident:
        yield
        return
    _apply(ident)
    try:
        yield
    finally:
        try:
            _apply(previous)
        except BaseException:  # pragma: no cover - kernel refused to restore
            log.critical("fs_identity: cannot restore thread identity, aborting", exc_info=True)
            os._exit(70)


@contextmanager
def as_operator(uid: int | None, gid: int | None) -> Iterator[None]:
    """在这个 with 块里，当前线程按 ``uid:gid``（无附加组）访问文件。

    uid / gid 缺失时拒绝执行（不默默退回 root）：调用方本来就要求 operator 身份。
    """
    if uid is None or gid is None:
        if not _enabled():
            yield
            return
        raise PermissionError("operator identity required for file access")
    yield from _switch((int(uid), int(gid), []))


@contextmanager
def as_root() -> Iterator[None]:
    """在 :func:`as_operator` 块内临时回到 root：起进程、读平台自己的 root-only 文件时用。

    只包住确实需要 root 的那一步，块内不要按 operator 给的路径读写文件。
    """
    yield from _switch(None)


def root_only(fn: _F) -> _F:
    """装饰器：这个函数访问的是平台自己的 root-only 资源（起进程、daemon socket、节点凭证、
    data_dir 下的文件、修 operator 目录属主），不管调用方当时是什么身份，都以 root 执行。"""

    @functools.wraps(fn)
    def wrapper(*args: Any, **kwargs: Any) -> Any:
        with as_root():
            return fn(*args, **kwargs)

    return wrapper  # type: ignore[return-value]


def current_fs_uid() -> int | None:
    """当前线程切换到的 operator uid；root（或未启用）时为 None。"""
    ident = _current()
    return ident[0] if ident else None


def assert_root_identity() -> None:
    """线程回到线程池前调用：仍是 operator 身份就说明有人漏了恢复，直接终止。"""
    if _enabled() and _current() is not None:  # pragma: no cover - defensive
        log.critical("fs_identity: thread leaked operator identity, aborting")
        os._exit(70)


# ---------------------------------------------------------------------------
# 新线程一律从 root 起步
# ---------------------------------------------------------------------------
#
# Linux 上新线程的身份抄自创建它的线程。降权线程里第一次往线程池提交任务（配额统计、
# spawn 线程、asyncio 默认线程池……）时，新建的 worker 会永久带着这个 operator 的身份，
# 之后却去服务别人的请求。所以每个 Python 线程启动时先把身份重置成 root。

def _reset_new_thread() -> None:
    if not _enabled():
        return
    try:
        _setfs(0, 0)
        _setgroups_thread(_root_group_list())
    except BaseException:  # pragma: no cover - kernel refused
        log.critical("fs_identity: cannot reset new thread to root, aborting", exc_info=True)
        os._exit(70)
    _local.ident = None


def install_thread_reset() -> None:
    """进程启动时调用一次（节点入口）。重复调用无副作用。"""
    if getattr(threading.Thread, "_awb_fs_identity_reset", False):
        return
    original = threading.Thread._bootstrap_inner  # type: ignore[attr-defined]

    def _bootstrap_inner(self: threading.Thread) -> None:
        _reset_new_thread()
        original(self)

    threading.Thread._bootstrap_inner = _bootstrap_inner  # type: ignore[attr-defined]
    threading.Thread._awb_fs_identity_reset = True  # type: ignore[attr-defined]


def assert_code_readable_by_operators(*packages: str) -> None:
    """节点启动自检：降权线程里还会按需 import 模块，代码树必须人人可读（目录 r-x、文件 r--）。

    读不到时 import 只会报 ModuleNotFoundError，表现成零星的 500；这里在启动时就讲清楚哪个文件不对。
    """
    if not _enabled():
        return
    import importlib
    import stat as _stat

    bad: list[str] = []
    for name in packages:
        module = importlib.import_module(name)
        for root in getattr(module, "__path__", []):
            for dirpath, dirnames, filenames in os.walk(root):
                if os.stat(dirpath).st_mode & 0o005 != 0o005:
                    bad.append(dirpath)
                for fname in filenames:
                    if fname.endswith(".py") and not os.stat(os.path.join(dirpath, fname)).st_mode & _stat.S_IROTH:
                        bad.append(os.path.join(dirpath, fname))
    if bad:
        raise RuntimeError(
            "server code must be world-readable (chmod -R a+rX); not readable: " + ", ".join(bad[:5])
            + (f" and {len(bad) - 5} more" if len(bad) > 5 else "")
        )
