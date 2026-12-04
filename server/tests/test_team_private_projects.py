from types import SimpleNamespace

import pytest

from awb_cp.team import models as tm, project_access
from awb_cp.team.core import iso
from team_harness import TeamHarness


def setup(engine="codex", *, employee_access="private"):
    h = TeamHarness()
    owner, admin, member, colleague = (h.add_user(name) for name in ("owner", "admin", "member", "colleague"))
    emp = h.store.create_user(username="employee", password="test-employee", kind="ai")
    h.store.assign_user(emp["id"], h.default_node["id"])
    with h.ctx.session() as s:
        s.add(tm.TeamSpace(id="space", name="Team", slug="team", issue_prefix="T", settings_json={},
                           created_by=owner["id"], created_at=iso(), updated_at=iso()))
        for user, role in ((owner, "owner"), (admin, "admin"), (member, "member"), (colleague, "member")):
            s.add(tm.TeamMember(space_id="space", user_id=user["id"], role=role, created_at=iso()))
        s.add(tm.TeamEmployee(user_id=emp["id"], space_id="space", owner_id=member["id"], name="Worker",
                              engine=engine, model="m", access=employee_access, starters_json=[], access_members_json=[],
                              custom_env_json={}, mcp_config_json={}, created_at=iso(), updated_at=iso()))
    return SimpleNamespace(h=h, owner=owner, admin=admin, member=member, colleague=colleague, employee=emp["id"])


def api(env, user, method, path, body=None, status=200):
    response = env.h.client.request(method, "/team/v1" + path, json=body, headers=user["headers"])
    assert response.status_code == status, response.text
    return response.json().get("result")


def project(env, title="Private Project", **fields):
    return api(env, env.member, "POST", "/spaces/space/projects", {
        "title": title, "description": "private-context", "visibility": "private", **fields,
    })


def test_private_attachment_reference_stays_in_its_project():
    e = setup()
    p = project(e)
    response = e.h.client.post("/team/v1/spaces/space/blobs", content=b"data",
                               headers={**e.member["headers"], "X-Filename": "shot.png", "Content-Type": "image/png"})
    assert response.status_code == 200, response.text
    blob = response.json()["result"]["id"]
    description = f"![shot](attachment://{blob})"
    issue = api(e, e.member, "POST", "/spaces/space/issues", {
        "title": "Private", "project_id": p["id"], "attachment_ids": [blob], "description": description,
    })
    assert issue["description"] == description
    api(e, e.colleague, "GET", f"/blobs/{blob}/metadata", status=404)
    public = api(e, e.member, "POST", "/spaces/space/issues", {"title": "Public"})
    for author in (e.member, e.colleague):
        response = e.h.client.patch(f"/team/v1/issues/{public['id']}", json={"description": description},
                                    headers=author["headers"])
        assert response.status_code == 400
        assert response.json()["code"] == "team_attachment_not_found"


def test_visibility_members_and_owner_recovery():
    e = setup()
    p = project(e, lead_type="member", lead_id=e.colleague["id"])
    url = f"/projects/{p['id']}"
    assert p["visibility"] == "private"
    assert {e.member["id"], e.colleague["id"]} == {
        row["user_id"] for row in api(e, e.member, "GET", url + "/members")["members"]
    }
    assert api(e, e.member, "GET", url + "/members")["manager_id"] == e.colleague["id"]
    assert api(e, e.admin, "GET", "/spaces/space/projects") == []
    api(e, e.owner, "GET", url, status=404)
    api(e, e.admin, "GET", url + "/resources", status=404)
    api(e, e.member, "PATCH", url, {"member_ids": [e.admin["id"]]}, status=403)
    assert api(e, e.colleague, "PATCH", url, {"visibility": "private", "member_ids": [e.admin["id"]]})["id"] == p["id"]
    assert api(e, e.admin, "GET", url)["id"] == p["id"]
    api(e, e.colleague, "DELETE", url + "/members/" + e.colleague["id"], status=409)
    recovery = "/spaces/space/private-projects"
    api(e, e.admin, "GET", recovery, status=403)
    assert api(e, e.owner, "GET", recovery) == [{
        "id": p["id"], "title": p["title"], "icon": p["icon"], "lead_type": "member", "lead_id": e.colleague["id"],
        "archived_at": None, "created_at": p["created_at"], "member_ids": sorted(
            [e.member["id"], e.colleague["id"], e.admin["id"]], key=lambda uid: (
                uid == e.admin["id"], uid)), "is_member": False,
    }]
    bad_credential = e.h.client.get("/team/v1" + recovery, headers=e.h.default_node["headers"])
    assert bad_credential.status_code in (401, 403)
    assert api(e, e.owner, "POST", recovery + f"/{p['id']}/join", {})["lead_id"] == e.colleague["id"]
    api(e, e.owner, "POST", recovery + f"/{p['id']}/join", {})
    notices = [item for item in e.h.events_for(e.member, "inbox:new")
               if item["payload"]["item"]["type"] == "project_owner_joined"]
    assert len(notices) == 1
    api(e, e.owner, "GET", url)


