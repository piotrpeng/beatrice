#!/usr/bin/env python3
"""kwork_team：数字员工回写任务的 stdio MCP server（只用标准库）。

在数字员工的沙箱里由引擎拉起（Claude Code / Codex 都原生支持 MCP），只暴露两个入口工具：

- ``list_tools({category?})``：不给类别返回各类别和工具数；给了返回该类工具的 name / description / input_schema
- ``call_tool({name, args})``：调用具体工具，结果是 JSON 文本；出错时带 code / message / data
  （INVALID_ARGS 带 schema、UNKNOWN_TOOL 带 available），模型据此自己改参数重试

请求经节点回环 ``$KWORK_TEAM_URL/{tool,tools/list}`` 转发到控制面，身份由控制面按
``$KWORK_TEAM_TOKEN``（这次运行的短期令牌）认定。令牌不写进任何输出；日志只写 stderr。

Solo 会话（用户本人的 AI）用 ``--session <会话 id>`` 起：地址和令牌每次调用从节点写的状态文件
``<operator 根>/state/team/solo/<会话 id>.json``（``{url, token}``）读，令牌轮换、吊销都不用重起引擎；
可用的工具由控制面按令牌身份决定，工具多带一个 ``space`` 参数。

``attachment_upload`` / ``employee_avatar`` / ``skill_import`` 的 ``path``、``project_file_upload`` 的 ``local_path`` 与
``attachment_download`` / ``project_file_download`` 的落盘在这里做（相对工作目录），
免得文件内容经模型上下文来回搬。Solo 会话的 ``repo_checkout`` 也在这里做：控制面只认出已登记的仓库并回 ``checkout``，
``git clone`` 在会话工作目录里跑（awb:// 与 ssh:// 项目的 agent 都在节点工作区里，凭据用引擎进程自己的环境）。
"""

from __future__ import annotations

import base64
import json
import os
import re
import subprocess
import sys
import threading
import urllib.error
import urllib.request

DESKTOP_HOST = "--desktop-host" in sys.argv[1:]
SERVER_NAME = "kwork_host" if DESKTOP_HOST else "kwork_team"
SERVER_VERSION = "1.0.0"
DEFAULT_PROTOCOL = "2025-06-18"
TIMEOUT_SEC = 590 if DESKTOP_HOST else 120
GIT_TIMEOUT_SEC = 600
MAX_FILE_BYTES = 20 * 1024 * 1024
CATEGORIES = ["issue", "view", "comment", "project", "workflow", "label", "property", "space", "employee", "skill",
              "squad", "autopilot", "wakeup", "attachment", "chat", "repo", "goal", "template", "mcp", "user"]

LIST_TOOLS_DESC = (
    "Discover Kwork team tools (issues, comments, projects, workflows, labels, properties, team space, digital employees, "
    "attachments, repositories, team templates ...). Without category: every category with its tool count. With category: that "
    "category's tools with name, description and input_schema. Then run one with call_tool({name, args})."
)
CALL_TOOL_DESC = (
    "Run one Kwork team tool by name (get names from list_tools). Your identity comes from this run or session, "
    "never from args. Errors return {ok:false, code, error, data}: INVALID_ARGS carries the tool's schema, UNKNOWN_TOOL carries "
    "the available names, REPLY_PARENT_REQUIRED tells you which comment to reply under; fix the arguments and retry."
)
# Solo 会话：回复里提到的任务 / 项目 / 目标写成引用链接，桌面渲染成可点的卡片（数字员工照 Multica 只在任务运行的提示词里学这个写法）
SOLO = "--session" in sys.argv[:-1]
if SOLO:
    CALL_TOOL_DESC += (
        " When your reply to the user names a team issue, project or goal, write it as a link so it shows as a clickable "
        "card: [DEMO-5](mention://issue/<issue id>), [Project name](mention://project/<project id>) or "
        "[Goal title](mention://goal/<goal id>), using the id from tool results. The card already shows the identifier "
        "and title, so do not write the title again next to the link. These links notify nobody."
    )

