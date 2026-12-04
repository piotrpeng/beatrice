"""项目共享文件夹（资源 ``awb`` + ``{"source": "shared"}``）与项目文件浏览。

一个项目的文件只放一份，所有数字员工、成员看到的是同一份：

- 内容在对象存储 ``team-project-files/<resource_id>/<version_id>``（ADR-0027），目录在 ``team_project_files``，
  每次改动在 ``team_project_file_versions`` 记一版（保留每个文件最近 :data:`KEEP_VERSIONS` 版、:data:`KEEP_DAYS` 天）
- 数字员工：运行开始节点把文件拉进工位，结束把改动传回（见节点 ``team/shared_folder.py``）。传回时带基线 sha，
  共享文件夹里已经被别人改过就回 409 ``team_project_file_conflict``，由节点先做三方合并、合不了再另存副本
- 成员：桌面「项目文件」页浏览、上传（覆盖，留历史）、下载、建文件夹、改名、删除、看历史、恢复
- Git 资源在同一个页面只读浏览默认分支：用空间连的 GitLab 的令牌调 GitLab 接口
- SSH 机器经执行节点在配置的目录（未指定时为远程账号的主目录）内只读浏览

桌面（团队空间成员）::

    GET    /team/v1/project-resources/{rid}/files?path=          列一层
    GET    /team/v1/project-resources/{rid}/files/content?path=&version_id=
    GET    /team/v1/project-resources/{rid}/files/archive?path=  文件夹打成 zip
    PUT    /team/v1/project-resources/{rid}/files/content?path=  请求体就是文件字节
    POST   /team/v1/project-resources/{rid}/files/folders        {path}
    POST   /team/v1/project-resources/{rid}/files/move           {from, to}
    DELETE /team/v1/project-resources/{rid}/files?path=
    GET    /team/v1/project-resources/{rid}/files/history?path=
    GET    /team/v1/project-resources/{rid}/files/deleted
    POST   /team/v1/project-resources/{rid}/files/restore        {version_id}
    GET    /team/v1/project-resources/{rid}/git/tree?path=       Git 资源只读
    POST   /team/v1/project-resources/{rid}/git/sizes          {paths}
    GET    /team/v1/project-resources/{rid}/git/content?path=
    GET    /team/v1/project-resources/{rid}/git/archive?path=
    GET    /team/v1/project-resources/{rid}/ssh/tree?path=       SSH 机器只读
    GET    /team/v1/project-resources/{rid}/ssh/content?path=
    GET    /team/v1/project-resources/{rid}/ssh/stat?path=
    GET    /team/v1/project-resources/{rid}/ssh/chunk?path=&offset=

节点::

    GET    /team/node/v1/project-resources/{rid}/manifest
    GET    /team/node/v1/project-resources/{rid}/files/content?path=
    PUT    /team/node/v1/project-resources/{rid}/files/content?path=&base=&run_id=   base：sha 或 none（应当还不存在）
    DELETE /team/node/v1/project-resources/{rid}/files?path=&base=&run_id=

实时事件 ``project_files:changed`` ``{project_id, resource_id, paths}``。数字员工工具见 tools.py ``project_file_*``。
"""

from __future__ import annotations

import asyncio
import base64
import logging
import posixpath
import re
import tempfile
import zipfile
from datetime import datetime, timedelta, timezone
from time import monotonic
from typing import Any, Iterator
from urllib.parse import quote, urlparse

from fastapi import APIRouter, Body, Depends, Header, Query, Request
from fastapi.responses import StreamingResponse
from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from awb_common.objectstore import ObjectNotFound
from awb_cp.client_release import ClientReleaseError, _UploadReader
from awb_cp.team import models as tm, project_access as access
from awb_cp.team.blobs import MAX_BLOB_BYTES, FileDownload, _RequestBodyStream
from awb_cp.team.core import (
    ACTOR_EMPLOYEE,
    ACTOR_MEMBER,
    ACTOR_SYSTEM,
    TeamConflict,
    TeamContext,
    TeamError,
    TeamForbidden,
    TeamNotFound,
    authenticate_node,
    iso,
    new_id,
    ok,
    publish,
    require_member,
    user_dependency,
)

SHARED = "shared"
#: 还没转成共享文件夹的老资源（每名员工工位里各一份目录）
LEGACY_SOURCES = ("upload", "empty")
#: 一个共享文件夹当前内容的上限（历史版本不算）
MAX_PROJECT_BYTES = 2 * 1024 * 1024 * 1024
MAX_FILE_BYTES = MAX_BLOB_BYTES
MAX_PATH = 512
KEEP_VERSIONS = 20
KEEP_DAYS = 90
#: 数字员工工具一次能读写的大小（base64 进出 MCP）
MAX_TOOL_BYTES = 20 * 1024 * 1024
GIT_TREE_PAGE_SIZE = 100
GIT_TREE_MAX_PAGES = 10
MAX_GIT_BLOB_PATH = 4096
# GraphQL 查询复杂度随路径数增加，上限与 REST 目录分页分开计算。
GIT_BLOB_SIZE_BATCH = 50
GIT_BLOB_SIZE_BUDGET = 10.0

log = logging.getLogger(__name__)

#: SSH 文件经节点管理接口作为一次有上限的响应返回。
MAX_SSH_FILE_BYTES = 20 * 1024 * 1024


# ---------------------------------------------------------------------------
# 路径、对象
# ---------------------------------------------------------------------------


def norm_path(raw: Any, *, allow_root: bool = False) -> str:
    """相对共享文件夹根的路径：``/`` 分隔、不以 / 开头结尾、没有 . 和 ..；根是空串。"""
    text = str(raw or "").replace("\\", "/").strip().strip("/")
    if not text:
        if allow_root:
            return ""
        raise TeamError("path is required", "team_invalid")
    parts = text.split("/")
    if any(p in ("", ".", "..") for p in parts) or any(ord(c) < 32 for c in text):
        raise TeamError(f"invalid path {raw!r}", "team_invalid")
    if len(text) > MAX_PATH:
        raise TeamError(f"path is longer than {MAX_PATH} characters", "team_invalid")
    return text


def object_key(resource_id: str, version_id: str) -> str:
    return f"team-project-files/{resource_id}/{version_id}"


def is_shared(resource: tm.TeamProjectResource | None) -> bool:
    return resource is not None and resource.kind == "awb" and (resource.ref_json or {}).get("source") == SHARED


def shared_resource(session: Session, resource_id: str) -> tm.TeamProjectResource:
    row = session.get(tm.TeamProjectResource, resource_id)
    if not is_shared(row):
        raise TeamNotFound("shared folder not found", "team_project_files_not_found")
    return row


