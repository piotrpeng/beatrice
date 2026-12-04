"""升级时把旧版本留在控制面磁盘上的文件搬进对象存储。

控制面启动时跑一次，搬完才对外服务：团队附件（``team-blobs/``）、客户端安装包
（``client-releases/``）、节点升级包与升级日志（``node-images/``）、库里的 base64 头像。
幂等：同一个对象键重复写入没有副作用，中断后重启会接着搬；搬完在对象存储里留一个标记，
之后的启动不再扫磁盘。本地原文件不删，由运维确认后手动清理。

写不进对象存储、或写完读回的大小对不上，直接抛 :class:`MigrationError` 让控制面退出：
带着缺失的文件上线，用户点开附件或下载安装包才会发现。数据库有记录而磁盘上文件已经
不在的，记警告后跳过——它们在旧版本里就已经打不开了。
"""

from __future__ import annotations

import hashlib
import logging
import re
from pathlib import Path
from typing import Any, BinaryIO

from sqlalchemy import select

from awb_cp.avatar_store import migrate_legacy_avatars
from awb_cp.team import models as tm
from awb_cp.team.blobs import blob_key

log = logging.getLogger("awb.cp.legacy-migration")

MARKER_KEY = ".migrated/legacy-files"
_JOB_LOG_RE = re.compile(r"^[0-9a-f]{16}\.log$")


class MigrationError(RuntimeError):
    """搬迁没有完成，控制面不应继续启动。"""


class _HashingReader:
    def __init__(self, stream: BinaryIO) -> None:
        self._stream = stream
        self.digest = hashlib.sha256()

    def read(self, n: int = -1) -> bytes:
        chunk = self._stream.read(n)
        self.digest.update(chunk)
        return chunk


def _upload(objects: Any, key: str, path: Path, content_type: str) -> str:
    """把本地文件传到 ``key``，核对读回大小，返回本地内容的 sha256。"""
    size = path.stat().st_size
    with path.open("rb") as stream:
        reader = _HashingReader(stream)
        if size:
            objects.put_stream(key, reader, content_type=content_type)
        else:
            objects.put_bytes(key, b"", content_type=content_type)
    stored = objects.stat(key).size
    if stored != size:
        raise MigrationError(f"{path} 搬进对象存储后大小对不上：本地 {size}，对象存储 {stored}")
    return reader.digest.hexdigest()


def _already_there(objects: Any, key: str, size: int) -> bool:
    return objects.exists(key) and objects.stat(key).size == size


def _migrate_blobs(data_dir: Path, store: Any, objects: Any) -> int:
    with store._session() as session:  # noqa: SLF001 - 与 TeamContext.session 同一个会话工厂
        rows = [(r.id, r.content_type) for r in session.scalars(select(tm.TeamBlob))]
    root = data_dir / "team-blobs"
    moved = 0
    for index, (blob_id, content_type) in enumerate(rows, 1):
        path, key = root / blob_id, blob_key(blob_id)
        if not path.is_file():
            if not objects.exists(key):
                log.warning("附件 %s 在数据库里有记录，但磁盘和对象存储里都没有文件，已跳过", blob_id)
            continue
        if _already_there(objects, key, path.stat().st_size):
            continue
        _upload(objects, key, path, content_type or "application/octet-stream")
        moved += 1
        if moved % 50 == 0:
            log.info("迁移附件 %d/%d", index, len(rows))
    return moved


def _migrate_releases(data_dir: Path, releases: Any, objects: Any) -> int:
    root = data_dir / "client-releases" / "files"
    moved = 0
    for path in sorted(root.glob("*/*/*.zip")) if root.is_dir() else []:
        if not path.is_file() or path.name.startswith("."):
            continue
        relative = "files/" + path.relative_to(root).as_posix()
        key, digest_key = releases.asset_key(relative), releases.digest_key(relative)
        if _already_there(objects, key, path.stat().st_size) and objects.exists(digest_key):
            continue
        sha256 = _upload(objects, key, path, "application/zip")
        objects.put_bytes(digest_key, sha256.encode(), "text/plain")
        moved += 1
        log.info("迁移安装包 %s", relative)
    return moved


def _migrate_node_images(data_dir: Path, upgrades: Any, objects: Any) -> int:
    root = data_dir / "node-images"
    moved = 0
    prefix, suffix = "kwork-execution-node-", ".tar"
    for path in sorted(root.glob("*.tar")) if root.is_dir() else []:
        version = path.name.removeprefix(prefix).removesuffix(suffix)
        if not path.name.startswith(prefix) or not path.is_file():
            continue
        try:
            key = upgrades.image_key(version)
        except Exception:  # noqa: BLE001 - 版本号不合法的残留文件，旧版本也不会用它
            log.warning("节点镜像文件名不合法，已跳过：%s", path.name)
            continue
        if _already_there(objects, key, path.stat().st_size):
            continue
        _upload(objects, key, path, "application/x-tar")
        moved += 1
        log.info("迁移节点镜像 %s", path.name)
    jobs = root / "jobs"
    for path in sorted(jobs.glob("*.log")) if jobs.is_dir() else []:
        if not _JOB_LOG_RE.match(path.name):
            continue
        key = upgrades.job_log_key(path.stem)
        if not _already_there(objects, key, path.stat().st_size):
            objects.put_bytes(key, path.read_bytes(), "text/plain")
            moved += 1
    return moved


def run(data_dir: Path, store: Any, objects: Any, releases: Any, upgrades: Any) -> dict[str, int]:
    data_dir = Path(data_dir)
    done: dict[str, int] = {}
    if not objects.exists(MARKER_KEY):
        done["blobs"] = _migrate_blobs(data_dir, store, objects)
        done["releases"] = _migrate_releases(data_dir, releases, objects)
        done["node_images"] = _migrate_node_images(data_dir, upgrades, objects)
        objects.put_bytes(MARKER_KEY, b"ok", "text/plain")
    done["avatars"] = migrate_legacy_avatars(store)
    if any(done.values()):
        log.info("旧数据迁移完成：%s", done)
    return done
