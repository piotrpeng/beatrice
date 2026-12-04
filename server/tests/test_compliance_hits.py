"""官方安全分类器拒答的检测口径。

样本取自 2026-09-02 生产实测：一条真的踩了 cyber 分类的请求，
Claude Code 把它写成一条合成 assistant 消息，``stop_details`` 是
``{"type":"refusal","category":"cyber",...}``。
"""

import json

from awb_node.session.ccmgr import scan_refusals


def _frame(message: dict) -> bytes:
    return (
        json.dumps(
            {
                "type": "notification",
                "method": "query/event",
                "params": {"sessionId": "sess-1", "seq": 7, "ts": "x", "message": message},
            },
            ensure_ascii=False,
        )
        + "\n"
    ).encode("utf-8")


REAL_REFUSAL = {
    "type": "assistant",
    "uuid": "ff98df5b-f458-4cb5-96ed-94091ec47fac",
    "error": "invalid_request",
    "message": {
        "id": "0f5ecc29-c088-47f6-a020-92bbdd553bfe",
        "model": "<synthetic>",
        "role": "assistant",
        "type": "message",
        "stop_reason": "refusal",
        "stop_details": {
            "type": "refusal",
            "category": "cyber",
            "explanation": (
                "This request triggered restrictions on violative cyber content and was "
                "blocked under Anthropic's Usage Policy."
            ),
        },
        "content": [{"type": "text", "text": "API Error: ... Details: `[cyber]`"}],
    },
}

NORMAL_TURN = {
    "type": "assistant",
    "message": {
        "id": "msg_1",
        "model": "claude-opus-5",
        "role": "assistant",
        "type": "message",
        "stop_reason": None,
        "stop_details": None,
        "content": [{"type": "text", "text": "好的"}],
    },
}


def test_real_cyber_sample_is_detected() -> None:
    hits = scan_refusals(_frame(REAL_REFUSAL))
    assert hits == [
        {
            "session_id": "sess-1",
            "category": "cyber",
            "explanation": REAL_REFUSAL["message"]["stop_details"]["explanation"],
            "model": "<synthetic>",
        }
    ]


def test_normal_turn_is_not_detected() -> None:
    assert scan_refusals(_frame(NORMAL_TURN)) == []


def test_chat_text_mentioning_refusal_is_not_detected() -> None:
    """预筛会命中，结构检查必须把它挡掉——否则聊 refusal 这个词就误报。"""
    chatter = {
        "type": "assistant",
        "message": {
            "model": "claude-opus-5",
            "role": "assistant",
            "type": "message",
            "stop_reason": "end_turn",
            "content": [{"type": "text", "text": 'stop_reason 取值里有 "refusal" 这一项'}],
        },
    }
    assert scan_refusals(_frame(chatter)) == []


def test_block_with_many_lines_picks_only_the_refusal() -> None:
    block = _frame(NORMAL_TURN) + _frame(REAL_REFUSAL) + _frame(NORMAL_TURN)
    hits = scan_refusals(block)
    assert [h["category"] for h in hits] == ["cyber"]


def test_fast_path_skips_blocks_without_the_marker() -> None:
    assert scan_refusals(b'{"method":"query/event"}\n') == []
    assert scan_refusals(b"") == []


def test_unknown_category_still_recorded() -> None:
    """官方分类还在扩，没见过的值也要记，不能因为不认识就丢。"""
    msg = json.loads(json.dumps(REAL_REFUSAL))
    msg["message"]["stop_details"]["category"] = "frontier_llm"
    assert scan_refusals(_frame(msg))[0]["category"] == "frontier_llm"


def test_missing_category_falls_back_to_unknown() -> None:
    msg = json.loads(json.dumps(REAL_REFUSAL))
    msg["message"]["stop_details"].pop("category")
    assert scan_refusals(_frame(msg))[0]["category"] == "unknown"