else:
    LIST_TOOLS_DESC += (
        ' A project-bound run can access its assigned project. In a team conversation, category "chat" includes chat_wakeup_create and related tools. '
        "Use them to return to the same conversation after a deadline, an observed condition, or a check."
    )

TOOLS = [
    {
        "name": "list_tools",
        "description": LIST_TOOLS_DESC,
        "inputSchema": {
            "type": "object",
            "properties": {"category": {"type": "string", "enum": CATEGORIES,
                                        "description": "Tool category; omit for the overview"}},
            "additionalProperties": False,
        },
    },
    {
        "name": "call_tool",
        "description": CALL_TOOL_DESC,
        "inputSchema": {
            "type": "object",
            "properties": {
                "name": {"type": "string", "description": "Tool name from list_tools, e.g. issue_get"},
                "args": {"type": "object", "description": "Tool arguments as a JSON object (not a string); "
                                                          "pass {} to get the schema back if unsure"},
            },
            "required": ["name"],
            "additionalProperties": False,
        },
    },
]

_out_lock = threading.Lock()
_calls: list[threading.Thread] = []


def log(message: str) -> None:
    print(f"[{SERVER_NAME}] {message}", file=sys.stderr, flush=True)


def send(message: dict) -> None:
    line = json.dumps(message, ensure_ascii=False, separators=(",", ":"))
    with _out_lock:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


class ToolError(Exception):
    def __init__(self, message: str, code: str, data=None) -> None:
        super().__init__(message)
        self.code = code
        self.data = data


def session_credentials() -> tuple[str, str]:
    """``--session <id>``：从状态文件读节点回环地址和会话令牌；没有文件 = 这个会话没开团队工具。"""
    if not SOLO:
        return os.environ.get("KWORK_TEAM_URL", ""), os.environ.get("KWORK_TEAM_TOKEN", "")
    session_id = sys.argv[sys.argv.index("--session") + 1]
    home = os.environ.get("HOME") or os.path.expanduser("~")
    path = os.path.join(os.path.dirname(os.path.abspath(home)), "state", "team", "solo", f"{session_id}.json")
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return "", ""
    return str(data.get("url") or ""), str(data.get("token") or "")


def post(path: str, body: dict):
    base, token = session_credentials()
    base = base.rstrip("/")
    if not base or not token:
        raise ToolError("team tools are not configured for this session", "UNAVAILABLE")
    request = urllib.request.Request(
        f"{base}/{path}", data=json.dumps({**body, "token": token}).encode("utf-8"),
        headers={"Content-Type": "application/json"}, method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT_SEC) as response:
            payload = json.loads(response.read().decode("utf-8") or "{}")
    except urllib.error.HTTPError as error:
        try:
            payload = json.loads(error.read().decode("utf-8") or "{}")
        except ValueError:
            payload = {}
        detail = payload.get("detail") if isinstance(payload.get("detail"), dict) else payload
        raise ToolError(str(detail.get("error") or f"HTTP {error.code}"), str(detail.get("code") or "ERROR"),
                        detail.get("data")) from None
    except TimeoutError:
        raise ToolError(f"no answer from Kwork within {TIMEOUT_SEC}s", "TIMEOUT") from None
    except (urllib.error.URLError, OSError) as error:
        reason = getattr(error, "reason", error)
        if "timed out" in str(reason):
            raise ToolError(f"no answer from Kwork within {TIMEOUT_SEC}s", "TIMEOUT") from None
        raise ToolError(f"cannot reach Kwork: {reason}", "UNAVAILABLE") from None
    if not isinstance(payload, dict) or "result" not in payload:
        raise ToolError(str(payload.get("error") if isinstance(payload, dict) else "bad response"),
                        str(payload.get("code") if isinstance(payload, dict) else "ERROR"),
                        payload.get("data") if isinstance(payload, dict) else None)
    return payload["result"]


