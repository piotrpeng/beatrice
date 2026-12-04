"""钉钉适配器接上引擎（ADR-0043，照 Multica integrations/dingtalk）：连接时校验凭证、群里去 @、群记录、表情回执、
图片在校验通过后才下载、近期钉群接口。开放平台的 HTTP 换成假的，记下每次调用。"""

from __future__ import annotations

import json
import re
from typing import Any

import pytest
from sqlalchemy import select

from awb_cp.team import channel_dingtalk as dt
from awb_cp.team import channel_engine as ce
from awb_cp.team import models as tm
from awb_cp.team.core import iso, iso_after
from test_team_channels import _env, api, finish, setup  # noqa: F401 - _env 是 autouse fixture

PNG = b"\x89PNG\r\n\x1a\n" + b"\0" * 32


class FakeDingTalk:
    """假的开放平台：换令牌、发消息、表情、群里的机器人、图片下载地址。"""

    def __init__(self) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.bot_name = "小钉"
        self.bot_error: tuple[int, dict[str, Any]] | None = None
        self.token_ok = True

    def __call__(self, url: str, body: dict[str, Any], headers: dict[str, str]) -> tuple[int, dict[str, Any]]:
        path = url.removeprefix(dt.API_BASE)
        self.calls.append((path, body))
        if path == "/v1.0/oauth2/accessToken":
            return (200, {"accessToken": "tok", "expireIn": 7200}) if self.token_ok else \
                (400, {"code": "invalidClientId", "message": "bad app key"})
        if path == "/v1.0/robot/groups/robots/query":
            if self.bot_error:
                return self.bot_error
            return 200, {"chatbotInstanceVOList": [{"robotCode": "other", "name": "别的"},
                                                   {"robotCode": body and "ak-1", "name": self.bot_name}]}
        if path == "/v1.0/robot/messageFiles/download":
            return 200, {"downloadUrl": "https://files.example/" + body["downloadCode"]}
        if path.startswith("/v1.0/robot/emotion/"):
            return 200, {"success": True}
        return 200, {"processQueryKey": "k"}

    def sent(self) -> list[dict[str, Any]]:
        out = []
        for path, body in self.calls:
            if path in ("/v1.0/robot/oToMessages/batchSend", "/v1.0/robot/groupMessages/send"):
                out.append({"path": path, **body, **json.loads(body["msgParam"])})
        return out

    def emotions(self) -> list[tuple[str, str, str]]:
        return [(p.rsplit("/", 1)[-1], b["emotionName"], b["openMsgId"]) for p, b in self.calls
                if p.startswith("/v1.0/robot/emotion/")]


@pytest.fixture
def fake(monkeypatch: pytest.MonkeyPatch) -> FakeDingTalk:
    f = FakeDingTalk()
    monkeypatch.setattr(dt, "http_json", f)
    monkeypatch.setattr(dt, "fetch_public", lambda url: PNG)
    monkeypatch.setattr(dt, "BOT_NAMES", dt.BotNameResolver())
    dt._tokens.clear()
    dt._SLOTS.clear()
    return f


def connect(x: Any) -> dt.DingTalkChannel:
    x.ding = api(x, "POST", f"/v1/employees/{x.emp}/channels", x.alice,
                 {"channel_type": "dingtalk", "config": {"app_key": "ak-1", "app_secret": "sk-1"}})["id"]
    engine = x.h.ctx.services["channels"]
    with x.h.ctx.session() as s:
        info = engine.supervisor.info(s.get(tm.TeamChannelInstallation, x.ding))
    return dt.DingTalkChannel(info, engine.handle)


def callback(text: str = "你好", *, mid: str, group: bool = False, at: bool = True, sender: str = "staff-alice",
             **extra: Any) -> dict[str, Any]:
    data = {"conversationId": "cid-g" if group else "cid-p", "conversationType": "2" if group else "1",
            "conversationTitle": "研发群" if group else "", "senderStaffId": sender, "senderNick": "爱丽丝",
            "msgId": mid, "msgtype": "text", "text": {"content": text}, "isInAtList": at, "chatbotUserId": "bot"}
    data.update(extra)
    return data


