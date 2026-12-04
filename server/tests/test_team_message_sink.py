"""节点端执行日志回报（MessageSink）：连续 text / thinking 拼成一条、工具输出超 8192 字节只回报预览、首条消息立即发。
Claude Code 与 Codex 两个引擎的消息都经 sink.message，所以在这一层验。"""

from __future__ import annotations

import threading

from awb_node.team.runner import TOOL_OUTPUT_PREVIEW_BYTES, MessageSink


class FakeCP:
    def __init__(self) -> None:
        self.posts: list[list[dict]] = []
        self.arrived = threading.Event()

    def post(self, path: str, body: dict, **_: object) -> dict:
        if path.endswith("/messages"):
            self.posts.append(body["messages"])
            self.arrived.set()
        return {}

    def sent(self) -> list[dict]:
        return [m for batch in self.posts for m in batch]


def _drain(cp: FakeCP, sink: MessageSink) -> list[dict]:
    sink.close()
    return cp.sent()


def test_consecutive_text_and_thinking_merge_until_type_changes() -> None:
    cp = FakeCP()
    sink = MessageSink(cp, "run_1")
    for t, c in (("text", "a"), ("text", "b"), ("thinking", "t1"), ("thinking", "t2"), ("text", "c")):
        sink.message(t, content=c)
    sink.message("tool_use", tool="Bash", call_id="k", input={"cmd": "ls"})
    sink.message("text", content="d")
    sent = _drain(cp, sink)
    assert [(m["seq"], m["type"], m["content"]) for m in sent] == [
        (1, "text", "a\n\nb"), (2, "thinking", "t1\n\nt2"), (3, "text", "c"),
        (4, "tool_use", ""), (5, "text", "d")]
    assert sent[3]["tool"] == "Bash" and sent[3]["input"] == {"cmd": "ls"} and sent[3]["output_truncated"] is False


def test_tool_output_over_8192_bytes_is_cut_to_a_preview_on_a_char_boundary() -> None:
    cp = FakeCP()
    sink = MessageSink(cp, "run_2")
    sink.message("tool_result", call_id="a", output="x" * TOOL_OUTPUT_PREVIEW_BYTES)  # 刚好等于上限：原样
    sink.message("tool_result", call_id="b", output="x" * (TOOL_OUTPUT_PREVIEW_BYTES + 1))
    sink.message("tool_result", call_id="c", output="汉" * 5000)  # 每个 3 字节，8192 不是 3 的倍数
    sent = _drain(cp, sink)
    exact, over, cjk = sent
    assert exact["output_truncated"] is False and len(exact["output"]) == TOOL_OUTPUT_PREVIEW_BYTES
    assert over["output_truncated"] is True and over["output"] == "x" * TOOL_OUTPUT_PREVIEW_BYTES
    assert cjk["output_truncated"] is True and cjk["output"] == "汉" * (TOOL_OUTPUT_PREVIEW_BYTES // 3)
    assert len(cjk["output"].encode()) <= TOOL_OUTPUT_PREVIEW_BYTES


def test_first_message_is_flushed_immediately_then_batched() -> None:
    cp = FakeCP()
    sink = MessageSink(cp, "run_3")
    try:
        sink.message("text", content="hello")
        assert cp.arrived.wait(0.3), "第一条可见消息没有立即回报"
        assert [m["content"] for m in cp.sent()] == ["hello"]
        cp.arrived.clear()
        sink.message("tool_use", tool="Bash")
        sink.message("tool_result", output="ok")
        assert cp.arrived.wait(2.0)  # 之后按 0.5 秒一批
        assert [m["seq"] for m in cp.posts[1]] == [2, 3]
    finally:
        sink.close()


def test_close_retries_last_batch_when_control_plane_blips(monkeypatch) -> None:
    """收尾时控制面短暂不可达：最后一批（通常是最终回答）隔一会儿再发，不丢。"""
    import awb_node.team.runner as runner_mod

    monkeypatch.setattr(runner_mod, "CLOSE_FLUSH_RETRY_SEC", (0, 0, 0))

    class Flaky(FakeCP):
        fails = 2

        def post(self, path: str, body: dict, **kw: object) -> dict:
            if path.endswith("/messages") and self.fails:
                self.fails -= 1
                raise OSError("cp down")
            return super().post(path, body, **kw)

    cp = Flaky()
    sink = MessageSink(cp, "run_1")
    sink._stop.set()  # 后台线程不抢着发，只验 close 自己的重试
    sink.message("text", content="final answer")
    sink.close()
    assert [m["content"] for m in cp.sent()] == ["final answer"]


class Rejecting(FakeCP):
    """控制面对这次运行回固定错误，记下每次投递。"""

    def __init__(self, status: int, code: str = "") -> None:
        super().__init__()
        self.status, self.code, self.attempts = status, code, 0

    def post(self, path: str, body: dict, **kw: object) -> dict:
        from awb_node.team.runner import CPError

        if path.endswith("/messages"):
            self.attempts += 1
            raise CPError("rejected", self.code, self.status)
        return super().post(path, body, **kw)


def test_deleted_run_stops_message_delivery(monkeypatch) -> None:
    """运行在控制面已删（404）：停发，不再无限重送；收尾补发也认这个状态，执行记录能被回收。"""
    import awb_node.team.runner as runner_mod

    monkeypatch.setattr(runner_mod, "CLOSE_FLUSH_RETRY_SEC", (0, 0, 0))
    cp = Rejecting(404, "team_run_not_found")
    sink = MessageSink(cp, "run_gone")
    sink._stop.set()
    sink.message("text", content="answer")
    sink.flush()
    assert sink.delivery_error is not None and sink.delivery_error.status == 404
    sink.flush()
    sink.close()
    assert cp.attempts == 1
    execution = runner_mod.RunExecution.__new__(runner_mod.RunExecution)
    execution.sink = sink
    assert execution._sink_pending() is False


def test_temporary_failures_back_off_and_keep_messages(monkeypatch) -> None:
    """鉴权抖动、5xx：消息留着，重发间隔按退避拉长；发成功后恢复正常节奏。"""
    import awb_node.team.runner as runner_mod

    monkeypatch.setattr(runner_mod, "backoff_delay", lambda attempt, base=1.0, cap=60.0: base * 2 ** attempt)
    for status in (401, 503):
        cp = Rejecting(status)
        sink = MessageSink(cp, f"run_{status}")
        sink._stop.set()
        sink.message("text", content="hi")
        for _ in range(3):
            sink.flush()
        assert sink.delivery_error is None and not sink.drained()
        assert sink.retry_delay(0.5) == 0.5 * 2 ** 3
        cp.status = 0
        cp.post = FakeCP.post.__get__(cp)  # 控制面恢复
        sink.flush()
        assert sink.drained() and [m["content"] for m in cp.sent()] == ["hi"]
        assert sink.retry_delay(0.5) == 0.5
        sink.close()


def test_run_token_removed_before_message_is_spooled() -> None:
    cp = FakeCP()
    token = "synthetic-run-token"
    sink = MessageSink(cp, "run_redacted", run_token=token)
    sink.message("text", content=f"The token is {token}")
    sink.message("tool_result", input={"nested": [token]}, output=f"Output: {token}")
    sent = _drain(cp, sink)
    assert len(sent) == 2
    assert token not in repr(sent)
    assert "[REDACTED TEAM TOKEN]" in sent[0]["content"]