def prepare_upload(args: dict) -> dict:
    path = args.get("path")
    if not path:
        return args
    full = os.path.abspath(path)
    try:
        size = os.path.getsize(full)
        if size > MAX_FILE_BYTES:
            raise ToolError(f"file is larger than {MAX_FILE_BYTES // (1024 * 1024)} MiB", "TOO_LARGE")
        with open(full, "rb") as fh:
            data = fh.read()
    except OSError as error:
        raise ToolError(f"cannot read {path}: {error.strerror or error}", "INVALID_ARGS") from None
    out = {k: v for k, v in args.items() if k != "path"}
    out["content_base64"] = base64.b64encode(data).decode("ascii")
    out.setdefault("filename", os.path.basename(full))
    return out


#: 正文里的本地图（``![名](相对路径)``）：工作目录里能读到的先传成附件，换成 ``attachment://``；其余原样
#: 按工具名取要处理的正文字段
BODY_FIELDS = {"issue_comment_add": "content", "issue_create": "description", "issue_update": "description"}
LOCAL_IMAGE = re.compile(r"!\[([^\]\n]*)\]\(([^)\s]+)\)")
SCHEME = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:")
IMAGE_TYPES = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp"}


def inline_local_images(text: str, space: str | None = None) -> str:
    """``space``：外层工具调用指定的团队空间。Solo 用户在多个空间里时，附件必须传到同一个空间，
    否则上传因为不知道放哪个空间而失败。能读到的本地图上传失败直接报错，不留下别人打不开的本地路径。"""
    def swap(match) -> str:
        alt, src = match.group(1), match.group(2)
        ctype = IMAGE_TYPES.get(os.path.splitext(src)[1].lower())
        if SCHEME.match(src) or ctype is None:
            return match.group(0)
        try:
            with open(os.path.abspath(src), "rb") as fh:
                data = fh.read(MAX_FILE_BYTES + 1)
        except OSError:
            return match.group(0)
        if len(data) > MAX_FILE_BYTES:
            return match.group(0)
        name = os.path.basename(src)
        upload = {"filename": name, "content_base64": base64.b64encode(data).decode("ascii"), "content_type": ctype}
        if space:
            upload["space"] = space
        try:
            blob = post("tool", {"name": "attachment_upload", "args": upload})
        except ToolError as error:
            raise ToolError(f"uploading local image {src} failed: {error}", getattr(error, "code", "UPLOAD_FAILED")) from error
        if not blob.get("blob_id"):
            raise ToolError(f"uploading local image {src} returned no attachment id", "UPLOAD_FAILED")
        return f"![{alt}](attachment://{blob['blob_id']})"

    return LOCAL_IMAGE.sub(swap, text)


def save_download(args: dict, result):
    if not isinstance(result, dict) or "content_base64" not in result:
        return result
    directory = os.path.abspath(args.get("output_dir") or ".")
    name = os.path.basename(str(result.get("filename") or "")) or str(result.get("blob_id") or "attachment")
    target = os.path.join(directory, name)
    try:
        os.makedirs(directory, exist_ok=True)
        with open(target, "wb") as fh:
            fh.write(base64.b64decode(result["content_base64"]))
    except OSError as error:
        raise ToolError(f"cannot save to {target}: {error.strerror or error}", "INVALID_ARGS") from None
    return {**{k: v for k, v in result.items() if k != "content_base64"}, "path": target}


def git(*argv: str, cwd: str | None = None) -> None:
    try:
        done = subprocess.run(["git", *argv], cwd=cwd, capture_output=True, text=True, timeout=GIT_TIMEOUT_SEC,
                              env={**os.environ, "GIT_TERMINAL_PROMPT": "0"})
    except (OSError, subprocess.TimeoutExpired) as error:
        raise ToolError(f"git {argv[0]} failed: {error}", "INTERNAL") from None
    if done.returncode:
        raise ToolError(f"git {argv[0]} failed: {(done.stderr or done.stdout).strip()[-500:]}", "INTERNAL")


