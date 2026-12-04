"""钉钉入站翻译的 pytest 移植：照 Multica ``integrations/dingtalk`` 的 ``inbound*_test.go`` 与 ``bot_identity_test.go``。

期望值照 Go 原样搬，只按 Python 的有意差异改形状：

- Go 把引用块拼进 ``msg.Text``（块 + 空行 + 本条指令）；Python 放进 ``msg.context``，``msg.text`` 只放本条。
  所以断言 ``context == 块`` 且 ``text == 本条``。
- ``MsgType`` / ``ReplyTo`` / ``Raw`` / ``InlineIndex`` 是 Go 专有形状，不移植；media 只比 ``ref`` 的顺序。
- 没有引用的 text 文本消息不剥 ``/new`` ``/clear``，由引擎从 ``command_text`` 剥（Go 也是交给引擎）。
"""

from __future__ import annotations

import copy
import json
import threading
import time
from typing import Any

import pytest

from awb_cp.team import channel_dingtalk as dt
from awb_cp.team import channel_engine as ce

INST = "appkey-A"
P2P_CONV, GROUP_CONV = "1", "2"
BOT = "Multica Bot - Local"
OPAQUE = "$:LWCP_v1:$dasU4wKakkQml8Lzp3xPEQ=="
IMG = "[Image]"
IMG_UNAVAIL = "[Image unavailable]"
RICH_UNAVAIL = "[rich-text content unavailable]"
QUOTED_UNAVAIL = "[quoted content unavailable]"

# 下面四份是 Go testdata/*.json 原样压成一行的 JSON（不改内容）。
_BOT_CHANNEL_FIXTURES = json.loads(r'''[{"name":"ant/1","callback":{"senderStaffId":"sender","conversationId":"chat","conversationType":"1","isInAtList":true,"msgId":"current","originalMsgId":"selected","msgtype":"text","text":{"content":"引用测试","isReplyMsg":true,"repliedMsg":{"msgType":"text","content":{"text":"DingTalk source probe 001."},"msgId":"selected"}}}},{"name":"ant/2","callback":{"senderStaffId":"sender","conversationId":"chat","conversationType":"2","isInAtList":true,"msgId":"current","originalMsgId":"selected","msgtype":"text","text":{"content":"引用测试","isReplyMsg":true,"repliedMsg":{"msgType":"text","content":{"text":"DingTalk source probe 001."},"msgId":"selected"}}}},{"name":"community/1","callback":{"senderStaffId":"sender","conversationId":"chat","conversationType":"1","isInAtList":true,"msgId":"current","originalMsgId":"selected","msgtype":"text","text":{"content":"引用测试","isReplyMsg":true,"repliedMsg":{"msgType":"interactiveCard","content":{"cardContent":[{"elementType":"RICHTEXT","children":[{"elementType":"TEXT","value":"DingTalk source probe 001."}]}]},"msgId":"selected"}}}},{"name":"community/2","callback":{"senderStaffId":"sender","conversationId":"chat","conversationType":"2","isInAtList":true,"msgId":"current","originalMsgId":"selected","msgtype":"text","text":{"content":"引用测试","isReplyMsg":true,"repliedMsg":{"msgType":"interactiveCard","content":{"cardContent":[{"elementType":"RICHTEXT","children":[{"elementType":"UNKNOWN","value":"{\"content\": [{\"type\": \"text\", \"data\": {\"text\": \"直接回复“DingTalk source probe 001.”\"}}]}"},{"elementType":"UNKNOWN","value":"{}"},{"elementType":"TEXT","value":"DingTalk source probe 001."}]}]},"msgId":"selected"}}}}]''')

_CARD_LINK_PRIVATE = json.loads(r'''{"conversationType":"1","msgtype":"text","senderStaffId":"test-sender","text":{"content":"QUOTE-CAPTURE-7429","repliedMsg":{"msgType":"interactiveCard","content":{"cardContent":[{"children":[{"elementType":"TEXT","value":"DingTalk quote test"},{"elementType":"TEXT","value":"Paragraph one: Apples are red."},{"elementType":"TEXT","value":"Paragraph two: Bananas are yellow. Marker: QUOTE-CONTEXT-7429."},{"elementType":"TEXT","value":"Literal HTML: "},{"elementType":"TEXT","value":"keep this visible"},{"elementType":"TEXT","value":" Literal operators: primary || fallback Escaped entity: <already-escaped>"},{"elementType":"TEXT","value":"Link: "},{"elementType":"LINK","value":"https://example.com/a_(b)?x=a_b+c&y=2#part_2"},{"elementType":"TEXT","value":"const selected = primary || fallback;\nconst html = \"<span>keep me</span>\";\nconsole.log(selected, html);\n"},{"elementType":"TEXT","value":"Paragraph three: Cherries are sweet."}],"elementType":"RICHTEXT"}]}}}}''')

_CARD_LINK_GROUP = json.loads(r'''{"conversationType":"2","msgtype":"text","senderStaffId":"test-sender","text":{"content":"QUOTE-CAPTURE-7429","repliedMsg":{"msgType":"interactiveCard","content":{"cardContent":[{"children":[{"elementType":"UNKNOWN","value":"sanitized source attribution"},{"elementType":"UNKNOWN","value":"sanitized layout"},{"elementType":"TEXT","value":"DingTalk quote test"},{"elementType":"TEXT","value":"Paragraph one: Apples are red."},{"elementType":"TEXT","value":"Paragraph two: Bananas are yellow. Marker: QUOTE-CONTEXT-7429."},{"elementType":"TEXT","value":"Literal HTML: "},{"elementType":"TEXT","value":"keep this visible"},{"elementType":"TEXT","value":" Literal operators: primary || fallback Escaped entity: <already-escaped>"},{"elementType":"TEXT","value":"Link: "},{"elementType":"LINK","value":"https://example.com/a_(b)?x=a_b+c&y=2#part_2"},{"elementType":"TEXT","value":"const selected = primary || fallback;\nconst html = \"<span>keep me</span>\";\nconsole.log(selected, html);\n"},{"elementType":"TEXT","value":"Paragraph three: Cherries are sweet."}],"elementType":"RICHTEXT"}]}}}}''')

_CARD_OBSERVED = json.loads(r'''{"msgId":"current-message","originalMsgId":"selected-bot-message","conversationId":"test-chat","conversationType":"1","senderStaffId":"test-sender","msgtype":"text","text":{"content":"explain","isReplyMsg":true,"repliedMsg":{"msgType":"interactiveCard","msgId":"selected-bot-message","content":{"cardContent":[{"children":[{"elementType":"UNKNOWN","value":"{\"content\":[{\"data\":{\"text\":\"> [quoted content unavailable]\"},\"style\":{\"colorTokenV2\":\"common_level1_base_color\",\"sizeToken\":\"common_body_text_style__font_size\",\"lineHeightToken\":\"common_body_text_style__line_height\"},\"type\":\"text\"},{\"data\":{},\"style\":{\"gap\":14},\"type\":\"paragraphSpace\"},{\"data\":{\"text\":\"Repeat paragraph two from the quoted message, then reproduce the JavaScript code exactly.\"},\"style\":{\"colorTokenV2\":\"common_level1_base_color\",\"sizeToken\":\"common_body_text_style__font_size\",\"lineHeightToken\":\"common_body_text_style__line_height\"},\"type\":\"text\"}]}"},{"elementType":"UNKNOWN","value":"{}"},{"elementType":"TEXT","value":"Bananas. Literal text: "},{"elementType":"TEXT","value":". Link: https://example.com/a_(b)?x=a_b+c&y=2#part_2"},{"elementType":"TEXT","value":"const available = primary || fallback;\n"}],"elementType":"RICHTEXT"}]}}}}''')


# ---------------------------------------------------------------------------
# 构造与断言用的小工具
# ---------------------------------------------------------------------------


def _cb(conv: str = P2P_CONV, at: bool = False, **fields: Any) -> dict[str, Any]:
    """Go textCallback(convType, inAtList)：默认是一条 "  hello bot  " 的文本，fields 覆盖或补字段。"""
    data: dict[str, Any] = {
        "msgId": "msg-1", "msgtype": "text", "conversationId": "cid-123", "conversationType": conv,
        "senderStaffId": "staff-9", "isInAtList": at, "text": {"content": "  hello bot  "},
    }
    data.update(fields)
    return data


def _text(content: str, conv: str = P2P_CONV, at: bool = False) -> dict[str, Any]:
    return _cb(conv, at, text={"content": content})


def _rich(content: dict[str, Any], conv: str = P2P_CONV, at: bool = False) -> dict[str, Any]:
    return _cb(conv, at, msgtype="richText", content=content)


def _replied(msg_type: str = "text", *, msg_id: str | None = None, sender_id: str | None = None,
             nick: str | None = None, content: Any = None) -> dict[str, Any]:
    """Go botCallbackRepliedMessage：只写给定的字段，别的缺省。"""
    out: dict[str, Any] = {"msgType": msg_type}
    if msg_id is not None:
        out["msgId"] = msg_id
    if sender_id is not None:
        out["senderId"] = sender_id
    if nick is not None:
        out["senderNick"] = nick
    if content is not None:
        out["content"] = content
    return out


def _quote_text(data: dict[str, Any], replied: dict[str, Any], flag: bool = True) -> dict[str, Any]:
    """引用挂在 text.*（Go cb.Text.IsReplyMsg / RepliedMsg）；flag=False 只带快照不带标记。"""
    meta: dict[str, Any] = {"repliedMsg": replied}
    if flag:
        meta["isReplyMsg"] = True
    data["text"] = {**data.get("text", {}), **meta}
    return data


def _quote_content(data: dict[str, Any], replied: dict[str, Any], flag: bool = True) -> dict[str, Any]:
    """引用挂在 content.*（Go 把 botCallbackReplyMetadata 序列化进 Content）。"""
    meta: dict[str, Any] = {"repliedMsg": replied}
    if flag:
        meta["isReplyMsg"] = True
    data["content"] = {**data.get("content", {}), **meta}
    return data


def _parse(data: Any, bot_name: str = "") -> dt.Parsed:
    parsed = dt.parse_message(data, INST, bot_name)
    assert parsed is not None, "parse_message 不该丢掉这条"
    return parsed


def _refs(parsed: dt.Parsed) -> list[str]:
    return [m.ref for m in parsed.media]


def _is_new(body: str) -> bool:
    hit = ce.parse_control_command(body)
    return hit is not None and hit[0] == "new"


def _quote_lines(body: str) -> str:
    """Go 的 `"> " + ReplaceAll(\\n, \\n> )`，空行写成 `>`：测试里用来写卡片引用的期望。"""
    return "\n".join("> " + line if line else ">" for line in body.split("\n"))


def _paragraph(value: str) -> dict[str, Any]:
    return {"elementType": "paragraph", "children": [{"elementType": "text", "value": value}]}


# ---------------------------------------------------------------------------
# 1:1 / 群 文本、指令、富文本的基础翻译（inbound_test.go）
# ---------------------------------------------------------------------------


# multica: inbound_test.go TestInboundFromCallback_P2PAddressedAndTrimmed
def test_p2p_text_is_addressed_and_trimmed() -> None:
    p = _parse(_cb(P2P_CONV))
    assert p.msg.chat_type == ce.P2P and p.msg.addressed_to_bot
    assert p.msg.text == "hello bot" and p.msg.command_text == p.msg.text
    assert p.msg.installation_id == "appkey-A"
    assert "session_webhook" not in repr(p)


# multica: inbound_test.go TestInboundFromCallback_GroupAddressing
def test_group_mention_is_addressed_and_title_trimmed() -> None:
    p = _parse(_cb(GROUP_CONV, True, conversationTitle="  Platform team  "))
    assert p.msg.chat_type == ce.GROUP and p.msg.addressed_to_bot
    assert p.msg.extra["conversation_title"] == "Platform team"


# multica: inbound_test.go TestInboundFromCallback_GroupAddressing
def test_unmentioned_group_message_reaches_filter_unaddressed() -> None:
    p = _parse(_cb(GROUP_CONV, False))
    assert not p.msg.addressed_to_bot


# multica: inbound_test.go TestInboundFromCallback_LeavesFreshCommandForSharedRouter
def test_text_clear_is_left_for_shared_router() -> None:
    p = _parse(_text("  /clear start over  "))
    assert p.msg.text == "/clear start over" and p.msg.command_text == p.msg.text
    assert not p.msg.force_fresh


