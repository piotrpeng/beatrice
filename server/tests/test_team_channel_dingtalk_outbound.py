"""钉钉适配器出站侧的移植用例：发消息、Markdown 切分、图片下载地址校验、Stream 帧与连接、令牌、按会话排队。

每条用例上一行注明 Go 来源（``# multica: <文件>.go <用例名>``）。Go 专有的（singleflight、context 取消、
goroutine 泄漏、gorilla 连接细节）没有移植。入站翻译相关的断言也没有移植（见各用例里的注释）。
"""

from __future__ import annotations

import ipaddress
import json
import queue
import socket
import threading
import time
import urllib.parse
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

import pytest
from websockets.frames import Frame, Opcode
from websockets.server import ServerProtocol
from websockets.sync.server import ServerConnection, serve

from awb_cp.team import channel_dingtalk as dt
from awb_cp.team import channel_engine as ce

TOKEN_PATH = "/v1.0/oauth2/accessToken"
DOWNLOAD_PATH = "/v1.0/robot/messageFiles/download"
P2P_SEND = "/v1.0/robot/oToMessages/batchSend"
GROUP_SEND = "/v1.0/robot/groupMessages/send"
REPLY_EMOTION = "/v1.0/robot/emotion/reply"
RECALL_EMOTION = "/v1.0/robot/emotion/recall"
OPEN_PATH = "/v1.0/gateway/connections/open"
SEND_PATHS = (P2P_SEND, GROUP_SEND)

PNG = b"\x89PNG\r\n\x1a\n" + bytes(64)
JPEG = b"\xff\xd8\xff\xe0" + bytes(64)
SVG = b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
OK_SEND = (200, {"processQueryKey": "pqk-1", "success": True})


def nbytes(text: str) -> int:
    return len(text.encode("utf-8"))


class FakeAPI:
    """替身 ``dt.http_json``：记下每次请求。``route(path, body, headers, n)`` 返回 None 时落到默认
    （换令牌 / 发送成功）。``n`` 是本路径第几次请求（含本次）。"""

    def __init__(self) -> None:
        self.route = None
        self.calls: list[dict] = []

    def __call__(self, url, body, headers):
        path = urllib.parse.urlsplit(url).path
        self.calls.append({"path": path, "body": body, "headers": headers})
        if self.route is not None:
            hit = self.route(path, body, headers, self.count(path))
            if hit is not None:
                return hit
        if path == TOKEN_PATH:
            return 200, {"accessToken": f"tok-{self.count(TOKEN_PATH)}", "expireIn": 7200}
        return OK_SEND

    def count(self, path: str) -> int:
        return sum(1 for c in self.calls if c["path"] == path)

    def business(self) -> list[dict]:
        return [c for c in self.calls if c["path"] != TOKEN_PATH]

    def wire(self) -> list[tuple[str, dict]]:
        """发消息接口真正收到的 msgParam：(原始字符串, 解码后的 dict)。"""
        out = []
        for c in self.calls:
            if c["path"] in SEND_PATHS:
                raw = c["body"]["msgParam"]
                out.append((raw, json.loads(raw)))
        return out


@pytest.fixture(autouse=True)
def _reset_module_state():
    dt._tokens.clear()
    dt._SLOTS.clear()
    yield
    dt._tokens.clear()
    dt._SLOTS.clear()


@pytest.fixture
def api(monkeypatch) -> FakeAPI:
    fake = FakeAPI()
    monkeypatch.setattr(dt, "http_json", fake)
    return fake


@pytest.fixture
def public_fetch(monkeypatch):
    """替换公网下载：记下请求过的地址，返回 PNG。"""
    seen: list[str] = []

    def fake(url: str) -> bytes:
        seen.append(url)
        return PNG

    monkeypatch.setattr(dt, "fetch_public", fake)
    return seen


def make_channel(handler=None) -> dt.DingTalkChannel:
    info = ce.InstallationInfo(id="inst", channel_type="dingtalk", config={"app_key": "ak"},
                               secrets={"app_secret": "sk"}, updated_at="")
    return dt.DingTalkChannel(info, handler)


def group_msg(text: str, quote: str = "", chat: str = "cid-g") -> ce.OutboundMessage:
    return ce.OutboundMessage(chat_id=chat, text=text, chat_type=ce.GROUP, quote=quote)


def p2p_msg(text: str, staff: str = "staff-1", chat: str = "cid") -> ce.OutboundMessage:
    return ce.OutboundMessage(chat_id=chat, text=text, chat_type=ce.P2P, sender_id=staff)


# ---------------------------------------------------------------------------
# markdown_test.go
# ---------------------------------------------------------------------------

