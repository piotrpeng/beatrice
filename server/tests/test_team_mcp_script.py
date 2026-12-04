"""第 7 项：awb-team-mcp.py（stdio MCP）对着一个假的节点回环跑。"""

from __future__ import annotations

import base64
import json
import os
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

SCRIPT = Path(__file__).resolve().parents[1] / "shared" / "awb_common" / "libexec" / "awb-team-mcp.py"
TOKEN = "trt_secret-token-value"


class FakeNode:
    """``/internal/team/tool`` 与 ``/internal/team/tools/list``：记下请求，按工具名回固定结果。"""

    def __init__(self) -> None:
        self.requests: list[tuple[str, dict]] = []
        node = self

        class H(BaseHTTPRequestHandler):
            def do_POST(self) -> None:  # noqa: N802
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                node.requests.append((self.path, body))
                status, payload = node.answer(self.path, body)
                data = json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *_: Any) -> None:
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}/internal/team"

    def answer(self, path: str, body: dict) -> tuple[int, dict]:
        if body.get("token") != TOKEN:
            return 403, {"error": "run token is not valid", "code": "team_run_token_invalid"}
        if path.endswith("/tools/list"):
            if body.get("category") == "chat":
                return 200, {"result": {"category": "chat", "tools": [{"name": "chat_thread"}]}}
            if body.get("category") == "attachment":
                return 200, {"result": {"category": "attachment", "tools": [{"name": "attachment_upload"}]}}
            if body.get("category") == "workflow":
                return 200, {"result": {"category": "workflow", "tools": [{"name": "issue_status_list"}]}}
            if body.get("category"):
                return 200, {"result": {"category": body["category"], "tools": [{"name": "issue_get"}]}}
            return 200, {"result": {"categories": [{"name": "issue", "tool_count": 3}]}}
        name, args = body["name"], body["args"]
        if name == "nope":
            return 404, {"error": "unknown tool: nope", "code": "UNKNOWN_TOOL", "data": {"available": ["issue_get"]}}
        if name == "issue_create" and "title" not in args:
            return 400, {"error": "invalid arguments", "code": "INVALID_ARGS", "data": {"schema": {"type": "object"}}}
        if name == "attachment_download":
            return 200, {"result": {"filename": "../evil/report.txt", "blob_id": "b1",
                                    "content_base64": base64.b64encode(b"file body").decode()}}
        if name == "repo_checkout":
            return 200, {"result": {"url": args["url"], "checkout": {"url": args["url"], "ref": args.get("ref", "")}}}
        return 200, {"result": {"echo": name, "args": args}}


def run_session(messages: list[dict], env: dict[str, str], cwd: Path) -> tuple[dict[Any, dict], str, str]:
    proc = subprocess.run([sys.executable, str(SCRIPT)], input="".join(json.dumps(m) + "\n" for m in messages),
                          capture_output=True, text=True, env={**os.environ, **env}, cwd=cwd, timeout=60)
    by_id = {}
    for line in proc.stdout.splitlines():
        msg = json.loads(line)
        by_id[msg.get("id")] = msg
    return by_id, proc.stdout, proc.stderr


def call(i: int, name: str, args: Any) -> dict:
    return {"jsonrpc": "2.0", "id": i, "method": "tools/call", "params": {"name": "call_tool",
                                                                          "arguments": {"name": name, "args": args}}}


def payload(msg: dict) -> dict:
    return json.loads(msg["result"]["content"][0]["text"])


