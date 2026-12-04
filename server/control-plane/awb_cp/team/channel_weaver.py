"""泛微 E10 渠道适配器（ADR-0043），照 multica fork ``task/weaver`` 的 ``integrations/weaver``。

控制面够不到 E10，所以什么都不往外连：

- 入站：E10 机器人的「自定义回调」直接 POST 到 ``/team/hooks/weaver/callback``，请求头 ``secret`` 就是连接时填的回调密钥，
  按它的哈希认出是哪个连接（E10 后台不显示机器人 id，第一条回调来时才记下机器人 id 和名字）。
- 出站：E10 里部署的桥接插件（``deploy/weaver-bridge``）长轮询 ``/team/hooks/weaver/bridge/poll`` 取指令，
  在 E10 内部调 IM / 文件服务，再把结果 POST 回 ``/team/hooks/weaver/bridge/results``。插件用管理端「聊天工具渠道」里的
  桥接令牌认证，整个平台一个插件。

和 multica 的差别：控制面单进程，指令队列和插件离线时压着的回复都在进程内存里；附件不走它的对象意图台账；
回复和任务结果里带任务深链（``kwork://team/...``，见 channel_engine.issue_label）。
"""

from __future__ import annotations

import base64
import binascii
import dataclasses
import hmac
import logging
import mimetypes
import posixpath
import queue
import threading
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Callable

from fastapi import APIRouter, Body, Header
from fastapi.responses import Response
from sqlalchemy import select

from awb_common import json_codec
from awb_cp.team import channel_engine as ce
from awb_cp.team import models as tm
from awb_cp.team.core import TeamContext, TeamError, TeamNotFound

log = logging.getLogger("awb.team.channel.weaver")

TYPE = "weaver"

# 机器人订阅事件：单聊消息、群里 @ 机器人、群里回复机器人
EVENTS = {"7", "8", "9"}

IM_SEND_SINGLE = "/send/sendSingleMsg"
IM_SEND_GROUP = "/send/sendGroupMsg"
IM_QUERY_MESSAGES = "/msg/batchQueryMsgDetail"
IM_GROUP_MESSAGES = "/ai/getGroupMsgSummary"
IM_GROUP_INFO = "/group/syncGroupInfo"

#: 一条 IM 消息最多多少字（E10 没公布上限，长回复按行切开）
MAX_MESSAGE_CHARS = 4000
#: 单个文件上限：插件把文件 base64 塞在 JSON 里
MAX_FILE_BYTES = 20 << 20

POLL_WAIT_SEC = 25.0
#: 这么久没轮询就算插件离线
ONLINE_GRACE_SEC = 60.0
MAX_COMMANDS_PER_POLL = 16
#: 一条指令等插件回结果的上限
CALL_TIMEOUT_SEC = 20.0
DOWNLOAD_TIMEOUT_SEC = 60.0
#: 回调里读引用消息、群聊记录的上限：回调要等它，缺一块上下文好过消息晚到
CONTEXT_READ_TIMEOUT_SEC = 5.0
#: 插件离线时运行结果最多压这么久，再晚就换成提醒；最多压多少条；隔多久再试
PARK_WINDOW_SEC = 30 * 60.0
MAX_PARKED = 200
PARK_RETRY_SEC = 5.0
#: 一条回复的文件全部发完的上限
ATTACHMENT_BUDGET_SEC = 5 * 60.0

#: 群里 @ 机器人时带上前面多少条聊天；从最近多少条里挑（E10 把机器人回复、系统通知也算进去）
RECENT_CONTEXT_SIZE = 10
RECENT_SCAN_SIZE = 50
#: 最近的聊天里最多带几张图给数字员工（从新到旧），其余留标记
MAX_RECENT_IMAGES = 5
MAX_RECENT_TEXT_CHARS = 1000
#: E10 群消息摘要里图片的样子
RECENT_IMAGE_MARKER = "[img]"
#: chat_history 从群里最近多少条里翻、一页默认 / 最多几条
HISTORY_SCAN_SIZE = 300
HISTORY_DEFAULT_LIMIT = 30
HISTORY_MAX_LIMIT = 50

IMAGE_PLACEHOLDER = "[图片]"
ATTACHMENT_NOTICE_TEXT = "⚠️ 这条回复里有文件没能确认发到泛微，可以在 Kwork 的对话里查看。"
PARKED_EXPIRED_TEXT = "⚠️ 泛微连接中断期间有回复没能及时发到这里，可以在 Kwork 的对话里查看。"


def _file_placeholder(name: str) -> str:
    return f"[文件: {name or '附件'}]"


# ---------------------------------------------------------------------------
# 桥接：控制面和 E10 里插件之间的指令队列（multica weaver/bridge.go）
# ---------------------------------------------------------------------------