def _row(session: Session, resource_id: str, path: str, *, lock: bool = False) -> tm.TeamProjectFile | None:
    stmt = select(tm.TeamProjectFile).where(tm.TeamProjectFile.resource_id == resource_id,
                                            tm.TeamProjectFile.path == path)
    return session.scalar(stmt.with_for_update() if lock else stmt)


def _subtree(session: Session, resource_id: str, path: str) -> list[tm.TeamProjectFile]:
    """``path`` 本身和它下面的全部行；根（空串）就是整个文件夹。"""
    stmt = select(tm.TeamProjectFile).where(tm.TeamProjectFile.resource_id == resource_id)
    if path:
        prefix = path.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "/%"
        stmt = stmt.where((tm.TeamProjectFile.path == path) | tm.TeamProjectFile.path.like(prefix, escape="\\"))
    return list(session.scalars(stmt.order_by(tm.TeamProjectFile.path)))


def file_view(row: tm.TeamProjectFile) -> dict[str, Any]:
    return {
        "path": row.path,
        "name": posixpath.basename(row.path),
        "kind": row.kind,
        "size_bytes": int(row.size_bytes),
        "sha256": row.sha256,
        "conflict_of": row.conflict_of,
        "updated_by_type": row.updated_by_type,
        "updated_by_id": row.updated_by_id,
        "run_id": row.run_id,
        "issue_id": row.issue_id,
        "updated_at": row.updated_at,
    }


def version_view(row: tm.TeamProjectFileVersion) -> dict[str, Any]:
    return {
        "id": row.id,
        "path": row.path,
        "action": row.action,
        "size_bytes": int(row.size_bytes),
        "sha256": row.sha256,
        "actor_type": row.actor_type,
        "actor_id": row.actor_id,
        "run_id": row.run_id,
        "issue_id": row.issue_id,
        "created_at": row.created_at,
    }


def list_dir(session: Session, resource: tm.TeamProjectResource, path: str) -> list[dict[str, Any]]:
    """一层：文件夹在前（含只因下面有文件才存在的），再按名字排。"""
    rows = _subtree(session, resource.id, path)
    if path and not rows:
        raise TeamNotFound("folder not found", "team_project_file_not_found")
    if path and len(rows) == 1 and rows[0].path == path and rows[0].kind == "file":
        raise TeamError(f"{path!r} is a file", "team_project_file_not_dir")
    cut = len(path) + 1 if path else 0
    dirs: dict[str, dict[str, Any]] = {}
    files: list[dict[str, Any]] = []
    for row in rows:
        if row.path == path:
            continue
        rest = row.path[cut:]
        head, _, tail = rest.partition("/")
        if tail or row.kind == "dir":
            entry = dirs.setdefault(head, {"path": f"{path}/{head}" if path else head, "name": head, "kind": "dir",
                                           "size_bytes": 0, "updated_at": "", "item_count": 0})
            entry["size_bytes"] += int(row.size_bytes)
            entry["updated_at"] = max(entry["updated_at"], row.updated_at)
            entry["item_count"] += row.kind == "file"
        else:
            files.append(file_view(row))
    return sorted(dirs.values(), key=lambda e: e["name"].lower()) + sorted(files, key=lambda e: e["name"].lower())


def manifest(session: Session, resource_id: str) -> list[dict[str, Any]]:
    rows = session.scalars(select(tm.TeamProjectFile).where(tm.TeamProjectFile.resource_id == resource_id)
                           .order_by(tm.TeamProjectFile.path))
    return [{"path": r.path, "kind": r.kind, "sha256": r.sha256, "size_bytes": int(r.size_bytes)} for r in rows]


def used_bytes(session: Session, resource_id: str) -> int:
    return int(session.scalar(select(func.coalesce(func.sum(tm.TeamProjectFile.size_bytes), 0))
                              .where(tm.TeamProjectFile.resource_id == resource_id)) or 0)


def _check_parents(session: Session, resource_id: str, path: str) -> None:
    """上级路径不能是文件（``a.txt/b`` 不行）。"""
    parts = path.split("/")[:-1]
    for i in range(len(parts)):
        parent = _row(session, resource_id, "/".join(parts[: i + 1]))
        if parent is not None and parent.kind == "file":
            raise TeamError(f"{parent.path!r} is a file, not a folder", "team_project_file_not_dir")


def _drop_empty_parent_dirs(session: Session, resource_id: str, path: str) -> None:
    """建了文件 / 文件夹之后，上级的「空文件夹」行就多余了（文件夹由下面的文件撑着）。"""
    parts = path.split("/")[:-1]
    for i in range(len(parts)):
        parent = _row(session, resource_id, "/".join(parts[: i + 1]))
        if parent is not None and parent.kind == "dir":
            session.delete(parent)


def _version(session: Session, resource: tm.TeamProjectResource, path: str, action: str, *, sha: str = "",
             size: int = 0, key: str = "", actor_type: str, actor_id: str, run_id: str | None = None,
             issue_id: str | None = None) -> tm.TeamProjectFileVersion:
    row = tm.TeamProjectFileVersion(
        id=new_id("tpfv"), resource_id=resource.id, space_id=resource.space_id, path=path, action=action, sha256=sha,
        size_bytes=size, object_key=key, actor_type=actor_type, actor_id=actor_id, run_id=run_id, issue_id=issue_id,
        created_at=iso())
    session.add(row)
    return row


def notify(session: Session, resource: tm.TeamProjectResource, paths: list[str], *, actor_type: str,
           actor_id: str) -> None:
    publish(session, "project_files:changed",
            {"project_id": resource.project_id, "resource_id": resource.id, "paths": paths[:200]},
            space_id=resource.space_id, actor_type=actor_type, actor_id=actor_id)


# ---------------------------------------------------------------------------
# 写入
# ---------------------------------------------------------------------------