# multica: markdown_test.go TestQuotePreview_ByteBudget
def test_quote_preview_byte_budget():
    for unit in ("x", "界", "🚀"):
        for length in (63, 64, 65, 252, 253, 256, 257, 512, 16001):
            body = unit * length
            want = body
            if nbytes(body) > 256:
                want = unit * (252 // nbytes(unit)) + "\n..."
            got = dt.quote_preview(body)
            assert got == want, f"preview for {length} x {unit!r}"
            assert nbytes(got) <= 256
    # 字节截断可能落在多字节字符中间：中英文混排时单独重复一个字符测不出这个边界
    for prefix in ("a", "ab", "abc"):
        for unit in ("界", "🚀"):
            body = prefix + unit * 300
            want = prefix + unit * ((252 - nbytes(prefix)) // nbytes(unit)) + "\n..."
            got = dt.quote_preview(body)
            assert got == want, f"mixed preview for {prefix!r} + {unit!r}"
            assert nbytes(got) <= 256


# multica: markdown_test.go TestChunkMarkdown_ShortPassthrough
def test_chunk_markdown_short_body_passes_through():
    body = "a short body"
    assert dt.chunk_markdown(body) == [body]


# multica: markdown_test.go TestChunkMarkdown_SplitsUnderByteBudget
def test_chunk_markdown_splits_under_byte_budget():
    body = ("x" * 1000 + "\n") * 40  # 约 40 KB
    chunks = dt.chunk_markdown(body)
    assert len(chunks) >= 2
    for i, c in enumerate(chunks):
        assert nbytes(c) <= dt.MARKDOWN_BYTE_BUDGET, f"chunk {i} exceeds budget"
    assert "".join(chunks) == body


# multica: markdown_test.go TestChunkMarkdown_ReopensCodeFence
def test_chunk_markdown_reopens_code_fence():
    body = "```\n" + ("y" * 500 + "\n") * 40 + "```\n"
    chunks = dt.chunk_markdown(body)
    assert len(chunks) >= 2, "the long code block must split"
    for i, c in enumerate(chunks):
        assert nbytes(c) <= dt.MARKDOWN_BYTE_BUDGET, f"chunk {i} exceeds budget"
        assert c.count("```") % 2 == 0, f"chunk {i} has unbalanced code fences"


# multica: markdown_test.go TestChunkMarkdown_ReopenPreservesLanguage
def test_chunk_markdown_reopen_preserves_fence_language():
    body = "```go\n" + ("y" * 500 + "\n") * 40 + "```\n"
    chunks = dt.chunk_markdown(body)
    assert len(chunks) >= 2
    assert chunks[1].startswith("```go\n"), chunks[1][:12]


# multica: markdown_test.go TestChunkMarkdown_HardSplitsOversizedLine
def test_chunk_markdown_hard_splits_oversized_line():
    body = "z" * (dt.MARKDOWN_BYTE_BUDGET * 2 + 50)  # 单行，没有换行
    chunks = dt.chunk_markdown(body)
    assert len(chunks) >= 2, "oversized single line must hard-split"
    for i, c in enumerate(chunks):
        assert nbytes(c) <= dt.MARKDOWN_BYTE_BUDGET, f"hard-split chunk {i} exceeds budget"
    assert "".join(chunks) == body


# multica: markdown_test.go TestChunkMarkdown_OversizedLineInsideCodeFence
def test_chunk_markdown_oversized_line_inside_code_fence():
    oversized = "a" * (dt.MARKDOWN_BYTE_BUDGET * 2 + 50)
    chunks = dt.chunk_markdown("```\n" + oversized + "\n```\n")
    assert len(chunks) >= 2, "oversized fenced line must split"
    for i, c in enumerate(chunks):
        assert nbytes(c) <= dt.MARKDOWN_BYTE_BUDGET, f"chunk {i} exceeds budget"
        assert c.count("```") % 2 == 0, f"chunk {i} has unbalanced code fences"
        # 不能出现空代码块：至少要有一行正文，不只是围栏和空行
        assert any(ln.strip() and not ln.strip().startswith("```") for ln in c.split("\n")), \
            f"chunk {i} is an empty code block"


# multica: markdown_test.go TestChunkMarkdown_LongFenceInfoCannotExhaustPieceBudget
def test_chunk_markdown_long_fence_info_cannot_exhaust_piece_budget():
    # 开头那行刚好卡在普通行的预算内，紧接着的代码行强制走硬切。Go 旧实现这里会让 pieceBudget 变负并 panic。
    content_budget = dt.MARKDOWN_BYTE_BUDGET - len(dt.FENCE_CLOSE)
    fence = "```" + "x" * (content_budget - 5)
    body = fence + "\n" + "界" * dt.MARKDOWN_BYTE_BUDGET + "\n```\n"
    chunks = dt.chunk_markdown(body)
    assert len(chunks) >= 2, "pathological fenced body must split"
    for i, chunk in enumerate(chunks):
        assert nbytes(chunk) <= dt.MARKDOWN_BYTE_BUDGET, f"chunk {i} exceeds budget"
        assert chunk.count("```") % 2 == 0, f"chunk {i} has unbalanced fences"


# multica: markdown_test.go TestHardSplitDefendsAgainstInvalidBudget
# Go 的 hardSplit 是内部函数；Python 对应的是 chunk_markdown 里的同一段硬切，用极小 / 非法预算走它。
@pytest.mark.parametrize("budget", [-1, 0, 1])
def test_hard_split_defends_against_invalid_budget(budget):
    body = "界界"
    pieces = dt.chunk_markdown(body, budget, budget)
    assert "".join(pieces) == body


# multica: markdown_test.go TestQuotePreviewPreservesLiteralParagraphsAndByteBudget
def test_quote_preview_preserves_literal_paragraphs_and_byte_budget():
    cases = [
        ("", ""),
        (" \n\t", ""),
        ("**literal** [link](url)\nsecond line\n\nLater paragraph",
         "**literal** [link](url)\nsecond line\n\nLater paragraph"),
        ("First\r\n \t\r\nLater", "First\n \t\nLater"),
        ("界" * 86, "界" * 84 + "\n..."),
        ("x" * 256, "x" * 256),
        ("x" * 256 + "\n\nLater", "x" * 252 + "\n..."),
        ("Already shortened\n...", "Already shortened\n..."),
    ]
    for body, want in cases:
        got = dt.quote_preview(body)
        assert got == want, f"quote preview of {body[:20]!r}"
        assert nbytes(got) <= 256
        assert dt.quote_preview(got) == got, "rendering an already stored preview changed it"


# multica: markdown_test.go TestMarkdownTitlePreservesSource
def test_markdown_title_preserves_source():
    bodies = [
        "# PR8125 标题\n\n第一段：苹果。\n\n第二段：香蕉。",
        "\n## **Status** `ready` ##\nbody  ",
        "Read [the **result**](https://example.test/result?token=private).",
        "Read [the result][report].\n\n[report]: https://example.test/result",
        "![](https://example.test/private.png)",
        "```go\nfmt.Println(\"# **hello** &amp;\")\n```",
        "~~~sh\necho ready\n~~~",
        "    value := \"[keep](literal)\"\n",
        "`**literal** &amp; \\*` and <https://example.test/result>",
        "\\*literal\\* &amp; &#35; <tag>",
        "- **First answer**\n- Second answer\n\n> Quoted answer",
        "| Result | State |\n| --- | --- |\n| One | Done |",
        "#\n\n---\n\n***\n\n>\n<!-- hidden -->",
        "界🚀" * 2000 + "\n\nFinal conclusion.",
    ]
    for body in bodies:
        assert dt.markdown_title(body) == body, "title lost source"
    # 空白标题的兜底文案：Python 有意不同于 Go 的 "Multica has replied."
    for blank in ("", " \n\t"):
        assert dt.markdown_title(blank) == "Kwork 已回复。"


# multica: markdown_test.go TestChunkMarkdownWithFirstBudgetPreservesUTF8AtTinyBudgets
def test_chunk_markdown_utf8_at_tiny_budgets():
    body = "界🚀界🚀"
    chunks = dt.chunk_markdown(body, 1, 2)
    assert "".join(chunks) == body, "small budgets lost or duplicated source"
    for chunk in chunks:
        chunk.encode("utf-8")  # 切开多字节字符会在这里抛 UnicodeEncodeError


# ---------------------------------------------------------------------------
# outbound_send_test.go
# ---------------------------------------------------------------------------

# multica: outbound_send_test.go TestSender_P2PSendHitsBatchSend
def test_sender_p2p_send_hits_batch_send(api):
    key = make_channel().send(p2p_msg("hi", staff="staff-1", chat="cid"))
    assert key == "pqk-1"
    (call,) = api.business()
    body = call["body"]
    assert call["path"] == P2P_SEND
    assert body["robotCode"] == "ak"  # robotCode 就是 AppKey
    assert body["userIds"] == ["staff-1"]
    assert body["msgKey"] == "sampleMarkdown"
    assert "atUserIds" not in body
    assert json.loads(body["msgParam"])["text"] == "hi", "1:1 Markdown must carry no sender mention"


# multica: outbound_send_test.go TestSender_GroupSendHitsGroupMessages
def test_sender_group_send_hits_group_messages(api):
    make_channel().send(group_msg("hi", chat="cid-g"))
    (call,) = api.business()
    assert call["path"] == GROUP_SEND
    assert call["body"]["openConversationId"] == "cid-g"
    assert call["body"]["msgKey"] == "sampleMarkdown"
    assert "atUserIds" not in call["body"]


# multica: outbound_send_test.go TestPrependMarkdownQuoteSkipsEmptyQuote
def test_prepend_markdown_quote_skips_empty_quote():
    assert dt.prepend_markdown_quote("answer", " \n ") == "answer"


# multica: outbound_send_test.go TestPrependMarkdownQuoteSeparatesQuoteFromReply
def test_prepend_markdown_quote_separates_quote_from_reply():
    assert dt.prepend_markdown_quote("answer", "question") == "> question\n\n---\n\nanswer"


# multica: outbound_send_test.go TestSender_EmojiReactionUsesDefaultRobotReaction
def test_sender_emoji_reaction_uses_default_robot_reaction(api):
    assert dt.EMOTION_ACKNOWLEDGED == "收到" and dt.EMOTION_DONE == "Done"
    dt.set_emoji_reaction("ak", "sk", "cid-g", "msg-original", dt.EMOTION_ACKNOWLEDGED, False)
    add = api.business()[-1]
    assert add["path"] == REPLY_EMOTION
    assert add["body"]["emotionType"] == 1 and add["body"]["emotionName"] == "收到"
    assert "textEmotion" not in add["body"]
    assert add["body"]["openMsgId"] == "msg-original"

    dt.set_emoji_reaction("ak", "sk", "cid-g", "msg-original", dt.EMOTION_DONE, False)
    done = api.business()[-1]
    assert done["path"] == REPLY_EMOTION and done["body"]["emotionName"] == "Done"

    dt.set_emoji_reaction("ak", "sk", "cid-g", "msg-original", dt.EMOTION_ACKNOWLEDGED, True)
    recall = api.business()[-1]
    assert recall["path"] == RECALL_EMOTION
    assert recall["body"]["emotionType"] == 1 and recall["body"]["emotionName"] == "收到"


# multica: outbound_send_test.go TestSender_EmojiReactionRejectsUnknownName
def test_sender_emoji_reaction_rejects_unknown_name(api):
    with pytest.raises(RuntimeError):
        dt.set_emoji_reaction("ak", "sk", "cid", "msg", "未注册名称", False)
    assert api.business() == []


# multica: outbound_send_test.go TestSender_EmojiReactionSupportsP2P
def test_sender_emoji_reaction_supports_p2p(api):
    dt.set_emoji_reaction("ak", "sk", "cid-p2p", "msg-p2p", dt.EMOTION_ACKNOWLEDGED, False)
    (call,) = api.business()
    assert call["path"] == REPLY_EMOTION
    assert call["body"]["openConversationId"] == "cid-p2p" and call["body"]["openMsgId"] == "msg-p2p"


# multica: outbound_send_test.go TestSender_EmojiReactionRequiresConversationAndMessageIDs
def test_sender_emoji_reaction_requires_conversation_and_message_ids(api):
    with pytest.raises(RuntimeError):
        dt.set_emoji_reaction("ak", "sk", "cid", "", dt.EMOTION_ACKNOWLEDGED, False)
    with pytest.raises(RuntimeError):
        dt.set_emoji_reaction("ak", "sk", "", "msg", dt.EMOTION_ACKNOWLEDGED, False)
    assert api.calls == [], "missing ids must fail before any API call"


# multica: outbound_send_test.go TestSender_EmojiReactionRefreshesTokenOn401
def test_sender_emoji_reaction_refreshes_token_on_401(api):
    def route(path, body, headers, n):
        if path == REPLY_EMOTION and n == 1:
            return 401, {"code": "unauthorized", "message": "token expired"}
        return None

    api.route = route
    dt.set_emoji_reaction("ak", "sk", "cid", "msg", dt.EMOTION_ACKNOWLEDGED, False)
    assert api.count(TOKEN_PATH) == 2, "token must be minted again after the 401"
    assert api.count(REPLY_EMOTION) == 2


# multica: outbound_send_test.go TestSender_EmojiReactionRejectsSuccessFalse
def test_sender_emoji_reaction_rejects_success_false(api):
    api.route = lambda path, body, headers, n: (200, {"success": False}) if path == REPLY_EMOTION else None
    with pytest.raises(RuntimeError):
        dt.set_emoji_reaction("ak", "sk", "cid", "msg", dt.EMOTION_ACKNOWLEDGED, False)


# multica: outbound_send_test.go TestSender_P2PWithoutStaffIDFails
def test_sender_p2p_without_staff_id_fails():
    with pytest.raises(RuntimeError):
        dt.send_requests("ak", ce.OutboundMessage(chat_id="cid", text="hi", chat_type=ce.P2P))


# multica: outbound_send_test.go TestSender_RefreshesTokenOn401
def test_sender_refreshes_token_on_401(api):
    def route(path, body, headers, n):
        if path == GROUP_SEND and n == 1:
            return 401, {"code": "unauthorized", "message": "token expired"}
        return None

    api.route = route
    make_channel().send(group_msg("hi", chat="cid-g"))
    assert api.count(TOKEN_PATH) == 2, "token fetched once initially and once on refresh"
    assert api.count(GROUP_SEND) == 2, "send attempted twice: 401 then retry"


# multica: outbound_send_test.go TestClient_CachesAccessToken
def test_client_caches_access_token(api):
    for _ in range(3):
        dt.access_token("ak", "sk")
    assert api.count(TOKEN_PATH) == 1, "token must be cached"
    dt._invalidate("ak")
    dt.access_token("ak", "sk")
    assert api.count(TOKEN_PATH) == 2, "after invalidation the next call refetches"


# multica: outbound_send_test.go TestClient_RefreshesExpiredToken
def test_client_refreshes_expired_token(api, monkeypatch):
    now = [1_700_000_000.0]
    monkeypatch.setattr(dt, "time", SimpleNamespace(time=lambda: now[0], monotonic=time.monotonic))
    dt.access_token("ak", "sk")
    now[0] += 2 * 3600  # expireIn=7200，提前 5 分钟换，跨过了缓存期
    dt.access_token("ak", "sk")
    assert api.count(TOKEN_PATH) == 2, "cache expired, token must be minted again"


# multica: outbound_send_test.go TestSender_LongSingleLineAnswerBlockquotePreservesEveryChunk
def test_sender_long_single_line_answer_blockquote_preserves_every_chunk(api):
    source = "界" * 15000
    make_channel().send(group_msg("> " + source, chat="group"))
    wire = api.wire()
    assert len(wire) >= 2, "long answer must exercise chunking"
    joined = []
    for i, (raw, param) in enumerate(wire):
        assert nbytes(raw) <= dt.MARKDOWN_PAYLOAD_BYTE_BUDGET, f"chunk {i} exceeds the payload budget"
        assert param["text"].startswith("> ") and param["title"] == param["text"], f"chunk {i} lost its blockquote"
        joined.append(param["text"][2:])
    assert "".join(joined) == source, "answer blockquote content was lost or duplicated across chunks"


# ---------------------------------------------------------------------------
# outbound_payload_test.go
# ---------------------------------------------------------------------------

# multica: outbound_payload_test.go TestSenderProactivePayloadBudgetPreservesBody
@pytest.mark.parametrize("kind", [ce.GROUP, ce.P2P])
@pytest.mark.parametrize("answer", [
    "<&>\"\\" * 6000,  # JSON 转义会把字节撑大
    "界🚀" * 6000,
    "# " + "heading" * 2200,
    "\x01" * 16000,
], ids=["json-escape", "multibyte", "heading", "control-bytes"])
def test_sender_proactive_payload_budget_preserves_body(api, kind, answer):
    msg = (ce.OutboundMessage(chat_id="group", text=answer, chat_type=ce.GROUP) if kind == ce.GROUP
           else p2p_msg(answer, staff="staff", chat="group"))
    make_channel().send(msg)
    rebuilt = []
    for raw, param in api.wire():
        assert nbytes(raw) <= 15000, "invalid serialized payload"
        rebuilt.append(param["text"])
    assert "".join(rebuilt) == answer, "chunking lost or duplicated answer bytes"


# multica: outbound_payload_test.go TestSenderQuotedChunksPreserveOneSourceAndWholeAnswer
@pytest.mark.parametrize("answer", [
    "short answer",
    "a" * 30000,
    "answer line\n" * 1273,
    "answer line\n" * 2728,
], ids=["combined", "long-single-line", "14000-multi-line", "30000-multi-line"])
def test_sender_quoted_chunks_preserve_one_source_and_whole_answer(api, answer):
    prefix = "> question\n\n---\n\n"
    make_channel().send(group_msg(answer, quote="question", chat="group"))
    wire = api.wire()
    body = []
    for i, (raw, param) in enumerate(wire):
        assert nbytes(raw) <= 15000, "invalid serialized quoted payload"
        if i == 0:
            assert param["text"].startswith(prefix) and param["text"][len(prefix):].strip(), \
                "expected source with nonempty answer"
        body.append(param["text"])
    assert "".join(body) == prefix + answer, "quoted delivery lost or duplicated source/answer bytes"


# multica: outbound_payload_test.go TestQuotedFirstChunkReservesPrefixForFencedAnswer
@pytest.mark.parametrize("line", ["界" * 100 + "\n", "界" * 6000 + "\n"], ids=["short-lines", "long-lines"])
def test_quoted_first_chunk_reserves_prefix_for_fenced_answer(line):
    code = line * 30
    chunks = dt.reply_markdown_chunks("```go\n" + code + "```\n", "source")
    assert len(chunks) >= 2, "fenced answer must split"
    prefix = dt.prepend_markdown_quote("", "source")
    recovered = []
    for i, (title, text) in enumerate(chunks):
        body = text
        if i == 0:
            assert body.startswith(prefix), "first answer has no source"
            body = body[len(prefix):]
        assert title == body, "first/title invariant lost"
        assert body.startswith("```go\n") and body.strip(), f"fence invariant lost in chunk {i}"
        wire = json.dumps({"title": title, "text": text}, ensure_ascii=False)
        assert nbytes(wire) <= 15000, "payload exceeds limit"
        body = body[len("```go\n"):]
        body = body[:-len("```\n")] if body.endswith("```\n") else body[:-len("\n```")]
        recovered.append(body)
    assert "".join(recovered) == code, "fenced answer changed"


# multica: outbound_payload_test.go TestSenderEscapedAnswerWithMultilineQuote
@pytest.mark.parametrize("quote", ["a\n" * 128, "*\n" * 128], ids=["a", "*"])
def test_sender_escaped_answer_with_multiline_quote(api, quote):
    answer = "\x01" * 16000
    make_channel().send(group_msg(answer, quote=quote, chat="group"))
    prefix = dt.prepend_markdown_quote("", quote)
    recovered = []
    for i, (raw, param) in enumerate(api.wire()):
        body = param["text"]
        if i == 0:
            assert body.startswith(prefix), "first answer lost source attribution"
            body = body[len(prefix):]
        assert nbytes(raw) <= 15000 and body != "" and param["title"] == body, \
            "wire budget, nonempty answer, or full title invariant violated"
        recovered.append(body)
    assert "".join(recovered) == answer, "answer bytes were lost or duplicated"


# ---------------------------------------------------------------------------
# outbound_preview_test.go
# ---------------------------------------------------------------------------

SERIALIZED_CASES = [
    ("short-answer", "**Result**: see [details](https://example.test/result?x=1&y=2).\n\nSecond paragraph.",
     "# Original question"),
    ("reviewer-example", "a" * 12000, ""),
    ("paragraph-boundary", "a" * 6000 + "\n\n" + "b" * 6000, ""),
    ("old-body-boundary", "b" * 16000, ""),
    ("documented-limit", "c" * 15000, ""),
    ("multibyte", "界🚀" * 6000, ""),
    ("json-escaping", "<&>\"\\" * 6000, ""),
    ("control-bytes", "\x01" * 16000, ""),
    ("source-quote", "answer\n" * 3000, "Question <>&\"\n" * 1200),
]


# multica: outbound_preview_test.go TestSender_SerializedMarkdownBudgetPreservesAnswer
@pytest.mark.parametrize("transport", ["group", "private"])
@pytest.mark.parametrize("name, answer, quote", SERIALIZED_CASES, ids=[c[0] for c in SERIALIZED_CASES])
def test_sender_serialized_markdown_budget_preserves_answer(api, transport, name, answer, quote):
    if transport == "private":
        msg = p2p_msg(answer, staff="staff", chat="group")
        msg.quote = quote  # 单聊不带引用，这里传进去也应被忽略
        prefix = ""
        want = answer
    else:
        msg = group_msg(answer, quote=quote, chat="group")
        prefix = dt.prepend_markdown_quote("", quote)
        want = dt.prepend_markdown_quote(answer, quote)
    make_channel().send(msg)
    delivered = []
    for i, (raw, param) in enumerate(api.wire()):
        assert nbytes(raw) <= 15000, f"chunk {i} msgParam exceeds payload budget"
        answer_part = param["text"]
        if i == 0:
            assert answer_part.startswith(prefix), "first chunk lost source attribution"
            answer_part = answer_part[len(prefix):]
        assert answer_part.strip(), "chunk has no answer"
        assert param["title"] == answer_part, f"chunk {i} title lost answer bytes or included presentation metadata"
        delivered.append(param["text"])
    assert "".join(delivered) == want, "answer or quote was lost, duplicated or changed"


# multica: outbound_preview_test.go TestSender_FullCodeTitlesPreserveSourceAndApplyQuotePolicy
# 注：Go 版末尾还断言了入站侧对引用卡的翻译（inboundFromCallback 的 "[quoted content unavailable]" 策略），
# 那一段属于入站翻译，这里没有移植。
@pytest.mark.parametrize("transport", ["group", "private"])
def test_sender_full_code_titles_preserve_source(api, transport):
    code = "const available = primary || fallback;\n" * 700
    text = "```js\n" + code + "```\n"
    if transport == "group":
        make_channel().send(group_msg(text, chat="group"))
    else:
        make_channel().send(p2p_msg(text, staff="staff", chat="group"))
    wire = api.wire()
    assert len(wire) >= 2, "long fenced answer did not split"
    recovered = []
    for i, (raw, param) in enumerate(wire):
        assert nbytes(raw) <= 15000 and param["title"] == param["text"] and param["title"].startswith("```js\n"), \
            f"chunk {i} has an incomplete code title or exceeds wire budget"
        closing = "```\n" if i == len(wire) - 1 else "\n```"  # 非末段靠合成的收尾围栏闭合
        assert param["title"].endswith(closing), f"chunk {i} lost its closing fence"
        recovered.append(param["title"][len("```js\n"):-len(closing)])
    assert "".join(recovered) == code, "splitting lost, duplicated or altered source code"


# multica: outbound_preview_test.go TestSender_TitleQuoteRoundTripPreservesCompleteMarkdown
# 注：Go 版后半段把 title 当成引用回调喂给入站翻译断言 "> ..." 引用格式，入站部分没有移植，这里只保留出站侧。
@pytest.mark.parametrize("transport", ["group", "private"])
def test_sender_title_quote_round_trip_sends_one_message_with_full_title(api, transport):
    answer = "第一段判断。\n\n第二段有 <tag> 和 [资料](https://example.test/a?x=1&y=2)。\n\n```js\nconst available = primary;\n```\n\n第三段结论。"
    if transport == "group":
        make_channel().send(group_msg(answer, chat="group"))
    else:
        make_channel().send(p2p_msg(answer, staff="staff", chat="group"))
    wire = api.wire()
    assert len(wire) == 1, f"short answer split into {len(wire)} messages"
    assert wire[0][1]["title"] == answer


# multica: outbound_layout_test.go TestSender_SourceQuotePreservesLinksAndLineBreaks
# 注：Go 版用 goldmark 渲染引用后比对 HTML，Python 侧没有同等渲染器，这里只保留「引用里不能有多余的 URL 转义、
# 只发出一条消息」两条可移植的断言。
@pytest.mark.parametrize("quote", [
    "[标签](https://example.com)\n普通 (括号)\n\n省略段落",
    "第一行 a-b C:\\tmp\\a\n第二行 *literal*\n\nOmitted paragraph",
    "question",
], ids=["link-parentheses", "literal-multiline", "single-line"])
def test_sender_source_quote_preserves_links_and_line_breaks(api, quote):
    make_channel().send(group_msg("**answer**", quote=quote, chat="group"))
    wire = api.wire()
    assert len(wire) == 1, f"sent {len(wire)} messages"
    text = wire[0][1]["text"]
    assert "\\(" not in text and "\\)" not in text, f"unnecessary URL escapes: {text!r}"
    assert text.endswith("**answer**"), "answer must follow the quote unchanged"


# multica: outbound_boundary_test.go TestSender_EmojiReactionCredentialAndTerminalFailures
@pytest.mark.parametrize(
    ("app_key", "token_status", "reaction_status", "want_token", "want_reaction"),
    [
        pytest.param("", 200, 200, 0, 0, id="missing-robot"),
        pytest.param("robot", 500, 200, 1, 0, id="token-failure"),
        pytest.param("robot", 200, 401, 2, 2, id="retry-exhausted"),
        pytest.param("robot", 200, 403, 1, 1, id="forbidden"),
    ],
)
def test_sender_emoji_reaction_credential_and_terminal_failures(api, app_key, token_status, reaction_status,
                                                                want_token, want_reaction):
    def route(path, body, headers, n):
        if path == TOKEN_PATH:
            return token_status, {"accessToken": "token", "expireIn": 7200}
        return reaction_status, {"success": True}

    api.route = route
    with pytest.raises(RuntimeError):
        dt.set_emoji_reaction(app_key, "sk", "cid", "source", dt.EMOTION_ACKNOWLEDGED, False)
    assert api.count(TOKEN_PATH) == want_token
    assert api.count(REPLY_EMOTION) == want_reaction


# ---------------------------------------------------------------------------
# ws_frame_test.go
# ---------------------------------------------------------------------------

RAW_CALLBACK = json.dumps({
    "specVersion": "1.0", "type": "CALLBACK",
    "headers": {"topic": dt.BOT_TOPIC, "messageId": "mid-1", "contentType": "application/json"},
    "data": json.dumps({"msgId": "m"}),
})


# multica: ws_frame_test.go TestDataFrame_Accessors
def test_frame_callback_reaches_handler_and_acks(api):
    frame = json.loads(RAW_CALLBACK)
    assert frame["type"] == "CALLBACK"
    assert frame["headers"]["topic"] == dt.BOT_TOPIC and frame["headers"]["messageId"] == "mid-1"
    ch = make_channel()
    got: list[dict] = []
    ch._on_message = got.append  # 只看帧层：翻译和入队不在这里测
    ws = FakeWS()
    assert ch._frame(ws, RAW_CALLBACK) is False
    assert got == [{"msgId": "m"}]
    ack = json.loads(ws.sent[0])
    assert ack["code"] == 200 and ack["headers"]["messageId"] == "mid-1" and ack["data"] == ""


# multica: ws_frame_test.go TestNewAckResponse_EchoesMessageID
def test_new_ack_response_echoes_message_id():
    ack = json.loads(dt._frame_response("mid-9"))
    assert ack["code"] == 200
    assert ack["headers"]["messageId"] == "mid-9"
    assert ack["headers"]["contentType"] == "application/json"
    assert ack["data"] == ""


# multica: ws_frame_test.go TestNewPongResponse_EchoesData
def test_new_pong_response_echoes_data():
    pong = json.loads(dt._frame_response("mid-2", '{"k":"v"}', "ok"))
    assert pong["message"] == "ok"
    assert pong["data"] == '{"k":"v"}'
    assert pong["headers"]["messageId"] == "mid-2"


# ---------------------------------------------------------------------------
# ws_endpoint_test.go
# ---------------------------------------------------------------------------

# multica: ws_endpoint_test.go TestOpenConnection_ReturnsDialURL
def test_open_connection_returns_dial_url(api):
    api.route = lambda path, body, headers, n: (
        (200, {"endpoint": "wss://stream.example/ws", "ticket": "tkt-123"}) if path == OPEN_PATH else None)
    got = dt.open_stream("key-1", "secret-1")
    assert got == "wss://stream.example/ws?ticket=tkt-123"
    (call,) = [c for c in api.calls if c["path"] == OPEN_PATH]
    body = call["body"]
    assert body["clientId"] == "key-1" and body["clientSecret"] == "secret-1"
    assert len(body["subscriptions"]) == 3
    assert body["subscriptions"][2] == {"type": "CALLBACK", "topic": dt.BOT_TOPIC}


# multica: ws_endpoint_test.go TestOpenConnection_ErrorsOnNon2xx
def test_open_connection_errors_on_non_2xx(api):
    api.route = lambda path, body, headers, n: (401, {"code": "unauthorized"}) if path == OPEN_PATH else None
    with pytest.raises(RuntimeError, match="401"):
        dt.open_stream("k", "s")


# multica: ws_endpoint_test.go TestOpenConnection_ErrorsOnEmptyEndpoint
def test_open_connection_errors_on_empty_endpoint(api):
    api.route = lambda path, body, headers, n: (200, {"endpoint": "", "ticket": ""}) if path == OPEN_PATH else None
    with pytest.raises(RuntimeError):
        dt.open_stream("k", "s")


# multica: ws_endpoint_test.go TestOpenConnection_RejectsInsecureEndpoint
def test_open_connection_rejects_insecure_endpoint(api):
    api.route = lambda path, body, headers, n: (
        (200, {"endpoint": "ws://stream.example/ws", "ticket": "secret-ticket"}) if path == OPEN_PATH else None)
    with pytest.raises(RuntimeError) as err:
        dt.open_stream("k", "s")
    assert "secret-ticket" not in str(err.value)


# ---------------------------------------------------------------------------
# client_test.go
# ---------------------------------------------------------------------------

# multica: client_test.go TestFetchAccessToken_Success
def test_fetch_access_token_success(api):
    api.route = lambda path, body, headers, n: (200, {"accessToken": "tok-123", "expireIn": 7200})
    assert dt.fetch_access_token("k", "s") == ("tok-123", 7200)


# multica: client_test.go TestFetchAccessToken_ErrorStatus
def test_fetch_access_token_error_status(api):
    api.route = lambda path, body, headers, n: (400, {"code": "InvalidAuthentication", "message": "bad creds"})
    with pytest.raises(RuntimeError):
        dt.fetch_access_token("k", "s")


# multica: client_test.go TestFetchAccessToken_MissingToken
def test_fetch_access_token_missing_token(api):
    api.route = lambda path, body, headers, n: (200, {"expireIn": 7200})
    with pytest.raises(RuntimeError):
        dt.fetch_access_token("k", "s")


# multica: client_test.go TestMessageFileDownloadURL
def test_message_file_download_url(api, public_fetch):
    def route(path, body, headers, n):
        if path == DOWNLOAD_PATH:
            assert headers["x-acs-dingtalk-access-token"] == "tok-1"
            assert body == {"robotCode": "ak", "downloadCode": "dl-code"}
            return 200, {"downloadUrl": "http://files.example/one"}
        return None

    api.route = route
    data, kind = dt._fetch_by_code("ak", "sk", "dl-code")
    assert public_fetch == ["http://files.example/one"]
    assert (data, kind) == (PNG, "image/png")
    assert api.count(TOKEN_PATH) == 1


# multica: client_test.go TestMessageFileDownloadURL_RefreshOn401
def test_message_file_download_url_refresh_on_401(api, public_fetch):
    def route(path, body, headers, n):
        if path != DOWNLOAD_PATH:
            return None
        if n == 1:
            return 401, {"code": "unauthorized"}
        assert headers["x-acs-dingtalk-access-token"] == "tok-2", "retry should carry the refreshed token"
        return 200, {"downloadUrl": "http://files.example/two"}

    api.route = route
    dt._fetch_by_code("ak", "sk", "dl-code")
    assert public_fetch == ["http://files.example/two"]
    assert api.count(TOKEN_PATH) == 2 and api.count(DOWNLOAD_PATH) == 2


# multica: client_test.go TestMessageFileDownloadURL_EmptyURL
def test_message_file_download_url_empty_url(api, public_fetch):
    api.route = lambda path, body, headers, n: (200, {}) if path == DOWNLOAD_PATH else None
    with pytest.raises(RuntimeError):
        dt._fetch_by_code("ak", "sk", "dl-code")
    assert public_fetch == [], "no download attempted without a URL"


# ---------------------------------------------------------------------------
# ws_connector_test.go
# ---------------------------------------------------------------------------

class FakeWS:
    """替身 websockets 同步连接：inbox 里放入站帧，sent 记下写出去的帧。"""

    def __init__(self) -> None:
        self.inbox: queue.Queue[str] = queue.Queue()
        self.sent: list[str] = []

    def __enter__(self):
        return self

    def __exit__(self, *exc) -> bool:
        return False

    def recv(self, timeout=None):
        try:
            return self.inbox.get(timeout=timeout)
        except queue.Empty:
            raise TimeoutError from None

    def send(self, data: str) -> None:
        self.sent.append(data)


@pytest.fixture
def stream(monkeypatch) -> FakeWS:
    ws = FakeWS()
    monkeypatch.setattr(dt, "open_stream", lambda app_key, app_secret: "wss://test/ws?ticket=t")
    monkeypatch.setattr(dt, "ws_connect", lambda url, **kwargs: ws)
    return ws


def run_connect(ch: dt.DingTalkChannel):
    stop = threading.Event()
    errors: list[BaseException] = []

    def target() -> None:
        try:
            ch.connect(stop, lambda: None)
        except BaseException as error:  # noqa: BLE001 - 线程里把异常带回来
            errors.append(error)

    thread = threading.Thread(target=target, daemon=True)
    thread.start()
    return stop, thread, errors


def wait_until(predicate, timeout: float = 2.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.01)
    raise AssertionError("condition not reached in time")


@pytest.mark.parametrize("reply_to_ping", [True, False], ids=["idle-peer", "unresponsive-peer"])
def test_connector_uses_websocket_heartbeat_without_application_messages(monkeypatch, reply_to_ping):
    monkeypatch.setattr(dt, "STREAM_PING_INTERVAL_SEC", 0.2)
    monkeypatch.setattr(dt, "STREAM_PING_TIMEOUT_SEC", 0.4)
    monkeypatch.setenv("no_proxy", "127.0.0.1")
    send_frame = ServerProtocol.send_frame
    pongs = 0
    still_alive = threading.Event()

    def observe_pong(protocol: ServerProtocol, frame: Frame) -> None:
        nonlocal pongs
        if frame.opcode is Opcode.PONG:
            if not reply_to_ping:
                return
            pongs += 1
            if pongs == 7:
                still_alive.set()
        send_frame(protocol, frame)

    monkeypatch.setattr(ServerProtocol, "send_frame", observe_pong)
    stop = threading.Event()

    def idle(_ws: ServerConnection) -> None:
        # No application messages. The protocol handles Ping/Pong on its own.
        stop.wait(5)

    with serve(idle, "127.0.0.1", 0, ping_interval=None) as server:
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        url = f"ws://127.0.0.1:{server.socket.getsockname()[1]}"
        monkeypatch.setattr(dt, "open_stream", lambda *_: url)
        channel = make_channel(handler=lambda msg: None)
        channel_stop, thread, errors = run_connect(channel)
        try:
            if reply_to_ping:
                wait_until(lambda: still_alive.is_set() or not thread.is_alive(), timeout=4)
                assert errors == []
                assert still_alive.is_set()
            else:
                thread.join(4)
                assert not thread.is_alive()
                assert len(errors) == 1
                assert "keepalive ping timeout" in str(errors[0])
        finally:
            channel_stop.set()
            stop.set()
            thread.join(3)
            server.shutdown()
            worker.join(3)
            assert not thread.is_alive()


# multica: ws_connector_test.go TestConnector_CallbackInvokesHandlerAndAcks
def test_connector_callback_invokes_handler_and_acks(stream):
    ch = make_channel(handler=lambda msg: None)
    got: list[dict] = []
    ch._on_message = got.append
    stop, thread, errors = run_connect(ch)
    stream.inbox.put(RAW_CALLBACK)
    wait_until(lambda: got)
    stop.set()
    thread.join(2)
    assert not errors and not thread.is_alive()
    assert got == [{"msgId": "m"}]
    ack = json.loads(stream.sent[0])
    assert ack["code"] == 200 and ack["headers"]["messageId"] == "mid-1"


# multica: ws_connector_test.go TestConnector_RespondsToSystemPing
def test_connector_responds_to_system_ping(stream):
    ch = make_channel(handler=lambda msg: None)
    stop, thread, errors = run_connect(ch)
    stream.inbox.put(json.dumps({"type": "SYSTEM", "headers": {"topic": "ping", "messageId": "ping-1"},
                                 "data": '{"k":"v"}'}))
    wait_until(lambda: stream.sent)
    pong = json.loads(stream.sent[0])
    assert pong["message"] == "ok" and pong["headers"]["messageId"] == "ping-1" and pong["data"] == '{"k":"v"}'
    stop.set()
    thread.join(2)


# multica: ws_connector_test.go TestConnector_DisconnectFrameReturnsNil
def test_connector_disconnect_frame_returns_nil(stream):
    ch = make_channel(handler=lambda msg: None)
    stop, thread, errors = run_connect(ch)
    stream.inbox.put(json.dumps({"type": "SYSTEM", "headers": {"topic": "disconnect", "messageId": "d-1"}}))
    thread.join(2)
    assert not thread.is_alive(), "connect did not return on disconnect frame"
    assert errors == [], "disconnect must return normally, not raise"


# multica: ws_connector_test.go TestConnector_CancelUnblocksRead
def test_connector_cancel_unblocks_read(stream):
    ch = make_channel(handler=lambda msg: None)
    stop, thread, errors = run_connect(ch)
    time.sleep(0.05)  # 读循环这时阻塞在 recv 上
    stop.set()
    thread.join(3)
    assert not thread.is_alive(), "stop did not unblock the read loop"
    assert errors == []


# multica: ws_connector_test.go TestConnector_SkipsMalformedFrame
def test_connector_skips_malformed_frame(stream):
    ch = make_channel(handler=lambda msg: None)
    got: list[dict] = []
    ch._on_message = got.append
    stop, thread, errors = run_connect(ch)
    stream.inbox.put("{not json")
    stream.inbox.put(RAW_CALLBACK)
    wait_until(lambda: got)
    stop.set()
    thread.join(2)
    assert errors == [], "connector did not survive a malformed frame"


# multica: ws_connector_test.go TestConnector_DialErrorDoesNotExposeTicket
def test_connector_dial_error_does_not_expose_ticket(api, monkeypatch):
    api.route = lambda path, body, headers, n: (
        (200, {"endpoint": "wss://stream.example/ws", "ticket": "supersecret"}) if path == OPEN_PATH else None)

    def refuse(url, **kwargs):
        raise OSError(f"dial failed for {url}")

    monkeypatch.setattr(dt, "ws_connect", refuse)
    ch = make_channel(handler=lambda msg: None)
    with pytest.raises(RuntimeError) as err:
        ch.connect(threading.Event(), lambda: None)
    message = str(err.value)
    assert "supersecret" not in message and "stream.example" not in message, message


# ---------------------------------------------------------------------------
# dispatch_test.go
# ---------------------------------------------------------------------------

def job(conversation_id: str, message_id: str) -> dict:
    return {"conversationId": conversation_id, "conversationType": ce.P2P, "senderStaffId": "staff-1",
            "msgId": message_id, "msgtype": "text", "text": {"content": "hello"}}


# multica: dispatch_test.go TestDispatcher_SerialPerConversation
def test_dispatcher_serial_per_conversation():
    lock = threading.Lock()
    got: list[str] = []
    done: queue.Queue = queue.Queue()

    def handle(j: dict) -> None:
        time.sleep(len(j["msgId"]) % 3 / 1000)  # 抖动一下，顺序出错就能暴露
        with lock:
            got.append(j["msgId"])
        done.put(None)

    d = dt.Dispatcher(handle)
    want = [f"m-{i}" for i in range(5)]
    for mid in want:
        d.enqueue("conv-A", job("conv-A", mid))
    for _ in want:
        done.get(timeout=2)
    assert got == want, "order broken"


# multica: dispatch_test.go TestDispatcher_ParallelAcrossConversations
def test_dispatcher_parallel_across_conversations():
    block = threading.Event()
    saw_b = threading.Event()

    def handle(j: dict) -> None:
        if j["conversationId"] == "conv-A":
            block.wait(5)
        elif j["conversationId"] == "conv-B":
            saw_b.set()

    d = dt.Dispatcher(handle)
    d.enqueue("conv-A", job("conv-A", "a1"))
    d.enqueue("conv-B", job("conv-B", "b1"))
    try:
        assert saw_b.wait(2), "conv-B was starved by conv-A's slow job"
    finally:
        block.set()


# multica: dispatch_test.go TestDispatcher_OverflowDrops
def test_dispatcher_overflow_drops():
    release = threading.Event()
    lock = threading.Lock()
    handled: list[str] = []

    def handle(j: dict) -> None:
        release.wait(5)
        with lock:
            handled.append(j["msgId"])

    d = dt.Dispatcher(handle)
    total = dt.MAX_DISPATCH_QUEUE_DEPTH + 5
    for i in range(total + 1):  # 第一条占住工人，之后把队列灌过上限
        d.enqueue("conv-A", job("conv-A", f"m-{i}"))
    release.set()

    deadline = time.monotonic() + 2
    while time.monotonic() < deadline:
        with lock:
            n = len(handled)
        assert n <= dt.MAX_DISPATCH_QUEUE_DEPTH + 1, f"handled {n} jobs (overflow must drop)"
        time.sleep(0.05)
    with lock:
        assert len(handled) > 0, "no jobs handled at all"


# multica: dispatch_test.go TestDispatcher_GlobalPendingLimitBoundsDistinctConversations
def test_dispatcher_global_pending_limit_bounds_distinct_conversations(monkeypatch):
    monkeypatch.setattr(dt, "MAX_DISPATCH_PENDING", 2)
    release = threading.Event()
    done: queue.Queue = queue.Queue()

    def handle(j: dict) -> None:
        release.wait(5)
        done.put(j["msgId"])

    d = dt.Dispatcher(handle)
    d.enqueue("conv-A", job("conv-A", "first"))
    d.enqueue("conv-B", job("conv-B", "second"))
    d.enqueue("conv-C", job("conv-C", "dropped"))
    with d._lock:  # 直接看待处理计数（Python 私有字段）
        assert d._pending == 2, "accepted pending messages"
    release.set()

    got = {done.get(timeout=1), done.get(timeout=1)}
    assert got == {"first", "second"}, f"handled messages = {got}"
    with pytest.raises(queue.Empty):
        done.get(timeout=0.02)

    wait_until(lambda: d._pending == 0)


# multica: dispatch_test.go TestDispatcher_WorkerExitsAndRestarts
def test_dispatcher_worker_exits_and_restarts():
    done: queue.Queue = queue.Queue()
    d = dt.Dispatcher(lambda j: done.put(j["msgId"]))
    d.enqueue("conv-A", job("conv-A", "first"))
    assert done.get(timeout=2) == "first"
    time.sleep(0.02)  # 给工人时间收工
    d.enqueue("conv-A", job("conv-A", "second"))
    assert done.get(timeout=2) == "second", "worker did not restart for a drained conversation"


# multica: dispatch_test.go TestDispatcher_DrainAndCloseFinishesAcceptedJobsAndRejectsNewOnes
def test_dispatcher_drain_and_close_finishes_accepted_jobs_and_rejects_new_ones():
    release = threading.Event()
    done: queue.Queue = queue.Queue()

    def handle(j: dict) -> None:
        release.wait(5)
        done.put(j["msgId"])

    d = dt.Dispatcher(handle)
    d.enqueue("conv-A", job("conv-A", "first"))
    d.enqueue("conv-A", job("conv-A", "second"))
    threading.Timer(0.1, release.set).start()
    assert d.drain_and_close(timeout=5) is True
    assert [done.get(timeout=1), done.get(timeout=1)] == ["first", "second"]
    d.enqueue("conv-A", job("conv-A", "late"))  # 关了之后不再收
    with pytest.raises(queue.Empty):
        done.get(timeout=0.3)


# ---------------------------------------------------------------------------
# media_test.go（只留地址校验、跳转、内容嗅探、张数和大小上限；入站位置和 ledger 没有移植）
# ---------------------------------------------------------------------------

# multica: media_test.go TestIsPublicDownloadAddress
@pytest.mark.parametrize(("address", "want"), [
    ("8.8.8.8", True),
    ("2606:4700:4700::1111", True),
    ("64:ff9b::808:808", True),
    ("127.0.0.1", False),
    ("10.0.0.1", False),
    ("169.254.169.254", False),
    ("100.64.0.1", False),
    ("192.0.2.1", False),
    ("::1", False),
    ("fd00::1", False),
    ("fe80::1", False),
    ("64:ff9b::7f00:1", False),
    ("64:ff9b:1::7f00:1", False),
    ("2001::ffff:7f00:1", False),
    ("2001:db8::1", False),
    ("2002:7f00:1::", False),
])
def test_is_public_download_address(address, want):
    assert dt.is_public_address(ipaddress.ip_address(address)) is want, address


# multica: media_test.go TestMediaResolver_RejectsUnsupportedDownloadURLScheme
def test_media_rejects_unsupported_download_url_scheme():
    with pytest.raises(RuntimeError) as err:
        dt.fetch_public("ftp://files.example/image?token=supersecret")
    assert "supersecret" not in str(err.value) and "files.example" not in str(err.value)


# multica: media_test.go TestMediaResolver_ProductionDialerBlocksLoopback
def test_media_production_dialer_blocks_loopback():
    with pytest.raises(RuntimeError) as err:
        dt.fetch_public("http://127.0.0.1:9/image?token=supersecret")  # 拦在连网前，端口不会被连
    assert "blocked non-public download target" in str(err.value)
    assert "supersecret" not in str(err.value)


# multica: media_test.go TestMediaResolver_DownloadErrorDoesNotExposeSignedURL
def test_media_download_error_does_not_expose_signed_url(monkeypatch):
    with socket.socket() as probe:  # 拿一个空闲端口，然后关掉，连接会被拒
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    monkeypatch.setattr(dt, "_resolve_public", lambda host, p: ["127.0.0.1"])
    with pytest.raises(RuntimeError) as err:
        dt.fetch_public(f"http://127.0.0.1:{port}/image?token=supersecret")
    message = str(err.value)
    assert "supersecret" not in message and "127.0.0.1" not in message and str(port) not in message


class _Handler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler 约定
        status, headers, body = self.server.route(self)
        self.send_response(status)
        for name, value in headers.items():
            self.send_header(name, value)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args) -> None:
        return


@contextmanager
def local_server(route):
    """只监听 127.0.0.1 的本地 HTTP 服务。route(handler) -> (status, headers, body)。"""
    server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    server.route = route
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}"
    finally:
        server.shutdown()
        server.server_close()


