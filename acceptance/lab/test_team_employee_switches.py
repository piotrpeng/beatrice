"""Team · 数字员工设置里的工具开关：W-1083 ~ W-1088、W-1159。

W-1083 所有者能改、普通成员改不了、复制带上开关；W-1084 文档开关关着时数字员工挂不上 docx（[双]，假模型脚本调 make_docx）；
W-1085 / W-1087 / W-1088 SSH 开关关着的员工派不进 SVN 项目的任务（工作副本在远程机上），打开后能派；
W-1159 只挂 SSH 机器的项目照常派。
"""

from __future__ import annotations

import pytest

from lab import ASSIGNED_ISSUE, HAND_IN, TEAM_FAKE_PRELUDE, Cp, Node, acc_name, fake
from test_team_employee_tools import adopt
from test_team_employees import add_member, new_employee, space_with_employees, team
from test_team_tools import ENGINES, must, new_issue, runs, wait_run


@pytest.mark.case("W-1083")
def test_tool_switches_owner_edits_member_is_refused_and_copy_keeps_them(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    member = acct.login()
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, acct.user_id)
        emp = new_employee(me, sid, made, access="space")
        assert (emp["ssh_enabled"], emp["docs_enabled"]) == (True, True)
        url = f"/employees/{emp['id']}"
        refused = team("PATCH", url, member, {"ssh_enabled": False})
        assert refused.status == 403, refused.body
        got = must(team("PATCH", url, me, {"ssh_enabled": False, "docs_enabled": False}), "所有者关开关")
        assert (got["ssh_enabled"], got["docs_enabled"]) == (False, False)
        copy = must(team("POST", f"{url}/copy", me, {}), "复制员工")
        adopt(me, sid, made)
        assert (copy["ssh_enabled"], copy["docs_enabled"]) == (False, False)


@pytest.mark.case("W-1084")
@pytest.mark.parametrize("engine", ENGINES)
def test_docs_switch_off_means_no_docx_is_attached(cp: Cp, me: Node, engine: str) -> None:
    fname = f"{acc_name('w1084')}.docx"
    # 脚本调 make_docx 写 docx，再把它挂到本任务；开关关着时工具不挂载，脚本里这一步找不到工具，文件就没生成
    description = fake(
        {"tool": "make_docx", "input": {"markdown": "acc", "outPath": f"documents/{fname}", "title": fname}},
        {"tool": "attachment_upload", "input": {"path": f"documents/{fname}", "issue_id": ASSIGNED_ISSUE}},
        HAND_IN, {"text": "done"})
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, engine=engine, access="space", docs_enabled=False,
                           instructions=TEAM_FAKE_PRELUDE)
        off = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], description=description)
        assert wait_run(me, off["id"])["status"] == "completed"
        attached = {a["filename"] for a in must(team("GET", f"/issues/{off['id']}", me), "读任务")["attachments"]}
        assert fname not in attached, "文档工具开关关着，却挂上了 docx"

        must(team("PATCH", f"/employees/{emp['id']}", me, {"docs_enabled": True}), "打开文档开关")
        on = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], description=description)
        assert wait_run(me, on["id"])["status"] == "completed"
        attached = {a["filename"] for a in must(team("GET", f"/issues/{on['id']}", me), "读任务")["attachments"]}
        assert fname in attached, "文档工具打开后仍没挂上 docx"


@pytest.mark.case("W-1085")
def test_ssh_switch_off_blocks_an_svn_project_until_it_is_on(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space", ssh_enabled=False, instructions=TEAM_FAKE_PRELUDE)
        project = _svn_project(me, sid)
        blocked = new_issue(me, sid, project_id=project, assignee_type="employee", assignee_id=emp["id"])
        assert runs(me, blocked["id"]) == [], "SSH 开关关着，SVN 项目的派单却起了运行"

        must(team("PATCH", f"/employees/{emp['id']}", me, {"ssh_enabled": True}), "打开 SSH 开关")
        later = new_issue(me, sid, project_id=project, assignee_type="employee", assignee_id=emp["id"],
                          description=fake({"text": "OK"}))
        assert wait_run(me, later["id"])["status"] in ("completed", "failed")
        assert runs(me, later["id"]), "SSH 开关打开后派单仍没起运行"


def _svn_project(me: Node, sid: str) -> str:
    project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj")}), "建项目")["id"]
    must(team("POST", f"/projects/{project}/resources", me,
              {"kind": "svn", "ref": {"host_id": "acc-host", "url": "svn://acc.invalid/repo/trunk"}}), "挂 SVN 资源")
    return project


@pytest.mark.case("W-1087")
def test_ssh_switch_off_refuses_a_chat_message_on_an_svn_project(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space", ssh_enabled=False)
        chat = must(team("POST", f"/spaces/{sid}/chats", me,
                         {"employee_id": emp["id"], "project_id": _svn_project(me, sid)}), "建对话")
        refused = team("POST", f"/chats/{chat['id']}/messages", me, {"content": "ping", "locale": "zh-CN"})
        assert refused.status == 409 and refused.body.get("code") == "ssh_disabled", refused.body
        must(team("PATCH", f"/employees/{emp['id']}", me, {"ssh_enabled": True}), "打开 SSH 开关")
        must(team("POST", f"/chats/{chat['id']}/messages", me, {"content": "ping", "locale": "zh-CN"}), "发消息")


@pytest.mark.case("W-1088")
def test_blocked_assignment_leaves_a_timeline_entry(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space", ssh_enabled=False)
        issue = new_issue(me, sid, project_id=_svn_project(me, sid), assignee_type="employee", assignee_id=emp["id"])
        assert runs(me, issue["id"]) == [], "SSH 开关关着，派单却起了运行"
        entries = must(team("GET", f"/issues/{issue['id']}/timeline", me), "读时间线")["entries"]
        blocked = [e for e in entries if e["type"] == "activity" and e["action"] == "run_blocked"]
        assert len(blocked) == 1 and blocked[0]["details"] == {"employee_id": emp["id"], "reason": "ssh_disabled"}, blocked


@pytest.mark.case("W-1159")
def test_ssh_switch_off_still_takes_a_project_that_only_has_an_ssh_machine(cp: Cp, me: Node) -> None:
    from test_team_employees import TARGET_HOST, TARGET_PASSWORD, TARGET_USER

    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space", ssh_enabled=False, instructions=TEAM_FAKE_PRELUDE)
        project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj")}), "建项目")["id"]
        must(team("POST", f"/projects/{project}/resources", me,
                  {"kind": "ssh", "ref": {"host": TARGET_HOST, "port": 22, "user": TARGET_USER, "auth": "password"},
                   "secret": TARGET_PASSWORD}), "挂 SSH 机器")
        issue = new_issue(me, sid, project_id=project, assignee_type="employee", assignee_id=emp["id"],
                          description=fake({"text": "OK"}))
        assert wait_run(me, issue["id"])["status"] in ("completed", "failed")
        assert runs(me, issue["id"]), "只挂 SSH 机器的项目，SSH 开关关着却没起运行"
        entries = must(team("GET", f"/issues/{issue['id']}/timeline", me), "读时间线")["entries"]
        assert not [e for e in entries if e["type"] == "activity" and e["action"] == "run_blocked"]