class BridgeOffline(RuntimeError):
    """指令没到 E10：插件没在轮询、没取走，或 E10 服务暂时不可用。没执行过，之后重发不会重复。"""


class BridgeFailed(RuntimeError):
    """插件报告指令执行失败。"""


@dataclass
class _Pending:
    done: threading.Event = field(default_factory=threading.Event)
    result: dict[str, Any] | None = None
    taken: bool = False


class Bridge:
    # ponytail: 指令在进程内存里，控制面单进程才成立；多副本要把指令转给持有轮询的那个副本

    def __init__(self) -> None:
        self._queue: queue.Queue[dict[str, Any]] = queue.Queue(maxsize=256)
        self._waiting: dict[str, _Pending] = {}
        self._lock = threading.Lock()
        self._last_poll = 0.0
        self.clock: Callable[[], float] = time.monotonic
        self.poll_wait = POLL_WAIT_SEC

    def online(self) -> bool:
        return self._last_poll > 0 and self.clock() - self._last_poll < ONLINE_GRACE_SEC

    def _seen(self) -> None:
        self._last_poll = self.clock()

    def call(self, cmd: dict[str, Any], *, timeout: float = CALL_TIMEOUT_SEC) -> dict[str, Any]:
        """排一条指令等插件的结果；插件离线立刻报 :class:`BridgeOffline`（运行结果由 :class:`Outbox` 压着重发）。"""
        if not self.online():
            raise BridgeOffline("E10 bridge plugin is offline")
        cmd = {**cmd, "id": uuid.uuid4().hex}
        pending = _Pending()
        with self._lock:
            self._waiting[cmd["id"]] = pending
        try:
            self._queue.put_nowait(cmd)
        except queue.Full as error:
            with self._lock:
                self._waiting.pop(cmd["id"], None)
            raise BridgeOffline("E10 bridge command queue is full") from error
        if not pending.done.wait(timeout):
            with self._lock:
                self._waiting.pop(cmd["id"], None)
                taken = pending.taken
            if not taken:  # 轮询窗口里插件停了：没取走就没执行
                raise BridgeOffline(f"E10 bridge plugin did not pick up {cmd['op']}")
            raise TimeoutError(f"E10 bridge {cmd['op']} timed out")
        with self._lock:
            self._waiting.pop(cmd["id"], None)
        res = pending.result or {}
        if not res.get("ok"):
            kind = BridgeOffline if res.get("unavailable") else BridgeFailed
            raise kind(f"{cmd['op']} {res.get('error') or ''}".strip())
        return res

    def im(self, url: str, param: dict[str, Any], **kw: Any) -> dict[str, Any]:
        """经插件调一次 E10 IM 服务（OaRest.executeIm），返回响应里的 data，``actionMsg.code`` 非 0 抛错。"""
        raw = self.call({"op": "im", "url": url, "param": param}, **kw).get("data") or ""
        try:
            body = json_codec.loads(raw) if isinstance(raw, str) else raw
        except ValueError as error:
            raise BridgeFailed(f"{url}: unreadable IM response") from error
        body = body if isinstance(body, dict) else {}
        action = body.get("actionMsg")
        if isinstance(action, dict) and action.get("code") not in (0, "0", None):
            raise BridgeFailed(f"{url}: IM error {action.get('code')}: {action.get('message') or ''}")
        data = body.get("data")
        return data if isinstance(data, dict) else body

    def _take(self, cmd_id: str) -> bool:
        with self._lock:
            pending = self._waiting.get(cmd_id)
            if pending is not None:
                pending.taken = True
            return pending is not None

    def poll(self) -> list[dict[str, Any]]:
        """插件的长轮询：有指令就返回（最多 16 条），没有就等满轮询窗口返回空。调用方已经放弃的指令不发出去。"""
        self._seen()
        try:
            commands = [self._queue.get(timeout=self.poll_wait)]
        except queue.Empty:
            commands = []
        while commands and len(commands) < MAX_COMMANDS_PER_POLL:
            try:
                commands.append(self._queue.get_nowait())
            except queue.Empty:
                break
        self._seen()
        return [c for c in commands if self._take(c["id"])]

    def deliver(self, result: dict[str, Any]) -> None:
        self._seen()
        with self._lock:
            pending = self._waiting.get(str(result.get("id") or ""))
        if pending is not None:
            pending.result = result
            pending.done.set()


BRIDGE = Bridge()


# ---------------------------------------------------------------------------
# 回调解析（multica weaver/inbound.go）
# ---------------------------------------------------------------------------


def _s(value: Any) -> str:
    """E10 的 id 有时是字符串有时是数字。"""
    if value is None or isinstance(value, bool):
        return ""
    return str(value).strip()


def _present(value: Any) -> bool:
    return _s(value) not in ("", "0")


def _ids(value: Any) -> list[str]:
    items = value if isinstance(value, list) else [value]
    return [_s(v) for v in items if _s(v)]


