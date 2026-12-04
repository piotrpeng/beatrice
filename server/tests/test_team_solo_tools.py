"""Solo 会话以用户本人身份操作团队空间：令牌签发 / 吊销、空间选择、身份与权限、工具白名单、开关。"""

from __future__ import annotations

import base64
from typing import Any

from awb_cp.team import models as tm
from awb_cp.team.core import iso
from test_team_tools import Env

SESSION = "solo-session-1"


class SoloEnv(Env):
    def solo_token(self, user: dict | None = None, session_id: str = SESSION) -> str | None:
        r = self.h.client.post("/team/v1/me/solo-token", json={"session_id": session_id},
                               headers=(user or self.alice)["headers"])
        assert r.status_code == 200, r.text
        return r.json()["result"]["token"]

    def list_tools(self, token: str, category: str | None = None) -> Any:
        r = self.h.client.post("/team/node/v1/tools/list", json={"token": token, "category": category},
                               headers=self.h.default_node["headers"])
        assert r.status_code == 200, r.text
        return r.json()["result"]


def test_solo_creates_issue_as_the_user_and_assignment_starts_employee_run() -> None:
    e = SoloEnv()
    token = e.solo_token()
    assert token and token.startswith("tst_")
    created = e.ok(token, "issue_create", {"title": "from solo", "assignee": "Eve"})
    assert (created["creator_type"], created["creator_id"]) == ("member", e.alice["id"])
    assert created["assignee_id"] == e.emp
    with e.h.ctx.session() as s:
        act = s.query(tm.TeamActivity).filter(tm.TeamActivity.issue_id == created["id"]).all()
        assert act and all(a.actor_type == "member" and a.actor_id == e.alice["id"] for a in act)
        assert s.query(tm.TeamRun).filter(tm.TeamRun.issue_id == created["id"]).count() == 1
    seen = e.h.client.get(f"/team/v1/issues/{created['id']}", headers=e.alice["headers"])
    assert seen.status_code == 200
    comment = e.ok(token, "issue_comment_add", {"issue_id": created["identifier"], "content": "hello"})
    assert (comment["author_type"], comment["author_id"]) == ("member", e.alice["id"])
    sub = e.ok(token, "issue_subscriber_add", {"issue_id": created["identifier"]})
    assert sub == {"subscribed": True}


def test_space_selection_and_listing() -> None:
    e = SoloEnv()
    second = e.new_space("Beta", "beta", "BET")
    token = e.solo_token()
    spaces = e.ok(token, "space_list")["spaces"]
    assert {s["id"] for s in spaces} == {e.space, second} and {s["role"] for s in spaces} == {"owner"}
    ambiguous = e.call(token, "issue_list")
    assert ambiguous.status_code == 400 and ambiguous.json()["code"] == "SPACE_REQUIRED"
    assert {s["slug"] for s in ambiguous.json()["data"]["spaces"]} == {"acme", "beta"}
    for ref in ("beta", "Beta", second, "BET"):
        made = e.ok(token, "issue_create", {"title": f"in {ref}", "space": ref, "allow_duplicate": True})
        assert made["space_id"] == second
    assert e.call(token, "issue_list", {"space": "nope"}).status_code == 404


def test_user_without_a_space_can_create_the_first_one_in_the_same_session() -> None:
    e = SoloEnv()
    token = e.solo_token(e.bob)  # bob 不在任何团队空间：照样签
    assert token
    assert e.ok(token, "space_list")["spaces"] == []
    names = _all_names(e, token)
    assert {"space_list", "space_create", "user_profile_get", "user_profile_update"} <= names
    needs_space = e.call(token, "issue_list")
    assert needs_space.status_code == 404 and needs_space.json()["code"] == "team_space_not_found"
    assert "space_create" in needs_space.json()["error"]
    assert e.ok(token, "user_profile_get")["id"] == e.bob["id"]
    made = e.ok(token, "space_create", {"name": "Mine", "slug": "mine"})
    # 同一枚令牌、不重起：建完马上能用别的工具（每次调用现查所在空间）
    issue = e.ok(token, "issue_create", {"title": "first"})
    assert issue["space_id"] == made["id"]


def test_other_users_spaces_are_invisible() -> None:
    e = SoloEnv()
    token = e.solo_token(e.bob)
    r = e.h.client.post(f"/team/v1/spaces/{e.space}/members", json={"user_id": e.bob["id"], "role": "member"},
                        headers=e.alice["headers"])
    assert r.status_code in (200, 201), r.text
    token = e.solo_token(e.bob)
    secret_space = e.new_space("Secret", "secret", "SEC")
    ids = {s["id"] for s in e.ok(token, "space_list")["spaces"]}
    assert ids == {e.space}
    assert e.call(token, "issue_list", {"space": secret_space}).status_code == 404
    assert e.call(token, "issue_list", {"space": "secret"}).status_code == 404


