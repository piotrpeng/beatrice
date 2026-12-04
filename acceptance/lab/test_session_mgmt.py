"""会话管理：O-01 ~ O-03。O-03 含 100 秒的轮内等待，周档；其余快档。"""

from __future__ import annotations

import json
import shutil
import subprocess
import time

import pytest

from bridge import BridgeError, ClaudeBridge, CodexBridge, pick_cheap_model, retry_on_disconnect
from lab import Node, TmpAccount, acc_name, fake
from test_agent_dialog import CLAUDE_BIN, _cwd_for, _write_probe_claude, _write_probe_codex


def _usable_login(cp, acct: TmpAccount) -> Node:
    """临时号登录。新号默认模型组只有 deepseek-flash，它在 lab 网关的 Claude 通道上不稳；挂到带 glm 的组。"""
    groups = cp.must("admin_model_group_list", {})["groups"]
    group = next(g for g in groups if "glm-5.3-flash" in g["model_ids"]["claude"])
    cp.must("admin_operator_set_model_group", {"user_id": acct.user_id, "group_id": group["id"]})
    return acct.login()


@pytest.mark.case("O-01")
def test_o01_admin_lists_and_force_stops_running_session(me: Node, cp, workspace: str) -> None:
    """管理员列出运行中的会话并强停一个 → 会话终止，用户侧收到结束。"""
    cwd = _cwd_for(me, workspace)
    model = pick_cheap_model(me, "claude-code")
    node_id = me.login["node"]["id"]

    session = me.must("session_create", {"workspace": workspace, "title": "acc-o01", "engine": "claude"})
    session_id = session["id"]

    def run() -> None:
        b = ClaudeBridge(me.url, me.token)
        try:
            b.hello()
            b.start(
                session_id=session_id,
                cwd=cwd,
                model=model,
                permission_mode="bypassPermissions",
                extra_options={"pathToClaudeCodeExecutable": CLAUDE_BIN},
            )
            b.send_text(fake({"text": "OK"}))
            turn = b.drain_turn(timeout=60.0)

            # 桌面在真实流程里看到 init 事件后会把 SDK session_id 绑回这一行
            # （session_set_resume）；不绑的话这行在管理端「真实会话」口径里被当成
            # 占位行过滤掉，看不见也停不掉。
            sdk_session_id = next(
                (m.get("session_id") for m in turn["messages"] if m.get("type") == "system" and m.get("subtype") == "init"),
                None,
            )
            assert sdk_session_id, f"没有从 init 事件拿到 SDK session_id：{turn['messages']!r:.300}"
            me.must("session_set_resume", {"session_id": session_id, "resume_id": sdk_session_id})

            # 管理员在这里能看到这条会话（运行中列表）。
            rows = cp.must("admin_operator_node_session_list", {"name": "marcus"})["sessions"]
            assert any(r["id"] == session_id for r in rows), f"管理员列表里没看到刚建的会话：{rows!r:.500}"

            # 管理员强停它。
            cp.must("admin_node_session_stop", {"node_id": node_id, "session_id": session_id})

            # 用户侧应该收到会话结束的通知（session/closed，reason=killed）。
            deadline = time.monotonic() + 30.0
            closed = None
            while time.monotonic() < deadline:
                evt = b.next_event(timeout=deadline - time.monotonic())
                if evt.get("type") == "x-session-closed":
                    closed = evt
                    break
            assert closed is not None, "强停之后用户侧没有收到 session/closed"
            print(f"O-01 session/closed reason={closed.get('reason')!r}")
        finally:
            b.close()

    retry_on_disconnect(run)


