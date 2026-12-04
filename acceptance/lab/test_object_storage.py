"""对象存储：B-01、B-02、B-04。

附件和客户端安装包的内容存在对象存储里，这里只经控制面对外接口验证「传进去、取出来」逐字节一致：
大文件要跨过分段上传的边界，文件名含中文要还原，Range 和 ETag 协商要对。
"""

from __future__ import annotations

import hashlib
import secrets
import urllib.parse

import pytest

from lab import CP_URL, Node, http
from test_admin import _header
from test_team_spaces import new_space

MIB = 1024 * 1024


@pytest.mark.case("B-01")
def test_large_attachment_roundtrip_and_removed_with_space(me: Node) -> None:
    content = secrets.token_bytes(20 * MIB)
    filename = "acc 验收 附件.bin"
    with new_space(me) as space:
        sid = space["id"]
        uploaded = http(
            "POST", f"{CP_URL}/team/v1/spaces/{sid}/blobs", data=content, token=me.token, timeout=300,
            headers={"X-Filename": urllib.parse.quote(filename), "Content-Type": "application/octet-stream"},
        )
        assert uploaded.ok, f"{uploaded.status} {uploaded.body!r:.300}"
        blob = uploaded.result
        assert blob["size_bytes"] == len(content) and blob["sha256"] == hashlib.sha256(content).hexdigest()

        got = http("GET", f"{CP_URL}/team/v1/blobs/{blob['id']}", token=me.token, timeout=300)
        assert got.status == 200 and got.body == content
        assert _header(got, "Content-Length") == str(len(content))
        disposition = _header(got, "Content-Disposition")
        assert urllib.parse.unquote(disposition.split("filename*=utf-8''", 1)[1]) == filename, disposition
        blob_id = blob["id"]
    gone = http("GET", f"{CP_URL}/team/v1/blobs/{blob_id}", token=me.token)
    assert gone.status == 404, f"删除团队空间后附件应打不开: {gone.status} {gone.body!r:.200}"