def test_removed_member_loses_the_space_and_its_issues() -> None:
    e = SoloEnv()
    e.h.client.post(f"/team/v1/spaces/{e.space}/members", json={"user_id": e.bob["id"], "role": "member"},
                    headers=e.alice["headers"])
    token = e.solo_token(e.bob)
    other = e.new_space("Gone", "gone", "GON")
    e.h.client.post(f"/team/v1/spaces/{other}/members", json={"user_id": e.bob["id"], "role": "member"},
                    headers=e.alice["headers"])
    foreign = e.issue(other)
    assert other in {s["id"] for s in e.ok(token, "space_list")["spaces"]}
    r = e.h.client.delete(f"/team/v1/spaces/{other}/members/{e.bob['id']}", headers=e.alice["headers"])
    assert r.status_code == 200, r.text
    assert other not in {s["id"] for s in e.ok(token, "space_list")["spaces"]}
    r = e.call(token, "issue_get", {"space": e.space, "issue_id": foreign["id"]})
    assert r.status_code in (403, 404), r.text


def _all_names(e: SoloEnv, token: str) -> set[str]:
    return {t["name"] for c in e.list_tools(token)["categories"] for t in e.list_tools(token, c["name"])["tools"]}


def test_employee_only_tools_are_hidden_and_unknown() -> None:
    e = SoloEnv()
    token = e.solo_token()
    names = _all_names(e, token)
    assert {"space_list", "issue_create"} <= names
    # 用户在界面上能做的都开放：附件、员工、小队、技能、自动化
    assert {"attachment_upload", "attachment_download", "employee_create", "employee_update", "employee_env_set",
            "squad_create", "squad_member_set_role", "skill_create", "autopilot_create",
            "repo_list", "repo_add", "repo_remove", "repo_checkout"} <= names
    # 界面上人也能做的：工作流、唤醒、视图、目标的建 / 放行 / 收尾、按次重跑
    assert {"workflow_create", "project_workflow_set", "issue_wakeup_create", "view_list", "goal_create",
            "goal_pause", "issue_rerun_task"} <= names
    assert {"employee_archive", "employee_env_get", "workflow_list"} <= names
    for hidden in ("issue_wakeup_checkin", "goal_achieve", "goal_submit", "goal_escalate", "goal_question_ask", "chat_history",
                   "squad_activity", "space_delete", "space_member_add", "space_member_set_role"):
        assert hidden not in names
        r = e.call(token, hidden)
        assert r.status_code == 404 and r.json()["code"] == "UNKNOWN_TOOL", hidden
    assert not {n for n in names if n.startswith(("chat_", "project_folder_"))}
    for tool in e.list_tools(token, "project")["tools"]:
        assert "folder_id" not in tool["input_schema"]["properties"]
    issue_tool = next(t for t in e.list_tools(token, "issue")["tools"] if t["name"] == "issue_get")
    assert "space" in issue_tool["input_schema"]["properties"]
    space_list = next(t for t in e.list_tools(token, "space")["tools"] if t["name"] == "space_list")
    assert "space" not in space_list["input_schema"]["properties"]


def test_employee_run_never_sees_space_list_or_space_arg() -> None:
    e = SoloEnv()
    token, _ = e.token()
    assert e.call(token, "space_list").json()["code"] == "UNKNOWN_TOOL"
    r = e.call(token, "issue_list", {"space": e.space})
    assert r.status_code == 400 and r.json()["code"] == "INVALID_ARGS"


def test_reissue_and_revoke() -> None:
    e = SoloEnv()
    first = e.solo_token()
    second = e.solo_token()
    assert first != second
    assert e.call(first, "space_list").status_code == 403
    assert e.call(second, "space_list").status_code == 200
    other = e.solo_token(session_id="solo-session-2")
    assert e.call(second, "space_list").status_code == 200
    r = e.h.client.delete(f"/team/v1/me/solo-token/{SESSION}", headers=e.alice["headers"])
    assert r.status_code == 200
    assert e.call(second, "space_list").status_code == 403
    assert e.call(other, "space_list").status_code == 200
    e.h.client.delete("/team/v1/me/solo-token", headers=e.alice["headers"])
    assert e.call(other, "space_list").status_code == 403


def test_expired_token_is_rejected() -> None:
    e = SoloEnv()
    token = e.solo_token()
    with e.h.ctx.session() as s:
        s.query(tm.TeamSoloToken).update({"expires_at": "2000-01-01T00:00:00Z"})
    assert e.call(token, "space_list").status_code == 403
    assert e.list_tools  # 过期后 tools/list 同样拒绝
    r = e.h.client.post("/team/node/v1/tools/list", json={"token": token}, headers=e.h.default_node["headers"])
    assert r.status_code == 403


def test_toggle_off_revokes_and_blocks_new_tokens() -> None:
    e = SoloEnv()
    me = e.h.client.get("/team/v1/me", headers=e.alice["headers"]).json()["result"]
    assert me["solo_team_tools"] is True
    token = e.solo_token()
    r = e.h.client.patch("/team/v1/me", json={"solo_team_tools": False}, headers=e.alice["headers"])
    assert r.status_code == 200 and r.json()["result"]["solo_team_tools"] is False
    assert e.call(token, "space_list").status_code == 403
    assert e.solo_token() is None
    bad = e.h.client.patch("/team/v1/me", json={"solo_team_tools": "no"}, headers=e.alice["headers"])
    assert bad.status_code == 400
    e.h.client.patch("/team/v1/me", json={"solo_team_tools": True}, headers=e.alice["headers"])
    assert e.solo_token()


