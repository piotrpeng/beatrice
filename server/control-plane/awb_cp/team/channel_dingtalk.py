"""钉钉渠道适配器（ADR-0043），照 Multica ``server/internal/integrations/dingtalk`` 逐个文件搬。

企业内部应用机器人，Stream 模式：控制面拿 AppKey / AppSecret 换一个连接地址，主动连钉钉的 WebSocket 收机器人消息、
回 ack（``ws_endpoint`` / ``ws_frame`` / ``ws_connector``）；消息按会话排队处理，读循环不被拖住（``dispatch``）。
入站翻译照 ``inbound`` / ``inbound_card``：文字、图片、富文本、引用（含引用卡片），群里按机器人在群里的名字精确去掉
@（``bot_identity``）。图片在身份、成员、调用权限都过了之后才下载，只认公网地址（``media``）。回复是 Markdown，按字节预算
切分、代码块切开会补齐，群里先引用提问原话（``outbound_send`` / ``markdown``）。收到消息贴「收到」表情，跑完撤掉，
回复发完贴「Done」（``ack`` / ``emotion``）。记下机器人所在的群（``groupPresenceObserver``）。连接时当场换一次令牌校验凭证
（``byo_install``）。

和 Multica 的差别：单进程，不要跨副本租约；机器人编码和 Multica 一样就是 AppKey；回执挂在投递记录上（一条消息一轮运行），
不用 Multica 按批次的回执台账；处理超时（Multica 120 秒取消）不做，Python 线程取消不了。
"""

from __future__ import annotations

import http.client
import ipaddress
import json
import logging
import queue
import re
import socket
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Any, Callable

from sqlalchemy import select
from sqlalchemy.orm import Session
from websockets.exceptions import ConnectionClosed
from websockets.sync.client import connect as ws_connect

from awb_common import json_codec
from awb_cp.team import channel_engine as ce
from awb_cp.team import models as tm
from awb_cp.team.core import iso

log = logging.getLogger("awb.team.channel.dingtalk")

TYPE = "dingtalk"
API_BASE = "https://api.dingtalk.com"
HTTP_TIMEOUT_SEC = 10.0

# ---------------------------------------------------------------------------
# 开放平台调用（client.go / token.go）
# ---------------------------------------------------------------------------


class Unauthorized(RuntimeError):
    pass


class ApiError(RuntimeError):
    def __init__(self, path: str, status: int, code: str, message: str) -> None:
        super().__init__(f"dingtalk: {path}: code={code!r} message={message!r}" if message
                         else f"dingtalk: {path}: http {status}")
        self.path, self.status, self.code, self.message = path, status, code, message


#: 一条收到的消息最多处理多久（Multica dispatchJobTimeout）：超时后它还在等的网络调用报 TimeoutError，队列接着处理下一条
JOB_TIMEOUT_SEC = 120.0
_JOB = threading.local()


def _budget(timeout: float) -> float:
    """在处理收到的消息时，网络调用的超时不超过这条消息剩下的时间；时间用完抛 TimeoutError。"""
    deadline = getattr(_JOB, "deadline", None)
    if deadline is None:
        return timeout
    left = deadline - time.monotonic()
    if left <= 0:
        raise TimeoutError(f"dingtalk: inbound message processing exceeded {JOB_TIMEOUT_SEC:g}s")
    return min(timeout, left)


def _http_json(url: str, body: dict[str, Any], headers: dict[str, str]) -> tuple[int, dict[str, Any]]:
    req = urllib.request.Request(url, data=json_codec.dump_bytes(body), method="POST",
                                 headers={"Content-Type": "application/json", "Accept": "application/json", **headers})
    try:
        with urllib.request.urlopen(req, timeout=_budget(HTTP_TIMEOUT_SEC)) as resp:
            status, raw = resp.status, resp.read(1 << 20)
    except urllib.error.HTTPError as error:
        status, raw = error.code, error.read(1 << 20)
    try:
        data = json_codec.loads(raw) if raw else {}
    except ValueError:
        data = {}
    return status, data if isinstance(data, dict) else {}


#: 测试里换掉
http_json: Callable[[str, dict[str, Any], dict[str, str]], tuple[int, dict[str, Any]]] = _http_json


def _check(path: str, status: int, data: dict[str, Any]) -> dict[str, Any]:
    if status == 401:
        raise Unauthorized(f"dingtalk: {path}: unauthorized (access token expired or invalid)")
    if not 200 <= status < 300:
        raise ApiError(path, status, str(data.get("code") or ""), str(data.get("message") or ""))
    return data


def fetch_access_token(app_key: str, app_secret: str) -> tuple[str, int]:
    path = "/v1.0/oauth2/accessToken"
    status, data = http_json(API_BASE + path, {"appKey": app_key, "appSecret": app_secret}, {})
    if not 200 <= status < 300:
        if data.get("message"):
            raise RuntimeError(f"dingtalk: access token: code={data.get('code')!r} message={data.get('message')!r}")
        raise RuntimeError(f"dingtalk: access token: http {status}")
    token = str(data.get("accessToken") or "")
    if not token:
        raise RuntimeError("dingtalk: access token response missing accessToken")
    return token, int(data.get("expireIn") or 0)


#: 令牌提前这么久换新
TOKEN_SAFETY_MARGIN_SEC = 5 * 60
_tokens: dict[str, tuple[str, float]] = {}
_token_locks: dict[str, threading.Lock] = {}
_tokens_lock = threading.Lock()


def access_token(app_key: str, app_secret: str) -> str:
    """按 AppKey 缓存的 accessToken，同一个 AppKey 同时只换一次（Multica singleflight）。"""
    with _tokens_lock:
        lock = _token_locks.setdefault(app_key, threading.Lock())
    with lock:
        cached = _tokens.get(app_key)
        if cached and cached[1] > time.time():
            return cached[0]
        token, expire_in = fetch_access_token(app_key, app_secret)
        ttl = max(expire_in, TOKEN_SAFETY_MARGIN_SEC * 2)
        _tokens[app_key] = (token, time.time() + ttl - TOKEN_SAFETY_MARGIN_SEC)
        return token


def _invalidate(app_key: str) -> None:
    with _tokens_lock:
        _tokens.pop(app_key, None)


def api(app_key: str, app_secret: str, path: str, body: dict[str, Any]) -> dict[str, Any]:
    """带 accessToken 调一次开放平台接口；令牌失效时换新重试一次。"""
    for attempt in (0, 1):
        token = access_token(app_key, app_secret)
        try:
            return _check(path, *http_json(API_BASE + path, body, {"x-acs-dingtalk-access-token": token}))
        except Unauthorized:
            _invalidate(app_key)
            if attempt:
                raise
    raise AssertionError("unreachable")


def validate_credentials(values: dict[str, str]) -> None:
    """连接时当场换一次令牌：换得到才说明这组 AppKey / AppSecret 是真的（Multica RegisterBYO）。"""
    try:
        fetch_access_token(values["app_key"], values["app_secret"])
    except Exception as error:  # noqa: BLE001 - 换不到都是凭证不对（Multica ErrCredentialValidation → 400）
        raise ValueError(f"dingtalk: could not validate credentials: {error}") from error


# ---------------------------------------------------------------------------
# Stream 连接（ws_endpoint.go / ws_frame.go / ws_connector.go）
# ---------------------------------------------------------------------------

BOT_TOPIC = "/v1.0/im/bot/messages/get"
STREAM_PING_INTERVAL_SEC = 30.0
STREAM_PING_TIMEOUT_SEC = 60.0
STREAM_WRITE_TIMEOUT_SEC = 10.0


