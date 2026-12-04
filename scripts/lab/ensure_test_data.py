#!/usr/bin/env python3
"""把 lab 的测试账号与相关数据喂成确定状态（幂等）。

解决的问题：lab 环境 ``down -v`` 清空、或密码被重置成随机值之后，测试账号就
找不到了，只能每次去管理端重置。这里用固定密码 + 固定 SSH 主机把状态重建出来，
重复跑安全。

数据清单（账号、密码、SSH 主机、项目）写在本文件的 ``MANIFEST`` 里，与
``docs/guides/测试环境数据.md`` 的表一一对应；改一处要同步另一处。

默认 dry-run，只打印将要做的动作；加 ``--apply`` 才真的写。

    python scripts/lab/ensure_test_data.py --cp-url http://192.0.2.11:8787 \
        --admin-token admin-docker-token --apply

只依赖标准库，不需要 Server 的 Python 依赖，也不占用 lab 的 MySQL 端口。
"""

from __future__ import annotations

import argparse
import json
import sys
import urllib.error
import urllib.request
from typing import Any, Callable, Iterable

# ── 数据清单：与 docs/guides/测试环境数据.md 一一对应 ─────────────────────────

MANIFEST: list[dict[str, Any]] = [
    {
        "username": "marcus",
        "display_name": "Marcus",
        "password": "123456Aa",
        "node": "node_a",
        "ssh_hosts": [
            {
                "id": "测试服务器",
                "host": "192.0.2.11",
                "port": 13002,
                "user": "dev",
                "auth": "password",
                "secret": "Dev#127.0.0.1",
                "projects": [{"dir": "/home/dev", "name": "/home/dev"}],
            },
            {
                "id": "外网login02",
                "host": "192.0.2.17",
                "port": 22,
                "user": "testuser",
                "auth": "password",
                "secret": "Test@2026",
                "projects": [{"dir": "/home/testuser", "name": "testuser"}],
            },
        ],
    },
]


class LabError(RuntimeError):
    """HTTP / RPC 层的失败，带足够上下文方便定位是哪一步。"""


def _http_json(
    url: str,
    *,
    token: str | None = None,
    payload: dict[str, Any] | None = None,
    timeout: float = 30.0,
    opener: Callable[..., Any] = urllib.request.urlopen,
) -> dict[str, Any]:
    data = None if payload is None else json.dumps(payload).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    request = urllib.request.Request(url, data=data, headers=headers, method="POST")
    try:
        with opener(request, timeout=timeout) as response:
            body = response.read().decode("utf-8")
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", "replace") if error.fp else ""
        raise LabError(f"{url} -> HTTP {error.code}: {detail[:400]}") from error
    except urllib.error.URLError as error:
        raise LabError(f"{url} -> unreachable: {error.reason}") from error
    try:
        return json.loads(body) if body else {}
    except json.JSONDecodeError as error:
        raise LabError(f"{url} -> non-JSON response: {body[:200]}") from error


class LabClient:
    """CP / 节点 RPC 的薄封装。测试用假 client 替换，逻辑层不碰网络。"""

    def __init__(
        self,
        cp_url: str,
        admin_token: str,
        *,
        timeout: float = 30.0,
        opener: Callable[..., Any] = urllib.request.urlopen,
    ) -> None:
        self.cp_url = cp_url.rstrip("/")
        self.admin_token = admin_token
        self._timeout = timeout
        self._opener = opener

    def admin_rpc(self, method: str, params: dict[str, Any] | None = None) -> Any:
        body = _http_json(
            f"{self.cp_url}/rpc",
            token=self.admin_token,
            payload={"method": method, "params": params or {}},
            timeout=self._timeout,
            opener=self._opener,
        )
        return body.get("result", body)

    def login(self, username: str, password: str) -> dict[str, Any]:
        body = _http_json(
            f"{self.cp_url}/auth/login",
            payload={"username": username, "password": password},
            timeout=self._timeout,
            opener=self._opener,
        )
        result = body.get("result", body)
        if not isinstance(result, dict) or "node_token" not in result:
            raise LabError(f"login for {username} returned no node_token: {body}")
        return result

    def node_rpc(
        self, node_url: str, node_token: str, method: str, params: dict[str, Any] | None = None
    ) -> Any:
        body = _http_json(
            f"{node_url.rstrip('/')}/rpc",
            token=node_token,
            payload={"method": method, "params": params or {}},
            timeout=self._timeout,
            opener=self._opener,
        )
        return body.get("result", body)


# ── 逻辑层：只依赖 client 的四个方法，便于用假 client 单测 ─────────────────────


def _find_operator(operators: Iterable[dict[str, Any]], username: str) -> dict[str, Any] | None:
    for row in operators:
        if row.get("username") == username:
            return row
    return None