def test_solo_token_is_not_a_login_and_employee_token_is_not_solo() -> None:
    e = SoloEnv()
    token = e.solo_token()
    r = e.h.client.get("/team/v1/me", headers={"Authorization": f"Bearer {token}"})
    assert r.status_code == 401
    r = e.h.client.post("/team/node/v1/tool", json={"token": token, "name": "space_list", "args": {}})
    assert r.status_code in (401, 403)  # 没有节点凭证调不了


def test_member_permissions_follow_team_roles() -> None:
    e = SoloEnv()
    e.h.client.post(f"/team/v1/spaces/{e.space}/members", json={"user_id": e.bob["id"], "role": "member"},
                    headers=e.alice["headers"])
    token = e.solo_token(e.bob)
    denied = e.call(token, "property_create", {"name": "Sprint", "type": "text"})
    assert denied.status_code == 403 and denied.json()["code"] == "team_admin_required"
    owner_token = e.solo_token()
    assert e.call(owner_token, "property_create", {"name": "Sprint", "type": "text"}).status_code == 200
    made = e.ok(token, "issue_create", {"title": "by bob"})
    assert made["creator_id"] == e.bob["id"]


# ---------------------------------------------------------------------------
# 权限 = 用户在 Team 界面上的权限：每类工具成功路径 + 无权限用户被拒
# ---------------------------------------------------------------------------

PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32


def _member(e: SoloEnv, user: dict, role: str = "member") -> str:
    r = e.h.client.post(f"/team/v1/spaces/{e.space}/members", json={"user_id": user["id"], "role": role},
                        headers=e.alice["headers"])
    assert r.status_code == 200, r.text
    token = e.solo_token(user)
    assert token
    return token


def _code(r: Any) -> tuple[int, str]:
    return r.status_code, r.json().get("code", "")


def _api(e: SoloEnv, method: str, path: str, user: dict | None = None, **kw: Any) -> Any:
    r = getattr(e.h.client, method)(f"/team/v1{path}", headers=(user or e.alice)["headers"], **kw)
    assert r.status_code == 200, r.text
    return r.json()["result"]


def test_solo_attachments_roundtrip_as_the_user() -> None:
    e = SoloEnv()
    token, bob = e.solo_token(), _member(e, e.bob)
    issue = e.ok(token, "issue_create", {"title": "with file"})
    up = e.ok(token, "attachment_upload", {"content": "hello", "filename": "a.txt", "issue_id": issue["identifier"]})
    assert up["attached_to_issue"] == issue["id"]
    with e.h.ctx.session() as s:
        blob = s.get(tm.TeamBlob, up["blob_id"])
        assert (blob.created_by_type, blob.created_by_id) == ("member", e.alice["id"])
    got = e.ok(bob, "attachment_download", {"attachment_id": up["blob_id"]})
    assert base64.b64decode(got["content_base64"]) == b"hello" and got["filename"] == "a.txt"
    mine = e.ok(bob, "attachment_upload", {
        "content_base64": base64.b64encode(b"x").decode(), "filename": "b[1]", "content_type": "image/png",
    })
    assert mine["markdown"] == rf"![b\[1\]](attachment://{mine['blob_id']})"
    with e.h.ctx.session() as s:
        assert s.get(tm.TeamBlob, mine["blob_id"]).created_by_id == e.bob["id"]
    other = e.new_space("Beta", "beta", "BET")
    cross = e.call(token, "attachment_download", {"attachment_id": up["blob_id"], "space": other})
    assert _code(cross) == (404, "team_attachment_not_found")
    assert _code(e.call(token, "attachment_upload", {"path": "x.txt", "filename": "x", "space": e.space})) == (400, "INVALID_ARGS")