def bind(x: Any, fake: FakeDingTalk, channel: dt.DingTalkChannel, sender: str = "staff-alice") -> None:
    channel.run_inbound(callback("hello", mid="m-bind-" + sender, sender=sender))
    prompt = fake.sent()[-1]
    assert prompt["path"] == "/v1.0/robot/oToMessages/batchSend" and prompt["userIds"] == [sender]
    assert prompt["text"].startswith("👋 和我对话前，先把你的钉钉账号关联到 Kwork：[关联账号](http://cp.test/")
    token = re.search(r"token=([\w-]+)", prompt["text"]).group(1)
    r = x.h.client.post("/team/channel-bind", json={"token": token, "username": "alice", "password": "pw-alice"})
    assert r.status_code == 200, r.text


def user_messages(x: Any) -> list[tm.TeamChatMessage]:
    with x.h.ctx.session() as s:
        rows = list(s.scalars(select(tm.TeamChatMessage).where(tm.TeamChatMessage.role == "user")
                              .order_by(tm.TeamChatMessage.created_at)))
        s.expunge_all()
        return rows


def test_connect_validates_credentials_live(fake: FakeDingTalk) -> None:
    x = setup()
    fake.token_ok = False
    r = api(x, "POST", f"/v1/employees/{x.emp}/channels", x.alice,
            {"channel_type": "dingtalk", "config": {"app_key": "ak-1", "app_secret": "bad"}}, status=400)
    assert r["code"] == "team_channel_credentials_invalid" and "bad app key" in json.dumps(r, ensure_ascii=False)
    fake.token_ok = True
    connect(x)
    assert ("/v1.0/oauth2/accessToken", {"appKey": "ak-1", "appSecret": "sk-1"}) in fake.calls


def test_group_mention_presence_reactions_and_reply(fake: FakeDingTalk) -> None:
    x = setup()
    channel = connect(x)
    bind(x, fake, channel)
    # 群里 @ 机器人：按它在群里的名字去掉 @，消息进对话，贴「收到」，记下这个群
    channel.run_inbound(callback("@小钉 帮我看看 @小钉同学", mid="m-g1", group=True))
    msg = user_messages(x)[-1]
    assert msg.content == "Alice：帮我看看 @小钉同学"
    assert fake.emotions() == [("reply", "收到", "m-g1")]
    with x.h.ctx.session() as s:
        inst = s.get(tm.TeamChannelInstallation, x.ding)
        assert (inst.bot_name, inst.bot_identity_issue) == ("小钉", "")
        group = s.get(tm.TeamChannelGroupPresence, (x.ding, "cid-g"))
        assert (group.title, group.mention_count) == ("研发群", 1) and group.last_active_at
        run = s.scalar(select(tm.TeamRun).where(tm.TeamRun.chat_id == msg.chat_id))
    # 跑完：回复引用提问原话发进群，撤掉「收到」、贴「Done」
    finish(x, run.id, "看完了")
    reply = fake.sent()[-1]
    assert reply["path"] == "/v1.0/robot/groupMessages/send" and reply["openConversationId"] == "cid-g"
    assert reply["text"] == "> 帮我看看 @小钉同学\n\n---\n\n看完了" and reply["title"] == "看完了"
    assert fake.emotions()[1:] == [("recall", "收到", "m-g1"), ("reply", "Done", "m-g1")]
    # 没 @ 的群消息不进引擎的对话，也不算一次被 @
    channel.run_inbound(callback("闲聊", mid="m-g2", group=True, at=False))
    with x.h.ctx.session() as s:
        assert s.get(tm.TeamChannelGroupPresence, (x.ding, "cid-g")).mention_count == 1


def test_failed_run_recalls_ack_without_done(fake: FakeDingTalk) -> None:
    x = setup()
    channel = connect(x)
    bind(x, fake, channel)
    channel.run_inbound(callback("干活", mid="m-p1"))
    with x.h.ctx.session() as s:
        run = s.scalar(select(tm.TeamRun).where(tm.TeamRun.chat_id == user_messages(x)[-1].chat_id))
    finish(x, run.id, "boom", status="fail")
    assert fake.sent()[-1]["text"] == "⚠️ boom" and fake.sent()[-1]["userIds"] == ["staff-alice"]
    assert fake.emotions() == [("reply", "收到", "m-p1"), ("recall", "收到", "m-p1")]


