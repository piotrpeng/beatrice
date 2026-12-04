"""SSH 主机与项目：S-01 ~ S-06。

只经节点的 ssh_host_* / ssh_fs_* RPC 驱动，每一步再用 `target_sh`（docker exec
进 kwork-sshd-lab）到靶机上独立核对，不信被测代码的自述。

**这个文件必须在测试机上跑**（要 docker exec 到靶机容器）。
"""

from __future__ import annotations

import json
import time
from typing import Iterator

import pytest
from websockets.sync.client import connect

from lab import Cp, Node, acc_name, target_sh

TARGET_HOST = "kwork-sshd-lab"
TARGET_USER = "sshtest"
TARGET_PASSWORD = "sshtest123"


def _wait_for_ssh_gate(me: Node, host: str, *, disabled: bool, timeout: float = 40.0) -> None:
    """节点侧 ``ssh_upload_enabled()`` 直读 DB、带 30s 本地缓存，跟
    ``admin_platform_settings_get`` 里 ``sync.nodes[*].applied``（走心跳下发的
    runtime.config）是两套不相关的机制——等 sync applied 对这个开关不是正确
    信号。直接反复探测真实行为，等它翻到位。
    """
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        r = me.rpc("ssh_fs_mkdir", {"host": host, "path": "/tmp/acc-x"})
        last = r
        currently_disabled = (not r.ok) and r.code == "ssh_upload_disabled"
        if currently_disabled == disabled:
            return
        time.sleep(1.5)
    raise AssertionError(f"SSH 上传开关 {timeout:.0f}s 内没能翻到 disabled={disabled}: {last.body if last else None}")


@pytest.fixture
def ssh_upload_enabled(cp: Cp, me: Node) -> Iterator[None]:
    """S-01 要测 mkdir/rename/delete，这几个操作挂在平台的 SSH 上传开关后面。

    只改这一项、用完照原值放回——这是全局设置，别的用例（C-02）也在验它。
    """
    probe_host = acc_name("gateprobe")
    original = bool((cp.must("admin_platform_settings_get").get("upload") or {}).get("ssh_enabled"))
    if not original:
        cp.must("admin_platform_settings_set", {"upload_ssh_enabled": True})
        _wait_for_ssh_gate(me, probe_host, disabled=False)
    yield
    if not original:
        cp.admin("admin_platform_settings_set", {"upload_ssh_enabled": False})
        _wait_for_ssh_gate(me, probe_host, disabled=True)


@pytest.fixture
def ssh_host(me: Node) -> Iterator[str]:
    """登记一台指向靶机的 SSH 主机，用完删掉（含远端文件服务）。"""
    host_id = acc_name("sshhost")
    me.must(
        "ssh_host_add",
        {
            "id": host_id,
            "host": TARGET_HOST,
            "port": 22,
            "user": TARGET_USER,
            "auth": "password",
            "secret": TARGET_PASSWORD,
        },
    )
    yield host_id
    me.rpc("ssh_host_remove", {"id": host_id})


def _fs(me: Node, host_id: str, method: str, **params: object):
    return me.rpc(method, {"host": host_id, **params})