def test_solo_employee_management_follows_ui_permissions() -> None:
    e = SoloEnv()
    token, bob = e.solo_token(), _member(e, e.bob)
    # 新建：空间成员都行；所有者是用户本人，私有
    made = e.ok(bob, "employee_create", {"name": "Helper", "engine": "claude", "model": "m1", "instructions": "do it"})
    assert (made["owner_id"], made["access"]) == (e.bob["id"], "private")
    assert e.h.pushed
    # 别人的私有员工：看不见（列表里没有、get 当不存在）
    secret = _api(e, "post", f"/spaces/{e.space}/employees", json={"name": "Secret", "engine": "claude", "model": "m1"})
    assert secret["access"] == "private"
    assert "Secret" not in {x["name"] for x in e.ok(bob, "employee_list")["employees"]}
    assert "Secret" in {x["name"] for x in e.ok(token, "employee_list")["employees"]}
    assert _code(e.call(bob, "employee_get", {"employee_id": secret["id"]})) == (404, "team_employee_not_found")
    assert _code(e.call(bob, "employee_copy", {"employee_id": secret["id"]})) == (404, "team_employee_not_found")
    # 空间可见但不是自己的员工：能看，不能管（改、归档、恢复、头像、环境变量都 403）
    forbidden = (403, "team_employee_manage_forbidden")
    assert e.ok(bob, "employee_get", {"employee_id": e.emp})["name"] == "Eve"
    avatar = base64.b64encode(PNG).decode()
    for name, args in (("employee_update", {"description": "x"}), ("employee_archive", {}), ("employee_restore", {}),
                       ("employee_avatar", {"content_base64": avatar}), ("employee_env_get", {}),
                       ("employee_env_set", {"env": {"A": "1"}}), ("employee_skills_set", {"skill_ids": []})):
        assert _code(e.call(bob, name, {"employee_id": e.emp, **args})) == forbidden, name
    assert e.ok(bob, "employee_runs", {"employee_id": e.emp}) == {"runs": []}
    # 自己的员工：全能管，环境变量读写都留记录，改动记在用户名下
    mine = made["id"]
    assert e.ok(bob, "employee_env_set", {"employee_id": mine, "env": {"A": "1"}}) == {"env": {"A": "1"}}
    assert e.ok(bob, "employee_env_get", {"employee_id": mine}) == {"env": {"A": "1"}}
    assert _api(e, "get", f"/employees/{mine}/env", e.bob) == {"env": {"A": "1"}}
    e.ok(bob, "employee_update", {"employee_id": mine, "description": "hi"})
    e.ok(bob, "employee_avatar", {"employee_id": mine, "content_base64": avatar})
    assert e.ok(bob, "employee_archive", {"employee_id": mine})["archived_at"]
    assert not e.ok(bob, "employee_restore", {"employee_id": mine})["archived_at"]
    copy = e.ok(bob, "employee_copy", {"employee_id": e.emp, "name": "Eve2"})
    assert (copy["owner_id"], copy["name"]) == (e.bob["id"], "Eve2")
    revs = _api(e, "get", f"/employees/{mine}/revisions", e.bob)["revisions"]
    assert revs and {r["actor_type"] for r in revs} == {"member"} and {r["actor_id"] for r in revs} == {e.bob["id"]}
    # 空间 owner 能管别人的员工，也能读它的环境变量
    assert e.ok(token, "employee_env_get", {"employee_id": mine}) == {"env": {"A": "1"}}
    assert e.ok(token, "employee_env_get", {"employee_id": e.emp}) == {"env": {"SECRET": "x"}}
    # 环境变量保留名同界面一样被拒
    assert _code(e.call(token, "employee_env_set", {"employee_id": mine, "env": {"PATH": "/x"}})) \
        == (400, "team_employee_env_reserved")
    # 数字员工自己仍然读写不了
    emp_token, _ = e.token()
    assert _code(e.call(emp_token, "employee_env_get", {"employee_id": e.emp})) == (403, "team_employee_env_forbidden")
    assert _code(e.call(emp_token, "employee_env_set", {"employee_id": e.emp, "env": {}})) \
        == (403, "team_employee_env_forbidden")


def test_solo_squads_follow_ui_permissions() -> None:
    e = SoloEnv()
    token, bob = e.solo_token(), _member(e, e.bob)
    squad = e.ok(token, "squad_create", {"name": "Core", "leader": "Eve"})
    assert squad["creator_id"] == e.alice["id"]
    e.ok(token, "squad_member_add", {"squad_id": squad["id"], "member_id": e.bob["id"], "type": "member",
                                     "role": "qa"})
    role = e.ok(token, "squad_member_set_role", {"squad_id": squad["id"], "member_id": e.bob["id"],
                                                 "member_type": "member", "role": "reviewer"})
    assert role["role"] == "reviewer"
    assert e.ok(bob, "squad_get", {"squad_id": "Core"})["name"] == "Core"
    forbidden = (403, "team_squad_manage_forbidden")
    for name, args in (("squad_update", {"name": "X"}),
                       ("squad_member_add", {"member_id": e.alice["id"], "type": "member"}),
                       ("squad_member_remove", {"member_id": e.bob["id"], "type": "member"}),
                       ("squad_member_set_role", {"member_id": e.bob["id"], "member_type": "member", "role": "x"}),
                       ("squad_delete", {})):
        assert _code(e.call(bob, name, {"squad_id": squad["id"], **args})) == forbidden, name
    assert e.ok(token, "squad_member_remove", {"squad_id": squad["id"], "member_id": e.bob["id"], "type": "member"}) \
        == {"removed": True}
    # 普通成员只能拿自己调得动的员工当 leader；自己建的小队自己管
    private = _api(e, "post", f"/spaces/{e.space}/employees", json={"name": "Secret", "engine": "claude", "model": "m1"})
    assert _code(e.call(bob, "squad_create", {"name": "S", "leader": private["id"]})) \
        == (403, "team_squad_employee_forbidden")
    own = e.ok(bob, "squad_create", {"name": "Mine", "leader": "Eve"})
    assert e.ok(bob, "squad_update", {"squad_id": own["id"], "description": "d"})["description"] == "d"
    assert e.ok(token, "squad_delete", {"squad_id": squad["id"]})["archived_at"]
    assert _code(e.call(token, "squad_activity", {"issue_id": "ACM-1", "outcome": "no_action"})) \
        == (404, "UNKNOWN_TOOL")


