"""Team · 体验对齐 Multica 第五轮 · 选中文字建子任务与 ==高亮==：W-832 ~ W-834。

编辑器的这两件事落到服务端都是普通的存取：建子任务是一次带 parent_id 的建任务，高亮是正文里的 `==文字==`。
只经控制面 /team/v1 对外接口。
"""

from __future__ import annotations

import pytest

from lab import Node, acc_name
from test_team_issues import must, new_issue
from test_team_spaces import new_space, team


def description(node: Node, issue_id: str) -> str:
    return must(team("GET", f"/issues/{issue_id}", node))["description"]


@pytest.mark.case("W-832")
def test_sub_issue_from_selected_text_hangs_under_parent_and_inherits_project(me: Node) -> None:
    """编辑器「用选中内容创建子任务」就是这一次 POST：标题 = 选区折叠空白后的前 200 字，parent_id = 当前任务。"""
    with new_space(me) as sp:
        sid = sp["id"]
        proj = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj")}))["id"]
        parent = new_issue(me, sid, project_id=proj, description="acc 选中这一句建子任务")
        title = "acc " + "长" * 196  # 200 字
        child = must(team("POST", f"/spaces/{sid}/issues", me, {"title": title, "parent_id": parent["id"]}))
        assert child["parent_id"] == parent["id"] and child["title"] == title
        assert child["project_id"] == proj, "子任务没继承父任务的项目"
        kids = must(team("GET", f"/spaces/{sid}/issues?parent_id={parent['id']}", me))["issues"]
        assert [k["id"] for k in kids] == [child["id"]]
        # 编辑器把选区换成任务提及后存回描述
        mention = f"[{child['identifier']}](mention://issue/{child['id']})"
        text = f"acc {mention} 建子任务"
        got = must(team("PATCH", f"/issues/{parent['id']}", me, {"description": text, "expected_revision": parent["revision"]}))
        assert got["description"] == text and description(me, parent["id"]) == text


@pytest.mark.case("W-833")
def test_sub_issue_with_missing_parent_is_rejected_and_nothing_is_created(me: Node) -> None:
    """建子任务失败（编辑器弹提示、原文不动）：父任务不存在时服务端 400，不留下任务。"""
    with new_space(me) as sp, new_space(me) as other:
        foreign = new_issue(me, other["id"])
        before = must(team("GET", f"/spaces/{sp['id']}/issues", me))["total"]
        for parent_id in ("tiss_acc_missing", foreign["id"]):
            r = team("POST", f"/spaces/{sp['id']}/issues", me, {"title": "acc 子任务", "parent_id": parent_id})
            assert r.status == 400, f"{parent_id}: {r.status} {r.body!r:.300}"
        assert must(team("GET", f"/spaces/{sp['id']}/issues", me))["total"] == before


@pytest.mark.case("W-834")
def test_highlight_markdown_in_description_and_comment_is_stored_verbatim(me: Node) -> None:
    """`==高亮==` 就是存下来的 Markdown；字面的 `\\=\\=` 和代码里的 `==` 一字不动。"""
    md = "前 ==高亮== 后 ==**粗**==\n\n字面 \\=\\= 与 `a==b`\n\n```\n==块==\n```"
    with new_space(me) as sp:
        issue = new_issue(me, sp["id"], description=md)
        assert description(me, issue["id"]) == md
        c = must(team("POST", f"/issues/{issue['id']}/comments", me, {"content": md}))
        assert c["content"] == md