def open_stream(app_key: str, app_secret: str) -> str:
    path = "/v1.0/gateway/connections/open"
    status, data = http_json(API_BASE + path, {
        "clientId": app_key, "clientSecret": app_secret, "ua": "kwork-dingtalk/1.0",
        "subscriptions": [{"type": "SYSTEM", "topic": "ping"}, {"type": "SYSTEM", "topic": "disconnect"},
                          {"type": "CALLBACK", "topic": BOT_TOPIC}]}, {})
    if not 200 <= status < 300:
        raise RuntimeError(f"open connection: status {status}: {json.dumps(data, ensure_ascii=False)[:300]}")
    endpoint, ticket = str(data.get("endpoint") or ""), str(data.get("ticket") or "")
    if not endpoint or not ticket:
        raise RuntimeError("open connection: empty endpoint or ticket")
    parsed = urllib.parse.urlparse(endpoint)
    if parsed.scheme != "wss" or not parsed.netloc:
        raise RuntimeError("open connection: invalid secure websocket endpoint")
    query = [(k, v) for k, v in urllib.parse.parse_qsl(parsed.query) if k != "ticket"] + [("ticket", ticket)]
    return urllib.parse.urlunparse(parsed._replace(query=urllib.parse.urlencode(query)))


def _frame_response(message_id: str, data: str = "", message: str = "") -> str:
    return json_codec.dump_text({"code": 200, "headers": {"messageId": message_id, "contentType": "application/json"},
                       "message": message, "data": data})


# ---------------------------------------------------------------------------
# 入站翻译（inbound.go / inbound_card.go）
# ---------------------------------------------------------------------------

CONV_P2P, CONV_GROUP = "1", "2"
IMAGE_PLACEHOLDER = "[Image]"
IMAGE_UNAVAILABLE = "[Image unavailable]"
RICH_UNAVAILABLE = "[rich-text content unavailable]"
QUOTED_UNAVAILABLE = "[quoted content unavailable]"


@dataclass
class MediaRef:
    """一张要下载的图：downloadCode，取不到时再试 pictureDownloadCode。``index`` 是它在正文里第几个「[Image]」
    （引用块在前、本条在后连起来数，Multica dingtalkMediaResource.InlineIndex）。"""

    ref: str
    alt: str = ""
    index: int = 0
    quoted: bool = False


def _ref_alt(download_code: str, picture_download_code: str) -> MediaRef:
    if download_code:
        return MediaRef(download_code, picture_download_code)
    return MediaRef(picture_download_code, "")


def _str(value: Any) -> str:
    return value if isinstance(value, str) else ""


def _quoted_rich_scalar(value: Any) -> Any:
    """被引用的富文本里，文字有时包成 {"text": ...} / {"content": ...}。"""
    if isinstance(value, dict):
        for key in ("text", "content"):
            if key in value:
                return value[key]
    return value


@dataclass
class RichItem:
    text: str = ""
    type: str = ""
    download_code: str = ""
    picture_download_code: str = ""

    @property
    def picture(self) -> bool:
        return self.type == "picture" or bool(self.download_code or self.picture_download_code)


def _rich_item(raw: Any, quoted: bool) -> RichItem:
    if not isinstance(raw, dict):
        return RichItem(text=RICH_UNAVAILABLE)
    kind = raw.get("type") or ""
    if not isinstance(kind, str):
        return RichItem(text=RICH_UNAVAILABLE)
    if quoted and not kind and "msgType" in raw:
        if not isinstance(raw["msgType"], str):
            return RichItem(text=RICH_UNAVAILABLE)
        kind = raw["msgType"]
    if kind not in ("", "text", "picture"):
        return RichItem(text=RICH_UNAVAILABLE)
    item = RichItem(type=kind, download_code=_str(raw.get("downloadCode")),
                    picture_download_code=_str(raw.get("pictureDownloadCode")))
    text = raw.get("text")
    if quoted and kind in ("", "text"):
        if text is None and kind == "text":
            text = raw.get("content")
        text = _quoted_rich_scalar(text)
    if text is not None:
        item.text = text if isinstance(text, str) else RICH_UNAVAILABLE
    elif kind != "picture" and not item.download_code and not item.picture_download_code:
        item.text = RICH_UNAVAILABLE
    return item


def _readable_quoted_text(value: str) -> str:
    # 钉钉把加密 / 不可读的内容写成带 "||" 的串
    return QUOTED_UNAVAILABLE if "||" in value else value


def _append_image_placeholder(parts: list[str]) -> None:
    if "".join(parts):
        parts.append("\n")
    parts.append(IMAGE_PLACEHOLDER + "\n")


_URL_START = re.compile(r"(?i)(?:https?://|www\.)")


def web_url_spans(body: str) -> list[tuple[int, int]]:
    """正文里网址的起止位置（按原样，不重新拼），配对的括号算网址的一部分。"""
    spans: list[tuple[int, int]] = []
    start = 0
    while start < len(body):
        m = _URL_START.search(body, start)
        if m is None:
            break
        end, closing = len(body), []
        for offset in range(m.end(), len(body)):
            ch = body[offset]
            if ch.isspace() or not ch.isprintable() or ch in "<>\"\\`":
                end = offset
                break
            if ch == "(":
                closing.append(")")
            elif ch == "[":
                closing.append("]")
            elif ch in ")]":
                if not closing or closing[-1] != ch:
                    end = offset
                    break
                closing.pop()
        spans.append((m.start(), end))
        start = end if end > m.start() else m.end()
    return spans


def render_quoted_card(data: Any) -> str:
    """被引用的互动卡片：只投影看到过的 RICHTEXT 子节点（TEXT / LINK / IMAGE），UNKNOWN 跳过，别的标成看不了。"""
    if isinstance(data, str):
        try:
            data = json_codec.loads(data)
        except ValueError:
            return QUOTED_UNAVAILABLE
    if not isinstance(data, list) or not data:
        return QUOTED_UNAVAILABLE
    body: list[str] = []

    def text() -> str:
        return "".join(body)

    def missing() -> None:
        if not text().endswith(QUOTED_UNAVAILABLE + "\n"):
            if body and not text().endswith("\n"):
                body.append("\n")
            body.append(QUOTED_UNAVAILABLE + "\n")

    for block in data:
        children = block.get("children") if isinstance(block, dict) else None
        if not isinstance(block, dict) or block.get("elementType") != "RICHTEXT" or not children:
            missing()
            continue
        started = False
        for node in children:
            if not isinstance(node, dict):
                missing()
                continue
            kind = node.get("elementType")
            if kind == "UNKNOWN":
                continue
            if not started and body:
                body.append("\n\n")
            started = True
            if kind in ("TEXT", "LINK"):
                value = node.get("value")
                if not isinstance(value, str) or _readable_quoted_text(value) != value:
                    missing()
                    continue
                if kind == "LINK":
                    if not value.strip():
                        missing()
                        continue
                    if body and len(text().rstrip()) == len(text()):
                        body.append("\n")
                spans = web_url_spans(text())
                if value and spans and spans[-1][1] == len(text()):
                    body.append("\n")
                body.append(value)
            elif kind == "IMAGE":
                if body and not text().endswith("\n"):
                    body.append("\n")
                body.append(IMAGE_PLACEHOLDER + "\n")
            else:
                missing()
    return text().strip() or QUOTED_UNAVAILABLE


def _replied_content(raw: Any) -> dict[str, Any]:
    content = raw if isinstance(raw, dict) else {}
    items = content.get("richText") if isinstance(content.get("richText"), list) else []
    return {"text": _str(content.get("text")), "rich": [_rich_item(i, True) for i in items],
            "card": content.get("cardContent"), "download_code": _str(content.get("downloadCode")),
            "picture_download_code": _str(content.get("pictureDownloadCode")),
            "file_name": _str(content.get("fileName")), "recognition": _str(content.get("recognition"))}


