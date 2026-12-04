"""Location of the node-owned runtime trees charged to a digital employee."""

import hashlib
import json
import os
import re
from pathlib import Path

from awb_common.ownership import open_operator_dir


def employee_runtime_root(data_dir, operator_id: str) -> Path:
    digest = hashlib.sha256(json.dumps([operator_id], separators=(",", ":")).encode()).hexdigest()
    return Path(data_dir).resolve() / "team-runtime" / digest


def employee_published_root(data_dir, operator_id: str) -> Path:
    return Path(data_dir).resolve() / "team-git-published" / hashlib.sha256(operator_id.encode()).hexdigest()


def chat_temp_path(personal_root: Path, chat_id: str) -> Path:
    if not isinstance(chat_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", chat_id):
        raise ValueError("invalid chat id")
    if not personal_root.is_absolute() or ".." in personal_root.parts:
        raise ValueError("invalid operator path")
    return personal_root / "tmp" / "chats" / chat_id


def prepare_chat_temp_path(personal_root: Path, chat_id: str, *, uid: int, gid: int) -> Path:
    path = chat_temp_path(personal_root, chat_id)
    root = open_operator_dir(Path(personal_root.anchor), personal_root.parts[1:],
                             uid=uid, gid=gid, create=False)
    try:
        fd = open_operator_dir(root, path.relative_to(personal_root).parts,
                               uid=uid, gid=gid, mode=0o700)
        try:
            os.fchown(fd, uid, gid)
            os.fchmod(fd, 0o700)
        finally:
            os.close(fd)
    finally:
        os.close(root)
    return path