@pytest.fixture
def loopback_resolve(monkeypatch):
    """本地测试服务要过公网地址校验：把解析结果换成 127.0.0.1，连接本身仍是真的。"""
    monkeypatch.setattr(dt, "_resolve_public", lambda host, port: ["127.0.0.1"])


# multica: media_test.go TestMediaResolver_AcceptsProviderIssuedHTTPURL
def test_media_accepts_provider_issued_http_url(loopback_resolve):
    with local_server(lambda h: (200, {"Content-Type": "image/png"}, PNG)) as base:
        data = dt.fetch_public(base + "/image?token=supersecret")
    assert data == PNG
    assert dt.sniff_image_type(data[:512]) == "image/png"


# multica: media_test.go TestMediaResolver_RejectsCrossOriginHTTPRedirect
def test_media_rejects_cross_origin_http_redirect(loopback_resolve):
    with local_server(lambda h: (200, {}, PNG)) as target:
        with local_server(lambda h: (302, {"Location": target + "/image?token=supersecret"}, b"")) as source:
            with pytest.raises(RuntimeError) as err:
                dt.fetch_public(source + "/image")
    assert "cross-origin HTTP" in str(err.value)
    assert "supersecret" not in str(err.value)


# multica: media_test.go TestMediaResolver_AllowsSameOriginHTTPRedirectWithoutReferer
def test_media_allows_same_origin_redirect_without_referer(loopback_resolve):
    referers: list[str | None] = []

    def route(handler):
        if handler.path.startswith("/start"):
            return 302, {"Location": "/image"}, b""
        referers.append(handler.headers.get("Referer"))
        return 200, {"Content-Type": "image/png"}, PNG

    with local_server(route) as base:
        data = dt.fetch_public(base + "/start?token=supersecret")
    assert data == PNG
    assert referers == [None], "redirect leaked signed URL through Referer"