def test_private_projects_filter_lists_relations_and_events_before_projection(object_store):
    e = setup()
    private = project(e)
    purl = f"/projects/{private['id']}"
    public = api(e, e.member, "POST", "/spaces/space/issues", {"title": "Parent"})
    confidential = api(e, e.member, "POST", "/spaces/space/issues", {
        "title": "Confidential", "parent_id": public["id"], "project_id": private["id"],
    })
    issue_path = f"/issues/{confidential['id']}"
    blob = e.h.client.post("/team/v1/spaces/space/blobs", content=b"private bytes", headers=e.member["headers"])
    assert blob.status_code == 200, blob.text
    blob_id = blob.json()["result"]["id"]
    comment = api(e, e.member, "POST", issue_path + "/comments", {"content": "Private note @all", "attachment_ids": [blob_id]})
    assert comment["attachments"]
    api(e, e.owner, "GET", issue_path, status=404)
    api(e, e.member, "GET", issue_path + "/pull-requests")
    api(e, e.admin, "GET", issue_path + "/pull-requests", status=404)
    api(e, e.admin, "PUT", issue_path + "/pr-auto-complete", {"disabled": True}, status=404)
    api(e, e.admin, "GET", f"/comments/{comment['id']}/sub-issue-preview", status=404)
    api(e, e.admin, "GET", "/blobs/" + blob_id, status=404)
    api(e, e.admin, "PATCH", "/issues/" + public["id"], {"attachment_ids": [blob_id]}, status=400)
    api(e, e.admin, "GET", purl, status=404)
    assert api(e, e.admin, "GET", "/spaces/space/search?q=confidential")["issues"] == []
    assert api(e, e.admin, "GET", "/spaces/space/issues")["issues"][0]["child_progress"] == {"total": 0, "done": 0}
    assert api(e, e.member, "GET", "/spaces/space/issues?parent_id=none")["issues"][0]["child_progress"]["total"] == 1
    e.h.client.patch("/team/v1/issues/" + public["id"], headers=e.member["headers"],
                     json={"duplicate_of_issue_id": confidential["id"]}).raise_for_status()
    assert api(e, e.admin, "GET", "/issues/" + public["id"])["duplicate_of"] is None
    assert api(e, e.member, "GET", "/issues/" + public["id"])["duplicate_of"]["id"] == confidential["id"]
    assert confidential["id"] not in str(e.h.events_for(e.admin, "issue:"))
    assert "Private note" not in str(e.h.events_for(e.admin, "comment:"))
    assert confidential["id"] not in str(e.h.events_for(e.admin, "inbox:"))


