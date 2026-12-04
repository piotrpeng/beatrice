"""共享文件夹同步里动工位文件的那一半，以 operator 身份运行：节点读出本文件内容，用 ``python -I -c <内容>`` 降权起它
（节点代码目录 operator 读不到，不能按文件路径跑），只用标准库。

用法：``shared_folder_worker.py <命令> <工位目录>``

- ``scan``：stdin 给 ``{"known": {路径: {sha, size, mtime_ns}}}``（上次的结果，大小和修改时间都没变就不重算 sha），
  stdout 回 ``{"files": {路径: {sha, size, mtime_ns}}, "skipped": [{path, reason}]}``。只认普通文件，软链、忽略的目录跳过
- ``export``：stdin 给路径列表（JSON），stdout 回这些文件的 tar
- ``write``：stdin 给 tar（普通文件和目录），逐个写进工位（先写临时文件再改名）
- ``remove``：stdin 给路径列表（JSON），删掉这些文件，再删掉因此变空的上级目录
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import stat
import sys
import tarfile

#: 不同步的目录名、文件名（和控制面 / 文档一致，不做可配置）
IGNORED_DIRS = {".git", "node_modules", "__pycache__", ".venv", ".awb-upload-tmp", ".awb-sync-tmp"}
IGNORED_FILES = {".DS_Store", "Thumbs.db", "desktop.ini"}
IGNORED_PREFIXES = ("~$", ".~lock.")
MAX_FILE_BYTES = 512 * 1024 * 1024
TMP_DIR = ".awb-sync-tmp"


def ignored(name: str, is_dir: bool) -> bool:
    if is_dir:
        return name in IGNORED_DIRS
    return name in IGNORED_FILES or name.startswith(IGNORED_PREFIXES)


def safe_rel(rel: str) -> str | None:
    rel = rel.replace("\\", "/").strip("/")
    parts = rel.split("/")
    if not rel or any(p in ("", ".", "..") for p in parts) or any(ord(c) < 32 for c in rel):
        return None
    if any(ignored(p, True) for p in parts[:-1]) or ignored(parts[-1], False):
        return None
    return rel


def sha_of(path: str) -> str:
    digest = hashlib.sha256()
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def scan(ws: str) -> None:
    known = (json.load(sys.stdin) or {}).get("known") or {}
    files: dict[str, dict] = {}
    skipped: list[dict] = []
    # 读不到、是软链的也记进 skipped：push 拿「这次没扫到」当「用户删了」之前要先排除它们，不然会删掉共享端的正常文件
    for root, dirs, names in os.walk(ws, followlinks=False):
        for d in dirs:
            if not ignored(d, True) and os.path.islink(os.path.join(root, d)):
                skipped.append({"path": os.path.relpath(os.path.join(root, d), ws).replace(os.sep, "/"), "reason": "link"})
        dirs[:] = sorted(d for d in dirs if not ignored(d, True) and not os.path.islink(os.path.join(root, d)))
        for name in sorted(names):
            full = os.path.join(root, name)
            rel = os.path.relpath(full, ws).replace(os.sep, "/")
            if ignored(name, False):
                continue
            try:
                st = os.lstat(full)
            except OSError:
                skipped.append({"path": rel, "reason": "unreadable"})
                continue
            if stat.S_ISLNK(st.st_mode):
                skipped.append({"path": rel, "reason": "link"})
                continue
            if not stat.S_ISREG(st.st_mode):
                continue
            if st.st_nlink != 1:
                skipped.append({"path": rel, "reason": "link"})
                continue
            if safe_rel(rel) is None or len(rel) > 512:
                skipped.append({"path": rel, "reason": "bad_name"})
                continue
            if st.st_size > MAX_FILE_BYTES:
                skipped.append({"path": rel, "reason": "too_large"})
                continue
            prev = known.get(rel) or {}
            sha = prev.get("sha") if prev.get("size") == st.st_size and prev.get("mtime_ns") == st.st_mtime_ns else None
            try:
                files[rel] = {"sha": sha or sha_of(full), "size": st.st_size, "mtime_ns": st.st_mtime_ns}
            except OSError:
                skipped.append({"path": rel, "reason": "unreadable"})
    json.dump({"files": files, "skipped": skipped}, sys.stdout)


def export(ws: str) -> None:
    paths = json.load(sys.stdin)
    with tarfile.open(fileobj=sys.stdout.buffer, mode="w|") as tar:
        for rel in paths:
            rel = safe_rel(str(rel))
            if rel is None:
                continue
            full = os.path.join(ws, rel)
            try:
                fd = os.open(full, os.O_RDONLY | os.O_NOFOLLOW)
            except OSError:
                continue
            with os.fdopen(fd, "rb") as fh:
                st = os.fstat(fh.fileno())
                if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
                    continue
                info = tarfile.TarInfo(rel)
                info.size, info.mtime, info.mode = st.st_size, int(st.st_mtime), 0o644
                tar.addfile(info, fh)


def _inside(ws: str, rel: str) -> str | None:
    full = os.path.join(ws, rel)
    real_parent = os.path.realpath(os.path.dirname(full))
    if real_parent != os.path.realpath(ws) and not real_parent.startswith(os.path.realpath(ws) + os.sep):
        return None
    return full


def write(ws: str) -> None:
    tmp = os.path.join(ws, TMP_DIR)
    os.makedirs(tmp, exist_ok=True)
    written = 0
    with tarfile.open(fileobj=sys.stdin.buffer, mode="r|") as tar:
        for info in tar:
            rel = safe_rel(info.name)
            if rel is None:
                continue
            if info.isdir():
                full = os.path.join(ws, rel)
                if os.path.islink(full) or os.path.isfile(full):
                    os.unlink(full)
                os.makedirs(full, exist_ok=True)
                continue
            if not info.isfile():
                continue
            parent = os.path.dirname(os.path.join(ws, rel))
            # 上级里有同名普通文件 / 软链（共享文件夹里它已经变成了文件夹）：先挪开
            probe = ws
            for part in rel.split("/")[:-1]:
                probe = os.path.join(probe, part)
                if os.path.islink(probe) or os.path.isfile(probe):
                    os.unlink(probe)
            os.makedirs(parent, exist_ok=True)
            full = _inside(ws, rel)
            if full is None:
                continue
            if os.path.isdir(full) and not os.path.islink(full):
                shutil.rmtree(full)
            part = os.path.join(tmp, f"{os.getpid()}-{written}")
            src = tar.extractfile(info)
            with open(part, "wb") as out:
                while chunk := src.read(1024 * 1024):
                    out.write(chunk)
            os.replace(part, full)
            written += 1
    try:
        os.rmdir(tmp)
    except OSError:
        pass
    json.dump({"written": written}, sys.stdout)


def remove(ws: str) -> None:
    removed = 0
    real_ws = os.path.realpath(ws)
    for rel in json.load(sys.stdin):
        rel = safe_rel(str(rel))
        full = _inside(ws, rel) if rel else None
        if full is None:
            continue
        try:
            if os.path.islink(full) or os.path.isfile(full):
                os.unlink(full)
                removed += 1
        except OSError:
            continue
        parent = os.path.dirname(full)
        while os.path.realpath(parent) != real_ws:
            try:
                os.rmdir(parent)
            except OSError:
                break
            parent = os.path.dirname(parent)
    json.dump({"removed": removed}, sys.stdout)


def main() -> int:
    if len(sys.argv) != 3:
        print(__doc__, file=sys.stderr)
        return 2
    command, ws = sys.argv[1], os.path.abspath(sys.argv[2])
    if not os.path.isdir(ws):
        print(f"not a directory: {ws}", file=sys.stderr)
        return 2
    {"scan": scan, "export": export, "write": write, "remove": remove}[command](ws)
    return 0


if __name__ == "__main__":
    sys.exit(main())
