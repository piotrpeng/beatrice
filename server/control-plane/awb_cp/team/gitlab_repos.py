"""「在 GitLab 上新建」项目仓库：用团队空间的 GitLab 连接，在连接设好的组（``repo_namespace``）下建私有仓库，
默认分支 ``main`` 设为受保护（只有 Maintainer 能推、能合），数字员工只推自己的任务分支、经合并请求进主线。

上传的文件夹（zip）作为第一次提交，用 GitLab 提交接口分批写入；没上传就建一个带 README 的仓库（worktree 要有提交才能开分支）。
建好后资源存成普通 Git 资源 ``{"source": "git", "git_url"}``。中途失败把建了一半的仓库删掉。
"""

from __future__ import annotations

import base64
import io
import re
import zipfile
from typing import Any
from urllib.parse import quote

from sqlalchemy import select
from sqlalchemy.orm import Session

from awb_cp.team import models as tm
from awb_cp.team import vcs
from awb_cp.team.core import TeamConflict, TeamError

#: 一次提交请求最多带多少字节的文件内容（base64 前），GitLab 默认请求体上限远大于这个
BATCH_BYTES = 20 * 1024 * 1024
BATCH_FILES = 500


def repo_connection(session: Session, space_id: str) -> tm.TeamVcsConnection:
    """空间里设了「新建仓库的组」的那个 GitLab 连接（多个时取最早连的）。"""
    conn = session.scalar(select(tm.TeamVcsConnection).where(
        tm.TeamVcsConnection.space_id == space_id, tm.TeamVcsConnection.repo_namespace != "")
        .order_by(tm.TeamVcsConnection.created_at).limit(1))
    if conn is None:
        raise TeamError("connect GitLab in the team space settings and choose the group for new repositories first",
                        "team_gitlab_repo_not_configured")
    return conn


def resolve_namespace(instance_url: str, token: str, path: str) -> str:
    """组（或个人命名空间）路径 → GitLab 认的 full_path；令牌看不到就报错。"""
    path = (path or "").strip().strip("/")
    if not path:
        return ""
    try:
        data = vcs.gitlab_request(instance_url, token, "GET", f"/namespaces/{quote(path, safe='')}")
    except vcs.GitLabHTTPError as error:
        if error.http_status == 404:
            raise TeamError(f"GitLab group {path!r} not found, or the connection's account cannot see it",
                            "team_gitlab_namespace_not_found") from error
        raise
    return str((data or {}).get("full_path") or path)


def repo_path(name: str) -> str:
    """GitLab 仓库路径只认 ASCII：字母数字 . _ -，其余换成 -。中文名换完是空的就让调用方另给。"""
    return re.sub(r"[^a-z0-9._-]+", "-", name.strip().lower()).strip("-._")[:100]


def zip_files(data: bytes) -> list[tuple[str, bytes]]:
    """上传的 zip → [(相对路径, 内容)]；跳过目录，拒绝绝对路径和 ..。"""
    try:
        archive = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile as error:
        raise TeamError("the uploaded folder is not a valid zip archive", "team_invalid") from error
    out: list[tuple[str, bytes]] = []
    with archive:
        for info in archive.infolist():
            name = info.filename.replace("\\", "/")
            if info.is_dir() or not name:
                continue
            if name.startswith("/") or ".." in name.split("/"):
                raise TeamError(f"the uploaded folder has an unsafe path: {name}", "team_invalid")
            out.append((name, archive.read(info)))
    return out


def _batches(files: list[tuple[str, bytes]]) -> list[list[tuple[str, bytes]]]:
    out: list[list[tuple[str, bytes]]] = [[]]
    size = 0
    for item in files:
        if out[-1] and (size + len(item[1]) > BATCH_BYTES or len(out[-1]) >= BATCH_FILES):
            out.append([])
            size = 0
        out[-1].append(item)
        size += len(item[1])
    return out


def create_repo(conn: tm.TeamVcsConnection, *, name: str, path: str,
                files: list[tuple[str, bytes]] | None) -> dict[str, Any]:
    """建仓库 → ``{"git_url", "web_url"}``。``files`` 为 None / 空时建带 README 的空仓库。"""
    url, token = conn.instance_url, conn.access_token
    namespace = vcs.gitlab_request(url, token, "GET", f"/namespaces/{quote(conn.repo_namespace, safe='')}")
    try:
        project = vcs.gitlab_request(url, token, "POST", "/projects", {
            "name": name, "path": path, "namespace_id": (namespace or {}).get("id"), "visibility": "private",
            "default_branch": "main", "initialize_with_readme": not files})
    except vcs.GitLabHTTPError as error:
        if error.http_status == 400 and "taken" in error.message:
            raise TeamConflict(f"a repository named {path!r} already exists in {conn.repo_namespace}",
                               "team_gitlab_repo_exists") from error
        raise
    pid = project["id"]
    try:
        for i, batch in enumerate(_batches(files or [])):
            if not batch:
                continue
            vcs.gitlab_request(url, token, "POST", f"/projects/{pid}/repository/commits", {
                "branch": "main", "commit_message": "Initial upload" if i == 0 else f"Initial upload (part {i + 1})",
                "actions": [{"action": "create", "file_path": p, "encoding": "base64",
                             "content": base64.b64encode(content).decode("ascii")} for p, content in batch]})
        try:  # 实例默认可能已按自己的规则保护了 main：先拆掉再按我们的规则保护
            vcs.gitlab_request(url, token, "DELETE", f"/projects/{pid}/protected_branches/main")
        except vcs.GitLabHTTPError as error:
            if error.http_status != 404:
                raise
        vcs.gitlab_request(url, token, "POST", f"/projects/{pid}/protected_branches",
                           {"name": "main", "push_access_level": 40, "merge_access_level": 40})
    except Exception:
        try:
            vcs.gitlab_request(url, token, "DELETE", f"/projects/{pid}")
        except Exception:  # noqa: BLE001 - 删不掉也要把原错误报出去
            pass
        raise
    return {"git_url": str(project.get("http_url_to_repo") or ""), "web_url": str(project.get("web_url") or "")}