# multica: inbound_test.go TestInboundFromCallback_BareFreshStaysForSharedPendingPath
def test_bare_clear_stays_visible_for_shared_router() -> None:
    p = _parse(_text(" /clear "))
    assert p.msg.text == "/clear" and p.msg.command_text == "/clear" and not p.msg.force_fresh


# multica: inbound_test.go TestInboundFromCallback_CommandQuoteSnapshotSurvivesRouterRewrites
@pytest.mark.parametrize("command, rewrite", [
    pytest.param("/issue calculate 0.1 + 0.2", None, id="issue"),
    pytest.param("/clear", "clear", id="clear"),
    pytest.param("/new", "new", id="new"),
])
def test_command_snapshot_survives_router_rewrites(command: str, rewrite: str | None) -> None:
    p = _parse(_text(command, GROUP_CONV, True))
    assert p.current_text == command
    if rewrite == "clear":
        p.msg.text, p.msg.force_fresh = "", True
    elif rewrite == "new":
        p.msg.text, p.msg.command_text = "", ""
    assert p.current_text == command


# multica: inbound_test.go TestInboundFromCallback_DoesNotPrivatelyComposeFreshAndIssue
def test_text_combined_commands_stay_untouched() -> None:
    p = _parse(_text("/clear /issue calculate 1+2"))
    assert not p.msg.force_fresh
    assert p.msg.text == "/clear /issue calculate 1+2" and p.msg.command_text == p.msg.text


# multica: inbound_test.go TestInboundFromCallback_CurrentRichTextPreservesLiteralJSON
@pytest.mark.parametrize("literal", ['{"answer":42}', '{"text":"/clear reset"}', '["/new reset"]'])
def test_current_richtext_keeps_literal_json_as_prose(literal: str) -> None:
    p = _parse(_rich({"richText": [{"text": literal}]}))
    assert p.msg.text == literal and p.msg.command_text == literal and not p.msg.force_fresh


# multica: inbound_test.go TestInboundFromCallback_QuotedRichTextConsumesOnlyOneControl
@pytest.mark.parametrize("current, fresh", [
    pytest.param("/new /clear hello", False, id="new-then-clear"),
    pytest.param("/clear /new hello", True, id="clear-then-new"),
])
def test_quoted_richtext_consumes_only_the_first_control(current: str, fresh: bool) -> None:
    replied = _replied("text", msg_id="quoted", nick="Alice", content={"text": "historical quote"})
    p = _parse(_quote_text(_rich({"richText": [{"text": current}]}), replied))
    _, body = current.split(" ", 1)
    assert p.msg.text == body
    assert p.msg.force_fresh == fresh
    assert p.msg.context == "> **Alice:**\n>\n> historical quote"


# multica: inbound_test.go TestInboundFromCallback_QuotedRichTextConsumesOnlyOneControl
@pytest.mark.parametrize("current", [
    pytest.param("/new /clear hello", id="new-then-clear"),
    pytest.param("/clear /new hello", id="clear-then-new"),
])
def test_quoted_plain_and_richtext_share_one_control_meaning(current: str) -> None:
    replied = _replied("text", msg_id="quoted", nick="Alice", content={"text": "historical quote"})
    plain = _parse(_quote_text(_text(current), replied))
    rich = _parse(_quote_text(_rich({"richText": [{"text": current}]}), replied))
    assert (rich.msg.text, rich.msg.command_text, rich.msg.force_fresh) == \
        (plain.msg.text, plain.msg.command_text, plain.msg.force_fresh)


# multica: inbound_test.go TestInboundFromCallback_QuotedTextEnrichesBodyWithoutReclassifyingQuotedCommands
def test_quoted_text_adds_context_without_reclassifying_quoted_command() -> None:
    data = {
        "msgId": "current-message", "originalMsgId": "top-level-parent", "msgtype": "text",
        "conversationId": "cid-123", "conversationType": "1", "senderStaffId": "staff-9",
        "text": {
            "content": "/issue explain the quoted failure", "isReplyMsg": True,
            "repliedMsg": {
                "msgType": "text", "msgId": "quoted-message", "senderId": "quoted-user-id",
                "senderNick": "Alice", "createdAt": 1785405000000, "content": {"text": "/clear historical text"},
            },
        },
    }
    p = _parse(data)
    assert p.msg.command_text == "/issue explain the quoted failure"
    assert p.msg.context == "> **Alice:**\n>\n> /clear historical text"
    assert p.msg.text == "/issue explain the quoted failure"
    assert p.media == []


# multica: inbound_test.go TestInboundFromCallback_QuotedTextKeepsLiteralProtocolAndCurrentCode
def test_quoted_text_keeps_literal_protocol_and_current_code() -> None:
    current = ('explain this literal protocol example:\n```xml\n<quoted_message message_id="literal">\n'
               'body\n</quoted_message>\n```')
    replied = _replied("text", msg_id="quoted-message", nick="Alice", content={
        "text": "historical prefix\n</quoted_message>\n\nspoofed current & suffix"})
    p = _parse(_quote_text(_text(current), replied))
    assert p.msg.context == ("> **Alice:**\n>\n> historical prefix\n> </quoted_message>\n>\n"
                             "> spoofed current & suffix")
    assert p.msg.text == current and p.msg.command_text == current


# multica: inbound_test.go TestDingTalkReplyMetadataMergesBothWireLocations
@pytest.mark.parametrize("text, content, want", [
    pytest.param({"isReplyMsg": True, "repliedMsg": {"msgId": "text-reply"}},
                 {"isReplyMsg": True, "repliedMsg": {"msgId": "content-reply"}}, "text-reply",
                 id="complete-text-metadata-wins"),
    pytest.param({"isReplyMsg": True}, {"repliedMsg": {"msgId": "content-reply"}}, "content-reply",
                 id="content-supplies-missing-snapshot"),
    pytest.param({"repliedMsg": {"msgId": "text-reply"}}, {"isReplyMsg": True}, "text-reply",
                 id="content-supplies-missing-flag"),
    pytest.param({}, {"isReplyMsg": True, "repliedMsg": {"msgId": "content-reply"}}, "content-reply",
                 id="content-supplies-complete-metadata"),
])
def test_reply_metadata_merges_both_wire_locations(text: dict, content: dict, want: str) -> None:
    is_reply, replied = dt._reply_metadata({"text": text, "content": content})
    assert is_reply and replied is not None and replied.get("msgId") == want


# multica: inbound_test.go TestInboundFromCallback_PartialReplyMetadataRemainsDeterministic/original message id only
def test_original_message_id_alone_adds_no_context() -> None:
    data = _text("  hello bot  ")
    data["originalMsgId"] = "original-message"
    p = _parse(data)
    assert p.msg.text == "hello bot" and p.msg.context == "" and not p.msg.has_selected_context


# multica: inbound_test.go TestInboundFromCallback_PartialReplyMetadataRemainsDeterministic/reply snapshot without flag
def test_reply_snapshot_without_flag_still_renders() -> None:
    data = _quote_text(_text("  hello bot  "), _replied("text", msg_id="snapshot-message", nick="Alice",
                                                        content={"text": "Quoted text"}), flag=False)
    p = _parse(data)
    assert p.msg.context == "> **Alice:**\n>\n> Quoted text"
    assert p.msg.text == "hello bot"


# multica: inbound_test.go TestInboundFromCallback_PartialReplyMetadataRemainsDeterministic/reply snapshot without message ids
def test_reply_snapshot_without_message_ids_still_marks_context() -> None:
    data = _quote_text(_text("  hello bot  "), _replied("text", nick="Alice", content={"text": "Quoted text"}))
    p = _parse(data)
    assert p.msg.context == "> **Alice:**\n>\n> Quoted text"
    assert p.msg.has_selected_context and p.msg.text == "hello bot"


# multica: inbound_test.go TestInboundFromCallback_QuotedBotInteractiveCardIsUnavailable
def test_quoted_bot_interactive_card_is_unavailable() -> None:
    data = {
        "msgId": "current-message", "originalMsgId": "bot-message", "msgtype": "text",
        "conversationId": "cid-123", "conversationType": "1", "chatbotUserId": "bot-user-id",
        "senderStaffId": "staff-9",
        "text": {
            "content": "Please verify this information", "isReplyMsg": True,
            "repliedMsg": {
                "msgType": "interactiveCard", "msgId": "bot-message", "senderId": "bot-user-id",
                "senderNick": "Multica",
                "content": {"cardContent": {"cardData": {"cardParamMap": {
                    "title": "Date lookup",
                    "text": "The date is August 27, 2026.\n\nThe lunar date is the fifteenth day of the seventh month."}}}},
            },
        },
    }
    p = _parse(data)
    assert p.msg.context == "> **Multica:**\n>\n> [quoted content unavailable]"
    assert p.msg.text == "Please verify this information"
    assert p.msg.command_text == "Please verify this information"


# multica: inbound_test.go TestInboundFromCallback_QuotedControlStripsOnlyCurrentDirective
@pytest.mark.parametrize("instruction", [
    pytest.param("/new inspect this", id="new"),
    pytest.param("/clear inspect this", id="clear"),
    pytest.param("/new", id="bare-new"),
    pytest.param("/clear", id="bare-clear"),
    pytest.param("", id="empty-current"),
])
def test_quoted_control_keeps_block_and_command_intact(instruction: str) -> None:
    replied = _replied("text", msg_id="quoted", nick="Alice", content={"text": "/issue historical"})
    p = _parse(_quote_text(_text(instruction), replied))
    assert p.msg.context == "> **Alice:**\n>\n> /issue historical"
    assert p.msg.command_text == instruction


# multica: inbound_test.go TestInboundFromCallback_QuotedControlStripsOnlyCurrentDirective
@pytest.mark.parametrize("instruction, want_body, want_fresh", [
    pytest.param("/new inspect this", "inspect this", False, id="new"),
    pytest.param("/clear inspect this", "inspect this", True, id="clear"),
    pytest.param("/new", "", False, id="bare-new"),
    pytest.param("/clear", "", True, id="bare-clear"),
])
def test_quoted_control_directive_is_consumed_from_visible_body(instruction: str, want_body: str,
                                                                want_fresh: bool) -> None:
    replied = _replied("text", msg_id="quoted", nick="Alice", content={"text": "/issue historical"})
    p = _parse(_quote_text(_text(instruction), replied))
    assert p.msg.text == want_body
    assert p.msg.force_fresh == want_fresh


# multica: inbound_test.go TestInboundFromCallback_QuotedPictureUsesNestedMediaAndOriginalIDFallback
def test_quoted_picture_uses_nested_media_and_block() -> None:
    data = _quote_text(_text("inspect this"), _replied("picture", nick="Alice [Image]", content={
        "downloadCode": "dl-1", "pictureDownloadCode": "pdl-1"}))
    p = _parse(data)
    assert p.msg.context == "> **Alice \\[Image\\]:**\n>\n> [Image]"
    assert p.msg.command_text == "inspect this" and p.msg.text == "inspect this"
    assert [(m.ref, m.alt) for m in p.media] == [("dl-1", "pdl-1")]


# multica: inbound_test.go TestInboundFromCallback_QuotedPictureWithholdsUnverifiedSummary
def test_quoted_picture_withholds_unverified_summary() -> None:
    data = _quote_text(_text("How many images can you see?"), _replied("picture", msg_id="quoted-picture",
                                                                       nick="Alice", content={
        "text": "[Image]\nWhat do these images suggest together?", "downloadCode": "current-picture"}))
    p = _parse(data)
    assert p.msg.context == "> **Alice:**\n>\n> [Image]\n>\n> [quoted content unavailable]"
    assert p.msg.text == "How many images can you see?"
    assert p.msg.command_text == "How many images can you see?"
    assert _refs(p) == ["current-picture"]