@pytest.mark.parametrize("engine", ["claude-code", "codex"])
def test_private_project_run_principals_are_checked_on_claim_and_tool_after_removal(engine):
    e = setup(engine, employee_access="space")
    pid = project(e)["id"]
    issue = api(e, e.member, "POST", "/spaces/space/issues", {"title": "Private work", "project_id": pid})
    runs = e.h.ctx.services["runs"]

    def enqueue(user):
        with e.h.ctx.session() as session:
            return runs.enqueue(session, employee_id=e.employee, trigger_source="test", kind="issue",
                                issue_id=issue["id"], originator_user_id=user["id"])

    assert enqueue(e.colleague)["reason"] == "project_access_blocked"
    api(e, e.member, "POST", f"/projects/{pid}/members", {"user_ids": [e.colleague["id"]]})
    first = enqueue(e.colleague)
    assert first["status"] == "queued"
    api(e, e.member, "DELETE", f"/projects/{pid}/members/{e.colleague['id']}")
    assert runs.claim_for_node(e.h.default_node["id"], None) == []
    api(e, e.admin, "GET", f"/runs/{first['run_id']}", status=404)
    restricted = api(e, e.admin, "GET", "/spaces/space/runs")[0]
    assert restricted["restricted"] and "issue_id" not in restricted
    api(e, e.member, "POST", f"/projects/{pid}/members", {"user_ids": [e.colleague["id"]]})
    second = enqueue(e.colleague)
    payloads = runs.claim_for_node(e.h.default_node["id"], None)
    assert [p["run_id"] for p in payloads] == [second["run_id"]]
    assert "private-context" in payloads[0]["brief"]
    token = payloads[0]["run_token"]
    other = project(e, "Another team project", visibility="workspace")
    tool_path = "/team/node/v1/tool"
    def project_tool(name, args):
        return e.h.client.post(tool_path, headers=e.h.default_node["headers"],
                               json={"token": token, "name": name, "args": args})
    resource_url = "https://example.invalid/another/project.git"
    added = api(e, e.member, "POST", f"/projects/{other['id']}/resources", {
        "kind": "awb", "ref": {"source": "git", "git_url": resource_url}})
    assert added["id"]
    assert project_tool("repo_list", {}).json()["result"]["repos"] == []
    assert project_tool("repo_checkout", {"url": resource_url}).status_code == 404
    assert project_tool("project_get", {"project_id": other["id"]}).status_code == 404
    listed = project_tool("project_list", {})
    assert listed.status_code == 200, listed.text
    assert {row["id"] for row in listed.json()["result"]["projects"]} == {pid}

    response = e.h.client.post("/team/node/v1/tool", headers=e.h.default_node["headers"],
                               json={"token": token, "name": "issue_get", "args": {"issue_id": issue["id"]}})
    assert response.status_code == 200, response.text
    api(e, e.member, "DELETE", f"/projects/{pid}/members/{e.colleague['id']}")
    assert runs.report_claim(e.h.default_node["id"], second["run_id"], token) == {"accepted": False}
    response = e.h.client.post("/team/node/v1/tool", headers=e.h.default_node["headers"],
                               json={"token": token, "name": "issue_get", "args": {"issue_id": issue["id"]}})
    assert response.status_code == 403, response.text


@pytest.mark.parametrize("project_context", ["prompt", "git", "revoked", "resume"])
def test_chat_run_checks_projects_injected_at_claim(project_context):
    e = setup(employee_access="space")
    pid = project(e, title="Build notes", visibility="workspace")["id"]
    project_path = f"/projects/{pid}"
    private_before_claim = project_context == "revoked"
    git_resource = project_context in ("git", "revoked")
    if git_resource:
        api(e, e.member, "POST", project_path + "/resources", {
            "kind": "awb", "ref": {"source": "git", "git_url": "https://example.invalid/team/build.git"},
        })
    chat = api(e, e.colleague, "POST", "/spaces/space/chats", {
        "employee_id": e.employee, "project_id": pid, "title": "Build chat",
    })
    chat_path = f"/chats/{chat['id']}"
    messages = chat_path + "/messages"
    run_id = api(e, e.colleague, "POST", messages, {"content": "Check the build", "locale": "en"})["run_id"]
    make_private = {"visibility": "private", "member_ids": [e.member["id"]]}
    if private_before_claim:
        api(e, e.owner, "PATCH", project_path, make_private)

    node_id = e.h.default_node["id"]
    runs = e.h.ctx.services["runs"]
    if project_context == "resume":
        (previous,) = runs.claim_for_node(node_id, None)
        assert e.h.start_dispatch(previous, {"generation": previous["generation"]})["status"] == "running"
        assert runs.report_complete(node_id, run_id, {
            "generation": previous["generation"], "session_id": "previous-session",
        })["status"] == "completed"
        api(e, e.colleague, "PATCH", chat_path, {"project_id": None})
        run_id = api(e, e.colleague, "POST", messages, {"content": "Continue", "locale": "en"})["run_id"]

    (payload,) = runs.claim_for_node(node_id, None)
    assert payload["run_id"] == run_id
    assert payload["workspace"].get("project_id") == (pid if project_context in ("git", "prompt") else None)
    assert ("private-context" in payload["brief"]) is (project_context in ("prompt", "git"))
    if project_context == "resume":
        assert payload["resume"] is None
    assert e.h.start_dispatch(payload, {"generation": payload["generation"]})["status"] == "running"

    if not private_before_claim:
        if project_context != "resume":
            api(e, e.colleague, "PATCH", chat_path, {"project_id": None})
        api(e, e.owner, "PATCH", project_path, make_private)

    runs.sweep()
    with e.h.ctx.session() as session:
        run = session.get(tm.TeamRun, run_id)
        assert run.context_json["access_project_ids"] == ([] if project_context in ("revoked", "resume") else [pid])
        assert project_access.run_projects(session, run) == (set() if project_context in ("revoked", "resume") else {pid})
        assert run.status == ("running" if project_context in ("revoked", "resume") else "cancelled")
    poll = runs.poll(node_id, {"resources": None, "runs": [{"run_id": run_id, "status": "running"}]})
    assert poll["commands"] == ([] if project_context in ("revoked", "resume") else [{"type": "cancel", "run_id": run_id}])


