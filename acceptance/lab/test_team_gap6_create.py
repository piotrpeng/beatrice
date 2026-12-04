"""Team · 体验对齐 Multica 第六轮 · 新建入口：W-875 ~ W-876。

W-875 新建任务时描述里嵌的非图片文件（文件卡片）同样标成 `embedded`；
W-876 从评论建子任务的来源预览里，嵌入的附件带 `embedded: true`、没嵌入的不带这个键（客户端据此不把嵌入的单列成附件卡片）。
"""

from __future__ import annotations

import pytest

from lab import Node
from test_team_issue_core import upload
from test_team_issues import comment, must, new_issue
from test_team_spaces import new_space, team


@pytest.mark.case("W-875")
def test_issue_created_with_an_embedded_non_image_file_marks_it_embedded(me: Node) -> None:
    with new_space(me) as sp:
        sid = sp["id"]
        note, clip = upload(me, sid, "acc-note.txt"), upload(me, sid, "acc-clip.zip")
        issue = new_issue(me, sid, description=f"见 [acc-note.txt](attachment://{note})", inline_attachment_ids=[note], attachment_ids=[clip])
        got = must(team("GET", f"/issues/{issue['id']}", me))
        assert {a["filename"]: a["embedded"] for a in got["attachments"]} == {"acc-note.txt": True, "acc-clip.zip": False}


@pytest.mark.case("W-876")
def test_source_preview_marks_embedded_attachments_and_leaves_others_unmarked(me: Node) -> None:
    with new_space(me) as sp:
        sid = sp["id"]
        pasted, clip = upload(me, sid, "acc-pasted.png"), upload(me, sid, "acc-clip.txt")
        shot, doc = upload(me, sid, "acc-shot.png"), upload(me, sid, "acc-doc.txt")
        issue = new_issue(me, sid, description=f"![acc-pasted.png](attachment://{pasted})",
                          inline_attachment_ids=[pasted], attachment_ids=[clip])
        c = must(team("POST", f"/issues/{issue['id']}/comments", me, {
            "content": f"![acc-shot.png](attachment://{shot})",
            "inline_attachment_ids": [shot], "attachment_ids": [doc],
        }))
        preview = must(team("GET", f"/comments/{c['id']}/sub-issue-preview", me))

        def marks(rows: list[dict]) -> dict[str, object]:
            return {a["filename"]: a.get("embedded", "无此键") for a in rows}

        assert marks(preview["source_issue"]["attachments"]) == {"acc-pasted.png": True, "acc-clip.txt": "无此键"}
        assert marks(preview["comment_thread"][-1]["attachments"]) == {"acc-shot.png": True, "acc-doc.txt": "无此键"}
        # 没有嵌入附件的来源，快照里的附件和以前一样不带这个键（旧快照的摘要不变）
        plain = new_issue(me, sid, attachment_ids=[upload(me, sid, "acc-plain.txt")])
        pc = comment(me, plain["id"], content="acc 无嵌入")
        pre = must(team("GET", f"/comments/{pc['id']}/sub-issue-preview", me))
        assert marks(pre["source_issue"]["attachments"]) == {"acc-plain.txt": "无此键"}