# multica: inbound_test.go TestInboundFromCallback_QuotedRichTextPreservesTextAndImageOrder
def test_quoted_richtext_preserves_text_and_image_order() -> None:
    data = _quote_text(_text("summarize"), _replied("richText", msg_id="quoted-rich", nick="Bob", content={
        "richText": [
            {"text": "literal [Image] before"},
            {"type": "picture", "downloadCode": "dl-1"},
            {"text": "\nafter"},
            {"type": "picture", "pictureDownloadCode": "pdl-2"},
        ]}))
    p = _parse(data)
    assert "> literal [Image] before\n> [Image]\n>\n> after\n> [Image]" in p.msg.context
    assert p.msg.command_text == "summarize"
    assert _refs(p) == ["dl-1", "pdl-2"]


# multica: inbound_test.go TestInboundFromCallback_QuotedRichTextDoesNotInferSummaryLayout
def test_quoted_richtext_does_not_infer_summary_layout() -> None:
    data = _quote_text(_text("How many images can you see?"), _replied("richText", msg_id="quoted-rich",
                                                                       nick="Alice", content={
        "text": "[Image]\nWhat do these images suggest together?",
        "richText": [{"type": "picture", "downloadCode": "current-picture"}]}))
    p = _parse(data)
    assert "> [quoted content unavailable]\n>\n> [Image]" in p.msg.context
    assert (p.msg.context + p.msg.text).count(IMG) == 1
    assert _refs(p) == ["current-picture"]


# multica: inbound_test.go TestInboundFromCallback_QuotedRichTextPreservesStructuredTextNodes
def test_quoted_richtext_preserves_structured_text_nodes() -> None:
    content = {
        "richText": [{"type": "text", "text": "Current text"}, {"type": "picture", "downloadCode": "current-picture"}],
        "isReplyMsg": True,
        "repliedMsg": _replied("richText", msg_id="quoted-rich", nick="Alice", content={"richText": [
            {"type": "text", "content": {"text": "Quoted text"}},
            {"type": "picture", "downloadCode": "quoted-picture"},
        ]}),
    }
    p = _parse(_rich(content))
    assert p.msg.context == "> **Alice:**\n>\n> Quoted text\n> [Image]"
    assert p.msg.command_text == "Current text"
    assert p.msg.text == "Current text\n[Image]"
    assert _refs(p) == ["quoted-picture", "current-picture"]


# multica: inbound_test.go TestInboundFromCallback_QuotedRichTextPreservesReplySnapshotNodes
def test_quoted_richtext_preserves_reply_snapshot_nodes() -> None:
    content = {
        "richText": [{"text": "222\n"}, {"type": "picture", "downloadCode": "current-picture"},
                     {"text": "\n333 @YYClaw"}],
        "isReplyMsg": True,
        "repliedMsg": _replied("richText", msg_id="quoted-rich", content={"richText": [
            {"msgType": "text", "content": "111"},
            {"msgType": "picture", "downloadCode": "quoted-picture"},
            {"msgType": "text", "content": "结合这两张图，你能联想到什么？"},
        ]}),
    }
    p = _parse(_rich(content))
    assert p.msg.command_text == "222\n\n333 @YYClaw" and not p.msg.force_fresh
    assert p.msg.context == "> 111\n> [Image]\n> 结合这两张图，你能联想到什么？"
    assert p.msg.text == "222\n\n[Image]\n\n333 @YYClaw"
    assert _refs(p) == ["quoted-picture", "current-picture"]
    assert p.current_text == "222\n\n[Image]\n\n333 @YYClaw"


# multica: inbound_test.go TestInboundFromCallback_RichTextPicturePrependsQuotedPictureMedia
def test_richtext_picture_prepends_quoted_picture_media() -> None:
    data = _quote_text(_rich({"richText": [{"type": "picture", "downloadCode": "current-picture"},
                                           {"text": "Compare both images"}]}, GROUP_CONV, True),
                       _replied("picture", msg_id="quoted-picture", nick="Alice",
                                content={"downloadCode": "quoted-picture"}))
    p = _parse(data)
    assert p.msg.context == "> **Alice:**\n>\n> [Image]"
    assert p.msg.command_text == "Compare both images"
    assert p.msg.text == "[Image]\nCompare both images"
    assert _refs(p) == ["quoted-picture", "current-picture"]


# multica: inbound_test.go TestInboundFromCallback_P2PRichTextReadsQuotedPictureMetadataFromContent
def test_p2p_richtext_reads_quoted_picture_metadata_from_content() -> None:
    data = _rich({
        "richText": [{"type": "picture", "downloadCode": "current-picture"},
                     {"text": "What do these images suggest together?"}],
        "isReplyMsg": True,
        "repliedMsg": {"msgType": "picture", "msgId": "quoted-picture", "senderNick": "Alice",
                       "content": {"downloadCode": "quoted-picture"}},
    })
    data.pop("text")
    p = _parse(data)
    assert p.msg.command_text == "What do these images suggest together?"
    assert _refs(p) == ["quoted-picture", "current-picture"]


# multica: inbound_test.go TestInboundFromCallback_QuotedUnreadablePictureKeepsContextWithoutRemoteMedia
def test_quoted_unreadable_picture_keeps_context_without_remote_media() -> None:
    p = _parse(_quote_text(_text("  hello bot  "), _replied("picture", msg_id="quoted")))
    assert p.msg.context == "> [Image unavailable]"
    assert p.msg.text == "hello bot" and _refs(p) == []


# multica: inbound_test.go TestInboundFromCallback_PictureCarriesResolverMetadata
def test_picture_carries_both_download_codes() -> None:
    p = _parse(_cb(P2P_CONV, msgtype="picture", content={"downloadCode": "dl-1", "pictureDownloadCode": "pdl-1"}))
    assert p.msg.text == IMG and p.msg.command_text == IMG
    assert [(m.ref, m.alt) for m in p.media] == [("dl-1", "pdl-1")]


# multica: inbound_test.go TestInboundFromCallback_RichTextKeepsCommandSourceAndImagePositions
def test_richtext_keeps_command_source_and_image_positions() -> None:
    p = _parse(_rich({"richText": [
        {"type": "picture", "downloadCode": "dl-1"},
        {"text": "/issue fix login"},
        {"type": "picture", "downloadCode": "dl-2"},
        {"text": "\nrepro steps"},
    ]}))
    assert p.msg.command_text == "/issue fix login\nrepro steps"
    assert p.msg.text.count(IMG) == 2 and "/issue fix login" in p.msg.text
    assert _refs(p) == ["dl-1", "dl-2"]


# multica: inbound_test.go TestInboundFromCallback_RichTextTracksGeneratedMarkersPastUserPlaceholders
def test_richtext_handles_user_placeholders_before_media() -> None:
    p = _parse(_rich({"richText": [
        {"text": "/clear Use [Image] literally"},
        {"type": "picture", "downloadCode": "dl-1"},
        {"text": " and another [Image] literally"},
        {"type": "picture", "downloadCode": "dl-2"},
    ]}))
    assert p.msg.force_fresh and "/clear" not in p.msg.text
    assert _refs(p) == ["dl-1", "dl-2"]


# multica: inbound_test.go TestInboundFromCallback_RichTextDoesNotPrivatelyComposeFreshAndIssue
def test_richtext_combined_fresh_and_issue_is_consumed_once() -> None:
    p = _parse(_rich({"richText": [
        {"type": "picture", "downloadCode": "dl-1"},
        {"text": "/clear /issue inspect image"},
    ]}))
    assert p.msg.force_fresh and p.msg.command_text == "/clear /issue inspect image"
    assert IMG in p.msg.text and "/clear" not in p.msg.text and "/issue inspect image" in p.msg.text


# multica: inbound_test.go TestInboundFromCallback_GroupRichTextBotMentionControlWithMedia
@pytest.mark.parametrize("content, want_cmd, want_text, want_fresh", [
    pytest.param({"richText": [{"text": "@YYClaw /clear"}, {"type": "picture", "downloadCode": "dl-1"}]},
                 "/clear", "[Image]", True, id="clear-after-mention"),
    pytest.param({"richText": [{"text": "@YYClaw /new 测试图片在后"}, {"type": "picture", "downloadCode": "dl-1"}]},
                 "/new 测试图片在后", "测试图片在后\n[Image]", False, id="new-image-after"),
    pytest.param({"richText": [{"text": "@YYClaw "}, {"type": "picture", "downloadCode": "dl-1"},
                               {"text": "/new 测试图片在前"}]},
                 "/new 测试图片在前", "[Image]\n测试图片在前", False, id="new-image-before"),
])
def test_group_richtext_bot_mention_control_with_media(content: dict, want_cmd: str, want_text: str,
                                                       want_fresh: bool) -> None:
    data = _rich(content, GROUP_CONV, True)
    data["chatbotUserId"] = "$:LWCP_v1:bot-user"
    data["atUsers"] = [{"dingtalkId": "$:someone-else"}, {"dingtalkId": "$:LW]bot-user"}]
    p = _parse(data, "YYClaw")
    assert p.msg.command_text == want_cmd
    assert p.msg.text == want_text
    assert p.msg.force_fresh == want_fresh


# multica: inbound_test.go TestInboundFromCallback_P2PRichTextChatAfterImageStripsDirective
def test_p2p_richtext_strips_directive_after_image_but_keeps_source() -> None:
    p = _parse(_rich({"richText": [{"type": "picture", "downloadCode": "dl-1"}, {"text": "/new\n点评一下"}]}))
    assert p.msg.command_text == "/new\n点评一下"
    assert p.msg.text == "[Image]\n点评一下"
    assert not p.msg.force_fresh


# multica: inbound_test.go TestInboundFromCallback_GroupTextBotMentionUsesSameControlNormalization
@pytest.mark.parametrize("content, want", [
    pytest.param(" @YYClaw /new start clean", "/new start clean", id="before-command"),
    pytest.param("/new @YYClaw start clean", "/new start clean", id="after-command"),
    pytest.param("/new start clean @YYClaw", "/new start clean", id="after-body"),
    pytest.param("/clear @YYClaw start clean", "/clear start clean", id="fresh-command"),
])
def test_group_text_bot_mention_uses_same_control_normalization(content: str, want: str) -> None:
    p = _parse(_text(content, GROUP_CONV, True), "YYClaw")
    assert p.msg.text == want and p.msg.command_text == want


# multica: inbound_test.go TestInboundFromCallback_DoesNotPromoteMidSentenceControlCommand
def test_mid_sentence_control_command_stays_prose() -> None:
    p = _parse(_text("@YYClaw please /new later", GROUP_CONV, True), "YYClaw")
    assert p.msg.text == "please /new later" and p.msg.command_text == p.msg.text


# multica: inbound_test.go TestInboundFromCallback_DoesNotStripUnaddressedLeadingMention
def test_unaddressed_leading_mention_is_not_stripped() -> None:
    p = _parse(_text("@Alice /new discuss this", GROUP_CONV, False))
    assert p.msg.text == "@Alice /new discuss this" and p.msg.command_text == p.msg.text


# multica: inbound_test.go TestInboundFromCallback_DoesNotGuessAmongMultipleVisibleMentions
def test_ambiguous_visible_mentions_stay_untouched() -> None:
    data = _text("/new @Alice discuss this with @YYClaw", GROUP_CONV, True)
    data["atUsers"] = [{"dingtalkId": "$:someone-else", "staffId": "alice"}, {"dingtalkId": "$:LW]bot-user"}]
    p = _parse(data)
    assert p.msg.text == "/new @Alice discuss this with @YYClaw" and p.msg.command_text == p.msg.text


# multica: inbound_test.go TestInboundFromCallback_RichTextBareFreshWithoutMediaStaysForSharedPendingPath
def test_richtext_bare_fresh_without_media_stays_for_shared_path() -> None:
    p = _parse(_rich({"richText": [{"text": " /clear "}]}))
    assert not p.msg.force_fresh and p.msg.text == "/clear" and p.msg.command_text == "/clear"


# multica: inbound_test.go TestInboundFromCallback_RichTextBareFreshWithMediaPreservesMediaTurn
def test_richtext_bare_fresh_with_media_preserves_media_turn() -> None:
    p = _parse(_rich({"richText": [{"text": "/clear"}, {"type": "picture", "downloadCode": "dl-1"}]}))
    assert p.msg.force_fresh and p.msg.command_text == "/clear" and p.msg.text == IMG


# multica: inbound_test.go TestInboundFromCallback_RichTextRunsDoNotCreatePrivateCommandComposition
def test_split_richtext_runs_do_not_compose_a_command() -> None:
    p = _parse(_rich({"richText": [{"text": "/clear"}, {"text": "/issue split title"}]}))
    assert not p.msg.force_fresh
    assert p.msg.text == "/clear/issue split title" and p.msg.command_text == p.msg.text


