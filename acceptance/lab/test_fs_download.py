"""工作区大文件取回：F-14 超过 2 MiB 的文本整份取回；F-15 超过 2 MiB 的视频按 Range 分段取。

桌面打开大文件、播放视频都走 Server 的 /fs/download（Range 由节点回 206），这里直接经 HTTP 验，不经界面。
"""

from __future__ import annotations

import hashlib
import os
import urllib.error
import urllib.parse
import urllib.request

import pytest

from lab import Node, acc_name
from test_fs import _multipart_upload

MIB = 1024 * 1024


def _download(node: Node, workspace: str, path: str, range_header: str | None = None) -> tuple[int, dict, bytes]:
    query = urllib.parse.urlencode({"workspace": workspace, "path": path})
    headers = {"Authorization": f"Bearer {node.token}"}
    if range_header:
        headers["Range"] = range_header
    req = urllib.request.Request(node.url + "/fs/download?" + query, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            return r.status, {k.lower(): v for k, v in r.headers.items()}, r.read()
    except urllib.error.HTTPError as e:
        return e.code, {k.lower(): v for k, v in (e.headers or {}).items()}, e.read()


@pytest.mark.case("F-14")
def test_large_text_file_is_fetched_whole(me: Node, workspace: str) -> None:
    head = acc_name("big").upper()
    path = "uploads/acc-d2216-big.txt"
    data = (head + "\n" + "acc filler line 0123456789abcdef\n" * 110_000).encode()
    assert len(data) > 2 * MIB, f"准备的文件只有 {len(data)} 字节，验不到超限"
    status, body = _multipart_upload(me, workspace=workspace, path=path, data=data)
    assert status == 200, f"上传应成功: {status} {body!r:.300}"

    # 整读接口超过 2 MiB 直接拒，桌面据此改走整份取回。
    too_big = me.rpc("fs_read", {"workspace": workspace, "path": path})
    assert not too_big.ok and too_big.code == "fs_too_large", f"fs_read 超限应报 fs_too_large: {too_big.status} {too_big.body!r:.300}"

    status, _, got = _download(me, workspace, path)
    assert status == 200, f"整份取回应成功: {status} {got[:300]!r}"
    assert len(got) == len(data), f"取回的字节数不对：{len(got)} / {len(data)}"
    assert hashlib.sha256(got).hexdigest() == hashlib.sha256(data).hexdigest(), "取回内容和上传的不一致"
    assert got.startswith(head.encode()), "取回内容应以文件开头的标记开始"


@pytest.mark.case("F-15")
def test_video_over_2mib_serves_byte_ranges(me: Node, workspace: str) -> None:
    path = "uploads/acc-d80-video.mp4"
    data = acc_name("video").encode() + os.urandom(3 * MIB)
    assert len(data) > 2 * MIB, f"准备的视频只有 {len(data)} 字节，验不到超限"
    status, body = _multipart_upload(me, workspace=workspace, path=path, data=data)
    assert status == 200, f"上传应成功: {status} {body!r:.300}"

    start, end = 0, 1023
    status, headers, got = _download(me, workspace, path, f"bytes={start}-{end}")
    assert status == 206, f"带 Range 的取回应回 206：{status}"
    assert got == data[start:end + 1], "首段字节不对"
    assert headers.get("content-range") == f"bytes {start}-{end}/{len(data)}", headers

    start = 2 * MIB + 100
    end = start + 999
    status, headers, got = _download(me, workspace, path, f"bytes={start}-{end}")
    assert status == 206, f"中间一段 Range 应回 206：{status}"
    assert got == data[start:end + 1], "中间一段字节不对"
    assert headers.get("content-range") == f"bytes {start}-{end}/{len(data)}", headers
