"""第 22 项：GitLab 代码托管集成。行为照 Multica（integrations/vcs/gitlab.go、handler/vcs_webhook.go、
handler/pr_auto_complete.go、handler/github.go 的标识识别与 reconcileAutoLinks），只做 GitLab。

连接（owner/admin 写，成员可看）：

- ``GET    /team/v1/spaces/{id}/vcs/connections``          列表（不回显令牌）
- ``POST   /team/v1/spaces/{id}/vcs/connections`` ``{instance_url, access_token}``
  先用 ``GET <实例>/api/v4/user``（PRIVATE-TOKEN）校验再保存；同一实例再连一次＝换令牌并轮换密钥。
  → 连接视图 + ``webhook_secret``（明文只在这里和轮换时出现一次，库里只存哈希）
- ``PATCH  /team/v1/vcs/connections/{id}`` ``{repo_namespace}``  「在 GitLab 上新建」的仓库建在哪个组，先向 GitLab 查实
- ``POST   /team/v1/vcs/connections/{id}/rotate-webhook``   → 同上
- ``DELETE /team/v1/vcs/connections/{id}``                  只删连接；镜像的 MR 与任务关联保留，重连同一实例时接回

Webhook（公开入口，``X-Gitlab-Token`` 鉴权）：``POST /team/hooks/vcs/{connection_id}`` → 202

- ``Merge Request Hook``：镜像 MR（按 pr_updated_at 防乱序）→ 按标题 / 分支里的任务编号、正文里紧跟
  close/fix/resolve 的编号自动关联（只认本空间前缀；移除过的不再关联；MR 合并 / 关闭后不再删自动关联）
  → 转为 merged 时对全部关联任务判一次「合并后改状态」
- ``Pipeline Hook``：更新对应 MR 的 CI（success/skipped → passed，failed/canceled → failed，其余 pending）
- 合并状态：开着的 MR 收到 webhook 时提交后查一次 GitLab（``merge_requests/<iid>``），带回改动文件数、
  有没有冲突、``detailed_merge_status``，卡片上显示；被「有合并冲突」唤醒规则盯着的另由后台每 10 分钟查一轮（目标分支
  前进时 GitLab 不发事件）。结论记在 ``conflicted`` / ``conflict_sha`` / ``merge_status`` / ``changes_count``
  （见下面「合并冲突结论」一节）。Multica 的 GitLab 接入不带这些，是我们追加的（ADR-0026）

任务（成员）：

- ``GET    /team/v1/issues/{id}/pull-requests``  → ``{pull_requests, auto_complete}``
- ``POST   /team/v1/issues/{id}/pull-requests`` ``{url}|{pull_request_id}`` 手动关联已镜像的 MR
- ``DELETE /team/v1/issues/{id}/pull-requests/{pr_id}``  移除并排除（之后不再自动关联）
- ``PUT    /team/v1/issues/{id}/pr-auto-complete`` ``{disabled}``  此任务合并后不改状态

空间设置（spaces 的 settings）：``pr_merge_status``（缺省 ``done`` | 状态 key | ``none``）、``vcs_auto_link``
（缺省开）、``vcs_pr_sidebar``（缺省开，只管任务侧栏显不显示 MR 区）、``vcs_co_author``（缺省开，数字员工提交带触发人的
Co-authored-by，见 runs.co_author_trailer）。实时事件 ``pull_request:updated|deleted``。数字员工工具 ``issue_pull_requests``。
"""

from __future__ import annotations

import asyncio
import hmac
import logging
import re
import threading
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from typing import Any, Callable
from urllib.parse import quote, urlparse

from fastapi import APIRouter, Body, Depends, Request
from sqlalchemy import delete, select, update
from sqlalchemy.orm import Session

from awb_common import json_codec
from awb_common.json_response import JSONResponse
from awb_cp.team import models as tm, project_access as access
from awb_cp.team.core import (
    after_commit,
    ACTOR_MEMBER,
    ACTOR_SYSTEM,
    RunIdentity,
    TeamAuthError,
    TeamContext,
    TeamError,
    TeamNotFound,
    insert_if_absent,
    iso,
    new_id,
    new_token,
    now_dt,
    ok,
    publish,
    wake_job,
    record_activity,
    require_admin,
    require_member,
    sha256_hex,
    user_dependency,
)
from awb_cp.team.issues import load_issue_for_user
from awb_cp.team.statuses import BUILTIN_STATUSES, CATEGORY_DONE, CATEGORY_STARTED, effective_status

log = logging.getLogger("awb.cp.team.vcs")

MAX_WEBHOOK_BYTES = 10 << 20
PROBE_TIMEOUT = 15

# 照 Multica handler/github.go：标题 + 分支里的编号；正文只认紧跟关闭关键字的编号（"Fix MUL-1" 认，
# "Fix login MUL-1" 不认）。re.ASCII 让 \b 与 Go RE2 一致（中文紧挨编号也算词边界）。
IDENTIFIER_RE = re.compile(r"\b([a-z][a-z0-9]{0,9})-(\d+)\b", re.IGNORECASE | re.ASCII)
CLOSING_IDENTIFIER_RE = re.compile(
    r"\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)[:\s]+([a-z][a-z0-9]{0,9})-(\d+)\b", re.IGNORECASE | re.ASCII)
# scheme://host/owner/repo/(pull|pulls|-/merge_requests)/N，丢掉后面的 /diffs、?query、#fragment
PR_URL_RE = re.compile(r"^(https?://[^/?#]+/.+?/(?:pull|pulls|merge_requests)/(\d+))(?:[/?#].*)?$")

OPEN_STATES = ("open", "draft")
BUILTIN_NAMES = {s[0]: s[1] for s in BUILTIN_STATUSES}


# ---------------------------------------------------------------------------
# GitLab 适配（gitlab.go）
# ---------------------------------------------------------------------------