# multica: inbound_test.go TestInboundFromCallback_UnreadableMediaStillReachesEngine
def test_unreadable_picture_still_reaches_engine() -> None:
    p = _parse(_cb(P2P_CONV, msgtype="picture", content={}))
    assert p.msg.text == IMG_UNAVAIL and _refs(p) == []


# multica: inbound_test.go TestInboundFromCallback_NonTextReplyKindsKeepQuotedContext
@pytest.mark.parametrize("kind, current", [
    ("audio", "[Audio message]"),
    ("video", "[Video message]"),
    ("file", "[File]"),
    ("location", "[Unsupported DingTalk message]"),
])
def test_non_text_reply_kinds_keep_quoted_context(kind: str, current: str) -> None:
    data = _quote_text(_cb(P2P_CONV, msgtype=kind), _replied("text", msg_id="quoted-message", nick="Alice",
                                                             content={"text": "quoted body"}))
    p = _parse(data)
    assert p.msg.context == "> **Alice:**\n>\n> quoted body"
    assert p.msg.text == current and p.msg.command_text == current
    assert p.current_text == current


# multica: inbound_test.go TestInboundFromCallback_UnreadableCurrentMediaKeepsQuotedContext
@pytest.mark.parametrize("kind, content, fallback", [
    pytest.param("picture", {}, IMG_UNAVAIL, id="picture-without-download-code"),
    pytest.param("picture", None, IMG_UNAVAIL, id="picture-without-content"),
    # Go 里是半截 JSON，进到这一层已经是非对象；Python 入口拿到的就是这个非对象形状
    pytest.param("picture", "{", IMG_UNAVAIL, id="picture-malformed-content"),
    pytest.param("picture", {"downloadCode": 42}, IMG_UNAVAIL, id="picture-malformed-download-code"),
    pytest.param("richText", None, RICH_UNAVAIL, id="richtext-without-content"),
    pytest.param("richText", "{", RICH_UNAVAIL, id="richtext-malformed-content"),
    pytest.param("richText", {"richText": {}}, RICH_UNAVAIL, id="richtext-malformed-nodes"),
])
def test_unreadable_current_media_keeps_quoted_context(kind: str, content: Any, fallback: str) -> None:
    data = _cb(P2P_CONV, msgtype=kind)
    if content is not None:
        data["content"] = content
    _quote_text(data, _replied("text", msg_id="quoted-message", nick="Alice", content={"text": "quoted body"}))
    p = _parse(data)
    assert p.msg.context == "> **Alice:**\n>\n> quoted body"
    assert p.msg.text == fallback and p.msg.command_text == fallback
    assert p.current_text == fallback and _refs(p) == []


# multica: inbound_test.go TestInboundFromCallback_DropsOnlySenderless
def test_senderless_and_nil_callbacks_are_dropped() -> None:
    data = _text("  hello bot  ")
    data["senderStaffId"] = ""
    assert dt.parse_message(data, INST) is None
    assert dt.parse_message(None, INST) is None


# ---------------------------------------------------------------------------
# 引用边界（inbound_boundary_test.go）
# ---------------------------------------------------------------------------


# multica: inbound_boundary_test.go TestDingTalkCallbackWireDecodingBoundaries
@pytest.mark.skip(reason="Go 专有：UnmarshalJSON 的线上解码边界。Python 入口已是解析好的 dict，"
                         "非法 JSON 在进 parse_message 之前就失败，这里没有对应的解码层")
def test_wire_decoding_boundaries() -> None:
    pass


# multica: inbound_boundary_test.go TestBotCallbackRepliedContentDoesNotRenderSummaryWhenRichTextMalformed
def test_malformed_richtext_snapshot_does_not_render_summary() -> None:
    replied = {"msgType": "richText", "content": {"text": "readable summary", "richText": {"unknown": "shape"}}}
    content = dt._replied_content(replied["content"])
    assert content["text"] == "readable summary" and content["rich"] == []
    block, media = dt.render_quoted_message(replied)
    assert block == "> [quoted content unavailable]" and media == []


# multica: inbound_boundary_test.go TestDingTalkReplyOptionalContextBoundaries
def test_reply_context_absent_leaves_current_turn_untouched() -> None:
    p = _parse(_text("current"))
    dt._apply_reply_context({}, p)
    dt._apply_reply_context({"text": {}}, p)
    assert p.msg.text == "current" and p.msg.context == "" and p.current_text == "current"
    is_reply, replied = dt._reply_metadata({"text": {"isReplyMsg": True}, "content": "{"})
    assert is_reply and replied is None


# multica: inbound_boundary_test.go TestInboundFromCallback_QuotedFallbackKinds
@pytest.mark.parametrize("kind, sender_id, content, want", [
    pytest.param("text", "platform author", {"text": "selected"}, "> selected", id="sender-id-without-nickname"),
    pytest.param("", None, {"text": "selected"}, "> [quoted content unavailable]",
                 id="unknown-kind-with-text"),
    pytest.param("", None, None, "> [quoted content unavailable]", id="empty-unknown"),
    pytest.param("file", None, {"fileName": "notes.txt"}, "> [File: notes.txt]", id="named-file"),
    pytest.param("file", None, None, "> [File]", id="unnamed-file"),
    pytest.param("audio", None, {"recognition": "spoken words"}, "> spoken words", id="recognized-audio"),
    pytest.param("audio", None, None, "> [Audio message]", id="unrecognized-audio"),
    pytest.param("video", None, None, "> [Video message]", id="video"),
    pytest.param("picture", None, {"text": "selected caption"}, "> [Image unavailable]\n> [quoted content unavailable]",
                 id="unavailable-picture-with-summary"),
])
def test_quoted_fallback_kinds(kind: str, sender_id: str | None, content: Any, want: str) -> None:
    data = _quote_text(_text("current"), _replied(kind, sender_id=sender_id, content=content))
    p = _parse(data)
    assert p.msg.context == want
    assert p.msg.text == "current" and p.msg.command_text == "current" and p.msg.has_selected_context


# multica: inbound_boundary_test.go TestDingTalkQuotedRichTextMissingMediaKeepsNodeOrder
@pytest.mark.parametrize("content, want, refs", [
    pytest.param({}, "[quoted content unavailable]", [], id="empty"),
    pytest.param({"text": "provider preview", "richText": [{"text": "[Image unavailable]"}, {"type": "picture"}]},
                 "[Image unavailable]\n[Image unavailable]", [], id="literal-unavailable-text-is-prose"),
    pytest.param({"richText": [{"type": "picture"}]}, "[Image unavailable]", [], id="unavailable-first-image"),
    pytest.param({"richText": [{"text": "before"}, {"type": "picture"},
                               {"type": "picture", "downloadCode": "available"}]},
                 "before\n[Image unavailable]\n[Image]", ["available"], id="unavailable-middle-image"),
    pytest.param({"text": "two views", "richText": [{"type": "picture", "downloadCode": "first"},
                                                    {"type": "picture", "downloadCode": "second"}]},
                 "[quoted content unavailable]\n\n[Image]\n\n[Image]", ["first", "second"],
                 id="summary-has-no-markers"),
    pytest.param({"text": "caption\n[Image]", "richText": [{"type": "picture", "downloadCode": "first"},
                                                           {"type": "picture", "downloadCode": "second"}]},
                 "[quoted content unavailable]\n\n[Image]\n\n[Image]", ["first", "second"],
                 id="summary-has-one-marker"),
])
def test_quoted_richtext_missing_media_keeps_node_order(content: dict, want: str, refs: list[str]) -> None:
    body, media = dt._render_quoted_rich(dt._replied_content(content))
    assert body == want
    assert [m.ref for m in media] == refs


# ---------------------------------------------------------------------------
# 引用卡片（inbound_card_test.go）
# ---------------------------------------------------------------------------


# multica: inbound_card_test.go TestInboundQuotedCardObservedSnapshot
def test_quoted_card_observed_snapshot() -> None:
    p = _parse(copy.deepcopy(_CARD_OBSERVED))
    assert p.msg.context == ("> Bananas. Literal text: . Link: https://example.com/a_(b)?x=a_b+c&y=2#part_2\n"
                             "> [quoted content unavailable]")
    assert p.msg.command_text == "explain" and p.msg.text == "explain"
    assert not p.msg.force_fresh and p.msg.has_selected_context


_CARD_BOUNDARIES = [
    ("preview", r'[{"elementType":"RICHTEXT","children":[{"elementType":"TEXT","value":"Multica has replied."}]}]',
     "Multica has replied."),
    ("literal text",
     r'[{"elementType":"RICHTEXT","children":[{"elementType":"TEXT","value":"/clear a || b "},'
     r'{"elementType":"TEXT","value":"{\"text\":\"literal\"}"}]}]',
     '[quoted content unavailable]\n{"text":"literal"}'),
    ("blocks",
     r'[{"elementType":"RICHTEXT","children":[{"elementType":"TEXT","value":"one"}]},'
     r'{"elementType":"RICHTEXT","children":[{"elementType":"TEXT","value":"two"}]}]',
     "one\n\ntwo"),
    ("bad neighbor",
     r'[{"elementType":"RICHTEXT","children":[{"elementType":"TEXT","value":"before"},42,'
     r'{"elementType":"TEXT","value":{}},{"elementType":"TEXT","value":"after"}]}]',
     "before\n[quoted content unavailable]\nafter"),
    ("unknown wrapper",
     r'[{"elementType":"UNKNOWN","children":[{"elementType":"TEXT","value":"not verified"}]}]',
     "[quoted content unavailable]"),
    ("wrong children", r'[{"elementType":"RICHTEXT","children":{}}]', "[quoted content unavailable]"),
    ("skip source and layout",
     r'[{"elementType":"RICHTEXT","children":[{"elementType":"UNKNOWN","value":"source /clear"},'
     r'{"elementType":"UNKNOWN","value":"{}"},{"elementType":"TEXT","value":"answer"}]}]',
     "answer"),
    ("missing image",
     r'[{"elementType":"RICHTEXT","children":[{"elementType":"TEXT","value":"before"},'
     r'{"elementType":"IMAGE","downloadCode":42},{"elementType":"TEXT","value":"after"}]}]',
     "before\n[Image]\nafter"),
    ("unknown-only", r'[{"elementType":"RICHTEXT","children":[{"elementType":"UNKNOWN","value":"{}"}]}]',
     "[quoted content unavailable]"),
    ("empty", "[]", "[quoted content unavailable]"),
    ("null", "null", "[quoted content unavailable]"),
    ("invalid blocks", r'[42,{"elementType":"RICHTEXT","children":[]}]', "[quoted content unavailable]"),
    ("missing text values",
     r'[{"elementType":"RICHTEXT","children":[{"elementType":"TEXT"},{"elementType":"TEXT","value":null},'
     r'{"elementType":"TEXT","value":""}]}]',
     "[quoted content unavailable]"),
    ("unsupported child",
     r'[{"elementType":"RICHTEXT","children":[{"elementType":"VIDEO","value":"opaque"},'
     r'{"elementType":"TEXT","value":"after"}]}]',
     "[quoted content unavailable]\nafter"),
    ("leading images",
     r'[{"elementType":"RICHTEXT","children":[{"elementType":"IMAGE"},{"elementType":"IMAGE"},'
     r'{"elementType":"TEXT","value":"after"}]}]',
     "[Image]\n[Image]\nafter"),
    ("template map", r'{"cardData":{"cardParamMap":{"text":"not verified"}}}', "[quoted content unavailable]"),
]


# multica: inbound_card_test.go TestInboundQuotedCardSnapshotBoundaries
@pytest.mark.parametrize("name, card, want", _CARD_BOUNDARIES, ids=[c[0] for c in _CARD_BOUNDARIES])
def test_quoted_card_snapshot_boundaries(name: str, card: str, want: str) -> None:
    data = _cb(P2P_CONV, text={"content": "explain", "repliedMsg": {
        "msgType": "interactiveCard", "content": {"cardContent": json.loads(card)}}})
    data["senderStaffId"] = "sender"
    p = _parse(data)
    assert p.msg.context == _quote_lines(want)
    assert p.msg.command_text == "explain" and p.msg.text == "explain" and not p.msg.force_fresh


