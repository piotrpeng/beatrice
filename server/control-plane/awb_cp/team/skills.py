"""第 12 项：Skills。行为照 Multica skills（``handler/skill*.go``、``runtime_local_skills.go``）。

团队空间级 skill = ``SKILL.md`` 正文 + 支持文件，挂给多个数字员工；领运行时由 :class:`SkillsService` 打成
领取包的 ``skills``，节点落到数字员工工位的原生 skills 目录（``awb_node/team/runner.py``）。

- ``GET    /team/v1/spaces/{id}/skills``                     列表（不带正文）
- ``POST   /team/v1/spaces/{id}/skills``                     手动新建 ``{name, description?, content?, files?}``
- ``POST   /team/v1/spaces/{id}/skills/import``              导入 ``{blob_id | url, on_conflict?}``（zip/.skill 包、GitHub / Skills.sh / ClawHub）
- ``POST   /team/v1/skills/fetch-url``                       ``{url, kind: skill|plugin, agent?}`` 只下载打包成 zip 交回，不落库；
  给 Solo「从 URL 导入」装进个人 HOME 用（插件只认 GitHub 上带 ``.claude-plugin`` / ``.codex-plugin`` 清单的目录）
- ``POST   /team/v1/spaces/{id}/skills/import-local``        从数字员工工位或自己的 Solo 复制
  ``{employee_id | mine: true, path, name?, description?, on_conflict?}``
- ``GET    /team/v1/employees/{id}/local-skills``            数字员工工位里已有的 skill（~/.claude/skills、~/.codex/skills、~/.agents/skills），
  每项带 ``disabled``
- ``GET    /team/v1/me/local-skills``                        自己 Solo 个人 HOME 里已有的 skill（同上三个目录）
- ``PUT    /team/v1/employees/{id}/runtime-skills/enabled``  ``{name, enabled}`` 停用 / 恢复工位自带的 skill（能管这个数字员工的人）；
  领取包带 ``disabled_skills``，节点在运行前把它们关掉
- ``GET    /team/v1/skills/{id}/labels``、``POST .../labels`` ``{label_id}``、``DELETE .../labels/{label_id}``  Skill 标签
  （``resource_type=skill`` 的标签；挂 / 摘要能管这个 skill）
- ``GET|PUT|DELETE /team/v1/skills/{id}``                    详情（带正文、文件、挂载的数字员工）/ 改 / 删（创建者、空间 owner/admin）
- ``POST   /team/v1/skills/{id}/refresh``                    从来源更新（GitHub / Skills.sh / ClawHub 导入的）
- ``GET    /team/v1/skills/{id}/files``、``PUT .../files`` ``{path, content}``、``PATCH .../files/{file_id}`` ``{path}``（重命名，
  目标路径已有文件回 409 ``team_skill_file_exists``）、``DELETE .../files/{file_id}``
- ``GET    /team/v1/skills/{id}/versions``、``GET .../versions/{v}``、``POST .../versions/{v}/restore``  版本史（第 29 项，
  照 Paperclip company_skill_versions）：每次保存（人、工具、导入、从来源更新、文件增删改）存一份完整快照（正文 + 全部文件
  + config），``version += 1``；恢复 = 把 v 的内容存成新版本。改内容的写接口可带 ``expected_version``（工具必带），
  对不上回 409 ``skill_version_conflict``
- ``GET|PUT /team/v1/employees/{id}/skills``、``POST .../skills/add``、``PUT .../skills/{skill_id}/enabled``、
  ``DELETE .../skills/{skill_id}``                            挂载（能管这个数字员工的人）；从下一次运行生效

实时：``skill:created|updated|deleted``；挂载变化发 ``employee:updated``。
"""

from __future__ import annotations

import base64
import binascii
import io
import os
import posixpath
import re
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from dataclasses import dataclass, field
from typing import Any, Callable

from fastapi import APIRouter, Body, Depends
from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from awb_common import json_codec
from awb_common.skill_md import ensure_frontmatter, parse_frontmatter
from awb_cp.team import project_access
from awb_cp.team import models as tm
from awb_cp.team import revisions
from awb_cp.team.blobs import read_blob
from awb_cp.team.core import (
    LONG_TEXT_MAX,
    ACTOR_EMPLOYEE,
    ACTOR_MEMBER,
    ACTOR_SYSTEM,
    ROLE_ADMIN,
    ROLE_OWNER,
    RunIdentity,
    TeamConflict,
    TeamContext,
    TeamError,
    TeamForbidden,
    TeamNotFound,
    can_manage_employee,
    can_view_employee,
    display_name,
    iso,
    member_role,
    new_id,
    ok,
    publish,
    require_member,
    user_dependency,
)

RESERVED_PATH = "SKILL.md"
MAX_NAME = 128
MAX_PATH = 512
#: 照 Multica：单文件 1 MiB、支持文件合计 8 MiB、最多 512 个；上传的压缩包 16 MiB
MAX_FILE_BYTES = 1 << 20
MAX_TOTAL_BYTES = 8 << 20
MAX_FILES = 512
MAX_ARCHIVE_BYTES = 16 << 20
ON_CONFLICT = ("fail", "overwrite", "rename", "skip")
MAX_RENAME = 50
#: 能「从来源更新」的来源（手动、压缩包、工位复制的没有托管来源）
REFRESHABLE = ("github", "skills_sh", "clawhub")
#: 从 URL 导入的总时限：一次导入不做长链路
URL_IMPORT_DEADLINE = 60.0
CLAWHUB_API = "https://clawhub.ai/api/v1"

_BINARY_EXT = {
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".tiff", ".ico", ".heic",
    ".ttf", ".otf", ".woff", ".woff2", ".eot",
    ".zip", ".gz", ".tar", ".bz2", ".7z", ".rar",
    ".pdf", ".docx", ".xlsx", ".pptx", ".doc", ".xls", ".ppt",
    ".mp3", ".mp4", ".wav", ".avi", ".mov", ".webm", ".m4a", ".flac",
    ".exe", ".dll", ".so", ".dylib", ".class", ".jar", ".wasm",
    ".db", ".sqlite", ".sqlite3", ".pyc",
}


# ---------------------------------------------------------------------------
# SKILL.md 与路径
# ---------------------------------------------------------------------------


def clean_path(raw: Any) -> str | None:
    """支持文件的相对路径：不许绝对路径、盘符、以 ``/`` 结尾、含 ``..`` 段、NUL；``\\`` 当分隔符。"""
    text = str(raw or "").replace("\\", "/").strip()
    if (not text or "\x00" in text or text.startswith("/") or text.endswith("/")
            or re.match(r"^[A-Za-z]:", text) or ".." in text.split("/")):
        return None
    norm = posixpath.normpath(text)
    if norm in (".", "") or norm == ".." or norm.startswith("../") or len(norm) > MAX_PATH:
        return None
    return norm


def is_reserved(path: str) -> bool:
    return path.lower() == RESERVED_PATH.lower()


def skill_slug(name: str, skill_id: str) -> str:
    slug = re.sub(r"[^a-z0-9-]+", "-", (name or "").lower()).strip("-")[:60].strip("-")
    return slug or f"skill-{skill_id[-8:]}"


# ---------------------------------------------------------------------------
# 导入包：压缩包 / URL / 工位复制都先变成 Bundle
# ---------------------------------------------------------------------------


@dataclass
class Bundle:
    name: str
    description: str
    content: str
    files: dict[str, str] = field(default_factory=dict)
    origin: dict[str, Any] | None = None
    total: int = 0

    def add(self, path: str, content: str) -> None:
        """加一个支持文件；二进制资源跳过，超上限整次导入失败（不悄悄截断）。"""
        if posixpath.splitext(path)[1].lower() in _BINARY_EXT or "\x00" in content:
            return
        size = len(content.encode("utf-8"))
        if size > MAX_FILE_BYTES:
            raise TeamError(f"file {path} exceeds {MAX_FILE_BYTES} bytes", "team_skill_too_large", status=413)
        if len(self.files) >= MAX_FILES:
            # 超限那一刻的个数（遇到第一个超限的文件就停，不预扫整包）
            raise TeamError(f"import cap exceeded: import bundle would contain {len(self.files) + 1} files, "
                            f"exceeding the {MAX_FILES} file limit", "team_skill_too_large", status=413)
        if self.total + size > MAX_TOTAL_BYTES:
            raise TeamError(f"skill files exceed {MAX_TOTAL_BYTES} bytes in total", "team_skill_too_large", status=413)
        self.files[path] = content
        self.total += size


def _ignored(rel: str) -> bool:
    """编辑器 / 系统杂物和 LICENSE 不进支持文件（照 Multica isIgnoredArchiveEntry）。"""
    if any(seg in ("", "__MACOSX") or seg.startswith(".") for seg in rel.split("/")):
        return True
    return posixpath.basename(rel).lower() in ("license", "license.md", "license.txt")


def _decode(data: bytes) -> str | None:
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return None


def parse_archive(data: bytes, filename: str) -> Bundle:
    """``.skill`` / ``.zip``：以最浅的 SKILL.md 所在目录为根（照 Multica parseSkillArchive）。"""
    if len(data) > MAX_ARCHIVE_BYTES:
        raise TeamError(f"skill archive exceeds {MAX_ARCHIVE_BYTES} bytes", "team_skill_too_large", status=413)
    try:
        zf = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile as error:
        raise TeamError("uploaded file is not a valid .skill/.zip archive", "team_skill_archive_invalid") from error
    entries: list[tuple[str, zipfile.ZipInfo]] = []
    for info in zf.infolist():
        if info.is_dir() or info.filename.endswith("\\"):
            continue
        path = clean_path(info.filename)
        if path is not None:
            entries.append((path, info))
    roots = sorted((posixpath.dirname(p) for p, _ in entries if is_reserved(posixpath.basename(p))),
                   key=lambda d: (0 if not d else d.count("/") + 1, d))
    if not roots:
        raise TeamError("archive does not contain a SKILL.md", "team_skill_archive_invalid")
    root = roots[0]
    prefix = f"{root}/" if root else ""

    def read(info: zipfile.ZipInfo) -> str | None:
        with zf.open(info) as fh:
            raw = fh.read(MAX_FILE_BYTES + 1)
        return None if len(raw) > MAX_FILE_BYTES else _decode(raw)

    main = next(info for p, info in entries if posixpath.dirname(p) == root and is_reserved(posixpath.basename(p)))
    content = read(main)
    if content is None:
        raise TeamError("SKILL.md is too large or not UTF-8 text", "team_skill_archive_invalid")
    name, description = parse_frontmatter(content)
    if not name:
        base = posixpath.basename(root) if root else posixpath.splitext(posixpath.basename(
            (filename or "").replace("\\", "/")))[0]
        name = base.strip()
    if not name:
        raise TeamError("could not determine the skill name: SKILL.md has no name field and the archive is unnamed",
                        "team_skill_archive_invalid")
    bundle = Bundle(name=name, description=description, content=content)
    for path, info in sorted(entries):
        if prefix and not path.startswith(prefix):
            continue
        rel = path[len(prefix):]
        if not rel or is_reserved(posixpath.basename(rel)) or _ignored(rel):
            continue
        body = read(info)
        if body is not None:  # 单个过大 / 非文本的资源跳过，和工位导入一致
            bundle.add(rel, body)
    return bundle