def test_missing_chat_manage_permission_recorded(fake: FakeDingTalk) -> None:
    x = setup()
    channel = connect(x)
    bind(x, fake, channel)
    fake.bot_error = (403, {"code": dt.PERMISSION_DENIED_CODE, "message": "需要 qyapi_chat_manage 权限"})
    channel.run_inbound(callback("@小钉 在吗", mid="m-g1", group=True))
    with x.h.ctx.session() as s:
        inst = s.get(tm.TeamChannelInstallation, x.ding)
        assert (inst.bot_name, inst.bot_identity_issue) == ("", dt.ISSUE_MISSING_CHAT_MANAGE)
    view = next(c for c in api(x, "GET", f"/v1/employees/{x.emp}/channels", x.alice) if c["id"] == x.ding)
    assert view["bot_identity_issue"] == dt.ISSUE_MISSING_CHAT_MANAGE and view["bound_user_ids"] == ["staff-alice"]
    # 关联的平台账号只给能管的人看
    bob_view = next(c for c in api(x, "GET", f"/v1/employees/{x.emp}/channels", x.bob) if c["id"] == x.ding)
    assert bob_view["bound_user_ids"] == []


def test_images_downloaded_only_after_checks(fake: FakeDingTalk) -> None:
    x = setup()
    channel = connect(x)
    picture = {"msgtype": "picture", "content": {"downloadCode": "dc-1"}}
    channel.run_inbound(callback(mid="m-pic0", **picture))  # 没关联：不下载
    assert not [p for p, _ in fake.calls if p == "/v1.0/robot/messageFiles/download"]
    bind(x, fake, channel)
    channel.run_inbound(callback(mid="m-pic1", **picture))
    msg = user_messages(x)[-1]
    with x.h.ctx.session() as s:
        blobs = list(s.scalars(select(tm.TeamBlob).where(tm.TeamBlob.filename == "dingtalk-image-1.png")))
    assert len(blobs) == 1 and blobs[0].content_type == "image/png"
    assert msg.content == ""
    with x.h.ctx.session() as s:
        attachment = s.scalars(select(tm.TeamAttachment).where(tm.TeamAttachment.chat_message_id == msg.id)).one()
    assert attachment.blob_id == blobs[0].id
    # /issue 没带标题却带了图：提示要连同图片重发，也不下载
    downloads = len([p for p, _ in fake.calls if p == "/v1.0/robot/messageFiles/download"])
    channel.run_inbound(callback(mid="m-pic2", msgtype="richText", content={"richText": [
        {"text": "/issue"}, {"type": "picture", "downloadCode": "dc-2"}]}))
    assert fake.sent()[-1]["text"] == ce.ISSUE_USAGE_WITH_MEDIA_TEXT
    assert len([p for p, _ in fake.calls if p == "/v1.0/robot/messageFiles/download"]) == downloads


def test_quoted_and_current_images_are_attachments(fake: FakeDingTalk) -> None:
    x = setup()
    channel = connect(x)
    bind(x, fake, channel)
    channel.run_inbound(callback(mid="m-quote-image", msgtype="richText", content={
        "richText": [{"text": "比较一下"}, {"type": "picture", "downloadCode": "current"}],
        "isReplyMsg": True, "repliedMsg": {"msgType": "richText", "senderNick": "Bob", "content": {
            "richText": [{"type": "picture", "downloadCode": "quoted"}, {"text": "原话"}],
        }},
    }))
    msg = user_messages(x)[-1]
    assert msg.content == "> **Bob:**\n>\n> [引用图片]\n> 原话\n\n比较一下"
    with x.h.ctx.session() as s:
        attachments = list(s.scalars(
            select(tm.TeamAttachment).where(tm.TeamAttachment.chat_message_id == msg.id)
            .order_by(tm.TeamAttachment.created_at)
        ))
    assert [a.filename for a in attachments] == ["dingtalk-image-1.png", "dingtalk-image-2.png"]
    assert all(a.content_type == "image/png" for a in attachments)