# multica: media_test.go TestMediaResolver_RejectsHTTPSDowngradeRedirect
# 没有自签证书的 TLS 服务器，这里换掉 HTTPS 连接类，只让它返回一个跳到 http:// 的 302；降级判断在 fetch_public 里。
def test_media_rejects_https_downgrade_redirect(monkeypatch):
    class _Response:
        status = 302

        def getheader(self, name, default=None):
            return "http://files.example/image?token=supersecret" if name == "Location" else default

        def read(self, n=-1):
            return b""

        def close(self) -> None:
            return None

    class _RedirectingConn:
        def __init__(self, host, port, ip, timeout) -> None:
            pass

        def request(self, method, path, headers=None) -> None:
            return None

        def getresponse(self):
            return _Response()

        def close(self) -> None:
            return None

    monkeypatch.setattr(dt, "_PinnedHTTPS", _RedirectingConn)
    monkeypatch.setattr(dt, "_resolve_public", lambda host, port: ["8.8.8.8"])
    with pytest.raises(RuntimeError) as err:
        dt.fetch_public("https://files.example/image")
    assert "disallowed HTTPS download redirect downgrade" in str(err.value)
    assert "supersecret" not in str(err.value)


# multica: media_test.go TestMediaResolver_AltFallback
def test_media_alt_fallback_used_when_primary_reference_fails(api, public_fetch):
    def route(path, body, headers, n):
        if path != DOWNLOAD_PATH:
            return None
        if body["downloadCode"] == "expired":
            return 400, {"code": "gone", "message": "expired"}
        return 200, {"downloadUrl": "http://files.example/alt"}

    api.route = route
    data, kind = dt._fetch_resource("ak", "sk", dt.MediaRef("expired", "alt"))
    assert (data, kind) == (PNG, "image/png")
    assert api.count(DOWNLOAD_PATH) == 2


