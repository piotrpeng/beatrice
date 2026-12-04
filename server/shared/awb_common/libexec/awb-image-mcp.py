#!/usr/bin/env python3
"""kwork_image：Claude 会话的生图 stdio MCP server（只用标准库）。

以 operator 身份由引擎拉起，用 ``--session <Server 会话号>`` 起。地址和令牌每次调用从节点写的
``<operator 根>/state/image/access.json``（``{url, token}``）读，请求经节点回环
``/internal/image/generate`` 用 Codex 订阅出图，ChatGPT token 不经过这里。

读参考图、写结果图都在这里做（相对路径按工作目录算），结果图落在工作目录的
``generated-images/``。结果文本第一行是 JSON，``paths`` 是绝对路径：桌面按它取原图显示
在消息流里；同时返回 image 块给模型看。

数字员工没有桌面这条链路：运行时带 ``$KWORK_TEAM_URL`` / ``$KWORK_TEAM_TOKEN``，
出图后这里直接传成团队附件。对话里自动挂到这轮回复上，任务里用返回的 ``blob_id``。

Codex 有自带的生图工具，不挂这个 server。
"""

from __future__ import annotations

import base64
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid

SERVER_NAME = "kwork_image"
SERVER_VERSION = "1.0.0"
DEFAULT_PROTOCOL = "2025-06-18"
#: 要比节点那边的 240 秒长，节点超时的报错才传得回来。
TIMEOUT_SEC = 270
MAX_FILE_BYTES = 20 * 1024 * 1024
OUTPUT_DIR = "generated-images"
SIGNATURES = (
    (b"\x89PNG\r\n\x1a\n", "image/png", "png"),
    (b"\xff\xd8\xff", "image/jpeg", "jpg"),
    (b"GIF8", "image/gif", "gif"),
)

TEAM_NOTE = ("Uploaded as a team attachment. In a chat it is attached to your reply automatically, so do not upload "
             "it again. On an issue, pass blob_id in attachment_ids of issue_comment_add. If upload_failed is set, "
             "call attachment_upload {path} yourself: a path in your text does not reach the reader.")

_COMMON = {
    "prompt": {"type": "string", "description": "What to draw, or how to change the reference images."},
    "size": {"type": "string", "description": "Optional WIDTHxHEIGHT, e.g. 1536x1024. The returned size can differ."},
    "quality": {"type": "string", "enum": ["low", "medium", "high"], "description": "Optional; omit for the default."},
}
TOOLS = [
    {
        "name": "image_generate",
        "description": "Generate an image from a text prompt with gpt-image-2. Saves it under "
                       f"{OUTPUT_DIR}/ in the working directory and shows it in the conversation.",
        "inputSchema": {"type": "object", "properties": _COMMON, "required": ["prompt"],
                        "additionalProperties": False},
    },
    {
        "name": "image_edit",
        "description": "Edit or combine existing images with gpt-image-2. Saves the result under "
                       f"{OUTPUT_DIR}/ in the working directory and shows it in the conversation.",
        "inputSchema": {
            "type": "object",
            "properties": {
                **_COMMON,
                "image_paths": {"type": "array", "items": {"type": "string"}, "minItems": 1,
                                "description": "Reference images (png, jpeg, gif or webp), relative to the "
                                               "working directory or absolute."},
            },
            "required": ["prompt", "image_paths"],
            "additionalProperties": False,
        },
    },
]

_out_lock = threading.Lock()
_calls: list[threading.Thread] = []


class ToolError(Exception):
    def __init__(self, message: str, code: str = "ERROR") -> None:
        super().__init__(message)
        self.code = code


def log(message: str) -> None:
    print(f"[{SERVER_NAME}] {message}", file=sys.stderr, flush=True)


def send(message: dict) -> None:
    line = json.dumps(message, ensure_ascii=False, separators=(",", ":"))
    with _out_lock:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


def session_id() -> str:
    if "--session" not in sys.argv[:-1]:
        raise ToolError("--session is required", "UNAVAILABLE")
    return sys.argv[sys.argv.index("--session") + 1]


def access() -> tuple[str, str]:
    if team := os.environ.get("KWORK_TEAM_URL"):
        return team.rstrip("/") + "/image", os.environ.get("KWORK_TEAM_TOKEN", "")
    home = os.environ.get("HOME") or os.path.expanduser("~")
    path = os.path.join(os.path.dirname(os.path.abspath(home)), "state", "image", "access.json")
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        raise ToolError("image tools are not configured for this session", "UNAVAILABLE") from None
    return str(data.get("url") or ""), str(data.get("token") or "")


def sniff(data: bytes) -> tuple[str, str] | None:
    for signature, mime, extension in SIGNATURES:
        if data.startswith(signature):
            return mime, extension
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp", "webp"
    return None