def _render_quoted_rich(content: dict[str, Any]) -> tuple[str, list[MediaRef]]:
    items: list[RichItem] = content["rich"]
    if not items:
        return QUOTED_UNAVAILABLE, []
    body: list[str] = []
    media: list[MediaRef] = []
    if not any(i.text.strip() for i in items) and content["text"].strip():
        body.append(QUOTED_UNAVAILABLE + "\n")
    for item in items:
        body.append(_readable_quoted_text(item.text))
        if not item.picture:
            continue
        ref = _ref_alt(item.download_code, item.picture_download_code)
        if not ref.ref:
            if body and not "".join(body).endswith("\n"):
                body.append("\n")
            body.append(IMAGE_UNAVAILABLE)
            continue
        ref.index = "".join(body).count(IMAGE_PLACEHOLDER)
        _append_image_placeholder(body)
        media.append(ref)
    return "".join(body).strip(), media


def render_quoted_message(replied: dict[str, Any]) -> tuple[str, list[MediaRef]]:
    sender = _str(replied.get("senderNick")).strip()
    kind = _str(replied.get("msgType")).strip() or "unknown"
    content = _replied_content(replied.get("content"))
    body: list[str] = []
    media: list[MediaRef] = []
    if kind == "text":
        body.append(_readable_quoted_text(content["text"]))
    elif kind == "interactiveCard":
        body.append(render_quoted_card(content["card"]))
    elif kind in ("picture", "image"):
        ref = _ref_alt(content["download_code"], content["picture_download_code"])
        if ref.ref:
            ref.index = "".join(body).count(IMAGE_PLACEHOLDER)
            _append_image_placeholder(body)
            media.append(ref)
        else:
            body.append(IMAGE_UNAVAILABLE)
        if content["text"]:
            body.append("\n" + QUOTED_UNAVAILABLE)
    elif kind == "richText":
        text, rich_media = _render_quoted_rich(content)
        body.append(text)
        media.extend(rich_media)
    elif kind == "file":
        name = content["file_name"].strip()
        body.append(f"[File: {name}]" if name else "[File]")
    elif kind == "audio":
        recognition = content["recognition"].strip()
        body.append(_readable_quoted_text(recognition) if recognition else "[Audio message]")
    elif kind == "video":
        body.append("[Video message]")
    else:
        body.append(QUOTED_UNAVAILABLE)
    for ref in media:
        ref.quoted = True
    return ce.format_quoted(sender, "".join(body).strip() or QUOTED_UNAVAILABLE), media


def _mention_spans(runs: list[str], bot_name: str) -> list[tuple[int, int, int]]:
    literal = "@" + bot_name
    spans = []
    for run, text in enumerate(runs):
        offset = 0
        while offset < len(text):
            start = text.find(literal, offset)
            if start < 0:
                break
            end = start + len(literal)
            if (start == 0 or text[start - 1].isspace()) and (end == len(text) or text[end].isspace()):
                spans.append((run, start, end))
            offset = end
    return spans


def remove_bot_mention(data: dict[str, Any], runs: list[str], bot_name: str) -> None:
    """群里 @ 了机器人时，按它在群里的名字精确去掉 ``@名字``（前后要是空白或边界），其余文字不动。"""
    bot_name = bot_name.strip()
    if data.get("conversationType") != CONV_GROUP or not data.get("isInAtList") or not bot_name:
        return
    for run, start, end in reversed(_mention_spans(runs, bot_name)):
        prefix, suffix = runs[run][:start], runs[run][end:]
        if not prefix.strip():
            prefix, suffix = "", suffix.lstrip(" \t　")
        elif not suffix.strip():
            prefix, suffix = prefix.rstrip(" \t　"), ""
        else:
            suffix = suffix.lstrip(" \t　")
        runs[run] = prefix + suffix


@dataclass
class Parsed:
    msg: ce.InboundMessage
    media: list[MediaRef] = field(default_factory=list)
    #: 这一轮用户自己写的（不含引用的历史，含图片标记）：群里立刻回复时引用它
    current_text: str = ""


def _reply_metadata(data: dict[str, Any]) -> tuple[bool, dict[str, Any] | None]:
    text = data.get("text") if isinstance(data.get("text"), dict) else {}
    is_reply = bool(text.get("isReplyMsg"))
    replied = text.get("repliedMsg") if isinstance(text.get("repliedMsg"), dict) else None
    content = data.get("content") if isinstance(data.get("content"), dict) else None
    if content is None or (is_reply and replied is not None):
        return is_reply, replied
    if not is_reply:
        is_reply = bool(content.get("isReplyMsg"))
    if replied is None and isinstance(content.get("repliedMsg"), dict):
        replied = content["repliedMsg"]
    return is_reply, replied


def _apply_reply_context(data: dict[str, Any], parsed: Parsed) -> None:
    """引用回复：被引用的消息渲染成引用块放进 context（用户选中的上下文），它的图排在本条的图前面。"""
    is_reply, replied = _reply_metadata(data)
    if not is_reply and replied is None and not data.get("originalMsgId"):
        return
    if replied is None:
        if not is_reply:
            return
        replied = {}
    msg = parsed.msg
    if msg.text == msg.command_text:  # 本条的指令从可见正文里剥掉（富文本已在 _normalize_rich_control_layout 剥过）
        control = ce.parse_control_command(msg.text)
        if control is not None:
            msg.text = control[1]
            if control[0] == "clear":
                msg.force_fresh = True
    block, quoted_media = render_quoted_message(replied)
    for ref in parsed.media:  # 引用块排在本条前面：本条的图往后数
        ref.index += block.count(IMAGE_PLACEHOLDER)
    parsed.media = quoted_media + parsed.media
    parsed.msg.context = block
    parsed.msg.has_selected_context = block != ""


def _normalize_rich_control_layout(msg: ce.InboundMessage, items: list[RichItem], has_media: bool) -> None:
    """富文本里 /new、/clear 打在第一段文字开头时，从可见正文里也剥掉（引擎只认 command_text）。"""
    control = ce.parse_control_command(msg.command_text)
    if control is None or (not control[1] and not has_media):
        return
    first = next((i for i, item in enumerate(items) if item.text.strip()), -1)
    if first < 0:
        return
    head = ce.parse_control_command(items[first].text)
    if head is None or head[0] != control[0]:
        return
    if control[0] == "clear":
        msg.force_fresh = True
    items[first].text = head[1]
    visible: list[str] = []
    for item in items:
        visible.append(item.text)
        if item.picture and _ref_alt(item.download_code, item.picture_download_code).ref:
            _append_image_placeholder(visible)
    msg.text = "".join(visible).strip()