def test_chat_keeps_history_and_rechecks_project_for_native_commands():
    e = setup(employee_access="space")
    project_id = project(e, visibility="workspace")["id"]
    chat = api(e, e.colleague, "POST", "/spaces/space/chats", {
        "employee_id": e.employee, "project_id": project_id, "title": "Build chat",
    })
    chat_path = f"/chats/{chat['id']}"
    request = {"content": "Check the build", "locale": "en"}
    run_id = api(e, e.colleague, "POST", chat_path + "/messages", request)["run_id"]
    node = e.h.default_node
    runs = e.h.ctx.services["runs"]
    (dispatch,) = runs.claim_for_node(node["id"], None)
    generation = {"generation": dispatch["generation"]}
    e.h.start_dispatch(dispatch, generation)
    report = e.h.client.post(f"/team/node/v1/runs/{run_id}/raw-events", headers=node["headers"], json={
        **generation, "raw_events": [], "interactions": [
            {"request_id": 1, "kind": "approval", "request": {"method": "approval", "id": 1}},
        ],
    })
    assert report.status_code == 200, report.text
    current = api(e, e.colleague, "GET", chat_path + "/interactions")
    (interaction,) = current["interactions"]
    command_path = chat_path + "/commands"
    reply = {"type": "reply", "interaction_id": interaction["id"], "request_id": "first-approval",
             "expected_revision": current["revision"], "response": {"decision": "allow"}}
    command = api(e, e.colleague, "POST", command_path, reply)
    assert command["status"] == "pending"

    api(e, e.owner, "PATCH", f"/projects/{project_id}", {"visibility": "private", "member_ids": [e.member["id"]]})
    api(e, e.colleague, "POST", command_path, {**reply, "request_id": "second-approval"}, status=403)
    polled = runs.poll(node["id"], {"resources": None, "runs": [{"run_id": run_id, "status": "running"}]})
    assert polled["commands"] == []
    failed = api(e, e.colleague, "GET", command_path + "/" + command["command_id"])
    assert failed["status"] == "failed" and failed["error"] == "project access was withdrawn"
    messages = api(e, e.colleague, "GET", chat_path + "/messages")["messages"]
    assert [message["content"] for message in messages if message["role"] == "user"] == [request["content"]]


def test_project_display_preferences_and_retired_folder_routes():
    e = setup()
    p = project(e)
    assert "folder_id" not in api(e, e.member, "GET", f"/projects/{p['id']}")
    api(e, e.member, "GET", "/spaces/space/project-folders", status=404)
    prefs = "/spaces/space/projects/preferences"
    view = {"mode": "board", "group": "status", "sort": "last_activity_at", "dir": "desc",
            "hidden": ["start_date"], "filters": {"status": ["planned"]}}
    assert api(e, e.member, "PUT", prefs, view) == view
    assert api(e, e.member, "GET", prefs) == view
    assert api(e, e.admin, "GET", prefs) is None
    api(e, e.member, "PUT", prefs, {**view, "group": "folder"}, status=400)


def test_workspace_ticket_issuance_and_node_revalidation_follow_private_project_membership():
    e = setup()
    project_id = project(e, member_ids=[e.admin["id"]])["id"]
    issue = api(e, e.member, "POST", "/spaces/space/issues", {"title": "Private work", "project_id": project_id})
    with e.h.ctx.session() as s:
        assert e.h.ctx.services["runs"].enqueue(s, employee_id=e.employee, trigger_source="test",
                                                issue_id=issue["id"], originator_user_id=e.member["id"])["status"] == "queued"
    url = f"/employees/{e.employee}/workspace-access"
    assert api(e, e.admin, "POST", url, {})["node"]["id"] == e.h.default_node["id"]
    check = f"/team/node/v1/employees/{e.employee}/workspace-permission"
    status = lambda: e.h.client.post(check, headers=e.h.default_node["headers"], json={"actor_id": e.admin["id"]}).json()["result"]
    assert status()["allowed"] is True
    api(e, e.member, "DELETE", f"/projects/{project_id}/members/{e.admin['id']}")
    api(e, e.admin, "POST", url, {}, status=403)
    assert status()["allowed"] is False
