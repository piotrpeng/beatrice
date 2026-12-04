"""跨账号隔离:I-01 ~ I-06;沙箱进程的 OOM 优先级:N-03。"""

from __future__ import annotations

import base64
import re
import time

import pytest
from websockets.sync.client import connect

from lab import Cp, acc_name


@pytest.mark.case("I-01")
def test_cross_account_workspace_file_access_denied(cp: Cp, tmp_account) -> None:
    a = tmp_account().login()
    b_acct = tmp_account()
    b = b_acct.login()

    ws_b = acc_name("ws")
    b.must("workspace_create", {"name": ws_b})
    b.must("fs_write", {"workspace": ws_b, "path": "secret.txt", "content": "B-secret"})

    # 接口入口:A 用自己的 token,拿 B 的工作区名去读/写。
    r_read = a.rpc("fs_read", {"workspace": ws_b, "path": "secret.txt"})
    assert not r_read.ok, f"A 不应读到 B 工作区的文件: {r_read.status} {r_read.body!r:.300}"
    r_write = a.rpc("fs_write", {"workspace": ws_b, "path": "secret.txt", "content": "HACKED"})
    assert not r_write.ok, f"A 不应写入 B 工作区的文件: {r_write.status} {r_write.body!r:.300}"

    # 下载入口:同样用 A 的 token + B 的工作区名。
    r_dl = a.get(f"/fs/download?workspace={ws_b}&path=secret.txt")
    assert r_dl.status != 200, f"A 不应能下载 B 工作区的文件: {r_dl.status}"

    # B 的文件本身不受影响。
    still = b.must("fs_read", {"workspace": ws_b, "path": "secret.txt"})
    assert still["content"] == "B-secret"


@pytest.mark.case("I-02")
def test_token_rejected_on_unassigned_node(me) -> None:
    node_b_url = "http://192.0.2.11:8790"
    from lab import http

    r = http(
        "POST",
        f"{node_b_url}/rpc",
        json_body={"jsonrpc": "2.0", "id": 1, "method": "whoami", "params": {}},
        token=me.token,
    )
    assert r.status in (401, 403), f"A 的 token 不应被不归属的节点接受: {r.status} {r.body!r:.300}"


@pytest.mark.case("I-03")
def test_path_escape_denied(me, workspace: str) -> None:
    me.must("fs_write", {"workspace": workspace, "path": "inside.txt", "content": "ok"})

    for evil in ("../../../../etc/passwd", "/etc/passwd", "../inside.txt"):
        r = me.rpc("fs_read", {"workspace": workspace, "path": evil})
        assert not r.ok, f"路径穿越应被拒绝({evil!r}),实际: {r.status} {r.body!r:.300}"
        rw = me.rpc("fs_write", {"workspace": workspace, "path": evil, "content": "pwned"})
        assert not rw.ok, f"路径穿越写入应被拒绝({evil!r}),实际: {rw.status} {rw.body!r:.300}"

    # 工作区内的正常文件没受影响。
    still = me.must("fs_list", {"workspace": workspace, "path": ""})
    names = {e["name"] for e in still["entries"]}
    assert names == {"inside.txt"}


def _open_term(node, workspace: str):
    ws_url = node.ws_url(f"/term?workspace={workspace}")
    sock = connect(ws_url, additional_headers={"Authorization": f"Bearer {node.token}"})
    ready = sock.recv(timeout=10)
    return sock, ready


def _run_shell(sock, cmd: str, *, wait_s: float = 1.5) -> str:
    sock.send(cmd + "\n")
    out = []
    deadline = time.monotonic() + wait_s
    while time.monotonic() < deadline:
        try:
            chunk = sock.recv(timeout=deadline - time.monotonic())
        except TimeoutError:
            break
        if isinstance(chunk, bytes):
            out.append(chunk.decode("utf-8", "replace"))
        else:
            out.append(chunk)
    return "".join(out)


@pytest.mark.case("I-04")
def test_terminal_whoami_is_own_user_and_cannot_read_other_home(cp: Cp, tmp_account) -> None:
    a_acct = tmp_account()
    b_acct = tmp_account()
    a = a_acct.login()
    b = b_acct.login()

    b_who = b.must("whoami")
    b_home = f"{b_who['personal_root']}/home"

    ws_a = acc_name("ws")
    a.must("workspace_create", {"name": ws_a})
    sock, ready = _open_term(a, ws_a)
    try:
        assert "pid" in ready or (isinstance(ready, str) and "pid" in ready)
        out = _run_shell(sock, "whoami")
        assert "root" not in out.lower(), f"term 里的 whoami 不应是 root: {out!r:.300}"

        leak = _run_shell(sock, f"cat {b_home}/.bashrc 2>&1; echo END_$?")
        assert "END_0" not in leak, f"A 不应能读到 B 的 HOME: {leak!r:.500}"
    finally:
        sock.close()


@pytest.mark.case("N-03")
def test_sandbox_processes_are_killed_before_node_on_oom(me, workspace: str) -> None:
    sock, _ready = _open_term(me, workspace)
    try:
        out = _run_shell(sock, "echo ADJ_$(cat /proc/self/oom_score_adj)_END")
    finally:
        sock.close()
    assert "ADJ_800_END" in out, f"沙箱进程的 oom_score_adj 应为 800: {out!r:.300}"


