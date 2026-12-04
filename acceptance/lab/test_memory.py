"""Kwork 记忆存在 Server：R-01（快）、R-02（快，[双]）。

只经节点的 ``memory`` RPC 与引擎会话驱动，不 import 产品代码。都用临时号：重置会清掉
账号名下的全部记忆，不能拿 marcus 跑。

R-02 里会话带的 ``kwork_memory`` MCP 配置就是桌面开 AWB 会话时会带上的那份
（节点上的记忆 bundle + 分区键），这里由测试直接构造，等价于验证「桌面没连着时 agent
也能读写 Server 上的记忆」。
"""

from __future__ import annotations

import secrets

import pytest

from bridge import ClaudeBridge, CodexBridge, pick_cheap_model, retry_on_disconnect
from lab import Node, acc_name, fake
from test_agent_dialog import CLAUDE_BIN, _cwd_for

MEMORY_BUNDLE = "/opt/awb/cc-mgr/kwork-memory.cjs"


def _shard(description: str, updated_at: str, body: str) -> str:
    # 与桌面写出的分片同一格式：updatedAt 是带引号的 ISO 字符串
    return f"---\ntitle: T\ndescription: {description}\ntype: feedback\nupdatedAt: '{updated_at}'\n---\n{body}\n"


def _memory(node: Node, **params) -> dict:
    return node.must("memory", params, timeout=120)


def _records(node: Node) -> dict[str, list[str]]:
    return {
        p["scope"]: sorted(r["filename"] for r in p["records"]) for p in _memory(node, op="export")["partitions"]
    }


@pytest.mark.case("R-01")
def test_r01_memory_lives_on_server_per_account(tmp_account) -> None:
    alice = tmp_account().login()
    bob = tmp_account().login()
    awb = f"ssh:awb:awb://{acc_name('ws')}"
    ssh = f"ssh:sshwalk-target:ssh://sshwalk-target/home/sshtest/{acc_name('dir')}"
    newer = _shard("from desktop", "2026-02-01T00:00:00.000Z", "new body")
    older = _shard("from laptop", "2026-01-01T00:00:00.000Z", "old body")

    def upload(scope: str, content: str) -> None:
        _memory(alice, op="import", partitions=[{"scope": scope, "files": [{"filename": "feedback_acc.md", "content": content}]}])

    upload(awb, newer)
    upload(ssh, newer)
    for scope in (awb, ssh):
        index = _memory(alice, op="index", scope=scope)["index"]
        assert "[feedback_acc.md] T — from desktop" in index, f"{scope} 的索引里没有导入的记忆：{index!r:.300}"

    # 另一台电脑上同名、更旧的一份：两份都留，较新的保留原名
    upload(awb, older)
    index = _memory(alice, op="index", scope=awb)["index"]
    assert "[feedback_acc.md] T — from desktop" in index, index
    assert "[feedback_acc-2.md] T — from laptop" in index, index

    # 两台电脑各再传一次：条目数不变
    before = _records(alice)
    upload(awb, newer)
    upload(awb, older)
    assert _records(alice) == before
    assert before == {awb: ["feedback_acc-2.md", "feedback_acc.md"], ssh: ["feedback_acc.md"]}

    assert _records(bob) == {}, "另一个账号看到了别人的记忆"

    _memory(alice, op="delete", scope=awb, filename="feedback_acc-2.md")
    assert _records(alice) == {awb: ["feedback_acc.md"], ssh: ["feedback_acc.md"]}

    _memory(alice, op="reset")
    assert _records(alice) == {}


def _memory_mcp_args(scope: str) -> list[str]:
    return ["--no-warnings", MEMORY_BUNDLE, "--scope", scope]


@pytest.mark.case("R-02")
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_r02_agent_writes_memory_without_desktop(tmp_account, engine: str) -> None:
    node = tmp_account().login()
    workspace = acc_name("ws")
    node.must("workspace_create", {"name": workspace})
    cwd = _cwd_for(node, workspace)
    scope = f"ssh:awb:awb://{workspace}"
    sentinel = "ACC-R02-" + secrets.token_hex(4).upper()
    slug = f"acc-r02-{secrets.token_hex(3)}"
    prompt = fake(
        {"tool": "memory_write", "input": {
            "type": "feedback", "name": slug, "title": sentinel,
            "description": f"{sentinel} code word", "body": f"The code word is {sentinel}.",
        }},
        {"tool": "memory_write", "input": {
            "type": "feedback", "name": f"feedback_{slug}.md", "mode": "update",
            "title": sentinel, "description": f"{sentinel} updated by filename",
            "body": f"The updated code word is {sentinel}.",
        }},
        {"text": "DONE"},
    )

    if engine == "claude":
        model = pick_cheap_model(node, "claude-code")

        def run() -> dict:
            b = ClaudeBridge(node.url, node.token)
            try:
                b.hello()
                b.start(
                    session_id=acc_name("sess"),
                    cwd=cwd,
                    model=model,
                    permission_mode="bypassPermissions",
                    mcp_servers={"kwork_memory": {"type": "stdio", "command": "node", "args": _memory_mcp_args(scope)}},
                    extra_options={"pathToClaudeCodeExecutable": CLAUDE_BIN},
                )
                b.send_text(prompt)
                turn = b.drain_turn(timeout=120.0)
                b.close_query()
                return turn
            finally:
                b.close()
    else:
        model = pick_cheap_model(node, "codex")

        def run() -> dict:
            b = CodexBridge(node.url, node.token)
            try:
                b.initialize()
                b.thread_start(
                    cwd=cwd,
                    model=model,
                    approval_policy="never",
                    sandbox="danger-full-access",
                    config={
                        "mcp_servers.kwork_memory.command": "node",
                        "mcp_servers.kwork_memory.args": _memory_mcp_args(scope),
                    },
                )
                b.turn_start(prompt)
                return b.drain_turn(timeout=120.0)
            finally:
                b.close()

    turn = retry_on_disconnect(run)
    assert "DONE" in turn["text"], f"这一轮没有正常收尾：{turn['text']!r:.300}"
    partitions = {p["scope"]: p["records"] for p in _memory(node, op="export")["partitions"]}
    shards = partitions.get(scope, [])
    assert [row["filename"] for row in shards] == [f"feedback_{slug}.md"]
    assert f"The updated code word is {sentinel}." in shards[0]["body"]
    index = _memory(node, op="index", scope=scope)["index"]
    assert f"{sentinel} updated by filename" in index