def parse_message(data: Any, installation_id: str, bot_name: str = "") -> Parsed | None:
    """一条机器人消息翻成引擎的入站消息。``None`` = 不进引擎（没有 senderStaffId：系统或机器人发的）。"""
    if not isinstance(data, dict) or not data.get("senderStaffId"):
        return None
    group = data.get("conversationType") != CONV_P2P
    msg = ce.InboundMessage(
        installation_id=installation_id, message_id=_str(data.get("msgId")), chat_id=_str(data.get("conversationId")),
        chat_type=ce.GROUP if group else ce.P2P, sender_id=_str(data["senderStaffId"]),
        sender_name=_str(data.get("senderNick")), text="",
        addressed_to_bot=not group or bool(data.get("isInAtList")),
        extra={"conversation_title": _str(data.get("conversationTitle")).strip(), "bot_name": bot_name})
    parsed = Parsed(msg=msg)
    content = data.get("content")
    kind = data.get("msgtype")
    if kind == "text":
        runs = [_str((data.get("text") or {}).get("content"))]
        remove_bot_mention(data, runs, bot_name)
        msg.text = msg.command_text = runs[0].strip()
    elif kind == "picture":
        ref = _ref_alt(_str((content or {}).get("downloadCode")), _str((content or {}).get("pictureDownloadCode"))) \
            if isinstance(content, dict) else MediaRef("")
        if not ref.ref:
            msg.text = msg.command_text = IMAGE_UNAVAILABLE
        else:
            msg.text = msg.command_text = IMAGE_PLACEHOLDER
            parsed.media = [ref]
    elif kind == "richText":
        raw_items = content.get("richText") if isinstance(content, dict) else None
        if not isinstance(raw_items, list) or not raw_items:
            msg.text = msg.command_text = RICH_UNAVAILABLE
        else:
            items = [_rich_item(i, False) for i in raw_items]
            runs = [i.text for i in items]
            remove_bot_mention(data, runs, bot_name)
            for item, run in zip(items, runs):
                item.text = run
            text: list[str] = []
            command: list[str] = []
            for item in items:
                if item.text:
                    text.append(item.text)
                    command.append(item.text)
                if item.picture:
                    ref = _ref_alt(item.download_code, item.picture_download_code)
                    if not ref.ref:
                        continue
                    ref.index = "".join(text).count(IMAGE_PLACEHOLDER)
                    _append_image_placeholder(text)
                    parsed.media.append(ref)
            msg.text = "".join(text).strip()
            msg.command_text = "".join(command).strip()
            parsed.current_text = msg.text
            _normalize_rich_control_layout(msg, items, bool(parsed.media))
    elif kind == "audio":
        msg.text = msg.command_text = "[Audio message]"
    elif kind == "video":
        msg.text = msg.command_text = "[Video message]"
    elif kind == "file":
        msg.text = msg.command_text = "[File]"
    else:
        msg.text = msg.command_text = "[Unsupported DingTalk message]"
    if not parsed.current_text:
        parsed.current_text = msg.text.strip()
    _apply_reply_context(data, parsed)
    return parsed


# ---------------------------------------------------------------------------
# 机器人在群里的名字（bot_identity.go）
# ---------------------------------------------------------------------------

BOT_NAME_LOOKUP_TIMEOUT_SEC = 3.0
BOT_NAME_CACHE_TTL_SEC = 3600.0
BOT_NAME_ERROR_CACHE_TTL_SEC = 60.0
#: 缺 qyapi_chat_manage 是按应用给的权限：所有群一起缓存 30 秒，开了权限后很快能恢复
BOT_NAME_PERMISSION_CACHE_TTL_SEC = 30.0
BOT_NAME_CACHE_MAX = 4096
PERMISSION_DENIED_CODE = "Forbidden.AccessDenied.AccessTokenPermissionDenied"
ISSUE_MISSING_CHAT_MANAGE = "missing_qyapi_chat_manage"


class MissingChatManage(RuntimeError):
    pass


def bot_name_in_group(app_key: str, app_secret: str, robot_code: str, conversation_id: str) -> str:
    if not robot_code.strip() or not conversation_id.strip():
        raise RuntimeError("dingtalk: bot-name lookup requires robot code and conversation id")
    try:
        out = api(app_key, app_secret, "/v1.0/robot/groups/robots/query", {"openConversationId": conversation_id})
    except ApiError as error:
        if error.code == PERMISSION_DENIED_CODE and "qyapi_chat_manage" in error.message:
            raise MissingChatManage(f"dingtalk: qyapi_chat_manage permission is required: {error}") from error
        raise
    for bot in out.get("chatbotInstanceVOList") or []:
        if not isinstance(bot, dict) or bot.get("robotCode") != robot_code:
            continue
        name = _str(bot.get("name")).strip()
        if not name:
            raise RuntimeError(f"dingtalk: robot {robot_code!r} has no readable name in group {conversation_id!r}")
        return name
    raise RuntimeError(f"dingtalk: robot {robot_code!r} is absent from group {conversation_id!r} bot list")


class BotNameResolver:
    """机器人名字按机器人缓存 1 小时（所有群共用），缺权限按机器人缓存 30 秒，别的失败只按这个群缓存 1 分钟。"""

    def __init__(self) -> None:
        self._cache: dict[str, tuple[str, Exception | None, float]] = {}
        self._lock = threading.Lock()
        self._flights: dict[str, threading.Lock] = {}
        self.now: Callable[[], float] = time.monotonic
        self.lookup = bot_name_in_group
        self.timeout = BOT_NAME_LOOKUP_TIMEOUT_SEC

    def _cached(self, key: str) -> tuple[str, Exception | None] | None:
        with self._lock:
            hit = self._cache.get(key)
            if hit is None or hit[2] <= self.now():
                return None
            return hit[0], hit[1]

    def _store(self, key: str, name: str, error: Exception | None, ttl: float) -> None:
        with self._lock:
            now = self.now()
            if key not in self._cache:
                for k in [k for k, v in self._cache.items() if v[2] <= now]:
                    del self._cache[k]
                if len(self._cache) >= BOT_NAME_CACHE_MAX:
                    del self._cache[min(self._cache, key=lambda k: self._cache[k][2])]
            self._cache[key] = (name, error, now + ttl)

    def _lookup_with_timeout(self, app_key: str, app_secret: str, conversation_id: str) -> str:
        """最多等 3 秒：消息在排队等它。超时的那次查询在后台跑完就算了，结果不要（Multica 同）。"""
        box: dict[str, Any] = {}

        def run() -> None:
            try:
                box["name"] = self.lookup(app_key, app_secret, app_key, conversation_id)
            except Exception as error:  # noqa: BLE001 - 交给调用方
                box["error"] = error

        worker = threading.Thread(target=run, name="dingtalk-bot-name", daemon=True)
        worker.start()
        worker.join(_budget(self.timeout))
        if worker.is_alive():
            raise TimeoutError(f"dingtalk: bot-name lookup exceeded {self.timeout}s")
        if "error" in box:
            raise box["error"]
        return box["name"]

    def resolve(self, app_key: str, app_secret: str, conversation_id: str) -> str:
        """返回名字；查不到抛错（缺权限抛 :class:`MissingChatManage`）。"""
        identity = f"identity\0{app_key}"
        group = f"group\0{app_key}\0{conversation_id}"
        with self._lock:
            flight = self._flights.setdefault(identity, threading.Lock())
        with flight:
            for key in (identity, group):
                hit = self._cached(key)
                if hit is not None:
                    if hit[1] is not None:
                        raise hit[1]
                    return hit[0]
            try:
                name = self._lookup_with_timeout(app_key, app_secret, conversation_id)
            except MissingChatManage as error:
                self._store(identity, "", error, BOT_NAME_PERMISSION_CACHE_TTL_SEC)
                raise
            except Exception as error:  # noqa: BLE001 - 和这个群有关的失败（机器人不在这个群……）只记在这个群上
                self._store(group, "", error, BOT_NAME_ERROR_CACHE_TTL_SEC)
                raise
            self._store(identity, name, None, BOT_NAME_CACHE_TTL_SEC)
            return name


BOT_NAMES = BotNameResolver()


# ---------------------------------------------------------------------------
# 图片下载（media.go）：只认公网地址，直连解析出来的 IP，防 DNS 重绑定打到内网
# ---------------------------------------------------------------------------

MAX_IMAGES_PER_MESSAGE = 4
MAX_INBOUND_IMAGE_BYTES = 10 << 20
IMAGE_FETCH_TIMEOUT_SEC = 30.0
MEDIA_FETCH_CONCURRENCY = 2
MAX_DOWNLOAD_REDIRECTS = 3
ALLOWED_IMAGE_TYPES = {"image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp",
                       "image/bmp": ".bmp"}

_NON_PUBLIC = [ipaddress.ip_network(n) for n in (
    "0.0.0.0/8", "100.64.0.0/10", "192.0.0.0/24", "192.0.2.0/24", "198.18.0.0/15", "198.51.100.0/24",
    "203.0.113.0/24", "240.0.0.0/4",
    # IPv6 的过渡机制能把内网 IPv4 包进看着是全局的地址里，下载用不上它们，一律拒绝
    "::/96", "64:ff9b:1::/48", "100::/64", "2001::/32", "2001:2::/48", "2001:db8::/32", "2001:10::/28",
    "2001:20::/28", "2002::/16", "3fff::/20")]