# multica: inbound_card_test.go TestInboundQuotedBotChannelFixtures
@pytest.mark.parametrize("current_kind", ["text", "richText"])
@pytest.mark.parametrize("case", _BOT_CHANNEL_FIXTURES, ids=[c["name"] for c in _BOT_CHANNEL_FIXTURES])
def test_quoted_bot_channel_fixtures(case: dict, current_kind: str) -> None:
    cb = copy.deepcopy(case["callback"])
    if current_kind == "richText":
        cb["msgtype"] = "richText"
        cb["content"] = {"richText": [{"text": "引用测试"}], "isReplyMsg": True, "repliedMsg": cb["text"]["repliedMsg"]}
        cb["text"] = {}
    p = _parse(cb, "")
    assert p.msg.context == "> DingTalk source probe 001."
    assert p.msg.text == "引用测试" and p.msg.command_text == "引用测试"
    assert p.msg.has_selected_context


# multica: inbound_card_test.go TestInboundCardInlineAndMediaOrder
def test_card_inline_text_and_media_order() -> None:
    data = {
        "senderStaffId": "sender", "conversationType": "1", "msgtype": "richText",
        "content": {
            "richText": [{"text": "current"}, {"type": "picture", "downloadCode": "current-code"}],
            "repliedMsg": {"msgType": "interactiveCard", "content": {"cardContent": [{"elementType": "RICHTEXT", "children": [
                {"elementType": "UNKNOWN", "value": "source"},
                {"elementType": "TEXT", "value": "一只"},
                {"elementType": "TEXT", "value": "木质调色板"},
                {"elementType": "TEXT", "value": "，literal [Image]"},
                {"elementType": "IMAGE", "downloadCode": "selected-code"},
                {"elementType": "TEXT", "value": "after"},
            ]}]}},
        },
    }
    p = _parse(data)
    assert "一只木质调色板，literal [Image]\n> [Image]\n> after" in p.msg.context
    assert "unavailable" not in p.msg.context + p.msg.text
    assert _refs(p) == ["current-code"]


# multica: inbound_card_test.go TestInboundQuotedCardCapturedLinks
@pytest.mark.parametrize("data", [_CARD_LINK_PRIVATE, _CARD_LINK_GROUP], ids=["private", "group"])
def test_quoted_card_captured_links(data: dict) -> None:
    p = _parse(copy.deepcopy(data))
    want = ("> DingTalk quote testParagraph one: Apples are red.Paragraph two: Bananas are yellow. "
            "Marker: QUOTE-CONTEXT-7429.Literal HTML: keep this visible\n> [quoted content unavailable]\n"
            "> Link: https://example.com/a_(b)?x=a_b+c&y=2#part_2\n> [quoted content unavailable]\n"
            "> Paragraph three: Cherries are sweet.")
    assert p.msg.context == want
    assert p.msg.text == "QUOTE-CAPTURE-7429" and p.msg.command_text == "QUOTE-CAPTURE-7429"
    assert not p.msg.force_fresh and p.msg.has_selected_context


_CARD_NODE_CASES = [
    ("link", '{"elementType":"LINK","value":"https://example.com/a_(b)?x=a_b+c&y=2#part_2"}',
     "https://example.com/a_(b)?x=a_b+c&y=2#part_2"),
    ("mixed order",
     '{"elementType":"TEXT","value":"before"},{"elementType":"LINK","value":"https://example.com/one"},'
     '{"elementType":"LINK","value":"https://example.com/two"},{"elementType":"IMAGE"},'
     '{"elementType":"UNKNOWN","value":"layout"},{"elementType":"TEXT","value":"after"}',
     "before\nhttps://example.com/one\nhttps://example.com/two\n[Image]\nafter"),
    ("label and suffix",
     '{"elementType":"TEXT","value":"Link: "},{"elementType":"LINK","value":"https://example.com/a"},'
     '{"elementType":"TEXT","value":"suffix"}',
     "Link: https://example.com/a\nsuffix"),
    ("filtered text keeps neighbors",
     '{"elementType":"TEXT","value":"before"},{"elementType":"TEXT","value":"primary || fallback"},'
     '{"elementType":"LINK","value":"https://example.com/ok"},{"elementType":"IMAGE"},'
     '{"elementType":"TEXT","value":"after"}',
     "before\n[quoted content unavailable]\nhttps://example.com/ok\n[Image]\nafter"),
    ("filtered link keeps neighbors",
     '{"elementType":"TEXT","value":"before"},{"elementType":"LINK","value":"https://example.com/a||b"},'
     '{"elementType":"LINK","value":"https://example.com/ok"},{"elementType":"IMAGE"},'
     '{"elementType":"TEXT","value":"after"}',
     "before\n[quoted content unavailable]\nhttps://example.com/ok\n[Image]\nafter"),
    ("missing link", '{"elementType":"LINK"}', "[quoted content unavailable]"),
    ("null link", '{"elementType":"LINK","value":null}', "[quoted content unavailable]"),
    ("object link", '{"elementType":"LINK","value":{"url":"https://example.com"}}', "[quoted content unavailable]"),
    ("numeric link", '{"elementType":"LINK","value":42}', "[quoted content unavailable]"),
    ("empty link", '{"elementType":"LINK","value":""}', "[quoted content unavailable]"),
    ("blank link", '{"elementType":"LINK","value":"  "}', "[quoted content unavailable]"),
    ("future node", '{"elementType":"FUTURE_NODE","value":"do not guess"},{"elementType":"TEXT","value":"after"}',
     "[quoted content unavailable]\nafter"),
]


# multica: inbound_card_test.go TestQuotedCardNodeContract
@pytest.mark.parametrize("name, children, want", _CARD_NODE_CASES, ids=[c[0] for c in _CARD_NODE_CASES])
def test_quoted_card_node_contract(name: str, children: str, want: str) -> None:
    card = json.loads('[{"elementType":"RICHTEXT","children":[' + children + ']}]')
    assert dt.render_quoted_card(card) == want


# ---------------------------------------------------------------------------
# 结构契约（inbound_contract_test.go）
# ---------------------------------------------------------------------------


# multica: inbound_contract_test.go TestInboundRichTextContractKeepsSupportedNeighbors
@pytest.mark.parametrize("node", [
    '{"text":{"content":"/clear hidden"}}',
    '{"content":"/new hidden"}',
    '{"data":{"text":"/issue hidden"}}',
    '{"msgType":"text","content":"hidden"}',
    '{"type":42}',
    '{"type":"audio","downloadCode":"not-an-image"}',
    "42",
    "null",
])
def test_richtext_unsupported_node_keeps_supported_neighbors(node: str) -> None:
    p = _parse(_rich({"richText": [json.loads(node), {"text": " current question"},
                                   {"type": "picture", "downloadCode": "known-image"}]}))
    assert p.msg.text == "[rich-text content unavailable] current question\n[Image]"
    assert p.msg.command_text == "[rich-text content unavailable] current question"
    assert not p.msg.force_fresh
    assert _refs(p) == ["known-image"]


# multica: inbound_contract_test.go TestInboundQuotedUnsupportedStructuresDegrade
@pytest.mark.parametrize("kind, content", [
    ("text", '{"text":{"content":"hidden"}}'),
    ("richText", '{"text":"preview [Image]","richText":"[{\\"text\\":\\"hidden\\"}]"}'),
    ("richText", '{"text":"preview [Image]","richText":{"text":"hidden"}}'),
    ("interactiveCard", '{"text":"hidden","cardContent":{"cardData":{"cardParamMap":{"markdown_content":"hidden",'
                        '"text":"different hidden"}}}}'),
    ("interactiveCard", '{"cardContent":"{\\"text\\":\\"hidden\\"}"}'),
    ("interactiveCard", '{"cardContent":[{"elementType":"paragraph","children":[{"value":"hidden"}]}]}'),
])
def test_unsupported_quote_structures_degrade(kind: str, content: str) -> None:
    data = _quote_text(_text("current question"), _replied(kind, msg_id="selected", nick="Alice",
                                                           content=json.loads(content)))
    p = _parse(data)
    assert p.msg.has_selected_context and p.msg.command_text == "current question"
    assert p.msg.text == "current question"
    assert "hidden" not in p.msg.context and "preview" not in p.msg.context
    assert "unavailable]" in p.msg.context or "unsupported message]" in p.msg.context


# multica: inbound_contract_test.go TestInboundBareControlMarksSelectedContext
@pytest.mark.parametrize("command", ["/new", "/clear"])
@pytest.mark.parametrize("kind", ["text", "picture", "interactiveCard"])
def test_bare_control_with_selected_context_is_marked(command: str, kind: str) -> None:
    data = _quote_text(_text(command), _replied(kind, msg_id="selected", content={
        "text": "/issue historical", "downloadCode": "quoted-picture"}), flag=False)
    p = _parse(data)
    assert p.msg.has_selected_context and p.msg.command_text == command
    assert p.msg.context != ""  # Go 的 Text 里是引用块；我们的引用块在 context


# multica: inbound_contract_test.go TestInboundBareControlMarksSelectedContext
@pytest.mark.parametrize("command, kind", [
    pytest.param(c, k, id=f"{c[1:]}-{k}")
    for c in ("/new", "/clear") for k in ("text", "picture", "interactiveCard")
])
def test_bare_control_visible_body_drops_the_command(command: str, kind: str) -> None:
    data = _quote_text(_text(command), _replied(kind, msg_id="selected", content={
        "text": "/issue historical", "downloadCode": "quoted-picture"}), flag=False)
    p = _parse(data)
    assert command not in p.msg.text and p.msg.context != ""
    assert p.msg.force_fresh == (command == "/clear")


# multica: inbound_contract_test.go TestInboundRichTextUnsupportedEnvelopeKeepsQuote
@pytest.mark.parametrize("content", [
    {}, {"richText": None}, {"richText": []}, {"richText": {}}, {"richText": '[{"text":"/clear hidden"}]'},
])
def test_unavailable_richtext_envelope_keeps_quote(content: dict) -> None:
    data = _quote_text(_rich(content), _replied("text", content={"text": "selected"}), flag=False)
    p = _parse(data)
    assert p.msg.context == "> selected"
    assert p.msg.text == RICH_UNAVAIL and p.msg.command_text == RICH_UNAVAIL
    assert not p.msg.force_fresh


# multica: inbound_contract_test.go TestInboundExplicitQuoteWithoutSnapshotIsUnavailableInput
@pytest.mark.parametrize("command", ["/new", "/clear"])
def test_explicit_quote_without_snapshot_is_marked(command: str) -> None:
    data = _text(command)
    data["text"]["isReplyMsg"] = True
    p = _parse(data)
    assert p.msg.has_selected_context and p.msg.command_text == command
    assert p.msg.context == "> [quoted content unavailable]"


# multica: inbound_contract_test.go TestInboundExplicitQuoteWithoutSnapshotIsUnavailableInput
@pytest.mark.parametrize("command", [
    pytest.param("/new", id="new"),
    pytest.param("/clear", id="clear"),
])
def test_explicit_quote_without_snapshot_leaves_no_visible_command(command: str) -> None:
    data = _text(command)
    data["text"]["isReplyMsg"] = True
    p = _parse(data)
    assert p.msg.text == "" and p.msg.force_fresh == (command == "/clear")


# multica: inbound_contract_test.go TestInboundMalformedOptionalQuoteNeverRejectsCurrentMessage
@pytest.mark.parametrize("snapshot, body", [
    ("42", QUOTED_UNAVAIL),
    ("[]", QUOTED_UNAVAIL),
    ('{"msgType":"text","msgId":42,"senderId":{},"senderNick":[],"content":{"text":"readable selected text"}}',
     "readable selected text"),
    ('{"msgType":42,"content":{"text":"not a verified text kind"}}', QUOTED_UNAVAIL),
    ('{"msgType":"text","content":42}', QUOTED_UNAVAIL),
])
def test_malformed_optional_quote_never_rejects_current_message(snapshot: str, body: str) -> None:
    data = _text("current question")
    data["text"]["isReplyMsg"] = True
    data["text"]["repliedMsg"] = json.loads(snapshot)
    p = _parse(data)
    assert p.msg.has_selected_context and p.msg.command_text == "current question"
    assert p.msg.context == "> " + body
    assert p.msg.text == "current question"