@pytest.mark.case("O-02")
@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_o02_daemon_crash_self_heals_for_new_session(cp, tmp_account, engine: str) -> None:
    """引擎守护进程意外退出 → 下一条新会话自动恢复，照常能用。

    临时号独占自己的守护进程，杀掉它不影响公用账号。
    """
    if shutil.which("docker") is None:
        pytest.skip("需要 docker exec 进节点容器杀进程，只在测试机上跑")
    acct = tmp_account()
    node = _usable_login(cp, acct)
    ws = acc_name("ws")
    node.must("workspace_create", {"name": ws})
    cwd = _cwd_for(node, ws)
    agent = "claude-code" if engine == "claude" else "codex"
    model = pick_cheap_model(node, agent)
    probe = _write_probe_claude if engine == "claude" else _write_probe_codex
    # 先跑一轮，确保守护进程起来了。
    probe(node, cwd, model, "ACC_O02_A", "o02a.txt")

    pattern = "cc-mgr.mjs daemon" if engine == "claude" else "app-server --listen"
    killed = subprocess.run(
        ["docker", "exec", "kwork-node-a", "pkill", "-9", "-u", f"awb_{acct.username}", "-f", pattern],
        capture_output=True,
        text=True,
    )
    assert killed.returncode == 0, f"没找到 {acct.username} 的 {engine} 守护进程：{killed.stderr}"

    # 不重试：守护进程死了之后的第一条新会话就该成功。
    b = ClaudeBridge(node.url, node.token) if engine == "claude" else CodexBridge(node.url, node.token)
    try:
        if engine == "claude":
            b.hello()
            b.start(
                session_id=acc_name("sess"),
                cwd=cwd,
                model=model,
                permission_mode="bypassPermissions",
                extra_options={"pathToClaudeCodeExecutable": CLAUDE_BIN},
            )
            b.send_text(fake({"text": "ACC_O02_B"}))
        else:
            b.initialize()
            b.thread_start(cwd=cwd, model=model, approval_policy="never", sandbox="danger-full-access")
            b.turn_start(fake({"text": "ACC_O02_B"}))
        turn = b.drain_turn(timeout=120.0)
    finally:
        b.close()
    assert "ACC_O02_B" in json.dumps(turn, ensure_ascii=False), f"守护进程被杀后新会话没跑通：{turn!r}"[:2000]


@pytest.mark.case("O-03")
@pytest.mark.weekly
def test_o03_idle_sessions_are_reclaimed(cp, tmp_account) -> None:
    """平台「会话空闲回收」调成 1 分钟 → 跑完一轮停着的会话约 1 分钟后被回收（用户侧收到结束）；
    正在跑一轮、且跑得比 1 分钟还久的会话不被打断，正常跑完。

    空闲时长是平台级设置，收尾必须改回原值。"""
    me = _usable_login(cp, tmp_account())
    original = cp.must("admin_platform_settings_get", {})
    original_idle_ms = original["session_policy"]["idle_ms"]
    model = pick_cheap_model(me, "claude-code")
    workspaces: list[str] = []
    bridges: list[ClaudeBridge] = []

    def open_session() -> ClaudeBridge:
        ws = acc_name("ws")
        me.must("workspace_create", {"name": ws})
        workspaces.append(ws)
        b = ClaudeBridge(me.url, me.token)
        bridges.append(b)
        b.hello()
        b.start(
            session_id=acc_name("sess"),
            cwd=_cwd_for(me, ws),
            model=model,
            permission_mode="bypassPermissions",
            extra_options={"pathToClaudeCodeExecutable": CLAUDE_BIN},
        )
        return b

    def closed_within(b: ClaudeBridge, seconds: float) -> bool:
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            try:
                evt = b.next_event(timeout=deadline - time.monotonic())
            except Exception:
                return False
            if evt.get("type") in ("x-session-closed", "x-bridge-closed"):
                return True
        return False

    try:
        cp.must("admin_platform_settings_set", {"sessions_idle_ms": 60_000})

        # 空闲会话：跑完一轮停着。设置下发到节点（心跳 15s）+ 节点按旧间隔睡完一轮（≤60s）
        # + 闲置 60s + 新间隔一轮（20s），留足余量。
        idle = open_session()
        idle.send_text(fake({"text": "OK"}))
        idle.drain_turn(timeout=90.0)
        assert closed_within(idle, 240.0), "空闲回收调成 1 分钟后，停着的会话应被回收"

        # 正在跑的会话：一条命令跑 100 秒，期间没有新事件、闲置早超过 1 分钟，
        # 但它在轮内，不能被收。
        busy = open_session()
        busy.send_text(fake(
            {"bash": "sleep 100 && echo ACC_O03_DONE"},
            {"text": "ACC_O03_DONE"},
        ))
        turn = busy.drain_turn(timeout=300.0)
        assert turn["result"] is not None and turn["result"].get("subtype") == "success", (
            f"跑得比空闲时长还久的一轮不应被打断：{turn['result']!r:.300}"
        )
        assert "ACC_O03_DONE" in json.dumps(turn, ensure_ascii=False), f"命令没跑完：{turn!r:.2000}"
    finally:
        for b in bridges:
            try:
                b.interrupt(timeout=10.0)
            except Exception:
                pass
            b.close()
        cp.must("admin_platform_settings_set", {"sessions_idle_ms": original_idle_ms})
        for ws in workspaces:
            me.rpc("workspace_delete", {"name": ws, "confirm_name": ws})
