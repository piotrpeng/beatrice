"""员工正文里的本地图片（``![名](相对路径)``）换成团队附件。

员工写的路径只在它自己的工作区里有效，团队里的人读不到。节点能读这个工作区，所以在上报结果前
把能读到的图逐张经团队工具 ``attachment_upload`` 传上去，正文里的路径换成 ``attachment://<blob_id>``。
读不到、越界、不是图片或超过大小的，原样留着（前端会显示「图片无法显示」）。
"""

from __future__ import annotations

import base64
import os
import re
import stat
from pathlib import Path
from typing import Callable

from awb_common.ownership import open_operator_dir

IMAGE_TYPES = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp"}
# 与控制面 MAX_TOOL_BYTES 同一个上限
MAX_IMAGE_BYTES = 20 * 1024 * 1024
LOCAL_IMAGE = re.compile(r"!\[([^\]\n]*)\]\(([^)\s]+)\)")
SCHEME = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:")


def _read_image(trusted_root: Path, path: str) -> tuple[str, bytes] | None:
    """按 ``trusted_root`` 下的相对分量逐级 ``O_NOFOLLOW`` 打开再读：节点以 root 读，路上任何一级（包括工作区目录
    本身）被换成软链都读不到，不会把工作区外的文件当图片传出去。"""
    rel = os.path.relpath(path, trusted_root)
    parts = tuple(rel.split(os.sep))
    if rel.startswith("..") or os.path.isabs(rel) or not parts[-1]:
        return None
    try:
        dir_fd = open_operator_dir(trusted_root, parts[:-1], uid=None, gid=None, create=False)
    except OSError:
        return None
    try:
        fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
    except OSError:
        return None
    finally:
        os.close(dir_fd)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size > MAX_IMAGE_BYTES:
            return None
        with os.fdopen(os.dup(fd), "rb") as fh:
            data = fh.read(MAX_IMAGE_BYTES + 1)
        return (parts[-1], data) if len(data) <= MAX_IMAGE_BYTES else None
    finally:
        os.close(fd)


def inline_local_images(text: str, *, root: Path, trusted_root: Path,
                        upload: Callable[[str, bytes, str], str | None]) -> str:
    """能在工作区 ``root`` 下读到的本地图换成附件引用；``upload(文件名, 字节, 类型)`` 返回 blob id，失败返回 None。
    ``trusted_root`` 是 operator 的 personal root（它自己换不掉），``root`` 必须在它下面。"""
    base = os.path.normpath(str(root))
    trusted = os.path.normpath(str(trusted_root))

    def swap(match: re.Match[str]) -> str:
        alt, src = match.group(1), match.group(2)
        if SCHEME.match(src):  # http(s)、data:、attachment:// 都不是本地路径
            return match.group(0)
        ctype = IMAGE_TYPES.get(os.path.splitext(src)[1].lower())
        if ctype is None:
            return match.group(0)
        path = os.path.normpath(src if os.path.isabs(src) else os.path.join(base, src))
        if not path.startswith(base + os.sep):
            return match.group(0)
        found = _read_image(Path(trusted), path)
        if found is None:
            return match.group(0)
        blob_id = upload(found[0], found[1], ctype)
        return f"![{alt}](attachment://{blob_id})" if blob_id else match.group(0)

    return LOCAL_IMAGE.sub(swap, text)


def encode_upload(name: str, data: bytes, ctype: str) -> dict[str, str]:
    """``attachment_upload`` 的参数。"""
    return {"filename": name, "content_base64": base64.b64encode(data).decode("ascii"), "content_type": ctype}