def reference_image(path: str) -> str:
    if not isinstance(path, str) or not path.strip():
        raise ToolError("image_paths must be file paths", "INVALID_ARGS")
    try:
        with open(path, "rb") as fh:
            data = fh.read(MAX_FILE_BYTES + 1)
    except OSError as error:
        raise ToolError(f"cannot read {path}: {error.strerror}", "INVALID_ARGS") from None
    if len(data) > MAX_FILE_BYTES:
        raise ToolError(f"{path} is larger than {MAX_FILE_BYTES // (1024 * 1024)} MB", "INVALID_ARGS")
    kind = sniff(data)
    if kind is None:
        raise ToolError(f"{path} is not a png, jpeg, gif or webp image", "INVALID_ARGS")
    return f"data:{kind[0]};base64,{base64.b64encode(data).decode('ascii')}"


def post(body: dict) -> dict:
    base, token = access()
    if not base or not token:
        raise ToolError("image tools are not configured for this session", "UNAVAILABLE")
    request = urllib.request.Request(
        f"{base.rstrip('/')}/generate", data=json.dumps({**body, "token": token}).encode("utf-8"),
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
        raise ToolError(str(payload.get("error") or f"HTTP {error.code}"), str(payload.get("code") or "ERROR")) from None
    except (urllib.error.URLError, OSError) as error:
        raise ToolError(f"cannot reach Kwork: {getattr(error, 'reason', error)}", "UNAVAILABLE") from None
    result = payload.get("result") if isinstance(payload, dict) else None
    if not isinstance(result, dict):
        raise ToolError("bad response from Kwork")
    return result


def team_upload(path: str, encoded: str, mime: str) -> dict:
    """传成团队附件。图已经落盘了，失败不让这次调用失败，告诉模型怎么补。"""
    base = os.environ.get("KWORK_TEAM_URL", "").rstrip("/")
    body = {"name": "attachment_upload", "token": os.environ.get("KWORK_TEAM_TOKEN", ""),
            "args": {"content_base64": encoded, "filename": os.path.basename(path), "content_type": mime}}
    request = urllib.request.Request(f"{base}/tool", data=json.dumps(body).encode("utf-8"),
                                     headers={"Content-Type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT_SEC) as response:
            blob_id = (json.loads(response.read().decode("utf-8") or "{}").get("result") or {}).get("blob_id")
    except (urllib.error.URLError, OSError, ValueError) as error:
        log(f"team upload failed: {type(error).__name__}")
        blob_id = None
    return {"path": path, "blob_id": blob_id} if blob_id else {"path": path, "upload_failed": True}


def save(images: list[str]) -> list[dict]:
    os.makedirs(OUTPUT_DIR, exist_ok=True)
    content: list[dict] = []
    paths: list[str] = []
    uploads: list[dict] = []
    team = bool(os.environ.get("KWORK_TEAM_URL"))
    for encoded in images:
        data = base64.b64decode(encoded)
        kind = sniff(data)
        if kind is None:
            raise ToolError("the image service returned bytes that are not an image")
        name = f"{time.strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:8]}.{kind[1]}"
        path = os.path.abspath(os.path.join(OUTPUT_DIR, name))
        with open(path, "xb") as fh:
            fh.write(data)
        paths.append(path)
        content.append({"type": "image", "data": encoded, "mimeType": kind[0]})
        if team:
            uploads.append(team_upload(path, encoded, kind[0]))
    result: dict = {"ok": True, "paths": paths}
    if team:
        result["attachments"] = uploads
        result["note"] = TEAM_NOTE
    return [{"type": "text", "text": json.dumps(result)}, *content]


def run(name: str, arguments: dict) -> list[dict]:
    body = {"session_id": session_id(), "prompt": arguments.get("prompt"),
            "size": arguments.get("size"), "quality": arguments.get("quality")}
    if name == "image_edit":
        paths = arguments.get("image_paths")
        if not isinstance(paths, list) or not paths:
            raise ToolError("image_paths required", "INVALID_ARGS")
        body["images"] = [reference_image(path) for path in paths]
    return save(post(body)["images"])


def handle_call(msg_id, params: dict) -> None:
    name = params.get("name")
    if name not in ("image_generate", "image_edit"):
        send({"jsonrpc": "2.0", "id": msg_id, "error": {"code": -32602, "message": f"unknown tool: {name}"}})
        return
    try:
        result = {"content": run(name, params.get("arguments") or {})}
    except ToolError as error:
        result = {"content": [{"type": "text", "text": json.dumps(
            {"ok": False, "code": error.code, "error": str(error)}, ensure_ascii=False)}], "isError": True}
    except Exception as error:  # noqa: BLE001 - 一次调用出错不能拖垮整个 server
        log(f"tool call failed: {type(error).__name__}")
        result = {"content": [{"type": "text", "text": json.dumps(
            {"ok": False, "code": "INTERNAL", "error": str(error)}, ensure_ascii=False)}], "isError": True}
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