def _im_message(raw: Any) -> dict[str, Any]:
    """回调和消息详情里的 ``msg``：原始 IM 消息的 JSON 字符串。"""
    if isinstance(raw, dict):
        return raw
    try:
        out = json_codec.loads(raw) if isinstance(raw, str) and raw else {}
    except ValueError:
        return {}
    return out if isinstance(out, dict) else {}


def _parts(msg: dict[str, Any]) -> list[dict[str, Any]]:
    return [p for p in msg.get("dt") or [] if isinstance(p, dict)]


def message_text(msg: dict[str, Any]) -> str:
    """消息自己的文字段。和回调的 ``content`` 不同，它保留换行（/issue 靠换行分标题和描述）。"""
    return "".join(str((p.get("txt") or {}).get("v") or "") for p in _parts(msg) if isinstance(p.get("txt"), dict))


@dataclass(frozen=True)
class WeaverFile:
    file_id: str
    name: str
    mime: str
    size: int
    image: bool

    @property
    def placeholder(self) -> str:
        return IMAGE_PLACEHOLDER if self.image else _file_placeholder(self.name)


def message_files(msg: dict[str, Any]) -> list[WeaverFile]:
    """消息里的图片和文件，按出现顺序。图片的文件 id 只在 src 里，文件 id 和 src 里都有。"""
    out = []
    for part in _parts(msg):
        for key, image in (("img", True), ("file", False)):
            f = part.get(key)
            if not isinstance(f, dict):
                continue
            file_id = _s(f.get("id")) if _present(f.get("id")) else _s(f.get("src")) if _present(f.get("src")) else ""
            if file_id:
                try:
                    size = int(_s(f.get("s")) or 0)
                except ValueError:
                    size = 0
                out.append(WeaverFile(file_id, str(f.get("nm") or ""), str(f.get("t") or ""), size, image))
            break
    return out


def _lead_with_placeholders(files: list[WeaverFile], text: str) -> str:
    return "\n".join([f.placeholder for f in files] + ([text] if text.strip() else []))


@dataclass
class Callback:
    """一条机器人回调翻出来的东西：交给引擎的消息、要下载的附件、要读的上下文。"""

    msg: ce.InboundMessage
    files: list[WeaverFile]
    asker: dict[str, str]
    group_id: str
    quoted_id: str
    robot_uid: str


def parse_callback(cb: Any, installation_id: str) -> Callback | None:
    """``None`` = 这条回调不进引擎：不处理的事件、机器人自己的消息、没有消息 id 或既没字也没文件。"""
    if not isinstance(cb, dict) or _s(cb.get("eventType")) not in EVENTS:
        return None
    msg = _im_message(cb.get("msg"))
    uid = _s(cb.get("user_uid")) or _s(msg.get("suid"))
    cid = _s(cb.get("user_cid")) or _s(msg.get("scid"))
    robot_uid = _s(cb.get("robotUid"))
    msg_ids = _ids(cb.get("msgIds"))
    if not uid or uid == robot_uid or not msg_ids:
        return None
    typed = message_text(msg)
    if not typed.strip():
        typed = str(cb.get("content") or "")
    robot_name = str(cb.get("robotName") or "").strip()
    if robot_name:
        typed = typed.replace("@" + robot_name, "")
    if robot_uid:  # 群回调还会把 @ 写成 ":@<机器人 uid>;"，不去掉的话打头的 /new、/clear 就认不出来
        typed = typed.replace(f":@{robot_uid};", "")
    typed = typed.strip()
    files = message_files(msg)
    if not typed and not files:
        return None

    group_id = _s(cb.get("groupId"))
    group = _s(cb.get("msgSource")) != "0" and _present(group_id)
    # 单聊、私聊发绑定链接都要 cid + uid 才发得出去，所以平台用户 id 用 "cid:uid"
    sender_id = f"{cid}:{uid}" if cid else uid
    rmsg = msg.get("rmsg") if isinstance(msg.get("rmsg"), dict) else {}
    quoted_id = _s(rmsg.get("id")) if _present(rmsg.get("id")) else _s(cb.get("refMsgId")) if _present(
        cb.get("refMsgId")) else ""
    # 写进对话的正文：附件标记打头、再是剥掉 /new、/clear 的原话；指令只认原话（multica fork inboundFromCallback）
    control = ce.parse_control_command(typed)
    inbound = ce.InboundMessage(
        installation_id=installation_id, message_id=msg_ids[0], chat_id=group_id if group else sender_id,
        chat_type=ce.GROUP if group else ce.P2P, sender_id=sender_id,
        text=_lead_with_placeholders(files, control[1] if control else typed), command_text=typed,
        force_fresh=control is not None and control[0] == "clear",
        sender_name=str(msg.get("sname") or ""), addressed_to_bot=True)
    return Callback(msg=inbound, files=files, asker={"cid": cid, "uid": uid}, group_id=group_id if group else "",
                    quoted_id=quoted_id, robot_uid=robot_uid)