def write_file(session: Session, resource: tm.TeamProjectResource, path: str, *, key: str, sha: str, size: int,
               base: str | None, actor_type: str, actor_id: str, run_id: str | None = None,
               issue_id: str | None = None, conflict_of: str = "") -> bool:
    """内容已经在对象存储 ``key``。``base``：None 不查（成员上传就是覆盖）、``"none"`` 应当还不存在、其余是基线 sha，
    对不上回 409 并带上当前 sha。内容和现在一样返回 False（调用方删掉 ``key``）。"""
    if size > MAX_FILE_BYTES:
        raise TeamError("file too large", "team_project_file_too_large", status=413)
    row = _row(session, resource.id, path, lock=True)
    if row is not None and row.kind == "dir":
        raise TeamError(f"{path!r} is a folder", "team_project_file_is_dir")
    if base is not None:
        current = row.sha256 if row is not None else ""
        if current != ("" if base == "none" else base):
            raise TeamConflict(f"{path!r} was changed by someone else", "team_project_file_conflict",
                               data={"path": path, "sha256": current})
    if row is not None and row.sha256 == sha:
        return False
    if row is None:
        if _subtree(session, resource.id, path):
            raise TeamError(f"{path!r} is a folder", "team_project_file_is_dir")
        _check_parents(session, resource.id, path)
    if used_bytes(session, resource.id) - (int(row.size_bytes) if row else 0) + size > MAX_PROJECT_BYTES:
        raise TeamError(f"the shared folder would exceed {MAX_PROJECT_BYTES // (1024 ** 3)} GiB",
                        "team_project_files_quota", status=413)
    fields = {"sha256": sha, "size_bytes": size, "object_key": key, "updated_by_type": actor_type,
              "updated_by_id": actor_id, "run_id": run_id, "issue_id": issue_id, "updated_at": iso()}
    if row is None:
        _drop_empty_parent_dirs(session, resource.id, path)
        session.add(tm.TeamProjectFile(id=new_id("tpf"), resource_id=resource.id, space_id=resource.space_id,
                                       path=path, kind="file", conflict_of=conflict_of, **fields))
        action = "create"
    else:
        for name, value in fields.items():
            setattr(row, name, value)
        action = "update"
    _version(session, resource, path, action, sha=sha, size=size, key=key, actor_type=actor_type, actor_id=actor_id,
             run_id=run_id, issue_id=issue_id)
    session.flush()
    return True


def put_bytes(ctx: TeamContext, resource_id: str, data: bytes) -> tuple[str, str, int]:
    """直接写对象（工具、导入用）。返回 (key, sha256, size)。"""
    import hashlib

    if len(data) > MAX_FILE_BYTES:
        raise TeamError("file too large", "team_project_file_too_large", status=413)
    key = object_key(resource_id, new_id("tpfv"))
    ctx.objects.put_bytes(key, data, content_type="application/octet-stream")
    return key, hashlib.sha256(data).hexdigest(), len(data)


def save_bytes(session: Session, ctx: TeamContext, resource: tm.TeamProjectResource, path: str, data: bytes, *,
               base: str | None, actor_type: str, actor_id: str, run_id: str | None = None,
               issue_id: str | None = None) -> bool:
    key, sha, size = put_bytes(ctx, resource.id, data)
    try:
        changed = write_file(session, resource, path, key=key, sha=sha, size=size, base=base, actor_type=actor_type,
                             actor_id=actor_id, run_id=run_id, issue_id=issue_id)
    except Exception:
        _forget(ctx, key)
        raise
    if not changed:
        _forget(ctx, key)
    return changed


def _forget(ctx: TeamContext, key: str) -> None:
    try:
        ctx.objects.delete(key)
    except Exception:  # noqa: BLE001 - 清理失败只多留一个孤儿对象，由清理任务兜底
        pass


def make_dir(session: Session, resource: tm.TeamProjectResource, path: str, *, actor_type: str, actor_id: str) -> None:
    if _subtree(session, resource.id, path):
        raise TeamConflict(f"{path!r} already exists", "team_project_file_exists")
    _check_parents(session, resource.id, path)
    _drop_empty_parent_dirs(session, resource.id, path)
    session.add(tm.TeamProjectFile(id=new_id("tpf"), resource_id=resource.id, space_id=resource.space_id, path=path,
                                   kind="dir", updated_by_type=actor_type, updated_by_id=actor_id, updated_at=iso()))
    session.flush()


def delete_path(session: Session, resource: tm.TeamProjectResource, path: str, *, base: str | None,
                actor_type: str, actor_id: str, run_id: str | None = None, issue_id: str | None = None) -> list[str]:
    """删文件或整个文件夹。``base`` 只对单个文件：共享文件夹里的已经不是基线那一版就不删（409）。"""
    rows = _subtree(session, resource.id, path)
    if not rows:
        raise TeamNotFound(f"{path!r} not found", "team_project_file_not_found")
    if base is not None:
        if len(rows) != 1 or rows[0].path != path or rows[0].kind != "file":
            raise TeamError(f"{path!r} is a folder", "team_project_file_is_dir")
        if rows[0].sha256 != base:
            raise TeamConflict(f"{path!r} was changed by someone else", "team_project_file_conflict",
                               data={"path": path, "sha256": rows[0].sha256})
    for row in rows:
        if row.kind == "file":
            _version(session, resource, row.path, "delete", actor_type=actor_type, actor_id=actor_id, run_id=run_id,
                     issue_id=issue_id)
        session.delete(row)
    session.flush()
    return [r.path for r in rows if r.kind == "file"]


def move_path(session: Session, resource: tm.TeamProjectResource, src: str, dst: str, *, actor_type: str,
              actor_id: str) -> list[str]:
    if dst == src or dst.startswith(src + "/"):
        raise TeamError("cannot move a folder into itself", "team_invalid")
    rows = _subtree(session, resource.id, src)
    if not rows:
        raise TeamNotFound(f"{src!r} not found", "team_project_file_not_found")
    if _subtree(session, resource.id, dst):
        raise TeamConflict(f"{dst!r} already exists", "team_project_file_exists")
    _check_parents(session, resource.id, dst)
    _drop_empty_parent_dirs(session, resource.id, dst)
    now, moved = iso(), []
    for row in rows:
        new = dst + row.path[len(src):]
        norm_path(new)
        if row.kind == "file":
            _version(session, resource, row.path, "moved", actor_type=actor_type, actor_id=actor_id)
            _version(session, resource, new, "move", sha=row.sha256, size=int(row.size_bytes), key=row.object_key,
                     actor_type=actor_type, actor_id=actor_id)
            moved.extend([row.path, new])
        row.path, row.updated_by_type, row.updated_by_id, row.run_id, row.issue_id, row.updated_at = (
            new, actor_type, actor_id, None, None, now)
    session.flush()
    return moved


def restore(session: Session, resource: tm.TeamProjectResource, version_id: str, *, actor_type: str,
            actor_id: str) -> str:
    """把某一版恢复成当前内容（删掉的文件也能这样找回）；和那一版共用对象。"""
    old = session.get(tm.TeamProjectFileVersion, version_id)
    if old is None or old.resource_id != resource.id or not old.object_key:
        raise TeamNotFound("version not found", "team_project_file_version_not_found")
    write_file(session, resource, old.path, key=old.object_key, sha=old.sha256, size=int(old.size_bytes), base=None,
               actor_type=actor_type, actor_id=actor_id)
    latest = session.scalar(select(tm.TeamProjectFileVersion).where(
        tm.TeamProjectFileVersion.resource_id == resource.id, tm.TeamProjectFileVersion.path == old.path)
        .order_by(tm.TeamProjectFileVersion.created_at.desc(), tm.TeamProjectFileVersion.id.desc()).limit(1))
    if latest is not None and latest.action in ("create", "update"):
        latest.action = "restore"
    return old.path


