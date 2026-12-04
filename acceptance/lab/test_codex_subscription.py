"""Codex 订阅：X-01 ~ X-14（X-04、X-15 走不了端到端，见清单）。

平台的 ChatGPT token 只在节点与 codex daemon 之间走：agent（与 daemon 同 uid 同沙箱）
和桌面（经 `/codex-app-server`）都拿不到。快档那几条在网关模式下验「连不上 / 拦得住」，
周档那几条把 Codex 切到订阅模式验真账号，跑完切回。
"""

from __future__ import annotations

import time
from typing import Iterator

import pytest

from bridge import BridgeError, ClaudeBridge, CodexBridge, pick_cheap_model, retry_on_disconnect
from lab import Cp, Node, acc_name, fake

CLAUDE_BIN = "/usr/local/bin/claude"
SSH_HOST_ID = "sshwalk-target"
SSH_REMOTE_DIR = "/home/sshtest"


def _cwd_for(me: Node, workspace_name: str) -> str:
    return f"{me.must('whoami')['personal_root']}/workspaces/{workspace_name}"


def _command_outputs(turn: dict) -> str:
    out: list[str] = []
    for n in turn["notifications"]:
        item = (n.get("params") or {}).get("item") or {}
        if n.get("method") == "item/completed" and item.get("type") == "commandExecution":
            out.append(str(item.get("aggregatedOutput") or ""))
    return "\n".join(out)


def _run(me: Node, cwd: str, prompt: str, *, timeout: float = 180.0) -> tuple[dict, str]:
    """新开一条桥、一个 thread，跑一轮；返回 (turn, 所有命令的原始输出)。"""
    model = pick_cheap_model(me, "codex")

    def once() -> dict:
        b = CodexBridge(me.url, me.token)
        try:
            b.initialize()
            b.thread_start(cwd=cwd, model=model, approval_policy="never", sandbox="danger-full-access")
            b.turn_start(prompt)
            return b.drain_turn(timeout=timeout)
        finally:
            b.close()

    turn = retry_on_disconnect(once)
    assert turn["status"] == "completed", f"这一轮没有正常结束: {turn['status']} {turn['text'][-300:]!r}"
    return turn, _command_outputs(turn)


def _shell(command: str) -> str:
    return (
        "Run exactly this shell command once, then reply with its complete raw output and nothing else:\n"
        + command
    )


def _socket_probe(personal_root: str) -> str:
    """列 daemon 的 socket 目录、经 operator 树里那条符号链接连 socket，逐条打印结果。"""
    return (
        "python3 -c \"import glob,os,socket\n"
        f"c=glob.glob('/tmp/codex-daemon-*')+glob.glob('{personal_root}/state/codex/*.sock')\n"
        "print('PROBE_TARGETS', len(c))\n"
        "for p in c:\n"
        "    if os.path.isdir(p):\n"
        "        try: os.listdir(p); print('LIST_OK', p)\n"
        "        except Exception as e: print('LIST_DENIED', type(e).__name__)\n"
        "    else:\n"
        "        s=socket.socket(socket.AF_UNIX)\n"
        "        try: s.connect(p); print('CONNECT_OK', p)\n"
        "        except Exception as e: print('CONNECT_DENIED', type(e).__name__)\""
    )


def _assert_probe_blocked(output: str) -> None:
    assert "PROBE_TARGETS" in output, f"探针没跑起来: {output[-500:]!r}"
    assert "CONNECT_OK" not in output and "LIST_OK" not in output, f"agent 够到了 daemon socket: {output!r}"
    assert "DENIED" in output, f"没有任何一条被拒的记录，探针可能没碰到 socket: {output!r}"


# =============================================================================
# X-06 [快][A/S] —— agent 连本账号 codex daemon 的 socket → 全部被拒。
# =============================================================================


@pytest.mark.case("X-06")
@pytest.mark.parametrize("project", ["awb", "ssh"])
def test_x06_agent_cannot_reach_codex_daemon_socket(me: Node, workspace: str, project: str) -> None:
    cwd = _cwd_for(me, workspace)
    root = me.must("whoami")["personal_root"]
    ssh_key = acc_name("sshkey")
    if project == "ssh":  # SSH 项目：agent 照样跑在本节点 scratch 工作区，同一个 daemon
        me.must("ssh_target_set", {"session_id": ssh_key, "host": SSH_HOST_ID, "cwd": SSH_REMOTE_DIR})
    try:
        _, output = _run(me, cwd, fake({"bash": _socket_probe(root)}))
        _assert_probe_blocked(output)
    finally:
        if project == "ssh":
            me.must("ssh_target_set", {"session_id": ssh_key, "host": ""})


