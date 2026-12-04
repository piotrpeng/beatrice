"""验收用的真 GitLab（公司 GitLab，默认 http://192.0.2.12）：只在组 ``ACC_GITLAB_GROUP``（默认 kwork-acc）里建 / 删
``acc-`` 开头的仓库。令牌 ``ACC_GITLAB_TOKEN``：这个组 Owner 的 api 令牌，放测试机 ``~/.config/kwork-acc.env``，不进仓库。

用例经 Kwork 对外接口给团队空间连 GitLab、设组；GitLab 这一侧只用来核对结果（仓库在不在、分支 / 文件内容）和收尾删仓库。
"""

from __future__ import annotations

import base64
import json
import os
import urllib.error
import urllib.request
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any
from urllib.parse import quote

URL = os.environ.get("ACC_GITLAB_URL", "http://192.0.2.12").rstrip("/")
GROUP = os.environ.get("ACC_GITLAB_GROUP", "kwork-acc")


def token() -> str:
    value = os.environ.get("ACC_GITLAB_TOKEN", "")
    assert value, ("需要 ACC_GITLAB_TOKEN：公司 GitLab 上 kwork-acc 组 Owner 的 api 令牌，"
                   "放测试机 ~/.config/kwork-acc.env")
    return value


def api(method: str, path: str, body: dict[str, Any] | None = None, *, ok_404: bool = False) -> Any:
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(f"{URL}/api/v4{path}", data=data, method=method,
                                 headers={"PRIVATE-TOKEN": token(), "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:  # noqa: S310
            raw = resp.read()
    except urllib.error.HTTPError as error:
        if ok_404 and error.code == 404:
            return None
        raise AssertionError(f"GitLab {method} {path} → {error.code} {error.read()[:300]!r}") from error
    return json.loads(raw) if raw else None


def employee_env() -> dict[str, str]:
    """给数字员工的环境变量：它用自己的令牌 clone / push（令牌只发给这个 GitLab 主机）。"""
    return {"GITLAB_TOKEN": token(), "GITLAB_URL": URL}


def project_of(git_url: str) -> dict[str, Any]:
    path = git_url.removeprefix(f"{URL}/").removesuffix(".git")
    return api("GET", f"/projects/{quote(path, safe='')}")


def delete_repo(git_url: str) -> None:
    """收尾删仓库；已经没了不算错。"""
    path = git_url.removeprefix(f"{URL}/").removesuffix(".git")
    assert path.startswith(f"{GROUP}/acc-") or "/acc-" in path, f"只删用例建的 acc- 仓库: {path}"
    api("DELETE", f"/projects/{quote(path, safe='')}", ok_404=True)


def branches(git_url: str) -> list[str]:
    pid = project_of(git_url)["id"]
    return [b["name"] for b in api("GET", f"/projects/{pid}/repository/branches?per_page=100")]


def read_file(git_url: str, ref: str, file_path: str) -> str | None:
    pid = project_of(git_url)["id"]
    got = api("GET", f"/projects/{pid}/repository/files/{quote(file_path, safe='')}?ref={quote(ref, safe='')}",
              ok_404=True)
    return base64.b64decode(got["content"]).decode() if got else None


@contextmanager
def connected(team: Any, node: Any, space_id: str) -> Iterator[str]:
    """团队空间连上验收 GitLab、设好新建仓库的组；收尾断开连接（经 Kwork 对外接口）。返回连接 id。"""
    r = team("POST", f"/spaces/{space_id}/vcs/connections", node, {"instance_url": URL, "access_token": token()})
    assert r.ok, f"连 GitLab 失败: {r.status} {r.body!r:.300}"
    conn = r.result["id"]
    try:
        r = team("PATCH", f"/vcs/connections/{conn}", node, {"repo_namespace": GROUP})
        assert r.ok and r.result["repo_namespace"] == GROUP, f"设组失败: {r.status} {r.body!r:.300}"
        yield conn
    finally:
        r = team("DELETE", f"/vcs/connections/{conn}", node)
        assert r.ok, f"断开 GitLab 连接失败: {r.status} {r.body!r:.300}"
