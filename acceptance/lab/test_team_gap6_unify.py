"""Team · 体验对齐 Multica 第六轮 · 文档类入口统一：W-900 ~ W-901。

评论框、回复框、编辑评论、任务描述的粘贴 / 拖入 / 回形针，客户端一律走 `inline_attachment_ids`，文件嵌在正文里；
`attachment_ids` 只剩员工用工具传的、旧数据这类非嵌入附件，两种附件能出现在同一条里，互不改写对方的 `embedded`。
"""

from __future__ import annotations

import pytest

from lab import Node
from test_team_embedded import embedded_of
from test_team_issue_core import upload
from test_team_issues import comment, must, new_issue
from test_team_spaces import new_space, team


@pytest.mark.case("W-900")
def test_reply_and_its_edit_take_non_image_files_as_embedded(me: Node) -> None:
    with new_space(me) as sp:
        sid = sp["id"]
        doc, extra = upload(me, sid, "acc-reply.zip"), upload(me, sid, "acc-reply-2.txt")
        issue = new_issue(me, sid)
        root = comment(me, issue["id"], content="/note acc-首条")
        reply = comment(me, issue["id"], content=f"[acc-reply.zip](attachment://{doc})", parent_id=root["id"], inline_attachment_ids=[doc])
        assert reply["parent_id"] == root["id"]
        assert embedded_of(reply["attachments"]) == {"acc-reply.zip": True}, "回复里嵌入的非图片文件没标成嵌入"
        # 编辑回复时再嵌一个文件：两个都是嵌入，原来的不被改掉
        edited = must(team("PATCH", f"/comments/{reply['id']}", me, {
            "content": f"[acc-reply.zip](attachment://{doc}) [acc-reply-2.txt](attachment://{extra})",
            "expected_revision": reply["revision"],
            "inline_attachment_ids": [extra],
        }))
        assert embedded_of(edited["attachments"]) == {"acc-reply.zip": True, "acc-reply-2.txt": True}


@pytest.mark.case("W-901")
def test_issue_keeps_legacy_attachment_non_embedded_when_a_file_is_embedded_later(me: Node) -> None:
    with new_space(me) as sp:
        sid = sp["id"]
        legacy, doc = upload(me, sid, "acc-legacy.txt"), upload(me, sid, "acc-doc.zip")
        issue = new_issue(me, sid, description="AB", attachment_ids=[legacy])
        assert embedded_of(issue["attachments"]) == {"acc-legacy.txt": False}
        got = must(team("PATCH", f"/issues/{issue['id']}", me, {
            "description": f"A[acc-doc.zip](attachment://{doc})B",
            "expected_revision": issue["revision"],
            "inline_attachment_ids": [doc],
        }))
        assert embedded_of(got["attachments"]) == {"acc-legacy.txt": False, "acc-doc.zip": True}, "嵌入一个文件改动了旧附件的嵌入标记"
        # 同一个 id 再按嵌入提交一次，不产生重复记录
        again = must(team("PATCH", f"/issues/{issue['id']}", me, {"inline_attachment_ids": [doc]}))
        assert sorted(a["filename"] for a in again["attachments"]) == ["acc-doc.zip", "acc-legacy.txt"]
