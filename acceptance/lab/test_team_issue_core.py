"""Team · 任务描述附件、删附件、任务本身的表情、标题 / 描述 revision 冲突：W-320、W-321。只经控制面 /team/v1 对外接口。"""

from __future__ import annotations

import pytest

from lab import CP_URL, Node, http
from test_team_issues import comment, must, new_issue
from test_team_spaces import new_space, team


def upload(node: Node, sid: str, name: str) -> str:
    r = http("POST", f"{CP_URL}/team/v1/spaces/{sid}/blobs", data=name.encode(), token=node.token,
             headers={"X-Filename": name, "Content-Type": "text/plain"})
    return must(r)["id"]


def attachments(node: Node, issue_id: str) -> list[str]:
    return [a["filename"] for a in must(team("GET", f"/issues/{issue_id}", node))["attachments"]]


@pytest.mark.case("W-320")
def test_description_attachments_delete_permission_and_issue_reactions(me: Node, tmp_account) -> None:
    acct = tmp_account()
    member = acct.login()
    with new_space(me) as space:
        sid = space["id"]
        must(team("POST", f"/spaces/{sid}/members", me, {"user_id": acct.user_id, "role": "member"}))
        issue = new_issue(me, sid, attachment_ids=[upload(me, sid, "acc-a.txt")])
        iid = issue["id"]
        assert attachments(me, iid) == ["acc-a.txt"]
        # 描述加附件是追加
        must(team("PATCH", f"/issues/{iid}", member, {"attachment_ids": [upload(member, sid, "acc-b.txt")]}))
        detail = must(team("GET", f"/issues/{iid}", me))
        by_name = {a["filename"]: a for a in detail["attachments"]}
        assert sorted(by_name) == ["acc-a.txt", "acc-b.txt"]
        # 照 Multica：上传者本人或 owner / admin 能删，member 删不了别人的
        assert team("DELETE", f"/attachments/{by_name['acc-a.txt']['id']}", member).status == 403
        must(team("DELETE", f"/attachments/{by_name['acc-b.txt']['id']}", member))
        assert attachments(me, iid) == ["acc-a.txt"]
        with_file = comment(member, iid, content="acc see file", attachment_ids=[upload(member, sid, "acc-c.txt")])
        must(team("DELETE", f"/attachments/{with_file['attachments'][0]['id']}", me))
        got = next(c for c in must(team("GET", f"/issues/{iid}/comments", me)) if c["id"] == with_file["id"])
        assert got["attachments"] == []
        assert attachments(me, iid) == ["acc-a.txt"], "删评论附件动到了描述附件"

        # 任务本身的表情：同一人同一表情只记一个，取消只取消自己的
        for _ in range(2):
            must(team("POST", f"/issues/{iid}/reactions", member, {"emoji": "👍"}))
        must(team("POST", f"/issues/{iid}/reactions", me, {"emoji": "👍"}))
        reactions = must(team("GET", f"/issues/{iid}", me))["reactions"]
        assert sorted(r["actor_id"] for r in reactions if r["emoji"] == "👍") == sorted([acct.user_id, detail["creator_id"]])
        must(team("DELETE", f"/issues/{iid}/reactions", member, {"emoji": "👍"}))
        reactions = must(team("GET", f"/issues/{iid}", me))["reactions"]
        assert [(r["actor_id"], r["emoji"]) for r in reactions] == [(detail["creator_id"], "👍")]
