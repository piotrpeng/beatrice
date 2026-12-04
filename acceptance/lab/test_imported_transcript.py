"""T-12: 恢复外来原生历史，Codex 导入时改用节点供应商。"""

from __future__ import annotations

import json
import re
import time
import uuid
from typing import Callable
from urllib.parse import quote

import pytest

from bridge import ClaudeBridge, CodexBridge, pick_cheap_model, retry_on_disconnect
from lab import Node, TmpAccount, acc_name, fake, http

CLAUDE_BIN = "/usr/local/bin/claude"


def _cwd_for(me: Node, workspace_name: str) -> str:
    personal_root = me.must("whoami")["personal_root"]
    return f"{personal_root}/workspaces/{workspace_name}"


def _multipart_put(me: Node, path: str, data: bytes) -> None:
    # 元数据走 query，body 是原始文件字节（端点先鉴权、再按块读）。
    url = f"{me.url}/fs/operator/put?path={quote(path)}&overwrite=false"
    r = http(
        "POST",
        url,
        data=data,
        headers={"Content-Type": "application/octet-stream"},
        token=me.token,
    )
    assert r.ok, f"放入会话记录失败：{r.status} {r.body!r:.300}"


def _operator_read(me: Node, path: str) -> str:
    r = http("GET", f"{me.url}/fs/operator/get?path={quote(path)}", token=me.token)
    assert r.status == 200, f"读不到会话记录 {path}：{r.status} {r.body!r:.300}"
    return r.body.decode("utf-8") if isinstance(r.body, bytes) else str(r.body)


def _as_foreign(text: str, rewrite: Callable[[dict], None]) -> bytes:
    lines = []
    for raw in text.splitlines():
        if not raw.strip():
            continue
        obj = json.loads(raw)
        rewrite(obj)
        lines.append(json.dumps(obj, ensure_ascii=False))
    return ("\n".join(lines) + "\n").encode("utf-8")


@pytest.mark.case("T-12")
@pytest.mark.parametrize(("engine", "legacy"), [
    ("claude", False), ("codex", False), ("codex", True),
], ids=["claude", "codex-import", "codex-existing"])
def test_t12_foreign_native_transcript_resumes_by_id(
    me: Node, workspace: str, tmp_account: Callable[..., TmpAccount], engine: str, legacy: bool,
) -> None:
    if engine == "codex":
        me = tmp_account().login()
        workspace = acc_name("import")
        me.must("workspace_create", {"name": workspace})
    cwd = _cwd_for(me, workspace)
    engine_home = f"{me.must('whoami')['personal_root']}/home/.xdt-server/v1/" + (
        "claude-home" if engine == "claude" else "codex-home"
    )
    sentinel = acc_name("t12").upper()
    foreign_id = str(uuid.uuid4())
    remember = f"Remember this reference code for later: {sentinel}. " + fake({"text": "OK"})
    ask = fake({"recall": sentinel})

    if engine == "claude":
        model = pick_cheap_model(me, "claude-code")

        def run(prompt: str, resume: str | None) -> dict:
            b = ClaudeBridge(me.url, me.token)
            try:
                b.hello()
                b.start(
                    session_id=acc_name("sess"),
                    cwd=cwd,
                    model=model,
                    permission_mode="bypassPermissions",
                    resume_sdk_session_id=resume,
                    extra_options={"pathToClaudeCodeExecutable": CLAUDE_BIN},
                )
                b.send_text(prompt)
                turn = b.drain_turn(timeout=90.0)
                b.close_query()
                return turn
            finally:
                b.close()

        first = retry_on_disconnect(lambda: run(remember, None))
        original_id = next(
            (m.get("session_id") for m in first["messages"]
             if m.get("type") == "system" and m.get("subtype") == "init"),
            None,
        )
        assert original_id, f"没有从 init 事件拿到 SDK session_id：{first['messages']!r:.300}"
        project_dir = f"{engine_home}/projects/{re.sub(r'[^a-zA-Z0-9]', '-', cwd)}"
        original = f"{project_dir}/{original_id}.jsonl"

        def rewrite(obj: dict) -> None:
            if "sessionId" in obj:
                obj["sessionId"] = foreign_id
            if "cwd" in obj:
                obj["cwd"] = "D:\\HiFox"

        target = f"{project_dir}/{foreign_id}.jsonl"
        _multipart_put(me, target, _as_foreign(_operator_read(me, original), rewrite))
        turn = retry_on_disconnect(lambda: run(ask, foreign_id))
    else:
        model = pick_cheap_model(me, "codex")

        def first() -> tuple[str, str]:
            b = CodexBridge(me.url, me.token)
            try:
                b.initialize()
                started = b.thread_start(cwd=cwd, model=model, approval_policy="never", sandbox="danger-full-access")
                b.turn_start(remember)
                turn = b.drain_turn(timeout=90.0)
                assert turn["status"] == "completed", f"第一轮未正常结束：{turn['raw_turn']!r:.300}"
                rollout = (started.get("thread") or {}).get("path")
                assert rollout, f"thread/start 没有返回 rollout 路径：{started!r:.300}"
                return rollout, started["modelProvider"]
            finally:
                b.close()

        original, provider = retry_on_disconnect(first)

        def rewrite(obj: dict) -> None:
            if obj.get("type") == "session_meta":
                obj["payload"]["id"] = foreign_id
                obj["payload"]["cwd"] = "D:\\HiFox"
                obj["payload"]["model_provider"] = "custom"
            elif obj.get("type") == "event_msg" and obj["payload"].get("type") == "thread_settings_applied":
                obj["payload"]["thread_id"] = foreign_id
                obj["payload"]["thread_settings"]["model_provider_id"] = "custom"

        stamp = time.strftime("%Y-%m-%dT%H-%M-%S", time.gmtime())
        target = f"{engine_home}/sessions/{stamp[:4]}/{stamp[5:7]}/{stamp[8:10]}/rollout-{stamp}-{foreign_id}.jsonl"
        fixture = _as_foreign(_operator_read(me, original), rewrite)
        sid = me.must("session_create", {"workspace": workspace, "title": f"codex-{foreign_id}", "engine": "codex"})["id"]
        binding = {"session_id": sid, "resume_id": foreign_id}
        if legacy:
            assert me.must("session_set_resume", binding)["resume_id"] == foreign_id
        _multipart_put(me, target, fixture)
        if not legacy:
            assert me.must("session_set_resume", binding)["resume_id"] != foreign_id
        resume_id = me.must("session_get", {"session_id": sid})["resume_id"]

        def resumed() -> dict:
            b = CodexBridge(me.url, me.token)
            try:
                b.initialize()
                result = b.request("thread/resume", {
                    "threadId": resume_id, "awbSessionId": sid, "cwd": cwd,
                    "approvalPolicy": "never", "sandbox": "danger-full-access",
                })
                assert result["modelProvider"] == provider
                b.thread_id = result["thread"]["id"]
                assert b.thread_id != foreign_id
                assert me.must("session_get", {"session_id": sid})["resume_id"] == b.thread_id
                b.turn_start(ask)
                return b.drain_turn(timeout=90.0)
            finally:
                b.close()

        turn = retry_on_disconnect(resumed)
        assert turn["status"] == "completed", f"续接那一轮未正常结束：{turn['raw_turn']!r:.300}"
        assert _operator_read(me, target).encode() == fixture

    assert sentinel in turn["text"], f"按外来记录续接后 agent 记不起哨兵：{turn['text']!r:.300}"
