"""第 7 项补充：员工发评论时，工作目录里的本地图先经 attachment_upload 传成附件，正文里的路径换成 attachment://。"""

from __future__ import annotations

import base64
from pathlib import Path

from test_team_mcp_script import TOKEN, FakeNode, call, payload, run_session


class UploadNode(FakeNode):
    """``attachment_upload`` 回一个固定的 blob id；其余工具照 FakeNode。"""

    def answer(self, path: str, body: dict) -> tuple[int, dict]:
        if body.get("token") == TOKEN and body.get("name") == "attachment_upload":
            return 200, {"result": {"blob_id": "blob-cat", "filename": body["args"]["filename"]}}
        return super().answer(path, body)


def test_comment_local_image_becomes_attachment_reference(tmp_path: Path) -> None:
    node = UploadNode()
    (tmp_path / "out").mkdir()
    (tmp_path / "out" / "cat.png").write_bytes(b"\x89PNG-cat")
    (tmp_path / "notes.txt").write_text("x")
    content = ("看图 ![猫](out/cat.png) 还有 ![外链](https://x.test/a.png) "
               "![缺](out/none.png) ![文本](notes.txt)")
    messages = [
        {"jsonrpc": "2.0", "id": 1, "method": "initialize",
         "params": {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "t"}}},
        {"jsonrpc": "2.0", "method": "notifications/initialized"},
        call(2, "issue_comment_add", {"issue_id": "S-1", "content": content}),
    ]
    out, _, _ = run_session(messages, {"KWORK_TEAM_URL": node.url, "KWORK_TEAM_TOKEN": TOKEN}, tmp_path)

    sent = payload(out[2])["args"]
    assert sent["issue_id"] == "S-1"
    assert sent["content"] == ("看图 ![猫](attachment://blob-cat) 还有 ![外链](https://x.test/a.png) "
                               "![缺](out/none.png) ![文本](notes.txt)")
    uploads = [body for path, body in node.requests if body.get("name") == "attachment_upload"]
    assert len(uploads) == 1
    assert uploads[0]["args"]["filename"] == "cat.png"
    assert uploads[0]["args"]["content_type"] == "image/png"
    assert base64.b64decode(uploads[0]["args"]["content_base64"]) == b"\x89PNG-cat"


def test_task_description_local_image_becomes_attachment_reference(tmp_path: Path) -> None:
    node = UploadNode()
    (tmp_path / "out").mkdir()
    (tmp_path / "out" / "cat.png").write_bytes(b"\x89PNG-cat")
    messages = [
        {"jsonrpc": "2.0", "id": 1, "method": "initialize",
         "params": {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "t"}}},
        {"jsonrpc": "2.0", "method": "notifications/initialized"},
        call(2, "issue_create", {"title": "截图", "description": "现象见 ![猫](out/cat.png)，原因待查"}),
        call(3, "issue_update", {"issue_id": "S-1", "description": "又见 ![猫](out/cat.png)"}),
    ]
    out, _, _ = run_session(messages, {"KWORK_TEAM_URL": node.url, "KWORK_TEAM_TOKEN": TOKEN}, tmp_path)

    assert payload(out[2])["args"]["description"] == "现象见 ![猫](attachment://blob-cat)，原因待查"
    assert payload(out[3])["args"]["description"] == "又见 ![猫](attachment://blob-cat)"
    assert len([b for _, b in node.requests if b.get("name") == "attachment_upload"]) == 2
