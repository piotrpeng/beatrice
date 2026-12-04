"""对 lab 发请求的最小客户端。用例只经这里碰 Server 的对外入口，不 import 任何产品代码。"""

from __future__ import annotations

import json
import os
import secrets
import subprocess
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from http.client import HTTPConnection, HTTPSConnection
from typing import Any

CP_URL = os.environ.get("ACC_CP_URL", "http://192.0.2.11:8787").rstrip("/")
ADMIN_TOKEN = os.environ.get("ACC_ADMIN_TOKEN", "admin-docker-token")
USER = os.environ.get("ACC_USER", "marcus")
PASSWORD = os.environ.get("ACC_PASSWORD", "123456Aa")
#: SSH 靶机容器；核对靶机文件系统时 docker exec 进去看，不信被测代码的自述。
SSHD_CONTAINER = os.environ.get("ACC_SSHD_CONTAINER", "kwork-sshd-lab")


def fake(*steps: dict[str, Any]) -> str:
    """放进发给 agent 的话（或团队任务描述）里，lab 的假模型就按这些步骤回话，不用真模型。

    每步一次回话：{"bash": 命令} / {"tool": 工具名或后缀, "input": {...}} / {"text": 文字} / {"error": 原因}，
    可带 "sleep": 秒数。详见 acceptance/fake_model/fake_model.py。
    """
    return "ACC-FAKE " + json.dumps(list(steps), ensure_ascii=False)


#: 数字员工的开场脚本：团队任务的提示词不带描述（照 Multica，员工先 issue_get 读任务），所以先替它读一次；
#: 读回来的描述里那条 fake(...) 指令更靠后，接下来由它接管。放进员工指令（instructions）里用。
#: fake 脚本里写数字员工被分配的任务编号：从提示词「Your assigned issue ID is: X-12」里取。
ASSIGNED_ISSUE = "{{recall:Your assigned issue ID is: (\\S+)}}"
TEAM_FAKE_PRELUDE = fake({"tool": "issue_get", "input": {"issue_id": ASSIGNED_ISSUE}})
#: 数字员工收尾时把任务交给人看（真模型照提示词也这么做）。不交代就结束，平台会再派一轮「下一步检查」的纠偏运行，
#: 用例等到的就成了那一轮。脚本里放在最后一句文字前。
HAND_IN = {"tool": "issue_status", "input": {"issue_id": ASSIGNED_ISSUE, "status": "in_review"}}
#: 评论叫起来的那一轮只能回复触发它的评论：从提示词里取那条评论的编号。
REPLY_PARENT = '{{recall:"parent": "(tcmt_[0-9a-f]+)"}}'


def acc_name(kind: str) -> str:
    """用例创建的一切（会话、项目、文件、临时账号）都用这个前缀，便于识别和清理。"""
    return f"acc-{kind}-{secrets.token_hex(4)}"


@dataclass
class Resp:
    status: int
    body: Any
    headers: dict[str, str] = field(default_factory=dict)

    @property
    def result(self) -> Any:
        return self.body.get("result") if isinstance(self.body, dict) else None

    @property
    def error(self) -> Any:
        return self.body.get("error") if isinstance(self.body, dict) else None

    @property
    def ok(self) -> bool:
        return self.status == 200 and self.error is None and isinstance(self.body, dict) and "result" in self.body

    @property
    def code(self) -> str:
        """错误码。节点 RPC 的错误是平铺的 {"error": msg, "code": c}，CP 的可能嵌套。"""
        if not isinstance(self.body, dict):
            return ""
        err = self.body.get("error")
        if isinstance(err, dict):
            return str(err.get("code") or err.get("message") or "")
        return str(self.body.get("code") or err or "")