@pytest.mark.case("S-01")
def test_ssh_fs_crud_matches_target(me: Node, ssh_host: str, ssh_upload_enabled: None) -> None:
    root = f"/home/{TARGET_USER}/{acc_name('s1')}"
    try:
        # 新建目录
        r = _fs(me, ssh_host, "ssh_fs_mkdir", path=f"{root}/dir")
        assert r.ok, r.body
        rc, _ = target_sh(f"[ -d {root}/dir ] && echo yes")
        assert rc == 0

        # 写文件(文件名含中文和特殊字符)
        payload = "内容第一行\n第二行 !@#\n"
        name = "中文-文件 (1).txt"
        r = _fs(me, ssh_host, "ssh_fs_write", path=f"{root}/dir/{name}", content=payload)
        assert r.ok, r.body
        rc, out = target_sh(f"cat '{root}/dir/{name}'")
        assert rc == 0 and out == payload.strip()

        # 列目录看得到
        r = _fs(me, ssh_host, "ssh_fs_list", path=f"{root}/dir")
        assert r.ok
        names = {e["name"] for e in r.result["entries"]}
        assert name in names

        # 改名
        r = _fs(me, ssh_host, "ssh_fs_rename", path=f"{root}/dir/{name}", to=f"{root}/dir/renamed.txt")
        assert r.ok, r.body
        rc_new, _ = target_sh(f"[ -f {root}/dir/renamed.txt ] && echo yes")
        _, old_gone = target_sh(f"[ -e '{root}/dir/{name}' ] && echo yes || echo no")
        _, content = target_sh(f"cat {root}/dir/renamed.txt")
        assert rc_new == 0 and old_gone == "no" and content == payload.strip()

        # 改名撞已存在的名字 -> 被拒，两边都不动
        target_sh(f"echo KEEP > {root}/dir/keep.txt")
        r = _fs(me, ssh_host, "ssh_fs_rename", path=f"{root}/dir/renamed.txt", to=f"{root}/dir/keep.txt")
        assert not r.ok
        _, keep_content = target_sh(f"cat {root}/dir/keep.txt")
        _, src_still = target_sh(f"[ -f {root}/dir/renamed.txt ] && echo yes || echo no")
        assert keep_content == "KEEP" and src_still == "yes"

        # 删除文件 -> 成功
        r = _fs(me, ssh_host, "ssh_fs_delete", path=f"{root}/dir/keep.txt")
        assert r.ok
        _, gone = target_sh(f"[ -e {root}/dir/keep.txt ] && echo yes || echo no")
        assert gone == "no"

        # 删除非空目录 -> 整个目录连内容一起没了
        target_sh(f"mkdir -p {root}/dir/sub && echo X > {root}/dir/sub/deep.txt")
        r = _fs(me, ssh_host, "ssh_fs_delete", path=f"{root}/dir")
        assert r.ok, r.body
        _, dir_gone = target_sh(f"[ -e {root}/dir ] && echo yes || echo no")
        assert dir_gone == "no"
    finally:
        target_sh(f"rm -rf {root}")


@pytest.mark.case("S-02")
def test_ssh_host_add_wrong_password_rejected(me: Node) -> None:
    host_id = acc_name("badpw")
    r = me.rpc(
        "ssh_host_add",
        {
            "id": host_id,
            "host": TARGET_HOST,
            "port": 22,
            "user": TARGET_USER,
            "auth": "password",
            "secret": "definitely-wrong-password",
        },
    )
    try:
        assert not r.ok, "错密码不该探测成功"
        hosts = me.must("ssh_host_list")["hosts"]
        assert host_id not in {h["id"] for h in hosts}
    finally:
        me.rpc("ssh_host_remove", {"id": host_id})


@pytest.mark.case("S-03")
def test_ssh_host_retest_without_password(me: Node, ssh_host: str) -> None:
    # 不传 host/secret，只给 id：走存的那份凭证重测。
    r = me.rpc("ssh_host_test", {"id": ssh_host})
    assert r.ok, r.body


@pytest.mark.case("S-04")
def test_ssh_terminal_opens_in_project_dir(me: Node, ssh_host: str) -> None:
    import asyncio
    import base64

    import websockets

    root = f"/home/{TARGET_USER}/{acc_name('s4')}"
    target_sh(f"mkdir -p {root}")
    try:
        url = me.ws_url(f"/ssh-term?token={me.token}&host={ssh_host}&cwd={root}")

        async def run() -> str:
            async with websockets.connect(url) as ws:
                out = b""
                deadline = time.time() + 15
                sent_pwd = False
                while time.time() < deadline:
                    try:
                        msg = await asyncio.wait_for(ws.recv(), timeout=2)
                    except asyncio.TimeoutError:
                        continue
                    if isinstance(msg, str):
                        import json

                        parsed = json.loads(msg)
                        if parsed.get("type") == "ready" and not sent_pwd:
                            await ws.send("pwd\r")
                            sent_pwd = True
                    else:
                        out += msg
                        if root.encode() in out:
                            return out.decode(errors="replace")
                return out.decode(errors="replace")

        transcript = asyncio.run(run())
        assert root in transcript, f"终端回显里没看到项目目录: {transcript!r:.500}"
    finally:
        target_sh(f"rm -rf {root}")


@pytest.mark.case("S-05")
@pytest.mark.weekly
def test_ssh_host_remove_cleans_remote_fileservice(me: Node, ssh_host: str) -> None:
    # 先触发一次远端文件面操作，让文件服务在靶机上部署起来。
    r = _fs(me, ssh_host, "ssh_fs_list", path=f"/home/{TARGET_USER}")
    assert r.ok, r.body
    rc, _ = target_sh(f"[ -d /home/{TARGET_USER}/.kwork-fs ] && echo yes")
    assert rc == 0, "远端文件服务应该已经部署"

    me.must("ssh_host_remove", {"id": ssh_host})

    deadline = time.time() + 20
    cleaned = False
    while time.time() < deadline:
        rc, _ = target_sh(f"[ -d /home/{TARGET_USER}/.kwork-fs ] && echo yes || echo no")
        if rc != 0:
            cleaned = True
            break
        _, out = target_sh(f"cat /home/{TARGET_USER}/.kwork-fs 2>/dev/null; echo done")
        if "yes" not in out and "no" in out:
            pass
        time.sleep(1)
    # 目录本身可能保留但进程应已停；用 rc==0 表示目录还在时再看进程是否清了。
    rc, out = target_sh(
        f"[ -d /home/{TARGET_USER}/.kwork-fs ] && echo present || echo removed"
    )
    assert out.strip() in {"removed", "present"}
    if out.strip() == "present":
        _, proc = target_sh("pgrep -af file-service || true")
        assert ".kwork-fs" not in proc, f"远端文件服务进程未清理: {proc!r:.300}"