def test_mcp_protocol_and_tool_forwarding(tmp_path: Path) -> None:
    node = FakeNode()
    (tmp_path / "shot.png").write_bytes(b"\x89PNG")
    messages = [
        {"jsonrpc": "2.0", "id": 1, "method": "initialize",
         "params": {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "t"}}},
        {"jsonrpc": "2.0", "method": "notifications/initialized"},
        {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
        {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "list_tools", "arguments": {}}},
        {"jsonrpc": "2.0", "id": 4, "method": "tools/call",
         "params": {"name": "list_tools", "arguments": {"category": "issue"}}},
        call(5, "issue_get", {"issue_id": "S-1"}),
        call(6, "issue_get", json.dumps({"issue_id": "S-2"})),  # 被客户端 stringify 的 args
        call(7, "issue_create", {}),
        call(8, "nope", None),
        call(9, "attachment_upload", {"path": "shot.png"}),
        call(10, "attachment_download", {"attachment_id": "a1", "output_dir": "dl"}),
        {"jsonrpc": "2.0", "id": 11, "method": "ping"},
        {"jsonrpc": "2.0", "id": 12, "method": "resources/list"},
        call(13, "employee_avatar", {"employee_id": "e1", "path": "shot.png"}),
        call(14, "skill_import", {"path": "shot.png", "on_conflict": "rename"}),
    ]
    out, stdout, stderr = run_session(messages, {"KWORK_TEAM_URL": node.url, "KWORK_TEAM_TOKEN": TOKEN}, tmp_path)
    init = out[1]["result"]
    assert init["protocolVersion"] == "2025-03-26" and init["serverInfo"]["name"] == "kwork_team"
    assert [t["name"] for t in out[2]["result"]["tools"]] == ["list_tools", "call_tool"]
    assert payload(out[3])["categories"] == [{"name": "issue", "tool_count": 3}]
    assert payload(out[4])["tools"] == [{"name": "issue_get"}] and "hint" in payload(out[4])
    assert payload(out[5]) == {"echo": "issue_get", "args": {"issue_id": "S-1"}}
    assert payload(out[6])["args"] == {"issue_id": "S-2"}
    err = payload(out[7])
    assert out[7]["result"]["isError"] and err["code"] == "INVALID_ARGS" and err["data"]["schema"]
    assert payload(out[8])["code"] == "UNKNOWN_TOOL" and payload(out[8])["data"]["available"] == ["issue_get"]
    upload_args = payload(out[9])["args"]
    assert "path" not in upload_args and upload_args["filename"] == "shot.png"
    assert base64.b64decode(upload_args["content_base64"]) == b"\x89PNG"
    saved = payload(out[10])
    assert "content_base64" not in saved and saved["path"] == str(tmp_path / "dl" / "report.txt")
    assert (tmp_path / "dl" / "report.txt").read_bytes() == b"file body"
    assert out[11]["result"] == {} and out[12]["error"]["code"] == -32601
    avatar_args = payload(out[13])["args"]  # 头像也由桥读文件，且不带文件名
    assert avatar_args == {"employee_id": "e1", "content_base64": base64.b64encode(b"\x89PNG").decode()}
    skill_args = payload(out[14])["args"]  # 本地 Skill 包同样由桥读成 content_base64
    assert skill_args == {"on_conflict": "rename", "filename": "shot.png",
                          "content_base64": base64.b64encode(b"\x89PNG").decode()}
    assert None not in out  # 通知不回
    assert TOKEN not in stdout and TOKEN not in stderr
    sent = [b for _, b in node.requests]
    assert all(b["token"] == TOKEN for b in sent)