# ---------------------------------------------------------------------------
# 回调里补上下文：引用的消息、群里最近的聊天（multica fork weaver/context.go、inbound.go）
# ---------------------------------------------------------------------------


def _read(bridge: Bridge, url: str, param: dict[str, Any]) -> dict[str, Any]:
    return bridge.im(url, param, timeout=CONTEXT_READ_TIMEOUT_SEC)


def _details(bridge: Bridge, msg_ids: list[str], group_id: str, asker: dict[str, str]) -> list[dict[str, Any]]:
    flag = 1 if _present(group_id) else 0
    data = _read(bridge, IM_QUERY_MESSAGES, {
        "msgIds": msg_ids, "user": asker, "msgSource": {"flag": flag, "group_id": group_id, "user": asker}})
    return [d for d in data.get("details") or [] if isinstance(d, dict)]


def _numbered(files: list[WeaverFile], offset: str = "") -> list[tuple[WeaverFile, int]]:
    """打头的附件标记各是正文里第几个同样的标记：``offset`` 是排在它们前面的那段正文。"""
    seen: dict[str, int] = {}
    out = []
    for f in files:
        out.append((f, offset.count(f.placeholder) + seen.get(f.placeholder, 0)))
        seen[f.placeholder] = seen.get(f.placeholder, 0) + 1
    return out


def quoted_block(bridge: Bridge, cb: Callback) -> tuple[str, list[tuple[WeaverFile, int]]]:
    """被引用的那条消息和它的文件。机器人自己说过的话已经在对话里，只有它发的文件才值得再引用。"""
    details = _details(bridge, [cb.quoted_id], cb.group_id, cb.asker)
    if not details:
        return "", []
    d = details[0]
    m = _im_message(d.get("msg"))
    files = message_files(m)
    if _s(d.get("fromUid")) == cb.robot_uid and not files:
        return "", []
    text = message_text(m) or str(d.get("content") or "")
    return ce.format_quoted(str(d.get("senderName") or m.get("sname") or ""), _lead_with_placeholders(files, text)), \
        _numbered(files)


def recent_entries(bridge: Bridge, group_id: str, asker: dict[str, str], scan: int) -> list[dict[str, Any]]:
    """群里最近 ``scan`` 条里人发的消息，旧的在前。E10 的摘要里图片、文件是「[img]」这类标记。"""
    data = _read(bridge, IM_GROUP_MESSAGES, {
        "group_id": group_id, "user": asker,
        # type 4 = 取最近 num 条（机器人回复、系统通知也算）；不带 msgRange E10 会拒绝，也不收游标
        "msgRange": {"type": 4, "num": scan, "mNum": scan, "fNum": 5}})
    raw = data.get("datas") or "[]"
    try:
        entries = json_codec.loads(raw) if isinstance(raw, str) else raw
    except ValueError as error:
        raise BridgeFailed("unreadable group messages") from error
    return [e for e in entries if isinstance(e, dict)] if isinstance(entries, list) else []


def recent_block(bridge: Bridge, cb: Callback) -> tuple[str, list[tuple[WeaverFile, int]]]:
    """@ 机器人之前群里最近的聊天（照 Lark 的 recent_context），去掉这条本身和它引用的那条；
    最新的几张图（最多 5 张）一起带给数字员工，其余留「[图片]」。"""
    skip = {cb.msg.message_id, cb.quoted_id}
    picked = [e for e in recent_entries(bridge, cb.group_id, cb.asker, RECENT_SCAN_SIZE)
              if _s(e.get("m")) not in skip and str(e.get("c") or "").strip()][-RECENT_CONTEXT_SIZE:]
    if not picked:
        return "", []
    with_images, count = [], 0
    for e in reversed(picked):
        if count >= MAX_RECENT_IMAGES:
            break
        n = str(e.get("c")).count(RECENT_IMAGE_MARKER)
        if n:
            with_images.append(_s(e.get("m")))
            count += n
    images: dict[str, list[WeaverFile]] = {}
    if with_images:
        try:
            for d in _details(bridge, with_images, cb.group_id, cb.asker):
                images[_s(d.get("id"))] = [f for f in message_files(_im_message(d.get("msg"))) if f.image]
        except Exception as error:  # noqa: BLE001 - 图读不到就留标记
            log.info("weaver: recent images not read: %s", error)
    out = f'<recent_context count="{len(picked)}">'
    files: list[tuple[WeaverFile, int]] = []
    for e in picked:
        text = str(e.get("c"))
        if len(text) > MAX_RECENT_TEXT_CHARS:
            text = text[:MAX_RECENT_TEXT_CHARS] + "…"
        own = list(images.get(_s(e.get("m")), []))
        parts = text.split(RECENT_IMAGE_MARKER)
        out += f"\n[{e.get('n') or ''}]: {parts[0]}"
        for part in parts[1:]:
            if own and len(files) < MAX_RECENT_IMAGES:  # 记下它是正文里第几个「[图片]」
                files.append((own.pop(0), out.count(IMAGE_PLACEHOLDER)))
            out += IMAGE_PLACEHOLDER + part
    return out + "\n</recent_context>", files