def history(session: Session, resource_id: str, path: str) -> list[dict[str, Any]]:
    rows = session.scalars(select(tm.TeamProjectFileVersion).where(
        tm.TeamProjectFileVersion.resource_id == resource_id, tm.TeamProjectFileVersion.path == path)
        .order_by(tm.TeamProjectFileVersion.created_at.desc(), tm.TeamProjectFileVersion.id.desc()).limit(KEEP_VERSIONS * 2))
    return [version_view(r) for r in rows]


def deleted_files(session: Session, resource_id: str) -> list[dict[str, Any]]:
    """删掉了、现在不在的文件，各取删之前最后一版（能恢复的那版），新删的在前。"""
    present = set(session.scalars(select(tm.TeamProjectFile.path).where(tm.TeamProjectFile.resource_id == resource_id)))
    rows = session.scalars(select(tm.TeamProjectFileVersion).where(tm.TeamProjectFileVersion.resource_id == resource_id)
                           .order_by(tm.TeamProjectFileVersion.created_at.desc(), tm.TeamProjectFileVersion.id.desc())
                           .limit(2000))
    out: dict[str, dict[str, Any]] = {}
    deleted_at: dict[str, tm.TeamProjectFileVersion] = {}
    for row in rows:
        if row.path in present or row.path in out:
            continue
        if row.action == "delete":
            deleted_at.setdefault(row.path, row)
        elif row.path in deleted_at and row.object_key:
            gone = deleted_at[row.path]
            out[row.path] = {**version_view(row), "deleted_at": gone.created_at, "deleted_by_type": gone.actor_type,
                             "deleted_by_id": gone.actor_id}
    return list(out.values())[:200]


def prune(ctx: TeamContext) -> int:
    """每个文件只留最近 KEEP_VERSIONS 版、且不超过 KEEP_DAYS 天（当前内容那一版不算在内）；没人再引用的对象删掉。"""
    cutoff = (datetime.now(timezone.utc) - timedelta(days=KEEP_DAYS)).strftime("%Y-%m-%dT%H:%M:%S")
    gone: list[str] = []
    with ctx.session() as session:
        rows = session.scalars(select(tm.TeamProjectFileVersion).order_by(
            tm.TeamProjectFileVersion.resource_id, tm.TeamProjectFileVersion.path,
            tm.TeamProjectFileVersion.created_at.desc(), tm.TeamProjectFileVersion.id.desc()))
        seen: dict[tuple[str, str], int] = {}
        drop: list[tm.TeamProjectFileVersion] = []
        for row in rows:
            n = seen.get((row.resource_id, row.path), 0)
            seen[(row.resource_id, row.path)] = n + 1
            if n >= KEEP_VERSIONS or (n > 0 and row.created_at < cutoff):
                drop.append(row)
        for row in drop:
            session.delete(row)
        session.flush()
        for row in drop:
            if row.object_key and not session.scalar(select(tm.TeamProjectFile.id).where(
                    tm.TeamProjectFile.object_key == row.object_key).limit(1)) and not session.scalar(
                    select(tm.TeamProjectFileVersion.id).where(
                        tm.TeamProjectFileVersion.object_key == row.object_key).limit(1)):
                gone.append(row.object_key)
    for key in set(gone):
        _forget(ctx, key)
    return len(gone)


def drop_resource_files(session: Session, ctx: TeamContext, resource_id: str) -> None:
    """删资源时连同共享文件夹的内容一起删。"""
    keys = set(session.scalars(select(tm.TeamProjectFileVersion.object_key)
                               .where(tm.TeamProjectFileVersion.resource_id == resource_id)))
    keys |= set(session.scalars(select(tm.TeamProjectFile.object_key)
                                .where(tm.TeamProjectFile.resource_id == resource_id)))
    session.execute(delete(tm.TeamProjectFile).where(tm.TeamProjectFile.resource_id == resource_id))
    session.execute(delete(tm.TeamProjectFileVersion).where(tm.TeamProjectFileVersion.resource_id == resource_id))
    for key in keys - {""}:
        _forget(ctx, key)


# ---------------------------------------------------------------------------
# 老资源转共享文件夹
# ---------------------------------------------------------------------------


def import_zip(session: Session, ctx: TeamContext, resource: tm.TeamProjectResource, data: bytes, *,
               actor_type: str, actor_id: str) -> int:
    """把 zip 里的文件放进共享文件夹（新加时带的本机文件夹、老的上传资源）。返回放进去的文件数。"""
    from awb_cp.team.gitlab_repos import zip_files

    count = 0
    for rel, content in zip_files(data):
        path = norm_path(rel)
        if save_bytes(session, ctx, resource, path, content, base=None, actor_type=actor_type, actor_id=actor_id):
            count += 1
    return count


def convert_legacy_resources(ctx: TeamContext) -> int:
    """老的空目录 / 上传资源 → 共享文件夹。上传资源用当初的 zip 填满；员工工位里各自的老文件由节点在这名员工
    下一次跑这个资源时传上来（节点上还没有基线，工位里的文件按「新增」传，撞上就另存副本）。返回转好的个数。"""
    from awb_cp.team.blobs import read_blob
    from awb_cp.team.projects import resource_view

    done = 0
    with ctx.session() as session:
        ids = [r.id for r in session.scalars(select(tm.TeamProjectResource).where(tm.TeamProjectResource.kind == "awb"))
               if (r.ref_json or {}).get("source") in LEGACY_SOURCES]
    for rid in ids:
        with ctx.session() as session:
            row = session.get(tm.TeamProjectResource, rid, with_for_update=True)
            ref = dict((row.ref_json if row is not None else None) or {})
            if ref.get("source") not in LEGACY_SOURCES:
                continue
            if ref["source"] == "upload" and ref.get("blob_id"):
                try:
                    import_zip(session, ctx, row, read_blob(ctx, ref["blob_id"]), actor_type=ACTOR_SYSTEM, actor_id="")
                except TeamError:
                    pass  # zip 读不到 / 坏了：照样转，员工工位里的那份会被传上来
            row.ref_json = {"source": SHARED, "converted_from": ref["source"]}
            publish(session, "project_resource:updated", {"project_id": row.project_id, "resource": resource_view(row)},
                    space_id=row.space_id, actor_type=ACTOR_SYSTEM, actor_id="")
            done += 1
    return done


