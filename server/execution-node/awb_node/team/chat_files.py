"""只读聊天文件票的固定目录边界。"""
from __future__ import annotations

import re
import os
import stat
from pathlib import Path
from typing import Any


def _no_symlink(path: Path) -> None:
    for parent in (path, *path.parents):
        if parent.is_symlink():
            raise ValueError("symlinks are outside chat files scope")


def chat_files_root(op: Any, claims: dict[str, Any]) -> Path:
    chat_id = str(claims.get("chat_id") or "")
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", chat_id) or claims.get("scope") != "chat_files":
        raise ValueError("invalid chat files scope")
    expected = Path(op.personal_root) / "tmp" / "chats" / chat_id
    if Path(str(claims.get("root") or "")) != expected:
        raise ValueError("chat files root does not belong to operator")
    _no_symlink(expected)
    return expected


def chat_file_target(root: Path, path: str) -> Path:
    candidate = Path(path)
    if ".." in candidate.parts:
        raise ValueError("parent traversal is outside chat files scope")
    target = candidate if candidate.is_absolute() else root / candidate
    try:
        target.relative_to(root)
    except ValueError as error:
        raise ValueError("file is outside chat files scope") from error
    _no_symlink(target)
    return target


def open_chat_file(root: Path, path: str, *, owner_uid: int):
    """目录 fd 逐级 O_NOFOLLOW，FileResponse 的延迟 open 不得重新解析可替换路径。"""
    target = chat_file_target(root, path)
    if os.name != "posix":
        raise ValueError("chat file streaming requires POSIX no-follow support")
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    directory = os.open(root.anchor, flags)
    try:
        for part in target.parts[1:-1]:
            child = os.open(part, flags, dir_fd=directory)
            os.close(directory)
            directory = child
        fd = os.open(target.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode):
                raise ValueError("chat file is not a regular file")
            if owner_uid is None or info.st_uid != owner_uid or info.st_nlink != 1:
                raise ValueError("chat file owner or link count rejected")
            return os.fdopen(fd, "rb"), info.st_size, target.name
        except BaseException:
            os.close(fd)
            raise
    finally:
        os.close(directory)
