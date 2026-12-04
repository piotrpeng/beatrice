"""泛微 E10 渠道适配器（ADR-0043）：回调翻译、发消息参数、桥接插件往返、回调到回复的整条链路。钉钉见 test_team_channel_dingtalk.py。"""

from __future__ import annotations

import base64
import functools
import json
import re
import threading
import time
from types import SimpleNamespace
from typing import Any

import pytest

from awb_cp.team import channel_dingtalk as dt
from awb_cp.team import channel_engine as ce
from awb_cp.team import channel_weaver as wv
import team_harness
from team_harness import TeamHarness
from test_team_channels import BOTH, _fake_dingtalk, api, setup

SECRET = "weaver-callback-secret"


@pytest.fixture(autouse=True)
def _env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(team_harness, "Settings", functools.partial(team_harness.Settings,
                                                                     public_base_url="http://cp.test/"))
    monkeypatch.setenv("AWB_CHANNEL_TEST", "1")
    monkeypatch.setattr(dt, "http_json", _fake_dingtalk)
    bridge = wv.Bridge()
    bridge.poll_wait = 0.05
    monkeypatch.setattr(wv, "BRIDGE", bridge)
    monkeypatch.setattr(wv, "GROUPS", wv.GroupDirectory())
    monkeypatch.setattr(wv, "OUTBOX", wv.Outbox())


# ---------------------------------------------------------------------------
# 泛微：回调翻译
# ---------------------------------------------------------------------------


def _cb(event: str = "7", text: str = "你好", **extra: Any) -> dict[str, Any]:
    msg = {"sname": "张三", "scid": "c1", "suid": "u1", "dt": [{"txt": {"v": text}}]}
    msg.update(extra.pop("msg", {}))
    return {"robotUid": "r1", "robotName": "小E", "eventType": event, "msgSource": "0", "msgIds": [101],
            "msg": json.dumps(msg), **extra}


def test_weaver_callback_direct_and_group() -> None:
    p2p = wv.parse_callback(_cb(text="第一行\n第二行"), "inst")
    assert p2p is not None and p2p.msg.chat_type == ce.P2P and p2p.msg.chat_id == "c1:u1"
    assert p2p.msg.sender_id == "c1:u1" and p2p.msg.text == "第一行\n第二行" and p2p.msg.message_id == "101"
    # 群里：去掉 @机器人名 和 ":@机器人uid;"，这样打头的 /new 认得出来
    group = wv.parse_callback(_cb("8", "@小E :@r1; /new 换个话题", msgSource=1, groupId=900), "inst")
    assert group.msg.chat_type == ce.GROUP and group.msg.chat_id == "900" and group.msg.command_text == "/new 换个话题"
    assert group.msg.text == "换个话题" and not group.msg.force_fresh
    clear = wv.parse_callback(_cb("8", "@小E /clear 重来", msgSource=1, groupId=900), "inst")
    assert (clear.msg.text, clear.msg.force_fresh) == ("重来", True)
    assert group.msg.addressed_to_bot and group.group_id == "900"
    # 不处理的：群里普通消息事件、机器人自己发的、没消息 id、什么都没有
    assert wv.parse_callback(_cb("104"), "inst") is None
    assert wv.parse_callback(_cb(msg={"suid": "r1"}), "inst") is None
    assert wv.parse_callback({**_cb(), "msgIds": []}, "inst") is None
    assert wv.parse_callback(_cb(text=" "), "inst") is None


def test_weaver_callback_files_and_quote_id() -> None:
    cb = wv.parse_callback(_cb(text="", msg={"dt": [{"img": {"src": 55, "t": "image/png"}},
                                                    {"file": {"id": "66", "src": "66", "nm": "a.pdf", "s": "12"}}],
                                             "rmsg": {"id": 99}}), "inst")
    assert [(f.file_id, f.image, f.name) for f in cb.files] == [("55", True, ""), ("66", False, "a.pdf")]
    # 正文是附件标记打头（multica fork leadWithPlaceholders），指令只认原话
    assert cb.quoted_id == "99" and cb.msg.text == "[图片]\n[文件: a.pdf]" and cb.msg.command_text == ""