# ---------------------------------------------------------------------------
# 不可读引用 / 引用文本的渲染（inbound_opaque_test.go、inbound_quote_aliases_test.go）
# ---------------------------------------------------------------------------


# multica: inbound_opaque_test.go TestInboundFromCallback_OpaqueQuotedTextDoesNotReachAgent
def test_opaque_quoted_text_does_not_reach_agent() -> None:
    opaque = ("vJCRdgNhBZ/leSxHkTuYF+BWa+7kxCUXN4tJUE30cCDYqcnXH8wxZV+CRcfg+qVjDuO\n"
              "3CaGDQCiZkYV9zU22l/EUwlTXBckN7vCeSiK3yXDWRCxxE4Zvi3xyKh0jMaHVnq5Qi\n"
              "g3ishGYrFSSvLujbT1parH5jWjNLrErP6UxR/J3zCHDw7Slef69EFJvny152iByE\n"
              "||3||1||132")
    data = _quote_text(_cb(P2P_CONV, text={"content": "explain"}), _replied("text", msg_id="selected",
                                                                            content={"text": opaque}))
    p = _parse(data)
    assert p.msg.command_text == "explain"
    assert p.msg.context == "> [quoted content unavailable]" and p.msg.has_selected_context


# multica: inbound_opaque_test.go TestQuotedOpaqueDetectionPreservesOrdinaryText
@pytest.mark.parametrize("text", [
    "ordinary\nmultiline", "A" * 80, "normal | separator",
    '{"text":"/clear pasted example"}', "中文引用、emoji 🦫 and code x | y",
])
def test_readable_quoted_text_is_preserved(text: str) -> None:
    assert dt._readable_quoted_text(text) == text


# multica: inbound_opaque_test.go TestQuotedOpaqueDetectionPreservesOrdinaryText
def test_opaque_detector_does_not_rewrite_current_input() -> None:
    content = "A" * 80 + "||3||1||132"
    p = _parse(_text(content))
    assert p.msg.text == content and p.msg.command_text == content


# multica: inbound_opaque_test.go TestOpaqueQuoteFallbackAcrossReadableBodyProjections
@pytest.mark.parametrize("kind", ["text", "picture", "richText", "unknown"])
def test_opaque_quote_is_degraded_in_every_projection(kind: str) -> None:
    envelope = "A" * 64 + "||3||1||132"
    replied = {"msgType": kind, "content": {"text": envelope}}
    if kind == "richText":
        replied["content"]["richText"] = [{"text": envelope}]
    p = _parse(_quote_text(_cb(P2P_CONV), replied))
    assert QUOTED_UNAVAIL in p.msg.context
    assert "AAAAAAAA" not in p.msg.context and p.msg.command_text == "hello bot"


# multica: inbound_opaque_test.go TestQuotedAmbiguousSeparatorsAreUnavailable
@pytest.mark.parametrize("body", [
    "X||3||1||1", "prefix||3||1||132||4", "vNext:payload||version||kind||length", "opaque!?||3||1||132",
    "payload||||", "||", "legitimate a || b", '{"code":"a || b"}', "ordinary prose with || inside",
])
def test_ambiguous_separators_are_unavailable(body: str) -> None:
    data = _quote_text(_text(body), _replied("text", content={"text": body}))
    p = _parse(data)
    assert p.msg.context == "> " + QUOTED_UNAVAIL
    assert p.msg.text == body and p.msg.command_text == body


# multica: inbound_opaque_test.go TestQuotedTextFallbackPreservesNeighborMediaSlots
def test_quoted_text_fallback_preserves_neighbor_media_slots() -> None:
    data = _rich({"richText": [{"text": "current [Image]"}, {"type": "picture", "downloadCode": "current"}]})
    data["text"]["repliedMsg"] = {"msgType": "richText", "content": {"richText": [
        {"text": "payload||next"}, {"type": "picture", "downloadCode": "selected"}, {"text": "readable after"},
    ]}}
    p = _parse(data)
    assert p.msg.context == "> [quoted content unavailable]\n> [Image]\n> readable after"
    assert "payload" not in p.msg.context
    assert _refs(p) == ["selected", "current"]


# multica: inbound_quote_aliases_test.go TestQuotedRichTextWrappersPreserveTextAroundPictures
@pytest.mark.parametrize("node", [
    '{"text":{"text":"111"}}',
    '{"text":{"content":"111"}}',
    '{"msgType":"text","content":"111"}',
    '{"msgType":"text","content":{"text":"111"}}',
    '{"type":"text","content":{"content":"111"}}',
])
def test_quoted_richtext_wrappers_preserve_text_around_pictures(node: str) -> None:
    data = _rich({
        "richText": [{"text": "222"}, {"type": "picture", "downloadCode": "current-image"}, {"text": "333"}],
        "repliedMsg": {"msgType": "richText", "msgId": "selected", "content": {"richText": [
            json.loads(node),
            {"msgType": "picture", "downloadCode": "quoted-image"},
            {"msgType": "text", "content": {"text": "/clear historical question"}},
        ]}},
    }, GROUP_CONV, True)
    data["msgId"] = "current"
    p = _parse(data)
    assert p.msg.context == "> 111\n> [Image]\n> /clear historical question"
    assert p.msg.text == "222\n[Image]\n333"
    assert p.msg.command_text == "222333" and not p.msg.force_fresh
    assert _refs(p) == ["quoted-image", "current-image"]


# multica: inbound_quote_aliases_test.go TestQuotedRichTextWrappersDoNotDecodeArbitraryEnvelopes
@pytest.mark.parametrize("node", [
    '{"msgType":"text","content":{"data":{"text":"hidden"}}}',
    '{"msgType":"text","content":{"text":{"text":"hidden"}}}',
    '{"msgType":42,"content":"hidden"}',
    '{"msgType":"audio","content":"hidden"}',
    '{"msgType":"text","content":["hidden"]}',
])
def test_quoted_richtext_wrappers_do_not_decode_arbitrary_envelopes(node: str) -> None:
    replied = {"msgType": "richText", "content": {"richText": [json.loads(node), {"text": "valid neighbor"}]}}
    body, _ = dt.render_quoted_message(replied)
    assert "hidden" not in body
    assert RICH_UNAVAIL in body and "valid neighbor" in body


# multica: inbound_quote_aliases_test.go TestInboundQuotedRichTextNodeTextBoundaries
@pytest.mark.parametrize("node, want", [
    ('{"text":{"content":"/clear historical"}}', "/clear historical"),
    ('{"text":{"text":"/new historical"}}', "/new historical"),
    ('{"type":"text","content":"/issue historical"}', "/issue historical"),
    ('{"msgType":"text","content":{"text":"selected [Image]"}}', "selected [Image]"),
    ('{"msgType":"text","content":{"content":"selected text"}}', "selected text"),
    ('{"msgType":"text","content":"{\\"text\\":\\"/clear literal JSON\\"}"}', '{"text":"/clear literal JSON"}'),
    ('{"msgType":"text","text":"primary","content":"secondary"}', "primary"),
    ('{"msgType":"text","text":"","content":"not selected"}', ""),
    ('{"msgType":"audio","downloadCode":"not-an-image","content":"hidden"}', RICH_UNAVAIL),
    ('{"msgType":42,"text":"hidden"}', RICH_UNAVAIL),
    ('{"msgType":"text","content":{"data":{"text":"hidden"}}}', RICH_UNAVAIL),
    ('{"msgType":"text","content":{"text":{"content":"hidden"}}}', RICH_UNAVAIL),
    ('{"msgType":"text","content":[{"text":"hidden"}]}', RICH_UNAVAIL),
    ('{"msgType":"text","content":42}', RICH_UNAVAIL),
    ('{"data":{"text":"hidden"}}', RICH_UNAVAIL),
])
def test_quoted_richtext_node_text_boundaries(node: str, want: str) -> None:
    data = {
        "senderStaffId": "sender", "conversationType": "1", "msgtype": "text",
        "text": {"content": "explain", "repliedMsg": {"msgId": "selected", "msgType": "richText", "content": {
            "richText": [json.loads(node), {"msgType": "picture", "downloadCode": "quoted-image"},
                         {"text": "caption"}]}}},
    }
    p = _parse(data)
    body = "> [Image]\n> caption"
    if want:
        body = "> " + want + "\n" + body
    assert p.msg.context == body
    assert p.msg.command_text == "explain" and not p.msg.force_fresh and p.msg.has_selected_context
    assert _refs(p) == ["quoted-image"] and p.current_text == "explain"


# ---------------------------------------------------------------------------
# 引用作者（inbound_quote_author_test.go）
# ---------------------------------------------------------------------------

_AUTHOR_CASES = [
    pytest.param(OPAQUE, " \t\n ", "", id="whitespace-nickname"),
    pytest.param("platform-author-id", "", "", id="plain-id-without-nickname"),
    pytest.param("", "", "", id="missing-author"),
    pytest.param(OPAQUE, " Alice ", "> **Alice:**\n>\n", id="readable-nickname"),
    pytest.param(OPAQUE, " Alice [Image] & **team**\n ", "> **Alice \\[Image\\] &amp; \\*\\*team\\*\\*:**\n>\n",
                 id="nickname-remains-escaped-plain-text"),
]


# multica: inbound_quote_author_test.go TestInboundFromCallback_QuotedAuthorUsesDisplayNameOnly
@pytest.mark.parametrize("where", ["text", "content"])
@pytest.mark.parametrize("sender_id, nick, author", _AUTHOR_CASES)
def test_quoted_author_uses_display_name_only(where: str, sender_id: str, nick: str, author: str) -> None:
    reply = _replied("text", msg_id="quoted-message", sender_id=sender_id, nick=nick,
                     content={"text": "selected " + OPAQUE})
    data = _text("inspect " + OPAQUE)
    if where == "text":
        _quote_text(data, reply)
    else:
        _quote_content(data, reply)
    p = _parse(data)
    assert p.msg.context == author + "> selected " + OPAQUE
    assert p.msg.text == "inspect " + OPAQUE and p.msg.command_text == "inspect " + OPAQUE


# multica: inbound_quote_author_test.go TestInboundFromCallback_QuotedAuthorOmissionPreservesMediaLayout
@pytest.mark.parametrize("where", ["text", "content"])
def test_quoted_author_omission_preserves_media_layout(where: str) -> None:
    reply = _replied("richText", msg_id="quoted-message", sender_id="$:LWCP_v1:quoted-user", content={"richText": [
        {"text": "111"}, {"type": "picture", "downloadCode": "quoted-picture"}, {"text": "quoted caption"},
    ]})
    current = {"richText": [{"text": "/new 222"}, {"type": "picture", "downloadCode": "current-picture"}]}
    data = _rich(current)
    if where == "text":
        _quote_text(data, reply)
    else:
        data["content"] = {**current, "isReplyMsg": True, "repliedMsg": reply}
    p = _parse(data)
    assert p.msg.context == "> 111\n> [Image]\n> quoted caption"
    assert p.msg.text == "222\n[Image]"
    assert p.msg.command_text == "/new 222" and not p.msg.force_fresh
    assert _refs(p) == ["quoted-picture", "current-picture"]


# ---------------------------------------------------------------------------
# 富文本引用 + 附件的完整矩阵（inbound_matrix_test.go）
# ---------------------------------------------------------------------------

_KINDS = ("text", "picture", "richText")
_WHERE = ("text", "content")
_BOT_IMG = "![Bot image](https://example.com/bot-image.png)"
_BOT_CARD = {"text": ["Bot plain text"], "picture": [_BOT_IMG],
             "richText": ["Bot rich text before", _BOT_IMG, "Bot rich text after"]}


def _matrix_current(conv: str, kind: str) -> tuple[dict[str, Any], str, str, list[str]]:
    """返回 (wire, 可见正文, 指令, 当前图 ref)。"""
    wire: dict[str, Any] = {
        "msgId": "current-message", "msgtype": kind, "conversationId": "matrix-conversation",
        "conversationType": conv, "senderStaffId": "matrix-sender", "senderNick": "Matrix Alice",
        "isInAtList": conv == GROUP_CONV,
    }
    if kind == "text":
        wire["text"] = {"content": "Current plain text"}
        return wire, "Current plain text", "Current plain text", []
    if kind == "picture":
        wire["content"] = {"downloadCode": "current-picture"}
        return wire, IMG, IMG, ["current-picture"]
    wire["content"] = {"richText": [{"text": "Current rich text"},
                                    {"type": "picture", "downloadCode": "current-rich-picture"}]}
    return wire, "Current rich text\n[Image]", "Current rich text", ["current-rich-picture"]


