"""Team · 编辑器粘贴细节（第五轮）· 从正文嵌入的附件：W-820 ~ W-822。

粘贴 / 拖进描述、评论、新建任务正文的图片和文件，客户端用 `inline_attachment_ids` 挂成附件，
服务端把这些附件标成 `embedded`；附件记录跟正文脱钩，正文里把图删了记录和文件都还在（撤销能把图恢复出来）。
"""

from __future__ import annotations

import pytest

from lab import CP_URL, Node, http
from test_team_issue_core import upload
from test_team_issues import must, new_issue
from test_team_spaces import new_space, team


def embedded_of(rows: list[dict]) -> dict[str, bool]:
    return {a["filename"]: a["embedded"] for a in rows}


def blob_bytes(me: Node, blob_id: str) -> bytes:
    return http("GET", f"{CP_URL}/team/v1/blobs/{blob_id}", token=me.token).body


@pytest.mark.case("W-820")
def test_description_inline_attachments_are_marked_embedded_and_survive_the_image_being_removed(me: Node) -> None:
    with new_space(me) as sp:
        sid = sp["id"]
        pasted, clip = upload(me, sid, "acc-pasted.png"), upload(me, sid, "acc-clip.txt")
        issue = new_issue(me, sid, description="看图")
        # 粘贴 / 拖入 / 回形针：inline_attachment_ids（嵌入）；attachment_ids：非嵌入（员工传的、旧数据）
        must(team("PATCH", f"/issues/{issue['id']}", me, {"inline_attachment_ids": [pasted]}))
        got = must(team("PATCH", f"/issues/{issue['id']}", me, {"attachment_ids": [clip]}))
        assert embedded_of(got["attachments"]) == {"acc-pasted.png": True, "acc-clip.txt": False}
        # 把图写进正文再删掉：附件记录和文件都还在，仍然是 embedded（客户端据此不列在附件区）
        with_img = f"看图 ![acc-pasted.png](attachment://{pasted})"
        got = must(team("PATCH", f"/issues/{issue['id']}", me, {"description": with_img, "expected_revision": got["revision"]}))
        got = must(team("PATCH", f"/issues/{issue['id']}", me, {"description": "看图", "expected_revision": got["revision"]}))
        assert embedded_of(got["attachments"]) == {"acc-pasted.png": True, "acc-clip.txt": False}
        assert blob_bytes(me, pasted) == b"acc-pasted.png", "删掉正文里的图后文件不该没了"
        # 同一个附件再按非嵌入挂一次，不会变成重复记录
        again = must(team("PATCH", f"/issues/{issue['id']}", me, {"attachment_ids": [pasted]}))
        assert [a["filename"] for a in again["attachments"]].count("acc-pasted.png") == 1


@pytest.mark.case("W-821")
def test_comment_inline_attachments_are_marked_embedded_on_create_and_edit(me: Node) -> None:
    with new_space(me) as sp:
        sid = sp["id"]
        shot, extra, clip = upload(me, sid, "acc-shot.png"), upload(me, sid, "acc-extra.png"), upload(me, sid, "acc-clip.txt")
        issue = new_issue(me, sid)
        c = must(team("POST", f"/issues/{issue['id']}/comments", me, {
            "content": f"截图 ![acc-shot.png](attachment://{shot})",
            "attachment_ids": [clip],
            "inline_attachment_ids": [shot],
        }))
        assert embedded_of(c["attachments"]) == {"acc-shot.png": True, "acc-clip.txt": False}
        # 编辑评论时再粘一张图，同样标成嵌入
        edited = must(team("PATCH", f"/comments/{c['id']}", me, {
            "content": f"截图 ![acc-shot.png](attachment://{shot}) ![acc-extra.png](attachment://{extra})",
            "expected_revision": c["revision"],
            "inline_attachment_ids": [extra],
        }))
        assert embedded_of(edited["attachments"]) == {"acc-shot.png": True, "acc-extra.png": True, "acc-clip.txt": False}
        # 评论里的图删了，附件记录和文件还在
        shrunk = must(team("PATCH", f"/comments/{c['id']}", me, {"content": "截图", "expected_revision": edited["revision"]}))
        assert embedded_of(shrunk["attachments"]) == embedded_of(edited["attachments"])
        assert blob_bytes(me, shot) == b"acc-shot.png"


@pytest.mark.case("W-822")
def test_issue_created_with_inline_attachments_marks_them_embedded(me: Node) -> None:
    with new_space(me) as sp:
        sid = sp["id"]
        pasted, clip = upload(me, sid, "acc-new.png"), upload(me, sid, "acc-new.zip")
        issue = new_issue(me, sid, description=f"![acc-new.png](attachment://{pasted})", inline_attachment_ids=[pasted], attachment_ids=[clip])
        got = must(team("GET", f"/issues/{issue['id']}", me))
        assert embedded_of(got["attachments"]) == {"acc-new.png": True, "acc-new.zip": False}