_PRIVATE = [ipaddress.ip_network(n) for n in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7")]
_NAT64 = ipaddress.ip_network("64:ff9b::/96")


def is_public_address(addr: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        addr = addr.ipv4_mapped
    if (addr.is_multicast or addr.is_unspecified or addr.is_loopback or addr.is_link_local
            or addr == ipaddress.ip_address("255.255.255.255") or any(addr in n for n in _PRIVATE
                                                                       if n.version == addr.version)):
        return False
    if isinstance(addr, ipaddress.IPv6Address) and addr in _NAT64:
        # 标准 NAT64 前缀的低 32 位是 IPv4：照 IPv4 的规则再判一次
        return is_public_address(ipaddress.IPv4Address(addr.packed[12:]))
    return not any(addr in n for n in _NON_PUBLIC if n.version == addr.version)


def _resolve_public(host: str, port: int) -> list[str]:
    try:
        addrs = [ipaddress.ip_address(host.strip("[]"))]
    except ValueError:
        try:
            infos = socket.getaddrinfo(host, port, proto=socket.IPPROTO_TCP)
        except OSError as error:
            raise RuntimeError("resolve download target failed") from error
        addrs = list(dict.fromkeys(ipaddress.ip_address(i[4][0].split("%", 1)[0]) for i in infos))
    if not addrs:
        raise RuntimeError("resolve download target failed")
    if not all(is_public_address(a) for a in addrs):
        raise RuntimeError("blocked non-public download target")
    return [str(a) for a in addrs]


class _PinnedHTTP(http.client.HTTPConnection):
    def __init__(self, host: str, port: int, ip: str, timeout: float) -> None:
        super().__init__(host, port, timeout=timeout)
        self._ip = ip

    def connect(self) -> None:
        self.sock = socket.create_connection((self._ip, self.port), self.timeout)


class _PinnedHTTPS(http.client.HTTPSConnection):
    def __init__(self, host: str, port: int, ip: str, timeout: float) -> None:
        super().__init__(host, port, timeout=timeout, context=ssl.create_default_context())
        self._ip = ip

    def connect(self) -> None:
        sock = socket.create_connection((self._ip, self.port), self.timeout)
        self.sock = self._context.wrap_socket(sock, server_hostname=self.host)


def _validate_download_url(url: urllib.parse.SplitResult) -> None:
    if not url.hostname or url.username or url.password or url.fragment:
        raise RuntimeError("invalid image download URL shape")
    if url.scheme.lower() not in ("http", "https"):
        raise RuntimeError(f"invalid image download URL scheme {url.scheme!r}")


def fetch_public(raw_url: str) -> bytes:
    """GET 一个钉钉给的下载地址。地址带一次性凭证：报错里不带它，跳转也不带 Referer；不走代理（代理会重新解析域名）。"""
    url = urllib.parse.urlsplit(raw_url)
    _validate_download_url(url)
    deadline = time.monotonic() + _budget(IMAGE_FETCH_TIMEOUT_SEC)
    for hop in range(MAX_DOWNLOAD_REDIRECTS + 1):
        https = url.scheme.lower() == "https"
        port = url.port or (443 if https else 80)
        conn_cls = _PinnedHTTPS if https else _PinnedHTTP
        path = urllib.parse.urlunsplit(("", "", url.path or "/", url.query, ""))
        resp = None
        last_error: Exception | None = None
        for ip in _resolve_public(url.hostname or "", port):
            conn = conn_cls(url.hostname or "", port, ip, max(1.0, deadline - time.monotonic()))
            try:
                conn.request("GET", path, headers={"Host": url.netloc.rsplit("@", 1)[-1]})
                resp = conn.getresponse()
                break
            except OSError as error:
                last_error = error
                conn.close()
        if resp is None:
            raise RuntimeError("connect to download target failed") from last_error
        try:
            if resp.status in (301, 302, 303, 307, 308):
                if hop == MAX_DOWNLOAD_REDIRECTS:
                    raise RuntimeError("too many redirects")
                nxt = urllib.parse.urlsplit(urllib.parse.urljoin(urllib.parse.urlunsplit(url),
                                                                 resp.getheader("Location") or ""))
                _validate_download_url(nxt)
                if https and nxt.scheme.lower() != "https":
                    raise RuntimeError("disallowed HTTPS download redirect downgrade")
                if nxt.scheme.lower() == "http" and (nxt.scheme.lower(), nxt.netloc.lower()) != (
                        url.scheme.lower(), url.netloc.lower()):
                    raise RuntimeError("disallowed cross-origin HTTP download redirect")
                url = nxt
                continue
            if not 200 <= resp.status < 300:
                raise RuntimeError(f"download image: http {resp.status}")
            data = resp.read(MAX_INBOUND_IMAGE_BYTES + 1)
            if len(data) > MAX_INBOUND_IMAGE_BYTES:
                raise RuntimeError(f"image exceeds the {MAX_INBOUND_IMAGE_BYTES >> 20} MB limit")
            return data
        finally:
            resp.close()
    raise RuntimeError("too many redirects")


def sniff_image_type(data: bytes) -> str:
    """照 Go http.DetectContentType 认这几种图片，别的都不收。"""
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if len(data) >= 14 and data[:4] == b"RIFF" and data[8:14] == b"WEBPVP":
        return "image/webp"
    if data.startswith(b"BM"):
        return "image/bmp"
    return "application/octet-stream"


def _fetch_by_code(app_key: str, app_secret: str, code: str) -> tuple[bytes, str]:
    url = str(api(app_key, app_secret, "/v1.0/robot/messageFiles/download",
                  {"robotCode": app_key, "downloadCode": code}).get("downloadUrl") or "")
    if not url:
        raise RuntimeError("dingtalk: messageFiles/download returned empty downloadUrl")
    data = fetch_public(url)
    kind = sniff_image_type(data[:512])
    if kind not in ALLOWED_IMAGE_TYPES:
        raise RuntimeError(f"disallowed content type {kind!r}")
    return data, kind


def _fetch_resource(app_key: str, app_secret: str, ref: MediaRef) -> tuple[bytes, str]:
    try:
        return _fetch_by_code(app_key, app_secret, ref.ref)
    except Exception as primary:
        if not ref.alt or ref.alt == ref.ref:
            raise
        try:
            return _fetch_by_code(app_key, app_secret, ref.alt)
        except Exception as fallback:
            raise RuntimeError(f"primary media reference: {primary}; fallback media reference: {fallback}") from None


def load_images(app_key: str, app_secret: str, refs: list[MediaRef], message_id: str) -> list[ce.Media]:
    """一条消息最多 4 张、每张 10 MB，最多两张同时下；超过 4 张整条不下（Multica 同）。"""
    if len(refs) > MAX_IMAGES_PER_MESSAGE:
        log.warning("dingtalk media resolve skipped for %s: %d images exceed the limit of %d", message_id, len(refs),
                    MAX_IMAGES_PER_MESSAGE)
        return []

    deadline = getattr(_JOB, "deadline", None)

    def one(i_ref: tuple[int, MediaRef]) -> ce.Media | None:
        i, ref = i_ref
        _JOB.deadline = deadline  # 下载线程跟着这条消息的截止时间
        try:
            data, kind = _fetch_resource(app_key, app_secret, ref)
        except Exception as error:  # noqa: BLE001 - 取不到的那张留着 [Image]
            log.warning("dingtalk media resolve skipped for %s: %s", message_id, error)
            return None
        return ce.Media(filename=f"dingtalk-image-{i + 1}{ALLOWED_IMAGE_TYPES[kind]}", content_type=kind, data=data,
                        placeholder=IMAGE_PLACEHOLDER, inline_index=ref.index, origin="quote" if ref.quoted else "message")

    with ThreadPoolExecutor(max_workers=MEDIA_FETCH_CONCURRENCY) as pool:
        return [m for m in pool.map(one, enumerate(refs)) if m is not None]


# ---------------------------------------------------------------------------
# 发消息（outbound_send.go / markdown.go / emotion.go）
# ---------------------------------------------------------------------------

MARKDOWN_BYTE_BUDGET = 14000
#: groupMessages/send 的 msgParam 上限 15000 字节，算的是序列化后的 title + text
MARKDOWN_PAYLOAD_BYTE_BUDGET = 15000
QUOTE_PREVIEW_BYTE_BUDGET = 256
FENCE_CLOSE = "\n```"
MAX_FENCE_INFO_BYTES = 256
DEFAULT_MARKDOWN_TITLE = "Kwork 已回复。"


def _blen(s: str) -> int:
    return len(s.encode())


def _cut(s: str, budget: int) -> int:
    """``s`` 的前多少个字放得进 ``budget`` 字节（至少 1 个字）。"""
    total = 0
    for i, ch in enumerate(s):
        total += _blen(ch)
        if total > budget:
            return max(i, 1)
    return len(s)


def markdown_title(body: str) -> str:
    # 钉钉的「引用」回调带的是被引消息的 title：整段回复都放进去，用户引用它时才拿得到全文
    return DEFAULT_MARKDOWN_TITLE if not body.strip() else body


def bounded_preview(body: str) -> str:
    suffix = "\n..."
    if _blen(body) <= QUOTE_PREVIEW_BYTE_BUDGET:
        return body
    limit = _cut(body, QUOTE_PREVIEW_BYTE_BUDGET - len(suffix))
    for start, end in web_url_spans(body):  # 截半截的网址会指到别处：整个去掉
        if start < limit < end:
            limit = start
            break
    prefix = body[:limit].rstrip(" \t\r\n")
    return prefix + suffix if prefix else "..."


def quote_preview(body: str) -> str:
    body = body.replace("\r\n", "\n").strip()
    return bounded_preview(body) if body else ""


_QUOTE_ESCAPES = {"\\": "\\\\", "`": "\\`", "*": "\\*", "_": "\\_", "[": "\\[", "]": "\\]"}


def _escape_inline(text: str) -> str:
    return "".join(_QUOTE_ESCAPES.get(ch, ch) for ch in text)


def escape_markdown_quote_text(text: str) -> str:
    out, start = [], 0
    for s, e in web_url_spans(text):
        out.append(_escape_inline(text[start:s]))
        out.append(text[s:e])
        start = e
    out.append(_escape_inline(text[start:]))
    lines = "".join(out).split("\n")
    for i, line in enumerate(lines):
        trimmed = line.lstrip(" \t")
        if trimmed and trimmed[0] in "#+->":
            lines[i] = line[:len(line) - len(trimmed)] + "\\" + trimmed
    return "\n".join(lines)


def prepend_markdown_quote(text: str, quote: str) -> str:
    quote = quote_preview(quote)
    if not quote:
        return text
    return "> " + escape_markdown_quote_text(quote).replace("\n", "  \n> ") + "\n\n---\n\n" + text


def _is_fence_line(line: str) -> bool:
    return line.lstrip(" \t").startswith("```")


def _is_blank_chunk(text: str) -> bool:
    return all(not t or t.startswith("```") for t in (ln.strip() for ln in text.split("\n")))


def _continuation_fence(line: str) -> str:
    fence = line.rstrip("\r\n")
    return "```" if _blen(fence) > MAX_FENCE_INFO_BYTES else fence


def chunk_markdown(body: str, first_budget: int = MARKDOWN_BYTE_BUDGET,
                   later_budget: int = MARKDOWN_BYTE_BUDGET) -> list[str]:
    """按字节预算切 Markdown，尽量在行尾切；切在代码块里时本段补上 ``` 收尾、下一段用同样的开头重新打开。
    单行超长就按字切。只剩代码块标记 / 空行的段不发。"""
    budget = first_budget
    if _blen(body) <= budget:
        return [body]
    chunks: list[str] = []
    cur: list[str] = []
    state = {"budget": budget, "fence_open": False, "fence_info": ""}

    def content_budget() -> int:
        return state["budget"] - len(FENCE_CLOSE)

    def reset() -> None:
        state["budget"] = later_budget

    def flush(reopen: bool) -> None:
        if not cur:
            return
        text = "".join(cur)
        if state["fence_open"]:
            text += FENCE_CLOSE
        if not _is_blank_chunk(text):
            chunks.append(text)
            reset()
        cur.clear()
        if reopen and state["fence_open"]:
            cur.append(state["fence_info"] + "\n")

    lines = body.split("\n")
    lines = [ln + "\n" for ln in lines[:-1]] + ([lines[-1]] if lines[-1] else [])
    for line in lines:
        if _blen(line) > content_budget():
            flush(True)
            quote_prefix = ""
            if not state["fence_open"] and line.startswith("> "):
                quote_prefix, line = "> ", line[2:]
            while line:
                piece_budget = content_budget() - len(quote_prefix)
                if state["fence_open"]:
                    piece_budget = state["budget"] - _blen(state["fence_info"]) - 1 - len(FENCE_CLOSE)
                piece_budget = max(piece_budget, 4)
                cut = _cut(line, piece_budget)
                piece, line = line[:cut], line[cut:]
                if state["fence_open"]:
                    piece = state["fence_info"] + "\n" + piece + FENCE_CLOSE
                chunks.append(quote_prefix + piece)
                reset()
            continue
        if _blen("".join(cur)) + _blen(line) > content_budget():
            flush(True)
        if _is_fence_line(line):
            if state["fence_open"]:
                state["fence_open"], state["fence_info"] = False, ""
            else:
                state["fence_open"], state["fence_info"] = True, _continuation_fence(line)
        cur.append(line)
    flush(False)
    return chunks


def _param(title: str, text: str) -> str:
    return json_codec.dump_text({"title": title, "text": text})


def reply_markdown_chunks(text: str, quote: str) -> list[tuple[str, str]]:
    """(title, text) 列表；连标题带正文超了 15000 字节就把预算减半重切（Multica replyMarkdownChunks）。"""
    budget = MARKDOWN_BYTE_BUDGET
    while budget >= 512:
        prefix = prepend_markdown_quote("", quote)
        first = max(budget - _blen(prefix), MAX_FENCE_INFO_BYTES + 32)
        chunks = [(markdown_title(body), (prefix + body) if i == 0 else body)
                  for i, body in enumerate(chunk_markdown(text, first, budget))]
        if all(_blen(_param(t, b)) <= MARKDOWN_PAYLOAD_BYTE_BUDGET for t, b in chunks):
            return chunks
        budget //= 2
    raise RuntimeError("dingtalk: Markdown metadata exceeds payload byte budget")


def send_requests(app_key: str, out: ce.OutboundMessage) -> list[tuple[str, dict[str, Any]]]:
    """单聊（含群里私发的绑定链接）发给那个人；群里发进会话，先引用提问原话。"""
    direct = out.direct_user_id or (out.sender_id if out.chat_type == ce.P2P else "")
    if not out.text:
        return []
    if out.chat_type == ce.P2P and not direct:
        raise RuntimeError("dingtalk: 1:1 send missing recipient staff id")
    if direct:
        calls = []
        for title, text in reply_markdown_chunks(out.text, ""):
            calls.append(("/v1.0/robot/oToMessages/batchSend", {
                "robotCode": app_key, "userIds": [direct], "msgKey": "sampleMarkdown", "msgParam": _param(title, text)}))
        return calls
    if not out.chat_id:
        raise RuntimeError("dingtalk: group send missing conversation id")
    return [("/v1.0/robot/groupMessages/send", {
        "robotCode": app_key, "openConversationId": out.chat_id, "msgKey": "sampleMarkdown",
        "msgParam": _param(title, text)}) for title, text in reply_markdown_chunks(out.text, out.quote)]


EMOTION_ACKNOWLEDGED = "收到"  # 钉钉内置表情的枚举名（emotion_167），不是我们写的文案
EMOTION_DONE = "Done"  # emotion_193


def set_emoji_reaction(app_key: str, app_secret: str, conversation_id: str, message_id: str, name: str,
                       recall: bool) -> None:
    if not conversation_id or not message_id:
        raise RuntimeError("dingtalk: emoji reaction requires conversation id and message id")
    if not app_key:
        raise RuntimeError("dingtalk: emoji reaction requires robot code")
    if name not in (EMOTION_ACKNOWLEDGED, EMOTION_DONE):
        raise RuntimeError(f"dingtalk: unsupported emoji reaction {name!r}")
    path = "/v1.0/robot/emotion/recall" if recall else "/v1.0/robot/emotion/reply"
    resp = api(app_key, app_secret, path, {"robotCode": app_key, "openConversationId": conversation_id,
                                           "openMsgId": message_id, "emotionType": 1, "emotionName": name})
    if not resp.get("success"):
        raise RuntimeError(f"dingtalk: {path} returned success=false")


# ---------------------------------------------------------------------------
# 按会话排队处理（dispatch.go）
# ---------------------------------------------------------------------------

MAX_DISPATCH_WORKERS = 8
MAX_DISPATCH_QUEUE_DEPTH = 256
MAX_DISPATCH_PENDING = 2048


class Dispatcher:
    """同一个会话的消息按到达顺序一条条处理，不同会话最多 8 路并行；队列跨重连保留（Multica dispatchSlot）。"""

    def __init__(self, handle: Callable[[dict[str, Any]], None]) -> None:
        self.handle = handle
        self._queues: dict[str, deque[dict[str, Any]]] = {}
        self._lock = threading.Condition()
        self._sem = threading.BoundedSemaphore(MAX_DISPATCH_WORKERS)
        self._pending = 0
        self.closed = False

    def drain_and_close(self, timeout: float) -> bool:
        """不再收新的，已收下的跑完；``timeout`` 内跑完返回 True（Multica drainAndClose）。"""
        with self._lock:
            self.closed = True
            return self._lock.wait_for(lambda: self._pending == 0, timeout)

    def enqueue(self, conversation_id: str, job: dict[str, Any]) -> None:
        with self._lock:
            if self.closed:
                log.debug("dingtalk dispatch: dispatcher closed, dropping message %s", job.get("msgId"))
                return
            if self._pending >= MAX_DISPATCH_PENDING:
                log.warning("dingtalk dispatch: installation queue full, dropping message %s", job.get("msgId"))
                return
            q = self._queues.get(conversation_id)
            if q is not None and len(q) >= MAX_DISPATCH_QUEUE_DEPTH:
                log.warning("dingtalk dispatch: conversation queue full, dropping message %s", job.get("msgId"))
                return
            start = q is None
            if start:
                q = self._queues[conversation_id] = deque()
            q.append(job)
            self._pending += 1
        if start:
            threading.Thread(target=self._drain, args=(conversation_id,), name="dingtalk-dispatch",
                             daemon=True).start()

    def _drain(self, conversation_id: str) -> None:
        while True:
            with self._lock:
                q = self._queues[conversation_id]
                if not q:
                    del self._queues[conversation_id]
                    return
                job = q.popleft()
            with self._sem:
                _JOB.deadline = time.monotonic() + JOB_TIMEOUT_SEC
                try:
                    self.handle(job)
                except Exception:  # noqa: BLE001 - 一条坏了不影响后面的
                    log.exception("dingtalk dispatch: job failed")
                finally:
                    _JOB.deadline = None
            with self._lock:
                self._pending -= 1
                self._lock.notify_all()


@dataclass
class _Slot:
    dispatcher: Dispatcher
    current: "DingTalkChannel | None" = None


_SLOTS: dict[str, _Slot] = {}
_SLOTS_LOCK = threading.Lock()


def _slot(channel: "DingTalkChannel") -> _Slot:
    """按 AppKey 复用队列：断线重连换了新的连接对象，排着的消息照样按顺序跑，用的是新连接的凭证。"""
    with _SLOTS_LOCK:
        slot = _SLOTS.get(channel.app_key)
        if slot is None or slot.dispatcher.closed:
            slot = _SLOTS[channel.app_key] = _Slot(Dispatcher(lambda job: slot.current and slot.current.run_inbound(job)))
        slot.current = channel
        return slot


# ---------------------------------------------------------------------------
# 连接（dingtalk_channel.go）
# ---------------------------------------------------------------------------


class DingTalkChannel:
    def __init__(self, info: ce.InstallationInfo, handler: Callable[[ce.InboundMessage], ce.Result] | None) -> None:
        self.info = info
        self.handler = handler
        self.app_key = str(info.config.get("app_key") or "")
        self.app_secret = str(info.secrets.get("app_secret") or "")
        self.slot = _slot(self) if handler is not None else None

    # ---- 发 ----

    def send(self, out: ce.OutboundMessage) -> str:
        key = ""
        for path, body in send_requests(self.app_key, out):
            key = str(api(self.app_key, self.app_secret, path, body).get("processQueryKey") or "")
        return key

    def _react(self, out: ce.OutboundMessage, name: str, recall: bool) -> None:
        set_emoji_reaction(self.app_key, self.app_secret, out.chat_id, out.reply_to, name, recall)

    def on_ingested(self, out: ce.OutboundMessage) -> None:
        """消息进了对话：给它贴「收到」（Multica ackNotifier.OnIngested）。"""
        self._react(out, EMOTION_ACKNOWLEDGED, False)

    def on_settled(self, out: ce.OutboundMessage, done: bool) -> None:
        """这一轮跑完：撤掉「收到」；回复成功发回去了再贴「Done」。"""
        try:
            self._react(out, EMOTION_ACKNOWLEDGED, True)
        finally:
            if done:
                self._react(out, EMOTION_DONE, False)

    # ---- 收 ----

    def connect(self, stop: threading.Event, ready: Callable[[], None]) -> None:
        if self.handler is None:
            raise RuntimeError("dingtalk: inbound handler not configured")
        if not self.app_secret:
            raise RuntimeError("dingtalk: app secret not configured")
        try:
            self._connect(stop, ready)
        finally:
            if stop.is_set():
                _release_slot(self)

    def _connect(self, stop: threading.Event, ready: Callable[[], None]) -> None:
        url = open_stream(self.app_key, self.app_secret)
        try:
            ws = ws_connect(url, open_timeout=10, ping_interval=STREAM_PING_INTERVAL_SEC,
                            ping_timeout=STREAM_PING_TIMEOUT_SEC,
                            close_timeout=STREAM_WRITE_TIMEOUT_SEC, max_size=4 << 20)
        except Exception as error:  # noqa: BLE001
            raise RuntimeError(f"dingtalk stream: dial failed ({type(error).__name__})") from error
        with ws:
            ready()
            while not stop.is_set():
                try:
                    raw = ws.recv(timeout=1.0)
                except TimeoutError:
                    # recv() 等的是应用消息。连接存活由 WebSocket 的 Ping/Pong 判断。
                    continue
                except ConnectionClosed as error:
                    raise RuntimeError(f"dingtalk stream: read: {error}") from error
                if self._frame(ws, raw):
                    return

    def _frame(self, ws: Any, raw: Any) -> bool:
        """处理一帧；返回 True = 钉钉要求断开（换节点），由 Supervisor 立刻重连。"""
        try:
            frame = json_codec.loads(raw)
        except (TypeError, ValueError) as error:
            log.warning("dingtalk stream: malformed frame: %s", error)
            return False
        headers = frame.get("headers") if isinstance(frame.get("headers"), dict) else {}
        kind, topic, mid = frame.get("type"), headers.get("topic"), str(headers.get("messageId") or "")
        if kind == "SYSTEM" and topic == "ping":
            ws.send(_frame_response(mid, str(frame.get("data") or ""), "ok"))
        elif kind == "SYSTEM" and topic == "disconnect":
            return True
        elif kind == "CALLBACK" and topic == BOT_TOPIC:
            try:
                data = json_codec.loads(frame.get("data") or "{}")
            except ValueError as error:
                log.warning("dingtalk stream: decode callback: %s", error)
                data = None
            if isinstance(data, dict):
                self._on_message(data)
            ws.send(_frame_response(mid))  # 先 ack：钉钉不重投机器人消息，引擎去重兜底
        else:
            log.warning("dingtalk stream: unhandled frame type=%s topic=%s", kind, topic)
        return False

    def _on_message(self, data: dict[str, Any]) -> None:
        if not data.get("senderStaffId"):
            log.info("dingtalk: dropped unsupported inbound message msg_type=%s msg_id=%s", data.get("msgtype"),
                     data.get("msgId"))
            return
        assert self.slot is not None
        self.slot.dispatcher.enqueue(_str(data.get("conversationId")), data)

    def run_inbound(self, data: dict[str, Any]) -> None:
        """队列里的一条：群里 @ 了机器人就先查它在群里的名字（去 @ 要用），再翻译、交给引擎。"""
        bot_name, bot_issue = "", ""
        if data.get("conversationType") == CONV_GROUP and data.get("isInAtList"):
            try:
                bot_name = BOT_NAMES.resolve(self.app_key, self.app_secret, _str(data.get("conversationId")))
            except MissingChatManage:
                bot_issue = ISSUE_MISSING_CHAT_MANAGE
                log.debug("dingtalk: Bot name unavailable without qyapi_chat_manage (%s)", self.info.id)
            except Exception as error:  # noqa: BLE001
                log.warning("dingtalk: could not resolve Bot name before normalization: %s", error)
        parsed = parse_message(data, self.info.id, bot_name)
        if parsed is None or self.handler is None:
            return
        msg = parsed.msg
        msg.extra["bot_issue"] = bot_issue
        msg.current_text = parsed.current_text
        if parsed.media:
            refs = parsed.media
            msg.pending_media = len(refs)
            msg.media_loader = lambda: load_images(self.app_key, self.app_secret, refs, msg.message_id)
        try:
            self.handler(msg)
        except Exception as error:  # noqa: BLE001
            log.warning("dingtalk: inbound handler error (%s): %s", self.info.id, error)
            self._notify_issue_dispatch_error(msg)

    def _notify_issue_dispatch_error(self, msg: ce.InboundMessage) -> None:
        """@ 了机器人的 /issue 在引擎里出错：回一句，免得用户以为在办（帧已经 ack，钉钉不会重投）。"""
        if not msg.addressed_to_bot or ce.parse_issue_command(msg.command_text or msg.text) is None:
            return
        out = ce.OutboundMessage(chat_id=msg.chat_id, text=ce.ISSUE_DISPATCH_FAILED_TEXT, chat_type=msg.chat_type,
                                 sender_id=msg.sender_id, quote=msg.text)
        try:
            self.send(out)
        except Exception as error:  # noqa: BLE001
            log.warning("dingtalk: issue dispatch-error reply failed: %s", error)


DISPATCH_DRAIN_TIMEOUT_SEC = 30.0


def _release_slot(channel: "DingTalkChannel") -> None:
    """连接被停掉（断开、换凭证、关平台、进程退出）时：收下的消息跑完再关队列。普通的断线重连不关，保住顺序。"""
    slot = channel.slot
    if slot is None or slot.current is not channel:
        return

    def drain() -> None:
        if not slot.dispatcher.drain_and_close(DISPATCH_DRAIN_TIMEOUT_SEC):
            log.warning("dingtalk: dispatcher drain for %s timed out", channel.info.id)
        with _SLOTS_LOCK:
            if _SLOTS.get(channel.app_key) is slot and slot.current is channel:
                del _SLOTS[channel.app_key]

    threading.Thread(target=drain, name="dingtalk-drain", daemon=True).start()


ce.FACTORIES[TYPE] = DingTalkChannel
ce.VALIDATORS[TYPE] = validate_credentials


# ---------------------------------------------------------------------------
# 机器人身份与群记录（resolvers.go groupPresenceObserver）
# ---------------------------------------------------------------------------


class Presence:
    """调用权限过了、要进对话时记下这个群和机器人在群里的名字；消息写进对话后才累计「被 @ 次数」。"""

    @staticmethod
    def on_route(session: Session, inst: tm.TeamChannelInstallation, msg: ce.InboundMessage) -> None:
        if msg.chat_type != ce.GROUP:
            return
        name, issue = str(msg.extra.get("bot_name") or ""), str(msg.extra.get("bot_issue") or "")
        # 名字查到了才覆盖；问题：这次有问题记这次的，这次查到名字就清掉，都没有就沿用
        if name:
            inst.bot_name = name[:256]
        inst.bot_identity_issue = issue if issue else "" if name else inst.bot_identity_issue
        now, title = iso(), str(msg.extra.get("conversation_title") or "")[:256]
        row = session.get(tm.TeamChannelGroupPresence, (inst.id, msg.chat_id))
        if row is None:
            session.add(tm.TeamChannelGroupPresence(installation_id=inst.id, conversation_id=msg.chat_id[:128],
                                                    space_id=inst.space_id, title=title, mention_count=0,
                                                    created_at=now, updated_at=now))
        elif title and row.title != title:
            row.title, row.updated_at = title, now
        session.flush()

    @staticmethod
    def on_appended(session: Session, inst: tm.TeamChannelInstallation, msg: ce.InboundMessage) -> None:
        if msg.chat_type != ce.GROUP:
            return
        row = session.get(tm.TeamChannelGroupPresence, (inst.id, msg.chat_id))
        if row is not None:
            row.last_active_at = row.updated_at = iso()
            row.mention_count = (row.mention_count or 0) + 1


ce.HOOKS[TYPE] = Presence()

#: 最近这么多天有人 @ 过的群算活跃，默认只列这些（Multica dingTalkActiveGroupWindow）
ACTIVE_GROUP_DAYS = 90
INACTIVE_PAGE_SIZE = 20
INACTIVE_MAX_PAGE = 100


def group_view(row: tm.TeamChannelGroupPresence) -> dict[str, Any]:
    return {"conversation_id": row.conversation_id, "title": row.title, "last_active_at": row.last_active_at,
            "mention_count": row.mention_count}


def list_groups(session: Session, inst_id: str, active_since: str, *, inactive: bool, limit: int,
                offset: int) -> dict[str, Any]:
    """活跃的群全列（按最近活跃排）；不活跃的分页。另给不活跃的群有几个（界面折叠起来）。"""
    G = tm.TeamChannelGroupPresence
    base = select(G).where(G.installation_id == inst_id)
    stale = (G.last_active_at < active_since) | G.last_active_at.is_(None)
    order = (G.last_active_at.is_(None), G.last_active_at.desc(), G.title, G.conversation_id)
    if inactive:
        rows = list(session.scalars(base.where(stale).order_by(*order).offset(offset).limit(limit + 1)))
        nxt = offset + limit if len(rows) > limit else None
        rows = rows[:limit]
    else:
        rows, nxt = list(session.scalars(base.where(G.last_active_at >= active_since).order_by(*order))), None
    inactive_count = len(list(session.scalars(select(G.conversation_id).where(G.installation_id == inst_id, stale))))
    return {"groups": [group_view(r) for r in rows], "inactive_count": inactive_count, "next_offset": nxt}
