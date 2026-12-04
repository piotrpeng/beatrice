"""工作区文件:F-01 ~ F-09。"""

from __future__ import annotations

import hashlib
import http.client
import json
import time
import urllib.error
import urllib.parse
import urllib.request

import pytest
from websockets.sync.client import connect

from lab import Cp, Node, declare_oversize


def _multipart_upload(node: Node, *, workspace: str, path: str, data: bytes) -> tuple[int, bytes]:
    # 上传端点是「先鉴权、再读原始字节」：元数据走 query，body 不再包 multipart。
    query = urllib.parse.urlencode({"workspace": workspace, "path": path})
    req = urllib.request.Request(
        node.url + "/fs/upload?" + query,
        data=data,
        method="POST",
        headers={
            "Content-Type": "application/octet-stream",
            "Authorization": f"Bearer {node.token}",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


@pytest.mark.case("F-01")
def test_mkdir_write_read_back_byte_identical(me: Node, workspace: str) -> None:
    me.must("fs_mkdir", {"workspace": workspace, "path": "目录 dir"})
    content = "中文内容 with émoji 🎉 and spaces\nline2"
    name = "中文 文件 (v1)#1.txt"
    me.must("fs_write", {"workspace": workspace, "path": f"目录 dir/{name}", "content": content})

    back = me.must("fs_read", {"workspace": workspace, "path": f"目录 dir/{name}"})
    assert back["content"] == content

    listed = me.must("fs_list", {"workspace": workspace, "path": "目录 dir"})
    assert [e["name"] for e in listed["entries"]] == [name]


@pytest.mark.case("F-02")
def test_rename_and_collision(me: Node, workspace: str) -> None:
    me.must("fs_write", {"workspace": workspace, "path": "old.txt", "content": "v1"})
    me.must("fs_write", {"workspace": workspace, "path": "taken.txt", "content": "v2"})

    me.must("fs_rename", {"workspace": workspace, "from_path": "old.txt", "to_path": "new.txt"})
    listed = me.must("fs_list", {"workspace": workspace, "path": ""})
    names = {e["name"] for e in listed["entries"]}
    assert "old.txt" not in names and "new.txt" in names

    clash = me.rpc("fs_rename", {"workspace": workspace, "from_path": "new.txt", "to_path": "taken.txt"})
    assert not clash.ok, f"改到已存在的名字应被拒: {clash.status} {clash.body!r:.300}"
    listed2 = me.must("fs_list", {"workspace": workspace, "path": ""})
    names2 = {e["name"] for e in listed2["entries"]}
    assert "new.txt" in names2 and "taken.txt" in names2
    assert me.must("fs_read", {"workspace": workspace, "path": "taken.txt"})["content"] == "v2"


@pytest.mark.case("F-03")
def test_delete_file_and_nonempty_dir(me: Node, workspace: str) -> None:
    me.must("fs_write", {"workspace": workspace, "path": "gone.txt", "content": "x"})
    me.must("fs_delete", {"workspace": workspace, "path": "gone.txt"})
    listed = me.must("fs_list", {"workspace": workspace, "path": ""})
    assert "gone.txt" not in {e["name"] for e in listed["entries"]}

    me.must("fs_write", {"workspace": workspace, "path": "nonempty/sub/inside.txt", "content": "x"})
    me.must("fs_delete", {"workspace": workspace, "path": "nonempty"})
    listed2 = me.must("fs_list", {"workspace": workspace, "path": ""})
    assert "nonempty" not in {e["name"] for e in listed2["entries"]}


def _set_upload_limit_and_wait(cp: Cp, max_bytes: int) -> None:
    """平台配置随节点心跳下发(间隔 15 秒)。改上限是准备步骤，等 node_a 报告已应用再往下走，
    恢复时同样要等，否则紧接着的用例会撞上还没恢复的上限。"""
    cp.must("admin_platform_settings_set", {"upload_max_bytes": max_bytes})
    revision = cp.must("admin_platform_settings_get", {})["revision"]
    deadline = time.monotonic() + 45
    while time.monotonic() < deadline:
        snap = cp.must("admin_platform_settings_get", {})
        node_a = next(n for n in snap["sync"]["nodes"] if n["node_id"] == "node_a")
        if node_a["applied_revision"] >= revision:
            return
        time.sleep(1)
    raise AssertionError(f"准备失败:上传上限 {max_bytes} 45 秒内未同步到 node_a")


@pytest.mark.case("F-04")
def test_upload_download_hash_matches(me: Node, workspace: str) -> None:
    data = hashlib.sha256(b"acc-f04").digest() * 50_000  # ~1.6MB, deterministic
    status, body = _multipart_upload(me, workspace=workspace, path="uploads/f04.bin", data=data)
    assert status == 200, f"上传应成功: {status} {body!r:.300}"

    dl = me.get(f"/fs/download?workspace={workspace}&path=uploads/f04.bin")
    assert dl.status == 200
    assert hashlib.sha256(dl.body).hexdigest() == hashlib.sha256(data).hexdigest()

    # 超过大小上限应被拒:把平台上限临时调小。调上限只是准备步骤,平台配置随节点心跳
    # 下发(间隔 15 秒),先等节点报告已应用再验被拒。
    settings_before = None
    cp_probe = Cp()
    try:
        settings_before = cp_probe.must("admin_platform_settings_get", {})["upload"]["max_bytes"]
        _set_upload_limit_and_wait(cp_probe, 1024 * 1024)

        query = urllib.parse.urlencode({"workspace": workspace, "path": "uploads/toobig.bin"})
        r = declare_oversize(me.url + "/fs/upload?" + query, 2 * 1024 * 1024, token=me.token,
                             headers={"Content-Type": "application/octet-stream"})
        assert r.status == 413 and r.body.get("code") == "fs_too_large", f"超过大小上限应被拒: {r.status} {r.body!r:.300}"
    finally:
        if settings_before is not None:
            _set_upload_limit_and_wait(cp_probe, settings_before)


@pytest.mark.case("F-07")
def test_watch_reports_changes_and_rejects_non_dir(me: Node, workspace: str) -> None:
    me.must("fs_mkdir", {"workspace": workspace, "path": "watched"})
    url = me.ws_url(f"/fs/watch?workspace={workspace}&path=watched")
    sock = connect(url, additional_headers={"Authorization": f"Bearer {me.token}"})
    try:
        ready = json.loads(sock.recv(timeout=5))
        assert ready["type"] == "ready"

        me.must("fs_write", {"workspace": workspace, "path": "watched/new.txt", "content": "hi"})
        msg = json.loads(sock.recv(timeout=5))
        assert msg["type"] == "events"
        rel_paths = {e["relPath"] for e in msg["events"]}
        assert "new.txt" in rel_paths
    finally:
        sock.close()

    git = me.must("workspace_exec", {"workspace": workspace, "cmd": "git init -q watched"})
    assert git["exitCode"] == 0, git
    repo_sock = connect(url, additional_headers={"Authorization": f"Bearer {me.token}"})
    try:
        ready = json.loads(repo_sock.recv(timeout=5))
        assert ready["type"] == "ready" and ready["git_status"] is True, ready
        staged = me.must("workspace_exec", {"workspace": workspace, "cmd": "git -C watched add new.txt"})
        assert staged["exitCode"] == 0, staged
        msg = json.loads(repo_sock.recv(timeout=5))
        assert msg["type"] == "events"
        assert {"type": "git-status", "relPath": ""} in msg["events"]
    finally:
        repo_sock.close()

    linked = me.must("workspace_exec", {"workspace": workspace, "cmd":
        "git -C watched -c user.name=Acceptance -c user.email=acc@example.invalid commit -qm initial"
        " && git -C watched worktree add -q -b acc-linked ../linked"})
    assert linked["exitCode"] == 0, linked
    linked_url = me.ws_url(f"/fs/watch?workspace={workspace}&path=linked")
    with connect(linked_url, additional_headers={"Authorization": f"Bearer {me.token}"}) as linked_sock:
        ready = json.loads(linked_sock.recv(timeout=5))
        assert ready["type"] == "ready" and ready["git_status"] is True, ready
        staged = me.must("workspace_exec", {"workspace": workspace, "cmd": "git -C linked rm -q --cached new.txt"})
        assert staged["exitCode"] == 0, staged
        msg = json.loads(linked_sock.recv(timeout=5))
        assert msg["type"] == "events" and {"type": "git-status", "relPath": ""} in msg["events"]

    me.must("fs_write", {"workspace": workspace, "path": "not_a_dir.txt", "content": "x"})
    bad_url = me.ws_url(f"/fs/watch?workspace={workspace}&path=not_a_dir.txt")
    bad_sock = connect(bad_url, additional_headers={"Authorization": f"Bearer {me.token}"})
    try:
        msg = json.loads(bad_sock.recv(timeout=5))
        assert msg["type"] == "error", f"监听非目录应报错: {msg}"
    finally:
        bad_sock.close()


@pytest.mark.case("F-08")
def test_oversized_request_body_rejected(me: Node) -> None:
    body = json.dumps(
        {"jsonrpc": "2.0", "id": 1, "method": "whoami", "params": {}}
    ).encode()
    oversized = 70 * 1024 * 1024
    from urllib.parse import urlsplit

    parts = urlsplit(me.url)
    conn = http.client.HTTPConnection(parts.hostname, parts.port, timeout=15)
    conn.putrequest("POST", "/rpc")
    conn.putheader("Content-Type", "application/json")
    conn.putheader("Authorization", f"Bearer {me.token}")
    conn.putheader("Content-Length", str(len(body) + oversized))
    conn.endheaders()
    resp = conn.getresponse()
    detail = resp.read()
    conn.close()
    assert resp.status == 413, f"超大请求体应被拒: {resp.status} {detail!r:.300}"
    assert detail, "应带明确错误信息"


@pytest.mark.case("F-13")
def test_upload_rejected_before_body_is_read(me: Node, workspace: str) -> None:
    """上传端点先鉴权、再按 Content-Length 限流：匿名 401，超限 413，都不落盘。

    旧实现把 file 声明成 multipart 参数，FastAPI 在鉴权之前就解析并 spool 到节点
    /tmp；Nginx 又放开大小，匿名请求即可打满节点盘。
    """
    parts = urllib.parse.urlsplit(me.url)
    target = f"/fs/upload?workspace={urllib.parse.quote(workspace)}&path=uploads/f13.bin"

    def _post(token: str | None, declared: int) -> tuple[int, bytes]:
        conn = http.client.HTTPConnection(parts.hostname, parts.port, timeout=15)
        try:
            conn.putrequest("POST", target)
            conn.putheader("Content-Type", "application/octet-stream")
            if token:
                conn.putheader("Authorization", f"Bearer {token}")
            conn.putheader("Content-Length", str(declared))
            conn.endheaders()
            resp = conn.getresponse()
            return resp.status, resp.read()
        finally:
            conn.close()

    # 不带 token：在写盘之前就被拒（不回读 2 GiB 的 body）。
    status, _ = _post(None, 2 * 1024 * 1024 * 1024)
    assert status == 401, f"匿名上传应 401，实际 {status}"

    # 带 token 但声明超过上限：鉴权后立刻 413，不必真的把超大 body 发完。
    status, body = _post(me.token, 2 * 1024 * 1024 * 1024)
    assert status == 413, f"超限上传应 413，实际 {status} {body!r:.300}"

    # 文件不存在：拒绝发生在落盘之前。
    listing = me.must("fs_list", {"workspace": workspace, "path": ""})
    assert "f13.bin" not in {e["name"] for e in listing.get("entries", [])}


@pytest.mark.case("F-09")
@pytest.mark.weekly
def test_large_file_upload_download_hash_matches(me: Node, workspace: str) -> None:
    size = 150 * 1024 * 1024
    chunk = hashlib.sha256(b"acc-f09-weekly").digest()
    data = chunk * (size // len(chunk))
    status, body = _multipart_upload(me, workspace=workspace, path="uploads/f09_big.bin", data=data)
    assert status == 200, f"大文件上传应成功: {status} {body!r:.300}"

    dl = me.get(f"/fs/download?workspace={workspace}&path=uploads/f09_big.bin")
    assert dl.status == 200
    assert hashlib.sha256(dl.body).hexdigest() == hashlib.sha256(data).hexdigest()


@pytest.mark.case("F-16")
def test_editor_save_rejects_retargeted_awb_link(me: Node, workspace: str) -> None:
    for directory in ("acc-original", "acc-other"):
        me.must("fs_write", {"workspace": workspace, "path": f"{directory}/note.txt", "content": directory})
    for target in ("acc-original", "acc-other"):
        result = me.must("workspace_exec", {"workspace": workspace, "cmd": f"ln -sfn {target} acc-editor-link"})
        assert result["exitCode"] == 0, result
        if target == "acc-original":
            initial = me.must("fs_read", {"workspace": workspace, "path": "acc-editor-link/note.txt"})
            assert initial["content"] == target
    response = me.rpc("fs_write", {
        "workspace": workspace,
        "path": "acc-editor-link/note.txt",
        "content": "edited",
        "expected_target_id": initial["targetId"],
    })
    assert not response.ok and response.code == "fs_target_changed", response.body
    for directory in ("acc-original", "acc-other"):
        assert me.must("fs_read", {"workspace": workspace, "path": f"{directory}/note.txt"})["content"] == directory