def http(
    method: str,
    url: str,
    *,
    json_body: Any = None,
    data: bytes | None = None,
    token: str | None = None,
    headers: dict[str, str] | None = None,
    timeout: float = 60,
) -> Resp:
    hdrs = dict(headers or {})
    if json_body is not None:
        data = json.dumps(json_body).encode()
        hdrs.setdefault("Content-Type", "application/json")
    if token:
        hdrs["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, data=data, method=method, headers=hdrs)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw, status, rh = r.read(), r.status, dict(r.headers)
    except urllib.error.HTTPError as e:
        raw, status, rh = e.read(), e.code, dict(e.headers or {})
    try:
        body: Any = json.loads(raw.decode() or "{}")
    except (ValueError, UnicodeDecodeError):
        body = raw
    return Resp(status, body, rh)


def declare_oversize(url: str, length: int, *, token: str, headers: dict[str, str] | None = None) -> Resp:
    """只发请求头、声明 Content-Length=length，不发 body 就读响应。

    上传端点按声明长度先判超限、回 413 后断开；整包发送的话客户端会被 reset、读不到 413。
    """
    u = urllib.parse.urlsplit(url)
    conn = (HTTPSConnection if u.scheme == "https" else HTTPConnection)(u.netloc, timeout=60)
    try:
        conn.putrequest("POST", u.path + (f"?{u.query}" if u.query else ""))
        for k, v in {**(headers or {}), "Authorization": f"Bearer {token}", "Content-Length": str(length)}.items():
            conn.putheader(k, v)
        conn.endheaders()
        r = conn.getresponse()
        raw = r.read()
        try:
            body: Any = json.loads(raw.decode() or "{}")
        except (ValueError, UnicodeDecodeError):
            body = raw
        return Resp(r.status, body, dict(r.getheaders()))
    finally:
        conn.close()


class Node:
    """一个已登录用户看到的执行节点。"""

    def __init__(self, url: str, token: str, login: dict[str, Any] | None = None) -> None:
        self.url, self.token, self.login = url.rstrip("/"), token, login or {}

    def rpc(self, method: str, params: dict[str, Any] | None = None, timeout: float = 60) -> Resp:
        return http(
            "POST",
            f"{self.url}/rpc",
            json_body={"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}},
            token=self.token,
            timeout=timeout,
        )

    def must(self, method: str, params: dict[str, Any] | None = None, timeout: float = 60) -> Any:
        r = self.rpc(method, params, timeout)
        assert r.ok, f"{method} 失败: {r.status} {r.body!r:.500}"
        return r.result

    def get(self, path: str, **kw: Any) -> Resp:
        return http("GET", f"{self.url}{path}", token=self.token, **kw)

    def post(self, path: str, **kw: Any) -> Resp:
        return http("POST", f"{self.url}{path}", token=self.token, **kw)

    def ws_url(self, path: str) -> str:
        return ("ws" + self.url[len("http"):] if self.url.startswith("http") else self.url) + path


class Cp:
    """控制面：管理员 RPC + 登录。"""

    def admin(self, method: str, params: dict[str, Any] | None = None, timeout: float = 60) -> Resp:
        return http(
            "POST",
            f"{CP_URL}/rpc",
            json_body={"method": method, "params": params or {}},
            token=ADMIN_TOKEN,
            timeout=timeout,
        )

    def must(self, method: str, params: dict[str, Any] | None = None, timeout: float = 60) -> Any:
        r = self.admin(method, params, timeout)
        assert r.ok, f"{method} 失败: {r.status} {r.body!r:.500}"
        return r.result

    def login_raw(self, username: str, password: str) -> Resp:
        return http("POST", f"{CP_URL}/auth/login", json_body={"username": username, "password": password})

    def login(self, username: str = USER, password: str = PASSWORD) -> Node:
        r = self.login_raw(username, password)
        assert r.status == 200, f"登录 {username} 失败: {r.status} {r.body!r:.300}"
        res = r.result or r.body
        return Node(str(res["node"]["url"]), str(res["node_token"]), res)

    def logout(self, node: Node) -> Resp:
        return http("POST", f"{CP_URL}/auth/logout", json_body={}, token=node.token)


class TmpAccount:
    """临时账号：建号、用初始密码登录、用完删号并清节点数据。只给清单里标 [临时号] 的用例用。"""

    def __init__(self, cp: Cp, node_id: str = "node_a") -> None:
        self.cp = cp
        self.username = acc_name("tmp").replace("-", "_")
        self.node_id = node_id
        created = cp.must(
            "admin_operator_create",
            {"username": self.username, "display_name": self.username, "node_id": node_id},
        )
        self.user_id = str(created["operator"]["id"])
        self.password = str(created["initial_password"])

    def login(self) -> Node:
        return self.cp.login(self.username, self.password)

    def delete(self) -> None:
        delete_operator(self.cp, self.username)


def delete_operator(cp: Cp, username: str) -> None:
    """删号并清它在节点上的数据。"""
    cp.admin(
        "admin_operator_node_data_cleanup",
        {"name": username, "scopes": ["runtime", "sessions", "workspaces", "isolation"]},
        timeout=120,
    )
    cp.admin("admin_operator_delete", {"name": username})


def target_sh(script: str, user: str = "sshtest") -> tuple[int, str]:
    """在 SSH 靶机上执行命令，独立核对远端文件系统。需要能 docker exec（测试机上跑）。"""
    p = subprocess.run(
        ["docker", "exec", "-u", user, SSHD_CONTAINER, "sh", "-c", script],
        capture_output=True,
        text=True,
    )
    return p.returncode, (p.stdout + p.stderr).strip()