def run_checkout(args: dict, result):
    """``repo_checkout`` 的 Solo 一支：在工作目录里 clone（已有同名 git 目录就 fetch），再切到 ref。"""
    spec = result.get("checkout") if isinstance(result, dict) else None
    if not spec:
        return result
    url, ref = str(spec["url"]), str(spec.get("ref") or "")
    if url.startswith("-") or ref.startswith("-"):
        raise ToolError("invalid repository url or ref", "INVALID_ARGS")
    name = os.path.basename(str(args.get("dir") or "").rstrip("/")) or os.path.basename(url.rstrip("/")).removesuffix(".git")
    if not name or name in (".", ".."):
        raise ToolError("cannot derive a directory name; pass dir", "INVALID_ARGS")
    target = os.path.abspath(name)
    if os.path.isdir(os.path.join(target, ".git")):
        git("fetch", "--all", "--prune", cwd=target)
    elif os.path.exists(target) and os.listdir(target):
        raise ToolError(f"{target} exists and is not a git checkout; pass another dir", "INVALID_ARGS")
    else:
        git("clone", "--", url, target)
    if ref:
        git("checkout", ref, "--", cwd=target)
    return {**{k: v for k, v in result.items() if k != "checkout"}, "path": target}


def text_result(value, is_error: bool = False) -> dict:
    result = {"content": [{"type": "text", "text": json.dumps(value, ensure_ascii=False)}]}
    if is_error:
        result["isError"] = True
    return result


def list_tools(arguments: dict) -> dict:
    category = arguments.get("category")
    result = post("tools/list", {"category": category} if category else {})
    if category:
        names = {tool.get("name") for tool in result.get("tools", [])}
        if "node_usage_get" in names:
            result["rules"] = {"node-usage": "Human node leaders only, checked on every call. Read-only current budget windows or this node's historical usage. Windows follow the administrator schedule (normally 5h, final daily window 4h); the history date filter does not change current budgets. History includes daily token totals by engine and model. Token totals include cache read/write and are not a bill. Never expose conversations, reset budgets, or assume employee ownership grants leader access."}
        if "chat_thread" in names:
            result.setdefault("rules", {})["chat-attachments"] = (
                "Use a chat message's attachments list to find images and call attachment_download to read them. "
                "For imported chat-app messages, recent group attachments come first and are marked with their blob IDs. "
                "Then come the quoted images, in [引用图片] marker order, followed by the current message's attachments."
            )
        if "attachment_upload" in names:
            result.setdefault("rules", {})["attachment-markdown"] = (
                "Paste attachment_upload's markdown into the task description. "
                "Bind a newly uploaded file with its blob_id in attachment_ids of the same write, "
                "unless you attached it directly to that task during upload. "
                "For an existing attachment, use its blob_id in attachment:// URLs. "
                "Use ![label](attachment://<blob_id>) for images and [label](attachment://<blob_id>) for other files."
                " Task description saves reject unavailable attachments and image syntax on non-images."
            )
        if "issue_status_list" in names:
            result.setdefault("rules", {})["issue-status-catalog"] = (
                "Use issue_status_list and issue_status_get to read the team space's catalog. "
                "Creation, updates, and archiving require the same owner or admin role as Team settings. "
                "Use a status key or ID when names are ambiguous, and pass an empty icon to restore its category default. "
                "Before archiving a custom status, move any issues off it and remove it from named workflows. "
                "Use issue_status to move an issue to a different status."
            )
        return {"ok": True, **result, "hint": "Run one with call_tool({name, args})"}
    return {"ok": True, **result, "hint": "Use list_tools({category}) to see a category's tools"}