# multica: media_test.go TestMediaResolver_AltFailurePreservesPrimaryError
def test_media_alt_failure_preserves_primary_error(api, public_fetch):
    api.route = lambda path, body, headers, n: (400, {"code": "gone", "message": "x"}) if path == DOWNLOAD_PATH else None
    with pytest.raises(RuntimeError) as err:
        dt._fetch_resource("ak", "sk", dt.MediaRef("primary", "fallback"))
    assert "primary media reference" in str(err.value) and "fallback media reference" in str(err.value)
    assert api.count(DOWNLOAD_PATH) == 2


# multica: media_test.go TestMediaResolver_PartialFailurePreservesOriginalInlineIndex
# 注：Go 版断言的是入站里的 InlineIndex；Python 侧按原顺序编号写进文件名，这里只验证「失败的那张被丢掉、
# 成功的那张保留原始序号」。
def test_media_load_images_partial_failure_keeps_successful_image(api, public_fetch):
    def route(path, body, headers, n):
        if path != DOWNLOAD_PATH:
            return None
        if body["downloadCode"] == "missing":
            return 400, {"code": "gone", "message": "x"}
        return 200, {"downloadUrl": f"http://files.example/{body['downloadCode']}"}

    api.route = route
    media = dt.load_images("ak", "sk", [dt.MediaRef("missing"), dt.MediaRef("second")], "msg-1")
    assert [m.filename for m in media] == ["dingtalk-image-2.png"]