def test_weaver_send_params() -> None:
    direct = wv.send_params("tok", ce.OutboundMessage(chat_id="c1:u1", text="hi", sender_id="c1:u1"))
    assert direct == [(wv.IM_SEND_SINGLE, {"robotToken": "tok", "txt": "hi", "txtAsMK": 1,
                                           "reciver": {"cid": "c1", "uid": "u1"}})]
    group = wv.send_params("tok", ce.OutboundMessage(
        chat_id="900", chat_type=ce.GROUP, text="a" * 4500, reply_to="101", sender_id="c1:u1", sender_name="张三"))
    assert [u for u, _ in group] == [wv.IM_SEND_GROUP, wv.IM_SEND_GROUP]
    first, second = group[0][1], group[1][1]
    assert first["rMsgId"] == "101" and first["atUsers"] == [{"cid": "c1", "uid": "u1"}]
    assert first["txt"].startswith("@张三 a") and "rMsgId" not in second and second["groupId"] == "900"
    # 群里的绑定链接私聊发给本人
    link = wv.send_params("tok", ce.OutboundMessage(chat_id="900", chat_type=ce.GROUP, text="x",
                                                    direct_user_id="c1:u1"))
    assert link[0][0] == wv.IM_SEND_SINGLE
    with pytest.raises(RuntimeError, match="IM identity"):
        wv.send_params("tok", ce.OutboundMessage(chat_id="u1", text="x", sender_id="u1"))


# ---------------------------------------------------------------------------
# 泛微：桥接
# ---------------------------------------------------------------------------


class FakePlugin:
    """在后台线程里扮演 E10 里的桥接插件：取指令、按 op 回结果。"""

    def __init__(self, bridge: wv.Bridge, answer: Any = None) -> None:
        self.bridge, self.answer = bridge, answer or (lambda cmd: {"ok": True, "data": '{"actionMsg":{"code":0}}'})
        self.commands: list[dict[str, Any]] = []
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self._loop, daemon=True)

    def __enter__(self) -> "FakePlugin":
        self.bridge.poll()  # 先轮询一次：算在线
        self.thread.start()
        return self

    def __exit__(self, *_: Any) -> None:
        self.stop.set()
        self.thread.join(2)

    def _loop(self) -> None:
        while not self.stop.is_set():
            for cmd in self.bridge.poll():
                self.commands.append(cmd)
                self.bridge.deliver({"id": cmd["id"], **self.answer(cmd)})


def test_bridge_round_trip_offline_and_failures() -> None:
    bridge = wv.Bridge()
    bridge.poll_wait = 0.05
    with pytest.raises(wv.BridgeOffline):
        bridge.im(wv.IM_SEND_SINGLE, {})
    with FakePlugin(bridge, lambda c: {"ok": True, "data": '{"data":{"x":1},"actionMsg":{"code":0}}'}) as plugin:
        assert bridge.im(wv.IM_QUERY_MESSAGES, {"a": 1}) == {"x": 1}
        assert plugin.commands[0]["op"] == "im" and plugin.commands[0]["param"] == {"a": 1}
    with FakePlugin(bridge, lambda c: {"ok": True, "data": '{"actionMsg":{"code":7,"message":"bad"}}'}):
        with pytest.raises(wv.BridgeFailed, match="IM error 7"):
            bridge.im(wv.IM_SEND_GROUP, {})
    with FakePlugin(bridge, lambda c: {"ok": False, "unavailable": True, "error": "instance does not exist"}):
        with pytest.raises(wv.BridgeOffline):
            bridge.call({"op": "im"})


def test_bridge_offline_after_grace() -> None:
    bridge = wv.Bridge()
    now = [1000.0]
    bridge.clock = lambda: now[0]
    bridge.poll_wait = 0.01
    bridge.poll()
    assert bridge.online()
    now[0] += wv.ONLINE_GRACE_SEC + 1
    assert not bridge.online()


def _weaver_setup() -> SimpleNamespace:
    x = setup()
    x.h.ctx.services["channels"].spawn = lambda fn: fn()
    x.winst = api(x, "POST", f"/v1/employees/{x.emp}/channels", x.alice, {
        "channel_type": "weaver", "config": {"robot_token": "robot-tok", "callback_secret": SECRET}})["id"]
    return x