def call_tool(arguments: dict):
    name = str(arguments.get("name") or "")
    args = arguments.get("args")
    if isinstance(args, str):  # 个别 MCP 客户端会把对象 stringify
        try:
            args = json.loads(args)
        except ValueError:
            raise ToolError("args must be a JSON object", "INVALID_ARGS") from None
    if args is None:
        args = {}
    if not isinstance(args, dict):
        raise ToolError("args must be a JSON object", "INVALID_ARGS")
    if name == "project_file_upload" and args.get("local_path"):
        local = prepare_upload({"path": args["local_path"]})
        args = {**{k: v for k, v in args.items() if k != "local_path"}, "content_base64": local["content_base64"]}
    if name in ("attachment_upload", "employee_avatar", "skill_import"):
        args = prepare_upload(args)
        if name == "employee_avatar":
            args.pop("filename", None)  # 头像不收文件名
    body_field = BODY_FIELDS.get(name)
    if body_field and isinstance(args.get(body_field), str):
        args = {**args, body_field: inline_local_images(args[body_field], args.get("space"))}
    result = post("tool", {"name": name, "args": args})
    if name in ("attachment_download", "project_file_download"):
        result = save_download(args, result)
    elif name == "repo_checkout":
        result = run_checkout(args, result)
    return result


def handle_call(msg_id, params: dict) -> None:
    name = params.get("name")
    arguments = params.get("arguments") or {}
    try:
        if name == "list_tools":
            result = text_result(list_tools(arguments))
        elif name == "call_tool":
            result = text_result(call_tool(arguments))
        else:
            send({"jsonrpc": "2.0", "id": msg_id, "error": {"code": -32602, "message": f"unknown tool: {name}"}})
            return
    except ToolError as error:
        body = {"ok": False, "code": error.code, "error": str(error)}
        if error.data is not None:
            body["data"] = error.data
        result = text_result(body, is_error=True)
    except Exception as error:  # noqa: BLE001 - 一次调用出错不能拖垮整个 server
        log(f"tool call failed: {type(error).__name__}")
        result = text_result({"ok": False, "code": "INTERNAL", "error": str(error)}, is_error=True)
    send({"jsonrpc": "2.0", "id": msg_id, "result": result})


def handle_host(msg_id, method: str, params: dict) -> None:
    try:
        result = post("desktop-host", {"method": method, "params": params})
    except ToolError as error:
        if method == "tools/list":
            send({"jsonrpc": "2.0", "id": msg_id, "error": {"code": -32000, "message": str(error)}})
            return
        result = text_result({"code": error.code, "error": str(error)}, is_error=True)
    send({"jsonrpc": "2.0", "id": msg_id, "result": result})


def handle(message: dict) -> None:
    method = message.get("method")
    msg_id = message.get("id")
    params = message.get("params") or {}
    if msg_id is None:  # 通知（notifications/initialized、cancelled ……）不回
        return
    if method == "initialize":
        send({"jsonrpc": "2.0", "id": msg_id, "result": {
            "protocolVersion": params.get("protocolVersion") or DEFAULT_PROTOCOL,
            "capabilities": {"tools": {}},
            "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
        }})
    elif method == "ping":
        send({"jsonrpc": "2.0", "id": msg_id, "result": {}})
    elif DESKTOP_HOST and method in ("tools/list", "tools/call"):
        worker = threading.Thread(target=handle_host, args=(msg_id, method, params), daemon=True)
        _calls.append(worker)
        worker.start()
    elif method == "tools/list":
        send({"jsonrpc": "2.0", "id": msg_id, "result": {"tools": TOOLS}})
    elif method == "tools/call":
        worker = threading.Thread(target=handle_call, args=(msg_id, params), daemon=True)
        _calls.append(worker)
        worker.start()
    else:
        send({"jsonrpc": "2.0", "id": msg_id, "error": {"code": -32601, "message": f"method not found: {method}"}})


def main() -> None:
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            message = json.loads(line)
        except ValueError:
            send({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "parse error"}})
            continue
        if isinstance(message, dict):
            handle(message)
    for worker in _calls:  # stdin 关了也把在途的调用答完
        worker.join(TIMEOUT_SEC + 5)


if __name__ == "__main__":
    main()