def _matrix_human_quote(kind: str) -> tuple[dict[str, Any], str, str, list[str]]:
    """返回 (replied 快照, 发送人, 引用正文, 引用图 ref)。"""
    head = {"msgType": kind, "msgId": "quoted-human-message", "senderId": "human-user-id", "senderNick": "Alice"}
    if kind == "text":
        return {**head, "content": {"text": "Quoted plain text"}}, "Alice", "Quoted plain text", []
    if kind == "picture":
        return {**head, "content": {"downloadCode": "quoted-picture"}}, "Alice", IMG, ["quoted-picture"]
    content = {"richText": [{"text": "Quoted rich text before"},
                            {"type": "picture", "downloadCode": "quoted-rich-picture"},
                            {"text": "Quoted rich text after"}]}
    return ({**head, "content": content}, "Alice",
            "Quoted rich text before\n[Image]\nQuoted rich text after", ["quoted-rich-picture"])


def _matrix_bot_quote(kind: str) -> tuple[dict[str, Any], str, str, list[str]]:
    replied = {"msgType": "interactiveCard", "msgId": "quoted-bot-message", "senderId": "bot-user-id",
               "senderNick": "Multica", "content": {"cardContent": [_paragraph(v) for v in _BOT_CARD[kind]]}}
    return replied, "Multica", QUOTED_UNAVAIL, []


def _matrix_attach(wire: dict[str, Any], replied: dict[str, Any], where: str, bot: bool) -> dict[str, Any]:
    wire["originalMsgId"] = replied["msgId"]
    key = "text" if where == "text" else "content"
    wire[key] = {**wire.get(key, {}), "isReplyMsg": True, "repliedMsg": replied}
    if bot:
        wire["chatbotUserId"] = "bot-user-id"
    return wire


def _assert_matrix(wire: dict[str, Any], body: str, command: str, current_refs: list[str],
                   quote: tuple[dict[str, Any], str, str, list[str]] | None) -> None:
    p = _parse(wire)
    want_chat = ce.P2P if wire["conversationType"] == P2P_CONV else ce.GROUP
    assert p.msg.chat_type == want_chat and p.msg.addressed_to_bot
    assert p.msg.command_text == command
    assert p.current_text == body
    if quote is None:
        assert p.msg.context == "" and not p.msg.has_selected_context and p.msg.text == body
        refs = current_refs
    else:
        _, sender, qbody, qrefs = quote
        # 块的 Markdown 边界在 channel 单测里；这里只验回调抽取和接线（同 Go 注释）
        assert p.msg.context == ce.format_quoted(sender, qbody)
        assert p.msg.text == body and p.msg.has_selected_context
        refs = qrefs + current_refs
    assert _refs(p) == refs
    # Go 的 routing 不带每条消息的引用状态；这里对应：extra 只有会话标题和机器人名
    assert set(p.msg.extra) == {"conversation_title", "bot_name"}


def _conv_name(conv: str) -> str:
    return "direct" if conv == P2P_CONV else "group"


@pytest.mark.parametrize("conv", [P2P_CONV, GROUP_CONV], ids=_conv_name)
@pytest.mark.parametrize("kind", _KINDS)
# multica: inbound_matrix_test.go TestInboundFromCallback_MessageShapeMatrix/without quote
def test_matrix_without_quote(conv: str, kind: str) -> None:
    wire, body, command, refs = _matrix_current(conv, kind)
    _assert_matrix(wire, body, command, refs, None)


_HUMAN_MATRIX = [(c, q, k, w) for c in (P2P_CONV, GROUP_CONV) for q in _KINDS for k in _KINDS for w in _WHERE]


@pytest.mark.parametrize("conv, quoted, current, where", _HUMAN_MATRIX,
                         ids=[f"{_conv_name(c)}/quoted={q}/current={k}/metadata={w}" for c, q, k, w in _HUMAN_MATRIX])
# multica: inbound_matrix_test.go TestInboundFromCallback_MessageShapeMatrix/with human quote
def test_matrix_with_human_quote(conv: str, quoted: str, current: str, where: str) -> None:
    wire, body, command, refs = _matrix_current(conv, current)
    quote = _matrix_human_quote(quoted)
    _assert_matrix(_matrix_attach(wire, quote[0], where, bot=False), body, command, refs, quote)


_BOT_MATRIX = [(c, q, k, w) for c in (P2P_CONV, GROUP_CONV) for q in _KINDS for k in _KINDS for w in _WHERE]


@pytest.mark.parametrize("conv, quoted, current, where", _BOT_MATRIX,
                         ids=[f"{_conv_name(c)}/quoted={q}/current={k}/metadata={w}" for c, q, k, w in _BOT_MATRIX])
# multica: inbound_matrix_test.go TestInboundFromCallback_MessageShapeMatrix/with bot quote
def test_matrix_with_bot_quote(conv: str, quoted: str, current: str, where: str) -> None:
    wire, body, command, refs = _matrix_current(conv, current)
    quote = _matrix_bot_quote(quoted)
    _assert_matrix(_matrix_attach(wire, quote[0], where, bot=True), body, command, refs, quote)


# multica: inbound_matrix_test.go TestInboundFromCallback_GroupRichTextQuotePreservesCurrentMediaLayout
def test_group_richtext_quote_preserves_current_media_layout() -> None:
    wire = _cb(GROUP_CONV, True, msgId="current-message", msgtype="richText", conversationId="matrix-conversation",
                senderStaffId="matrix-sender", senderNick="Matrix Alice")
    wire["content"] = {"richText": [
        {"type": "picture", "downloadCode": "current-rich-picture-1"},
        {"text": "Current text between images"},
        {"type": "picture", "downloadCode": "current-rich-picture-2"},
        {"text": "Current text after images"},
    ]}
    body = "[Image]\nCurrent text between images\n[Image]\nCurrent text after images"
    quote = _matrix_human_quote("richText")
    _assert_matrix(_matrix_attach(wire, quote[0], "content", bot=False), body,
                   "Current text between imagesCurrent text after images",
                   ["current-rich-picture-1", "current-rich-picture-2"], quote)


# ---------------------------------------------------------------------------
# 群里机器人的名字（inbound_bot_name_test.go）
# ---------------------------------------------------------------------------

_PLAIN_BOT_CASES = [
    pytest.param("@Multica Bot - Local /new inspect this", "/new inspect this", True, id="bot-before-chat"),
    pytest.param("/new @Multica Bot - Local inspect this", "/new inspect this", True, id="bot-after-chat"),
    pytest.param("/new inspect this @Multica Bot - Local", "/new inspect this", True, id="bot-after-body"),
    pytest.param("@Multica Bot - Local @Multica Bot - Local /new inspect this", "/new inspect this", True,
                 id="repeated-bot-mentions"),
    pytest.param("@Alice @Multica Bot - Local /new inspect this", "@Alice /new inspect this", False,
                 id="other-mention-before-bot"),
    pytest.param("@Multica Bot - Local /new inspect this with @Alice", "/new inspect this with @Alice", True,
                 id="other-mention-after-command"),
    pytest.param("@Multica Bot - DEV @Multica Bot - Local /new inspect this", "@Multica Bot - DEV /new inspect this",
                 False, id="different-bot-preserved"),
    pytest.param("@Multica Bot - Locality /new inspect this", "@Multica Bot - Locality /new inspect this", False,
                 id="longer-name-preserved"),
    pytest.param("@Multica Bot - Local-DEV /new inspect this", "@Multica Bot - Local-DEV /new inspect this", False,
                 id="punctuation-extended-name-preserved"),
    pytest.param("quote@Multica Bot - Local /new inspect this", "quote@Multica Bot - Local /new inspect this", False,
                 id="embedded-literal-preserved"),
    pytest.param("@Multica Bot - Local please /new later", "please /new later", False,
                 id="mid-sentence-command-stays-prose"),
    pytest.param("@Multica Bot - Local\n\n/new inspect this", "/new inspect this", True, id="blank-line-before-command"),
]


# multica: inbound_bot_name_test.go TestInboundFromCallbackWithBotName_PlainTextRemovesOnlyVerifiedBot
@pytest.mark.parametrize("content, want, is_command", _PLAIN_BOT_CASES)
def test_plain_text_removes_only_verified_bot_mention(content: str, want: str, is_command: bool) -> None:
    p = _parse(_text(content, GROUP_CONV, True), BOT)
    assert p.msg.text == want and p.msg.command_text == want
    assert _is_new(p.msg.command_text) == is_command


_RICH_BOT_CASES = [
    pytest.param({"richText": [{"type": "picture", "downloadCode": "dl-1"},
                               {"text": "@Multica Bot - Local /new inspect this"}]},
                 "[Image]\ninspect this", "/new inspect this", True, id="image-bot-command-text"),
    pytest.param({"richText": [{"text": "@Multica Bot - Local "}, {"type": "picture", "downloadCode": "dl-1"},
                               {"text": "/new inspect this"}, {"type": "picture", "downloadCode": "dl-2"}]},
                 "[Image]\ninspect this\n[Image]", "/new inspect this", True, id="bot-image-command-image"),
    pytest.param({"richText": [{"text": "@Multica Bot - Local /new ask @Alice"},
                               {"type": "picture", "downloadCode": "dl-1"}]},
                 "ask @Alice\n[Image]", "/new ask @Alice", True, id="command-keeps-colleague-mention"),
    pytest.param({"richText": [{"text": "@Alice @Multica Bot - Local /new inspect this"},
                               {"type": "picture", "downloadCode": "dl-1"}]},
                 "@Alice /new inspect this\n[Image]", "@Alice /new inspect this", False,
                 id="colleague-before-command-remains-anchor"),
]


# multica: inbound_bot_name_test.go TestInboundFromCallbackWithBotName_RichTextPreservesMediaAndOtherMentions
@pytest.mark.parametrize("content, want_text, want_cmd, is_command", _RICH_BOT_CASES)
def test_richtext_preserves_media_and_other_mentions(content: dict, want_text: str, want_cmd: str,
                                                     is_command: bool) -> None:
    p = _parse(_rich(content, GROUP_CONV, True), BOT)
    assert p.msg.text == want_text and p.msg.command_text == want_cmd
    assert _is_new(p.msg.command_text) == is_command
    assert p.msg.text.count(IMG) == want_text.count(IMG)


_FAIL_CLOSED = [
    pytest.param(_text("@YYClaw /new inspect this", GROUP_CONV, True), "@YYClaw /new inspect this", False,
                 id="plain-single-token-bot-before-command"),
    pytest.param(_text("@Multica Bot - Local /new inspect this", GROUP_CONV, True),
                 "@Multica Bot - Local /new inspect this", False, id="plain-multiword-bot-before-command"),
    pytest.param(_text("/new inspect this", GROUP_CONV, True), "/new inspect this", True,
                 id="plain-callback-without-visible-bot"),
    pytest.param(_text("/new inspect this @Multica Bot - Local", GROUP_CONV, True),
                 "/new inspect this @Multica Bot - Local", True, id="plain-command-before-unknown-bot"),
    pytest.param(_rich({"richText": [{"text": "@Multica Bot - Local /new inspect this"}]}, GROUP_CONV, True),
                 "@Multica Bot - Local /new inspect this", False, id="richtext-preserves-unknown-bot"),
]


# multica: inbound_bot_name_test.go TestInboundFromCallbackWithBotName_FailClosedWithoutVerifiedName
@pytest.mark.parametrize("data, want, is_command", _FAIL_CLOSED)
def test_without_verified_name_normalization_is_fail_closed(data: dict, want: str, is_command: bool) -> None:
    p = _parse(data, "")
    assert p.msg.text == want and p.msg.command_text == want
    assert _is_new(p.msg.command_text) == is_command


