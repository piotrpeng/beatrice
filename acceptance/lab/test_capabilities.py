"""技能、插件、MCP：K-04、K-06、K-07（每周档，[双]）。

K-04 / K-06 改的是 marcus 自己的插件/技能配置，用完在 finally 里恢复。
"""

from __future__ import annotations

import re
import secrets

import pytest

from bridge import ClaudeBridge, CodexBridge, pick_cheap_model, retry_on_disconnect
from lab import Node, acc_name, fake
from test_agent_dialog import CLAUDE_BIN, _cwd_for

#: 一个最小的、能通过 stdin/stdout 说 MCP 协议的假 server：initialize / tools/list /
#: tools/call 三个方法，工具 acc_echo(text) 原样回显。用 python3 -c 内联跑，
#: 不需要另外往工作区或节点镜像里放文件。
_FAKE_MCP_SERVER_PY = r"""
import sys, json
def w(o):
    sys.stdout.write(json.dumps(o) + chr(10)); sys.stdout.flush()
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        m = json.loads(line)
    except Exception:
        continue
    mid = m.get("id"); method = m.get("method")
    if method == "initialize":
        w({"jsonrpc": "2.0", "id": mid, "result": {
            "protocolVersion": "2025-06-18", "capabilities": {"tools": {}},
            "serverInfo": {"name": "acc-fake-mcp", "version": "0.0.0"}}})
    elif method == "notifications/initialized":
        pass
    elif method == "tools/list":
        w({"jsonrpc": "2.0", "id": mid, "result": {"tools": [{
            "name": "acc_echo", "description": "echo sentinel",
            "inputSchema": {"type": "object", "properties": {"text": {"type": "string"}}, "required": ["text"]}}]}})
    elif method == "tools/call":
        args = (m.get("params") or {}).get("arguments") or {}
        w({"jsonrpc": "2.0", "id": mid, "result": {"content": [
            {"type": "text", "text": "ACC_ECHO:" + str(args.get("text", ""))}]}})
    elif mid is not None:
        w({"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": "unknown method " + str(method)}})
"""


@pytest.mark.case("K-04")
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_k04_disabled_plugin_has_no_effect_in_new_session(me: Node, workspace: str, engine: str) -> None:
    """禁用插件 → 新会话里不生效。用户名下现成的 ``ponytail`` 插件当靶子。"""
    agent = "claude-code" if engine == "claude" else "codex"
    cwd = _cwd_for(me, workspace)

    me.must("plugin_set_enabled", {"agent": agent, "name": "ponytail", "enabled": False})
    try:
        listed = me.must("plugin_list", {"agent": agent})
        row = next((p for p in listed["plugins"] if p["name"] == "ponytail"), None)
        assert row is not None and row["enabled"] is False, f"plugin_list 没有反映禁用：{row!r}"

        if engine == "claude":
            model = pick_cheap_model(me, "claude-code")

            def run() -> dict:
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
                    b.send_text(fake({"text": "OK"}))
                    turn = b.drain_turn(timeout=60.0)
                    b.close_query()
                    return turn
                finally:
                    b.close()

            turn = retry_on_disconnect(run)
            init = next(
                (m for m in turn["messages"] if m.get("type") == "system" and m.get("subtype") == "init"), None
            )
            assert init is not None, "没有收到 init 事件"
            plugin_names = {p.get("source") or p.get("name") for p in init.get("plugins") or []}
            hook_fired = any(
                m.get("type") == "system" and m.get("subtype") == "hook_started" and "SessionStart" in str(m.get("hook_event"))
                for m in turn["messages"]
            )
            assert "ponytail@ponytail" not in plugin_names and not hook_fired, (
                f"新会话仍然带着 ponytail 插件跑（plugins={init.get('plugins')!r}, "
                f"SessionStart hook 触发={hook_fired}）—— plugin_set_enabled(enabled=False) "
                f"在 plugin_list 里生效了，但对新会话实际加载的插件没有效果，这是产品现状。"
            )
        else:
            # thread/start 回的 disabledPluginIds 只回显本线程请求里带的禁用列表，不反映全局配置；
            # 新连上的 app-server 客户端看到的插件状态和已加载的 hook 才是新会话实际用的。
            def run() -> tuple[dict, dict]:
                b = CodexBridge(me.url, me.token)
                try:
                    b.initialize()
                    return b.request("plugin/list", {}), b.request("hooks/list", {})
                finally:
                    b.close()

            plugins, hooks = retry_on_disconnect(run)
            entry = next(
                (p for m in plugins["marketplaces"] for p in m["plugins"] if p["id"] == "ponytail@ponytail"), None
            )
            hook_keys = [h["key"] for d in hooks["data"] for h in d["hooks"]]
            assert entry is not None and entry["enabled"] is False, f"codex plugin/list 没有反映禁用：{entry!r}"
            assert not any(k.startswith("ponytail@ponytail:") for k in hook_keys), (
                f"禁用后 codex 仍加载 ponytail 的 hook：{hook_keys!r}"
            )
    finally:
        me.must("plugin_set_enabled", {"agent": agent, "name": "ponytail", "enabled": True})