def test_solo_skills_follow_ui_permissions() -> None:
    e = SoloEnv()
    token, bob = e.solo_token(), _member(e, e.bob)
    skill = e.ok(token, "skill_create", {"name": "review", "content": "# review"})
    assert skill["created_by"] == e.alice["id"]
    version = e.ok(token, "skill_update", {"skill_id": "review", "expected_version": skill["version"],
                                           "description": "d"})
    assert version["description"] == "d"
    e.ok(token, "skill_files_upsert", {"skill_id": "review", "expected_version": version["version"],
                                       "path": "t.md", "content": "x"})
    versions = _api(e, "get", f"/skills/{skill['id']}/versions")
    assert {(v["created_by_type"], v["created_by_id"]) for v in versions} == {("member", e.alice["id"])}
    assert e.ok(bob, "skill_get", {"skill_id": "review"})["name"] == "review"
    forbidden = (403, "team_skill_manage_forbidden")
    for name, args in (("skill_update", {"expected_version": 1, "description": "z"}),
                       ("skill_files_upsert", {"expected_version": 1, "path": "a.md", "content": "x"}),
                       ("skill_delete", {})):
        assert _code(e.call(bob, name, {"skill_id": skill["id"], **args})) == forbidden, name
    own = e.ok(bob, "skill_create", {"name": "mine"})
    assert own["created_by"] == e.bob["id"]
    e.ok(bob, "skill_update", {"skill_id": own["id"], "expected_version": own["version"], "description": "ok"})
    # 技能挂到员工：和员工管理同一个权限
    assert _code(e.call(bob, "employee_skills_set", {"employee_id": e.emp, "skill_ids": ["review"]})) \
        == (403, "team_employee_manage_forbidden")
    assert [x["name"] for x in e.ok(token, "employee_skills_add", {"employee_id": e.emp,
                                                                   "skill_ids": ["review"]})["skills"]] == ["review"]
    assert [x["name"] for x in e.ok(bob, "employee_skills_list", {"employee_id": e.emp})["skills"]] == ["review"]
    assert e.ok(token, "skill_delete", {"skill_id": "mine"}) == {"deleted": own["id"]}


def test_solo_autopilots_follow_ui_permissions() -> None:
    e = SoloEnv()
    token, bob = e.solo_token(), _member(e, e.bob)
    ap = e.ok(token, "autopilot_create", {
        "title": "daily", "mode": "run_only", "employee": "Eve",
        "triggers": [{"kind": "schedule", "cron": "0 9 * * *"}]})
    assert (ap["created_by"], ap["created_via_employee_name"]) == (e.alice["id"], None)
    assert ap["can_write"] is True
    seen = {a["id"]: a for a in e.ok(bob, "autopilot_list")["autopilots"]}[ap["id"]]
    assert seen["can_write"] is False
    forbidden = (403, "team_autopilot_write_forbidden")
    for name, args in (("autopilot_update", {"title": "x"}), ("autopilot_delete", {}),
                       ("autopilot_trigger_add", {"kind": "schedule", "cron": "0 8 * * *"}),
                       ("autopilot_trigger", {})):
        assert _code(e.call(bob, name, {"autopilot_id": ap["id"], **args})) == forbidden, name
    own = e.ok(bob, "autopilot_create", {"title": "mine", "mode": "run_only", "employee": "Eve"})
    assert own["created_by"] == e.bob["id"] and own["can_write"] is True
    e.ok(bob, "autopilot_update", {"autopilot_id": own["id"], "status": "paused"})
    # 空间 owner 能改别人的
    assert e.ok(token, "autopilot_update", {"autopilot_id": own["id"], "title": "renamed"})["title"] == "renamed"
    assert e.ok(token, "autopilot_delete", {"autopilot_id": ap["id"]})["status"] == "archived"
    # 照 Multica：保存时不判直接指派的员工调不调得动，派发时才判
    private = _api(e, "post", f"/spaces/{e.space}/employees", json={"name": "Secret", "engine": "claude", "model": "m1"})
    saved = e.call(bob, "autopilot_create", {"title": "p", "mode": "run_only", "employee": private["id"]})
    assert saved.status_code == 200, saved.text


def test_private_chat_runs_stay_private_through_tools() -> None:
    """同空间的 bob 列不出、读不到、停不了 alice 和 Eve 私聊的运行；alice 自己照常。"""
    e = SoloEnv()
    bob_token = _member(e, e.bob)
    with e.h.ctx.session() as s:
        s.add(tm.TeamChat(id="tch_a", space_id=e.space, employee_id=e.emp, user_id=e.alice["id"],
                          created_at=iso(), updated_at=iso()))
        s.add(tm.TeamRun(id="trn_chat_a", space_id=e.space, employee_id=e.emp, kind="chat", status="running",
                         chat_id="tch_a", trigger_source="chat", coalesced_comment_ids_json=[],
                         delivered_comment_ids_json=[], context_json={}, issue_snapshot_json={}, engine="claude",
                         originator_user_id=e.alice["id"], created_at=iso()))
        s.add(tm.TeamRunMessage(run_id="trn_chat_a", seq=1, type="text", content="secret", created_at=iso()))
    listed = e.ok(bob_token, "employee_runs", {"employee_id": "Eve"})["runs"]
    assert "trn_chat_a" not in {r["id"] for r in listed}
    for tool in ("issue_run_messages", "issue_cancel_task"):
        r = e.call(bob_token, tool, {"run_id": "trn_chat_a"})
        assert _code(r) == (404, "team_run_not_found"), r.text
    with e.h.ctx.session() as s:
        assert s.get(tm.TeamRun, "trn_chat_a").status == "running"

    alice_token = e.solo_token()
    assert "trn_chat_a" in {r["id"] for r in e.ok(alice_token, "employee_runs", {"employee_id": "Eve"})["runs"]}
    assert [m["content"] for m in e.ok(alice_token, "issue_run_messages", {"run_id": "trn_chat_a"})["messages"]] \
        == ["secret"]