def build_context(bridge: Bridge, cb: Callback) -> tuple[str, bool, list[tuple[WeaverFile, int, ce.MediaOrigin]]]:
    """返回上下文、是否含引用，以及附件及其占位符序号和来源。顺序是最近聊天 → 引用 → 本条消息。"""
    recent, quoted = "", ""
    recent_files: list[tuple[WeaverFile, int]] = []
    quoted_files: list[tuple[WeaverFile, int]] = []
    starts_chat = (ce.parse_control_command(cb.msg.command_text) or ("",))[0] == "new"
    if cb.group_id and not starts_chat:
        try:
            recent, recent_files = recent_block(bridge, cb)
        except Exception as error:  # noqa: BLE001 - 上下文是锦上添花
            log.info("weaver: recent group messages not read: %s", error)
    if cb.quoted_id:
        try:
            quoted, quoted_files = quoted_block(bridge, cb)
        except Exception as error:  # noqa: BLE001
            log.info("weaver: quoted message not read: %s", error)
    context = "\n\n".join(b for b in (recent, quoted) if b)
    quoted_files = [(f, i + recent.count(f.placeholder)) for f, i in quoted_files]
    files: list[tuple[WeaverFile, int, ce.MediaOrigin]] = [
        (f, i, "recent") for f, i in recent_files
    ]
    files.extend((f, i, "quote") for f, i in quoted_files)
    files.extend((f, i, "message") for f, i in _numbered(cb.files, context))
    return context, bool(quoted), files


def download(bridge: Bridge, f: WeaverFile, inline_index: int, origin: ce.MediaOrigin) -> ce.Media | None:
    if f.size > MAX_FILE_BYTES:
        log.warning("weaver: file %s is %d bytes, over the limit", f.file_id, f.size)
        return None
    try:
        res = bridge.call({"op": "download", "file_id": f.file_id}, timeout=DOWNLOAD_TIMEOUT_SEC)
        data = base64.b64decode(str(res.get("data") or ""), validate=True)
    except (BridgeOffline, BridgeFailed, TimeoutError, binascii.Error, ValueError) as error:
        log.warning("weaver: file %s not downloaded: %s", f.file_id, error)
        return None
    if len(data) > MAX_FILE_BYTES:
        return None
    name = _clean_name(f.name or str(res.get("name") or ""))
    mime = f.mime or str(res.get("mime") or "")
    if not mime or mime == "application/octet-stream":
        mime = mimetypes.guess_type(name)[0] or ("image/png" if f.image else "application/octet-stream")
    if not name:
        name = ("weaver-image" if f.image else "weaver-file") + (mimetypes.guess_extension(mime) or "")
    return ce.Media(filename=name, content_type=mime, data=data, placeholder=f.placeholder, inline_index=inline_index,
                    origin=origin)


def _clean_name(name: str) -> str:
    name = posixpath.basename(name.strip().replace("\\", "/"))
    return name if name.strip(".") else ""


class GroupDirectory:
    """管理页上显示的群名（multica fork GroupDirectory）。群名很少改，每次没命中都要经插件读一次 E10。"""

    # ponytail: 进程内存、不过期，群改名后要重启才显示新名字

    def __init__(self) -> None:
        self._names: dict[str, str] = {}

    def lookup(self, group_ids: list[str]) -> dict[str, str]:
        """认得的群名；没缓存的从 E10 读，读不到（插件离线）就只回缓存里有的。"""
        missing = [g for g in group_ids if g not in self._names]
        if missing:
            try:
                data = _read(BRIDGE, IM_GROUP_INFO, {"type": 0, "groups": [{"group_id": g, "client_uc": 0} for g in missing]})
                for d in data.get("datas") or []:
                    info = d.get("groupinfo") if isinstance(d, dict) else None
                    if isinstance(info, dict) and _s(info.get("group_id")) and info.get("name"):
                        self._names[_s(info.get("group_id"))] = str(info["name"])
            except Exception as error:  # noqa: BLE001 - 只是给界面看的名字
                log.info("weaver: group names not read: %s", error)
        return {g: self._names[g] for g in group_ids if g in self._names}


GROUPS = GroupDirectory()


# ---------------------------------------------------------------------------
# 群聊记录：数字员工的 chat_history 在泛微群里实时读（multica fork weaver/history.go）
# ---------------------------------------------------------------------------