# ---------------------------------------------------------------------------
# 从 URL 导入：只认 github.com / skills.sh / clawhub.ai，请求只发往它们固定的主机
# ---------------------------------------------------------------------------


class _Fetcher:
    def __init__(self) -> None:
        self.deadline = time.monotonic() + URL_IMPORT_DEADLINE

    def get(self, url: str, *, limit: int = MAX_FILE_BYTES) -> bytes:
        left = self.deadline - time.monotonic()
        if left <= 0:
            raise TeamError("import took too long; try a smaller skill or upload it as a .zip",
                            "team_skill_import_unavailable", status=504)
        request = urllib.request.Request(url, headers={"User-Agent": "kwork-control-plane",
                                                       "Accept": "application/json, text/plain, */*"})
        host = (urllib.parse.urlsplit(url).hostname or "").lower()
        token = os.environ.get("GITHUB_TOKEN", "").strip()
        if token and host in ("api.github.com", "raw.githubusercontent.com"):
            request.add_header("Authorization", f"Bearer {token}")
        try:
            with urllib.request.urlopen(request, timeout=min(20.0, left)) as resp:  # noqa: S310 - 固定主机
                data = resp.read(limit + 1)
        except urllib.error.HTTPError as error:
            if error.code == 404:
                raise TeamNotFound(f"not found at {host}: {url}", "team_skill_import_not_found") from error
            hint = " (GitHub API rate limit? set GITHUB_TOKEN on the control plane)" if error.code in (403, 429) \
                and "github" in host else ""
            raise TeamError(f"{host} returned HTTP {error.code}{hint}", "team_skill_import_unavailable",
                            status=502) from error
        except (urllib.error.URLError, OSError) as error:
            reason = getattr(error, "reason", error)
            raise TeamError(f"the control plane could not reach {host} ({reason}); it may have no internet access — "
                            "download the skill and import it as a .zip instead", "team_skill_import_unavailable",
                            status=502) from error
        if len(data) > limit:
            raise TeamError(f"file exceeds {limit} bytes: {url}", "team_skill_too_large", status=413)
        return data

    def json(self, url: str) -> Any:
        try:
            return json_codec.loads(self.get(url, limit=MAX_ARCHIVE_BYTES))
        except ValueError as error:
            raise TeamError(f"unexpected response from {url}", "team_skill_import_unavailable", status=502) from error

    def text(self, url: str) -> str | None:
        return _decode(self.get(url))


def _gh_tree(f: _Fetcher, owner: str, repo: str, ref: str) -> list[dict[str, Any]]:
    q = urllib.parse.quote
    data = f.json(f"https://api.github.com/repos/{q(owner)}/{q(repo)}/git/trees/{q(ref, safe='')}?recursive=1")
    return [e for e in data.get("tree") or [] if isinstance(e, dict)]


def _gh_default_branch(f: _Fetcher, owner: str, repo: str) -> str:
    q = urllib.parse.quote
    try:
        return str(f.json(f"https://api.github.com/repos/{q(owner)}/{q(repo)}").get("default_branch") or "main")
    except TeamNotFound:
        raise
    except TeamError:
        return "main"


def _gh_bundle(f: _Fetcher, owner: str, repo: str, ref: str, skill_dir: str, fallback_name: str,
               origin: dict[str, Any]) -> Bundle:
    tree = _gh_tree(f, owner, repo, ref)
    prefix = f"{skill_dir}/" if skill_dir else ""
    raw = (f"https://raw.githubusercontent.com/{urllib.parse.quote(owner)}/{urllib.parse.quote(repo)}/"
           f"{urllib.parse.quote(ref)}/")
    content = f.text(raw + urllib.parse.quote(f"{prefix}{RESERVED_PATH}"))
    if content is None:
        raise TeamError("SKILL.md is not UTF-8 text", "team_skill_import_invalid")
    name, description = parse_frontmatter(content)
    bundle = Bundle(name=name or fallback_name, description=description, content=content, origin=origin)
    for entry in sorted(tree, key=lambda e: str(e.get("path"))):
        path = str(entry.get("path") or "")
        if entry.get("type") != "blob" or (prefix and not path.startswith(prefix)):
            continue
        rel = clean_path(path[len(prefix):])
        if not rel or is_reserved(posixpath.basename(rel)) or _ignored(rel):
            continue
        if posixpath.splitext(rel)[1].lower() in _BINARY_EXT or int(entry.get("size") or 0) > MAX_FILE_BYTES:
            continue
        body = f.text(raw + urllib.parse.quote(path))
        if body is not None:
            bundle.add(rel, body)
    return bundle


def _skill_md_dirs(tree: list[dict[str, Any]]) -> list[str]:
    return [posixpath.dirname(str(e["path"])) for e in tree
            if e.get("type") == "blob" and posixpath.basename(str(e.get("path"))) == RESERVED_PATH]


def _from_github(f: _Fetcher, url: str, parts: list[str]) -> Bundle:
    if len(parts) < 2:
        raise TeamError("expected github.com/<owner>/<repo>[/tree/<ref>/<path>]", "team_skill_import_invalid")
    owner, repo = parts[0], parts[1].removesuffix(".git")
    ref, skill_dir = "", ""
    if len(parts) >= 4 and parts[2] in ("tree", "blob"):
        # ponytail: 分支名带 / 时取不准（release/v2），要支持就按 Multica resolveGitHubRefAndPath 逐段问 API
        ref, skill_dir = parts[3], "/".join(parts[4:])
    if posixpath.basename(skill_dir).lower() == RESERVED_PATH.lower():
        skill_dir = posixpath.dirname(skill_dir)
    ref = ref or _gh_default_branch(f, owner, repo)
    if not skill_dir:
        dirs = _skill_md_dirs(_gh_tree(f, owner, repo, ref))
        if "" not in dirs:
            if len(dirs) != 1:
                raise TeamError(f"{owner}/{repo} has {len(dirs)} skills and no SKILL.md at its root; paste the URL "
                                "of one skill folder", "team_skill_import_invalid")
            skill_dir = dirs[0]
    origin = {"type": "github", "source_url": url, "owner": owner, "repo": repo, "ref": ref, "path": skill_dir}
    return _gh_bundle(f, owner, repo, ref, skill_dir, posixpath.basename(skill_dir) or repo, origin)


def _from_skills_sh(f: _Fetcher, url: str, parts: list[str]) -> Bundle:
    if len(parts) != 3:
        raise TeamError("expected URL format: skills.sh/<owner>/<repo>/<skill-name>", "team_skill_import_invalid")
    owner, repo, skill = parts
    ref = _gh_default_branch(f, owner, repo)
    dirs = _skill_md_dirs(_gh_tree(f, owner, repo, ref))
    matches = sorted((d for d in dirs if posixpath.basename(d) == skill), key=lambda d: (d.count("/"), d))
    if not matches and "" in dirs and repo == skill:
        matches = [""]
    if not matches:
        raise TeamNotFound(f"SKILL.md not found in repository {owner}/{repo} for skill {skill}",
                           "team_skill_import_not_found")
    origin = {"type": "skills_sh", "source_url": url, "owner": owner, "repo": repo, "skill": skill}
    return _gh_bundle(f, owner, repo, ref, matches[0], skill, origin)


def _from_clawhub(f: _Fetcher, url: str, parts: list[str]) -> Bundle:
    if not parts or len(parts) > 2:
        raise TeamError("expected clawhub.ai/<owner>/<slug>", "team_skill_import_invalid")
    slug = parts[-1]
    q = urllib.parse.quote
    meta = f.json(f"{CLAWHUB_API}/skills/{q(slug)}")
    skill = meta.get("skill") or {}
    version = str((skill.get("tags") or {}).get("latest") or (meta.get("latestVersion") or {}).get("version") or "")
    paths = [RESERVED_PATH]
    if version:
        detail = f.json(f"{CLAWHUB_API}/skills/{q(slug)}/versions/{q(version)}")
        paths = [str(x.get("path")) for x in (detail.get("version") or {}).get("files") or [] if x.get("path")]
    bundle = Bundle(name=str(skill.get("displayName") or slug), description=str(skill.get("summary") or ""),
                    content="", origin={"type": "clawhub", "source_url": url, "slug": slug})
    for path in paths:
        file_url = f"{CLAWHUB_API}/skills/{q(slug)}/file?path={q(path)}" + (f"&version={q(version)}" if version else "")
        body = f.text(file_url) if path == RESERVED_PATH or posixpath.splitext(path)[1].lower() not in _BINARY_EXT \
            else None
        rel = clean_path(path)
        if body is None or rel is None:
            continue
        if is_reserved(rel):
            bundle.content = body
        elif not _ignored(rel):
            bundle.add(rel, body)
    if not bundle.content:
        raise TeamError(f"clawhub import: SKILL.md is empty or missing for {slug}", "team_skill_import_invalid")
    return bundle


def _split_url(url: str) -> tuple[str, str, list[str]]:
    raw = str(url or "").strip()
    if not raw:
        raise TeamError("url required", "team_skill_import_invalid")
    normalized = raw if raw.startswith(("http://", "https://")) else f"https://{raw}"
    parsed = urllib.parse.urlsplit(normalized)
    host = (parsed.hostname or "").lower().removeprefix("www.")
    return normalized, host, [p for p in parsed.path.split("/") if p]


#: Solo 从 URL 装进个人目录的技能 / 插件根上带这个文件记来源，节点列表读它，桌面据此「从来源更新」
ORIGIN_FILE = ".kwork-origin.json"


def bundle_zip(bundle: Bundle) -> bytes:
    """Bundle → 根上就是 SKILL.md 的 zip，交给节点 ``skill_install_package`` 装进个人 HOME。"""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(RESERVED_PATH, ensure_frontmatter(bundle.content, bundle.name, bundle.description))
        if bundle.origin:
            zf.writestr(ORIGIN_FILE, json_codec.dump_text(bundle.origin))
        for path, content in bundle.files.items():
            zf.writestr(path, content)
    return buf.getvalue()


