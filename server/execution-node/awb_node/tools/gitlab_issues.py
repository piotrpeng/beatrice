"""GitLab-backed product feedback issues.

Identity: one project Bot token on Server. Operator identity is stamped onto
the issue (label + description header). Listing filters by that stamp.
Base URL / project / token live in platform_settings so a later intranet
migration is a config change, not a code change.
"""

from __future__ import annotations

import logging
import re
import urllib.error
import urllib.parse
import urllib.request
from typing import Any
from urllib.parse import quote

from awb_common import json_codec
from awb_common.admin import platform_settings as platset
from awb_common.store.types import Operator


def _rpc_error(message: str, code: str, http_status: int = 400):
    from awb_node.rpc import RpcError

    return RpcError(message, code, http_status)

log = logging.getLogger("awb.gitlab_issues")

OPERATOR_LABEL_PREFIX = "awb-operator:"
TYPE_LABELS = {"bug": "bug", "feature": "feature"}
TITLE_MAX = 200
DESC_MAX = 5000
LIST_PAGE_SIZE = 100

_PROJECT_PATH_RE = re.compile(r"^[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+$")
_OPERATOR_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")


def operator_label(name: str) -> str:
    return f"{OPERATOR_LABEL_PREFIX}{name}"


def issue_web_url(base_url: str, project_path: str, iid: int) -> str:
    return f"{base_url.rstrip('/')}/{project_path.strip('/')}/-/issues/{int(iid)}"


def _require_config() -> tuple[str, str, str]:
    base = platset.gitlab_base_url()
    project = platset.gitlab_project_path()
    token = platset.gitlab_token()
    if not base or not project or not token:
        raise _rpc_error("GitLab feedback is not configured", "gitlab_not_configured", 503)
    return base, project, token


def _project_api(base_url: str, project_path: str, suffix: str = "") -> str:
    encoded = quote(project_path, safe="")
    return f"{base_url.rstrip('/')}/api/v4/projects/{encoded}{suffix}"


def _request(
    method: str,
    url: str,
    token: str,
    *,
    params: dict[str, Any] | None = None,
    body: dict[str, Any] | None = None,
    timeout: float = 20.0,
) -> Any:
    if params:
        url = f"{url}?{urllib.parse.urlencode(params)}"
    data = None
    headers = {
        "PRIVATE-TOKEN": token,
        "Accept": "application/json",
        "User-Agent": "kwork-awb",
    }
    if body is not None:
        data = json_codec.dump_bytes(body)
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
            if not raw:
                return None
            return json_codec.loads(raw.decode("utf-8"))
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", errors="replace")[:400]
        log.warning("gitlab %s %s failed: %s %s", method, url, e.code, detail)
        if e.code in (401, 403):
            raise _rpc_error("GitLab token rejected", "gitlab_auth", 502) from e
        if e.code == 404:
            raise _rpc_error("GitLab issue or project not found", "not_found", 404) from e
        raise _rpc_error(f"GitLab request failed ({e.code})", "gitlab_error", 502) from e
    except urllib.error.URLError as e:
        log.warning("gitlab %s %s network: %s", method, url, e)
        raise _rpc_error("GitLab unreachable", "gitlab_unreachable", 502) from e
    except TimeoutError as e:
        raise _rpc_error("GitLab request timed out", "gitlab_timeout", 504) from e


def _label_names(raw: Any) -> list[str]:
    out: list[str] = []
    if not isinstance(raw, list):
        return out
    for item in raw:
        if isinstance(item, str):
            name = item.strip()
        elif isinstance(item, dict):
            name = str(item.get("name") or "").strip()
        else:
            continue
        if name:
            out.append(name)
    return out


def _infer_type(labels: list[str]) -> str | None:
    lowered = {name.lower() for name in labels}
    if "bug" in lowered:
        return "bug"
    if "feature" in lowered:
        return "feature"
    return None


def _owned_by(labels: list[str], operator_name: str) -> bool:
    wanted = operator_label(operator_name).lower()
    return any(name.lower() == wanted for name in labels)


def _map_item(issue: dict[str, Any], *, base_url: str, project_path: str) -> dict[str, Any]:
    iid = int(issue.get("iid") or 0)
    labels = _label_names(issue.get("labels"))
    state = str(issue.get("state") or "")
    mapped_state = "open" if state == "opened" else ("closed" if state == "closed" else "unknown")
    return {
        "number": iid,
        "url": issue_web_url(base_url, project_path, iid),
        "title": str(issue.get("title") or ""),
        "type": _infer_type(labels),
        "state": mapped_state,
        "createdAt": issue.get("created_at"),
        "updatedAt": issue.get("updated_at"),
        "commentCount": issue.get("user_notes_count"),
        "sources": ["awb-bot"],
        "description": issue.get("description") or "",
        "labels": labels,
    }