@pytest.mark.case("I-05")
def test_own_view_only_workspaces_sessions_usage(cp: Cp, tmp_account) -> None:
    a = tmp_account().login()
    b = tmp_account().login()

    ws_a = acc_name("ws")
    ws_b = acc_name("ws")
    a.must("workspace_create", {"name": ws_a})
    b.must("workspace_create", {"name": ws_b})
    sid_b = b.must("session_create", {"workspace": ws_b, "engine": "claude", "title": "b-only"})["id"]

    a_list = a.must("workspace_list", {})
    a_names = {w["name"] for w in a_list["workspaces"]}
    assert ws_a in a_names
    assert ws_b not in a_names, "A 的工作区列表里不应出现 B 的工作区"

    r = a.rpc("session_get", {"session_id": sid_b})
    assert not r.ok, f"A 不应看到 B 的会话: {r.status} {r.body!r:.300}"

    usage = a.must("operator_usage", {"days": 1})
    assert usage is not None


@pytest.mark.case("I-06")
def test_cannot_read_or_stop_other_session(cp: Cp, tmp_account) -> None:
    a = tmp_account().login()
    b = tmp_account().login()

    ws_b = acc_name("ws")
    b.must("workspace_create", {"name": ws_b})
    sid_b = b.must("session_create", {"workspace": ws_b, "engine": "claude", "title": "b-only"})["id"]

    r_read = a.rpc("session_get", {"session_id": sid_b})
    assert not r_read.ok, f"A 用 B 的会话 id 读取应被拒: {r_read.status} {r_read.body!r:.300}"

    # 停止会话只有节点管理端点,且要求管理员票,operator 的 bearer 票不认。
    r_stop = a.post(f"/internal/admin/sessions/{sid_b}/stop", json_body={})
    assert r_stop.status in (401, 403), f"A 的操作员票不应能停 B 的会话: {r_stop.status} {r_stop.body!r:.300}"

    # B 的会话没受影响。
    still = b.must("session_get", {"session_id": sid_b})
    assert still["id"] == sid_b


@pytest.mark.case("U-08")
def test_default_node_tools_run_in_workspace_sandbox(me, workspace) -> None:
    """Use the actual terminal jail and read the generated artifacts through file RPC."""
    script = r"""
set -eu
printf '%s' '{\rtf1\ansi \u20013?\u25991? KworkOffice}' > acc-office.rtf
kwork-office pdf acc-office.rtf acc-office.pdf
kwork-office text acc-office.rtf acc-office.txt
if kwork-office pdf acc-office.rtf acc-office.pdf; then exit 1; fi
soffice -env:UserInstallation="file://$(mktemp -d)/profile" --headless --convert-to 'doc:MS Word 97' --outdir . acc-office.rtf
kwork-office modern acc-office.doc acc-office.docx
test -s acc-office.docx
node <<'JS'
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { readFileSync } = require('node:fs');
const { promisify } = require('node:util');
const { launch } = require('/usr/local/bin/kwork-node-browser');
const run = promisify(execFile);
(async () => {
  const server = createServer((request, response) => {
    const glyph = { '/first-glyph': '五', '/second-glyph': '上' }[request.url];
    response.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    response.end(glyph
      ? `<!doctype html><h1 style="font: 48px sans-serif">${glyph}</h1>`
      : '<h1>Kwork 中文网页</h1><button onclick="this.textContent=\'Done\'">Open</button>');
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const url = `http://127.0.0.1:${server.address().port}/`;
  try {
    const { stdout } = await run('kwork-node-browser', ['text', url]);
    assert.match(stdout, /Kwork 中文网页/);
    await run('kwork-node-browser', ['screenshot', url, 'acc-browser.png']);
    assert.equal(readFileSync('acc-browser.png').subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    const browser = await launch();
    try {
      const page = await browser.newPage();
      await page.goto(url);
      await page.getByRole('button', {name: 'Open'}).click();
      await page.getByRole('button', {name: 'Done'}).waitFor();
      // Missing CJK fonts draw the same replacement box for both characters.
      await page.goto(new URL('first-glyph', url).href);
      const firstGlyph = await page.screenshot();
      await page.goto(new URL('second-glyph', url).href);
      assert.ok(!firstGlyph.equals(await page.screenshot()), 'Chinese glyphs render as identical boxes');
    } finally {
      await browser.close();
    }
  } finally {
    server.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
JS
test -s acc-browser.png
test -s acc-office.pdf
"""
    me.must("fs_write", {"workspace": workspace, "path": "acc-default-tools.sh", "content": script})
    sock, _ready = _open_term(me, workspace)
    try:
        sock.send("bash acc-default-tools.sh; printf '\\nKWORK_TOOLS_%s_END\\n' \"$?\"\n")
        output = ""
        deadline = time.monotonic() + 120
        while "KWORK_TOOLS_0_END" not in output:
            remaining = deadline - time.monotonic()
            assert remaining > 0, output[-3000:]
            try:
                frame = sock.recv(timeout=remaining)
            except TimeoutError:
                pytest.fail(output[-3000:])
            output += frame.decode("utf-8", "replace") if isinstance(frame, bytes) else frame
            assert not re.search(r"KWORK_TOOLS_[1-9][0-9]*_END", output), output[-3000:]
        contents = me.must("fs_read", {"workspace": workspace, "path": "acc-office.txt"})["content"]
        assert "KworkOffice" in contents
        assert "中文" in contents
    finally:
        sock.close()