#: Claude / Codex 原生插件的清单位置（相对插件根）
PLUGIN_MANIFESTS = {"claude-code": ".claude-plugin/plugin.json", "codex": ".codex-plugin/plugin.json"}
MAX_PLUGIN_FILES = 1024


def fetch_plugin_url(url: str, agent: str) -> tuple[str, bytes]:
    """GitHub 上的一个插件目录 → (插件名, 根上就是插件的 zip)。插件带脚本、图标，二进制也要，点文件也要。"""
    manifest = PLUGIN_MANIFESTS.get(agent)
    if manifest is None:
        raise TeamError("agent must be claude-code or codex", "team_skill_invalid")
    normalized, host, parts = _split_url(url)
    if host != "github.com":
        raise TeamError(f"unsupported source: {host} (plugins can only be imported from github.com)",
                        "team_skill_import_unsupported")
    if len(parts) < 2:
        raise TeamError("expected github.com/<owner>/<repo>[/tree/<ref>/<path>]", "team_skill_import_invalid")
    owner, repo = parts[0], parts[1].removesuffix(".git")
    f = _Fetcher()
    ref, plugin_dir = (parts[3], "/".join(parts[4:]).strip("/")) if len(parts) >= 4 and parts[2] in ("tree", "blob") \
        else (_gh_default_branch(f, owner, repo), "")
    tree = [e for e in _gh_tree(f, owner, repo, ref) if e.get("type") == "blob"]
    roots = sorted(str(e["path"])[: -len(manifest)].rstrip("/") for e in tree
                   if str(e.get("path")) == manifest or str(e.get("path")).endswith(f"/{manifest}"))
    if plugin_dir not in roots:
        under = [r for r in roots if not plugin_dir or r.startswith(f"{plugin_dir}/")]
        if len(under) != 1:
            where = f"{owner}/{repo}" + (f"/{plugin_dir}" if plugin_dir else "")
            raise TeamError(f"{where} has {len(under)} plugins with {manifest}; paste the URL of one plugin folder",
                            "team_skill_import_invalid")
        plugin_dir = under[0]
    prefix = f"{plugin_dir}/" if plugin_dir else ""
    entries = [e for e in tree if str(e["path"]).startswith(prefix)]
    if len(entries) > MAX_PLUGIN_FILES:
        raise TeamError(f"a plugin can have at most {MAX_PLUGIN_FILES} files", "team_skill_too_large", status=413)
    if sum(int(e.get("size") or 0) for e in entries) > MAX_ARCHIVE_BYTES:
        raise TeamError(f"plugin exceeds {MAX_ARCHIVE_BYTES} bytes", "team_skill_too_large", status=413)
    raw = (f"https://raw.githubusercontent.com/{urllib.parse.quote(owner)}/{urllib.parse.quote(repo)}/"
           f"{urllib.parse.quote(ref)}/")
    from concurrent.futures import ThreadPoolExecutor

    with ThreadPoolExecutor(8) as pool:
        bodies = list(pool.map(lambda e: f.get(raw + urllib.parse.quote(str(e["path"])), limit=MAX_ARCHIVE_BYTES),
                               entries))
    buf = io.BytesIO()
    name = ""
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for entry, body in zip(entries, bodies):
            rel = clean_path(str(entry["path"])[len(prefix):])
            if rel is None:
                continue
            zf.writestr(rel, body)
            if rel == manifest:
                try:
                    name = str(json_codec.loads(body).get("name") or "").strip()
                except (ValueError, AttributeError):
                    name = ""
        zf.writestr(ORIGIN_FILE, json_codec.dump_text({"type": "github", "source_url": normalized, "owner": owner, "repo": repo,
                                             "ref": ref, "path": plugin_dir}))
    return name or posixpath.basename(plugin_dir) or repo, buf.getvalue()


#: 照 Multica clawHubSearchStatsLimit：只给前几条补安装数，别把一次搜索变成几十次请求
SEARCH_STATS_LIMIT = 10


def search_clawhub(query: str) -> list[dict[str, Any]]:
    """照 Multica ``skill search``：查 ClawHub，回 ``{name, url, source, description, install_count?}``。"""
    query = str(query or "").strip()
    if not query:
        raise TeamError("query is required", "team_skill_search_invalid")
    f = _Fetcher()
    found = (f.json(f"{CLAWHUB_API}/search?q={urllib.parse.quote(query)}") or {}).get("results") or []
    out = []
    for i, hit in enumerate(r for r in found if r.get("slug")):
        slug, owner = hit["slug"], hit.get("ownerHandle") or ""
        item = {"name": hit.get("displayName") or slug, "source": "clawhub.ai", "description": hit.get("summary") or "",
                "url": "https://clawhub.ai/" + (f"{urllib.parse.quote(owner)}/" if owner else "") + urllib.parse.quote(slug)}
        if i < SEARCH_STATS_LIMIT:
            try:
                stats = (f.json(f"{CLAWHUB_API}/skills/{urllib.parse.quote(slug)}").get("skill") or {}).get("stats") or {}
                item["install_count"] = stats.get("installsAllTime") or stats.get("installsCurrent") or 0
            except TeamError:
                pass  # 安装数拿不到不影响搜索结果
        out.append(item)
    return out


def refresh_source(row: tm.TeamSkill) -> str:
    """可从来源更新的技能返回来源地址，其余报错（HTTP 与 ``skill_refresh`` 共用）。"""
    origin = (row.config_json or {}).get("origin") or {}
    if origin.get("type") not in REFRESHABLE or not origin.get("source_url"):
        raise TeamError("only skills imported from GitHub, Skills.sh or ClawHub can be updated from source; "
                        "re-import this one instead", "team_skill_not_refreshable")
    return str(origin["source_url"])


def fetch_url(url: str) -> Bundle:
    normalized, host, parts = _split_url(url)
    raw = str(url or "").strip()
    f = _Fetcher()
    if host == "github.com":
        return _from_github(f, normalized, parts)
    if host == "skills.sh":
        return _from_skills_sh(f, normalized, parts)
    if host == "clawhub.ai":
        return _from_clawhub(f, normalized, parts)
    raise TeamError(f"unsupported source: {host or raw} (supported: github.com, skills.sh, clawhub.ai)",
                    "team_skill_import_unsupported")


# ---------------------------------------------------------------------------
# 视图与权限
# ---------------------------------------------------------------------------


def _get(session: Session, skill_id: str, user_id: str) -> tm.TeamSkill:
    row = session.get(tm.TeamSkill, skill_id)
    if row is None:
        raise TeamNotFound("skill not found", "team_skill_not_found")
    require_member(session, row.space_id, user_id)
    return row


def can_manage_skill(session: Session, row: tm.TeamSkill, user_id: str) -> bool:
    return row.created_by == user_id or member_role(session, row.space_id, user_id) in (ROLE_OWNER, ROLE_ADMIN)


def _managed(session: Session, skill_id: str, user_id: str) -> tm.TeamSkill:
    row = _get(session, skill_id, user_id)
    if not can_manage_skill(session, row, user_id):
        raise TeamForbidden("only the skill creator or a team space owner/admin can manage this skill",
                            "team_skill_manage_forbidden")
    return row


def _mounts(session: Session, skill_ids: list[str]) -> dict[str, list[tuple[tm.TeamEmployeeSkill, tm.TeamEmployee]]]:
    out: dict[str, list[tuple[tm.TeamEmployeeSkill, tm.TeamEmployee]]] = {}
    if not skill_ids:
        return out
    rows = session.execute(
        select(tm.TeamEmployeeSkill, tm.TeamEmployee)
        .join(tm.TeamEmployee, tm.TeamEmployee.user_id == tm.TeamEmployeeSkill.employee_id)
        .where(tm.TeamEmployeeSkill.skill_id.in_(skill_ids), tm.TeamEmployee.archived_at.is_(None))
        .order_by(tm.TeamEmployee.name)
    ).all()
    for link, emp in rows:
        out.setdefault(link.skill_id, []).append((link, emp))
    return out


def _labels(session: Session, skill_ids: list[str]) -> dict[str, list[dict[str, Any]]]:
    from awb_cp.team.issues import label_view

    out: dict[str, list[dict[str, Any]]] = {}
    if skill_ids:
        rows = session.execute(select(tm.TeamSkillLabel.skill_id, tm.TeamLabel)
                               .join(tm.TeamLabel, tm.TeamLabel.id == tm.TeamSkillLabel.label_id)
                               .where(tm.TeamSkillLabel.skill_id.in_(skill_ids)).order_by(tm.TeamLabel.name)).all()
        for skill_id, label in rows:
            out.setdefault(skill_id, []).append(label_view(label))
    return out


def _files(session: Session, skill_id: str) -> list[tm.TeamSkillFile]:
    return list(session.scalars(select(tm.TeamSkillFile).where(tm.TeamSkillFile.skill_id == skill_id)
                                .order_by(tm.TeamSkillFile.path)))


def file_view(row: tm.TeamSkillFile, *, with_content: bool = True) -> dict[str, Any]:
    view = {"id": row.id, "skill_id": row.skill_id, "path": row.path, "size": len(row.content.encode("utf-8")),
            "created_at": row.created_at, "updated_at": row.updated_at}
    if with_content:
        view["content"] = row.content
    return view