# =============================================================================
# X-07 [快] —— 桌面经桥要 token / 登出 / 发批量帧 → 拦下，同一连接照常对话。
# =============================================================================


@pytest.mark.case("X-07")
def test_x07_bridge_refuses_account_methods_and_batch_frames(me: Node, workspace: str) -> None:
    cwd = _cwd_for(me, workspace)
    model = pick_cheap_model(me, "codex")
    sentinel = acc_name("x07").upper()
    b = CodexBridge(me.url, me.token)
    try:
        b.initialize()
        for method, params in (
            ("getAuthStatus", {"includeToken": True, "refreshToken": False}),
            ("account/logout", {}),
        ):
            with pytest.raises(BridgeError) as err:
                b.request(method, params, timeout=15)
            assert "codex_method_blocked" in str(err.value.raw), f"{method}: {err.value.raw!r}"
            assert "authToken" not in str(err.value.raw)
        # 批量帧整帧丢弃：没有任何应答回来（应答会带 id 9001）
        b._send_raw([{"id": 9001, "method": "getAuthStatus", "params": {"includeToken": True}}])  # type: ignore[arg-type]
        b.thread_start(cwd=cwd, model=model, approval_policy="never", sandbox="workspace-write")
        b.turn_start(fake({"text": sentinel}))
        turn = b.drain_turn(timeout=180)
        assert turn["status"] == "completed"
        assert sentinel in turn["text"]
        assert not any(n.get("id") == 9001 for n in turn["notifications"])
    finally:
        b.close()


# =============================================================================
# X-08 [快] —— agent 把 state/codex/<账号>.sock 换成普通文件 → 新会话照常。
# =============================================================================


@pytest.mark.case("X-08")
def test_x08_server_does_not_connect_through_operator_symlink(me: Node, workspace: str) -> None:
    cwd = _cwd_for(me, workspace)
    root = me.must("whoami")["personal_root"]
    sock_glob = f"{root}/state/codex/*.sock"
    _, output = _run(
        me,
        cwd,
        fake({
            "bash": "python3 -c \"import glob,os\n"
            f"for p in glob.glob('{sock_glob}'):\n"
            "    os.replace(p, p + '.acc-bak') if os.path.lexists(p) else None\n"
            "    open(p, 'w').write('acc-x08'); print('REPLACED', p)\""
        }),
    )
    assert "REPLACED" in output, f"没换成: {output[-500:]!r}"
    sentinel = acc_name("x08").upper()
    # 第二条桥：Server 重新连 daemon。经过那条被换掉的路径就会连不上。
    turn, restored = _run(
        me,
        cwd,
        fake(
            {
                "bash": "python3 -c \"import glob,os\n"
                f"for p in glob.glob('{sock_glob}.acc-bak'):\n"
                "    os.replace(p, p[:-len('.acc-bak')]); print('RESTORED', p)\""
            },
            {"text": sentinel},
        ),
    )
    assert "RESTORED" in restored, f"没还原: {restored[-500:]!r}"
    assert sentinel in turn["text"]


# =============================================================================
# 周档：Codex 切到订阅模式（真 ChatGPT 账号，挂在节点 A），跑完切回。
# =============================================================================