def test_weaver_bridge_endpoints_need_token() -> None:
    x = _weaver_setup()
    c = x.h.client
    assert c.get("/team/hooks/weaver/bridge/poll").status_code == 401
    assert c.get("/team/hooks/weaver/bridge/poll", headers={"Authorization": "Bearer wrong"}).status_code == 401
    auth = {"Authorization": "Bearer " + BOTH["weaver_bridge_token"]}
    r = c.get("/team/hooks/weaver/bridge/poll", headers=auth)
    assert r.status_code == 200 and r.json() == {"commands": []} and wv.BRIDGE.online()
    assert c.post("/team/hooks/weaver/bridge/results", headers=auth, json={"id": "nope", "ok": True}).status_code == 204
    # 平台关掉后插件也取不到活
    x.h.service.set_channel_settings({"weaver": False})
    assert c.get("/team/hooks/weaver/bridge/poll", headers=auth).status_code == 404


def test_weaver_callback_to_reply_through_bridge(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(ce, "display_name", lambda *_: "Alice [图片]")
    x = _weaver_setup()
    c = x.h.client
    assert c.post("/team/hooks/weaver/callback", json=_cb(), headers={"secret": "wrong-secret"}).status_code == 401

    def answer(cmd: dict[str, Any]) -> dict[str, Any]:
        if cmd["op"] == "download":
            return {"ok": True, "data": base64.b64encode(b"PNG!").decode(),
                    "name": f"{cmd['file_id']}.png", "mime": "image/png"}
        if cmd["url"] == wv.IM_QUERY_MESSAGES:
            detail = {"id": 99, "senderName": "李四", "fromUid": "u2",
                      "msg": json.dumps({"dt": [{"txt": {"v": "原话"}}, {"img": {"src": 56}}]})}
            return {"ok": True, "data": json.dumps({"data": {"details": [detail]}, "actionMsg": {"code": 0}})}
        if cmd["url"] == wv.IM_GROUP_MESSAGES:
            datas = [{"m": "98", "n": "王五", "uid": "u3", "c": "前面的话[img]"}, {"m": "102", "n": "张三", "c": "本条"}]
            return {"ok": True, "data": json.dumps({"data": {"datas": json.dumps(datas)}, "actionMsg": {"code": 0}})}
        return {"ok": True, "data": '{"actionMsg":{"code":0}}'}

    with FakePlugin(wv.BRIDGE, answer) as plugin:
        # 第一次：没关联账号 → 私聊发绑定链接；记下机器人 id 和名字
        r = c.post("/team/hooks/weaver/callback", json=_cb(), headers={"secret": SECRET})
        assert r.status_code == 200 and r.json() == {"code": 0}
        sent = [cmd["param"] for cmd in plugin.commands if cmd.get("url") == wv.IM_SEND_SINGLE]
        token = re.search(r"token=([\w-]+)", sent[-1]["txt"]).group(1)
        assert sent[-1]["reciver"] == {"cid": "c1", "uid": "u1"} and sent[-1]["robotToken"] == "robot-tok"
        view = api(x, "GET", f"/v1/employees/{x.emp}/channels", x.alice)
        weaver = next(v for v in view if v["channel_type"] == "weaver")
        assert weaver["bot_name"] == "小E" and weaver["config"]["robot_uid"] == "r1"
        r = c.post("/team/channel-bind", json={"token": token, "username": "alice", "password": "pw-alice"})
        assert r.status_code == 200, r.text
        # /help 直接回到原群，不要求桥接插件先取聊天记录或引用。
        before = len(plugin.commands)
        help_callback = _cb("8", "@小E /help", msgSource=1, groupId=900, msgIds=[103], msg={"rmsg": {"id": 99}})
        assert c.post("/team/hooks/weaver/callback", json=help_callback, headers={"secret": SECRET}).status_code == 200
        help_commands = plugin.commands[before:]
        assert [cmd["url"] for cmd in help_commands] == [wv.IM_SEND_GROUP]
        assert ce.HELP_TEXT in help_commands[0]["param"]["txt"]
        # 群里 @ 它、引用一条消息、带一张图：上下文、附件进对话
        cb = _cb("8", "@小E 看看这个", msgSource=1, groupId=900, msgIds=[102],
                 msg={"dt": [{"txt": {"v": "@小E 看看这个"}}, {"img": {"src": 55}}], "rmsg": {"id": 99}})
        assert c.post("/team/hooks/weaver/callback", json=cb, headers={"secret": SECRET}).status_code == 200
    from awb_cp.team import models as tm
    from sqlalchemy import select

    with x.h.ctx.session() as s:
        message = s.scalars(select(tm.TeamChatMessage).where(tm.TeamChatMessage.role == "user")
                            .order_by(tm.TeamChatMessage.created_at.desc())).first()
        assert "<recent_context count=\"1\">\n[王五]: 前面的话[图片]\n</recent_context>" in message.content
        assert "> **李四:**\n>\n> [引用图片]\n> 原话" in message.content
        assert "attachment://" not in message.content
        assert message.content.endswith("Alice [图片]：看看这个")
        attachments = s.scalars(
            select(tm.TeamAttachment).where(tm.TeamAttachment.chat_message_id == message.id)
            .order_by(tm.TeamAttachment.created_at)
        )
        assert [a.filename for a in attachments] == ["56.png", "55.png"]
        assert message.content.index("recent_context") < message.content.index("李四")
        delivery = s.scalars(select(tm.TeamChannelRunDelivery)).one()
        assert (delivery.chat_type, delivery.sender_id, delivery.sender_name, delivery.reply_to) == \
            ("group", "c1:u1", "张三", "102")
    assert any(cmd["op"] == "download" and cmd["file_id"] == "55" for cmd in plugin.commands)


# ---------------------------------------------------------------------------
# 泛微：照 multica fork 补齐的部分
# ---------------------------------------------------------------------------


def _im_ok(data: Any = None) -> dict[str, Any]:
    return {"ok": True, "data": json.dumps({"data": data or {}, "actionMsg": {"code": 0}})}


PNG = b"\x89PNG\r\n\x1a\n" + b"\x00\x00\x00\rIHDR" + (3).to_bytes(4, "big") + (2).to_bytes(4, "big") + b"\x08\x06"


def test_image_size_png_gif_jpeg() -> None:
    assert wv.image_size(PNG) == (3, 2)
    assert wv.image_size(b"GIF89a" + (5).to_bytes(2, "little") + (4).to_bytes(2, "little")) == (5, 4)
    jpeg = b"\xff\xd8" + b"\xff\xe0" + (4).to_bytes(2, "big") + b"JF" + b"\xff\xc0" + (11).to_bytes(2, "big") + \
        b"\x08" + (7).to_bytes(2, "big") + (9).to_bytes(2, "big") + b"\x03\x00\x00"
    assert wv.image_size(jpeg) == (9, 7)
    assert wv.image_size(b"not an image") is None


def test_recent_and_quoted_images_come_along() -> None:
    """群里最近的聊天里的图（最多 5 张）、引用消息里的文件，跟这条自己的附件一起带给数字员工
    （multica fork recentImageIDs 从新往旧挑出带图的消息，renderRecentContext 再从旧往新填满 5 张）。"""
    recent = [{"m": str(i), "n": f"人{i}", "c": "图[img][img]"} for i in range(1, 5)]

    def answer(cmd: dict[str, Any]) -> dict[str, Any]:
        if cmd["url"] == wv.IM_GROUP_MESSAGES:
            return _im_ok({"datas": json.dumps(recent)})
        ids = cmd["param"]["msgIds"]
        if ids == ["99"]:
            return _im_ok({"details": [{"id": 99, "senderName": "李四", "fromUid": "u2", "msg": json.dumps(
                {"dt": [{"txt": {"v": "看附件"}}, {"file": {"id": "f9", "nm": "q.pdf"}}]})}]})
        return _im_ok({"details": [{"id": i, "msg": json.dumps({"dt": [{"img": {"src": f"{i}a"}}, {"img": {"src": f"{i}b"}}]})}
                                   for i in ids]})

    cb = wv.parse_callback(_cb("8", "@小E 看", msgSource=1, groupId=900, msgIds=[102],
                               msg={"dt": [{"txt": {"v": "@小E 看"}}, {"img": {"src": "own"}}], "rmsg": {"id": 99}}), "i")
    with FakePlugin(wv.BRIDGE, answer):
        context, quoted, files = wv.build_context(wv.BRIDGE, cb)
    assert quoted and "> **李四:**\n>\n> [文件: q.pdf]\n> 看附件" in context
    # 最新的三条消息凑够 5 个图片标记；最早那条和第 6 张留「[图片]」
    # 每个附件记下是正文里第几个同样的标记：最近聊天里最早那条的两张是第 0、1 个「[图片]」；引用的文件、这条自己的图接着数
    assert [(f.file_id, i, origin) for f, i, origin in files] == [
        ("2a", 2, "recent"), ("2b", 3, "recent"), ("3a", 4, "recent"), ("3b", 5, "recent"), ("4a", 6, "recent"),
        ("f9", 0, "quote"), ("own", 8, "message")]
    assert context.count("[图片]") == 8 and context.index("recent_context") < context.index("李四")


def test_media_downloads_only_after_identity_checks() -> None:
    """没关联账号的人发图：只回绑定链接，不经插件下载（multica 在身份、成员、调用权限过了才取附件）。"""
    x = _weaver_setup()
    with FakePlugin(wv.BRIDGE) as plugin:
        cb = _cb(text="", msg={"dt": [{"img": {"src": 55}}]})
        assert x.h.client.post("/team/hooks/weaver/callback", json=cb, headers={"secret": SECRET}).status_code == 200
    assert not any(cmd["op"] == "download" for cmd in plugin.commands)
    assert any(cmd.get("url") == wv.IM_SEND_SINGLE for cmd in plugin.commands)


def test_robot_deduplicated_by_token_and_callback_secret_unique() -> None:
    x = _weaver_setup()
    other = x.h.store.create_user(username="emp-w", password="x", kind="ai")
    from awb_cp.team import models as tm
    from awb_cp.team.core import iso

    with x.h.ctx.session() as s:
        s.add(tm.TeamEmployee(user_id=other["id"], space_id="tsp", owner_id=x.alice["id"], name="Wu", engine="codex",
                              model="m", access="space", starters_json=[], access_members_json=[], custom_env_json={},
                              mcp_config_json={}, created_at=iso(), updated_at=iso()))
        app_id = s.get(tm.TeamChannelInstallation, x.winst).app_id
    assert app_id.startswith("token:") and len(app_id) == 30 and "robot-tok" not in app_id
    path = f"/v1/employees/{other['id']}/channels"
    same_token = api(x, "POST", path, x.alice, {"channel_type": "weaver", "config": {
        "robot_token": "robot-tok", "callback_secret": "another-secret"}}, status=409)
    assert same_token["code"] == "team_channel_app_in_use" and same_token["data"]["field"] == "robot_token"
    same_secret = api(x, "POST", path, x.alice, {"channel_type": "weaver", "config": {
        "robot_token": "robot-tok-2", "callback_secret": SECRET}}, status=409)
    assert same_secret["data"]["field"] == "callback_secret"
    second = api(x, "POST", path, x.alice, {"channel_type": "weaver", "config": {
        "robot_token": "robot-tok-2", "callback_secret": "another-secret"}})
    # 回调按密钥认出是哪个机器人
    with FakePlugin(wv.BRIDGE) as plugin:
        x.h.client.post("/team/hooks/weaver/callback", json=_cb(), headers={"secret": "another-secret"})
    assert [c["param"]["robotToken"] for c in plugin.commands if c.get("url") == wv.IM_SEND_SINGLE] == ["robot-tok-2"]
    assert second["channel_type"] == "weaver"


def _out(**kw: Any) -> ce.OutboundMessage:
    return ce.OutboundMessage(**{"chat_id": "900", "chat_type": ce.GROUP, "text": "答复", "sender_id": "c1:u1",
                                 "result": "chat", **kw})


def test_outbox_keeps_order_while_offline_and_expires_to_one_notice() -> None:
    box = wv.Outbox()
    box.retry_every = 0.01
    now = [0.0]
    box.clock = lambda: now[0]
    online = threading.Event()
    sent: list[str] = []

    def deliver(text: str) -> None:
        if not online.is_set():
            raise wv.BridgeOffline("offline")
        sent.append(text)

    errors: list[str] = []

    def send(out: ce.OutboundMessage) -> None:
        try:
            box.send(out, deliver)
        except wv.BridgeOffline as error:
            errors.append(str(error))

    threads = [threading.Thread(target=send, args=(_out(text=f"第{i}条"),)) for i in range(3)]
    for t in threads:
        t.start()
        import time as _t
        _t.sleep(0.05)  # 按先后排进去
    online.set()
    for t in threads:
        t.join(2)
    assert sent == ["第0条", "第1条", "第2条"] and not errors
    # 压了超过 30 分钟：同一个会话只发一条提醒，任务结果直接丢
    online.clear()
    sent.clear()
    late = [threading.Thread(target=send, args=(o,)) for o in (_out(), _out(), _out(result="issue"))]
    for t in late:
        t.start()
        _t.sleep(0.05)
    now[0] += wv.PARK_WINDOW_SEC + 1
    online.set()
    for t in late:
        t.join(2)
    assert sent == [wv.PARKED_EXPIRED_TEXT] and len(errors) == 3


def test_immediate_replies_fail_fast_when_plugin_offline() -> None:
    ch = wv.WeaverChannel(ce.InstallationInfo("i", "weaver", {}, {"robot_token": "t"}, ""), None)
    with pytest.raises(wv.BridgeOffline):
        ch.send(_out(result=""))


def test_reply_files_upload_then_image_or_file_message() -> None:
    ch = wv.WeaverChannel(ce.InstallationInfo("i", "weaver", {}, {"robot_token": "t"}, ""), None)
    blobs = {"b1": PNG, "b2": b"%PDF", "b3": b"x" * 10}
    files = [ce.FileRef("b1", "图.png", "image/png", len(PNG)), ce.FileRef("b2", "报告.pdf", "application/pdf", 4),
             ce.FileRef("b3", "大.bin", "", wv.MAX_FILE_BYTES + 1)]

    def answer(cmd: dict[str, Any]) -> dict[str, Any]:
        if cmd["op"] == "upload":
            return {"ok": True, "file_id": "fid-" + cmd["name"]}
        return {"ok": True, "data": '{"actionMsg":{"code":0}}'}

    with FakePlugin(wv.BRIDGE, answer) as plugin:
        ch.send_files(_out(reply_to="102", sender_name="张三"), files, blobs.__getitem__)
    uploads = [c for c in plugin.commands if c["op"] == "upload"]
    assert [(u["name"], u["employee_id"], base64.b64decode(u["data"])) for u in uploads] == \
        [("图.png", "u1", PNG), ("报告.pdf", "u1", b"%PDF")]
    msgs = [c["param"] for c in plugin.commands if c["op"] == "im"]
    assert msgs[0]["img"] == {"src": "fid-图.png", "nm": "图.png", "t": "image/png", "s": str(len(PNG)), "w": "3", "h": "2"}
    assert msgs[1]["file"] == {"id": "fid-报告.pdf", "nm": "报告.pdf", "t": "application/pdf", "s": "4"}
    assert msgs[0]["groupId"] == "900"
    # 超限的那个没发出去：会话里提醒一次，不引用、不 @
    assert msgs[2]["txt"] == wv.ATTACHMENT_NOTICE_TEXT and "rMsgId" not in msgs[2] and "atUsers" not in msgs[2]
    assert len(msgs) == 3


def test_issue_from_weaver_reports_each_run_back() -> None:
    """/issue 建的任务每跑完一次，结果（这次运行最后一条评论 + 评论的文件）发回原会话、@ 发起人（multica fork issue_result.go）。"""
    from sqlalchemy import select

    from awb_cp.team import models as tm
    from awb_cp.team.blobs import save_blob
    from awb_cp.team.core import iso, new_id
    x = _weaver_setup()
    with FakePlugin(wv.BRIDGE) as plugin:
        c = x.h.client
        c.post("/team/hooks/weaver/callback", json=_cb(), headers={"secret": SECRET})
        token = re.search(r"token=([\w-]+)", plugin.commands[-1]["param"]["txt"]).group(1)
        assert c.post("/team/channel-bind", json={"token": token, "username": "alice", "password": "pw-alice"}).status_code == 200
        cb = _cb("8", "@小E /issue 修登录\n白屏", msgSource=1, groupId=900, msgIds=[201],
                 msg={"dt": [{"txt": {"v": "@小E /issue 修登录\n白屏"}}]})
        c.post("/team/hooks/weaver/callback", json=cb, headers={"secret": SECRET})
        with x.h.ctx.session() as s:
            issue = s.scalar(select(tm.TeamIssue))
            origin = s.get(tm.TeamChannelIssueOrigin, issue.id)
            assert (origin.external_chat_id, origin.chat_type, origin.sender_id, origin.sender_name) == \
                ("900", "group", "c1:u1", "张三")
            run = s.scalar(select(tm.TeamRun).where(tm.TeamRun.issue_id == issue.id))
            run_id, issue_id = run.id, issue.id
        def comment_then_finish(content: str) -> None:
            polled = c.post("/team/node/v1/poll", json={"resources": None, "runs": []}, headers=x.h.default_node["headers"])
            dispatch = next(cmd["run"] for cmd in polled.json()["result"]["commands"] if cmd["type"] == "run")
            with x.h.ctx.session() as s:
                blob = save_blob(s, x.h.ctx, space_id="tsp", filename="r.pdf", content_type="application/pdf",
                                 data=b"%PDF", created_by_type="employee", created_by_id=x.emp)
                cid = new_id("tcm")
                cm = tm.TeamComment(id=cid, thread_root_id=cid, issue_id=issue_id, space_id="tsp", author_type="employee",
                                    author_id=x.emp, content=content, type="comment", source_run_id=run_id,
                                    created_at=iso(), updated_at=iso())
                s.add(cm)
                s.flush()
                s.add(tm.TeamAttachment(id=new_id("tatt"), space_id="tsp", blob_id=blob.id, comment_id=cm.id,
                                        uploader_type="employee", uploader_id=x.emp, filename="r.pdf",
                                        content_type="application/pdf", size_bytes=4, created_at=iso()))
            x.h.start_dispatch(dispatch, {"work_dir": "/w"})
            assert c.post(f"/team/node/v1/runs/{run_id}/complete", headers=x.h.default_node["headers"],
                          json={"output": "x", "session_id": "s1", "work_dir": "/w"}).status_code == 200

        before = len(plugin.commands)
        comment_then_finish("修好了")
        import time as _t
        deadline = _t.time() + 3
        while _t.time() < deadline and not any(cmd["op"] == "upload" for cmd in plugin.commands[before:]):
            _t.sleep(0.05)
    new = plugin.commands[before:]
    text = next(cmd["param"] for cmd in new if cmd.get("url") == wv.IM_SEND_GROUP and "txt" in cmd["param"])
    assert re.fullmatch(r"@张三 📋 任务 \[S-1\]\(kwork://team/tsp/issues/tiss_\w+\)：修登录\n\n修好了", text["txt"])
    assert text["atUsers"] == [{"cid": "c1", "uid": "u1"}]
    assert "rMsgId" not in text
    assert any(cmd["op"] == "upload" and cmd["name"] == "r.pdf" for cmd in new)


def test_issue_refused_by_engine_reaches_the_bridge(monkeypatch: pytest.MonkeyPatch) -> None:
    """泛微的 /issue 在引擎里被拒：拒绝原因经桥接插件发回 E10（之前异常直接从回调抛出去，什么都不回）。"""
    from awb_cp.team.core import TeamError
    x = _weaver_setup()
    with FakePlugin(wv.BRIDGE) as plugin:
        c = x.h.client
        c.post("/team/hooks/weaver/callback", json=_cb(), headers={"secret": SECRET})
        token = re.search(r"token=([\w-]+)", plugin.commands[-1]["param"]["txt"]).group(1)
        assert c.post("/team/channel-bind", json={"token": token, "username": "alice", "password": "pw-alice"}).status_code == 200

        def no_node(*_a: Any, **_kw: Any) -> None:
            raise TeamError("this digital employee has no execution node", "agent_unavailable", status=422)

        monkeypatch.setattr(ce, "create_issue", no_node)
        cb = _cb("8", "/issue 修登录", msgSource=0, msgIds=[202])  # 另起一个消息 id，不被去重
        assert c.post("/team/hooks/weaver/callback", json=cb, headers={"secret": SECRET}).status_code == 200
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and not any(
                cmd.get("param", {}).get("txt") == ce.AGENT_OFFLINE_TEXT for cmd in plugin.commands):
            time.sleep(0.05)
        assert any(cmd.get("param", {}).get("txt") == ce.AGENT_OFFLINE_TEXT for cmd in plugin.commands)


def test_chat_history_reads_weaver_group_live() -> None:
    """泛微群接着的对话里，chat_history 实时读整个群（含没 @ 机器人的），按消息 id 往前翻页（multica fork history.go）。"""
    from sqlalchemy import select

    from awb_cp.team import chat as chat_mod
    from awb_cp.team import models as tm

    entries = [{"m": str(1000 + i), "n": f"人{i}", "uid": f"u{i}", "c": f"话{i}"} for i in range(5)]
    seen: list[dict[str, Any]] = []

    def answer(cmd: dict[str, Any]) -> dict[str, Any]:
        if cmd.get("url") == wv.IM_GROUP_MESSAGES:
            seen.append(cmd["param"])
            return _im_ok({"datas": json.dumps(entries)})
        if cmd.get("url") == wv.IM_GROUP_INFO:
            return _im_ok({"datas": [{"groupinfo": {"group_id": 900, "name": "研发群"}}]})
        return {"ok": True, "data": '{"actionMsg":{"code":0}}'}

    x = _weaver_setup()
    with FakePlugin(wv.BRIDGE, answer) as plugin:
        c = x.h.client
        c.post("/team/hooks/weaver/callback", json=_cb(), headers={"secret": SECRET})
        token = re.search(r"token=([\w-]+)", plugin.commands[-1]["param"]["txt"]).group(1)
        assert c.post("/team/channel-bind", json={"token": token, "username": "alice", "password": "pw-alice"}).status_code == 200
        cb = _cb("8", "@小E 总结一下", msgSource=1, groupId=900, msgIds=[1005], msg={"dt": [{"txt": {"v": "@小E 总结一下"}}]})
        c.post("/team/hooks/weaver/callback", json=cb, headers={"secret": SECRET})
        with x.h.ctx.session() as s:
            chat = s.get(tm.TeamChat, s.scalar(select(tm.TeamChannelChatBinding.chat_id)))
            page = chat_mod._live_group_history(s, chat, {"limit": 2})
            older = chat_mod._live_group_history(s, chat, {"limit": 2, "before": page["next_cursor"]})
        # 管理页列出机器人聊过的群和群名（multica fork GroupDirectory）
        weaver = next(v for v in api(x, "GET", f"/v1/employees/{x.emp}/channels", x.alice) if v["channel_type"] == "weaver")
        assert weaver["groups"] == [{"group_id": "900", "name": "研发群"}]
    assert [m["id"] for m in page["messages"]] == ["1003", "1004"] and page["next_cursor"] == "1003"
    assert page["has_more"] and page["messages"][0] == {"id": "1003", "role": "user", "author": "人3", "author_id": "u3",
                                                         "text": "话3", "ts": "1003"}
    assert [m["id"] for m in older["messages"]] == ["1001", "1002"]
    assert seen[-1]["user"] == {"cid": "c1", "uid": "u1"} and seen[-1]["msgRange"]["num"] == wv.HISTORY_SCAN_SIZE


def test_group_history_starts_at_the_context_boundary() -> None:
    entries = [{"m": str(1000 + i), "n": f"人{i}", "c": f"话{i}"} for i in range(5)]
    info = ce.InstallationInfo("i", "weaver", {}, {}, "")
    with FakePlugin(wv.BRIDGE, lambda cmd: _im_ok({"datas": json.dumps(entries)})):
        page = wv.group_history(info, "900", "c1:u1", "1002", "", 10)
        older = wv.group_history(info, "900", "c1:u1", "1002", "1004", 10)
    assert [m["id"] for m in page["messages"]] == ["1002", "1003", "1004"]
    assert [m["id"] for m in older["messages"]] == ["1002", "1003"]


def test_outbox_full_drops_the_oldest(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(wv, "MAX_PARKED", 2)
    box = wv.Outbox()
    box.retry_every = 0.01
    online = threading.Event()
    sent: list[str] = []
    dropped: list[str] = []

    def deliver(text: str) -> None:
        if not online.is_set():
            raise wv.BridgeOffline("offline")
        sent.append(text)

    def send(text: str) -> None:
        try:
            box.send(_out(text=text), deliver)
        except wv.BridgeOffline:
            dropped.append(text)

    import time as _t
    threads = [threading.Thread(target=send, args=(f"第{i}条",)) for i in range(3)]
    for t in threads:
        t.start()
        _t.sleep(0.05)
    online.set()
    for t in threads:
        t.join(2)
    assert dropped == ["第0条"] and sent == ["第1条", "第2条"]