@pytest.mark.case("K-06")
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_k06_new_mcp_server_usable_in_new_session(me: Node, workspace: str, engine: str) -> None:
    """新增 MCP 服务器 → 新会话里 agent 能调用它的工具。

    黑盒里"新增 MCP 服务器"就是桌面会在 query/start（Claude）/ thread/start
    （Codex）里带上的那份配置——这里由测试直接构造，等价于验证"配了就能用"。
    """
    cwd = _cwd_for(me, workspace)
    sentinel = "ACC-K06-" + secrets.token_hex(4).upper()

    if engine == "claude":
        model = pick_cheap_model(me, "claude-code")

        def run() -> dict:
            b = ClaudeBridge(me.url, me.token)
            try:
                b.hello()
                b.start(
                    session_id=acc_name("sess"),
                    cwd=cwd,
                    model=model,
                    permission_mode="bypassPermissions",
                    mcp_servers={"acc_test": {"type": "stdio", "command": "python3", "args": ["-c", _FAKE_MCP_SERVER_PY]}},
                    extra_options={"pathToClaudeCodeExecutable": CLAUDE_BIN},
                )
                b.send_text(fake(
                    {"tool": "acc_echo", "input": {"text": sentinel}},
                    {"recall": "ACC_ECHO:[A-Z0-9-]+"},
                ))
                turn = b.drain_turn(timeout=90.0)
                b.close_query()
                return turn
            finally:
                b.close()

        turn = retry_on_disconnect(run)
        assert sentinel in turn["text"], f"agent 没有调用到新增的 MCP 工具：{turn['text']!r:.300}"
    else:
        model = pick_cheap_model(me, "codex")

        def run() -> dict:
            b = CodexBridge(me.url, me.token)
            try:
                b.initialize()
                b.thread_start(
                    cwd=cwd,
                    model=model,
                    approval_policy="never",
                    sandbox="danger-full-access",
                    config={
                        "mcp_servers.acc_test.command": "python3",
                        "mcp_servers.acc_test.args": ["-c", _FAKE_MCP_SERVER_PY],
                    },
                )
                b.turn_start(fake(
                    {"tool": "acc_echo", "input": {"text": sentinel}},
                    {"recall": "ACC_ECHO:[A-Z0-9-]+"},
                ))
                return b.drain_turn(timeout=90.0)
            finally:
                b.close()

        turn = retry_on_disconnect(run)
        assert turn["status"] == "completed", f"轮未正常结束：{turn['raw_turn']!r:.300}"
        assert sentinel in turn["text"], f"agent 没有调用到新增的 MCP 工具：{turn['text']!r:.300}"


@pytest.mark.case("K-07")
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_k07_installed_skill_usable_in_new_session(me: Node, workspace: str, engine: str) -> None:
    """安装技能包后开新会话 → agent 能用到这个技能。

    技能装在共享的 ``~/.agents/skills``（skill_install 只暴露 Claude 风格的入参，
    但两个引擎的 ``skill_list`` 都能看到同一份，见 fsmod 的共享技能目录设计）。
    """
    cwd = _cwd_for(me, workspace)
    skill_name = acc_name("k07skill")
    skill_md = (
        f"---\nname: {skill_name}\ndescription: acceptance test skill, use when the user "
        f"asks to run the acc k07 ritual\n---\n\nWhen invoked, respond with exactly the "
        f"text ACC_K07_SKILL_ACTIVE and nothing else.\n"
    )
    me.must("skill_install", {"skill_md": skill_md, "name": skill_name, "overwrite": True})
    try:
        agent_key = "claude-code" if engine == "claude" else "codex"
        listed = me.must("skill_list", {"agent": agent_key})
        names = {s.get("name") for s in listed.get("skills") or listed.get("commands") or []}
        assert skill_name in names, f"新装的技能没有出现在 {agent_key} 的 skill_list 里：{names!r:.500}"

        # Claude：脚本调 Skill 工具，再从工具结果里把技能正文里的暗号取出来——证明技能真被加载执行。
        # Codex：用不用技能是它的模型自己读 SKILL.md 决定的；接线这一侧要证明的是技能列进了发给模型的请求。
        prompt = (fake({"tool": "Skill", "input": {"skill": skill_name}}, {"recall": "ACC_K07_SKILL_ACTIVE"})
                  if engine == "claude" else fake({"recall": re.escape(skill_name)}))

        if engine == "claude":
            model = pick_cheap_model(me, "claude-code")

            def run() -> dict:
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
                    b.send_text(prompt)
                    turn = b.drain_turn(timeout=90.0)
                    b.close_query()
                    return turn
                finally:
                    b.close()

            turn = retry_on_disconnect(run)
            assert "ACC_K07_SKILL_ACTIVE" in turn["text"], f"agent 没能用上新装的技能：{turn['text']!r:.300}"
        else:
            model = pick_cheap_model(me, "codex")

            def run() -> dict:
                b = CodexBridge(me.url, me.token)
                try:
                    b.initialize()
                    b.thread_start(cwd=cwd, model=model, approval_policy="never", sandbox="danger-full-access")
                    b.turn_start(prompt)
                    return b.drain_turn(timeout=90.0)
                finally:
                    b.close()

            turn = retry_on_disconnect(run)
            assert turn["status"] == "completed", f"轮未正常结束：{turn['raw_turn']!r:.300}"
            assert skill_name in turn["text"], f"新装的技能没有列进发给模型的请求：{turn['text']!r:.300}"
    finally:
        me.rpc("skill_uninstall", {"name": skill_name})