def skill_view(
    session: Session,
    row: tm.TeamSkill,
    viewer_id: str | None = None,
    *,
    detail: bool = False,
    mounts: list[tuple[tm.TeamEmployeeSkill, tm.TeamEmployee]] | None = None,
    labels: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """列表视图不带正文；``detail`` 带 SKILL.md、文件和挂载它的数字员工。只列看得见的数字员工。"""
    config = row.config_json or {}
    links = mounts if mounts is not None else _mounts(session, [row.id]).get(row.id, [])
    if viewer_id is not None:
        links = [(link, emp) for link, emp in links if can_view_employee(session, emp, viewer_id)]
    view: dict[str, Any] = {
        "id": row.id,
        "space_id": row.space_id,
        "name": row.name,
        "description": row.description,
        "config": config,
        "origin": config.get("origin") if isinstance(config, dict) else None,
        "created_by": row.created_by,
        "created_by_name": display_name(session, row.created_by),
        "created_at": row.created_at,
        "updated_at": row.updated_at,
        "version": int(row.version or 1),
        "employee_count": len(links),
        "labels": labels if labels is not None else _labels(session, [row.id]).get(row.id, []),
    }
    if viewer_id is not None:
        view["can_manage"] = can_manage_skill(session, row, viewer_id)
    if detail:
        view["content"] = row.content
        view["files"] = [file_view(f) for f in _files(session, row.id)]
        view["employees"] = [
            {"id": emp.user_id, "name": emp.name, "enabled": bool(link.enabled),
             **({"can_manage": can_manage_employee(session, emp, viewer_id)} if viewer_id is not None else {})}
            for link, emp in links
        ]
    return view


def _publish(session: Session, event_type: str, row: tm.TeamSkill, actor_type: str, actor_id: str) -> None:
    payload = {"skill": skill_view(session, row)} if event_type != "skill:deleted" else {"skill_id": row.id}
    publish(session, event_type, payload, space_id=row.space_id, actor_type=actor_type, actor_id=actor_id)


# ---------------------------------------------------------------------------
# 版本史（第 29 项）
# ---------------------------------------------------------------------------


def _latest_version(session: Session, skill_id: str, *, lock: bool = False) -> tm.TeamSkillVersion | None:
    query = (select(tm.TeamSkillVersion).where(tm.TeamSkillVersion.skill_id == skill_id)
             .order_by(tm.TeamSkillVersion.version.desc()).limit(1))
    # 加锁读拿最新已提交的一版（MySQL 可重复读下普通读停在事务开头的快照）
    return session.scalar(query.with_for_update() if lock else query)


def _snapshot(session: Session, row: tm.TeamSkill) -> dict[str, Any]:
    return {"name": row.name, "description": row.description, "content": row.content,
            "files_json": [{"path": f.path, "content": f.content} for f in _files(session, row.id)],
            "config_json": row.config_json or {}}


def begin_write(session: Session, row: tm.TeamSkill, expected: Any) -> None:
    """改内容前调：对技能行加锁读（同一技能的保存排队，后到的读到先到的结果），再核对 ``expected_version``。

    带了 ``expected_version`` 就要等于当前版本：防两人（或人和数字员工）同时改、后存的盖掉先存的；
    没带的两次保存也按先后各出一个版本，不会撞版本号的唯一键。"""
    session.refresh(row, with_for_update=True)
    if expected is None:
        return
    if not isinstance(expected, int) or isinstance(expected, bool):
        raise TeamError("expected_version must be an integer", "team_skill_invalid")
    current = int(row.version or 1)
    if expected != current:
        raise TeamConflict(f"this skill was changed by someone else and is now version {current}; reload it, "
                           "re-apply your change and pass the new expected_version", "skill_version_conflict",
                           data={"current_version": current})


def _save_version(session: Session, row: tm.TeamSkill, *, actor_type: str, actor_id: str, run_id: str | None = None,
                  restored_from: int | None = None) -> None:
    """改完内容后调：存一份完整快照、``version += 1``。内容和上一版一模一样的保存不出新版本（恢复除外）。"""
    session.flush()
    snap = _snapshot(session, row)
    latest = _latest_version(session, row.id, lock=True)
    if latest is not None and restored_from is None and all(getattr(latest, k) == v for k, v in snap.items()):
        return
    row.version = (latest.version if latest is not None else 0) + 1
    session.add(tm.TeamSkillVersion(id=new_id("tskv"), skill_id=row.id, space_id=row.space_id, version=row.version,
                                    **snap, created_by_type=actor_type, created_by_id=actor_id or "", run_id=run_id,
                                    restored_from_version=restored_from, created_at=iso()))
    session.flush()


def _actor_name(session: Session, actor_type: str, actor_id: str) -> str:
    if actor_type == ACTOR_EMPLOYEE:
        emp = session.get(tm.TeamEmployee, actor_id)
        return emp.name if emp is not None else ""
    return display_name(session, actor_id)


def version_view(session: Session, v: tm.TeamSkillVersion, *, detail: bool = False) -> dict[str, Any]:
    view: dict[str, Any] = {
        "skill_id": v.skill_id, "version": v.version, "name": v.name,
        "created_by_type": v.created_by_type, "created_by_id": v.created_by_id,
        "created_by_name": _actor_name(session, v.created_by_type, v.created_by_id),
        "run_id": v.run_id, "restored_from_version": v.restored_from_version, "created_at": v.created_at,
        "content_size": len((v.content or "").encode("utf-8")), "file_count": len(v.files_json or []),
    }
    if detail:
        view.update(description=v.description, content=v.content, files=list(v.files_json or []),
                    config=v.config_json or {})
    return view


def _version(session: Session, row: tm.TeamSkill, version: int) -> tm.TeamSkillVersion:
    v = session.scalar(select(tm.TeamSkillVersion).where(tm.TeamSkillVersion.skill_id == row.id,
                                                         tm.TeamSkillVersion.version == version))
    if v is None:
        raise TeamNotFound("skill version not found", "team_skill_version_not_found")
    return v


def restore_version(session: Session, row: tm.TeamSkill, version: int, *, actor_type: str, actor_id: str,
                    expected_version: Any = None) -> None:
    v = _version(session, row, version)
    update_skill(session, row, {"name": v.name, "description": v.description, "content": v.content,
                                "config": v.config_json or {}, "files": list(v.files_json or []),
                                "expected_version": expected_version},
                 actor_type=actor_type, actor_id=actor_id, restored_from=v.version)


# ---------------------------------------------------------------------------
# 写入（REST、导入、工具共用）
# ---------------------------------------------------------------------------


def _text(raw: Any, name: str, limit: int | None = None, *, required: bool = False) -> str:
    if raw is None:
        raw = ""
    if not isinstance(raw, str):
        raise TeamError(f"{name} must be a string", "team_skill_invalid")
    value = raw.strip() if name in ("name", "description") else raw
    if required and not value:
        raise TeamError(f"{name} is required", "team_skill_invalid")
    if limit is not None and len(value) > limit:
        raise TeamError(f"{name} is at most {limit} characters", "team_skill_invalid")
    return value.replace("\x00", "")


def _file_list(raw: Any) -> dict[str, str]:
    """``files: [{path, content}]`` → {path: content}；SKILL.md 是保留路径，跳过（照 Multica）。"""
    if raw is None:
        return {}
    if not isinstance(raw, list):
        raise TeamError("files must be a list", "team_skill_invalid")
    out: dict[str, str] = {}
    for item in raw:
        if not isinstance(item, dict):
            raise TeamError("files must be a list of {path, content}", "team_skill_invalid")
        path = clean_path(item.get("path"))
        if path is None:
            raise TeamError(f"invalid file path: {item.get('path')}", "team_skill_file_path_invalid")
        if not is_reserved(path):
            out[path] = _text(item.get("content"), "content")
    return out


def _name_free(session: Session, space_id: str, name: str, exclude: str | None = None) -> tm.TeamSkill | None:
    row = session.scalar(select(tm.TeamSkill).where(tm.TeamSkill.space_id == space_id, tm.TeamSkill.name == name))
    return row if row is not None and row.id != exclude else None


def _taken(existing: tm.TeamSkill, user_id: str) -> TeamConflict:
    return TeamConflict("a skill with this name already exists", "team_skill_name_taken",
                        data={"status": "conflict", "existing_skill": _existing(existing, user_id)})


def _existing(row: tm.TeamSkill, user_id: str) -> dict[str, Any]:
    return {"id": row.id, "name": row.name, "created_by": row.created_by, "can_overwrite": row.created_by == user_id}


def _validate_write_budget(content: str, files: dict[str, str]) -> None:
    if len(files) > MAX_FILES:
        raise TeamError(f"a skill can have at most {MAX_FILES} supporting files", "team_skill_too_large", status=413)
    total = 0
    for path, text in files.items():
        size = len(text.encode("utf-8"))
        if size > MAX_FILE_BYTES:
            raise TeamError(f"file {path} exceeds {MAX_FILE_BYTES} bytes", "team_skill_too_large", status=413)
        total += size
    if len(content.encode("utf-8")) > MAX_FILE_BYTES:
        raise TeamError(f"SKILL.md exceeds {MAX_FILE_BYTES} bytes", "team_skill_too_large", status=413)
    if total > MAX_TOTAL_BYTES:
        raise TeamError(f"skill files exceed {MAX_TOTAL_BYTES} bytes in total", "team_skill_too_large", status=413)


def _supporting_files(session: Session, skill_id: str) -> dict[str, str]:
    return dict(session.execute(select(tm.TeamSkillFile.path, tm.TeamSkillFile.content)
                                .where(tm.TeamSkillFile.skill_id == skill_id)).all())


def _replace_files(session: Session, skill_id: str, files: dict[str, str]) -> None:
    session.execute(delete(tm.TeamSkillFile).where(tm.TeamSkillFile.skill_id == skill_id))
    now = iso()
    for path, content in files.items():
        session.add(tm.TeamSkillFile(id=new_id("tskf"), skill_id=skill_id, path=path, content=content,
                                     created_at=now, updated_at=now))


def create_skill(
    session: Session, *, space_id: str, creator_id: str, name: str, description: str = "", content: str = "",
    files: dict[str, str] | None = None, config: dict[str, Any] | None = None,
    actor_type: str = ACTOR_MEMBER, actor_id: str = "", run_id: str | None = None,
) -> tm.TeamSkill:
    name = _text(name, "name", MAX_NAME, required=True)
    if (existing := _name_free(session, space_id, name)) is not None:
        raise _taken(existing, creator_id)
    content = _text(content, "content")
    _validate_write_budget(content, files or {})
    now = iso()
    row = tm.TeamSkill(id=new_id("tskill"), space_id=space_id, name=name, description=_text(description, "description", LONG_TEXT_MAX),
                       content=content, config_json=config or {}, version=1, created_by=creator_id,
                       created_at=now, updated_at=now)
    session.add(row)
    _replace_files(session, row.id, files or {})
    _save_version(session, row, actor_type=actor_type, actor_id=actor_id or creator_id, run_id=run_id)
    _publish(session, "skill:created", row, actor_type, actor_id or creator_id)
    return row


def update_skill(session: Session, row: tm.TeamSkill, body: dict[str, Any], *, actor_type: str, actor_id: str,
                 run_id: str | None = None, restored_from: int | None = None) -> None:
    """``name`` / ``description`` / ``content`` / ``config`` 给哪个改哪个；``files`` 给了就整体替换。存成新版本。"""
    begin_write(session, row, body.get("expected_version"))
    if "name" in body:
        name = _text(body["name"], "name", MAX_NAME, required=True)
        if (existing := _name_free(session, row.space_id, name, exclude=row.id)) is not None:
            raise _taken(existing, actor_id)
        row.name = name
    if "description" in body:
        row.description = _text(body["description"], "description", LONG_TEXT_MAX)
    files = _file_list(body["files"]) if body.get("files") is not None else None
    if "content" in body or files is not None:
        content = _text(body["content"], "content") if "content" in body else row.content
        _validate_write_budget(content, files if files is not None else _supporting_files(session, row.id))
        row.content = content
    if "config" in body:
        if not isinstance(body["config"], dict):
            raise TeamError("config must be an object", "team_skill_invalid")
        row.config_json = body["config"]
    if files is not None:
        _replace_files(session, row.id, files)
    row.updated_at = iso()
    _save_version(session, row, actor_type=actor_type, actor_id=actor_id, run_id=run_id, restored_from=restored_from)
    _publish(session, "skill:updated", row, actor_type, actor_id)


def upsert_file(session: Session, row: tm.TeamSkill, path: Any, content: Any, *, actor_type: str,
                actor_id: str, expected_version: Any = None, run_id: str | None = None) -> tm.TeamSkillFile:
    begin_write(session, row, expected_version)
    clean = clean_path(path)
    if clean is None:
        raise TeamError(f"invalid file path: {path}", "team_skill_file_path_invalid")
    if is_reserved(clean):
        raise TeamError("SKILL.md is reserved for the skill content; edit the content instead",
                        "team_skill_file_reserved")
    text = _text(content, "content")
    files = _supporting_files(session, row.id)
    files[clean] = text
    _validate_write_budget(row.content, files)
    now = iso()
    f = session.scalar(select(tm.TeamSkillFile).where(tm.TeamSkillFile.skill_id == row.id,
                                                      tm.TeamSkillFile.path == clean))
    if f is None:
        f = tm.TeamSkillFile(id=new_id("tskf"), skill_id=row.id, path=clean, content=text, created_at=now,
                             updated_at=now)
        session.add(f)
    else:
        f.content, f.updated_at = text, now
    row.updated_at = now
    _save_version(session, row, actor_type=actor_type, actor_id=actor_id, run_id=run_id)
    _publish(session, "skill:updated", row, actor_type, actor_id)
    return f


def rename_file(session: Session, row: tm.TeamSkill, file_id: str, path: Any, *, actor_type: str, actor_id: str,
                expected_version: Any = None) -> tm.TeamSkillFile:
    begin_write(session, row, expected_version)
    f = session.get(tm.TeamSkillFile, file_id)
    if f is None or f.skill_id != row.id:
        raise TeamNotFound("file not found", "team_skill_file_not_found")
    clean = clean_path(path)
    if clean is None:
        raise TeamError(f"invalid file path: {path}", "team_skill_file_path_invalid")
    if is_reserved(clean):
        raise TeamError("SKILL.md is reserved for the skill content; edit the content instead",
                        "team_skill_file_reserved")
    if clean != f.path:
        if session.scalar(select(tm.TeamSkillFile).where(tm.TeamSkillFile.skill_id == row.id,
                                                          tm.TeamSkillFile.path == clean)) is not None:
            raise TeamConflict(f"a file named {clean} already exists", "team_skill_file_exists")
        f.path, f.updated_at = clean, iso()
        row.updated_at = f.updated_at
        _save_version(session, row, actor_type=actor_type, actor_id=actor_id)
        _publish(session, "skill:updated", row, actor_type, actor_id)
    return f


def delete_file(session: Session, row: tm.TeamSkill, file_id: str, *, actor_type: str, actor_id: str,
                expected_version: Any = None) -> None:
    begin_write(session, row, expected_version)
    f = session.get(tm.TeamSkillFile, file_id)
    if f is None or f.skill_id != row.id:
        raise TeamNotFound("file not found", "team_skill_file_not_found")
    session.delete(f)
    row.updated_at = iso()
    _save_version(session, row, actor_type=actor_type, actor_id=actor_id)
    _publish(session, "skill:updated", row, actor_type, actor_id)


def _overwrite(session: Session, row: tm.TeamSkill, bundle: Bundle, *, rename: bool, actor_type: str,
               actor_id: str) -> None:
    """就地替换内容，保留身份（挂载、创建者、创建时间）。"""
    body: dict[str, Any] = {"description": bundle.description, "content": bundle.content,
                            "config": {"origin": bundle.origin} if bundle.origin else {},
                            "files": [{"path": p, "content": c} for p, c in bundle.files.items()]}
    if rename:
        body["name"] = bundle.name
    update_skill(session, row, body, actor_type=actor_type, actor_id=actor_id)


def import_bundle(session: Session, *, space_id: str, user_id: str, bundle: Bundle, on_conflict: str) -> dict[str, Any]:
    """照 Multica finishSkillImport：同名时按 fail / overwrite（仅创建者）/ rename / skip。"""
    name = _text(bundle.name, "name", MAX_NAME, required=True)
    config = {"origin": bundle.origin} if bundle.origin else {}
    existing = _name_free(session, space_id, name)
    if existing is None:
        row = create_skill(session, space_id=space_id, creator_id=user_id, name=name, description=bundle.description,
                           content=bundle.content, files=bundle.files, config=config)
        return {"status": "created", "skill": skill_view(session, row, user_id, detail=True)}
    if on_conflict == "skip":
        return {"status": "skipped", "reason": "a skill with this name already exists",
                "existing_skill": _existing(existing, user_id)}
    if on_conflict == "overwrite":
        if existing.created_by != user_id:
            # 比「能管理」更窄：空间 admin 也只能在应用里改，不能靠导入覆盖（Multica MUL-2701）
            raise TeamForbidden("only the skill creator can overwrite this skill", "team_skill_overwrite_forbidden",
                                data={"status": "failed", "existing_skill": _existing(existing, user_id)})
        _overwrite(session, existing, bundle, rename=False, actor_type=ACTOR_MEMBER, actor_id=user_id)
        return {"status": "updated", "skill": skill_view(session, existing, user_id, detail=True)}
    if on_conflict == "rename":
        for suffix in range(2, MAX_RENAME + 2):
            candidate = f"{name[:MAX_NAME - len(str(suffix)) - 1]}-{suffix}"
            if _name_free(session, space_id, candidate) is None:
                row = create_skill(session, space_id=space_id, creator_id=user_id, name=candidate,
                                   description=bundle.description, content=bundle.content, files=bundle.files,
                                   config=config)
                return {"status": "created", "reason": "renamed to avoid an existing skill",
                        "skill": skill_view(session, row, user_id, detail=True),
                        "existing_skill": _existing(existing, user_id)}
        raise TeamConflict(f"no free name after {MAX_RENAME} attempts", "team_skill_name_taken")
    raise _taken(existing, user_id)


def set_label(session: Session, row: tm.TeamSkill, label_id: str, attach: bool, *, actor_type: str,
              actor_id: str) -> list[dict[str, Any]]:
    """挂上 / 摘下一个 Skill 标签（``resource_type='skill'``），返回现有标签。摘下没挂的标签不报错。"""
    link = session.get(tm.TeamSkillLabel, (row.id, label_id))
    if attach:
        label = session.get(tm.TeamLabel, label_id)
        if label is None or label.space_id != row.space_id or label.resource_type != "skill":
            raise TeamNotFound("skill label not found", "team_label_not_found")
    if attach == (link is None):
        if attach:
            session.add(tm.TeamSkillLabel(skill_id=row.id, label_id=label_id))
        else:
            session.delete(link)
        row.updated_at = iso()
        session.flush()
        _publish(session, "skill:updated", row, actor_type, actor_id)
    return _labels(session, [row.id]).get(row.id, [])


def delete_skill(session: Session, row: tm.TeamSkill, *, actor_type: str, actor_id: str) -> None:
    """永久删除，同时从所有数字员工上卸载。"""
    from awb_cp.team.employees import _publish as publish_employee

    employees = [session.get(tm.TeamEmployee, e) for e in session.scalars(
        select(tm.TeamEmployeeSkill.employee_id).where(tm.TeamEmployeeSkill.skill_id == row.id))]
    befores = {emp.user_id: revisions.skills_snapshot(session, emp.user_id) for emp in employees if emp is not None}
    session.execute(delete(tm.TeamEmployeeSkill).where(tm.TeamEmployeeSkill.skill_id == row.id))
    session.execute(delete(tm.TeamSkillFile).where(tm.TeamSkillFile.skill_id == row.id))
    session.execute(delete(tm.TeamSkillLabel).where(tm.TeamSkillLabel.skill_id == row.id))
    session.execute(delete(tm.TeamSkillVersion).where(tm.TeamSkillVersion.skill_id == row.id))
    _publish(session, "skill:deleted", row, actor_type, actor_id)
    session.delete(row)
    session.flush()
    for emp in employees:
        if emp is not None:
            revisions.record(session, emp, actor_type=actor_type, actor_id=actor_id, changes={
                "skills": (befores[emp.user_id], revisions.skills_snapshot(session, emp.user_id))})
            publish_employee(session, "employee:updated", emp, actor_id)


# ---------------------------------------------------------------------------
# 挂载
# ---------------------------------------------------------------------------


def employee_skills(session: Session, employee_id: str) -> list[dict[str, Any]]:
    rows = session.execute(select(tm.TeamEmployeeSkill, tm.TeamSkill)
                           .join(tm.TeamSkill, tm.TeamSkill.id == tm.TeamEmployeeSkill.skill_id)
                           .where(tm.TeamEmployeeSkill.employee_id == employee_id).order_by(tm.TeamSkill.name)).all()
    return [{"id": s.id, "name": s.name, "description": s.description, "enabled": bool(link.enabled),
             "origin": (s.config_json or {}).get("origin"), "created_by": s.created_by, "updated_at": s.updated_at}
            for link, s in rows]


def mount_skills(session: Session, emp: tm.TeamEmployee, raw_ids: Any, *, replace: bool, actor_id: str) -> None:
    """``replace``：整体设成这组（Multica agent skills set，留下的保持启用状态）；否则追加。"""
    from awb_cp.team.employees import _publish as publish_employee, _skill_ids

    if raw_ids is None:
        raise TeamError("skill_ids required", "team_skill_invalid")
    ids = _skill_ids(session, emp.space_id, raw_ids)
    current = {link.skill_id: link for link in session.scalars(
        select(tm.TeamEmployeeSkill).where(tm.TeamEmployeeSkill.employee_id == emp.user_id))}
    if replace:
        for skill_id, link in current.items():
            if skill_id not in ids:
                session.delete(link)
    now = iso()
    for skill_id in ids:
        if skill_id not in current:
            session.add(tm.TeamEmployeeSkill(employee_id=emp.user_id, skill_id=skill_id, enabled=True, created_at=now))
    session.flush()
    publish_employee(session, "employee:updated", emp, actor_id)


def _link(session: Session, emp: tm.TeamEmployee, skill_id: str) -> tm.TeamEmployeeSkill:
    link = session.get(tm.TeamEmployeeSkill, (emp.user_id, skill_id))
    if link is None:
        raise TeamNotFound("skill is not attached to this digital employee", "team_skill_not_attached")
    return link


class SkillsService:
    """``ctx.services["skills"]``：领运行时把启用的挂载打进领取包。"""

    def employee_skills_payload(self, session: Session, employee_id: str) -> list[dict[str, Any]]:
        rows = session.execute(select(tm.TeamSkill)
                               .join(tm.TeamEmployeeSkill, tm.TeamEmployeeSkill.skill_id == tm.TeamSkill.id)
                               .where(tm.TeamEmployeeSkill.employee_id == employee_id,
                                      tm.TeamEmployeeSkill.enabled.is_(True))
                               .order_by(tm.TeamSkill.name)).scalars().all()
        out: list[dict[str, Any]] = []
        used: set[str] = set()
        for skill in rows:
            # 节点落成 team-<slug> 目录；中文名 slug 为空时用 id，撞名加序号，免得互相覆盖
            base = slug = skill_slug(skill.name, skill.id)
            n = 2
            while slug in used:
                slug, n = f"{base}-{n}", n + 1
            used.add(slug)
            out.append({
                "skill_id": skill.id,
                "version": int(skill.version or 1),
                "name": skill.name,
                "slug": slug,
                "content": ensure_frontmatter(skill.content, f"team-{slug}", skill.description or skill.name),
                "files": [{"path": f.path, "content": f.content} for f in _files(session, skill.id)],
            })
        return out


# ---------------------------------------------------------------------------
# 路由
# ---------------------------------------------------------------------------


def _on_conflict(raw: Any) -> str:
    value = str(raw or "fail")
    if value not in ON_CONFLICT:
        raise TeamError("on_conflict must be one of: fail, overwrite, rename, skip", "team_skill_invalid")
    return value


def register(router: APIRouter, ctx: TeamContext) -> None:
    from awb_cp.team.employees import _managed as managed_employee, _node, _visible as visible_employee

    ctx.services["skills"] = SkillsService()
    current_user = user_dependency(ctx)
    _register_tools(ctx)

    # ------------------------------------------------------------------ 列表、新建、导入

    @router.get("/v1/spaces/{space_id}/skills")
    def list_skills(space_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            rows = list(session.scalars(select(tm.TeamSkill).where(tm.TeamSkill.space_id == space_id)
                                        .order_by(tm.TeamSkill.name)))
            ids = [r.id for r in rows]
            mounts, labels = _mounts(session, ids), _labels(session, ids)
            return ok([skill_view(session, r, user["id"], mounts=mounts.get(r.id, []), labels=labels.get(r.id, []))
                       for r in rows])

    @router.post("/v1/spaces/{space_id}/skills")
    def create(space_id: str, body: dict[str, Any] = Body(default_factory=dict), user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            config = body.get("config") or {}
            if not isinstance(config, dict):
                raise TeamError("config must be an object", "team_skill_invalid")
            row = create_skill(session, space_id=space_id, creator_id=user["id"], name=body.get("name"),
                               description=body.get("description"), content=body.get("content"),
                               files=_file_list(body.get("files")), config=config)
            return ok(skill_view(session, row, user["id"], detail=True))

    @router.post("/v1/spaces/{space_id}/skills/import")
    def import_skill(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                     user: dict = Depends(current_user)):
        on_conflict = _on_conflict(body.get("on_conflict"))
        blob_id, url = str(body.get("blob_id") or ""), str(body.get("url") or "")
        if bool(blob_id) == bool(url):
            raise TeamError("give exactly one of blob_id or url", "team_skill_invalid")
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            if blob_id:
                blob = session.get(tm.TeamBlob, blob_id)
                if (blob is None or blob.space_id != space_id
                        or not project_access.allows_blob(session, blob, project_access.member(user["id"]))):
                    raise TeamNotFound("blob not found", "team_blob_not_found")
                if int(blob.size_bytes) > MAX_ARCHIVE_BYTES:
                    raise TeamError(f"skill archive exceeds {MAX_ARCHIVE_BYTES} bytes", "team_skill_too_large",
                                    status=413)
                filename = blob.filename
        # 读包、外网请求都在事务外
        bundle = parse_archive(read_blob(ctx, blob_id), filename) if blob_id else fetch_url(url)
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            return ok(import_bundle(session, space_id=space_id, user_id=user["id"], bundle=bundle,
                                    on_conflict=on_conflict))

    @router.post("/v1/skills/fetch-url")
    def fetch_package(body: dict[str, Any] = Body(default_factory=dict), user: dict = Depends(current_user)):
        """Solo 个人 HOME 的「从 URL 导入」：控制面下载、打成 zip 交回桌面，桌面再交给节点安装。不落库。"""
        kind = str(body.get("kind") or "skill")
        if kind == "plugin":
            name, data = fetch_plugin_url(str(body.get("url") or ""), str(body.get("agent") or ""))
        elif kind == "skill":
            bundle = fetch_url(str(body.get("url") or ""))
            name, data = bundle.name, bundle_zip(bundle)
        else:
            raise TeamError("kind must be skill or plugin", "team_skill_invalid")
        return ok({"name": name, "archive_base64": base64.b64encode(data).decode("ascii")})

    @router.get("/v1/employees/{employee_id}/local-skills")
    def local_skills(employee_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            disabled = set(visible_employee(session, employee_id, user["id"]).disabled_runtime_skills_json or [])
        result = _node(ctx, employee_id, "team_skill_list_local", {})
        return ok([{**item, "disabled": item.get("name") in disabled} for item in (result or {}).get("skills") or []])

    @router.get("/v1/me/local-skills")
    def my_local_skills(user: dict = Depends(current_user)):
        return ok((_node(ctx, user["id"], "team_skill_list_local", {}) or {}).get("skills") or [])

    @router.put("/v1/employees/{employee_id}/runtime-skills/enabled")
    def set_runtime_skill(employee_id: str, body: dict[str, Any] = Body(default_factory=dict),
                          user: dict = Depends(current_user)):
        """Multica PUT /agents/{id}/runtime-skills/enabled：停用的名字存在数字员工上，从下一次运行生效。"""
        from awb_cp.team.employees import _publish as publish_employee

        name = str(body.get("name") or "").strip()
        if not name or len(name) > MAX_NAME or "/" in name or not isinstance(body.get("enabled"), bool):
            raise TeamError("name and enabled (boolean) are required", "team_skill_invalid")
        with ctx.session() as session:
            emp = managed_employee(session, employee_id, user["id"])
            before = revisions.snapshot(emp)
            current = [str(n) for n in emp.disabled_runtime_skills_json or [] if n != name]
            emp.disabled_runtime_skills_json = current if body["enabled"] else sorted([*current, name])
            revisions.record(session, emp, actor_type=ACTOR_MEMBER, actor_id=user["id"],
                             changes=revisions.since(before, emp))
            emp.updated_at = iso()
            session.flush()
            publish_employee(session, "employee:updated", emp, user["id"])
            return ok({"disabled_runtime_skills": emp.disabled_runtime_skills_json})

    @router.post("/v1/spaces/{space_id}/skills/import-local")
    def import_local(space_id: str, body: dict[str, Any] = Body(default_factory=dict),
                     user: dict = Depends(current_user)):
        on_conflict = _on_conflict(body.get("on_conflict"))
        employee_id, path = str(body.get("employee_id") or ""), str(body.get("path") or "")
        mine = body.get("mine") is True
        if bool(employee_id) == mine or not path:
            raise TeamError("give path and exactly one of employee_id or mine", "team_skill_invalid")
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            if employee_id:
                emp = visible_employee(session, employee_id, user["id"])
                if emp.space_id != space_id:
                    raise TeamNotFound("digital employee not found", "team_employee_not_found")
                if emp.owner_id != user["id"]:
                    # 照 Multica：从运行时复制文件只给所有者，空间 owner/admin 也不行
                    raise TeamForbidden("only the digital employee's owner can copy skills from its workspace",
                                        "team_skill_local_forbidden")
        # 自己的 Solo 就是自己个人 HOME 里的 skills 目录，节点操作同一套，只是 user_id 换成自己
        data = _node(ctx, employee_id or user["id"], "team_skill_read_local", {"path": path}) or {}
        content = str(data.get("content") or "")
        fm_name, fm_desc = parse_frontmatter(content)
        bundle = Bundle(
            name=_text(body.get("name"), "name") or fm_name or str(data.get("name") or ""),
            description=_text(body.get("description"), "description") or fm_desc,
            content=content,
            origin={"type": "solo", "provider": data.get("provider") or "", "source_path": data.get("path") or path}
            if mine else {"type": "runtime_local", "employee_id": employee_id, "provider": data.get("provider") or "",
                          "source_path": data.get("path") or path},
        )
        for f in data.get("files") or []:
            rel = clean_path(f.get("path"))
            if rel and not is_reserved(posixpath.basename(rel)):
                bundle.add(rel, str(f.get("content") or ""))
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            return ok(import_bundle(session, space_id=space_id, user_id=user["id"], bundle=bundle,
                                    on_conflict=on_conflict))

    # ------------------------------------------------------------------ 单个

    @router.get("/v1/skills/{skill_id}")
    def get_skill(skill_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(skill_view(session, _get(session, skill_id, user["id"]), user["id"], detail=True))

    @router.put("/v1/skills/{skill_id}")
    def put_skill(skill_id: str, body: dict[str, Any] = Body(default_factory=dict), user: dict = Depends(current_user)):
        with ctx.session() as session:
            row = _managed(session, skill_id, user["id"])
            update_skill(session, row, body, actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok(skill_view(session, row, user["id"], detail=True))

    @router.delete("/v1/skills/{skill_id}")
    def del_skill(skill_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            delete_skill(session, _managed(session, skill_id, user["id"]), actor_type=ACTOR_MEMBER,
                         actor_id=user["id"])
            return ok({"deleted": skill_id})

    @router.post("/v1/skills/{skill_id}/refresh")
    def refresh(skill_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            row = _managed(session, skill_id, user["id"])
            url = refresh_source(row)
        bundle = fetch_url(url)
        with ctx.session() as session:
            row = _managed(session, skill_id, user["id"])
            _overwrite(session, row, bundle, rename=True, actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok(skill_view(session, row, user["id"], detail=True))

    # ------------------------------------------------------------------ 标签

    @router.get("/v1/skills/{skill_id}/labels")
    def list_skill_labels(skill_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            row = _get(session, skill_id, user["id"])
            return ok(_labels(session, [row.id]).get(row.id, []))

    @router.post("/v1/skills/{skill_id}/labels")
    def attach_skill_label(skill_id: str, body: dict[str, Any] = Body(default_factory=dict),
                           user: dict = Depends(current_user)):
        with ctx.session() as session:
            row = _managed(session, skill_id, user["id"])
            return ok(set_label(session, row, str(body.get("label_id") or ""), True, actor_type=ACTOR_MEMBER,
                                actor_id=user["id"]))

    @router.delete("/v1/skills/{skill_id}/labels/{label_id}")
    def detach_skill_label(skill_id: str, label_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            row = _managed(session, skill_id, user["id"])
            return ok(set_label(session, row, label_id, False, actor_type=ACTOR_MEMBER, actor_id=user["id"]))

    # ------------------------------------------------------------------ 文件

    @router.get("/v1/skills/{skill_id}/files")
    def list_files(skill_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            row = _get(session, skill_id, user["id"])
            return ok([file_view(f) for f in _files(session, row.id)])

    @router.put("/v1/skills/{skill_id}/files")
    def put_file(skill_id: str, body: dict[str, Any] = Body(default_factory=dict), user: dict = Depends(current_user)):
        with ctx.session() as session:
            row = _managed(session, skill_id, user["id"])
            view = file_view(upsert_file(session, row, body.get("path"), body.get("content"), actor_type=ACTOR_MEMBER,
                                         actor_id=user["id"], expected_version=body.get("expected_version")))
            return ok({**view, "version": row.version})

    @router.patch("/v1/skills/{skill_id}/files/{file_id}")
    def rename_skill_file(skill_id: str, file_id: str, body: dict[str, Any] = Body(default_factory=dict),
                          user: dict = Depends(current_user)):
        with ctx.session() as session:
            row = _managed(session, skill_id, user["id"])
            view = file_view(rename_file(session, row, file_id, body.get("path"), actor_type=ACTOR_MEMBER,
                                         actor_id=user["id"], expected_version=body.get("expected_version")))
            return ok({**view, "version": row.version})

    @router.delete("/v1/skills/{skill_id}/files/{file_id}")
    def del_file(skill_id: str, file_id: str, expected_version: int | None = None, user: dict = Depends(current_user)):
        with ctx.session() as session:
            row = _managed(session, skill_id, user["id"])
            delete_file(session, row, file_id, actor_type=ACTOR_MEMBER, actor_id=user["id"],
                        expected_version=expected_version)
            return ok({"deleted": file_id, "version": row.version})

    # ------------------------------------------------------------------ 版本史

    @router.get("/v1/skills/{skill_id}/versions")
    def list_versions(skill_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            row = _get(session, skill_id, user["id"])
            rows = session.scalars(select(tm.TeamSkillVersion).where(tm.TeamSkillVersion.skill_id == row.id)
                                   .order_by(tm.TeamSkillVersion.version.desc()))
            return ok([version_view(session, v) for v in rows])

    @router.get("/v1/skills/{skill_id}/versions/{version}")
    def get_version(skill_id: str, version: int, user: dict = Depends(current_user)):
        with ctx.session() as session:
            row = _get(session, skill_id, user["id"])
            return ok(version_view(session, _version(session, row, version), detail=True))

    @router.post("/v1/skills/{skill_id}/versions/{version}/restore")
    def restore(skill_id: str, version: int, body: dict[str, Any] = Body(default_factory=dict),
                user: dict = Depends(current_user)):
        with ctx.session() as session:
            row = _managed(session, skill_id, user["id"])
            restore_version(session, row, version, actor_type=ACTOR_MEMBER, actor_id=user["id"],
                            expected_version=body.get("expected_version"))
            return ok(skill_view(session, row, user["id"], detail=True))

    # ------------------------------------------------------------------ 挂载

    @router.get("/v1/employees/{employee_id}/skills")
    def get_employee_skills(employee_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(employee_skills(session, visible_employee(session, employee_id, user["id"]).user_id))

    def _mount_route(employee_id: str, user: dict, fn: Callable[[Session, tm.TeamEmployee], None]) -> Any:
        with ctx.session() as session:
            emp = managed_employee(session, employee_id, user["id"])
            before = revisions.skills_snapshot(session, emp.user_id)
            fn(session, emp)
            session.flush()
            revisions.record(session, emp, actor_type=ACTOR_MEMBER, actor_id=user["id"],
                             changes={"skills": (before, revisions.skills_snapshot(session, emp.user_id))})
            return ok(employee_skills(session, emp.user_id))

    @router.put("/v1/employees/{employee_id}/skills")
    def set_employee_skills(employee_id: str, body: dict[str, Any] = Body(default_factory=dict),
                            user: dict = Depends(current_user)):
        return _mount_route(employee_id, user, lambda s, emp: mount_skills(
            s, emp, body.get("skill_ids"), replace=True, actor_id=user["id"]))

    @router.post("/v1/employees/{employee_id}/skills/add")
    def add_employee_skills(employee_id: str, body: dict[str, Any] = Body(default_factory=dict),
                            user: dict = Depends(current_user)):
        return _mount_route(employee_id, user, lambda s, emp: mount_skills(
            s, emp, body.get("skill_ids"), replace=False, actor_id=user["id"]))

    @router.put("/v1/employees/{employee_id}/skills/{skill_id}/enabled")
    def set_enabled(employee_id: str, skill_id: str, body: dict[str, Any] = Body(default_factory=dict),
                    user: dict = Depends(current_user)):
        from awb_cp.team.employees import _publish as publish_employee

        if not isinstance(body.get("enabled"), bool):
            raise TeamError("enabled must be a boolean", "team_skill_invalid")

        def apply(session: Session, emp: tm.TeamEmployee) -> None:
            _link(session, emp, skill_id).enabled = body["enabled"]
            session.flush()
            publish_employee(session, "employee:updated", emp, user["id"])

        return _mount_route(employee_id, user, apply)

    @router.delete("/v1/employees/{employee_id}/skills/{skill_id}")
    def remove_employee_skill(employee_id: str, skill_id: str, user: dict = Depends(current_user)):
        from awb_cp.team.employees import _publish as publish_employee

        def apply(session: Session, emp: tm.TeamEmployee) -> None:
            session.delete(_link(session, emp, skill_id))
            session.flush()
            publish_employee(session, "employee:updated", emp, user["id"])

        return _mount_route(employee_id, user, apply)


# ---------------------------------------------------------------------------
# 数字员工工具（Multica ``multica skill …`` / ``multica agent skills set|add``）
# ---------------------------------------------------------------------------


def _register_tools(ctx: TeamContext) -> None:
    from awb_cp.team.tools import _EMPLOYEE_REF, _actor, _by_id_or_name, _checked, _employee, _owner_role, _p

    skill_ref = _p("string", "Skill id or name")
    files_prop = _p("array", "Supporting files [{path, content}] (SKILL.md is reserved: use content)",
                    items={"type": "object"})
    expected_prop = _p("integer", "The skill's current version (from skill_get / skill_list); if someone changed it "
                       "since, the call fails with skill_version_conflict and current_version — re-read and retry",
                       minimum=1)

    def tool(name: str, category: str, description: str, props: dict[str, Any], required: tuple[str, ...] = ()):
        schema: dict[str, Any] = {"type": "object", "properties": props, "additionalProperties": False}
        if required:
            schema["required"] = list(required)

        def deco(fn: Callable[[Session, TeamContext, RunIdentity, dict[str, Any]], Any]) -> Any:
            ctx.tools.register(name, category=category, description=description, input_schema=schema)(
                _checked(schema, fn))
            return fn

        return deco

    def skill_of(session: Session, ident: RunIdentity, ref: Any) -> tm.TeamSkill:
        return _by_id_or_name(session, tm.TeamSkill, ident, ref, "skill", tm.TeamSkill.name)

    def owner(session: Session, ident: RunIdentity) -> str:
        user_id, role = _owner_role(session, ident)
        if not user_id or role is None:
            raise TeamForbidden("the acting person (or this employee's owner) is not a member of the team space",
                                "team_skill_manage_forbidden")
        return user_id

    def manageable(session: Session, ident: RunIdentity, ref: Any) -> tm.TeamSkill:
        row = skill_of(session, ident, ref)
        if not can_manage_skill(session, row, owner(session, ident)):
            raise TeamForbidden("only the skill creator or a team space owner/admin can change this skill",
                                "team_skill_manage_forbidden")
        return row

    def full(session: Session, row: tm.TeamSkill, with_content: bool) -> dict[str, Any]:
        view = skill_view(session, row)
        files = _files(session, row.id)
        view["files"] = [file_view(f, with_content=with_content) for f in files]
        if with_content:
            view["content"] = row.content
        return view

    @tool("skill_list", "skill", "Skills of this team space, without bodies (multica skill list).", {})
    def skill_list(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        rows = session.scalars(select(tm.TeamSkill).where(tm.TeamSkill.space_id == ident.space_id)
                               .order_by(tm.TeamSkill.name))
        return {"skills": [skill_view(session, r) for r in rows]}

    @tool("skill_get", "skill", "One skill with its file list; with_content adds SKILL.md and every file body "
          "(multica skill get).", {"skill_id": skill_ref, "with_content": _p("boolean", "Include bodies")},
          ("skill_id",))
    def skill_get(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        return full(session, skill_of(session, ident, args["skill_id"]), bool(args.get("with_content")))

    @tool("skill_create", "skill", "Create a team-space skill; the employee's owner becomes its creator "
          "(multica skill create).", {"name": _p("string", "Skill name (unique in the team space)"),
                                      "description": _p("string", "What the skill is for"),
                                      "content": _p("string", "SKILL.md body"), "files": files_prop}, ("name",))
    def skill_create(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        row = create_skill(session, space_id=ident.space_id, creator_id=owner(session, ident), name=args["name"],
                           description=args.get("description"), content=args.get("content"),
                           files=_file_list(args.get("files")), **_actor(ident),
                           run_id=ident.run_id)
        return full(session, row, True)

    @tool("skill_update", "skill", "Change a skill's name / description / SKILL.md; files replaces every supporting "
          "file. Saved as a new version. Creator or team-space owner/admin only (multica skill update).",
          {"skill_id": skill_ref, "expected_version": expected_prop, "name": _p("string", "New name"),
           "description": _p("string", "New description"), "content": _p("string", "New SKILL.md body"),
           "files": files_prop}, ("skill_id", "expected_version"))
    def skill_update(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        row = manageable(session, ident, args["skill_id"])
        update_skill(session, row, {k: v for k, v in args.items() if k != "skill_id"}, **_actor(ident),
                     run_id=ident.run_id)
        return full(session, row, True)

    @tool("skill_files_list", "skill", "Supporting files of a skill (multica skill files list).",
          {"skill_id": skill_ref, "with_content": _p("boolean", "Include each file's body")}, ("skill_id",))
    def skill_files_list(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        row = skill_of(session, ident, args["skill_id"])
        return {"files": [file_view(f, with_content=bool(args.get("with_content"))) for f in _files(session, row.id)]}

    @tool("skill_files_upsert", "skill", "Create or replace one supporting file; saved as a new skill version "
          "(multica skill files upsert).",
          {"skill_id": skill_ref, "expected_version": expected_prop,
           "path": _p("string", "Relative path inside the skill, e.g. templates/report.md"),
           "content": _p("string", "File content")}, ("skill_id", "expected_version", "path", "content"))
    def skill_files_upsert(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        row = manageable(session, ident, args["skill_id"])
        view = file_view(upsert_file(session, row, args["path"], args["content"], **_actor(ident),
                                     expected_version=args["expected_version"],
                                     run_id=ident.run_id))
        return {**view, "version": row.version}

    @tool("skill_files_delete", "skill", "Delete one supporting file; saved as a new skill version (multica skill "
          "files delete). Creator or team-space owner/admin only.",
          {"skill_id": skill_ref, "expected_version": expected_prop,
           "file_id": _p("string", "File id (from skill_files_list)")}, ("skill_id", "expected_version", "file_id"))
    def skill_files_delete(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        row = manageable(session, ident, args["skill_id"])
        delete_file(session, row, args["file_id"], **_actor(ident),
                    expected_version=args["expected_version"])
        return {"deleted": args["file_id"], "version": row.version}

    @tool("skill_delete", "skill", "Delete a skill for good and unmount it from every digital employee (multica skill "
          "delete). Creator or team-space owner/admin only.", {"skill_id": skill_ref}, ("skill_id",))
    def skill_delete(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        row = manageable(session, ident, args["skill_id"])
        skill_id = row.id
        delete_skill(session, row, **_actor(ident))
        return {"deleted": skill_id}

    @tool("skill_import", "skill", "Import a skill (multica skill import): from a URL — github.com (a repo or a "
          "folder with SKILL.md), skills.sh or clawhub.ai — or from a local .skill / .zip archive: give path (a file "
          "in your working directory, read by the tool bridge) or content_base64. The employee's owner becomes its "
          "creator. on_conflict decides what happens when a skill with that name exists: fail (default), overwrite "
          "(only if your owner created it), rename, skip.",
          {"url": _p("string", "Skill URL"),
           "path": _p("string", "Local .skill / .zip archive, relative to your working directory"),
           "content_base64": _p("string", "The archive's content, base64"),
           "filename": _p("string", "Archive file name (defaults to the basename of path)"),
           "on_conflict": _p("string", "Same-name strategy", enum=list(ON_CONFLICT))})
    def skill_import(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        if args.get("path"):
            raise TeamError("path is read by the MCP bridge; send content_base64 instead", "INVALID_ARGS")
        if ("url" in args) == ("content_base64" in args):
            raise TeamError("give exactly one of url, path, content_base64", "INVALID_ARGS")
        user_id = owner(session, ident)
        on_conflict = _on_conflict(args.get("on_conflict"))
        if "content_base64" in args:
            try:
                data = base64.b64decode(args["content_base64"], validate=True)
            except (binascii.Error, ValueError) as error:
                raise TeamError("content_base64 is not valid base64", "INVALID_ARGS") from error
            bundle = parse_archive(data, args.get("filename") or "skill.zip")
        else:
            session.commit()  # 外网下载最长几十秒，不占着事务（同 HTTP 导入）
            bundle = fetch_url(args["url"])
        return import_bundle(session, space_id=ident.space_id, user_id=user_id, bundle=bundle,
                             on_conflict=on_conflict)

    @tool("skill_search", "skill", "Search ClawHub for skills to import (multica skill search). Each hit has a url "
          "that skill_import accepts.", {"query": _p("string", "Search words")}, ("query",))
    def skill_search(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        session.commit()  # 外网查询不占着事务
        return {"skills": search_clawhub(args["query"])}

    @tool("skill_refresh", "skill", "Re-fetch a skill imported from GitHub, Skills.sh or ClawHub from its source and "
          "overwrite it as a new version. Creator or team-space owner/admin only.", {"skill_id": skill_ref},
          ("skill_id",))
    def skill_refresh(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        row = manageable(session, ident, args["skill_id"])
        url, skill_id = refresh_source(row), row.id
        session.commit()
        bundle = fetch_url(url)
        row = manageable(session, ident, skill_id)
        _overwrite(session, row, bundle, rename=True, **_actor(ident))
        return full(session, row, True)

    def skill_label(session: Session, ident: RunIdentity, ref: Any) -> tm.TeamLabel:
        return _by_id_or_name(session, tm.TeamLabel, ident, ref, "label", tm.TeamLabel.name, None,
                              tm.TeamLabel.resource_type == "skill")

    label_ref = _p("string", "Skill label id or name (a label whose resource type is skill)")

    @tool("skill_label_list", "skill", "Labels on a skill (multica skill label list).", {"skill_id": skill_ref},
          ("skill_id",))
    def skill_label_list(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        row = skill_of(session, ident, args["skill_id"])
        return {"labels": _labels(session, [row.id]).get(row.id, [])}

    def relabel(attach: bool) -> Callable[..., Any]:
        def handler(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
            row = manageable(session, ident, args["skill_id"])
            label = skill_label(session, ident, args["label_id"])
            return {"labels": set_label(session, row, label.id, attach, **_actor(ident))}

        return handler

    tool("skill_label_add", "skill", "Attach a skill label to a skill (multica skill label add). Creator or team-space "
         "owner/admin only.", {"skill_id": skill_ref, "label_id": label_ref}, ("skill_id", "label_id"))(relabel(True))
    tool("skill_label_remove", "skill", "Remove a label from a skill (multica skill label remove). Creator or "
         "team-space owner/admin only.", {"skill_id": skill_ref, "label_id": label_ref},
         ("skill_id", "label_id"))(relabel(False))

    def mount_tool(replace: bool) -> Callable[..., Any]:
        def handler(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
            emp = _employee(session, ident, args["employee_id"])
            user_id = owner(session, ident)
            if not can_manage_employee(session, emp, user_id):
                raise TeamForbidden("only the employee's owner or a team-space owner / admin can change its skills",
                                    "team_employee_manage_forbidden")
            ids = [skill_of(session, ident, ref).id for ref in args["skill_ids"]]
            before = revisions.skills_snapshot(session, emp.user_id)
            mount_skills(session, emp, ids, replace=replace, actor_id=user_id)
            revisions.record(session, emp, **_actor(ident), run_id=ident.run_id,
                             changes={"skills": (before, revisions.skills_snapshot(session, emp.user_id))})
            return {"skills": employee_skills(session, emp.user_id)}

        return handler

    ids_prop = _p("array", "Skill ids or names", items={"type": "string"})
    tool("employee_skills_set", "employee", "Replace a digital employee's skills with exactly these; takes effect "
         "from its next run (multica agent skills set).", {"employee_id": _EMPLOYEE_REF, "skill_ids": ids_prop},
         ("employee_id", "skill_ids"))(mount_tool(True))
    tool("employee_skills_add", "employee", "Add skills to a digital employee, keeping the current ones; takes effect "
         "from its next run (multica agent skills add).", {"employee_id": _EMPLOYEE_REF, "skill_ids": ids_prop},
         ("employee_id", "skill_ids"))(mount_tool(False))

    def managed(session: Session, ident: RunIdentity, ref: Any) -> tuple[tm.TeamEmployee, str]:
        emp = _employee(session, ident, ref)
        user_id = owner(session, ident)
        if not can_manage_employee(session, emp, user_id):
            raise TeamForbidden("only the employee's owner or a team-space owner / admin can change its skills",
                                "team_employee_manage_forbidden")
        return emp, user_id

    def switch_tool(enabled: bool) -> Callable[..., Any]:
        def handler(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
            from awb_cp.team.employees import _publish as publish_employee

            emp, _user_id = managed(session, ident, args["employee_id"])
            link = _link(session, emp, skill_of(session, ident, args["skill_id"]).id)
            before = revisions.skills_snapshot(session, emp.user_id)
            link.enabled = enabled
            session.flush()
            revisions.record(session, emp, **_actor(ident), run_id=ident.run_id,
                             changes={"skills": (before, revisions.skills_snapshot(session, emp.user_id))})
            publish_employee(session, "employee:updated", emp, ident.employee_id, ident.actor_type)
            return {"skills": employee_skills(session, emp.user_id)}

        return handler

    for verb, on, what in (("enable", True, "Turn a skill attached to a digital employee back on"),
                           ("disable", False, "Turn off a skill attached to a digital employee, keeping it attached")):
        tool(f"employee_skill_{verb}", "employee", f"{what}; takes effect from its next run. Same permission as "
             "employee_skills_set.", {"employee_id": _EMPLOYEE_REF, "skill_id": skill_ref},
             ("employee_id", "skill_id"))(switch_tool(on))

    @tool("employee_local_skill_list", "employee", "Skills a digital employee installed in its own workspace (outside "
          "the team space's skill library), with whether each is turned off for its runs.",
          {"employee_id": _EMPLOYEE_REF}, ("employee_id",))
    def employee_local_skill_list(session: Session, ctx_: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        from awb_cp.team.employees import _node

        emp = _employee(session, ident, args["employee_id"])
        user_id, disabled = emp.user_id, set(emp.disabled_runtime_skills_json or [])
        session.commit()  # 在节点上扫它的技能目录，不占着事务
        result = _node(ctx_, user_id, "team_skill_list_local", {})
        return {"skills": [{**item, "disabled": item.get("name") in disabled}
                           for item in (result or {}).get("skills") or []]}

    def local_switch(enabled: bool) -> Callable[..., Any]:
        def handler(session: Session, _ctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
            from awb_cp.team.employees import _publish as publish_employee

            name = str(args["name"]).strip()
            if not name or len(name) > MAX_NAME or "/" in name:
                raise TeamError("name must be a skill name from employee_local_skill_list", "team_skill_invalid")
            emp, _user_id = managed(session, ident, args["employee_id"])
            before = revisions.snapshot(emp)
            current = [str(n) for n in emp.disabled_runtime_skills_json or [] if n != name]
            emp.disabled_runtime_skills_json = current if enabled else sorted([*current, name])
            revisions.record(session, emp, **_actor(ident), run_id=ident.run_id, changes=revisions.since(before, emp))
            emp.updated_at = iso()
            session.flush()
            publish_employee(session, "employee:updated", emp, ident.employee_id, ident.actor_type)
            return {"disabled_runtime_skills": emp.disabled_runtime_skills_json}

        return handler

    for verb, on, what in (("enable", True, "Turn a skill a digital employee installed itself back on"),
                           ("disable", False, "Keep a skill a digital employee installed itself out of its runs "
                                              "(the files stay)")):
        tool(f"employee_local_skill_{verb}", "employee", f"{what}; takes effect from its next run. Same permission "
             "as employee_skills_set.", {"employee_id": _EMPLOYEE_REF,
                                         "name": _p("string", "Skill name from employee_local_skill_list")},
             ("employee_id", "name"))(local_switch(on))