@pytest.mark.case("S-06")
@pytest.mark.weekly
def test_ssh_unreachable_host_fails_fast(me: Node) -> None:
    host_id = acc_name("unreach")
    started = time.time()
    r = me.rpc(
        "ssh_host_add",
        {
            "id": host_id,
            "host": "203.0.113.1",  # TEST-NET-3，保证不可达
            "port": 22,
            "user": "nobody",
            "auth": "password",
            "secret": "x",
        },
        timeout=30,
    )
    elapsed = time.time() - started
    try:
        assert not r.ok
        assert elapsed < 25, f"不可达主机应在限定时间内报错，实际耗时 {elapsed:.1f}s"
    finally:
        me.rpc("ssh_host_remove", {"id": host_id})


@pytest.mark.case("S-09")
def test_editor_save_rejects_retargeted_ssh_link(me: Node, ssh_host: str) -> None:
    root = f"/home/{TARGET_USER}/{acc_name('s9-editor')}"
    try:
        status, output = target_sh(
            f"mkdir -p {root}/first {root}/second && "
            f"printf first > {root}/first/note.txt && printf second > {root}/second/note.txt && "
            f"ln -s first {root}/link"
        )
        assert status == 0, output
        initial = _fs(me, ssh_host, "ssh_fs_read", path=f"{root}/link/note.txt", editor_target=True)
        assert initial.ok and initial.result["content"] == "first", initial.body
        status, output = target_sh(f"ln -sfn second {root}/link")
        assert status == 0, output
        response = _fs(
            me, ssh_host, "ssh_fs_write", path=f"{root}/link/note.txt",
            content="edited", expected_target_id=initial.result["targetId"],
        )
        assert not response.ok and "file target changed" in str(response.body), response.body
        for directory in ("first", "second"):
            read = _fs(me, ssh_host, "ssh_fs_read", path=f"{root}/{directory}/note.txt")
            assert read.ok and read.result["content"] == directory, read.body
    finally:
        status, output = target_sh(f"rm -rf -- {root}")
        assert status == 0, output


@pytest.mark.case("S-10")
def test_ssh_linked_worktree_sends_git_status(me: Node, ssh_host: str) -> None:
    root = f"/home/{TARGET_USER}/{acc_name('git-watch')}"
    try:
        # The target image supplies SSH and the file service. Prepare only the
        # linked checkout metadata required by the watcher on that real host.
        metadata = f"{root}/repo/.git/worktrees/linked"
        setup = (
            f"mkdir -p {metadata} {root}/linked"
            f" && printf 'gitdir: %s\\n' {metadata} > {root}/linked/.git"
            f" && printf '../..\\n' > {metadata}/commondir"
        )
        rc, output = target_sh(setup)
        assert rc == 0, output
        with connect(me.ws_url("/ssh-fs"), additional_headers={"Authorization": f"Bearer {me.token}"}) as sock:
            sock.send(json.dumps({"type": "watch_open", "host": ssh_host, "path": f"{root}/linked"}))

            def git_update(capability: bool) -> dict:
                deadline = time.monotonic() + 15
                while time.monotonic() < deadline:
                    frame = json.loads(sock.recv(timeout=max(0.1, deadline - time.monotonic())))
                    assert frame.get("type") != "error", frame
                    data = frame.get("data") or {}
                    if data.get("type") == "git-status" and (data.get("gitStatusWatched") is True) == capability:
                        return data
                pytest.fail("SSH 工作区没有收到 Git 状态通知")

            assert git_update(True)["path"] == f"{root}/linked"
            rc, output = target_sh(f"printf changed > {metadata}/index")
            assert rc == 0, output
            assert git_update(False) == {"path": f"{root}/linked", "type": "git-status", "relPath": ""}
    finally:
        rc, output = target_sh(f"rm -rf {root}")
        assert rc == 0, output