def test_workflow_tool_list_includes_status_catalog_rules(tmp_path: Path) -> None:
    node = FakeNode()
    messages = [{"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                 "params": {"name": "list_tools", "arguments": {"category": "workflow"}}}]
    out, _, _ = run_session(messages, {"KWORK_TEAM_URL": node.url, "KWORK_TEAM_TOKEN": TOKEN}, tmp_path)
    result = payload(out[1])
    assert result["tools"] == [{"name": "issue_status_list"}]
    rules = result["rules"]["issue-status-catalog"]
    assert all(part in rules for part in ("owner or admin", "empty icon", "named workflows"))


def test_chat_tool_list_explains_quoted_images(tmp_path: Path) -> None:
    node = FakeNode()
    messages = [{"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                 "params": {"name": "list_tools", "arguments": {"category": "chat"}}}]
    out, _, _ = run_session(messages, {"KWORK_TEAM_URL": node.url, "KWORK_TEAM_TOKEN": TOKEN}, tmp_path)
    rules = payload(out[1])["rules"]["chat-attachments"]
    assert "[引用图片]" in rules and "attachment_download" in rules


def test_attachment_tool_list_explains_markdown_references(tmp_path: Path) -> None:
    node = FakeNode()
    messages = [{"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                 "params": {"name": "list_tools", "arguments": {"category": "attachment"}}}]
    out, _, _ = run_session(messages, {"KWORK_TEAM_URL": node.url, "KWORK_TEAM_TOKEN": TOKEN}, tmp_path)
    rules = payload(out[1])["rules"]["attachment-markdown"]
    assert "attachment_upload's markdown" in rules and "![label](attachment://<blob_id>)" in rules


def test_bad_token_and_missing_config(tmp_path: Path) -> None:
    node = FakeNode()
    out, stdout, _ = run_session([call(1, "issue_get", {})],
                                 {"KWORK_TEAM_URL": node.url, "KWORK_TEAM_TOKEN": "trt_wrong"}, tmp_path)
    assert payload(out[1])["code"] == "team_run_token_invalid" and "trt_wrong" not in stdout
    out, _, _ = run_session([call(1, "issue_get", {})], {"KWORK_TEAM_URL": "", "KWORK_TEAM_TOKEN": ""}, tmp_path)
    assert payload(out[1])["code"] == "UNAVAILABLE"


def test_repo_checkout_clones_into_working_directory(tmp_path: Path) -> None:
    """Solo 会话的 repo_checkout：控制面只回 checkout，clone 在脚本这边做（相对工作目录）。"""
    origin = tmp_path / "origin" / "app"
    origin.mkdir(parents=True)
    git = ["git", "-c", "user.name=t", "-c", "user.email=t@t"]
    subprocess.run([*git, "init", "-q", "-b", "main"], cwd=origin, check=True)
    (origin / "a.txt").write_text("one")
    subprocess.run([*git, "add", "."], cwd=origin, check=True)
    subprocess.run([*git, "commit", "-qm", "one"], cwd=origin, check=True)
    subprocess.run([*git, "tag", "v1"], cwd=origin, check=True)
    work = tmp_path / "work"
    work.mkdir()
    node = FakeNode()
    env = {"KWORK_TEAM_URL": node.url, "KWORK_TEAM_TOKEN": TOKEN}
    out, _, _ = run_session([call(1, "repo_checkout", {"url": str(origin), "ref": "v1"}),
                             call(2, "repo_checkout", {"url": str(origin), "dir": "again"}),
                             call(4, "repo_checkout", {"url": "-oops"}),
                             call(5, "repo_checkout", {"url": str(origin), "dir": "../escape"})], env, work)
    # 调用是并发处理的，已有同名 git 目录的那次要等前面 clone 完再发：fetch 后切 ref
    again, _, _ = run_session([call(3, "repo_checkout", {"url": str(origin), "ref": "v1"})], env, work)
    out[3] = again[3]
    first = payload(out[1])
    assert first.get("path") == str(work / "app") and "checkout" not in first, first
    assert (work / "app" / "a.txt").read_text() == "one"
    assert payload(out[2]).get("path") == str(work / "again"), payload(out[2])
    assert payload(out[3]).get("path") == str(work / "app"), payload(out[3])
    assert payload(out[4])["code"] == "INVALID_ARGS"
    assert payload(out[5])["path"] == str(work / "escape")  # dir 只取最后一段，出不了工作目录
    assert not (tmp_path / "escape").exists()


def test_solo_session_teaches_reference_links(tmp_path: Path) -> None:
    """W-1137：Solo 会话的 call_tool 描述教模型把任务 / 项目 / 目标写成引用链接；数字员工运行的描述里没有。"""
    def call_tool_desc(*flags: str) -> str:
        proc = subprocess.run([sys.executable, str(SCRIPT), *flags],
                              input=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}) + "\n",
                              capture_output=True, text=True, env={**os.environ, "HOME": str(tmp_path)}, timeout=60)
        tools = json.loads(proc.stdout.splitlines()[0])["result"]["tools"]
        return next(t["description"] for t in tools if t["name"] == "call_tool")

    solo = call_tool_desc("--session", "s1")
    assert all(f"mention://{k}/<{k} id>" in solo for k in ("issue", "project", "goal"))
    assert "do not write the title again" in solo
    assert "mention://" not in call_tool_desc()


class MultiSpaceNode(FakeNode):
    """Solo 用户在多个空间：附件上传不带 space 就不知道放哪个空间（SPACE_REQUIRED）。"""

    def answer(self, path: str, body: dict) -> tuple[int, dict]:
        if path.endswith("/tool") and body.get("name") == "attachment_upload":
            if not body["args"].get("space"):
                return 400, {"error": "space is required", "code": "SPACE_REQUIRED"}
            return 200, {"result": {"blob_id": "blob-1"}}
        return super().answer(path, body)


def test_body_images_upload_into_the_outer_space_or_fail_loudly(tmp_path: Path) -> None:
    """正文里的本地图跟外层工具同一个空间上传；传不上去就报错，不带着别人打不开的本地路径「成功」保存。"""
    node = MultiSpaceNode()
    (tmp_path / "out").mkdir()
    (tmp_path / "out" / "x.png").write_bytes(b"\x89PNG")
    env = {"KWORK_TEAM_URL": node.url, "KWORK_TEAM_TOKEN": TOKEN}
    out, _, _ = run_session([
        call(1, "issue_create", {"space": "A", "title": "t", "description": "看 ![图](out/x.png)"}),
        call(2, "issue_comment_add", {"issue_id": "S-1", "content": "![图](out/x.png)"}),
    ], env, tmp_path)
    created = payload(out[1])["args"]
    assert created["description"] == "看 ![图](attachment://blob-1)"
    uploads = [b["args"] for p, b in node.requests if b.get("name") == "attachment_upload"]
    # MCP tool calls can run concurrently, so the failed upload may arrive first.
    assert sorted(upload.get("space", "") for upload in uploads) == ["", "A"]
    failed = out[2]["result"]
    assert failed["isError"] and payload(out[2])["code"] == "SPACE_REQUIRED"
    assert not [b for _, b in node.requests if b.get("name") == "issue_comment_add"]