def test_solo_reads_and_writes_project_shared_folders_as_the_user() -> None:
    """共享文件夹的四个工具 Solo 也能用（界面上成员就能读写）：上传、列、下载、删除都按本人记。"""
    e = SoloEnv()
    token = e.solo_token()
    project = e.ok(token, "project_create", {"title": "Chip"})
    res = e.ok(token, "project_resource_add", {"project_id": project["id"], "kind": "awb", "ref": {"source": "shared"}})
    e.ok(token, "project_file_upload", {"resource_id": res["id"], "path": "docs/a.md", "content": "hi"})
    listed = e.ok(token, "project_file_list", {"resource_id": res["id"], "path": "docs"})
    assert [x["name"] for x in listed["entries"]] == ["a.md"]
    got = e.ok(token, "project_file_download", {"resource_id": res["id"], "path": "docs/a.md"})
    assert base64.b64decode(got["content_base64"]) == b"hi"
    e.ok(token, "project_file_delete", {"resource_id": res["id"], "path": "docs/a.md"})
    assert e.ok(token, "project_file_list", {"resource_id": res["id"]})["entries"] == []


def test_solo_can_edit_a_goal_and_lift_its_budget_to_resume_it() -> None:
    """目标因额度用完暂停后，Solo 里也能调高额度（goal_update），调高到够用就自动接着跑；改了别的字段也落库。"""
    e = SoloEnv()
    token = e.solo_token()
    emp = e.employee(e.space, "Eve")
    goal = e.ok(token, "goal_create", {"title": "Ship", "done_when": "pytest exits 0", "owner": emp,
                                        "token_budget": 10})
    with e.h.ctx.session() as s:
        from awb_cp.team.goals import pause_goal

        g = s.get(tm.TeamGoal, goal["id"])
        s.add(tm.TeamRun(id="trun_used", space_id=e.space, employee_id=emp, kind="goal", goal_id=g.id,
                         status="completed", trigger_source="goal", engine="claude", input_tokens=20, created_at=iso()))
        pause_goal(s, e.h.ctx, g, "budget", {"used": 20, "budget": 10})
    assert _code(e.call(token, "goal_resume", {"goal_id": goal["id"]}))[1] == "team_goal_budget_exceeded"
    updated = e.ok(token, "goal_update", {"goal_id": goal["id"], "token_budget": 0, "due_date": "2030-01-01",
                                          "stop_if": "schema changes"})
    assert updated["token_budget"] is None and updated["due_date"] == "2030-01-01" and not updated["paused"]
    assert updated["stop_if"] == "schema changes"
    bob = _member(e, e.bob)
    assert _code(e.call(bob, "goal_update", {"goal_id": goal["id"], "title": "x"}))[0] == 403


def test_node_usage_is_spaceless_and_not_inherited_by_employees():
    from awb_cp.node_usage import leader_config
    e = SoloEnv()
    token = e.solo_token()
    tool = next(t for t in e.list_tools(token, "user")["tools"] if t["name"] == "node_usage_get")
    assert "space" not in tool["input_schema"]["properties"]
    node_id = e.h.default_node["id"]
    e.h.store.assign_user(e.alice["id"], node_id)
    leader_config(e.h.ctx.service, node_id, user_id=e.alice["id"], save=True)
    e.h.ctx.node_call = lambda nid, method, params, **kwargs: {"operators": []}
    assert e.ok(token, "node_usage_get", {"view": "quota"})["node"]["id"] == node_id
    run, _ = e.token()
    assert e.call(run, "node_usage_get", {"view": "quota"}).status_code == 404


def test_issue_leaves_expired_tokens_to_background_cleanup() -> None:
    from awb_cp.team.solo_tokens import _expire_tokens

    e = SoloEnv()
    e.solo_token(session_id="old")
    with e.h.ctx.session() as session:
        session.query(tm.TeamSoloToken).update({"expires_at": "2000-01-01T00:00:00Z"})
    current = e.solo_token(session_id="new")
    with e.h.ctx.session() as session:
        assert session.query(tm.TeamSoloToken).count() == 2
    assert _expire_tokens(e.h.ctx) > 0
    with e.h.ctx.session() as session:
        assert session.query(tm.TeamSoloToken).count() == 1
    assert e.call(current, "space_list").status_code == 200


def test_quick_actions_reuse_private_visibility_and_preview_without_posting() -> None:
    e = SoloEnv()
    alice = e.solo_token()
    e.h.client.post(f"/team/v1/spaces/{e.space}/members", json={"user_id": e.bob["id"], "role": "member"},
                    headers=e.alice["headers"])
    bob = e.solo_token(e.bob)
    issue = e.ok(alice, "issue_create", {"title": "Tool target"})
    action = e.ok(alice, "quick_action_create", {
        "name": "Review", "target_type": "", "prompt": "Check the change.", "visibility": "private",
    })
    args = {"issue_id": issue["id"], "action_id": action["id"]}
    assert e.ok(bob, "quick_action_list") == []
    assert e.call(bob, "quick_action_run", {**args, "preview": True}).status_code == 404
    assert e.ok(alice, "quick_action_run", {**args, "preview": True}) == {"content": "Check the change."}
    with e.h.ctx.session() as session:
        assert session.query(tm.TeamComment).filter_by(issue_id=issue["id"]).count() == 0
    assert e.ok(alice, "quick_action_run", args)["author_id"] == e.alice["id"]