def _older(a: str, b: str) -> bool:
    """E10 消息 id 按位数再按字典序比先后。"""
    return len(a) < len(b) if len(a) != len(b) else a < b


def group_history(_info: ce.InstallationInfo, group_id: str, asker_id: str, after: str, before: str,
                  limit: int) -> dict[str, Any]:
    """``after`` 是这段上下文开始的那条（上一次 /new、/clear），更早的不给（multica fork historyPage 的 After）。"""
    entries = recent_entries(BRIDGE, group_id, _user(asker_id), HISTORY_SCAN_SIZE)
    limit = min(limit if limit > 0 else HISTORY_DEFAULT_LIMIT, HISTORY_MAX_LIMIT)
    kept = [e for e in entries if not (after and _older(_s(e.get("m")), after))
            and not (before and not _older(_s(e.get("m")), before))]
    cursor = ""
    if len(kept) > limit:
        kept = kept[-limit:]
        cursor = _s(kept[0].get("m"))
    return {"channel_type": TYPE, "next_cursor": cursor, "messages": [
        {"id": _s(e.get("m")), "role": "user", "author": str(e.get("n") or ""), "author_id": _s(e.get("uid")),
         "text": str(e.get("c") or ""), "ts": _s(e.get("m"))} for e in kept]}


ce.GROUP_HISTORY[TYPE] = group_history


# ---------------------------------------------------------------------------
# 发消息、发文件（multica fork weaver/sender.go、media.go、outbound.go）
# ---------------------------------------------------------------------------


def _user(sender_id: str) -> dict[str, str]:
    cid, _, uid = sender_id.rpartition(":")
    return {"cid": cid, "uid": uid}


def _direct(out: ce.OutboundMessage) -> dict[str, str] | None:
    """私聊的收件人；群里发为 None。"""
    direct = out.direct_user_id or (out.sender_id if out.chat_type == ce.P2P else "")
    if not direct:
        return None
    user = _user(direct)
    if not user["cid"] or not user["uid"]:
        raise RuntimeError("weaver: direct message target has no IM identity")
    return user


def send_params(robot_token: str, out: ce.OutboundMessage) -> list[tuple[str, dict[str, Any]]]:
    """一条出站消息要调哪几次 IM 接口。群里第一段引用原消息、@ 提问的人。"""
    direct = _direct(out)
    calls = []
    for i, chunk in enumerate(ce.split_text(out.text, MAX_MESSAGE_CHARS)):
        param: dict[str, Any] = {"robotToken": robot_token, "txt": chunk, "txtAsMK": 1}
        if direct:
            param["reciver"] = direct  # E10 接口的拼写
            calls.append((IM_SEND_SINGLE, param))
            continue
        param["groupId"] = out.chat_id
        if i == 0 and out.reply_to:
            param["rMsgId"] = out.reply_to
        asker = _user(out.sender_id)
        if i == 0 and out.sender_name and asker["cid"]:
            param["txt"] = f"@{out.sender_name} {chunk}"
            param["atUsers"] = [asker]
        calls.append((IM_SEND_GROUP, param))
    return calls


def image_size(data: bytes) -> tuple[int, int] | None:
    """PNG / GIF / JPEG 的宽高（multica 用 Go image.DecodeConfig 认这三种），认不出为 None。"""
    if data[:8] == b"\x89PNG\r\n\x1a\n" and len(data) >= 24:
        return int.from_bytes(data[16:20], "big"), int.from_bytes(data[20:24], "big")
    if data[:6] in (b"GIF87a", b"GIF89a") and len(data) >= 10:
        return int.from_bytes(data[6:8], "little"), int.from_bytes(data[8:10], "little")
    if data[:2] == b"\xff\xd8":
        i = 2
        while i + 9 < len(data):
            if data[i] != 0xFF:
                return None
            marker, length = data[i + 1], int.from_bytes(data[i + 2:i + 4], "big")
            if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
                return int.from_bytes(data[i + 7:i + 9], "big"), int.from_bytes(data[i + 5:i + 7], "big")
            i += 2 + length
    return None


def file_params(robot_token: str, out: ce.OutboundMessage, file_id: str, name: str, mime: str,
                data: bytes) -> tuple[str, dict[str, Any]]:
    """上传好的文件作为图片消息（宽高认得出时）或文件消息发进会话。"""
    param: dict[str, Any] = {"robotToken": robot_token}
    size = image_size(data) if mime.startswith("image/") else None
    if size is not None:
        param["img"] = {"src": file_id, "nm": name, "t": mime, "s": str(len(data)), "w": str(size[0]), "h": str(size[1])}
    else:
        param["file"] = {"id": file_id, "nm": name, "t": mime, "s": str(len(data))}
    direct = _direct(out)
    if direct:
        param["reciver"] = direct
        return IM_SEND_SINGLE, param
    param["groupId"] = out.chat_id
    return IM_SEND_GROUP, param