def gitlab_user(instance_url: str, token: str) -> str:
    """用令牌访问 ``/api/v4/user``，返回用户名。测试里替换这个函数。"""
    req = urllib.request.Request(instance_url + "/api/v4/user",
                                 headers={"PRIVATE-TOKEN": token, "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=PROBE_TIMEOUT) as resp:  # noqa: S310 - 只允许 http(s)
            data = json_codec.loads(resp.read())
    except urllib.error.HTTPError as error:
        if error.code in (401, 403):
            raise TeamError("GitLab rejected the access token (it needs the read_api scope)",
                            "team_vcs_unauthorized") from error
        raise TeamError(f"GitLab returned HTTP {error.code} for /api/v4/user", "team_vcs_unreachable",
                        status=502) from error
    except (urllib.error.URLError, OSError, ValueError) as error:
        reason = getattr(error, "reason", error)
        raise TeamError(f"cannot reach GitLab at {instance_url}: {reason}", "team_vcs_unreachable",
                        status=502) from error
    username = str((data or {}).get("username") or "") if isinstance(data, dict) else ""
    if not username:
        raise TeamError("GitLab /api/v4/user response has no username", "team_vcs_unreachable", status=502)
    return username


class GitLabHTTPError(TeamError):
    """GitLab 回了非 2xx；``http_status`` 是 GitLab 的状态码。"""

    def __init__(self, message: str, http_status: int) -> None:
        super().__init__(message, "team_vcs_gitlab_error", status=502)
        self.http_status = http_status


def gitlab_request(instance_url: str, token: str, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
    """调 GitLab REST（``/api/v4`` + path）。测试里替换这个函数。"""
    return _gitlab_json_request(instance_url, token, method, path, body, prefix="/api/v4")


def _gitlab_json_request(instance_url: str, token: str, method: str, path: str,
                         body: dict[str, Any] | None, *, prefix: str, timeout: float = PROBE_TIMEOUT) -> Any:
    data = json_codec.dump_bytes(body) if body is not None else None
    headers = {"PRIVATE-TOKEN": token, "Accept": "application/json"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(instance_url + prefix + path, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310 - 只允许 http(s)
            raw = resp.read()
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", errors="replace")[:500] if error.fp else ""
        if error.code in (401, 403):
            message = "GitLab rejected the team space's connection token for this (it needs the api scope and " \
                      "maintainer access to merge)"
        else:
            message = f"GitLab returned HTTP {error.code} for {method} {path}: {detail}"
        raise GitLabHTTPError(message, error.code) from error
    except (urllib.error.URLError, OSError) as error:
        reason = getattr(error, "reason", error)
        raise TeamError(f"cannot reach GitLab at {instance_url}: {reason}", "team_vcs_unreachable",
                        status=502) from error
    try:
        return json_codec.loads(raw) if raw else None
    except ValueError as error:
        raise TeamError(f"GitLab returned invalid JSON for {method} {path}", "team_vcs_unreachable",
                        status=502) from error


def gitlab_directory_archive(instance_url: str, token: str, project: str, ref: str, path: str):
    """Open GitLab's ZIP response for streaming. The caller owns the response."""
    from urllib.parse import quote, urlencode

    query = {"path": path}
    if ref:
        query["sha"] = ref
    url = f"{instance_url}/api/v4/projects/{quote(project, safe='')}/repository/archive.zip?{urlencode(query)}"
    request = urllib.request.Request(url, headers={"Accept": "application/zip"}, method="GET")
    request.add_unredirected_header("PRIVATE-TOKEN", token)
    try:
        return urllib.request.urlopen(request, timeout=45)  # noqa: S310 - validated GitLab connection
    except urllib.error.HTTPError as error:
        error.close()
        raise GitLabHTTPError(f"GitLab archive request returned HTTP {error.code}", error.code) from error
    except OSError as error:
        raise TeamError("could not download the directory from GitLab", "team_vcs_unreachable", status=502) from error


def gitlab_blob_sizes(instance_url: str, token: str, project: str, ref: str, paths: list[str],
                      *, timeout: float) -> dict[str, int]:
    """查一批 Git blob 的字节数，以对象 ID 为键。"""
    nodes = _gitlab_json_request(instance_url, token, "POST", "/graphql", {
        "query": """
            query ProjectBlobSizes($project: ID!, $ref: String, $paths: [String!]!) {
                project(fullPath: $project) {
                    repository { blobs(ref: $ref, paths: $paths) { nodes { oid size } } }
                }
            }
        """,
        "variables": {"project": project, "ref": ref, "paths": paths},
    }, prefix="/api", timeout=timeout)
    for key in ("data", "project", "repository", "blobs", "nodes"):
        nodes = nodes.get(key) if isinstance(nodes, dict) else None
    if not isinstance(nodes, list):
        raise TeamError("GitLab did not return blob metadata", "team_vcs_gitlab_error", status=502)
    sizes: dict[str, int] = {}
    for node in nodes:
        if not isinstance(node, dict) or not isinstance(node.get("oid"), str):
            continue
        size = str(node.get("size"))
        # GraphQL BigInt 可能用字符串返回，0 是有效的文件大小。
        if len(size) <= 19 and size.isdecimal():
            sizes[node["oid"]] = int(size)
    return sizes


def git_url_project(git_url: str) -> tuple[str, str] | None:
    """仓库地址 → (主机名, path_with_namespace)；https / ssh:// / scp 写法都认。"""
    raw = (git_url or "").strip()
    if not raw:
        return None
    if "://" in raw:
        parsed = urlparse(raw)
        host, path = parsed.hostname or "", parsed.path
    elif "@" in raw and ":" in raw.split("@", 1)[1]:
        host, path = raw.split("@", 1)[1].split(":", 1)
    else:
        return None
    path = path.strip("/").removesuffix(".git")
    return (host.lower(), path) if host and path else None


def space_gitlab_hosts(session: Session, space_id: str) -> list[str]:
    """团队空间连过的 GitLab 地址：节点据此把数字员工的 GITLAB_TOKEN 发给这些主机（见节点 ``repos.auth_config``）。"""
    return sorted(set(session.scalars(select(tm.TeamVcsConnection.instance_url)
                                      .where(tm.TeamVcsConnection.space_id == space_id))))


def normalize_instance_url(raw: Any) -> str:
    text = str(raw or "").strip()
    if text and "://" not in text:
        text = "https://" + text
    parsed = urlparse(text)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise TeamError("instance_url must be an http(s) URL such as https://gitlab.example.com",
                        "team_vcs_instance_invalid")
    return f"{parsed.scheme}://{parsed.netloc.lower()}{parsed.path.rstrip('/')}"


def gitlab_time(raw: Any) -> datetime | None:
    """GitLab webhook 时间（``2017-09-20 08:31:45 UTC`` / ``... +0800`` / RFC3339）→ UTC；认不出给 None。"""
    text = str(raw or "").strip()
    if not text:
        return None
    if text.endswith(" UTC"):
        text = text[:-4] + "+00:00"
    try:
        value = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        try:
            value = datetime.strptime(text, "%Y-%m-%d %H:%M:%S %z")
        except ValueError:
            return None
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


def _parse(value: str | None) -> datetime | None:
    return gitlab_time(value) if value else None


def mr_state(state: str, draft: bool) -> str:
    """opened / locked → open（草稿 draft），closed，merged。"""
    if state in ("merged", "closed"):
        return state
    return "draft" if draft else "open"


def pipeline_state(status: str) -> str:
    if status in ("success", "skipped"):
        return "passed"
    if status in ("failed", "canceled"):
        return "failed"
    return "pending"


def claimed_identifiers(title: str, body: str, branch: str) -> tuple[list[str], set[str]]:
    """PR 认领的编号（``PREFIX-N`` 大写、去重保序），以及其中由关闭关键字认领的那些。"""
    out: list[str] = []
    for src in (title, branch):
        for m in IDENTIFIER_RE.finditer(src or ""):
            ident = f"{m.group(1).upper()}-{m.group(2)}"
            if ident not in out:
                out.append(ident)
    closing: set[str] = set()
    for src in (title, body):
        for m in CLOSING_IDENTIFIER_RE.finditer(src or ""):
            ident = f"{m.group(1).upper()}-{m.group(2)}"
            closing.add(ident)
            if ident not in out:
                out.append(ident)
    return out, closing


def normalize_pr_url(raw: Any) -> tuple[str, int] | None:
    text = str(raw or "").strip()
    if not text:
        return None
    if "://" not in text:
        text = "https://" + text
    parsed = urlparse(text)
    if not parsed.netloc:
        return None
    m = PR_URL_RE.match(f"{parsed.scheme}://{parsed.netloc}{parsed.path}")
    if not m:
        return None
    return m.group(1).rstrip("/").lower(), int(m.group(2))


# ---------------------------------------------------------------------------
# 视图
# ---------------------------------------------------------------------------


def webhook_url(base_url: str, connection_id: str) -> str:
    return f"{base_url.rstrip('/')}/team/hooks/vcs/{connection_id}"


def connection_view(row: tm.TeamVcsConnection, base_url: str) -> dict[str, Any]:
    return {
        "id": row.id,
        "space_id": row.space_id,
        "provider": row.provider,
        "instance_url": row.instance_url,
        "account_login": row.account_login,
        "repo_namespace": row.repo_namespace,
        "connected_by": row.connected_by,
        "webhook_url": webhook_url(base_url, row.id),
        "created_at": row.created_at,
        "updated_at": row.updated_at,
    }


def _ci_current(pr: tm.TeamPullRequest) -> bool:
    """CI 只在属于当前 head commit 时展示；推了新 commit 还没跑流水线就不显示。"""
    return bool(pr.ci_sha) and (not pr.head_sha or pr.ci_sha == pr.head_sha)


#: GitLab detailed_merge_status → 卡片上的合并状态；其余（流水线没过、讨论没解决、没审批……）都算「暂不能合并」
MERGE_VIEW = {"mergeable": "mergeable", "need_rebase": "behind", "draft_status": ""}


def merge_view(pr: tm.TeamPullRequest) -> str:
    """开着的 MR 在当前提交上的合并状态：mergeable / conflict / behind / blocked；没查过、查的是旧提交给空。"""
    if pr.state not in OPEN_STATES or not pr.conflict_sha or pr.conflict_sha != pr.head_sha:
        return ""
    if pr.conflicted:
        return "conflict"
    return MERGE_VIEW.get(pr.merge_status, "blocked") if pr.merge_status else ""


def pr_view(pr: tm.TeamPullRequest, link: tm.TeamIssuePullRequest | None = None,
            identifier: str = "") -> dict[str, Any]:
    owner, _, name = pr.repo.rpartition("/")
    current = _ci_current(pr)
    view: dict[str, Any] = {
        "id": pr.id,
        "provider": "gitlab",
        "connection_id": pr.connection_id,
        "repo": pr.repo,
        "repo_owner": owner,
        "repo_name": name,
        "number": pr.number,
        "title": pr.title,
        "state": pr.state,
        "html_url": pr.html_url,
        "branch": pr.branch,
        "head_sha": pr.head_sha,
        "author_login": pr.author_login,
        "ci_state": pr.ci_state if current else "",
        "ci_url": pr.ci_url if current else "",
        "changed_files": pr.changes_count,
        "line_stats": ({"additions": pr.diff_line_stats["additions"], "deletions": pr.diff_line_stats["deletions"]}
                       if pr.diff_line_stats and pr.diff_line_stats.get("head_sha") == pr.head_sha else None),
        "merge_status": merge_view(pr),
        "merged_at": pr.merged_at,
        "pr_updated_at": pr.pr_updated_at,
        "created_at": pr.created_at,
        "updated_at": pr.updated_at,
    }
    if link is not None:
        view["linked_by_type"] = link.linked_by_type
        view["linked_at"] = link.linked_at
        view["link_source"] = _link_source(link, pr, identifier)
    return view


def _link_source(link: tm.TeamIssuePullRequest, pr: tm.TeamPullRequest, identifier: str) -> str:
    """manual / title / branch / auto（正文关闭关键字，或文字改过）。照 Multica prLinkSource。"""
    if link.linked_by_type == ACTOR_MEMBER:
        return "manual"
    for field, text in (("title", pr.title), ("branch", pr.branch)):
        if identifier and identifier.upper() in claimed_identifiers(text, "", "")[0]:
            return field
    return "auto"


def _label(pr: tm.TeamPullRequest) -> str:
    return f"!{pr.number}"


# ---------------------------------------------------------------------------
# 合并后改状态（pr_auto_complete.go）
# ---------------------------------------------------------------------------


def merge_status_setting(settings: Any) -> str:
    """空间设置 pr_merge_status：缺省 done；读不懂的值当 none（它授权一次状态写入，不能偏向放行）。"""
    if not isinstance(settings, dict) or settings.get("pr_merge_status") is None:
        return "done"
    raw = settings["pr_merge_status"]
    if not isinstance(raw, str):
        return "none"
    return raw.strip().lower() or "none"


def auto_link_enabled(settings: Any) -> bool:
    return not (isinstance(settings, dict) and settings.get("vcs_auto_link") is False)


def resolve_target(session: Session, space: tm.TeamSpace) -> tuple[str, str]:
    """合并后改成的状态 (key, 名称)；不改给 ("", "")。必须是仍有效的 started / done 类状态，不能是 blocked。"""
    key = merge_status_setting(space.settings_json)
    if key in ("none", "blocked"):
        return "", ""
    row = session.scalar(select(tm.TeamStatus).where(tm.TeamStatus.space_id == space.id, tm.TeamStatus.key == key))
    if row is not None:
        if row.archived_at or row.category not in (CATEGORY_STARTED, CATEGORY_DONE):
            return "", ""
        return key, row.name
    builtin = {s[0]: s[2] for s in BUILTIN_STATUSES}.get(key)
    return (key, BUILTIN_NAMES[key]) if builtin in (CATEGORY_STARTED, CATEGORY_DONE) else ("", "")


def _linked(session: Session, issue_id: str) -> list[tuple[tm.TeamIssuePullRequest, tm.TeamPullRequest]]:
    rows = session.execute(
        select(tm.TeamIssuePullRequest, tm.TeamPullRequest)
        .join(tm.TeamPullRequest, tm.TeamPullRequest.id == tm.TeamIssuePullRequest.pull_request_id)
        .where(tm.TeamIssuePullRequest.issue_id == issue_id, tm.TeamIssuePullRequest.excluded.is_(False))
        .order_by(tm.TeamIssuePullRequest.linked_at))
    return [(link, pr) for link, pr in rows]


def decide(session: Session, issue: tm.TeamIssue, prs: list[tm.TeamPullRequest] | None = None) -> dict[str, Any]:
    """照 decidePRAutoComplete：none / terminal / workspace_disabled / issue_disabled / at_target /
    waiting（还有 open/draft）/ not_merged（有关闭未合并）/ all_merged。"""
    space = session.get(tm.TeamSpace, issue.space_id)
    target, target_name = resolve_target(session, space) if space else ("", "")
    if prs is None:
        prs = [pr for _, pr in _linked(session, issue.id)]
    disabled = bool(issue.pr_auto_complete_disabled)
    named: list[tm.TeamPullRequest] = []
    if not prs:
        state = "none"
    elif effective_status(session, issue.space_id, issue.status) in ("done", "cancelled"):
        state = "terminal"
    elif not target:
        state = "workspace_disabled"
    elif disabled:
        state = "issue_disabled"
    elif issue.status == target:
        state = "at_target"
    else:
        open_ = [pr for pr in prs if pr.state in OPEN_STATES]
        closed = [pr for pr in prs if pr.state == "closed"]
        if open_:
            state, named = "waiting", open_
        elif closed:
            state, named = "not_merged", closed
        else:
            state, named = "all_merged", prs
    labels = ", ".join(_label(pr) for pr in named)
    summary = {
        "waiting": f"Waiting for {labels} to merge, then the issue moves to {target_name}",
        "not_merged": f"{labels} closed without merging; remove it from the issue or reopen it",
        "all_merged": f"All merge requests are merged; the next merge moves the issue to {target_name}",
        "issue_disabled": "This issue keeps its status when its merge requests merge",
    }.get(state, "")
    return {
        "state": state,
        "pull_request_ids": [pr.id for pr in named],
        "pull_requests": labels,
        "issue_disabled": disabled,
        "workspace_enabled": bool(target),
        "target_status": target or "none",
        "target_status_name": target_name,
        "summary": summary,
    }


def maybe_auto_complete(session: Session, ctx: TeamContext, issue_id: str) -> bool:
    """PR 事件后判一次；全部关联 MR 合并就改到目标状态（系统操作，不起运行）。"""
    issue = session.get(tm.TeamIssue, issue_id)
    issues_svc = ctx.services.get("issues")
    if issue is None or issues_svc is None:
        return False
    prs = [pr for _, pr in _linked(session, issue.id)]
    d = decide(session, issue, prs)
    if d["state"] != "all_merged":
        return False
    prev = issue.status
    try:
        # 尽力而为（Multica pr_auto_complete 同）：改状态失败（目标状态被删、工作流拦截……）只记日志，
        # 不能让「关联 / webhook」这次请求跟着 400 / 500；保存点回滚会撤掉半途发出的事件
        with session.begin_nested():
            issues_svc.update_issue(session, ctx, issue.id, actor_type=ACTOR_SYSTEM, actor_id="",
                                    fields={"status": d["target_status"]}, suppress_run=True)
            record_activity(session, space_id=issue.space_id, issue_id=issue.id, actor_type=ACTOR_SYSTEM,
                            actor_id="", action="pr_auto_completed",
                            details={"from": prev, "to": d["target_status"], "pull_requests": d["pull_requests"],
                                     "scope_project_ids": sorted(set().union(
                                         *(pull_request_projects(session, pr) for pr in prs)))})
    except Exception:  # noqa: BLE001
        log.warning("auto complete of issue %s to %s failed", issue.id, d["target_status"], exc_info=True)
        return False
    return True


def issue_pull_requests(session: Session, issue: tm.TeamIssue, principals: access.Principals) -> dict[str, Any]:
    space = session.get(tm.TeamSpace, issue.space_id)
    ident = f"{space.issue_prefix}-{issue.number}" if space else ""
    linked = _linked(session, issue.id)
    hidden = access.hidden_projects(session, issue.space_id, principals) if linked else set()
    if hidden:
        linked = [(link, pr) for link, pr in linked if hidden.isdisjoint(pull_request_projects(session, pr))]
    return {
        "pull_requests": [pr_view(pr, link, ident) for link, pr in linked],
        "auto_complete": decide(session, issue, [pr for _, pr in linked]),
    }


def _pr_changed(session: Session, pr: tm.TeamPullRequest) -> None:
    wake_job(session, "wakeups", key=f"pr:{pr.id}")
    wake_job(session, "chat-wakeups", key=f"pr:{pr.id}")


def _issue_changed(session: Session, issue: tm.TeamIssue) -> None:
    wake_job(session, "wakeups", key=f"pr_issue:{issue.id}")
    publish(session, "pull_request:updated", {"issue_id": issue.id, "linked_issue_ids": [issue.id]},
            space_id=issue.space_id)


# ---------------------------------------------------------------------------
# Webhook 镜像（vcs_webhook.go）
# ---------------------------------------------------------------------------


def _issue_by_identifier(session: Session, space: tm.TeamSpace, ident: str) -> tm.TeamIssue | None:
    prefix, _, number = ident.rpartition("-")
    if prefix.upper() != space.issue_prefix.upper() or not number.isdigit():
        return None
    return session.scalar(select(tm.TeamIssue).where(tm.TeamIssue.space_id == space.id,
                                                     tm.TeamIssue.number == int(number)))


def reconcile_auto_links(session: Session, space: tm.TeamSpace, pr: tm.TeamPullRequest, body: str
                         ) -> tuple[list[str], set[str]]:
    """让自动关联与 PR 的认领一致。返回（关联后的任务 id，关联集合变了的任务 id）。手动关联不动。"""
    idents, closing = claimed_identifiers(pr.title, body, pr.branch)
    linked: list[str] = []
    touched: set[str] = set()
    claimed: set[str] = set()
    now = iso()
    for ident in idents:
        issue = _issue_by_identifier(session, space, ident)
        if issue is None:
            continue
        link = session.get(tm.TeamIssuePullRequest, (issue.id, pr.id))
        if link is not None and link.excluded:
            continue
        claimed.add(issue.id)
        linked.append(issue.id)
        if link is None and insert_if_absent(session, tm.TeamIssuePullRequest(
                issue_id=issue.id, pull_request_id=pr.id, linked_by_type=ACTOR_SYSTEM, linked_by_id="",
                close_intent=ident in closing, excluded=False, linked_at=now)):
            touched.add(issue.id)
    # 不再认领的自动关联：只在 MR 还开着时删；合并 / 关闭后保留，改标题不能把交付过的工作摘掉
    if pr.state in OPEN_STATES:
        for link in session.scalars(select(tm.TeamIssuePullRequest).where(
                tm.TeamIssuePullRequest.pull_request_id == pr.id, tm.TeamIssuePullRequest.excluded.is_(False),
                tm.TeamIssuePullRequest.linked_by_type == ACTOR_SYSTEM)):
            if link.issue_id not in claimed:
                session.delete(link)
                touched.add(link.issue_id)
    session.flush()
    return linked, touched


def mirror_merge_request(session: Session, ctx: TeamContext, conn: tm.TeamVcsConnection,
                         payload: dict[str, Any]) -> None:
    attrs = payload.get("object_attributes") or {}
    repo = str((payload.get("project") or {}).get("path_with_namespace") or "").strip("/")
    number = attrs.get("iid")
    if not repo or not isinstance(number, int) or number <= 0:
        log.warning("vcs: merge request hook without project/iid (connection %s)", conn.id)
        return
    title = str(attrs.get("title") or "")
    body = str(attrs.get("description") or "")
    draft = bool(attrs.get("draft") or attrs.get("work_in_progress")) or title.lower().startswith("draft:")
    state = mr_state(str(attrs.get("state") or ""), draft)
    updated = gitlab_time(attrs.get("updated_at"))
    pr = session.scalar(select(tm.TeamPullRequest).where(
        tm.TeamPullRequest.connection_id == conn.id, tm.TeamPullRequest.repo == repo,
        tm.TeamPullRequest.number == number))
    # 乱序保护：库里的比这次事件新，就是重投的旧事件，新事件已经关联、发布过了
    stored = _parse(pr.pr_updated_at) if pr else None
    if stored and updated and stored > updated:
        return
    now = iso()
    prev_state = pr.state if pr else ""
    if pr is None:
        pr = tm.TeamPullRequest(id=new_id("tpr"), space_id=conn.space_id, connection_id=conn.id, repo=repo,
                                number=number, ci_state="", ci_url="", ci_sha="", created_at=now)
        session.add(pr)
    pr.title = title[:1024]
    pr.body = body
    pr.state = state
    pr.html_url = str(attrs.get("url") or "")[:2048]
    pr.branch = str(attrs.get("source_branch") or "")[:512]
    pr.head_sha = str((attrs.get("last_commit") or {}).get("id") or pr.head_sha or "")[:64]
    pr.author_login = str((payload.get("user") or {}).get("username") or pr.author_login or "")[:256]
    pr.pr_updated_at = iso(updated or None)
    # A retargeted MR can still point at the same source commit.
    pr.diff_line_stats = {"snapshot": now}
    if state == "merged" and not pr.merged_at:
        pr.merged_at = iso(gitlab_time(attrs.get("merged_at")) or updated or None)
    pr.updated_at = now
    session.flush()

    space = session.get(tm.TeamSpace, conn.space_id)
    linked: list[str] = []
    touched: set[str] = set()
    if space is not None and auto_link_enabled(space.settings_json):
        linked, touched = reconcile_auto_links(session, space, pr, body)
    if state == "merged" and prev_state != "merged":
        touched |= {link.issue_id for link in session.scalars(select(tm.TeamIssuePullRequest).where(
            tm.TeamIssuePullRequest.pull_request_id == pr.id, tm.TeamIssuePullRequest.excluded.is_(False)))}
    for issue_id in sorted(touched):
        maybe_auto_complete(session, ctx, issue_id)
    if state in OPEN_STATES:
        _refresh_after_commit(session, ctx, pr.id)
    _pr_changed(session, pr)
    publish(session, "pull_request:updated",
            {"pull_request": pr_view(pr), "linked_issue_ids": sorted(set(linked) | touched)}, space_id=conn.space_id)


def mirror_pipeline(session: Session, conn: tm.TeamVcsConnection, payload: dict[str, Any]) -> None:
    """GitLab 一个 commit 只记一条 CI（Multica 的 gitlab/pipeline 单一检查）。对上 MR 的方式：head commit、
    流水线带的 merge_request.iid、或源分支（MR 事件还没到时）。"""
    attrs = payload.get("object_attributes") or {}
    project = payload.get("project") or {}
    repo = str(project.get("path_with_namespace") or "").strip("/")
    sha = str(attrs.get("sha") or "")
    if not repo or not sha:
        return
    state = pipeline_state(str(attrs.get("status") or ""))
    url = str(attrs.get("url") or "")
    if not url and attrs.get("id") and project.get("web_url"):
        url = f"{str(project['web_url']).rstrip('/')}/-/pipelines/{attrs['id']}"
    when = gitlab_time(attrs.get("finished_at")) or gitlab_time(attrs.get("created_at"))
    mr_iid = (payload.get("merge_request") or {}).get("iid")
    ref = "" if attrs.get("tag") else str(attrs.get("ref") or "")
    for pr in session.scalars(select(tm.TeamPullRequest).where(
            tm.TeamPullRequest.connection_id == conn.id, tm.TeamPullRequest.repo == repo)):
        hit = pr.head_sha == sha or (isinstance(mr_iid, int) and pr.number == mr_iid) \
            or (ref and pr.branch == ref and pr.state in OPEN_STATES)
        if not hit:
            continue
        stored = _parse(pr.ci_updated_at)
        # 乱序保护：同一 commit 的旧事件重投不回退；非 head 的 commit（新 commit 的流水线先于 MR 事件到，
        # 或旧 commit 的流水线晚到）只认比已记的更新的
        if stored and when and stored > when and (pr.ci_sha == sha or pr.head_sha != sha):
            continue
        pr.ci_sha, pr.ci_state, pr.ci_url = sha[:64], state, url[:2048]
        pr.ci_updated_at = iso(when or None)
        pr.updated_at = iso()
        linked = list(session.scalars(select(tm.TeamIssuePullRequest.issue_id).where(
            tm.TeamIssuePullRequest.pull_request_id == pr.id, tm.TeamIssuePullRequest.excluded.is_(False))))
        _pr_changed(session, pr)
        publish(session, "pull_request:updated", {"pull_request": pr_view(pr), "linked_issue_ids": linked},
                space_id=conn.space_id)


def _system_hook_repo_allowed(session: Session, conn: tm.TeamVcsConnection, payload: dict[str, Any]) -> bool:
    project = payload.get("project")
    repo = project.get("path_with_namespace") if isinstance(project, dict) else None
    if not isinstance(repo, str) or not repo or not conn.access_token:
        return False
    instance = urlparse(conn.instance_url)
    expected_path = "/".join(p for p in (instance.path.strip("/"), repo) if p)
    resources = session.scalars(select(tm.TeamProjectResource).where(
        tm.TeamProjectResource.space_id == conn.space_id, tm.TeamProjectResource.kind == "awb"))
    for resource in resources:
        ref = resource.ref_json or {}
        raw = ref.get("git_url") if ref.get("source") == "git" else None
        if not raw or git_url_project(raw) != (instance.hostname, expected_path):
            continue
        if "://" not in raw:
            user, _, address = raw.partition("@")
            host, _, path = address.partition(":")
            raw = f"ssh://{user}@{host}/{path}"
        parsed = urlparse(raw)
        if parsed.query or parsed.fragment:
            continue
        if parsed.scheme == "ssh" and parsed.username == "git" and parsed.password is None:
            break
        if parsed.scheme in ("https", "http") and parsed.username is None and \
                (parsed.scheme, parsed.netloc.lower()) == (instance.scheme, instance.netloc.lower()):
            break
    else:
        return False
    try:
        metadata = gitlab_request(conn.instance_url, conn.access_token, "GET", f"/projects/{quote(repo, safe='')}")
        return isinstance(metadata, dict) and metadata.get("path_with_namespace") == repo
    except GitLabHTTPError as exc:
        if exc.http_status in (401, 403, 404):
            return False
        raise


def handle_webhook(ctx: TeamContext, connection_id: str, token: str, event: str, body: bytes) -> None:
    with ctx.session() as session:
        conn = session.get(tm.TeamVcsConnection, connection_id)
        if conn is None:
            raise TeamNotFound("unknown connection", "team_vcs_connection_not_found")
        # 只存哈希，比的是两边的 sha256：常量时间，空密钥永不通过
        if not token or not conn.webhook_secret_hash or not hmac.compare_digest(
                sha256_hex(token), conn.webhook_secret_hash):
            raise TeamAuthError("invalid X-Gitlab-Token", "team_vcs_invalid_token")
        try:
            payload = json_codec.loads(body or b"{}")
        except ValueError:
            log.warning("vcs: bad %s payload (connection %s)", event, conn.id)
            return
        if not isinstance(payload, dict):
            return
        if event == "System Hook":
            if payload.get("object_kind") == "merge_request" and _system_hook_repo_allowed(session, conn, payload):
                mirror_merge_request(session, ctx, conn, payload)
        elif event == "Merge Request Hook":
            mirror_merge_request(session, ctx, conn, payload)
        elif event == "Pipeline Hook":
            mirror_pipeline(session, conn, payload)
        # 其它事件照收，免得 GitLab 把 hook 标成失败


# ---------------------------------------------------------------------------
# 合并冲突结论（唤醒条件 pull_request event=conflicts 用）
# ---------------------------------------------------------------------------
# GitLab 合并 / 推送目标分支时不给 MR 发事件，所以冲突不靠 webhook 判断，而是定时查 MR 详情（照 Multica
# ghsnapshot 的 conflict-watch 扫描）。只查被规则盯着的：关联的任务上有启用中的 pull_request + conflicts 规则。

CONFLICT_SWEEP_SEC = 600.0
#: 查过的结论超过这么久就再查（推了新提交、目标分支前进都会变）
CONFLICT_STALE_SEC = 300
#: 一轮最多查这么多个 MR（每个都是一次 GitLab 请求）
CONFLICT_BATCH = 20
#: GitLab 还在算合并状态：这时的 has_conflicts 不作数，沿用上次结论
CONFLICT_CHECKING = ("checking", "unchecked", "preparing")
_sweep_running = threading.Lock()


#: 取 MR 改动时每页的文件数、最多取几页、全部 diff 文本的字节上限（#6478：任务详情里直接看 diff）
DIFF_PER_PAGE = 100
DIFF_MAX_PAGES = 5
DIFF_MAX_BYTES = 2 * 1024 * 1024


def diff_status(item: dict[str, Any]) -> str:
    if item.get("new_file"):
        return "added"
    if item.get("deleted_file"):
        return "deleted"
    if item.get("renamed_file"):
        return "renamed"
    return "modified"


def pull_request_diff(ctx: TeamContext, pr_id: str) -> dict[str, Any]:
    """MR 的逐文件改动（GitLab ``merge_requests/:iid/diffs``，用团队空间的连接令牌）。文件超过
    DIFF_PER_PAGE × DIFF_MAX_PAGES 个或 diff 文本超过 DIFF_MAX_BYTES 时截断，``truncated`` 为真，界面引导去 GitLab 看全的。
    GitLab 自己判为太大 / 二进制没有 diff 文本的文件带 ``too_large``。"""
    with ctx.session() as session:
        pr = session.get(tm.TeamPullRequest, pr_id)
        conn = session.get(tm.TeamVcsConnection, pr.connection_id) if pr is not None else None
        if pr is None or conn is None:
            raise TeamNotFound("pull request not found", "team_vcs_pr_not_found")
        instance, token, repo, number, url = conn.instance_url, conn.access_token, pr.repo, pr.number, pr.html_url
    base = f"/projects/{quote(repo, safe='')}/merge_requests/{number}/diffs"
    files: list[dict[str, Any]] = []
    size = 0
    truncated = False
    for page in range(1, DIFF_MAX_PAGES + 1):
        batch = gitlab_request(instance, token, "GET", f"{base}?page={page}&per_page={DIFF_PER_PAGE}") or []
        for item in batch:
            diff = str(item.get("diff") or "")
            if size + len(diff) > DIFF_MAX_BYTES:
                truncated = True
                break
            size += len(diff)
            files.append({"old_path": item.get("old_path") or "", "new_path": item.get("new_path") or "",
                          "status": diff_status(item), "diff": diff,
                          "too_large": bool(item.get("too_large") or item.get("collapsed")) and not diff})
        if truncated or len(batch) < DIFF_PER_PAGE:
            break
    else:
        truncated = True
    return {"files": files, "truncated": truncated, "web_url": url}


def run_in_background(fn: Callable[..., None], *args: Any) -> None:
    """另起线程跑（测试里替换成同步调用）。HTTP 不能在 webhook 事务或后台任务线程里做。"""
    threading.Thread(target=fn, args=args, name="team-vcs-conflicts", daemon=True).start()


def conflict_watching_issue_ids(session: Session) -> list[str]:
    """盯着合并冲突的任务：上面有启用中的 pull_request + event=conflicts 唤醒规则。"""
    # ponytail: 启用规则上万时改成在 JSON 列上建索引再查；现在每轮 / 每次 MR webhook 扫一遍（wakeups.tick 同样）
    rows = session.execute(select(tm.TeamWakeup.issue_id, tm.TeamWakeup.condition_json).where(
        tm.TeamWakeup.enabled.is_(True), tm.TeamWakeup.condition_json.is_not(None)))
    return list({issue_id for issue_id, cond in rows
                 if isinstance(cond, dict) and cond.get("type") == "pull_request" and cond.get("event") == "conflicts"})


def watched_pull_requests(session: Session, pull_request_id: str | None = None) -> list[tm.TeamPullRequest]:
    """被冲突规则盯着的开着的 MR；给了 pull_request_id 就只看这一个。"""
    issues = conflict_watching_issue_ids(session)
    if not issues:
        return []
    linked = select(tm.TeamIssuePullRequest.pull_request_id).where(
        tm.TeamIssuePullRequest.issue_id.in_(issues), tm.TeamIssuePullRequest.excluded.is_(False))
    query = select(tm.TeamPullRequest).where(tm.TeamPullRequest.id.in_(linked),
                                             tm.TeamPullRequest.state.in_(OPEN_STATES))
    if pull_request_id is not None:
        query = query.where(tm.TeamPullRequest.id == pull_request_id)
    return list(session.scalars(query))


def conflict_verdict(data: Any) -> tuple[bool, str] | None:
    """GitLab 的 MR 详情 → (有没有冲突, 查的是哪个提交)；还在算或数据不全给 None，沿用上次结论。"""
    if not isinstance(data, dict) or str(data.get("detailed_merge_status") or "") in CONFLICT_CHECKING:
        return None
    sha = str(data.get("sha") or "")
    if not sha:
        return None
    return bool(data.get("has_conflicts")), sha[:64]


def _verified_mr_diff_refs(data: Any) -> tuple[str, str, str, int] | None:
    if not isinstance(data, dict) or not isinstance(refs := data.get("diff_refs"), dict):
        return None
    base, head, start = refs.get("base_sha"), refs.get("head_sha"), refs.get("start_sha")
    count = str(data.get("changes_count", ""))
    if (any(not isinstance(sha, str) or not sha for sha in (base, head, start))
            or head != data.get("sha") or not count.isascii() or not count.isdecimal() or len(count) > 9):
        return None
    return base, head, start, int(count)


def gitlab_merge_request_line_stats(instance: str, token: str, repo: str, number: int,
                                    refs: tuple[str, str, str, int]) -> dict[str, Any] | None:
    result = _gitlab_json_request(instance, token, "POST", "/graphql", {
        "query": """
            query MergeRequestLineStats($project: ID!, $iid: String!) {
                project(fullPath: $project) {
                    mergeRequest(iid: $iid) {
                        diffRefs { baseSha headSha startSha }
                        diffStats { path additions deletions }
                    }
                }
            }
        """,
        "variables": {"project": repo, "iid": str(number)},
    }, prefix="/api", timeout=5)
    if not isinstance(result, dict) or result.get("errors"):
        return None
    mr = result
    for key in ("data", "project", "mergeRequest"):
        mr = mr.get(key) if isinstance(mr, dict) else None
    if not isinstance(mr, dict):
        return None
    files, actual = mr.get("diffStats"), mr.get("diffRefs")
    base, head, start, count = refs
    if not isinstance(files, list) or len(files) != count or actual != {"baseSha": base, "headSha": head, "startSha": start}:
        return None
    paths: set[str] = set()
    additions = deletions = 0
    for row in files:
        if (not isinstance(row, dict) or not isinstance(path := row.get("path"), str) or not path
                or path in paths or any(type(row.get(key)) is not int or row[key] < 0 for key in ("additions", "deletions"))):
            return None
        paths.add(path)
        additions += row["additions"]
        deletions += row["deletions"]
    return {"base_sha": base, "head_sha": head, "start_sha": start, "files": count,
            "additions": additions, "deletions": deletions}


def refresh_merge_status(ctx: TeamContext, pr_id: str) -> None:
    """查一个 MR 的合并状态（冲突结论、detailed_merge_status、改动文件数）。先读连接与 MR、关事务，再调 GitLab，
    最后开短事务写回，卡片上的有变化就推 ``pull_request:updated``。查失败只记日志，仍记查过的时间。"""
    with ctx.session() as session:
        pr = session.get(tm.TeamPullRequest, pr_id)
        conn = session.get(tm.TeamVcsConnection, pr.connection_id) if pr is not None else None
        if pr is None or conn is None:
            return
        instance, token, repo, number = conn.instance_url, conn.access_token, pr.repo, pr.number
        cached_stats = pr.diff_line_stats or {}
        snapshot, mirror_head = cached_stats.get("snapshot"), pr.head_sha
        mirror_updated_at, connection_id = pr.pr_updated_at, pr.connection_id
    started_at = iso()
    data: Any = None
    try:
        data = gitlab_request(instance, token, "GET", f"/projects/{quote(repo, safe='')}/merge_requests/{number}")
    except Exception:  # noqa: BLE001 - 一个 MR 查不到不能拖垮这一轮
        log.warning("vcs: merge status check of !%s in %s failed", number, repo, exc_info=True)
    verdict = conflict_verdict(data)
    refs = _verified_mr_diff_refs(data)
    stats = None
    if refs is not None:
        if isinstance(cached_stats, dict) and refs == (
                cached_stats.get("base_sha"), cached_stats.get("head_sha"), cached_stats.get("start_sha"), cached_stats.get("files")):
            stats = cached_stats
        else:
            try:
                stats = gitlab_merge_request_line_stats(instance, token, repo, number, refs)
            except Exception as error:  # Optional statistics must not prevent the REST result from being saved.
                log.info("vcs: line stats unavailable for !%s in %s (%s)", number, repo, type(error).__name__)
    with ctx.session() as session:
        pr = session.get(tm.TeamPullRequest, pr_id, with_for_update=True, populate_existing=True)
        if (pr is None or pr.connection_id != connection_id or pr.head_sha != mirror_head
                or pr.pr_updated_at != mirror_updated_at
                or (pr.diff_line_stats or {}).get("snapshot") != snapshot
                or (pr.conflict_checked_at and pr.conflict_checked_at > started_at)):
            return
        before = pr_view(pr)
        pr.conflict_checked_at = started_at
        if isinstance(data, dict) and data.get("changes_count") is not None:
            pr.changes_count = str(data["changes_count"])[:16]
        if isinstance(data, dict) and pr.head_sha == data.get("sha"):
            pr.diff_line_stats = {**(stats or {}), "snapshot": snapshot} if stats or snapshot else None
        if verdict is not None:
            pr.conflicted, pr.conflict_sha = verdict
            pr.merge_status = str(data.get("detailed_merge_status") or "")[:32]
        view = pr_view(pr)
        if view != before:
            linked = session.scalars(select(tm.TeamIssuePullRequest.issue_id).where(
                tm.TeamIssuePullRequest.pull_request_id == pr.id, tm.TeamIssuePullRequest.excluded.is_(False)))
            _pr_changed(session, pr)
            publish(session, "pull_request:updated", {"pull_request": view, "linked_issue_ids": sorted(linked)},
                    space_id=pr.space_id)


def _refresh_guarded(ctx: TeamContext, pr_id: str) -> None:
    try:
        refresh_merge_status(ctx, pr_id)
    except Exception:  # noqa: BLE001
        log.exception("vcs: conflict refresh of %s crashed", pr_id)


def sweep_conflicts(ctx: TeamContext) -> int:
    """扫一轮：被盯着、没查过或上次查超过 5 分钟的，没查过的先、再按上次查的时间从早到晚，最多 CONFLICT_BATCH 个。"""
    stale = iso(now_dt() - timedelta(seconds=CONFLICT_STALE_SEC))
    with ctx.session() as session:
        due = [pr for pr in watched_pull_requests(session)
               if not pr.conflict_checked_at or pr.conflict_checked_at < stale]
        # ISO 文本同格式，字符串序就是时间序
        due.sort(key=lambda pr: (pr.conflict_checked_at is not None, pr.conflict_checked_at or ""))
        ids = [pr.id for pr in due[:CONFLICT_BATCH]]
    for pr_id in ids:
        refresh_merge_status(ctx, pr_id)
    return len(ids)


def start_conflict_sweep(ctx: TeamContext) -> None:
    """后台任务（每 10 分钟）：另起线程跑一轮，不占 team-jobs 线程；上一轮还没跑完就跳过这一次。"""
    if not _sweep_running.acquire(blocking=False):
        return

    def run() -> None:
        try:
            sweep_conflicts(ctx)
        except Exception:  # noqa: BLE001
            log.exception("vcs: conflict sweep crashed")
        finally:
            _sweep_running.release()

    run_in_background(run)


def _refresh_after_commit(session: Session, ctx: TeamContext, pr_id: str) -> None:
    """webhook 事务提交后补查这个 MR 一次（不在事务里做 HTTP）。"""
    after_commit(session, lambda: run_in_background(_refresh_guarded, ctx, pr_id))


# ---------------------------------------------------------------------------
# 任务侧关联
# ---------------------------------------------------------------------------


def find_pull_request(session: Session, space_id: str, body: dict[str, Any]) -> tm.TeamPullRequest:
    pr_id = str(body.get("pull_request_id") or "")
    if pr_id:
        pr = session.get(tm.TeamPullRequest, pr_id)
        if pr is not None and pr.space_id == space_id:
            return pr
    else:
        if not str(body.get("url") or "").strip():
            raise TeamError("url is required", "team_vcs_url_required")
        norm = normalize_pr_url(body.get("url"))
        if norm is not None:
            for pr in session.scalars(select(tm.TeamPullRequest).where(
                    tm.TeamPullRequest.space_id == space_id, tm.TeamPullRequest.number == norm[1])):
                if (normalize_pr_url(pr.html_url) or ("", 0))[0] == norm[0]:
                    return pr
    raise TeamNotFound("merge request not found; it shows up here once its project's webhook is set up and the "
                       "merge request has been synced", "team_vcs_pr_not_found")


def pull_request_projects(session: Session, pr: tm.TeamPullRequest) -> set[str]:
    I, L, R = tm.TeamIssue, tm.TeamIssuePullRequest, tm.TeamProjectResource
    projects = set(session.scalars(select(I.project_id).join(L, L.issue_id == I.id).where(
        I.space_id == pr.space_id, I.project_id.is_not(None), L.pull_request_id == pr.id, L.excluded.is_(False),
    )))
    connection = session.get(tm.TeamVcsConnection, pr.connection_id)
    if connection is not None:
        instance = urlparse(connection.instance_url)
        repo = (instance.hostname, "/".join(p for p in (instance.path.strip("/"), pr.repo) if p))
        for resource in session.scalars(select(R).where(R.space_id == pr.space_id, R.kind == "awb")):
            ref = resource.ref_json or {}
            if ref.get("source") == "git" and git_url_project(ref.get("git_url") or "") == repo:
                projects.add(resource.project_id)
    return projects


def require_pull_request(session: Session, pr: tm.TeamPullRequest | None, space_id: str,
                         principals: access.Principals) -> set[str]:
    if pr is None or pr.space_id != space_id:
        raise TeamNotFound("merge request not found", "team_vcs_pr_not_found")
    projects = pull_request_projects(session, pr)
    if any(not access.allows(session, space_id, pid, principals) for pid in projects):
        raise TeamNotFound("merge request not found", "team_vcs_pr_not_found")
    return projects


def resolve_synced_pull_request(session: Session, issue: tm.TeamIssue, ref: str, *,
                                principals: access.Principals, linked_only: bool = False) -> tm.TeamPullRequest:
    ref = ref.strip()
    if not ref:
        raise TeamError("merge request is required", "team_vcs_url_required")
    url = normalize_pr_url(ref)
    if not linked_only:
        pr = find_pull_request(session, issue.space_id, {"url": ref} if url else {"pull_request_id": ref})
        require_pull_request(session, pr, issue.space_id, principals)
        return pr

    links, pr = tm.TeamIssuePullRequest, tm.TeamPullRequest
    query = select(pr).join(links, links.pull_request_id == pr.id).where(
        links.issue_id == issue.id, links.excluded.is_(False), pr.space_id == issue.space_id)
    if re.fullmatch(r"[!#]?[0-9]{1,10}", ref):
        number = int(ref.lstrip("!#"))
        hidden = access.hidden_projects(session, issue.space_id, principals)
        matches = [row for row in session.scalars(query.where(pr.number == number).order_by(pr.repo, pr.id))
                   if not hidden or hidden.isdisjoint(pull_request_projects(session, row))]
        if len(matches) > 1:
            raise TeamError(f"number {number} matches several linked merge requests; use the full URL or ID",
                            "team_vcs_pr_ambiguous", data={"candidates": [
                                {"id": match.id, "url": match.html_url} for match in matches
                            ]})
        match = matches[0] if matches else None
    elif url:
        wanted = url[0].split("://", 1)[-1]
        match = next((row for row in session.scalars(query.where(pr.number == url[1]))
                      if (stored := normalize_pr_url(row.html_url)) and stored[0].split("://", 1)[-1] == wanted), None)
    else:
        match = session.scalar(query.where(pr.id == ref))
    if match is None:
        raise TeamNotFound("merge request not linked to this issue", "team_vcs_pr_not_found")
    require_pull_request(session, match, issue.space_id, principals)
    return match


def link_pull_request(session: Session, ctx: TeamContext, issue: tm.TeamIssue, pr: tm.TeamPullRequest,
                      actor_id: str, *, actor_type: str = ACTOR_MEMBER) -> None:
    link = session.get(tm.TeamIssuePullRequest, (issue.id, pr.id))
    added = link is None or link.excluded
    if link is None:
        insert_if_absent(session, tm.TeamIssuePullRequest(
            issue_id=issue.id, pull_request_id=pr.id, linked_by_type=actor_type, linked_by_id=actor_id,
            close_intent=False, excluded=False, linked_at=iso()))  # 撞键 = 并发的另一次已经关联上了
    elif link.excluded:
        link.excluded, link.linked_by_type, link.linked_by_id, link.linked_at = False, actor_type, actor_id, iso()
    session.flush()
    if added:
        maybe_auto_complete(session, ctx, issue.id)
    _issue_changed(session, issue)


def unlink_pull_request(session: Session, ctx: TeamContext, issue: tm.TeamIssue, pr: tm.TeamPullRequest,
                        actor_type: str, actor_id: str) -> None:
    """移除并记住：之后的 webhook 不会再按标题 / 分支把它关联回来。"""
    link = session.get(tm.TeamIssuePullRequest, (issue.id, pr.id))
    removed = link is not None and not link.excluded
    if link is None:
        insert_if_absent(session, tm.TeamIssuePullRequest(
            issue_id=issue.id, pull_request_id=pr.id, linked_by_type=actor_type, linked_by_id=actor_id,
            close_intent=False, excluded=True, linked_at=iso()))
    else:
        link.excluded = True
    session.flush()
    if removed:  # 移除最后一个未合并的 MR，剩下的可能全合并了
        maybe_auto_complete(session, ctx, issue.id)
    _issue_changed(session, issue)


def _drop_connection(session: Session, connection_id: str) -> None:
    """断开只删连接（令牌、Webhook 密钥随之作废）；镜像来的 MR 和它们与任务的关联照 Multica 保留，
    停在断开前最后一次同步的样子，重连同一实例时由 ``_adopt_orphan_prs`` 接回。"""
    session.execute(delete(tm.TeamVcsConnection).where(tm.TeamVcsConnection.id == connection_id))


def _adopt_orphan_prs(session: Session, conn: tm.TeamVcsConnection) -> None:
    """新建的连接接回本空间里连接已被断开的 MR：之后同一个 MR 的 webhook 更新原来那条，不再另镜像一条。"""
    # ponytail: 一个空间同时连多个 GitLab 实例、断开一个再连另一个时会接错；真有多实例再按 html_url 的主机匹配
    live = select(tm.TeamVcsConnection.id).where(tm.TeamVcsConnection.space_id == conn.space_id)
    session.execute(update(tm.TeamPullRequest)
                    .where(tm.TeamPullRequest.space_id == conn.space_id,
                           tm.TeamPullRequest.connection_id.not_in(live))
                    .values(connection_id=conn.id))


# ---------------------------------------------------------------------------
# 路由
# ---------------------------------------------------------------------------


def set_issue_pr_auto_complete(session: Session, issue: tm.TeamIssue, disabled: bool,
                               *, actor_type: str, actor_id: str, principals: access.Principals) -> dict[str, Any]:
    if bool(issue.pr_auto_complete_disabled) != disabled:
        issue.pr_auto_complete_disabled = disabled
        issue.updated_at = iso()
        record_activity(session, space_id=issue.space_id, issue_id=issue.id, actor_type=actor_type,
                        actor_id=actor_id, action="pr_auto_complete_changed", details={"disabled": disabled})
        _issue_changed(session, issue)
    return issue_pull_requests(session, issue, principals)


def register(router: APIRouter, ctx: TeamContext) -> None:
    current_user = user_dependency(ctx)
    ctx.jobs.add("team-vcs-conflicts", CONFLICT_SWEEP_SEC, lambda: start_conflict_sweep(ctx))

    def base(request: Request) -> str:
        return str(request.base_url)

    def load_conn(session: Session, connection_id: str, user_id: str) -> tm.TeamVcsConnection:
        conn = session.get(tm.TeamVcsConnection, connection_id)
        if conn is None:
            raise TeamNotFound("connection not found", "team_vcs_connection_not_found")
        require_admin(session, conn.space_id, user_id)
        return conn

    def load_issue(session: Session, issue_id: str, user_id: str) -> tm.TeamIssue:
        return load_issue_for_user(session, issue_id, user_id)[0]

    def rotated(conn: tm.TeamVcsConnection, request: Request) -> dict[str, Any]:
        secret = new_token("glwh")
        conn.webhook_secret_hash = sha256_hex(secret)
        conn.updated_at = iso()
        return {**connection_view(conn, base(request)), "webhook_secret": secret}

    @router.get("/v1/spaces/{space_id}/vcs/connections")
    def list_connections(space_id: str, request: Request, user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_member(session, space_id, user["id"])
            rows = session.scalars(select(tm.TeamVcsConnection).where(tm.TeamVcsConnection.space_id == space_id)
                                   .order_by(tm.TeamVcsConnection.created_at))
            return ok([connection_view(row, base(request)) for row in rows])

    @router.post("/v1/spaces/{space_id}/vcs/connections")
    def create_connection(space_id: str, request: Request, body: dict[str, Any] = Body(default_factory=dict),
                          user: dict = Depends(current_user)):
        with ctx.session() as session:
            require_admin(session, space_id, user["id"])
        instance = normalize_instance_url(body.get("instance_url"))
        token = str(body.get("access_token") or "").strip()
        if not token:
            raise TeamError("access_token is required", "team_vcs_token_required")
        login = gitlab_user(instance, token)  # 不占库事务
        with ctx.session() as session:
            require_admin(session, space_id, user["id"])
            conn = session.scalar(select(tm.TeamVcsConnection).where(
                tm.TeamVcsConnection.space_id == space_id, tm.TeamVcsConnection.instance_url == instance))
            if conn is None:
                conn = tm.TeamVcsConnection(id=new_id("tvcs"), space_id=space_id, provider="gitlab",
                                            instance_url=instance, connected_by=user["id"], created_at=iso())
                _adopt_orphan_prs(session, conn)
                session.add(conn)
            conn.access_token, conn.account_login, conn.connected_by = token, login, user["id"]
            view = rotated(conn, request)
            publish(session, "pull_request:connected", {"connection": connection_view(conn, base(request))},
                    space_id=space_id, actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok(view)

    @router.patch("/v1/vcs/connections/{connection_id}")
    def update_connection(connection_id: str, request: Request, body: dict[str, Any] = Body(default_factory=dict),
                          user: dict = Depends(current_user)):
        """``{repo_namespace}``：「在 GitLab 上新建」的仓库建在哪个组；空串 = 不用这个连接建仓库。"""
        from awb_cp.team.gitlab_repos import resolve_namespace

        if not isinstance(body.get("repo_namespace"), str):
            raise TeamError("repo_namespace is required", "team_invalid")
        with ctx.session() as session:
            conn = load_conn(session, connection_id, user["id"])
            instance, token = conn.instance_url, conn.access_token
        namespace = resolve_namespace(instance, token, body["repo_namespace"])  # 不占库事务
        with ctx.session() as session:
            conn = load_conn(session, connection_id, user["id"])
            conn.repo_namespace, conn.updated_at = namespace, iso()
            view = connection_view(conn, base(request))
            publish(session, "pull_request:connected", {"connection": view},
                    space_id=conn.space_id, actor_type=ACTOR_MEMBER, actor_id=user["id"])
        return ok(view)

    @router.post("/v1/vcs/connections/{connection_id}/rotate-webhook")
    def rotate_webhook(connection_id: str, request: Request, user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(rotated(load_conn(session, connection_id, user["id"]), request))

    @router.delete("/v1/vcs/connections/{connection_id}")
    def delete_connection(connection_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            conn = load_conn(session, connection_id, user["id"])
            space_id = conn.space_id
            _drop_connection(session, connection_id)
            publish(session, "pull_request:deleted", {"connection_id": connection_id}, space_id=space_id,
                    actor_type=ACTOR_MEMBER, actor_id=user["id"])
            return ok({"deleted": True})

    @router.post("/hooks/vcs/{connection_id}")
    async def vcs_webhook(connection_id: str, request: Request):
        chunks: list[bytes] = []
        size = 0
        async for chunk in request.stream():
            size += len(chunk)
            if size > MAX_WEBHOOK_BYTES:
                raise TeamError("payload too large", "team_vcs_payload_too_large", status=413)
            chunks.append(chunk)
        await asyncio.to_thread(handle_webhook, ctx, connection_id, request.headers.get("x-gitlab-token") or "",
                                request.headers.get("x-gitlab-event") or "", b"".join(chunks))
        return JSONResponse(status_code=202, content={"result": {"accepted": True}})

    @router.get("/v1/issues/{issue_id}/pull-requests")
    def list_issue_prs(issue_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(issue_pull_requests(session, load_issue(session, issue_id, user["id"]), access.member(user["id"])))

    @router.post("/v1/issues/{issue_id}/pull-requests")
    def link_issue_pr(issue_id: str, body: dict[str, Any] = Body(default_factory=dict),
                      user: dict = Depends(current_user)):
        with ctx.session() as session:
            issue = load_issue(session, issue_id, user["id"])
            pr = find_pull_request(session, issue.space_id, body)
            principals = access.member(user["id"])
            require_pull_request(session, pr, issue.space_id, principals)
            link_pull_request(session, ctx, issue, pr, user["id"])
            return ok(issue_pull_requests(session, issue, principals))

    @router.delete("/v1/issues/{issue_id}/pull-requests/{pr_id}")
    def unlink_issue_pr(issue_id: str, pr_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            issue = load_issue(session, issue_id, user["id"])
            pr = session.get(tm.TeamPullRequest, pr_id)
            principals = access.member(user["id"])
            require_pull_request(session, pr, issue.space_id, principals)
            assert pr is not None
            unlink_pull_request(session, ctx, issue, pr, ACTOR_MEMBER, user["id"])
            return ok(issue_pull_requests(session, issue, principals))

    @router.get("/v1/issues/{issue_id}/pull-requests/{pr_id}/diff")
    def issue_pr_diff(issue_id: str, pr_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            issue = load_issue(session, issue_id, user["id"])
            linked = session.get(tm.TeamIssuePullRequest, (issue.id, pr_id))
            if linked is None or linked.excluded:
                raise TeamNotFound("pull request not linked to this issue", "team_vcs_pr_not_found")
            require_pull_request(session, session.get(tm.TeamPullRequest, pr_id), issue.space_id, access.member(user["id"]))
        return ok(pull_request_diff(ctx, pr_id))

    @router.put("/v1/issues/{issue_id}/pr-auto-complete")
    def set_auto_complete(issue_id: str, body: dict[str, Any] = Body(default_factory=dict),
                          user: dict = Depends(current_user)):
        if not isinstance(body.get("disabled"), bool):
            raise TeamError("disabled is required", "team_vcs_disabled_required")
        with ctx.session() as session:
            issue = load_issue(session, issue_id, user["id"])
            return ok(set_issue_pr_auto_complete(session, issue, body["disabled"],
                                                 actor_type=ACTOR_MEMBER, actor_id=user["id"],
                                                 principals=access.member(user["id"])))

    # 任务 / 团队空间删除时清掉关联行（team_issue_pull_requests 没有 space_id，spaces 的通用清理够不到）
    def on_issue_deleted(session: Session, *, issue: tm.TeamIssue, **_kw: Any) -> None:
        session.execute(delete(tm.TeamIssuePullRequest).where(tm.TeamIssuePullRequest.issue_id == issue.id))

    def on_space_deleted(session: Session, *, space_id: str, **_kw: Any) -> None:
        pr_ids = select(tm.TeamPullRequest.id).where(tm.TeamPullRequest.space_id == space_id)
        session.execute(delete(tm.TeamIssuePullRequest).where(tm.TeamIssuePullRequest.pull_request_id.in_(pr_ids)))

    ctx.bus.on("issue.deleted", on_issue_deleted)
    ctx.bus.on("space.deleted", on_space_deleted)

    from awb_cp.team.tools import _actor, _checked, _issue, _p

    schema = {"type": "object", "additionalProperties": False, "required": ["issue_id"],
              "properties": {"issue_id": _p("string", "Issue identifier like S-12 (or the internal issue id)")}}

    def tool_issue_prs(session: Session, tctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        return issue_pull_requests(session, _issue(session, tctx, ident, args["issue_id"]), access.for_identity(session, ident))

    ctx.tools.register(
        "issue_pull_requests", category="issue", input_schema=schema,
        description="GitLab merge requests linked to an issue, with state (open/draft/merged/closed), CI "
                    "(passed/failed/pending), changed_files (file count, may be '1000+'), line_stats (verified additions and deletions or null), merge_status on the current "
                    "commit of an open one (mergeable / conflict / behind = needs a rebase onto the target branch / "
                    "blocked = something else such as CI or approvals; empty = not checked yet) "
                    "and what merging them will do to the issue status (auto_complete). "
                    "A merge request links itself when its title or source branch contains the issue identifier, "
                    "or its description says 'Closes S-12'.",
    )(_checked(schema, tool_issue_prs))

    diff_schema = {"type": "object", "additionalProperties": False, "required": ["issue_id", "pull_request_id"],
                   "properties": {"issue_id": _p("string", "Issue identifier like S-12 (or the internal issue id)"),
                                  "pull_request_id": _p("string", "id of a merge request from issue_pull_requests")}}

    def tool_issue_pr_diff(session: Session, tctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        issue = _issue(session, tctx, ident, args["issue_id"])
        linked = session.get(tm.TeamIssuePullRequest, (issue.id, str(args["pull_request_id"])))
        if linked is None or linked.excluded:
            raise TeamNotFound("pull request not linked to this issue", "team_vcs_pr_not_found")
        require_pull_request(session, session.get(tm.TeamPullRequest, linked.pull_request_id),
                             issue.space_id, access.for_identity(session, ident))
        return pull_request_diff(tctx, linked.pull_request_id)

    ctx.tools.register(
        "issue_pull_request_diff", category="issue", input_schema=diff_schema,
        description="File-by-file changes (unified diff) of a merge request linked to an issue, fetched from GitLab "
                    "with the team space's connection. Large merge requests are cut off (truncated=true); open "
                    "web_url for the full diff.",
    )(_checked(diff_schema, tool_issue_pr_diff))


    def register_pr_write(name: str, description: str, fields: dict[str, Any], handler: Any) -> None:
        write_schema = {"type": "object", "required": ["issue_id", *fields], "additionalProperties": False,
                        "properties": {**schema["properties"], **fields}}
        ctx.tools.register(name, category="issue", input_schema=write_schema, description=description)(
            _checked(write_schema, handler))

    def tool_link(session: Session, tctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        issue = _issue(session, tctx, ident, args["issue_id"])
        principals = access.for_identity(session, ident)
        pr = resolve_synced_pull_request(session, issue, args["pull_request"], principals=principals)
        link_pull_request(session, tctx, issue, pr, ident.employee_id, actor_type=ident.actor_type)
        return issue_pull_requests(session, issue, principals)

    def tool_unlink(session: Session, tctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        issue = _issue(session, tctx, ident, args["issue_id"])
        principals = access.for_identity(session, ident)
        pr = resolve_synced_pull_request(session, issue, args["pull_request"], principals=principals, linked_only=True)
        unlink_pull_request(session, tctx, issue, pr, ident.actor_type, ident.employee_id)
        return issue_pull_requests(session, issue, principals)

    def tool_set_auto_complete(session: Session, tctx: TeamContext, ident: RunIdentity, args: dict[str, Any]) -> Any:
        issue = _issue(session, tctx, ident, args["issue_id"])
        return set_issue_pr_auto_complete(session, issue, args["disabled"],
                                          principals=access.for_identity(session, ident), **_actor(ident))

    register_pr_write("issue_pull_request_link", "Link a GitLab merge request already synced to this team space.",
                      {"pull_request": _p("string", "GitLab merge request URL or synced ID")}, tool_link)
    register_pr_write("issue_pull_request_unlink", "Unlink a merge request from an issue and prevent automatic relinking.",
                      {"pull_request": _p("string", "Linked merge request URL, ID, or unambiguous number like !42")}, tool_unlink)
    register_pr_write("issue_set_pr_auto_complete", "Enable or disable automatic issue completion after merge.",
                      {"disabled": _p("boolean", "True disables auto-completion for this issue")}, tool_set_auto_complete)
