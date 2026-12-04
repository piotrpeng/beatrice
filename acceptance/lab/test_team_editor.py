"""Team · 体验对齐 Multica 第四轮 · 描述编辑器：W-740 ~ W-743；第五轮 · 项目描述的引用：W-826。

描述和项目描述存的是 Markdown，编辑器（所见即所得）只是它的另一种样子：这里只经控制面 /team/v1 验存取原样、
附件引用 `attachment://<blob_id>` 和员工读嵌在描述里的文件（[双]：Claude、Codex 各跑）。
"""

from __future__ import annotations

import pytest

from lab import CP_URL, Cp, Node, acc_name, http
from test_team_issue_core import upload
from test_team_issues import must, new_issue
from test_team_projects import must as project_must
from test_team_projects import space  # noqa: F401  fixture
from test_team_spaces import new_space, team
from test_team_tools import ENGINES, by_employee, new_issue as tools_issue, team_space, wait_run

RICH = (
    "# 标题\n\n"
    "**粗体** *斜体* ~~删除~~ [链接](https://example.com)\n\n"
    "> 引用\n\n"
    "- [ ] 待办一\n"
    "- [x] 待办二\n\n"
    "```\ngit fetch\n```\n\n"
    "| 列 A | 列 B |\n| --- | --- |\n| 1 | 2 |"
)


def description(node: Node, issue_id: str) -> str:
    return must(team("GET", f"/issues/{issue_id}", node))["description"]


@pytest.mark.case("W-740")
def test_rich_markdown_description_roundtrips_and_task_checkbox_toggles(me: Node) -> None:
    with new_space(me) as sp:
        issue = new_issue(me, sp["id"], description=RICH)
        assert description(me, issue["id"]) == RICH, "描述 Markdown 存下来变了样"
        # 勾描述里的第一个待办：编辑器把 `[ ]` 改成 `[x]` 整段存回，其余一字不动
        ticked = RICH.replace("- [ ] 待办一", "- [x] 待办一")
        got = must(team("PATCH", f"/issues/{issue['id']}", me, {"description": ticked, "expected_revision": issue["revision"]}))
        assert got["description"] == ticked and got["revision"] == issue["revision"] + 1
        assert description(me, issue["id"]) == ticked


@pytest.mark.case("W-741")
def test_embedded_image_and_file_links_point_at_the_issue_attachments(me: Node) -> None:
    with new_space(me) as sp:
        sid = sp["id"]
        img, doc = upload(me, sid, "acc-shot.png"), upload(me, sid, "acc-note.txt")
        issue = new_issue(me, sid, attachment_ids=[img, doc])
        blobs = {a["filename"]: a["blob_id"] for a in must(team("GET", f"/issues/{issue['id']}", me))["attachments"]}
        assert sorted(blobs) == ["acc-note.txt", "acc-shot.png"]
        # 编辑器把图片贴进正文、文件放成一段文件卡片：存的就是这两种引用
        text = f"看图 ![acc-shot.png](attachment://{blobs['acc-shot.png']})\n\n[acc-note.txt](attachment://{blobs['acc-note.txt']})"
        must(team("PATCH", f"/issues/{issue['id']}", me, {"description": text, "expected_revision": issue["revision"]}))
        got = must(team("GET", f"/issues/{issue['id']}", me))
        assert got["description"] == text
        assert {a["blob_id"] for a in got["attachments"]} == set(blobs.values()), "存描述动了附件"


@pytest.mark.case("W-742")
@pytest.mark.weekly
@pytest.mark.slow(600)
@pytest.mark.parametrize("engine", ENGINES)
def test_employee_reads_the_file_embedded_in_the_description(cp: Cp, me: Node, engine: str) -> None:
    secret = acc_name("w742")
    with team_space(cp, me, engine) as (sid, emp):
        r = http("POST", f"{CP_URL}/team/v1/spaces/{sid}/blobs", data=secret.encode(), token=me.token,
                 headers={"X-Filename": "acc-secret.txt", "Content-Type": "text/plain"})
        blob = must(r)["id"]
        issue = tools_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], attachment_ids=[blob], description=(
            f"[acc-secret.txt](attachment://{blob})\n\n"
            "Download the file linked above with the kwork_team attachment_download tool, "
            "then post a comment on this issue that contains the file's exact text. Do nothing else."))
        run = wait_run(me, issue["id"])
        assert run["status"] == "completed", f"运行没成功: {run!r:.400}"
        assert any(secret in c["content"] for c in by_employee(me, issue["id"], emp)), \
            f"员工没把描述里文件的内容发出来: {by_employee(me, issue['id'], emp)!r:.600}"


@pytest.mark.case("W-743")
def test_project_description_roundtrips_markdown_and_clears(me: Node, space: str) -> None:  # noqa: F811
    text = "## 目标\n\n- [ ] 一\n- [x] 二\n\n**约定**：`bun run`"
    pid = project_must(me, "POST", f"/spaces/{space}/projects", {"title": acc_name("proj"), "description": text})["id"]
    assert project_must(me, "GET", f"/projects/{pid}")["description"] == text
    project_must(me, "PATCH", f"/projects/{pid}", {"description": text + "\n\n补一段"})
    assert project_must(me, "GET", f"/projects/{pid}")["description"] == text + "\n\n补一段"
    project_must(me, "PATCH", f"/projects/{pid}", {"description": ""})
    assert not project_must(me, "GET", f"/projects/{pid}")["description"], "清空项目描述没生效"


@pytest.mark.case("W-826")
def test_project_description_keeps_attachment_and_mention_refs_and_files_stay_readable(me: Node, space: str) -> None:  # noqa: F811
    blob = upload(me, space, "acc-spec.txt")
    other = new_issue(me, space)
    text = f"看图 ![acc-spec.txt](attachment://{blob})\n\n[acc-spec.txt](attachment://{blob})\n\n依赖 [{other['identifier']}](mention://issue/{other['id']})"
    pid = project_must(me, "POST", f"/spaces/{space}/projects", {"title": acc_name("proj"), "description": text})["id"]
    assert project_must(me, "GET", f"/projects/{pid}")["description"] == text, "附件引用和任务提及存下来变了样"
    r = http("GET", f"{CP_URL}/team/v1/blobs/{blob}", token=me.token)
    assert r.status == 200, f"项目描述里引用的文件取不到: {r.status}"
    project_must(me, "PATCH", f"/projects/{pid}", {"description": text + "\n\n补一段"})
    assert project_must(me, "GET", f"/projects/{pid}")["description"] == text + "\n\n补一段"