def test_guest_project_scope_applies_to_http_notices_and_solo() -> None:
    e = SoloEnv()
    owner, guest = e.solo_token(), e.solo_token(e.bob)
    one = e.ok(owner, "project_create", {"title": "Shared"})
    two = e.ok(owner, "project_create", {"title": "Other"})
    first = e.ok(owner, "issue_create", {"title": "Visible issue", "project": one["id"]})
    second = e.ok(owner, "issue_create", {"title": "Hidden issue", "project": two["id"]})
    workspace = f"/team/v1/spaces/{e.space}"
    grants = f"{workspace}/guests/{e.bob['id']}"
    assert e.h.client.put(grants, json={"project_ids": [one["id"]]}, headers=e.alice["headers"]).status_code == 200
    assert e.call(guest, "issue_list").status_code == 404
    assert [row["id"] for row in e.ok(guest, "guest_project_list")] == [one["id"]]
    assert [row["id"] for row in e.ok(guest, "guest_issue_list")] == [first["id"]]
    assert e.ok(guest, "guest_issue_list", {"participating": True}) == []
    assert e.call(guest, "guest_issue_get", {"issue_id": second["id"]}).status_code == 404
    assert e.h.client.get(f"/team/v1/issues/{first['id']}", headers=e.bob["headers"]).status_code == 404
    assert e.h.client.get(f"{workspace}/members", headers=e.bob["headers"]).status_code == 404
    base = f"{workspace}/guest/issues/{first['id']}"
    assert e.h.client.put(f"{base}/subscription", json={"action": "subscribe"}, headers=e.bob["headers"]).status_code == 200
    assert e.ok(guest, "guest_issue_comment", {"issue_id": first["id"], "content": "Looks good"})["author"] == "Bob"
    assert [row["id"] for row in e.ok(guest, "guest_issue_list", {"participating": True})] == [first["id"]]
    participating = e.h.client.get(f"{workspace}/guest/issues?participating=true", headers=e.bob["headers"]).json()["result"]
    assert [row["id"] for row in participating] == [first["id"]]
    assert e.call(guest, "guest_issue_comment", {
        "issue_id": first["id"], "content": f"[@Eve](mention://employee/{e.emp})",
    }).status_code == 403
    e.ok(owner, "issue_comment_add", {"issue_id": first["id"], "content": "Follow-up"})
    notices = e.h.client.get(f"{workspace}/guest/notices", headers=e.bob["headers"]).json()["result"]
    assert [notice["issue_id"] for notice in notices] == [first["id"]]
    assert e.h.client.put(grants, json={"project_ids": []}, headers=e.alice["headers"]).status_code == 200
    assert e.h.client.get(base, headers=e.bob["headers"]).status_code == 404
    assert e.h.client.get(f"{workspace}/guest/notices", headers=e.bob["headers"]).json()["result"] == []


