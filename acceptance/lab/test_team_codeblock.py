"""Team · 体验对齐 Multica 第五轮 · 编辑器代码块与公式：W-844 ~ W-845。

带语言的代码块（含 mermaid / html）和 `$..$` / `$$..$$` 公式在编辑器里是所见即所得，存下来仍是 Markdown 原文：
这里只经控制面 /team/v1 验这些写法存取一字不差（任务描述、项目描述、评论）。
"""

from __future__ import annotations

import pytest

from lab import Node, acc_name
from test_team_issues import comment, comments, must, new_issue
from test_team_projects import must as project_must
from test_team_projects import space  # noqa: F401  fixture
from test_team_spaces import new_space, team

FANCY = (
    "```python\ndef f(x):\n    return x * 2\n```\n\n"
    "```mermaid\ngraph TD\n  A[开始] --> B[结束]\n```\n\n"
    '```html title="acc 图表"\n<p id="x">hi</p>\n<script>document.title = "t"</script>\n```\n\n'
    "行内 $a^2+b^2=c^2$ 公式，价格 $5 和 $10 不是公式\n\n"
    "$$\n\\frac{a}{b}\n$$\n\n"
    "$$x+y$$"
)


@pytest.mark.case("W-844")
def test_code_languages_and_math_roundtrip_in_issue_description_and_comment(me: Node) -> None:
    with new_space(me) as sp:
        issue = new_issue(me, sp["id"], description=FANCY)
        got = must(team("GET", f"/issues/{issue['id']}", me))
        assert got["description"] == FANCY, "带语言的代码块或公式存下来变了样"
        # 改一处（编辑器把整段存回）：别的块一字不动
        edited = FANCY.replace("x * 2", "x * 3").replace("\\frac{a}{b}", "\\frac{c}{d}")
        patched = must(team("PATCH", f"/issues/{issue['id']}", me, {"description": edited, "expected_revision": got["revision"]}))
        assert patched["description"] == edited
        c = comment(me, issue["id"], content=FANCY)
        assert comments(me, issue["id"])[c["id"]]["content"] == FANCY, "评论里的代码块或公式变了样"


@pytest.mark.case("W-845")
def test_project_description_keeps_math_and_fences(me: Node, space: str) -> None:  # noqa: F811
    text = "## 公式\n\n$E = mc^2$\n\n$$\n\\sum_{i=1}^{n} i\n$$\n\n```mermaid\ngraph LR\n  A --> B\n```"
    pid = project_must(me, "POST", f"/spaces/{space}/projects", {"title": acc_name("proj"), "description": text})["id"]
    assert project_must(me, "GET", f"/projects/{pid}")["description"] == text