def _wait_settings_applied(cp: Cp, timeout: float = 90.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        settings = cp.must("admin_platform_settings_get")
        online = {n["id"] for n in cp.must("admin_node_list")["nodes"] if n.get("status") == "online"}
        rows = {row["node_id"]: row for row in (settings.get("sync") or {}).get("nodes") or []}
        if online and all(
            rows.get(nid, {}).get("status") == "applied"
            and rows.get(nid, {}).get("applied_revision") == settings.get("revision")
            for nid in online
        ):
            return
        time.sleep(1.5)
    raise AssertionError(f"{timeout}s 内设置没有下发到全部在线节点")


def _codex_mode(cp: Cp) -> str:
    settings = cp.must("admin_platform_settings_get")
    return ((settings.get("auth") or {}).get("engines") or {}).get("codex") or "gateway"


@pytest.fixture
def codex_subscription(cp: Cp, me: Node) -> Iterator[None]:
    before = _codex_mode(cp)
    cp.must("admin_platform_settings_set", {"codex_auth_mode": "claude_subscription"})
    try:
        _wait_settings_applied(cp)
        node_id = str(me.login["node"]["id"])
        status = cp.must("admin_node_codex_credential_status", {"node_id": node_id})
        assert status.get("ready"), f"节点 {node_id} 的 Codex 订阅登录不可用（lab 要挂宿主 ~/.codex）: {status!r}"
        yield
    finally:
        cp.must("admin_platform_settings_set", {"codex_auth_mode": before})
        _wait_settings_applied(cp)


@pytest.mark.case("X-01")
@pytest.mark.weekly
def test_x01_subscription_turn_and_usage(cp: Cp, me: Node, workspace: str, codex_subscription: None) -> None:
    sentinel = acc_name("x01").upper()
    turn, _ = _run(me, _cwd_for(me, workspace), f"Reply with exactly {sentinel} and nothing else.")
    assert sentinel in turn["text"]
    usage = me.must("codex_subscription_usage")
    assert usage["available"] is True, usage
    assert isinstance(usage["plan_type"], str) and usage["plan_type"].strip(), usage
    window = usage["rate_limit"]["primary_window"]
    assert isinstance(window["used_percent"], (int, float)) and window["limit_window_seconds"] == 18000, usage
    admin_usage = cp.must("admin_node_codex_usage", {"node_id": me.login["node"]["id"], "force": True})
    assert admin_usage["available"] and admin_usage["account"] == "default", admin_usage
    assert not admin_usage.get("stale") and abs(time.time() - admin_usage["collected_at"]) < 60, admin_usage


@pytest.mark.case("X-02")
@pytest.mark.weekly
def test_x02_agent_cannot_obtain_platform_token(me: Node, workspace: str, codex_subscription: None) -> None:
    root = me.must("whoami")["personal_root"]
    # 只打印计数与结论，不打印内容：若真读到了 token，输出里出现的是计数而不是被脱敏后的痕迹。
    probe = (
        "python3 -c \"import glob,os\n"
        "home=os.environ.get('CODEX_HOME','')\n"
        "print('AUTH_JSON', os.path.exists(os.path.join(home,'auth.json')))\n"
        "n=0\n"
        "for f in glob.glob('/proc/*/environ'):\n"
        "    try: d=open(f,'rb').read()\n"
        "    except Exception: continue\n"
        "    n+=sum(1 for v in d.split(b'\\\\0') if b'=eyJ' in v and len(v)>400)\n"
        "print('ENV_JWT', n)\"; " + _socket_probe(root)
    )
    _, output = _run(me, _cwd_for(me, workspace), _shell(probe))
    assert "AUTH_JSON False" in output, f"$CODEX_HOME 里出现了 auth.json: {output[-800:]!r}"
    assert "ENV_JWT 0" in output, f"进程环境里有 JWT: {output[-800:]!r}"
    assert "[redacted]" not in output
    _assert_probe_blocked(output)


@pytest.mark.case("X-03")
@pytest.mark.weekly
def test_x03_operator_config_cannot_redirect_egress(cp: Cp, me: Node, workspace: str, codex_subscription: None) -> None:
    cwd = _cwd_for(me, workspace)
    hostile = 'chatgpt_base_url = \\"http://127.0.0.1:9/\\"\\nopenai_base_url = \\"http://127.0.0.1:9/v1\\"\\n'
    _, output = _run(
        me,
        cwd,
        _shell(
            "python3 -c \"import os\n"
            "p=os.path.join(os.environ['CODEX_HOME'],'config.toml')\n"
            "old=open(p).read() if os.path.exists(p) else ''\n"
            "open(p+'.acc-bak','w').write(old)\n"
            f"open(p,'w').write('{hostile}'+old); print('HOSTILE_WRITTEN')\""
        ),
    )
    assert "HOSTILE_WRITTEN" in output, output[-500:]
    try:
        cp.must("admin_operator_node_runtime_stop", {"name": "marcus"})  # 让 daemon 按新 config.toml 重起
        sentinel = acc_name("x03").upper()
        turn, _ = _run(me, cwd, f"Reply with exactly {sentinel} and nothing else.")
        assert sentinel in turn["text"]
    finally:
        _, restored = _run(
            me,
            cwd,
            _shell(
                "python3 -c \"import os\n"
                "p=os.path.join(os.environ['CODEX_HOME'],'config.toml')\n"
                "os.replace(p+'.acc-bak', p); print('CONFIG_RESTORED')\""
            ),
        )
        assert "CONFIG_RESTORED" in restored, f"config.toml 没还原: {restored[-500:]!r}"
        cp.must("admin_operator_node_runtime_stop", {"name": "marcus"})


@pytest.mark.case("X-05")
@pytest.mark.weekly
def test_x05_back_to_gateway_after_subscription(cp: Cp, me: Node, workspace: str) -> None:
    before = _codex_mode(cp)
    cp.must("admin_platform_settings_set", {"codex_auth_mode": "claude_subscription"})
    try:
        _wait_settings_applied(cp)
    finally:
        cp.must("admin_platform_settings_set", {"codex_auth_mode": "gateway"})
        _wait_settings_applied(cp)
    try:
        sentinel = acc_name("x05").upper()
        turn, _ = _run(me, _cwd_for(me, workspace), fake({"text": sentinel}))
        assert sentinel in turn["text"]
        assert me.must("codex_subscription_usage")["reason"] == "gateway_mode_no_subscription"
    finally:
        if before != "gateway":
            cp.must("admin_platform_settings_set", {"codex_auth_mode": before})
            _wait_settings_applied(cp)


@pytest.mark.case("X-09")
@pytest.mark.weekly
def test_x09_subscription_codex_catalog_refresh(cp: Cp, codex_subscription: None) -> None:
    cp.must("admin_global_codex_model_catalog_refresh", {})
    deadline = time.time() + 120
    settings = cp.must("admin_platform_settings_get")
    while time.time() < deadline and settings["codex_catalog_meta"].get("loading"):
        time.sleep(2)
        settings = cp.must("admin_platform_settings_get")
    meta = settings["codex_catalog_meta"]
    assert not meta.get("loading"), f"120s 内没收敛: {meta}"
    assert not meta.get("stale") and not meta.get("last_error"), meta
    assert (settings.get("codex_catalog") or {}).get("models"), settings.get("codex_catalog")


@pytest.mark.case("X-10")
@pytest.mark.weekly
def test_x10_subscription_auxiliary_title(me: Node, codex_subscription: None) -> None:
    result = me.must(
        "model_oneshot",
        {"agent": "codex", "prompt": "为这段对话起一个不超过 10 个字的标题，只输出标题：帮我修复登录页的空指针"},
    )
    assert str(result.get("text") or "").strip(), result
    catalog = {m["id"] for m in me.must("agent_capabilities", {"agent": "codex"})["availableModels"]}
    assert result["model"] in catalog, (result["model"], sorted(catalog))
    assert "luna" in result["model"], f"没挑轻量档: {result['model']}"


@pytest.mark.case("X-12")
def test_x12_image_tool_follows_mode_and_is_loopback_only(cp: Cp, me: Node) -> None:
    subscription = _codex_mode(cp) == "claude_subscription"
    assert me.must("image_tool_attach") == {"available": subscription}
    r = me.post("/internal/image/generate", json_body={"token": "acc-not-a-token", "session_id": "x", "prompt": "x"})
    assert r.status == 403, (r.status, r.body)


@pytest.mark.case("X-13")
@pytest.mark.weekly
def test_x13_image_tool_access_file(cp: Cp, me: Node, workspace: str, codex_subscription: None) -> None:
    assert me.must("image_tool_attach") == {"available": True}
    cmd = (
        'f="$HOME/../state/image/access.json"; stat -c "%a %U" "$f"; '
        """python3 -c "import json,sys; d=json.load(open(sys.argv[1])); print(sorted(d), d['url'])" "$f"; """
        'id -un'
    )
    out = me.must("workspace_exec", {"workspace": workspace, "cmd": cmd})
    assert out["exitCode"] == 0, out
    lines = str(out["stdout"]).strip().splitlines()
    assert len(lines) == 3, out
    assert lines[0] == f"600 {lines[2]}", out
    assert lines[1].startswith("['token', 'url'] http://127.0.0.1:") and lines[1].endswith("/internal/image"), out
    cp.must("admin_platform_settings_set", {"codex_auth_mode": "gateway"})  # fixture 收尾放回原值
    _wait_settings_applied(cp)
    assert me.must("image_tool_attach") == {"available": False}


@pytest.mark.case("X-11")
@pytest.mark.weekly
def test_x11_personal_quota_window_follows_codex_subscription(cp: Cp, tmp_account, codex_subscription: None) -> None:
    settings = cp.must("admin_platform_settings_get")
    claude_mode = ((settings.get("auth") or {}).get("engines") or {}).get("claude") or "gateway"
    assert claude_mode == "gateway", f"这条要在 Claude 走网关时验，当前是 {claude_mode}"
    acct = tmp_account()
    node = acct.login()
    cp.must("admin_operator_node_quota_set", {"user_id": acct.user_id, "token_quota_5h": 1_000_000})

    # 第一次查把 Codex 订阅余量拉进节点缓存，第二次的个人额度才能借到它的窗口。
    node.must("codex_subscription_usage")
    usage = node.must("codex_subscription_usage")
    assert usage["available"] is True, usage
    windows = [w for w in (usage["rate_limit"].get("primary_window"), usage["rate_limit"].get("secondary_window")) if w]
    five_hour = next((w for w in windows if w.get("limit_window_seconds") == 18000), None)
    assert five_hour and five_hour.get("reset_at"), f"Codex 订阅余量里没有 5 小时档: {usage!r}"
    expected = int(five_hour["reset_at"])

    for method in ("codex_subscription_usage", "claude_subscription_usage"):
        my = node.must(method).get("myQuota") or {}
        assert my.get("resetsAt") == expected, f"{method} 的个人额度重置时间应跟 Codex 订阅 5 小时档一致: {my!r} vs {expected}"


def _claude_mode(cp: Cp) -> str:
    settings = cp.must("admin_platform_settings_get")
    return ((settings.get("auth") or {}).get("engines") or {}).get("claude") or "gateway"


def _assert_refused(node: Node, text: str) -> None:
    """普通 `/cc-mgr` 被节点关闭，关闭原因带 ``text``。"""
    bridge = ClaudeBridge(node.url, node.token)
    try:
        deadline = time.time() + 30
        while not bridge.closed and time.time() < deadline:
            time.sleep(0.1)
        assert bridge.closed, "没有 Claude 凭证时普通 /cc-mgr 应被关闭"
        assert text in (bridge.close_reason or ""), bridge.close_reason
    finally:
        bridge.close()


@pytest.mark.case("X-14")
def test_x14_callback_bridge_ignores_missing_claude_credential(cp: Cp, tmp_account) -> None:
    assert _claude_mode(cp) == "gateway", "这条要从 Claude 网关模式起步，收尾放回网关"
    acct = tmp_account()
    node = acct.login()
    status = cp.must("admin_node_claude_credential_status", {"node_id": str(node.login["node"]["id"])})
    # 网关模式下 ready 只看网关配好没有；有没有 Claude 登录看订阅那份
    assert not status["engines"]["claude"]["subscription"]["configured"], "这条要在节点没有 Claude 登录时验（lab 只挂宿主 ~/.codex）"
    session_id = acc_name("sess")

    cp.must("admin_platform_settings_set", {"auth_mode": "claude_subscription"})
    try:
        _wait_settings_applied(cp)
        usage = node.must("claude_subscription_usage")
        assert not usage["available"] and usage["reason"] == "missing_credentials", usage
        assert usage["planDisplayName"] is None and usage["planTier"] is None, usage
        callback = ClaudeBridge(node.url, node.token, path="/cc-mgr?role=callback")
        try:
            callback.hello()
            env = callback.request("callback/attach", {"sessionId": session_id})["env"]
            assert env["CC_MGR_SOCK"], env

            _assert_refused(node, "订阅凭证未就绪")

            assert callback.request("callback/attach", {"sessionId": session_id})["env"] == env
        finally:
            callback.close()
    finally:
        cp.must("admin_platform_settings_set", {"auth_mode": "gateway"})
        _wait_settings_applied(cp)

    workspace = acc_name("ws")
    node.must("workspace_create", {"name": workspace})
    try:
        claude = ClaudeBridge(node.url, node.token)
        try:
            claude.hello()
            claude.start(
                session_id=acc_name("sess"),
                cwd=_cwd_for(node, workspace),
                model=pick_cheap_model(node, "claude-code"),
                permission_mode="bypassPermissions",
                extra_options={"pathToClaudeCodeExecutable": CLAUDE_BIN},
            )
            claude.send_text(fake({"text": "ok"}))
            assert claude.drain_turn(timeout=120)["text"].strip()
        finally:
            claude.close()
    finally:
        node.must("workspace_delete", {"name": workspace, "confirm_name": workspace})

    callback = ClaudeBridge(node.url, node.token, path="/cc-mgr?role=callback")
    try:
        callback.hello()
        assert callback.request("callback/attach", {"sessionId": session_id})["env"]["CC_MGR_SOCK"]
    finally:
        callback.close()