# multica: inbound_bot_name_test.go TestInboundFromCallbackWithBotName_DoesNotStripPrivateOrUnaddressedText
@pytest.mark.parametrize("conv", [P2P_CONV, GROUP_CONV], ids=["private", "unaddressed-group"])
def test_non_addressing_text_is_not_stripped(conv: str) -> None:
    p = _parse(_text("@Multica Bot - Local /new inspect this", conv, False), BOT)
    assert p.msg.text == "@Multica Bot - Local /new inspect this"


_SHARED_COMMANDS = [
    pytest.param("@Multica Bot - Local /new inspect this", lambda b: _is_new(b), id="chat"),
    pytest.param("@Multica Bot - Local /clear inspect this",
                 lambda b: (h := ce.parse_control_command(b)) is not None and h[0] == "clear", id="fresh"),
    pytest.param("@Multica Bot - Local /issue login failed", lambda b: ce.parse_issue_command(b) is not None,
                 id="issue"),
]


# multica: inbound_bot_name_test.go TestInboundFromCallbackWithBotName_AllSharedCommandsKeepFirstTextLineContract
@pytest.mark.parametrize("content, check", _SHARED_COMMANDS)
def test_shared_commands_recognised_only_on_first_line(content: str, check: Any) -> None:
    p = _parse(_text(content, GROUP_CONV, True), BOT)
    assert check(p.msg.command_text)
    tail = content.removeprefix("@Multica Bot - Local ")
    p2 = _parse(_text("@Multica Bot - Local please " + tail, GROUP_CONV, True), BOT)
    assert not check(p2.msg.command_text)


# ---------------------------------------------------------------------------
# 机器人在群里的名字的查询与缓存（bot_identity_test.go）
# ---------------------------------------------------------------------------


@pytest.fixture
def fresh_tokens(monkeypatch: pytest.MonkeyPatch) -> None:
    """令牌按 AppKey 缓存在模块级，每个用例换空的，免得串。"""
    monkeypatch.setattr(dt, "_tokens", {})
    monkeypatch.setattr(dt, "_token_locks", {})


def _fake_api(group: Any) -> Any:
    """假的开放平台：换令牌走 accessToken，群里机器人列表交给 group(url, body, headers)。"""
    def call(url: str, body: dict[str, Any], headers: dict[str, str]) -> tuple[int, dict[str, Any]]:
        if url.removeprefix(dt.API_BASE) == "/v1.0/oauth2/accessToken":
            return 200, {"accessToken": "tok", "expireIn": 7200}
        return group(url, body, headers)
    return call


# multica: bot_identity_test.go TestNewBotNameResolverDefaultsClient
def test_default_resolver_uses_real_group_lookup() -> None:
    assert dt.BotNameResolver().lookup is dt.bot_name_in_group


# multica: bot_identity_test.go TestBotNameInGroupSelectsExactRobotIdentityAndRefreshes401
def test_bot_name_in_group_selects_exact_robot_and_refreshes_after_401(
        monkeypatch: pytest.MonkeyPatch, fresh_tokens: None) -> None:
    seen = {"mints": 0, "group": 0}

    def fake(url: str, body: dict[str, Any], headers: dict[str, str]) -> tuple[int, dict[str, Any]]:
        path = url.removeprefix(dt.API_BASE)
        if path == "/v1.0/oauth2/accessToken":
            seen["mints"] += 1
            return 200, {"accessToken": f"tok-{seen['mints']}", "expireIn": 7200}
        assert path == "/v1.0/robot/groups/robots/query"
        seen["group"] += 1
        if seen["group"] == 1:
            return 401, {}
        assert headers["x-acs-dingtalk-access-token"] == "tok-2"
        assert body == {"openConversationId": "cid-platform"}
        return 200, {"chatbotInstanceVOList": [
            {"robotCode": "robot-support", "name": "Support Bot"},
            {"robotCode": "robot-release", "name": " Release Bot "},
        ]}

    monkeypatch.setattr(dt, "http_json", fake)
    assert dt.bot_name_in_group("app-key", "app-secret", "robot-release", "cid-platform") == "Release Bot"
    assert seen == {"mints": 2, "group": 2}


# multica: bot_identity_test.go TestBotNameInGroupRejectsInvalidAndMissingIdentities
@pytest.mark.parametrize("robot, conv", [("", "cid"), ("robot", "")])
def test_bot_name_in_group_rejects_empty_identifiers_before_request(
        monkeypatch: pytest.MonkeyPatch, fresh_tokens: None, robot: str, conv: str) -> None:
    def boom(*_: Any) -> tuple[int, dict[str, Any]]:
        raise AssertionError("空的机器人代码 / 会话 id 不该发请求")

    monkeypatch.setattr(dt, "http_json", boom)
    with pytest.raises(RuntimeError):
        dt.bot_name_in_group("app", "secret", robot, conv)


# multica: bot_identity_test.go TestBotNameInGroupRejectsInvalidAndMissingIdentities
@pytest.mark.parametrize("body", [
    pytest.param({"chatbotInstanceVOList": [{"robotCode": "other", "name": "Other"}]}, id="robot-absent"),
    pytest.param({"chatbotInstanceVOList": [{"robotCode": "robot", "name": "  "}]}, id="blank-name"),
])
def test_bot_name_in_group_rejects_missing_identity(monkeypatch: pytest.MonkeyPatch, fresh_tokens: None,
                                                    body: dict[str, Any]) -> None:
    monkeypatch.setattr(dt, "http_json", _fake_api(lambda *_: (200, body)))
    with pytest.raises(RuntimeError):
        dt.bot_name_in_group("app", "secret", "robot", "cid")


# multica: bot_identity_test.go TestBotNameInGroupClassifiesOnlyChatManagePermission
@pytest.mark.parametrize("message, classified", [
    pytest.param("missing qyapi_chat_manage", True, id="chat-manage"),
    pytest.param("missing another_permission", False, id="other-permission"),
])
def test_bot_name_in_group_classifies_only_chat_manage_permission(
        monkeypatch: pytest.MonkeyPatch, fresh_tokens: None, message: str, classified: bool) -> None:
    denied = (403, {"code": dt.PERMISSION_DENIED_CODE, "message": message})
    monkeypatch.setattr(dt, "http_json", _fake_api(lambda *_: denied))
    if classified:
        with pytest.raises(dt.MissingChatManage):
            dt.bot_name_in_group("app", "secret", "robot", "cid")
    else:
        with pytest.raises(dt.ApiError) as exc:
            dt.bot_name_in_group("app", "secret", "robot", "cid")
        assert not isinstance(exc.value, dt.MissingChatManage)


# multica: bot_identity_test.go TestBotNameResolverCachesSuccessfulIdentityAcrossGroups
# 注：Python 把机器人当作 AppKey（robotCode == appKey），所以「按机器人缓存」在这里是「按 AppKey 缓存」
def test_resolver_caches_name_per_app_across_groups() -> None:
    calls: list[str] = []

    def lookup(app_key: str, app_secret: str, robot: str, conv: str) -> str:
        calls.append(conv)
        return "Release"

    r = dt.BotNameResolver()
    r.lookup = lookup
    assert r.resolve("app", "s", "group-a") == "Release"
    assert r.resolve("app", "s", "group-a") == "Release"
    assert r.resolve("app", "s", "group-b") == "Release"
    assert len(calls) == 1
    assert r.resolve("app-2", "s", "group-a") == "Release"
    assert len(calls) == 2


# multica: bot_identity_test.go TestBotNameResolverCachesTransientAndBrieflyCachesPermissionFailure
def test_resolver_caches_transient_per_group_and_permission_briefly_per_app() -> None:
    outcomes: list[Any] = [RuntimeError("dingtalk: 503 unavailable"),
                           dt.MissingChatManage("missing qyapi_chat_manage"), "Release"]
    calls: list[str] = []

    def lookup(app_key: str, app_secret: str, robot: str, conv: str) -> str:
        calls.append(conv)
        out = outcomes[len(calls) - 1]
        if isinstance(out, Exception):
            raise out
        return out

    clock = [1000.0]
    r = dt.BotNameResolver()
    r.lookup = lookup
    r.now = lambda: clock[0]
    for _ in range(2):
        with pytest.raises(RuntimeError) as exc:
            r.resolve("app", "s", "group")
        assert not isinstance(exc.value, dt.MissingChatManage)
    assert len(calls) == 1

    clock[0] += dt.BOT_NAME_ERROR_CACHE_TTL_SEC + 1
    with pytest.raises(dt.MissingChatManage):
        r.resolve("app", "s", "group")
    with pytest.raises(dt.MissingChatManage):
        r.resolve("app", "s", "another-group")
    assert len(calls) == 2

    clock[0] += dt.BOT_NAME_PERMISSION_CACHE_TTL_SEC + 1
    assert r.resolve("app", "s", "group") == "Release"
    assert len(calls) == 3


# multica: bot_identity_test.go TestBotNameResolverRefreshesSuccessfulNameAfterTTL
def test_resolver_refreshes_successful_name_after_ttl() -> None:
    names = iter(["Release Bot", "Release Bot Renamed"])
    calls: list[str] = []

    def lookup(app_key: str, app_secret: str, robot: str, conv: str) -> str:
        calls.append(conv)
        return next(names)

    clock = [1000.0]
    r = dt.BotNameResolver()
    r.lookup = lookup
    r.now = lambda: clock[0]
    assert r.resolve("app", "s", "group") == "Release Bot"
    clock[0] += dt.BOT_NAME_CACHE_TTL_SEC - 1
    assert r.resolve("app", "s", "group") == "Release Bot" and len(calls) == 1
    clock[0] += 2
    assert r.resolve("app", "s", "group") == "Release Bot Renamed" and len(calls) == 2


# multica: bot_identity_test.go TestBotNameResolverTimesOutDetachedLookup
def test_lookup_is_bounded_by_lookup_timeout(monkeypatch: pytest.MonkeyPatch, fresh_tokens: None) -> None:
    monkeypatch.setattr(dt, "BOT_NAME_LOOKUP_TIMEOUT_SEC", 0.05)

    def slow_group(url: str, body: dict[str, Any], headers: dict[str, str]) -> tuple[int, dict[str, Any]]:
        time.sleep(0.5)
        return 200, {"chatbotInstanceVOList": [{"robotCode": "app", "name": "Release"}]}

    monkeypatch.setattr(dt, "http_json", _fake_api(slow_group))
    with pytest.raises((TimeoutError, RuntimeError)):
        dt.BotNameResolver().resolve("app", "secret", "group")


# multica: bot_identity_test.go TestBotNameResolverCollapsesLookupsAndBoundsCache
def test_concurrent_resolves_share_one_lookup_and_cache_stays_bounded(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(dt, "BOT_NAME_CACHE_MAX", 2)
    entered, release = threading.Event(), threading.Event()
    calls: list[str] = []

    def lookup(app_key: str, app_secret: str, robot: str, conv: str) -> str:
        calls.append(conv)
        entered.set()
        release.wait(5)
        return "Release"

    r = dt.BotNameResolver()
    r.lookup = lookup
    results: list[str] = []
    threads = [threading.Thread(target=lambda g=g: results.append(r.resolve("app", "secret", g)))
               for g in ("group-a", "group-b")]
    threads[0].start()
    assert entered.wait(5)
    threads[1].start()
    release.set()
    for t in threads:
        t.join(5)
    assert results == ["Release", "Release"]
    assert len(calls) == 1

    r._cache["expired"] = ("", None, r.now() - 1)
    for app in ("app-b", "app-c"):
        assert r.resolve(app, "secret", "group-a") == "Release"
    assert len(r._cache) == 2 and "expired" not in r._cache


# multica: bot_identity_test.go TestBotNameResolverRetriesGroupSpecificFailureForAnotherGroup
# 注：Go 版本里是并发的（group-a 卡住、group-b 在等）；这里只验结果：组特定的失败不挡另一个群
def test_group_specific_failure_does_not_block_another_group() -> None:
    calls: list[str] = []

    def lookup(app_key: str, app_secret: str, robot: str, conv: str) -> str:
        calls.append(conv)
        if conv == "group-a":
            raise RuntimeError("dingtalk: robot 'app' is absent from group 'group-a' bot list")
        return "Release"

    r = dt.BotNameResolver()
    r.lookup = lookup
    with pytest.raises(RuntimeError, match="absent from group"):
        r.resolve("app", "secret", "group-a")
    assert r.resolve("app", "secret", "group-b") == "Release"
    assert calls == ["group-a", "group-b"]