def _build_description(
    *,
    operator: Operator,
    public_name: str | None,
    body: str,
    issue_type: str,
) -> str:
    # 节点上 operator.name 是控制面下发的 user_id，display_name 才是用户名。
    # 描述给人看，用用户名；awb-operator 标签仍用 id（过滤键，用户名可改）。
    stamp = [
        f"**Kwork operator**: `{(operator.display_name or '').strip() or operator.name}`",
    ]
    if public_name:
        stamp.append(f"**Public name**: {public_name}")
    stamp.append(f"**Type**: {issue_type}")
    header = "\n".join(stamp)
    # DESC_MAX 只管用户正文：客户端按它给环境信息块留了预算，抬头另算（GitLab 描述上限 1M，远大于这里）。
    # 要是把抬头也算进去整体切尾，切掉的正好是正文末尾的环境信息块。
    text = (body or "").strip()[:DESC_MAX]
    return f"{header}\n\n{text}" if text else header


def list_issues(operator: Operator) -> dict[str, Any]:
    if not _OPERATOR_RE.match(operator.name):
        raise _rpc_error("invalid operator", "bad_params")
    base, project, token = _require_config()
    page = _request(
        "GET",
        _project_api(base, project, "/issues"),
        token,
        params={
            "labels": operator_label(operator.name),
            "state": "all",
            "order_by": "created_at",
            "sort": "desc",
            "per_page": LIST_PAGE_SIZE,
            "page": 1,
        },
    )
    raw_items = page if isinstance(page, list) else []
    items = [
        item
        for item in (_map_item(raw, base_url=base, project_path=project) for raw in raw_items if isinstance(raw, dict))
        if item["number"] > 0
    ]
    return {
        "items": [{k: v for k, v in item.items() if k not in ("description", "labels")} for item in items],
        "truncated": len(raw_items) >= LIST_PAGE_SIZE,
        "configured": True,
        "project_path": project,
        "web_base": f"{base.rstrip('/')}/{project}/-/issues",
    }


def get_issue(operator: Operator, number: int) -> dict[str, Any]:
    if number < 1:
        raise _rpc_error("number required", "bad_params")
    base, project, token = _require_config()
    raw = _request("GET", _project_api(base, project, f"/issues/{int(number)}"), token)
    if not isinstance(raw, dict):
        raise _rpc_error("GitLab issue or project not found", "not_found", 404)
    item = _map_item(raw, base_url=base, project_path=project)
    if not _owned_by(item["labels"], operator.name):
        raise _rpc_error("GitLab issue or project not found", "not_found", 404)
    comments: list[dict[str, Any]] = []
    page = 1
    while True:
        notes = _request(
            "GET",
            _project_api(base, project, f"/issues/{int(number)}/notes"),
            token,
            params={"order_by": "created_at", "sort": "asc", "per_page": LIST_PAGE_SIZE, "page": page},
        )
        if not isinstance(notes, list):
            break
        for note in notes:
            if not isinstance(note, dict) or note.get("system") or note.get("internal") or note.get("confidential"):
                continue
            author = note.get("author") if isinstance(note.get("author"), dict) else {}
            comments.append(
                {
                    "id": note.get("id"),
                    "body": note.get("body") or "",
                    "createdAt": note.get("created_at"),
                    "author": author.get("username") or author.get("name") or "gitlab",
                }
            )
        if len(notes) < LIST_PAGE_SIZE:
            break
        page += 1
    return {
        "item": {k: v for k, v in item.items() if k != "labels"},
        "comments": comments,
        "web_url": item["url"],
    }


def create_issue(
    operator: Operator,
    *,
    title: str,
    body: str,
    issue_type: str,
    public_name: str | None = None,
) -> dict[str, Any]:
    title = (title or "").strip()
    if not title:
        raise _rpc_error("title required", "bad_params")
    if issue_type not in TYPE_LABELS:
        raise _rpc_error("type must be bug or feature", "bad_params")
    if not _OPERATOR_RE.match(operator.name):
        raise _rpc_error("invalid operator", "bad_params")
    base, project, token = _require_config()
    labels = [TYPE_LABELS[issue_type], operator_label(operator.name)]
    raw = _request(
        "POST",
        _project_api(base, project, "/issues"),
        token,
        body={
            "title": title[:TITLE_MAX],
            "description": _build_description(
                operator=operator,
                public_name=public_name,
                body=body,
                issue_type=issue_type,
            ),
            "labels": ",".join(labels),
        },
    )
    if not isinstance(raw, dict) or not raw.get("iid"):
        raise _rpc_error("GitLab did not return an issue", "gitlab_error", 502)
    item = _map_item(raw, base_url=base, project_path=project)
    return {
        "number": item["number"],
        "url": item["url"],
        "title": item["title"],
        "type": item["type"],
        "state": item["state"],
    }