# ---------------------------------------------------------------------------
# Git 资源只读浏览（经空间连的 GitLab）
# ---------------------------------------------------------------------------


def _git_target(session: Session, resource: tm.TeamProjectResource) -> tuple[str, str, str, str]:
    """→ (实例地址, 令牌, 项目路径, ref)。不是空间连过的 GitLab 上的仓库就 404（桌面只给「在浏览器打开」）。"""
    from awb_cp.team import vcs

    ref = resource.ref_json or {}
    if resource.kind != "awb" or ref.get("source") != "git":
        raise TeamNotFound("not a Git resource", "team_project_files_not_found")
    parsed = vcs.git_url_project(str(ref.get("git_url") or ""))
    conns = session.scalars(select(tm.TeamVcsConnection).where(tm.TeamVcsConnection.space_id == resource.space_id)
                            .order_by(tm.TeamVcsConnection.created_at))
    conn = next((c for c in conns if parsed and (urlparse(c.instance_url).hostname or "").lower() == parsed[0]), None)
    if parsed is None or conn is None:
        raise TeamNotFound("this repository is not on a GitLab connected to the team space",
                           "team_project_git_unbrowsable")
    return conn.instance_url, conn.access_token, parsed[1], str(ref.get("ref") or "")


def git_tree(instance: str, token: str, project: str, ref: str, path: str) -> list[dict[str, Any]]:
    from awb_cp.team import vcs

    pid = quote(project, safe="")
    out: list[dict[str, Any]] = []
    for page in range(1, GIT_TREE_MAX_PAGES + 1):
        query = f"?per_page={GIT_TREE_PAGE_SIZE}&page={page}"
        if ref:
            query += f"&ref={quote(ref, safe='')}"
        if path:
            query += f"&path={quote(path, safe='')}"
        items = vcs.gitlab_request(instance, token, "GET", f"/projects/{pid}/repository/tree{query}") or []
        for item in items:
            kind = item.get("type")
            if kind == "tree":
                out.append({"path": item["path"], "name": item["name"], "kind": "dir"})
            elif kind == "blob":
                out.append({"path": item["path"], "name": item["name"], "kind": "file", "blob_oid": item["id"]})
        if len(items) < GIT_TREE_PAGE_SIZE:
            break
    return sorted(out, key=lambda e: (e["kind"] != "dir", e["name"].lower()))


def git_sizes(instance: str, token: str, project: str, ref: str, paths: list[str]) -> dict[str, int]:
    from awb_cp.team import vcs

    deadline = monotonic() + GIT_BLOB_SIZE_BUDGET
    sizes: dict[str, int] = {}
    for start in range(0, len(paths), GIT_BLOB_SIZE_BATCH):
        remaining = deadline - monotonic()
        if remaining <= 0:
            break
        try:
            sizes.update(vcs.gitlab_blob_sizes(instance, token, project, ref or "HEAD",
                                               paths[start:start + GIT_BLOB_SIZE_BATCH], timeout=remaining))
        except TeamError as exc:
            log.warning("GitLab project file sizes unavailable (%s)", exc.code)
            break
    return sizes


def git_file(instance: str, token: str, project: str, ref: str, path: str) -> bytes:
    from awb_cp.team import vcs

    pid = quote(project, safe="")
    if not ref:
        ref = str((vcs.gitlab_request(instance, token, "GET", f"/projects/{pid}") or {}).get("default_branch") or "")
    data = vcs.gitlab_request(instance, token, "GET",
                              f"/projects/{pid}/repository/files/{quote(path, safe='')}?ref={quote(ref, safe='')}") or {}
    return base64.b64decode(str(data.get("content") or ""))


# ---------------------------------------------------------------------------
# 路由
# ---------------------------------------------------------------------------


def _disposition(name: str) -> str:
    quoted = quote(name)
    return f"attachment; filename*=utf-8''{quoted}" if quoted != name else f'attachment; filename="{name}"'


def _stream(ctx: TeamContext, key: str, name: str, size: int, sha: str) -> StreamingResponse:
    try:
        ctx.objects.stat(key)
    except ObjectNotFound:
        raise TeamNotFound("file content is missing", "team_project_file_not_found") from None
    return FileDownload(ctx.objects.iter_bytes(key), media_type="application/octet-stream",
                        headers={"Content-Length": str(int(size)), "Content-Disposition": _disposition(name),
                                 "X-Sha256": sha})