def test_guest_collaboration_controls_are_scoped_to_the_project() -> None:
    e = SoloEnv()
    owner, guest = e.solo_token(), e.solo_token(e.bob)
    shared = e.ok(owner, "project_create", {"title": "Shared"})
    hidden = e.ok(owner, "project_create", {"title": "Hidden"})
    issue = e.ok(owner, "issue_create", {"title": "Visible", "project": shared["id"]})
    other = e.ok(owner, "issue_create", {"title": "Unshared", "project": hidden["id"]})
    author = e.alice["id"]
    alice_comment = e.ok(owner, "issue_comment_add", {"issue_id": issue["id"], "content": "Hello"})
    guest_headers = e.bob["headers"]
    root = f"/team/v1/spaces/{e.space}"
    grant = f"{root}/guests/{e.bob['id']}"
    client = e.h.client
    assert client.put(grant, json={"project_ids": [shared["id"]]}, headers=e.alice["headers"]).is_success
    base = f"{root}/guest"
    task = f"{base}/issues/{issue['id']}"
    mention = f"[@Alice](mention://member/{author})"
    c = e.ok(guest, "guest_issue_comment", {"issue_id": issue["id"], "content": mention})
    assert c["mine"]
    assert e.call(guest, "guest_comment_edit", {
        "issue_id": issue["id"], "comment_id": alice_comment["id"], "expected_revision": 1, "content": "Wrong",
    }).status_code == 403
    changed = e.ok(guest, "guest_comment_edit", {
        "issue_id": issue["id"], "comment_id": c["id"], "expected_revision": c["revision"], "content": "Edited",
    })
    assert changed["content"] == "Edited"
    assert e.call(guest, "guest_comment_edit", {
        "issue_id": issue["id"], "comment_id": c["id"], "expected_revision": changed["revision"],
        "content": "[@All](mention://all/all)",
    }).status_code == 403
    e.ok(guest, "guest_comment_react", {
        "issue_id": issue["id"], "comment_id": alice_comment["id"], "emoji": "👍", "active": True,
    })
    details = client.get(task, headers=guest_headers).json()["result"]
    assert details["mention_candidates"] == [{"id": author, "name": "Alice"}]
    assert details["comments"][0]["reactions"] == [{"emoji": "👍", "count": 1, "mine": True}]
    upload = f"{root}/blobs"
    upload_headers = {**guest_headers, "X-Filename": "feedback.txt", "Content-Type": "text/plain"}
    assert client.post(upload, content=b"feedback", headers={
        **upload_headers, "X-Guest-Comment": alice_comment["id"],
    }).status_code == 403
    result = client.post(upload, content=b"feedback", headers={**upload_headers, "X-Guest-Comment": c["id"]})
    assert result.is_success, result.text
    blob_id = result.json()["result"]["id"]
    download = f"/team/v1/blobs/{blob_id}"
    assert client.get(download, headers=guest_headers).content == b"feedback"

    stale = client.patch(f"{task}/comments/{c['id']}", headers=guest_headers,
                         json={"content": "Stale edit", "expected_revision": changed["revision"]})
    assert stale.status_code == 409
    assert "source_run_id" not in stale.text and "uploader_id" not in stale.text

    progress = f"{base}/projects/{shared['id']}/progress"
    assert client.get(progress, headers=guest_headers).json()["result"]["scope"] == 1
    assert client.get(f"{base}/projects/{hidden['id']}/activity", headers=guest_headers).status_code == 404
    assert client.get(f"{base}/issues/{other['id']}", headers=guest_headers).status_code == 404
    assert client.get(f"{base}/projects/{shared['id']}/activity", headers=guest_headers).json()["result"]["entries"]

    e.ok(guest, "guest_issue_subscription", {"issue_id": issue["id"], "action": "subscribe"})
    e.ok(guest, "guest_issue_subscription", {"issue_id": issue["id"], "action": "unsubscribe"})
    assert client.get(task, headers=guest_headers).json()["result"]["can_undo_unsubscribe"]
    assert e.ok(guest, "guest_issue_subscription", {"issue_id": issue["id"], "action": "undo"})["subscribed"]
    e.ok(owner, "issue_comment_add", {"issue_id": issue["id"], "content": "Follow-up"})
    assert client.get(f"{base}/notices", headers=guest_headers).json()["result"]
    assert client.put(f"{base}/notification-preferences", json={"archive_on_comment": True},
                      headers=guest_headers).is_success
    e.ok(guest, "guest_issue_comment", {"issue_id": issue["id"], "content": "Thanks"})
    assert client.get(f"{base}/notices", headers=guest_headers).json()["result"] == []

    ordinary_endpoint = f"/team/v1/issues/{issue['id']}"
    assert client.patch(ordinary_endpoint, json={"project_id": None}, headers=e.alice["headers"]).is_success
    assert client.get(download, headers=guest_headers).status_code == 404
    assert client.patch(ordinary_endpoint, json={"project_id": shared["id"]}, headers=e.alice["headers"]).is_success
    assert client.get(download, headers=guest_headers).content == b"feedback"

    assert client.put(grant, json={"project_ids": []}, headers=e.alice["headers"]).is_success
    assert client.get(download, headers=guest_headers).status_code == 404
    assert client.get(progress, headers=guest_headers).status_code == 404
    assert client.put(grant, json={"project_ids": [shared["id"]]}, headers=e.alice["headers"]).is_success
    assert client.get(download, headers=guest_headers).content == b"feedback"
    assert e.ok(guest, "guest_comment_delete", {"issue_id": issue["id"], "comment_id": c["id"]})["deleted"]
    assert client.get(download, headers=guest_headers).status_code == 404


def test_removed_private_project_stops_guest_realtime_updates() -> None:
    e = SoloEnv()
    owner, guest = e.solo_token(), e.solo_token(e.bob)
    project = e.ok(owner, "project_create", {"title": "Private guest project", "visibility": "private"})
    workspace = f"/team/v1/spaces/{e.space}"
    grants = f"{workspace}/guests/{e.bob['id']}"
    assert e.h.client.put(grants, json={"project_ids": [project["id"]]}, headers=e.alice["headers"]).status_code == 200
    assert [row["id"] for row in e.ok(guest, "guest_project_list")] == [project["id"]]
    e.h.delivered.clear()
    url = f"/team/v1/projects/{project['id']}/members/{e.bob['id']}"
    assert e.h.client.delete(url, headers=e.alice["headers"]).status_code == 200
    assert any(event["type"] == "guest:scope_changed" and event["user_id"] == e.bob["id"] for event in e.h.delivered)
    assert e.ok(guest, "guest_project_list") == []
    e.h.delivered.clear()
    e.ok(owner, "issue_create", {"title": "Private follow-up", "project": project["id"]})
    assert all(event["type"] != "guest:scope_changed" or event["user_id"] != e.bob["id"] for event in e.h.delivered)
    changed = e.h.client.patch(f"/team/v1/projects/{project['id']}", json={"visibility": "workspace"},
                                headers=e.alice["headers"])
    assert changed.status_code == 200
    assert e.ok(guest, "guest_project_list") == []
