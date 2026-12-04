"""Operator 属主与权限修复。

Server 以 root 跑，写出来的文件默认 root:root——operator 下的 Claude 就写不动
自己的工作区。这里的函数在 mkdir/write 之后把属主交还给 operator。

放在 common 是因为节点库、供给、隔离修复都要用，而它们本身不该依赖工作区
文件层。
"""

from __future__ import annotations

import os
import shutil
import stat
import uuid
from pathlib import Path

SSH_KEYS_DIR = "keys"
_DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


def chown_path_to_operator(
    path: Path,
    *,
    uid: int | None,
    gid: int | None,
    mode: int | None = None,
    strict: bool = False,
) -> None:
    """Best-effort chown/chmod so operator Claude (non-root) can write workspace files.

    Server HTTP/RPC runs as root and historically created import uploads as root:root
    644/755 — Claude under isolation then cannot write the workspace cwd and falls
    back to $HOME/docs. Call after mkdir/write when operator uid/gid are known.
    No-op when uid/gid missing or on non-POSIX / permission errors (log not required
    here; callers treat ownership as best-effort hardening).
    """
    if uid is None or gid is None:
        return
    try:
        os.chown(path, int(uid), int(gid), follow_symlinks=False)
        if mode is not None:
            path.chmod(mode, follow_symlinks=False)
    except (AttributeError, NotImplementedError, OSError, TypeError, ValueError):
        if strict:
            raise
        # Windows / unprivileged hosts: skip without failing the write.
        return


def chown_fd_to_operator(
    fd: int,
    *,
    uid: int | None,
    gid: int | None,
    mode: int | None = None,
) -> None:
    """fd-scoped twin of :func:`chown_path_to_operator`.

    Operates on an already-open file descriptor instead of re-resolving a path
    string, so a rename or symlink swap of that path after the caller opened it
    cannot redirect the chown/chmod. Used after O_NOFOLLOW-anchored directory
    creation during archive extraction, where root writes as a concurrent
    operator process races the path between the traversal check and the write.
    """
    if uid is None or gid is None:
        return
    try:
        os.fchown(fd, int(uid), int(gid))
        if mode is not None:
            os.fchmod(fd, mode)
    except (AttributeError, NotImplementedError, OSError, TypeError, ValueError):
        return


def chown_name_to_operator(
    dir_fd: int,
    name: str,
    *,
    uid: int | None,
    gid: int | None,
) -> None:
    """dir_fd-scoped twin of :func:`chown_path_to_operator` for a leaf whose own
    fd the caller no longer holds (e.g. after :func:`os.replace`).

    ``follow_symlinks=False`` means that even if ``name`` was swapped for a
    symlink in the gap between the write and this call, only the symlink itself
    is chowned, never whatever it points at.
    """
    if uid is None or gid is None:
        return
    try:
        os.chown(name, int(uid), int(gid), dir_fd=dir_fd, follow_symlinks=False)
    except (AttributeError, NotImplementedError, OSError, TypeError, ValueError):
        return


def _walk_chown_fd(
    dir_fd: int,
    *,
    uid: int,
    gid: int,
    dir_mode: int | None,
    file_mode: int | None,
    strict: bool,
) -> int:
    """从一个已打开的目录 fd 往下改属主。全程按 fd + 名字操作：

    - 子目录用 ``O_DIRECTORY | O_NOFOLLOW`` 相对父 fd 打开，被换成软链就打不开，只改链接本身；
    - 叶子用 ``fchownat(AT_SYMLINK_NOFOLLOW)`` 改，永远不跟链接；要改权限的普通文件先
      ``O_NOFOLLOW | O_NONBLOCK`` 打开、``fstat`` 确认是普通文件再 ``fchmod``（FIFO 不会卡住）。

    递归过程中 operator 把某一级目录挪走换成软链，也只会影响链接本身，碰不到链接指向的别人的文件。
    """
    count = 0

    def fail(error: OSError) -> None:
        if strict:
            raise error

    try:
        os.fchown(dir_fd, uid, gid)
        if dir_mode is not None:
            os.fchmod(dir_fd, dir_mode)
        count += 1
    except OSError as error:
        fail(error)
    try:
        names = os.listdir(dir_fd)
    except OSError as error:
        fail(error)
        return count
    for name in names:
        try:
            info = os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
        except FileNotFoundError:
            continue
        except OSError as error:
            fail(error)
            continue
        if stat.S_ISDIR(info.st_mode):
            try:
                child = os.open(name, _DIR_FLAGS, dir_fd=dir_fd)
            except OSError:
                # stat 之后被换掉了（软链 / 别的东西）：只改链接本身
                child = None
            if child is not None:
                try:
                    count += _walk_chown_fd(
                        child, uid=uid, gid=gid, dir_mode=dir_mode, file_mode=file_mode, strict=strict,
                    )
                finally:
                    os.close(child)
                continue
        if file_mode is not None and stat.S_ISREG(info.st_mode):
            try:
                leaf = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
            except OSError:
                leaf = None
            if leaf is not None:
                try:
                    if stat.S_ISREG(os.fstat(leaf).st_mode):
                        os.fchown(leaf, uid, gid)
                        os.fchmod(leaf, file_mode)
                        count += 1
                        continue
                except OSError as error:
                    fail(error)
                    continue
                finally:
                    os.close(leaf)
        try:
            os.chown(name, uid, gid, dir_fd=dir_fd, follow_symlinks=False)
            count += 1
        except OSError as error:
            fail(error)
    return count