# multica: media_test.go TestMediaResolver_HappyPathAndIntentLedger
# 注：只移植「两张图按序取回、MIME 正确」；入站位置、ledger 和存储键没有移植。
def test_media_load_images_returns_sniffed_types_in_order(api, monkeypatch):
    def route(path, body, headers, n):
        if path == DOWNLOAD_PATH:
            return 200, {"downloadUrl": f"http://files.example/{body['downloadCode']}"}
        return None

    api.route = route
    monkeypatch.setattr(dt, "fetch_public", lambda url: PNG if url.endswith("c1") else JPEG)
    media = dt.load_images("ak", "sk", [dt.MediaRef("c1"), dt.MediaRef("c2")], "msg-1")
    assert [m.content_type for m in media] == ["image/png", "image/jpeg"]
    assert [m.filename for m in media] == ["dingtalk-image-1.png", "dingtalk-image-2.jpg"]


# multica: media_test.go TestMediaResolver_TooManyImagesSkipsNetwork
def test_media_too_many_images_skips_network(api):
    refs = [dt.MediaRef(f"c{i}") for i in range(dt.MAX_IMAGES_PER_MESSAGE + 1)]
    assert dt.load_images("ak", "sk", refs, "msg-1") == []
    assert api.calls == [], "unexpected work for an over-limit message"


