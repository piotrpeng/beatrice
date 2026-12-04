"""W-1184：私有项目的成员权限和数字员工两重身份。"""

import json
import time

import pytest
from websockets.exceptions import ConnectionClosed

from lab import ASSIGNED_ISSUE, CP_URL, Cp, Node, acc_name, fake, http
from test_isolation import _open_term
from test_team_employee_workspace import open_workspace, refused, ticket
from test_team_tools import ENGINES, by_employee, must, new_issue, team, team_space, wait_run


@pytest.mark.case("W-1184")
@pytest.mark.parametrize("engine", ENGINES)
def test_private_project_visibility_for_runs_and_tools(cp: Cp, me: Node, tmp_account, engine: str) -> None:
    with team_space(cp, me, engine, fake=True) as (sid, employee):
        account = tmp_account()
        member = account.login()
        must(team("POST", f"/spaces/{sid}/members", me, {"user_id": account.user_id, "role": "admin"}), "添加空间成员")
        project = must(team("POST", f"/spaces/{sid}/projects", me, {
            "title": acc_name("private"), "visibility": "private",
        }), "新建私有项目")
        project_path = f"/projects/{project['id']}"
        resource = must(team("POST", project_path + "/resources", me, {
            "kind": "awb", "ref": {"source": "shared"},
        }), "添加私有共享文件夹")
        assert team("GET", project_path, member).status == 404
        assert team("GET", f"/project-resources/{resource['id']}/files", member).status == 404
        blob = must(http("POST", f"{CP_URL}/team/v1/spaces/{sid}/blobs", token=me.token, data=b"acc-private",
                         headers={"X-Filename": "acc-private.txt", "Content-Type": "text/plain"}), "上传项目附件")
        private = new_issue(me, sid, project_id=project["id"], status="backlog", attachment_ids=[blob["id"]])
        blob_url = f"{CP_URL}/team/v1/blobs/{blob['id']}"
        assert http("GET", blob_url, token=me.token).body == b"acc-private"
        assert team("GET", f"/issues/{private['id']}", member).status == 404
        assert http("GET", blob_url, token=member.token).status == 404

        must(team("POST", project_path + "/members", me, {"user_ids": [account.user_id]}), "添加项目成员")
        assert http("GET", blob_url, token=member.token).body == b"acc-private"
        marker = acc_name("private-tool")
        issue = new_issue(member, sid, project_id=project["id"], assignee_type="employee", assignee_id=employee["id"],
                          description=fake(
                              {"tool": "issue_get", "input": {"issue_id": ASSIGNED_ISSUE}},
                              {"tool": "issue_comment_add", "input": {"issue_id": ASSIGNED_ISSUE, "content": marker}},
                              {"text": "done"}))
        run = wait_run(me, issue["id"])
        assert run["status"] == "completed"
        assert any(marker in comment["content"] for comment in by_employee(me, issue["id"], employee))
        workroom = open_workspace(member, employee, run_id=run["id"])
        room_node = ticket(workroom)
        workspace = workroom["focus"]["workspace"]
        list_files = {"workspace": workspace, "path": ""}
        room_node.must("fs_list", list_files)
        sock, ready = _open_term(room_node, workspace)
        try:
            assert json.loads(ready)["type"] == "ready"
            must(team("DELETE", project_path + "/members/" + account.user_id, me), "移除项目成员")
            assert team("GET", f"/issues/{issue['id']}/runs", member).status == 404
            assert team("GET", f"/project-resources/{resource['id']}/files", member).status == 404
            assert http("GET", blob_url, token=member.token).status == 404
            assert team("POST", f"/employees/{employee['id']}/workspace-access", member,
                        {"run_id": run["id"]}).status == 403
            assert refused(room_node.rpc("fs_list", list_files)), "撤权后工位旧票仍可读目录"
            deadline = time.monotonic() + 8
            with pytest.raises(ConnectionClosed) as closed:
                while time.monotonic() < deadline:
                    sock.recv(timeout=deadline - time.monotonic())
            assert closed.value.rcvd and closed.value.rcvd.code == 4403
        finally:
            sock.close()
        rejected = team("POST", f"/spaces/{sid}/issues", member, {"title": acc_name("blocked"), "project_id": project["id"],
                         "assignee_type": "employee", "assignee_id": employee["id"]})
        assert rejected.status in (400, 404), rejected.body

        # 将员工转交给名单外的人。即使任务发起人有权限，员工仍然不能被安排到私有项目。
        must(team("POST", f"/employees/{employee['id']}/transfer", me, {"owner_id": account.user_id}), "转交员工")
        rejected = team("POST", f"/spaces/{sid}/issues", me, {"title": acc_name("blocked-owner"), "project_id": project["id"],
                         "assignee_type": "employee", "assignee_id": employee["id"]})
        assert (rejected.status, rejected.code) == (403, "team_project_access_blocked"), rejected.body