class Outbox:
    """运行结果按先后发：插件离线时压着等它回来，压了超过 30 分钟的对话回复换成每个会话一条提醒，
    任务结果直接丢（任务里看得到）。即时回执（绑定链接、建任务确认）不进这里，离线就发不出去。
    （multica fork Outbound.park / drain）"""

    # ponytail: 等着的回复在进程内存里，控制面重启就没了（Kwork 对话里照样看得到）

    def __init__(self) -> None:
        self._cv = threading.Condition()
        self._line: list[object] = []
        self._noticed: set[tuple[str, str]] = set()
        self._dropped: set[object] = set()
        self.clock: Callable[[], float] = time.monotonic
        self.retry_every = PARK_RETRY_SEC

    def send(self, out: ce.OutboundMessage, deliver: Callable[[str], None]) -> None:
        ticket, since = object(), self.clock()
        with self._cv:
            waiting = [t for t in self._line if t not in self._dropped]
            if len(waiting) >= MAX_PARKED:  # 满了丢最旧的（multica fork park）
                log.warning("weaver: parked replies full, dropping the oldest")
                self._dropped.add(waiting[0])
            self._line.append(ticket)
            self._cv.wait_for(lambda: self._line[0] is ticket)
        try:
            self._send(out, deliver, since, ticket)
        finally:
            with self._cv:
                self._line.pop(0)
                self._dropped.discard(ticket)
                if not self._line:
                    self._noticed.clear()
                self._cv.notify_all()

    def _send(self, out: ce.OutboundMessage, deliver: Callable[[str], None], since: float, ticket: object) -> None:
        while True:
            if ticket in self._dropped:
                raise BridgeOffline("too many replies were waiting for the E10 bridge plugin; this one was dropped")
            late = self.clock() - since > PARK_WINDOW_SEC
            key = (out.chat_type, out.direct_user_id or out.chat_id)
            if late and (out.result == "issue" or key in self._noticed):
                raise BridgeOffline("E10 bridge plugin was offline for too long; the reply was not sent")
            try:
                deliver(PARKED_EXPIRED_TEXT if late else out.text)
            except BridgeOffline:
                time.sleep(self.retry_every)
                continue
            if late:
                self._noticed.add(key)
                raise BridgeOffline("E10 bridge plugin was offline for too long; a notice was sent instead")
            return


OUTBOX = Outbox()
#: 同时发文件的回复最多几条：文件整个读进内存，也给文字回复留出插件的处理能力；满了就告诉会话，不排队
_FILE_SLOTS = threading.BoundedSemaphore(2)


class WeaverChannel:
    """连接没有自己的长连接：插件在轮询就算已连接。"""

    issue_results = True

    def __init__(self, info: ce.InstallationInfo, _handler: Any) -> None:
        self.info = info

    @property
    def _token(self) -> str:
        return self.info.secrets.get("robot_token") or ""

    def connect(self, stop: threading.Event, ready: Callable[[], None]) -> None:
        while True:
            if not BRIDGE.online():
                raise RuntimeError("E10 里的桥接插件没有在轮询 Kwork")
            ready()
            if stop.wait(5.0):
                return

    def _text(self, out: ce.OutboundMessage, text: str) -> None:
        for url, param in send_params(self._token, dataclasses.replace(out, text=text)):
            BRIDGE.im(url, param)

    def send(self, out: ce.OutboundMessage) -> str:
        if out.result:
            OUTBOX.send(out, lambda text: self._text(out, text))
        else:
            self._text(out, out.text)
        return ""

    def send_files(self, out: ce.OutboundMessage, files: list[ce.FileRef], read: Callable[[str], bytes]) -> None:
        """回复的文件一个个经插件上传再发进会话；一个失败不挡其余的，会话里只提醒一次。"""
        notice = dataclasses.replace(out, reply_to="", sender_name="", result="")
        if not _FILE_SLOTS.acquire(blocking=False):
            log.warning("weaver: %d reply files shed, every slot busy", len(files))
            self._text(notice, ATTACHMENT_NOTICE_TEXT)
            return
        try:
            deadline, failed = time.monotonic() + ATTACHMENT_BUDGET_SEC, False
            for f in files:
                try:
                    if time.monotonic() > deadline:
                        raise TimeoutError("reply file delivery ran out of time")
                    self._file(out, f, read)
                except Exception as error:  # noqa: BLE001 - 一个文件失败不挡其余的
                    failed = True
                    log.warning("weaver: reply file %s not delivered: %s", f.blob_id, error)
            if failed:
                self._text(notice, ATTACHMENT_NOTICE_TEXT)
        finally:
            _FILE_SLOTS.release()

    def _file(self, out: ce.OutboundMessage, f: ce.FileRef, read: Callable[[str], bytes]) -> None:
        if f.size_bytes > MAX_FILE_BYTES:
            raise ValueError(f"file is {f.size_bytes} bytes, over the {MAX_FILE_BYTES >> 20} MiB limit")
        data = read(f.blob_id)
        if len(data) > MAX_FILE_BYTES:
            raise ValueError(f"file is over the {MAX_FILE_BYTES >> 20} MiB limit")
        mime = f.content_type or mimetypes.guess_type(f.filename)[0] or "application/octet-stream"
        name = _clean_name(f.filename) or "attachment" + (mimetypes.guess_extension(mime) or "")
        # 上传记在提问的人名下（插件没配 kwork.bridge.employee-id 时用它）
        res = BRIDGE.call({"op": "upload", "name": name, "data": base64.b64encode(data).decode("ascii"),
                           "employee_id": _user(out.sender_id)["uid"]}, timeout=DOWNLOAD_TIMEOUT_SEC)
        file_id = _s(res.get("file_id"))
        if not file_id:
            raise BridgeFailed("upload returned no file id")
        BRIDGE.im(*file_params(self._token, out, file_id, name, mime, data))


