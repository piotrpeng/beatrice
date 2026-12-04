"""Team · 员工正文里的本地图：W-1012（对话）、W-1013（任务评论）、W-1014（对话里内联过的图不再挂卡片）、W-1015（任务描述）（[双]：Claude、Codex 各跑）。

员工把图写进自己的工作区，正文里写本地路径：对话回复由节点收尾时换成团队附件，任务评论由员工的 MCP 工具发出时换成附件；
换成功的图团队里能取到，取不到路径的原样留着。只经控制面 /team/v1 建团队空间、数字员工、对话、任务，等数字员工在节点上真跑完再读回结果。
"""

from __future__ import annotations

import re

import pytest

from lab import ASSIGNED_ISSUE, Cp, Node, acc_name, fake
from test_team_chat import new_chat, send, wait_reply
from test_team_tools import ENGINES, by_employee, comments, must, new_issue, team, team_space, wait_run

IMAGE_REF = re.compile(r"!\[猫\]\(attachment://([0-9A-Za-z_-]+)\)")


def blob_size(node: Node, blob_id: str) -> int:
    """团队里能按 blob id 取到这张图，返回字节数。"""
    got = team("GET", f"/blobs/{blob_id}", node)
    assert got.status == 200, f"{got.status} {got.body!r:.200}"
    return int({k.lower(): v for k, v in got.headers.items()}["content-length"])


@pytest.mark.case("W-1012")
@pytest.mark.parametrize("engine", ENGINES)
def test_chat_reply_local_image_becomes_attachment(cp: Cp, me: Node, engine: str) -> None:
    code = acc_name("w1010")
    with team_space(cp, me, engine) as (sid, emp):
        cid = new_chat(me, sid, emp)["id"]
        send(me, cid, fake({"bash": f"mkdir -p out && printf '%s' {code} > out/cat.png"},
                           {"text": "![猫](out/cat.png)"}))
        reply = wait_reply(me, cid, 1)
        assert not reply["failure_reason"], reply
        match = IMAGE_REF.search(reply["content"])
        assert match, f"回复里的本地图没有换成附件引用: {reply['content']!r:.300}"
        assert blob_size(me, match.group(1)) == len(code.encode()), "附件的字节和工作区里的文件不一致"


@pytest.mark.case("W-1013")
@pytest.mark.parametrize("engine", ENGINES)
def test_comment_local_image_becomes_attachment_and_missing_path_stays(cp: Cp, me: Node, engine: str) -> None:
    code = acc_name("w1011")
    with team_space(cp, me, engine) as (sid, emp):
        issue = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], description=fake(
            {"bash": f"mkdir -p out && printf '%s' {code} > out/cat.png"},
            {"tool": "issue_comment_add", "input": {"issue_id": ASSIGNED_ISSUE,
                                                    "content": "![猫](out/cat.png)\n![缺](out/none.png)"}},
            {"text": "done"}))
        run = wait_run(me, issue["id"])
        assert run["status"] == "completed", f"运行没成功: {run!r:.400}"
        mine = [c for c in by_employee(me, issue["id"], emp) if "![猫]" in c["content"]]
        assert mine, f"任务下没有它发的带图评论: {comments(me, issue['id'])!r:.600}"
        content = mine[0]["content"]
        match = IMAGE_REF.search(content)
        assert match, f"评论里的本地图没有换成附件引用: {content!r:.300}"
        assert blob_size(me, match.group(1)) == len(code.encode()), "附件的字节和工作区里的文件不一致"
        assert "![缺](out/none.png)" in content, "取不到的路径应原样留着，不能被改写成别的东西"


@pytest.mark.case("W-1014")
@pytest.mark.parametrize("engine", ENGINES)
def test_inline_reply_image_is_not_repeated_as_card(cp: Cp, me: Node, engine: str) -> None:
    code = acc_name("w1014")
    with team_space(cp, me, engine) as (sid, emp):
        cid = new_chat(me, sid, emp)["id"]
        send(me, cid, fake({"bash": f"mkdir -p out && printf '%s' {code} > out/cat.png && printf hi > notes.txt"},
                           {"tool": "attachment_upload", "input": {"path": "notes.txt"}},
                           {"text": "![猫](out/cat.png)"}))
        reply = wait_reply(me, cid, 1)
        assert not reply["failure_reason"], reply
        match = IMAGE_REF.search(reply["content"])
        assert match, f"回复里的本地图没有换成附件引用: {reply['content']!r:.300}"
        names = [a["filename"] for a in reply["attachments"]]
        assert names == ["notes.txt"], f"正文里已经内联的图又作为卡片挂了一次: {names}"


@pytest.mark.case("W-1015")
@pytest.mark.parametrize("engine", ENGINES)
def test_task_description_local_image_becomes_attachment(cp: Cp, me: Node, engine: str) -> None:
    code = acc_name("w1015")
    with team_space(cp, me, engine) as (sid, emp):
        issue = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], description=fake(
            {"bash": f"mkdir -p out && printf '%s' {code} > out/cat.png"},
            {"tool": "issue_create", "input": {"title": "acc-child", "status": "backlog", "parent": ASSIGNED_ISSUE,
                                               "description": "![猫](out/cat.png)"}},
            {"text": "done"}))
        run = wait_run(me, issue["id"])
        assert run["status"] == "completed", f"运行没成功: {run!r:.400}"
        kids = must(team("GET", f"/issues/{issue['id']}/children", me), "列子任务")["issues"]
        child = [k for k in kids if k["title"] == "acc-child"]
        assert child, f"没有建出子任务: {kids!r:.400}"
        description = must(team("GET", f"/issues/{child[0]['id']}", me), "读子任务")["description"]
        match = IMAGE_REF.search(description)
        assert match, f"子任务描述里的本地图没有换成附件引用: {description!r:.300}"
        assert blob_size(me, match.group(1)) == len(code.encode()), "附件的字节和工作区里的文件不一致"