def _open_tree_root(root: Path, strict: bool) -> int | None:
    """打开要修的树根；根本身是软链（``O_NOFOLLOW``）或不是目录就不修。"""
    try:
        return os.open(root, _DIR_FLAGS)
    except OSError as error:
        if strict and not isinstance(error, FileNotFoundError):
            raise OSError(f"repair root cannot be a symlink or non-directory: {root}") from error
        return None


def chown_tree_to_operator(
    root: Path,
    *,
    uid: int | None,
    gid: int | None,
    strict: bool = False,
) -> int:
    """Recursively chown a tree to the operator without ever following links (fd-anchored)."""
    if uid is None or gid is None:
        return 0
    fd = _open_tree_root(Path(root), strict)
    if fd is None:
        return 0
    try:
        return _walk_chown_fd(fd, uid=int(uid), gid=int(gid), dir_mode=None, file_mode=None, strict=strict)
    finally:
        os.close(fd)


def repair_ssh_tree_to_operator(
    ssh_dir: Path,
    *,
    uid: int | None,
    gid: int | None,
    strict: bool = False,
) -> int:
    """Repair legacy operator SSH ownership and modes (dirs 0700, files 0600) during provision/Doctor.

    ``~/.ssh`` 本身是软链就整个不修（历史上这里会顺着软链把别人的整棵树改成本人属主）。
    ``keys`` 子目录在 ``.ssh`` 的 fd 上建，同样不跟链接。
    """
    if uid is None or gid is None:
        return 0
    fd = _open_tree_root(Path(ssh_dir), strict)
    if fd is None:
        return 0
    try:
        try:
            os.mkdir(SSH_KEYS_DIR, 0o700, dir_fd=fd)
        except FileExistsError:
            pass
        return _walk_chown_fd(fd, uid=int(uid), gid=int(gid), dir_mode=0o700, file_mode=0o600, strict=strict)
    finally:
        os.close(fd)


# ---------------------------------------------------------------------------
# root 往 operator 可写的目录里写东西：逐级 O_NOFOLLOW，不跟软链
# ---------------------------------------------------------------------------
#
# operator 拥有自己的 HOME / state，能把其中任何一级换成指向别处的软链。节点以 root 写这些位置时，
# 按路径的 mkdir / write_text / chmod / rglob 都会跟着软链写到 operator 树外（隔离不变量 4）。
# 下面这组函数一律从一个可信的根目录 fd 出发，逐级 ``openat(O_NOFOLLOW)``，叶子按名字在目录 fd 上操作。

def open_operator_dir(
    root: Path | int,
    parts: tuple[str, ...] | list[str],
    *,
    uid: int | None,
    gid: int | None,
    mode: int = 0o755,
    create: bool = True,
) -> int:
    """逐级打开 ``root/parts...`` 并返回最后一级的目录 fd（调用方负责 close）。

    ``root`` 是路径（自身不能是软链）或已打开的目录 fd（会 dup，不动原 fd）。缺的目录按 ``mode`` 建出来并交给
    operator；``create=False`` 时缺目录直接 ``FileNotFoundError``。路上任何一级是软链都打不开（``ELOOP`` /
    ``ENOTDIR``），调用方据此失败，不会写到别处。
    """
    fd = os.dup(root) if isinstance(root, int) else os.open(root, _DIR_FLAGS)
    try:
        for part in parts:
            if part in ("", ".", "..") or "/" in part:
                raise OSError(f"unsafe path component: {part!r}")
            try:
                child = os.open(part, _DIR_FLAGS, dir_fd=fd)
            except FileNotFoundError:
                if not create:
                    raise
                os.mkdir(part, mode, dir_fd=fd)
                child = os.open(part, _DIR_FLAGS, dir_fd=fd)
                chown_fd_to_operator(child, uid=uid, gid=gid, mode=mode)
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


def open_operator_parent(
    root: Path | int,
    parts: tuple[str, ...] | list[str],
    *,
    uid: int | None,
    gid: int | None,
    mode: int = 0o755,
    create: bool = True,
) -> tuple[int, str]:
    """打开 ``root/parts[:-1]`` 并返回 ``(父目录 fd, 叶子名)``。

    叶子本身不打开：调用方拿到父目录 fd 后按名字做 open / rename / unlink，任何一步都
    不会顺着软链离开 ``root``。``parts`` 为空时直接报错（那等于操作 root 自己）。
    """
    items = tuple(parts)
    if not items:
        raise OSError("empty operator path")
    parent = open_operator_dir(root, items[:-1], uid=uid, gid=gid, mode=mode, create=create)
    return parent, items[-1]