def _archive(ctx: TeamContext, rows: list[tuple[str, str]]) -> Iterator[bytes]:
    """[(zip 里的名字, 对象 key)] → zip 字节流。先写进临时文件（大于 64 MiB 落盘），再分块吐出。"""
    spool = tempfile.SpooledTemporaryFile(max_size=64 * 1024 * 1024)
    with zipfile.ZipFile(spool, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, key in rows:
            with archive.open(name, "w", force_zip64=True) as out:
                for chunk in ctx.objects.iter_bytes(key):
                    out.write(chunk)
    spool.seek(0)

    def chunks() -> Iterator[bytes]:
        with spool:
            while chunk := spool.read(1024 * 1024):
                yield chunk

    return chunks()


def _ssh_files(ctx: TeamContext, resource_id: str, user_id: str, path: str, *, action: str, offset: int | None = None) -> dict[str, Any]:
    from awb_cp.team.employees import _node
    from awb_cp.team.projects import _require_machine_role

    with ctx.session() as session:
        row = session.get(tm.TeamProjectResource, resource_id)
        if row is None or row.kind != "ssh":
            raise TeamNotFound("SSH machine not found", "team_project_files_not_found")
        require_member(session, row.space_id, user_id)
        access.require_resource(session, row, access.member(user_id), "team_project_files_not_found")
        project = session.get(tm.TeamProject, row.project_id)
        _require_machine_role(session, project, ACTOR_MEMBER, user_id, action="browse")
        if not row.secret:
            raise TeamError("save the SSH login on this project before browsing", "team_project_ssh_no_login")
        ref = row.ref_json
        args = {
            "resource_id": resource_id,
            "host": {"id": ref["host_id"], **{key: ref[key] for key in ("host", "port", "user", "auth")}},
            "secret": row.secret,
            "root": ref.get("dir", ""),
            "path": path,
            "action": action,
            "max_bytes": MAX_SSH_FILE_BYTES,
            "fingerprint": ref.get("ssh_fingerprint", ""),
        }

    if (not path and action in ("read", "chunk")) or (path and
            (len(path) > MAX_PATH or "\x00" in path or any(part in ("", ".", "..") for part in path.split("/")))):
        raise TeamError("invalid SSH project path", "team_project_ssh_invalid_path")
    if offset is not None:
        args["offset"] = offset
    result = _node(ctx, user_id, "team_project_ssh_files", args, timeout=45)
    if result.get("error") == "host_key_changed":
        raise TeamError("SSH host key changed", "team_project_ssh_host_key_changed", status=502)
    if result.get("error") == "file_changed":
        raise TeamConflict("the file changed during download", "team_project_file_changed")
    if result.get("error") == "too_large":
        raise TeamError("SSH project file exceeds 20 MiB", "team_project_ssh_file_too_large", status=413)
    if result.get("error") == "outside_root":
        raise TeamError("path is outside the SSH project directory", "team_project_ssh_invalid_path")
    if result.get("error") in ("not_file", "not_found"):
        raise TeamNotFound("SSH project file not found", "team_project_files_not_found")
    if result.get("error") == "permission_denied":
        raise TeamForbidden("the SSH account cannot read this path", "team_project_ssh_permission_denied")
    if result.get("error") == "connect_failed":
        raise TeamError("could not connect to the SSH machine", "team_project_ssh_connect_failed", status=502)
    if result.get("error"):
        raise TeamError("could not read the SSH machine", "team_project_ssh_unavailable", status=502)
    # The worker does not trust the operator's writable known_hosts. Pin the
    # first successful connection on the resource, serialized against another
    # first browse or an edit while the request was on the wire.
    fingerprint = result.pop("fingerprint", "")
    if not re.fullmatch(r"[A-Za-z0-9+/]{43}=", fingerprint) or (args["fingerprint"] and fingerprint != args["fingerprint"]):
        raise TeamError("invalid SSH host fingerprint", "team_project_ssh_unavailable", status=502)
    if not args["fingerprint"]:
        with ctx.session() as session:
            current = session.get(tm.TeamProjectResource, resource_id, with_for_update=True)
            if current is None or current.secret != args["secret"]:
                raise TeamError("SSH machine changed; refresh and retry", "team_project_ssh_unavailable", status=409)
            saved_ref = dict(current.ref_json)
            pinned = saved_ref.pop("ssh_fingerprint", "")
            if saved_ref != ref or (pinned and pinned != fingerprint):
                raise TeamError("SSH machine changed; refresh and retry", "team_project_ssh_unavailable", status=409)
            if not pinned:
                current.ref_json = {**saved_ref, "ssh_fingerprint": fingerprint}
    return result


def register(router: APIRouter, ctx: TeamContext) -> None:
    current_user = user_dependency(ctx)
    ctx.jobs.add("team-legacy-project-dirs", 300.0, lambda: convert_legacy_resources(ctx), threaded=True)
    ctx.jobs.add("team-project-file-prune", 3600.0, lambda: prune(ctx), threaded=True)

    def member_resource(session: Session, resource_id: str, user_id: str) -> tm.TeamProjectResource:
        row = shared_resource(session, resource_id)
        require_member(session, row.space_id, user_id)
        access.require_resource(session, row, access.member(user_id), "team_project_file_not_found")
        return row

    async def receive(request: Request, resource_id: str) -> tuple[str, str, int]:
        declared = request.headers.get("content-length", "")
        if declared.isdigit() and int(declared) > MAX_FILE_BYTES:
            raise TeamError("file too large", "team_project_file_too_large", status=413)
        key = object_key(resource_id, new_id("tpfv"))
        reader = _UploadReader(_RequestBodyStream(request.stream()), asyncio.get_running_loop(), MAX_FILE_BYTES,
                               allow_empty=True)

        def store() -> tuple[str, str, int]:
            try:
                ctx.objects.put_stream(key, reader, content_type="application/octet-stream")
            except ClientReleaseError as error:
                _forget(ctx, key)
                if error.code == "file_too_large":
                    raise TeamError("file too large", "team_project_file_too_large", status=413) from error
                raise TeamError("invalid upload", "team_invalid") from error
            except Exception:
                _forget(ctx, key)
                raise
            return key, reader.digest.hexdigest(), reader.size

        return await asyncio.to_thread(store)

    # ----- 桌面 -----

    @router.get("/v1/project-resources/{resource_id}/files")
    def list_route(resource_id: str, path: str = "", user: dict[str, Any] = Depends(current_user)) -> Any:
        with ctx.session() as session:
            row = member_resource(session, resource_id, user["id"])
            where = norm_path(path, allow_root=True)
            return ok({"path": where, "entries": list_dir(session, row, where),
                       "used_bytes": used_bytes(session, row.id), "max_bytes": MAX_PROJECT_BYTES})

    @router.get("/v1/project-resources/{resource_id}/files/content")
    def content_route(resource_id: str, path: str = "", version_id: str = "",
                      user: dict[str, Any] = Depends(current_user)) -> Any:
        with ctx.session() as session:
            row = member_resource(session, resource_id, user["id"])
            if version_id:
                ver = session.get(tm.TeamProjectFileVersion, version_id)
                if ver is None or ver.resource_id != row.id or not ver.object_key:
                    raise TeamNotFound("version not found", "team_project_file_version_not_found")
                meta = (ver.object_key, posixpath.basename(ver.path), int(ver.size_bytes), ver.sha256)
            else:
                f = _row(session, row.id, norm_path(path))
                if f is None or f.kind != "file":
                    raise TeamNotFound("file not found", "team_project_file_not_found")
                meta = (f.object_key, posixpath.basename(f.path), int(f.size_bytes), f.sha256)
        return _stream(ctx, *meta)

    @router.get("/v1/project-resources/{resource_id}/files/archive")
    def archive_route(resource_id: str, path: str = "", user: dict[str, Any] = Depends(current_user)) -> Any:
        with ctx.session() as session:
            row = member_resource(session, resource_id, user["id"])
            where = norm_path(path, allow_root=True)
            cut = len(where) + 1 if where else 0
            files = [(f.path[cut:], f.object_key) for f in _subtree(session, row.id, where) if f.kind == "file"]
            name = (posixpath.basename(where) or "shared-folder") + ".zip"
        return FileDownload(_archive(ctx, files), media_type="application/zip",
                                 headers={"Content-Disposition": _disposition(name)})

    @router.put("/v1/project-resources/{resource_id}/files/content")
    async def upload_route(resource_id: str, request: Request, path: str = "",
                           user: dict[str, Any] = Depends(current_user)) -> Any:
        where = norm_path(path)
        with ctx.session() as session:
            member_resource(session, resource_id, user["id"])
        key, sha, size = await receive(request, resource_id)

        def commit() -> dict[str, Any]:
            try:
                with ctx.session() as session:
                    row = member_resource(session, resource_id, user["id"])
                    changed = write_file(session, row, where, key=key, sha=sha, size=size, base=None,
                                         actor_type=ACTOR_MEMBER, actor_id=user["id"])
                    if changed:
                        notify(session, row, [where], actor_type=ACTOR_MEMBER, actor_id=user["id"])
                    view = file_view(_row(session, row.id, where))
            except Exception:
                _forget(ctx, key)
                raise
            if not changed:
                _forget(ctx, key)
            return view

        return ok(await asyncio.to_thread(commit))

    @router.post("/v1/project-resources/{resource_id}/files/folders")
    def folder_route(resource_id: str, body: dict[str, Any] = Body(default_factory=dict),
                     user: dict[str, Any] = Depends(current_user)) -> Any:
        with ctx.session() as session:
            row = member_resource(session, resource_id, user["id"])
            where = norm_path(body.get("path"))
            make_dir(session, row, where, actor_type=ACTOR_MEMBER, actor_id=user["id"])
            notify(session, row, [where], actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok({"path": where})

    @router.post("/v1/project-resources/{resource_id}/files/move")
    def move_route(resource_id: str, body: dict[str, Any] = Body(default_factory=dict),
                   user: dict[str, Any] = Depends(current_user)) -> Any:
        with ctx.session() as session:
            row = member_resource(session, resource_id, user["id"])
            src, dst = norm_path(body.get("from")), norm_path(body.get("to"))
            moved = move_path(session, row, src, dst, actor_type=ACTOR_MEMBER, actor_id=user["id"])
            notify(session, row, moved or [src, dst], actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok({"from": src, "to": dst})

    @router.delete("/v1/project-resources/{resource_id}/files")
    def delete_route(resource_id: str, path: str = "", user: dict[str, Any] = Depends(current_user)) -> Any:
        with ctx.session() as session:
            row = member_resource(session, resource_id, user["id"])
            where = norm_path(path)
            removed = delete_path(session, row, where, base=None, actor_type=ACTOR_MEMBER, actor_id=user["id"])
            notify(session, row, removed or [where], actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok({"path": where, "deleted": removed})

    @router.get("/v1/project-resources/{resource_id}/files/history")
    def history_route(resource_id: str, path: str = "", user: dict[str, Any] = Depends(current_user)) -> Any:
        with ctx.session() as session:
            row = member_resource(session, resource_id, user["id"])
            return ok(history(session, row.id, norm_path(path)))

    @router.get("/v1/project-resources/{resource_id}/files/deleted")
    def deleted_route(resource_id: str, user: dict[str, Any] = Depends(current_user)) -> Any:
        with ctx.session() as session:
            row = member_resource(session, resource_id, user["id"])
            return ok(deleted_files(session, row.id))

    @router.post("/v1/project-resources/{resource_id}/files/restore")
    def restore_route(resource_id: str, body: dict[str, Any] = Body(default_factory=dict),
                      user: dict[str, Any] = Depends(current_user)) -> Any:
        with ctx.session() as session:
            row = member_resource(session, resource_id, user["id"])
            path = restore(session, row, str(body.get("version_id") or ""), actor_type=ACTOR_MEMBER,
                           actor_id=user["id"])
            notify(session, row, [path], actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok(file_view(_row(session, row.id, path)))

    def git_target_for_member(resource_id: str, user_id: str) -> tuple[str, str, str, str]:
        with ctx.session() as session:
            row = session.get(tm.TeamProjectResource, resource_id)
            if row is None:
                raise TeamNotFound("resource not found", "team_project_files_not_found")
            require_member(session, row.space_id, user_id)
            access.require_resource(session, row, access.member(user_id), "team_project_files_not_found")
            return _git_target(session, row)

    @router.get("/v1/project-resources/{resource_id}/git/tree")
    def git_tree_route(resource_id: str, path: str = "", user: dict[str, Any] = Depends(current_user)) -> Any:
        target = git_target_for_member(resource_id, user["id"])
        where = norm_path(path, allow_root=True)
        return ok({"path": where, "entries": git_tree(*target, where)})

    @router.post("/v1/project-resources/{resource_id}/git/sizes")
    def git_sizes_route(resource_id: str, body: dict[str, Any], user: dict[str, Any] = Depends(current_user)) -> Any:
        target = git_target_for_member(resource_id, user["id"])
        paths = body.get("paths")
        if not isinstance(paths, list) or not 1 <= len(paths) <= GIT_TREE_MAX_PAGES * GIT_TREE_PAGE_SIZE:
            raise TeamError("paths must be a list of 1 to 1000 Git file paths", "team_invalid")
        if any(not isinstance(path, str) or not 1 <= len(path) <= MAX_GIT_BLOB_PATH or "\x00" in path for path in paths):
            raise TeamError("invalid Git file path", "team_invalid")
        return ok({"sizes": git_sizes(*target, list(dict.fromkeys(paths)))})

    @router.get("/v1/project-resources/{resource_id}/git/content")
    def git_content_route(resource_id: str, path: str = "", user: dict[str, Any] = Depends(current_user)) -> Any:
        target = git_target_for_member(resource_id, user["id"])
        where = norm_path(path)
        data = git_file(*target, where)
        return FileDownload(iter((data,)), media_type="application/octet-stream",
                            headers={"Content-Length": str(len(data)),
                                     "Content-Disposition": _disposition(posixpath.basename(where))})

    @router.get("/v1/project-resources/{resource_id}/git/archive")
    def git_archive_route(resource_id: str, path: str, user: dict[str, Any] = Depends(current_user)) -> Any:
        from awb_cp.team import vcs

        target = git_target_for_member(resource_id, user["id"])
        where = norm_path(path)
        upstream = vcs.gitlab_directory_archive(*target, where)
        try:
            prefix = upstream.read(4)
        except OSError as error:
            upstream.close()
            raise TeamError("could not read GitLab's ZIP", "team_vcs_unreachable", status=502) from error
        if prefix not in (b"PK\x03\x04", b"PK\x05\x06"):
            upstream.close()
            raise TeamError("GitLab did not return a ZIP archive", "team_vcs_unreachable", status=502)

        def chunks():
            yield prefix
            yield from iter(lambda: upstream.read(256 * 1024), b"")

        headers = {"Cache-Control": "no-store",
                   "Content-Disposition": _disposition(f"{posixpath.basename(where)}.zip")}
        length = upstream.headers.get("Content-Length", "")
        if length.isdigit():
            headers["Content-Length"] = length
        return FileDownload(chunks(), media_type="application/zip",
                            headers=headers, close=upstream.close)

    @router.get("/v1/project-resources/{resource_id}/ssh/tree")
    def ssh_tree_route(resource_id: str, path: str, user: dict[str, Any] = Depends(current_user)) -> Any:
        result = _ssh_files(ctx, resource_id, user["id"], path, action="list")
        entries = []
        for entry in result["entries"]:
            name = entry["name"]
            item = {"name": name, "path": f"{path}/{name}" if path else name, "kind": entry["kind"],
                     "size_bytes": entry["size_bytes"]}
            if entry.get("mtime"):
                item["updated_at"] = iso(datetime.fromtimestamp(entry["mtime"], timezone.utc))
            entries.append(item)
        entries.sort(key=lambda item: (item["kind"] != "dir", item["name"].casefold()))
        return ok({"path": path, "entries": entries})

    @router.get("/v1/project-resources/{resource_id}/ssh/content")
    def ssh_content_route(resource_id: str, path: str, user: dict[str, Any] = Depends(current_user)) -> Any:
        result = _ssh_files(ctx, resource_id, user["id"], path, action="read")
        data = base64.b64decode(result["data_b64"], validate=True)
        return FileDownload(iter((data,)), media_type="application/octet-stream",
                            headers={"Content-Length": str(len(data)), "Cache-Control": "no-store",
                                     "Content-Disposition": _disposition(posixpath.basename(path))})

    @router.get("/v1/project-resources/{resource_id}/ssh/stat")
    def ssh_stat_route(resource_id: str, path: str, user: dict[str, Any] = Depends(current_user)) -> Any:
        return ok(_ssh_files(ctx, resource_id, user["id"], path, action="stat"))

    @router.get("/v1/project-resources/{resource_id}/ssh/chunk")
    def ssh_chunk_route(resource_id: str, path: str, offset: int = Query(ge=0, le=2**53 - 1),
                        user: dict[str, Any] = Depends(current_user)) -> Any:
        return ok(_ssh_files(ctx, resource_id, user["id"], path, action="chunk", offset=offset))

    # ----- 节点 -----

    def node_run(session: Session, request: Request, authorization: str | None, resource_id: str,
                 run_id: str, *, sync_write: bool = False) -> tuple[tm.TeamProjectResource, tm.TeamRun]:
        node_id = authenticate_node(ctx, request, authorization)
        row = shared_resource(session, resource_id)
        from awb_cp.team.runs import RunService

        run = session.get(tm.TeamRun, run_id, with_for_update=sync_write, populate_existing=sync_write) if run_id else None
        if run is None or run.node_id != node_id or run.space_id != row.space_id:
            raise TeamNotFound("run not found", "team_run_not_found")
        if sync_write and run.chat_id:
            raise TeamError("private chat workspaces cannot sync changes to projects",
                            "team_chat_project_sync_forbidden", status=403)
        if sync_write and not RunService.delivery_allowed(session, run):
            raise TeamForbidden("run is no longer authorized to deliver", "team_project_access_blocked")
        principals = access.for_runtime(session, run)
        project = session.get(tm.TeamProject, row.project_id)
        if (project is None or not access.project_visible(session, project, principals)
                or project.visibility == access.PRIVATE and row.project_id not in access.run_projects(session, run)):
            raise TeamNotFound("project resource not found", "team_project_file_not_found")
        return row, run

    def node_base(raw: str) -> str:
        if raw != "none" and (len(raw) != 64 or any(c not in "0123456789abcdef" for c in raw)):
            raise TeamError("base must be a sha256 or none", "team_invalid")
        return raw

    @router.get("/node/v1/project-resources/{resource_id}/manifest")
    def node_manifest(resource_id: str, request: Request, run_id: str = "",
                      authorization: str | None = Header(default=None)) -> Any:
        authenticate_node(ctx, request, authorization)
        with ctx.session() as session:
            row = shared_resource(session, resource_id)
            if not access.allows(session, row.space_id, row.project_id, ()):
                row, _ = node_run(session, request, authorization, resource_id, run_id)
            return ok({"resource_id": row.id, "files": manifest(session, row.id)})

    @router.get("/node/v1/project-resources/{resource_id}/files/content")
    def node_content(resource_id: str, request: Request, path: str = "", run_id: str = "",
                     authorization: str | None = Header(default=None)) -> Any:
        authenticate_node(ctx, request, authorization)
        with ctx.session() as session:
            row = shared_resource(session, resource_id)
            if not access.allows(session, row.space_id, row.project_id, ()):
                row, _ = node_run(session, request, authorization, resource_id, run_id)
            f = _row(session, row.id, norm_path(path))
            if f is None or f.kind != "file":
                raise TeamNotFound("file not found", "team_project_file_not_found")
            meta = (f.object_key, posixpath.basename(f.path), int(f.size_bytes), f.sha256)
        return _stream(ctx, *meta)

    @router.put("/node/v1/project-resources/{resource_id}/files/content")
    async def node_upload(resource_id: str, request: Request, path: str = "", base: str = "", run_id: str = "",
                          conflict_of: str = "", authorization: str | None = Header(default=None)) -> Any:
        where, expected = norm_path(path), node_base(base)
        origin = norm_path(conflict_of) if conflict_of else ""
        with ctx.session() as session:
            node_run(session, request, authorization, resource_id, run_id, sync_write=True)
        key, sha, size = await receive(request, resource_id)

        def commit() -> dict[str, Any]:
            try:
                with ctx.session() as session:
                    row, run = node_run(session, request, authorization, resource_id, run_id, sync_write=True)
                    changed = write_file(session, row, where, key=key, sha=sha, size=size, base=expected,
                                         actor_type=ACTOR_EMPLOYEE, actor_id=run.employee_id, run_id=run.id,
                                         issue_id=run.issue_id, conflict_of=origin)
                    if changed:
                        notify(session, row, [where], actor_type=ACTOR_EMPLOYEE, actor_id=run.employee_id)
            except Exception:
                _forget(ctx, key)
                raise
            if not changed:
                _forget(ctx, key)
            return {"path": where, "sha256": sha}

        return ok(await asyncio.to_thread(commit))

    @router.delete("/node/v1/project-resources/{resource_id}/files")
    def node_delete(resource_id: str, request: Request, path: str = "", base: str = "", run_id: str = "",
                    authorization: str | None = Header(default=None)) -> Any:
        where, expected = norm_path(path), node_base(base)
        with ctx.session() as session:
            row, run = node_run(session, request, authorization, resource_id, run_id, sync_write=True)
            if expected == "none":
                raise TeamError("base must be the sha256 the run started from", "team_invalid")
            delete_path(session, row, where, base=expected, actor_type=ACTOR_EMPLOYEE, actor_id=run.employee_id,
                        run_id=run.id, issue_id=run.issue_id)
            notify(session, row, [where], actor_type=ACTOR_EMPLOYEE, actor_id=run.employee_id)
            return ok({"path": where})