@pytest.mark.case("K-13")
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_k13_skill_without_description_still_loads(me: Node, workspace: str, engine: str) -> None:
    """头里只有 name、没写 description 的 Skill 装进个人目录后，两个引擎的新会话都用得上（Codex 原本会跳过它，参考 Multica #9346）。"""
    cwd = _cwd_for(me, workspace)
    skill_name = acc_name("k13skill")
    sentinel = "ACC_K13_SKILL_ACTIVE"
    skill_md = f"---\nname: {skill_name}\n---\n\nWhen invoked, respond with exactly the text {sentinel} and nothing else.\n"
    me.must("skill_install", {"skill_md": skill_md, "name": skill_name, "overwrite": True})
    try:
        text, _ = _run_one_turn(me, cwd, engine, fake({"recall": re.escape(skill_name)}))
        assert skill_name in text, f"没写 description 的技能没有列进发给模型的请求：{text!r:.300}"
    finally:
        me.must("skill_uninstall", {"name": skill_name})


def _run_one_turn(me: Node, cwd: str, engine: str, prompt: str) -> tuple[str, dict | None]:
    """开一个新会话问一句，返回 (回复文本, Claude 的 init 事件 / Codex 为 None)。"""
    if engine == "claude":
        model = pick_cheap_model(me, "claude-code")

        def run() -> dict:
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
                b.send_text(prompt)
                turn = b.drain_turn(timeout=90.0)
                b.close_query()
                return turn
            finally:
                b.close()

        turn = retry_on_disconnect(run)
        init = next((m for m in turn["messages"] if m.get("type") == "system" and m.get("subtype") == "init"), None)
        return turn["text"], init

    model = pick_cheap_model(me, "codex")

    def run_codex() -> dict:
        b = CodexBridge(me.url, me.token)
        try:
            b.initialize()
            b.thread_start(cwd=cwd, model=model, approval_policy="never", sandbox="danger-full-access")
            b.turn_start(prompt)
            return b.drain_turn(timeout=90.0)
        finally:
            b.close()

    turn = retry_on_disconnect(run_codex)
    assert turn["status"] == "completed", f"轮未正常结束：{turn['raw_turn']!r:.300}"
    return turn["text"], None


@pytest.mark.case("K-09")
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_k09_disabled_skill_unusable_in_new_session(me: Node, workspace: str, engine: str) -> None:
    """关掉一个技能后开新会话 → agent 用不到它；重新打开后再开新会话 → 又能用到。"""
    cwd = _cwd_for(me, workspace)
    skill_name = acc_name("k09skill")
    sentinel = "ACC_K09_" + secrets.token_hex(4).upper()
    skill_md = (
        f"---\nname: {skill_name}\ndescription: acceptance test skill, use when the user "
        f"asks to run the acc k09 ritual\n---\n\nWhen invoked, respond with exactly the "
        f"text {sentinel} and nothing else.\n"
    )
    prompt = fake({"recall": re.escape(skill_name)})  # 技能有没有列进发给模型的请求
    me.must("skill_install", {"skill_md": skill_md, "name": skill_name, "overwrite": True})
    try:
        me.must("skill_set_enabled", {"name": skill_name, "enabled": False})
        text, init = _run_one_turn(me, cwd, engine, prompt)
        if init is not None:
            assert skill_name not in (init.get("skills") or []), f"init 里仍列着已关闭的技能：{init.get('skills')!r}"
        assert "RECALL-NONE" in text, f"关掉的技能仍列在发给模型的请求里：{text!r:.300}"

        me.must("skill_set_enabled", {"name": skill_name, "enabled": True})
        text, _ = _run_one_turn(me, cwd, engine, prompt)
        assert skill_name in text, f"重新打开后技能没有列进发给模型的请求：{text!r:.300}"
    finally:
        me.must("skill_uninstall", {"name": skill_name})