def remove_operator_entry(dir_fd: int, name: str) -> None:
    """删掉目录 fd 下的一项：软链 / 文件直接 unlink（不碰它指向的东西），目录按 fd 递归删。"""
    try:
        st = os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
    except FileNotFoundError:
        return
    if stat.S_ISDIR(st.st_mode):
        shutil.rmtree(name, dir_fd=dir_fd)
    else:
        os.unlink(name, dir_fd=dir_fd)


def rename_operator_entry(
    src_fd: int,
    src_name: str,
    dst_fd: int,
    dst_name: str,
) -> None:
    """在目录 fd 之间改名 / 移动一项，全程按名字操作，不重新解析路径。

    调用方负责先确认目标名不存在（``os.stat(..., follow_symlinks=False)``）；这里只用
    ``os.rename``，软链本身被移动，指向的东西不在解析范围内，因此不会被换到别处。
    """
    os.rename(src_name, dst_name, src_dir_fd=src_fd, dst_dir_fd=dst_fd)


def symlink_operator_entry(
    dir_fd: int,
    name: str,
    target: str,
    *,
    uid: int | None,
    gid: int | None,
) -> None:
    """在目录 fd 下建一个软链并把链接本身交给 operator（不跟链接改属主）。"""
    os.symlink(target, name, dir_fd=dir_fd)
    chown_name_to_operator(dir_fd, name, uid=uid, gid=gid)


def read_operator_file(dir_fd: int, name: str) -> bytes | None:
    """读目录 fd 下的普通文件；不存在、是软链或不是普通文件都当没有（root 不能顺着软链读到 operator 树外）。"""
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
    except (FileNotFoundError, OSError):
        return None
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            return None
        with os.fdopen(os.dup(fd), "rb") as fh:
            return fh.read()
    finally:
        os.close(fd)


def write_operator_file(
    dir_fd: int,
    name: str,
    data: bytes,
    *,
    uid: int | None,
    gid: int | None,
    mode: int = 0o644,
) -> None:
    """在目录 fd 下写文件并交给 operator。原来是软链就先删掉链接本身；写入用 ``O_NOFOLLOW``，
    检查和打开之间被换成软链也只会打开失败。

    已存在的非常规文件（FIFO / 设备 / socket）直接拒绝：``O_WRONLY`` 打开 FIFO 会一直等
    读端，root 的写入线程就挂在那里了。
    """
    try:
        st = os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
        if stat.S_ISLNK(st.st_mode):
            os.unlink(name, dir_fd=dir_fd)
        elif not stat.S_ISREG(st.st_mode):
            raise OSError(f"refusing to write non-regular file: {name!r}")
    except FileNotFoundError:
        pass
    # O_NONBLOCK：检查之后被换成 FIFO 也只会立刻 ENXIO，不会挂住写线程；
    # 截断放在 fstat 确认是普通文件之后，不对设备 / FIFO 做 O_TRUNC。
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, mode, dir_fd=dir_fd)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise OSError(f"refusing to write non-regular file: {name!r}")
        os.ftruncate(fd, 0)
        view = memoryview(data)
        while view:
            view = view[os.write(fd, view):]
        chown_fd_to_operator(fd, uid=uid, gid=gid, mode=mode)
        if uid is None or gid is None:
            os.fchmod(fd, mode)
    finally:
        os.close(fd)


def replace_operator_file(
    dir_fd: int,
    name: str,
    data: bytes,
    *,
    uid: int | None,
    gid: int | None,
    mode: int = 0o644,
) -> None:
    """原子替换目录 fd 下的文件：同目录临时文件写完再 rename，崩溃不会留下半截配置。

    临时文件同样 ``O_NOFOLLOW | O_EXCL`` 创建，rename 在同一个目录 fd 上完成，
    目标即使是软链也只会被替换成新文件，不会写到链接指向的位置。
    """
    tmp_name = f".{name}.tmp-{os.getpid()}-{uuid.uuid4().hex}"
    fd = os.open(
        tmp_name,
        os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
        mode,
        dir_fd=dir_fd,
    )
    try:
        try:
            view = memoryview(data)
            while view:
                view = view[os.write(fd, view):]
            chown_fd_to_operator(fd, uid=uid, gid=gid, mode=mode)
            if uid is None or gid is None:
                os.fchmod(fd, mode)
        finally:
            os.close(fd)
        os.rename(tmp_name, name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
    except BaseException:
        try:
            os.unlink(tmp_name, dir_fd=dir_fd)
        except OSError:
            pass
        raise
