"""分叉：T-13 从上下文压缩之前的消息分叉。

桌面在 AWB / SSH 会话上点「从这条消息分叉」，新会话首次发送时让 Server 上的 Claude 带着
宿主转录编号 + 那条回复的消息编号（resumeSessionAt）+ forkSession 起跑。宿主后来压缩过
上下文时，那条回复已不在 CLI 从最新消息往回能走到的链上，分叉不能因此失败。

只经 ``/cc-mgr`` 与 ``/fs/operator/get`` 驱动。宿主和分叉出来的两份记录是引擎自己的会话
记录，对外接口删不掉，留给 lab 每周重建清理（同 T-12）。
"""

from __future__ import annotations

import re
from urllib.parse import quote

import pytest

from bridge import ClaudeBridge, pick_cheap_model, retry_on_disconnect
from lab import Node, acc_name, fake, http

CLAUDE_BIN = "/usr/local/bin/claude"


@pytest.mark.case("T-13")
def test_t13_fork_from_message_before_compaction(me: Node, workspace: str) -> None:
    personal_root = me.must("whoami")["personal_root"]
    cwd = f"{personal_root}/workspaces/{workspace}"
    model = pick_cheap_model(me, "claude-code")
    code_a = acc_name("t13a").upper()
    code_b = acc_name("t13b").upper()
    ask_marker = acc_name("t13q")
    ack_a = fake({"text": "ACK-A"})
    ack_b = fake({"text": "ACK-B"})

    def host() -> tuple[str, str]:
        b = ClaudeBridge(me.url, me.token)
        try:
            b.hello()
            b.start(
                session_id=acc_name("sess"),
                cwd=cwd,
                model=model,
                permission_mode="bypassPermissions",
                extra_options={"pathToClaudeCodeExecutable": CLAUDE_BIN},
            )
            b.send_text(f"Remember this reference code: {code_a}. {ack_a}")
            first = b.drain_turn(timeout=90.0)
            sdk_id = next(
                (m.get("session_id") for m in first["messages"]
                 if m.get("type") == "system" and m.get("subtype") == "init"),
                None,
            )
            anchor = next(
                (m.get("uuid") for m in reversed(first["messages"]) if m.get("type") == "assistant"),
                None,
            )
            assert sdk_id and anchor, f"第一轮拿不到会话编号或回复编号：{first['messages']!r:.300}"

            b.send_text("/compact")
            compacted = b.drain_turn(timeout=240.0)
            assert any(
                m.get("type") == "system" and m.get("subtype") == "compact_boundary"
                for m in compacted["messages"]
            ), f"/compact 没有产生压缩断点：{compacted['messages']!r:.300}"

            b.send_text(f"The reference code has changed to {code_b}. {ack_b}")
            b.drain_turn(timeout=90.0)
            b.close_query()
            return sdk_id, anchor
        finally:
            b.close()

    host_sdk_id, anchor = retry_on_disconnect(host)

    def fork() -> dict:
        b = ClaudeBridge(me.url, me.token)
        try:
            b.hello()
            b.start(
                session_id=acc_name("sess"),
                cwd=cwd,
                model=model,
                permission_mode="bypassPermissions",
                resume_sdk_session_id=host_sdk_id,
                extra_options={
                    "pathToClaudeCodeExecutable": CLAUDE_BIN,
                    "resumeSessionAt": anchor,
                    "forkSession": True,
                },
            )
            b.send_text(f"[{ask_marker}] " + fake({"recall": code_a}))
            turn = b.drain_turn(timeout=90.0)
            b.close_query()
            return turn
        finally:
            b.close()

    turn = retry_on_disconnect(fork)
    result = turn["result"] or {}
    assert turn["result"] and not result.get("is_error"), f"分叉会话这一轮失败：{result!r:.500}"
    assert code_a in turn["text"], f"分叉会话没答出分叉点之前的暗号：{turn['text']!r:.300}"
    assert code_b not in turn["text"], f"分叉会话带上了分叉点之后的内容：{turn['text']!r:.300}"

    host_path = (
        f"{personal_root}/home/.xdt-server/v1/claude-home/projects/"
        f"{re.sub(r'[^a-zA-Z0-9]', '-', cwd)}/{host_sdk_id}.jsonl"
    )
    r = http("GET", f"{me.url}/fs/operator/get?path={quote(host_path)}", token=me.token)
    assert r.status == 200, f"读不到宿主会话记录：{r.status} {r.body!r:.300}"
    host_text = r.body.decode("utf-8") if isinstance(r.body, bytes) else str(r.body)
    assert ask_marker not in host_text, "分叉会话的追问写进了宿主会话的记录"