def ensure_account(
    client: LabClient, account: dict[str, Any], actions: list[str], *, dry_run: bool
) -> dict[str, Any] | None:
    """建账号（缺）、定密码（总）、归到指定节点（不符才动）。返回最新 operator 视图。"""
    username = account["username"]
    node_id = account.get("node")
    listing = client.admin_rpc("admin_operator_list", {})
    operators = listing.get("operators") if isinstance(listing, dict) else listing
    current = _find_operator(operators or [], username)

    if current is None:
        # create_operator 不接收 password，建号只会给一个随机 initial_password；
        # 所以建完紧接着用 update 把密码钉到清单值。
        actions.append(f"create account {username} (node={node_id})")
        if not dry_run:
            client.admin_rpc(
                "admin_operator_create",
                {
                    "username": username,
                    "display_name": account.get("display_name") or username,
                    "node_id": node_id,
                },
            )
            current = _find_operator(
                (client.admin_rpc("admin_operator_list", {}) or {}).get("operators", []), username
            )

    if current is not None and current.get("ldap_username"):
        # 绑了域账号就只认域密码，管理端改本地密码会报 ldap_bound
        actions.append(f"skip password {username} (bound to domain {current['ldap_username']})")
    else:
        # 密码在库里是 hash，读不出来；每次跑都把它钉回清单里的值。
        actions.append(f"pin password {username}")
        if not dry_run:
            client.admin_rpc("admin_operator_update", {"name": username, "password": account["password"]})

    if current is not None and node_id and current.get("home_node_id") != node_id:
        actions.append(f"assign {username} -> {node_id}")
        if not dry_run:
            client.admin_rpc("admin_operator_assign", {"user_id": current["id"], "node_id": node_id})

    return current


def ensure_ssh_hosts(
    client: LabClient,
    account: dict[str, Any],
    actions: list[str],
    errors: list[str],
    *,
    dry_run: bool,
) -> None:
    """登记账号的 SSH 主机与项目。节点侧要真去连靶机，失败记进 errors 不中断。"""
    hosts = account.get("ssh_hosts") or []
    if not hosts:
        return
    username = account["username"]
    try:
        session = client.login(username, account["password"])
    except LabError as error:
        errors.append(f"login {username} for ssh hosts failed: {error}")
        return
    node_url = str((session.get("node") or {}).get("url") or "")
    node_token = str(session.get("node_token") or "")
    if not node_url or not node_token:
        errors.append(f"login {username} returned no node url/token; skip ssh hosts")
        return

    existing = client.node_rpc(node_url, node_token, "ssh_host_list", {}) or {}
    existing_hosts = {
        row.get("id"): row
        for row in (existing.get("hosts") or [])
        if isinstance(row, dict) and row.get("id")
    }
    for host in hosts:
        if host["id"] in existing_hosts:
            actions.append(f"ssh host {username}/{host['id']} already present")
        else:
            actions.append(f"add ssh host {username}/{host['id']} -> {host['user']}@{host['host']}:{host['port']}")
            if not dry_run:
                try:
                    client.node_rpc(
                        node_url,
                        node_token,
                        "ssh_host_add",
                        {
                            "id": host["id"],
                            "host": host["host"],
                            "port": host["port"],
                            "user": host["user"],
                            "auth": host.get("auth", "password"),
                            "secret": host["secret"],
                        },
                    )
                except LabError as error:
                    errors.append(f"add ssh host {username}/{host['id']} failed: {error}")
                    continue
        known_dirs = {
            str(p.get("dir"))
            for p in (existing_hosts.get(host["id"]) or {}).get("projects") or []
            if isinstance(p, dict)
        }
        for project in host.get("projects") or []:
            if project["dir"] in known_dirs:
                actions.append(f"ssh project {username}/{host['id']}:{project['dir']} already present")
                continue
            actions.append(f"add ssh project {username}/{host['id']}:{project['dir']}")
            if not dry_run:
                try:
                    client.node_rpc(
                        node_url,
                        node_token,
                        "ssh_project_add",
                        {"host": host["id"], "dir": project["dir"], "name": project.get("name") or project["dir"]},
                    )
                except LabError as error:
                    errors.append(f"add ssh project {username}/{host['id']}:{project['dir']} skipped: {error}")


def run(
    client: LabClient, manifest: list[dict[str, Any]] | None = None, *, dry_run: bool = True
) -> dict[str, Any]:
    manifest = MANIFEST if manifest is None else manifest
    actions: list[str] = []
    errors: list[str] = []
    for account in manifest:
        ensure_account(client, account, actions, dry_run=dry_run)
        ensure_ssh_hosts(client, account, actions, errors, dry_run=dry_run)
    return {"dry_run": dry_run, "actions": actions, "errors": errors}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Ensure lab test accounts and related data (idempotent)")
    parser.add_argument("--cp-url", required=True, help="Control Plane base URL, e.g. http://192.0.2.11:8787")
    parser.add_argument("--admin-token", required=True, help="CP admin token (AWB_ADMIN_TOKEN)")
    parser.add_argument("--apply", action="store_true", help="actually write; default is dry-run")
    parser.add_argument("--timeout", type=float, default=30.0)
    args = parser.parse_args(argv)

    client = LabClient(args.cp_url, args.admin_token, timeout=args.timeout)
    try:
        report = run(client, dry_run=not args.apply)
    except LabError as error:
        print(f"FAILED: {error}", file=sys.stderr)
        return 1

    mode = "DRY-RUN" if report["dry_run"] else "APPLIED"
    print(f"[{mode}] planned/performed actions:")
    for action in report["actions"]:
        print(f"  - {action}")
    if report["dry_run"]:
        print("re-run with --apply to write")
        return 0

    if report["errors"]:
        # 账号与密码是契约，已经钉好；SSH 主机连着靶机，连不上只降级成 warning。
        print("warnings (accounts are pinned; these were skipped):")
        for error in report["errors"]:
            print(f"  ! {error}")
        print("ENSURE_TEST_DATA_OK_WITH_WARNINGS")
        return 0

    print("ENSURE_TEST_DATA_OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