def test_issue_dispatch_error_notice(fake: FakeDingTalk, monkeypatch: pytest.MonkeyPatch) -> None:
    x = setup()
    channel = connect(x)

    def boom(_msg: ce.InboundMessage) -> ce.Result:
        raise RuntimeError("db down")

    channel.handler = boom
    channel.run_inbound(callback("/issue 修登录", mid="m-i1"))
    assert fake.sent()[-1]["text"] == ce.ISSUE_DISPATCH_FAILED_TEXT
    sent = len(fake.sent())
    channel.run_inbound(callback("普通消息", mid="m-i2"))  # 不是 /issue：不出声
    assert len(fake.sent()) == sent


def test_issue_refused_by_engine_says_why(fake: FakeDingTalk, monkeypatch: pytest.MonkeyPatch) -> None:
    """/issue 在引擎里被拒（员工没有节点）：回的是「不在线」，不是「内部出错」。"""
    from awb_cp.team.core import TeamError

    x = setup()
    channel = connect(x)
    bind(x, fake, channel)

    def no_node(*_a: Any, **_kw: Any) -> None:
        raise TeamError("this digital employee has no execution node", "agent_unavailable", status=422)

    monkeypatch.setattr(ce, "create_issue", no_node)
    channel.run_inbound(callback("/issue 修登录", mid="m-i3"))
    assert fake.sent()[-1]["text"] == ce.AGENT_OFFLINE_TEXT


def test_groups_list_inactive_and_forget(fake: FakeDingTalk) -> None:
    x = setup()
    connect(x)
    old = iso_after(-(dt.ACTIVE_GROUP_DAYS + 1) * 86400)
    with x.h.ctx.session() as s:
        for cid, title, at, n in (("c-new", "新群", iso(), 3), ("c-old", "老群", old, 1), ("c-none", "", None, 0)):
            s.add(tm.TeamChannelGroupPresence(installation_id=x.ding, conversation_id=cid, space_id="tsp", title=title,
                                              last_active_at=at, mention_count=n, created_at=iso(), updated_at=iso()))
    path = f"/v1/channels/{x.ding}/groups"
    active = api(x, "GET", path, x.bob)
    assert [g["conversation_id"] for g in active["groups"]] == ["c-new"] and active["inactive_count"] == 2
    assert active["groups"][0]["mention_count"] == 3 and active["next_offset"] is None
    page = api(x, "GET", path + "?activity=inactive&limit=1", x.bob)
    assert [g["conversation_id"] for g in page["groups"]] == ["c-old"] and page["next_offset"] == 1
    assert [g["conversation_id"] for g in api(x, "GET", path + "?activity=inactive&limit=1&offset=1", x.bob)["groups"]] \
        == ["c-none"]
    api(x, "GET", path + "?activity=all", x.bob, status=400)
    api(x, "GET", path + "?activity=inactive&limit=101", x.bob, status=400)
    api(x, "GET", path, x.zed, status=404)
    # 忘记：普通成员不行，团队空间管理员可以；只删记录，下次被 @ 又会出现
    api(x, "DELETE", f"{path}/c-old", x.bob, status=403)
    api(x, "DELETE", f"{path}/c-old", x.carol)
    api(x, "DELETE", f"{path}/c-old", x.carol, status=404)
    assert api(x, "GET", path, x.bob)["inactive_count"] == 1


def test_inbound_job_deadline_bounds_network_calls() -> None:
    """一条收到的消息最多处理 120 秒（Multica dispatchJobTimeout）：网络调用的超时不超过剩下的时间，用完就报超时。"""
    import time as _t

    from awb_cp.team import channel_dingtalk as dtm

    seen: list[float] = []
    d = dtm.Dispatcher(lambda job: seen.append(dtm._budget(dtm.HTTP_TIMEOUT_SEC)))
    d.enqueue("c1", {"msgId": "m1"})
    assert d.drain_and_close(2) and seen == [dtm.HTTP_TIMEOUT_SEC]
    assert dtm._budget(5.0) == 5.0  # 不在处理收到的消息时不受限
    dtm._JOB.deadline = _t.monotonic() + 2
    try:
        assert dtm._budget(10.0) <= 2
        dtm._JOB.deadline = _t.monotonic() - 1
        with pytest.raises(TimeoutError):
            dtm._budget(10.0)
    finally:
        dtm._JOB.deadline = None