# multica: media_test.go TestMediaResolver_RejectsSVGButLeavesIntentForReconciler
# 注：只移植「SVG 被拒、不产出图片」；ledger 那部分没有移植。
def test_media_rejects_svg_content_type(api, monkeypatch):
    api.route = lambda path, body, headers, n: (200, {"downloadUrl": "http://files.example/svg"}) \
        if path == DOWNLOAD_PATH else None
    monkeypatch.setattr(dt, "fetch_public", lambda url: SVG)
    with pytest.raises(RuntimeError, match="disallowed content type"):
        dt._fetch_by_code("ak", "sk", "svg")
    assert dt.load_images("ak", "sk", [dt.MediaRef("svg")], "msg-1") == []


# multica: media_test.go TestMediaResolver_RejectsSVGButLeavesIntentForReconciler（嗅探判定部分，对应 Go http.DetectContentType）
@pytest.mark.parametrize(("data", "want"), [
    (PNG, "image/png"),
    (JPEG, "image/jpeg"),
    (b"GIF89a" + bytes(10), "image/gif"),
    (b"RIFF" + bytes(4) + b"WEBPVP8 " + bytes(4), "image/webp"),
    (b"BM" + bytes(20), "image/bmp"),
    (SVG, "application/octet-stream"),
    (b"<html><body>hi</body></html>", "application/octet-stream"),
])
def test_sniff_image_type_accepts_only_go_image_signatures(data, want):
    assert dt.sniff_image_type(data) == want


# Python 侧独有（Go 测试里没有对应用例）：media.go 的 10 MB 上限，刚好等于上限的接受，超一个字节的拒绝。
def test_media_image_size_cap_is_exact(monkeypatch):
    class _BodyConn:
        size = 0

        def __init__(self, host, port, ip, timeout) -> None:
            pass

        def request(self, method, path, headers=None) -> None:
            return None

        def getresponse(self):
            size = type(self).size

            class _Resp:
                status = 200

                def read(self, n=-1):
                    return b"x" * min(size, n)

                def getheader(self, name, default=None):
                    return default

                def close(self) -> None:
                    return None

            return _Resp()

        def close(self) -> None:
            return None

    monkeypatch.setattr(dt, "_PinnedHTTP", _BodyConn)
    monkeypatch.setattr(dt, "_resolve_public", lambda host, port: ["8.8.8.8"])
    cap = dt.MAX_INBOUND_IMAGE_BYTES
    _BodyConn.size = cap
    assert len(dt.fetch_public("http://files.example/image")) == cap
    _BodyConn.size = cap + 1
    with pytest.raises(RuntimeError, match="exceeds"):
        dt.fetch_public("http://files.example/image")
