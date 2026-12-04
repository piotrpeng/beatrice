"""Team · 数字员工用文档工坊：W-1082。

数字员工在节点上用 kwork_docs 的 make_docx 写出 docx，再用 kwork_team 的 attachment_upload 挂到本任务。
[双]：Claude、Codex 各跑一次。
"""

from __future__ import annotations

import io
import zipfile

import pytest

from lab import ASSIGNED_ISSUE, CP_URL, HAND_IN, TEAM_FAKE_PRELUDE, Cp, Node, acc_name, fake, http
from test_team_employees import new_employee, space_with_employees
from test_team_tools import ENGINES, must, new_issue, team, wait_run


@pytest.mark.case("W-1082")
@pytest.mark.parametrize("engine", ENGINES)
def test_employee_writes_docx_with_kwork_docs_and_attaches_it(cp: Cp, me: Node, engine: str) -> None:
    secret = acc_name("w1082")
    fname = f"{secret}.docx"
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, engine=engine, access="space", instructions=TEAM_FAKE_PRELUDE)
        issue = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], description=fake(
            {"tool": "make_docx", "input": {"markdown": f"{secret}\n\n{secret}", "title": secret,
                                            "outPath": f"documents/{fname}"}},
            {"tool": "attachment_upload", "input": {"path": f"documents/{fname}", "issue_id": ASSIGNED_ISSUE}},
            HAND_IN, {"text": "attached"}))
        run = wait_run(me, issue["id"])
        assert run["status"] == "completed", f"运行没成功: {run!r:.400}"
        got = must(team("GET", f"/issues/{issue['id']}", me), "读任务")
        blobs = {a["filename"]: a["blob_id"] for a in got["attachments"]}
        assert fname in blobs, f"任务上没挂上 {fname}: {sorted(blobs)}"
        data = http("GET", f"{CP_URL}/team/v1/blobs/{blobs[fname]}", token=me.token).body
        assert data[:2] == b"PK", "下载的不是 zip 容器，不是合法的 docx"
        with zipfile.ZipFile(io.BytesIO(data)) as docx:
            assert secret in docx.read("word/document.xml").decode("utf-8"), "docx 正文里没有暗号"