ce.FACTORIES[TYPE] = WeaverChannel


# ---------------------------------------------------------------------------
# HTTP：机器人回调、桥接插件
# ---------------------------------------------------------------------------


def _learn_robot(ctx: TeamContext, inst_id: str, cb: dict[str, Any]) -> None:
    """记下回调带来的机器人 id 和名字，界面上才认得出是哪个机器人。不动 updated_at（那会让连接重连）。"""
    uid, name = _s(cb.get("robotUid")), str(cb.get("robotName") or "").strip()
    if not uid:
        return
    with ctx.session() as session:
        inst = session.get(tm.TeamChannelInstallation, inst_id)
        if inst is None:
            return
        config = dict(inst.config_json or {})
        if config.get("robot_uid") == uid and inst.bot_name == name:
            return
        config["robot_uid"] = uid
        inst.config_json, inst.bot_name = config, name[:128]


def register(router: APIRouter, ctx: TeamContext, engine: ce.Router) -> None:
    def enabled() -> None:
        if TYPE not in ce.active_types(ctx):
            raise TeamNotFound("weaver channel is not enabled", "team_channel_type_disabled")

    def bridge_auth(authorization: str | None) -> None:
        enabled()
        expected = ctx.service.weaver_bridge_token()
        got = (authorization or "").removeprefix("Bearer ")
        if not expected or not authorization or not hmac.compare_digest(got.encode(), expected.encode()):
            raise TeamError("invalid bridge token", "team_channel_bridge_unauthorized", status=401)

    def match_secret(got: str) -> str | None:
        """回调只带请求头 secret：和每个启用中的泛微连接逐个恒定时间比对（multica fork matchSecret）。"""
        if not got:
            return None
        found = None
        with ctx.session() as session:
            for inst_id, secrets in session.execute(select(
                    tm.TeamChannelInstallation.id, tm.TeamChannelInstallation.secrets_json).where(
                    tm.TeamChannelInstallation.channel_type == TYPE, tm.TeamChannelInstallation.status == "active")):
                want = str((secrets or {}).get("callback_secret") or "")
                if want and hmac.compare_digest(got.encode(), want.encode()):
                    found = inst_id
        return found

    @router.post("/hooks/weaver/callback")
    def weaver_callback(payload: Any = Body(default=None), secret: str | None = Header(default=None)) -> Any:
        enabled()
        inst_id = match_secret(secret or "")
        if inst_id is None:
            raise TeamError("unknown callback secret", "team_channel_callback_unauthorized", status=401)
        if isinstance(payload, dict):
            _learn_robot(ctx, inst_id, payload)
        cb = parse_callback(payload, inst_id)
        if cb is not None:
            if not ce.is_help_command(cb.msg.command_text):
                context, quoted, files = build_context(BRIDGE, cb)
                cb.msg.context, cb.msg.has_selected_context = context, quoted
                if files:  # 身份、成员、调用权限都过了引擎才取（multica fork mediaResolver）
                    cb.msg.pending_media = len(files)
                    cb.msg.media_loader = lambda: [m for m in (download(BRIDGE, *spec) for spec in files) if m is not None]
            engine.handle(cb.msg)
        return {"code": 0}

    @router.get("/hooks/weaver/bridge/poll")
    def bridge_poll(authorization: str | None = Header(default=None)) -> Any:
        bridge_auth(authorization)
        return {"commands": BRIDGE.poll()}

    @router.post("/hooks/weaver/bridge/results")
    def bridge_results(result: dict[str, Any] = Body(...), authorization: str | None = Header(default=None)) -> Any:
        bridge_auth(authorization)
        if not result.get("id"):
            raise TeamError("result id is required", "team_invalid")
        BRIDGE.deliver(result)
        return Response(status_code=204)
