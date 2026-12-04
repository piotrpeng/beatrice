"""第 17 项：与数字员工的私人对话。"""

from __future__ import annotations

import hashlib
import json
import time
from types import SimpleNamespace

import pytest
from sqlalchemy import event, null, update

from awb_cp import models as cm
from awb_cp.team import models as tm
from awb_cp.team.chat import fallback_title, plain_mentions
from awb_cp.team.titles import build_regenerate_title_prompt, normalize_auto_title, validate_title_output
from awb_cp.team.core import iso
from team_harness import TeamHarness


def setup(h: TeamHarness, *, access: str = "space") -> SimpleNamespace:
    alice, bob, carol = h.add_user("alice"), h.add_user("bob"), h.add_user("carol")
    emp_user = h.store.create_user(username="emp-a", password="x", kind="ai")
    h.store.assign_user(emp_user["id"], h.default_node["id"])
    with h.ctx.session() as s:
        s.add(tm.TeamSpace(id="tsp", name="S", slug="s", issue_prefix="S", settings_json={}, created_by=alice["id"],
                           created_at=iso(), updated_at=iso()))
        for u, role in ((alice, "owner"), (bob, "member"), (carol, "admin")):
            s.add(tm.TeamMember(space_id="tsp", user_id=u["id"], role=role, created_at=iso()))
        s.add(tm.TeamEmployee(user_id=emp_user["id"], space_id="tsp", owner_id=alice["id"], name="Eve", engine="claude",
                              model="m", access=access, starters_json=[], access_members_json=[], custom_env_json={},
                              mcp_config_json={}, created_at=iso(), updated_at=iso()))
        s.add(tm.TeamProject(id="tpj", space_id="tsp", title="P", created_by=alice["id"], created_at=iso(),
                             updated_at=iso()))
    return SimpleNamespace(alice=alice, bob=bob, carol=carol, emp=emp_user["id"])


def api(h, method, path, user, body=None, status=200):
    # 桌面每次发消息 / 重起标题都带界面语言（起标题跟界面走）；测试默认带 zh-CN，缺参数的用例直接打 client
    if method == "POST" and (path.endswith("/messages") or path.endswith("/title/regenerate")):
        body = {"locale": "zh-CN", **(body or {})}
    r = h.client.request(method, f"/team{path}", json=body, headers=user["headers"])
    assert r.status_code == status, r.text
    return r.json().get("result") if status == 200 else r.json()


def new_chat(h, x, user=None, **body):
    return api(h, "POST", "/v1/spaces/tsp/chats", user or x.alice, {"employee_id": x.emp, **body})


def poll(h, runs=()):
    r = h.client.post("/team/node/v1/poll", json={"resources": None, "runs": [{"run_id": i, "status": "running"} for i in runs]},
                      headers=h.default_node["headers"])
    assert r.status_code == 200, r.text
    commands = r.json()["result"]["commands"]
    if not hasattr(h, "chat_dispatches"):
        h.chat_dispatches = {}
    for command in commands:
        if command.get("type") == "run":
            dispatch = command["run"]
            h.chat_dispatches[dispatch["run_id"]] = dispatch
    return commands


def node(h, path, body):
    run_id = path.split("/")[1]
    dispatch = h.chat_dispatches[run_id]
    if path.endswith("/start"):
        return h.start_dispatch(dispatch, {"generation": dispatch["generation"], **body})
    r = h.client.post(f"/team/node/v1/{path}", json={"generation": dispatch["generation"], **body},
                      headers=h.default_node["headers"])
    assert r.status_code == 200, r.text
    return r.json()["result"]


def tool_output(h, run_id):
    dispatch = h.chat_dispatches[run_id]
    node(h, f"runs/{run_id}/raw-events", {"raw_events": [{
        "chat_id": dispatch["chat_id"], "run_id": run_id, "generation": dispatch["generation"],
        "engine": dispatch["engine"], "run_seq": 1, "direction": "inbound", "created_at": iso(),
        "event": {"type": "assistant", "uuid": "tool-output", "message": {"content": [
            {"type": "tool_use", "id": "read-1", "name": "Read", "input": {"file_path": "/w/file.txt"}}]}},
    }]})


def events(h, user_id=None, type_=None):
    return [(e["user_id"], e["space_id"], e["payload"]) for e in h.delivered if not type_ or e["type"] == type_]


@pytest.mark.parametrize("engine", ["claude", "codex"])
@pytest.mark.parametrize("actor_name", ["alice", "bob", "carol"])
def test_chat_list_identity_queries_are_bounded(engine: str, actor_name: str) -> None:
    """W-1112：同一请求的权限查询不随对话数或员工数逐行增长；两引擎、所有者/成员/管理员同路。"""
    h = TeamHarness()
    try:
        x = setup(h)
        actor = getattr(x, actor_name)
        employee_ids = [x.emp]
        with h.ctx.session() as s:
            s.get(tm.TeamEmployee, x.emp).engine = engine
            for i in range(29):
                user = h.store.create_user(username=f"emp-list-{i}", password="x", kind="ai")
                employee_ids.append(user["id"])
                owner = (x.alice, x.bob, x.carol)[i % 3]
                s.add(tm.TeamEmployee(user_id=user["id"], space_id="tsp", owner_id=owner["id"],
                                      name=f"List {i}", engine=engine, model="m", access="space",
                                      created_at=iso(), updated_at=iso()))

        def seed(start: int, count: int) -> None:
            with h.ctx.session() as s:
                for i in range(start, start + count):
                    s.add(tm.TeamChat(id=f"list-{i}", space_id="tsp", employee_id=employee_ids[i % len(employee_ids)],
                                      user_id=actor["id"], title=f"Chat {i}", created_at=iso(), updated_at=iso()))

        def measured_list() -> tuple[list[dict], list[str]]:
            statements = []

            def record(_conn, _cursor, statement, *_args):
                if statement.lstrip().upper().startswith("SELECT"):
                    statements.append(statement)

            event.listen(h.store.engine, "before_cursor_execute", record)
            try:
                rows = api(h, "GET", "/v1/spaces/tsp/chats?status=active", actor)
            finally:
                event.remove(h.store.engine, "before_cursor_execute", record)
            return rows, statements

        seed(0, 6)
        small, small_sql = measured_list()
        seed(6, 294)
        large, large_sql = measured_list()
        assert len(small) == 6 and len(large) == 300
        assert len({row["id"] for row in large}) == 300
        assert all(row["can_invoke"] for row in large)
        # 包含 HTTP 鉴权的查询；不能靠同一 Session 造数据留下的 identity map 蒙混过关。
        assert len(large_sql) == len(small_sql), (len(small_sql), len(large_sql))
        assert len(large_sql) <= 12, large_sql
        for table in ("team_members", "users"):
            assert sum(f"FROM {table}" in sql for sql in large_sql) <= 3, large_sql
    finally:
        h.close()


@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_chat_list_access_changes_are_not_cached_across_requests(engine: str) -> None:
    """W-1112：复用请求内身份数据不改变可见/可调用规则，也不跨请求保留旧权限。"""
    h = TeamHarness()
    try:
        x = setup(h)
        with h.ctx.session() as s:
            s.get(tm.TeamEmployee, x.emp).engine = engine
        mine = new_chat(h, x)
        members = {name: new_chat(h, x, getattr(x, name)) for name in ("bob", "carol")}

        def view(name: str) -> list[dict]:
            return api(h, "GET", "/v1/spaces/tsp/chats?status=all", getattr(x, name))

        assert all(view(name)[0]["can_invoke"] for name in ("alice", "bob", "carol"))
        with h.ctx.session() as s:
            employee = s.get(tm.TeamEmployee, x.emp)
            employee.access = "private"
        assert view("bob") == []
        assert view("carol")[0]["id"] == members["carol"]["id"]
        assert view("carol")[0]["can_invoke"] is False  # 管理员能看员工，不绕过 private 调用门禁
        with h.ctx.session() as s:
            s.get(tm.TeamMember, ("tsp", x.carol["id"])).role = "member"
        assert view("carol") == []
        with h.ctx.session() as s:
            s.get(tm.TeamMember, ("tsp", x.carol["id"])).role = "admin"
        assert view("carol")[0]["can_invoke"] is False
        assert view("alice")[0]["id"] == mine["id"]
        assert view("alice")[0]["can_invoke"] is True
        with h.ctx.session() as s:
            employee = s.get(tm.TeamEmployee, x.emp)
            employee.access = "members"
            employee.access_members_json = [x.bob["id"]]
        assert view("bob")[0]["id"] == members["bob"]["id"]
        assert view("bob")[0]["can_invoke"] is True
        assert view("carol")[0]["can_invoke"] is False
        with h.ctx.session() as s:
            s.get(cm.User, x.alice["id"]).active = False
        assert view("bob")[0]["can_invoke"] is False
        with h.ctx.session() as s:
            s.get(cm.User, x.alice["id"]).active = True
            s.get(tm.TeamEmployee, x.emp).archived_at = iso()
        assert view("bob")[0]["employee_archived"] is True
        assert view("bob")[0]["can_invoke"] is False
        with h.ctx.session() as s:
            s.get(tm.TeamEmployee, x.emp).archived_at = None
            s.delete(s.get(tm.TeamMember, ("tsp", x.bob["id"])))
        assert api(h, "GET", "/v1/spaces/tsp/chats", x.bob, status=404)["code"] == "team_space_not_found"
    finally:
        h.close()


def test_chat_is_private_to_creator_even_for_admins() -> None:
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x, x.bob)
    assert chat["user_id"] == x.bob["id"] and chat["status"] == "active" and chat["can_invoke"] is True
    assert [c["id"] for c in api(h, "GET", "/v1/spaces/tsp/chats", x.bob)] == [chat["id"]]
    assert api(h, "GET", "/v1/spaces/tsp/chats", x.carol) == []
    # 照 Multica loadChatSessionForUser：别人的对话 403「not your chat session」，管理员也一样
    assert api(h, "GET", f"/v1/chats/{chat['id']}", x.carol, status=403)["code"] == "team_chat_forbidden"
    api(h, "GET", f"/v1/chats/{chat['id']}/messages", x.alice, status=403)
    api(h, "DELETE", f"/v1/chats/{chat['id']}", x.carol, status=403)
    api(h, "GET", f"/v1/chats/{chat['id']}", h.add_user("zed"), status=404)  # 空间外的人 404
    # 事件只推给发起人
    assert all(uid == x.bob["id"] and sid == "tsp" for uid, sid, _ in events(h, type_="chat:session_created"))


def test_chat_attachments_follow_creator_permissions() -> None:
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x, x.bob)
    blob = upload_blob(h, "tsp", x.bob)
    path = f"/team/v1/blobs/{blob['id']}"
    assert h.client.get(path, headers=x.carol["headers"]).status_code == 404
    api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.bob,
        {"content": "", "attachment_ids": [blob["id"]]})
    assert h.client.get(path, headers=x.bob["headers"]).status_code == 200
    for viewer in (x.alice, x.carol):
        for suffix in ("", "/metadata", "/thumbnail"):
            assert h.client.get(path + suffix, headers=viewer["headers"]).status_code == 404
    api(h, "DELETE", f"/v1/chats/{chat['id']}", x.bob)
    assert h.client.get(path, headers=x.carol["headers"]).status_code == 404


def test_create_requires_invoke_access_and_valid_project() -> None:
    h = TeamHarness()
    x = setup(h, access="private")
    # private 员工别人看不见也调不动：403（Multica CreateChatSession）
    got = api(h, "POST", "/v1/spaces/tsp/chats", x.bob, {"employee_id": x.emp}, status=403)
    assert got["code"] == "team_employee_access_forbidden"
    # 管理员看得见 private 员工，但调用只认所有者
    assert api(h, "POST", "/v1/spaces/tsp/chats", x.carol, {"employee_id": x.emp}, status=403)["code"] == "invocation_not_allowed"
    chat = new_chat(h, x, project_id="tpj", title="hello")
    assert chat["project_id"] == "tpj" and chat["title"] == "hello"
    api(h, "POST", "/v1/spaces/tsp/chats", x.alice, {"employee_id": x.emp, "project_id": "nope"}, status=404)


def test_project_chat_workspace_and_memory_are_private_to_the_project_context() -> None:
    h = TeamHarness()
    x = setup(h)
    resource = api(h, "POST", "/v1/projects/tpj/resources", x.alice,
                   {"kind": "awb", "ref": {"source": "shared"}})
    chat = new_chat(h, x, x.alice, project_id="tpj")
    sent = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "Private draft"})
    with h.ctx.session() as session:
        run = session.get(tm.TeamRun, sent["run_id"])
        service = h.ctx.services["runs"]
        with_project = service._workspace_spec(session, run)
        session.get(tm.TeamChat, chat["id"]).project_id = None
        without_project = service._workspace_spec(session, run)
    assert with_project["resource_id"] == resource["id"]
    for spec in (with_project, without_project):
        assert spec["workspace"].startswith("team-chat-")
        assert spec["memory_scope"].endswith(spec["workspace"])
    assert with_project["workspace"] != without_project["workspace"]


def test_send_enqueues_chat_run_titles_and_queues_followups() -> None:
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x)
    sent = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "  帮我看看这个仓库的测试为什么一直失败，顺便给个修复建议吧  "})
    assert sent["queued"] is False and sent["message"]["role"] == "user" and sent["message"]["run_id"] == sent["run_id"]
    with h.ctx.session() as s:
        run = s.get(tm.TeamRun, sent["run_id"])
        assert (run.kind, run.chat_id, run.trigger_source, run.originator_user_id) == (
            "chat", chat["id"], "chat", x.alice["id"])
        assert s.get(tm.TeamChat, chat["id"]).title == fallback_title("帮我看看这个仓库的测试为什么一直失败，顺便给个修复建议吧")
    second = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "还有这个"})
    assert second["queued"] is True
    pending = api(h, "GET", f"/v1/chats/{chat['id']}/pending", x.alice)
    assert pending["run_id"] == sent["run_id"]
    assert [(q["run_id"], q["content"]) for q in pending["queued"]] == [(second["run_id"], "还有这个")]
    assert {p["run_id"] for p in api(h, "GET", "/v1/spaces/tsp/chats/pending", x.alice)} == {sent["run_id"], second["run_id"]}
    assert api(h, "GET", "/v1/spaces/tsp/chats/pending", x.bob) == []
    # 只有第一轮能领，同一对话串行
    cmds = poll(h)
    assert [c["run"]["run_id"] for c in cmds] == [sent["run_id"]]
    assert cmds[0]["run"]["workspace"]["workspace"].startswith("team-chat-")


def test_submission_replays_one_accepted_message_without_enqueuing_again() -> None:
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x, title="Existing title")
    path = f"/v1/chats/{chat['id']}/messages"
    log, notes = (upload_blob(h, "tsp", x.alice, name) for name in ("log.txt", "notes.txt"))
    request = {"content": "提交一次", "attachment_ids": [log["id"], notes["id"]], "request_id": "submission-one"}
    first = api(h, "POST", path, x.alice, request)
    assert {a["blob_id"] for a in first["message"]["attachments"]} == {log["id"], notes["id"]}
    replay = api(h, "POST", path, x.alice, {**request, "attachment_ids": [notes["id"], log["id"], log["id"]]})
    assert first == replay and not replay["queued"]
    assert [m["id"] for m in api(h, "GET", path, x.alice)["messages"]] == [first["message"]["id"]]
    for changed in ({"content": "别的消息"}, {"content": " 提交一次"}, {"attachment_ids": [log["id"]]},
                    {"content": "", "attachment_ids": []}):
        assert api(h, "POST", path, x.alice, {**request, **changed}, status=409)["code"] == "team_chat_submission_conflict"
    api(h, "POST", path, x.bob, request, status=403)
    api(h, "POST", f"/v1/runs/{first['run_id']}/cancel", x.alice)
    api(h, "PATCH", f"/v1/chats/{chat['id']}/archive", x.alice, {"archived": True})
    api(h, "POST", f"/v1/employees/{x.emp}/archive", x.alice)
    assert not api(h, "GET", path, x.alice)["messages"]
    before = len(h.delivered)
    assert api(h, "POST", path, x.alice, request) == first
    assert len(h.delivered) == before and not api(h, "GET", path, x.alice)["messages"]
    api(h, "DELETE", f"/v1/chats/{chat['id']}", x.alice)
    with h.ctx.session() as s:
        assert s.get(tm.TeamChatSubmission, (chat["id"], request["request_id"])) is None
    api(h, "POST", path, x.alice, request, status=404)


def test_submission_requires_current_invocation_access_even_for_chat_owner() -> None:
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x, x.carol, title="Visible as workspace admin")
    path = f"/v1/chats/{chat['id']}/messages"
    request = {"content": "Approved while access was open", "request_id": "access-changes"}
    api(h, "POST", path, x.carol, request)
    api(h, "PATCH", f"/v1/employees/{x.emp}", x.alice, {"access": "private"})
    assert api(h, "GET", f"/v1/chats/{chat['id']}", x.carol)["can_invoke"] is False
    for content in (request["content"], "Different payload"):
        response = api(h, "POST", path, x.carol, {**request, "content": content}, status=403)
        assert response["code"] == "invocation_not_allowed"


@pytest.mark.parametrize("startup_backfill", [False, True])
def test_legacy_submission_without_a_snapshot_remains_retryable(startup_backfill: bool) -> None:
    from awb_cp.control_store import ControlStore

    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x, title="Legacy receipt")
    path = f"/v1/chats/{chat['id']}/messages"
    request = {"content": "Original", "request_id": "legacy-receipt"}
    first = api(h, "POST", path, x.alice, request)
    with h.ctx.session() as s:
        receipt = s.get(tm.TeamChatSubmission, (chat["id"], request["request_id"]))
        receipt.request_hash = hashlib.sha256(json.dumps([request["content"], []]).encode("utf-8")).hexdigest()
        s.execute(update(tm.TeamChatSubmission).where(tm.TeamChatSubmission.chat_id == chat["id"])
                  .values(message_json=null()))
    retry_request = {**request, "content": " Original ", "attachment_ids": None}
    if startup_backfill:
        ControlStore(engine=h.store.engine)
    else:
        assert api(h, "POST", path, x.alice, retry_request) == first
    api(h, "POST", f"/v1/runs/{first['run_id']}/cancel", x.alice)
    assert api(h, "POST", path, x.alice, retry_request) == first


def test_read_all_marks_only_my_active_chats_and_delivers_a_private_receipt() -> None:
    h = TeamHarness()
    x = setup(h)
    mine, archived, other = [new_chat(h, x, user) for user in (x.alice, x.alice, x.bob)]
    with h.ctx.session() as s:
        s.get(tm.TeamChat, archived["id"]).status = "archived"
        for chat in (mine, archived, other):
            s.add(tm.TeamChatMessage(id=f"reply-{chat['id']}", chat_id=chat["id"], role="assistant",
                                     content="回复", created_at=iso()))
    receipt = api(h, "POST", "/v1/spaces/tsp/chats/read-all", x.alice)
    assert receipt["chat_ids"] == [mine["id"]]
    assert [(user, space, payload["chat_ids"]) for user, space, payload in events(h, type_="chat:read_all")] == [
        (x.alice["id"], "tsp", [mine["id"]])
    ]
    with h.ctx.session() as s:
        assert s.get(tm.TeamChat, mine["id"]).last_read_at == receipt["read_at"]
        assert s.get(tm.TeamChat, archived["id"]).last_read_at is None
        assert s.get(tm.TeamChat, other["id"]).last_read_at is None


def test_send_gates() -> None:
    h = TeamHarness()
    x = setup(h, access="members")
    with h.ctx.session() as s:
        s.get(tm.TeamEmployee, x.emp).access_members_json = [x.bob["id"]]
    chat = new_chat(h, x, x.bob)
    api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.bob, {"content": ""}, status=400)
    # 失去调用权限
    with h.ctx.session() as s:
        s.get(tm.TeamEmployee, x.emp).access_members_json = []
    body = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.bob, {"content": "hi"}, status=403)
    assert body["code"] == "team_chat_access_revoked"  # 连看都看不见了（Multica 的私有员工门）
    with h.ctx.session() as s:
        s.get(tm.TeamEmployee, x.emp).access = "space"
    api(h, "PATCH", f"/v1/chats/{chat['id']}/archive", x.bob, {"archived": True})
    assert api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.bob, {"content": "hi"}, status=409)["code"] == "team_chat_archived"
    api(h, "PATCH", f"/v1/chats/{chat['id']}/archive", x.bob, {"archived": False})
    with h.ctx.session() as s:
        s.get(tm.TeamEmployee, x.emp).archived_at = iso()
    assert api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.bob, {"content": "hi"}, status=409)["code"] == "team_chat_employee_archived"
    assert api(h, "GET", f"/v1/chats/{chat['id']}", x.bob)["employee_archived"] is True


def test_completion_writes_reply_resume_and_unread() -> None:
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x, title="Actual conversation title")
    first = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "q1"})["run_id"]
    poll(h)
    node(h, f"runs/{first}/start", {"work_dir": "/w"})
    node(h, f"runs/{first}/complete", {"output": "**answer**", "session_id": "sdk-1", "work_dir": "/w"})
    msgs = api(h, "GET", f"/v1/chats/{chat['id']}/messages", x.alice)["messages"]
    assert [(m["role"], m["content"]) for m in msgs] == [("user", "q1"), ("assistant", "**answer**")]
    assert msgs[1]["run_id"] == first and msgs[1]["elapsed_ms"] is not None
    view = api(h, "GET", f"/v1/chats/{chat['id']}", x.alice)
    assert view["unread_count"] == 1 and view["last_message"]["role"] == "assistant"
    with h.ctx.session() as s:
        c = s.get(tm.TeamChat, chat["id"])
        assert (c.session_id, c.work_dir) == ("sdk-1", "/w")
    done = next(p for _, _, p in events(h, type_="chat:done") if p["run_id"] == first)
    assert done["status"] == "completed" and done["notification_title"] == "Actual conversation title"
    assert api(h, "POST", f"/v1/chats/{chat['id']}/read", x.alice)["unread_count"] == 0
    # 下一轮接回上次会话
    second = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "q2"})["run_id"]
    cmds = poll(h)
    assert cmds[0]["run"]["run_id"] == second and cmds[0]["run"]["resume"] == {"session_id": "sdk-1", "work_dir": "/w"}


def test_chat_events_carry_space_id_in_payload_but_stay_private() -> None:
    """桌面对话列表只认载荷顶层的 space_id 才会失效重取；事件本身仍只发给主人，不广播给全空间。"""
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x)
    run = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "q1"})["run_id"]
    poll(h)
    node(h, f"runs/{run}/start", {"work_dir": "/w"})
    node(h, f"runs/{run}/complete", {"output": "ok", "session_id": "sdk-1", "work_dir": "/w"})
    done = events(h, type_="chat:done")
    assert done and all(p["space_id"] == "tsp" and p["chat_id"] == chat["id"] for _, _, p in done)
    assert all(user == x.alice["id"] and space == "tsp" for user, space, _ in done)


def test_removed_member_gets_no_chat_events_of_the_space() -> None:
    """移出空间时他名下员工归档、运行随之取消，取消推出的 chat:done 要排在他的 member:removed 之后：投递时他已离开空间房间。"""
    h = TeamHarness()
    x = setup(h)
    emp_user = h.store.create_user(username="emp-b", password="x", kind="ai")
    h.store.assign_user(emp_user["id"], h.default_node["id"])
    with h.ctx.session() as s:
        s.add(tm.TeamEmployee(user_id=emp_user["id"], space_id="tsp", owner_id=x.bob["id"], name="Bea", engine="claude",
                              model="m", access="space", starters_json=[], access_members_json=[], custom_env_json={},
                              mcp_config_json={}, created_at=iso(), updated_at=iso()))
    chat = new_chat(h, x, x.bob, employee_id=emp_user["id"])
    api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.bob, {"content": "q"})
    before = len(h.delivered)
    api(h, "DELETE", f"/v1/spaces/tsp/members/{x.bob['id']}", x.alice)
    seen = [(e["type"], e["user_id"]) for e in h.delivered[before:]]
    removed = seen.index(("member:removed", x.bob["id"]))
    assert ("chat:done", x.bob["id"]) in seen, seen  # 移出时他的运行被取消，确实推了 chat:done
    assert seen.index(("chat:done", x.bob["id"])) > removed, seen


def test_failure_reply_only_after_retries_are_exhausted() -> None:
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x)
    run_id = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "q"})["run_id"]
    poll(h)
    node(h, f"runs/{run_id}/start", {})
    node(h, f"runs/{run_id}/fail", {"failure_reason": "timeout", "error": "slow"})
    with h.ctx.session() as s:
        retry = s.query(tm.TeamRun).filter(tm.TeamRun.retry_of_run_id == run_id).one().id
        msgs = s.query(tm.TeamChatMessage).filter(tm.TeamChatMessage.chat_id == chat["id"]).all()
        assert [(m.role, m.run_id) for m in msgs] == [("user", retry)]  # 输入挪给重试，没有失败回复
    poll(h)
    node(h, f"runs/{retry}/start", {})
    node(h, f"runs/{retry}/fail", {"failure_reason": "timeout", "error": "slow again"})
    msgs = api(h, "GET", f"/v1/chats/{chat['id']}/messages", x.alice)["messages"]
    assert msgs[-1]["role"] == "assistant" and msgs[-1]["failure_reason"] == "timeout"
    assert msgs[-1]["content"] == "slow again"

    # 失败卡片上的「重试」：重跑这一轮，回复接在后面
    rerun = api(h, "POST", f"/v1/runs/{retry}/retry", x.alice, {"fresh": False})["run_id"]
    assert api(h, "GET", f"/v1/chats/{chat['id']}/pending", x.alice)["run_id"] == rerun
    poll(h)
    node(h, f"runs/{rerun}/start", {})
    node(h, f"runs/{rerun}/complete", {"output": "ok"})
    msgs = api(h, "GET", f"/v1/chats/{chat['id']}/messages", x.alice)["messages"]
    assert [(m["role"], m["content"]) for m in msgs][-2:] == [("assistant", "slow again"), ("assistant", "ok")]


def test_stop_restores_unstarted_input_and_stopped_reply_when_output_exists() -> None:
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x)
    run_id = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "draft me"})["run_id"]
    api(h, "POST", f"/v1/runs/{run_id}/cancel", x.alice)
    assert api(h, "GET", f"/v1/chats/{chat['id']}/messages", x.alice)["messages"] == []
    done = [p for _, _, p in events(h, type_="chat:done") if p["run_id"] == run_id][0]
    assert done["restored"][0]["content"] == "draft me"
    # 已经有执行记录：保留用户消息，写 Stopped.
    run2 = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "work"})["run_id"]
    poll(h)
    node(h, f"runs/{run2}/start", {})
    tool_output(h, run2)
    api(h, "POST", f"/v1/runs/{run2}/cancel", x.alice)
    msgs = api(h, "GET", f"/v1/chats/{chat['id']}/messages", x.alice)["messages"]
    assert [(m["role"], m["content"]) for m in msgs] == [("user", "work"), ("assistant", "Stopped.")]


def test_draft_restore_is_durable_until_consumed() -> None:
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x)
    run_id = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "late draft"})["run_id"]
    api(h, "POST", f"/v1/runs/{run_id}/cancel", x.alice)
    done = [p for _, _, p in events(h, type_="chat:done") if p["run_id"] == run_id][0]
    rid = done["restored"][0]["id"]
    # 桌面没来得及放进输入框：重新打开对话还能取到，取多少次都在
    for _ in range(2):
        got = api(h, "GET", f"/v1/chats/{chat['id']}/draft-restores", x.alice)["restores"]
        assert [(r["id"], r["content"], r["run_id"]) for r in got] == [(rid, "late draft", run_id)]
    # 别人的对话看不到
    api(h, "GET", f"/v1/chats/{chat['id']}/draft-restores", x.bob, status=403)
    # 放进输入框后消费掉，重复消费不报错
    api(h, "DELETE", f"/v1/chats/{chat['id']}/draft-restores/{rid}", x.alice)
    api(h, "DELETE", f"/v1/chats/{chat['id']}/draft-restores/{rid}", x.alice)
    assert api(h, "GET", f"/v1/chats/{chat['id']}/draft-restores", x.alice)["restores"] == []
    # 已有执行记录的取消不产生待恢复输入；排队中取消的内容已随响应返回，也不留记录
    run2 = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "work"})["run_id"]
    poll(h)
    node(h, f"runs/{run2}/start", {})
    tool_output(h, run2)
    queued = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "queued"})["run_id"]
    api(h, "DELETE", f"/v1/chats/{chat['id']}/queued?run_id={queued}", x.alice)
    api(h, "POST", f"/v1/runs/{run2}/cancel", x.alice)
    assert api(h, "GET", f"/v1/chats/{chat['id']}/draft-restores", x.alice)["restores"] == []


def upload_blob(h, space_id: str, user: dict, filename: str = "log.txt") -> dict:
    r = h.client.post(f"/team/v1/spaces/{space_id}/blobs", content=b"data",
                      headers={**user["headers"], "X-Filename": filename, "Content-Type": "text/plain"})
    assert r.status_code == 200, r.text
    return r.json()["result"]


def test_send_accepts_attachment_only_message() -> None:
    """正文可以为空，长文本粘贴折成 pasted-text.txt 后就是这种消息（照 Solo 输入框的判空）。"""
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x)
    blob = upload_blob(h, "tsp", x.alice)
    sent = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice,
               {"content": "", "attachment_ids": [blob["id"]]})
    assert sent["message"]["content"] == ""
    assert [a["blob_id"] for a in sent["message"]["attachments"]] == [blob["id"]]
    with h.ctx.session() as s:
        assert s.get(tm.TeamRun, sent["run_id"]) is not None
    # 正文和附件都没有仍然拒绝
    api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "   "}, status=400)


def test_stop_restores_attachments_with_the_draft() -> None:
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x)
    blob = upload_blob(h, "tsp", x.alice)
    run_id = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice,
                 {"content": "看图", "attachment_ids": [blob["id"]]})["run_id"]
    api(h, "POST", f"/v1/runs/{run_id}/cancel", x.alice)
    done = [p for _, _, p in events(h, type_="chat:done") if p["run_id"] == run_id][0]
    assert [(a["blob_id"], a["filename"]) for a in done["restored"][0]["attachments"]] == [(blob["id"], "log.txt")]
    got = api(h, "GET", f"/v1/chats/{chat['id']}/draft-restores", x.alice)["restores"]
    assert [(r["content"], [a["blob_id"] for a in r["attachments"]]) for r in got] == [("看图", [blob["id"]])]


def test_cancel_queued_returns_attachments_for_restore() -> None:
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x)
    head = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "a"})["run_id"]
    blob = upload_blob(h, "tsp", x.alice, "spec.pdf")
    b = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice,
            {"content": "", "attachment_ids": [blob["id"]]})["run_id"]
    out = api(h, "DELETE", f"/v1/chats/{chat['id']}/queued?run_id={b}", x.alice)["cancelled"]
    assert [(i["run_id"], i["content"], [a["blob_id"] for a in i["attachments"]]) for i in out] == [
        (b, "", [blob["id"]])]


def test_cancel_queued_returns_contents_for_restore() -> None:
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x)
    head = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "a"})["run_id"]
    b = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "b"})["run_id"]
    c = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "c"})["run_id"]
    out = api(h, "DELETE", f"/v1/chats/{chat['id']}/queued?run_id={b}", x.alice)["cancelled"]
    assert [(i["run_id"], i["content"]) for i in out] == [(b, "b")]
    api(h, "DELETE", f"/v1/chats/{chat['id']}/queued?run_id={b}", x.alice, status=409)
    out = api(h, "DELETE", f"/v1/chats/{chat['id']}/queued", x.alice)["cancelled"]
    assert [i["content"] for i in out] == ["c"]
    assert [m["content"] for m in api(h, "GET", f"/v1/chats/{chat['id']}/messages", x.alice)["messages"]] == ["a"]
    with h.ctx.session() as s:
        assert s.get(tm.TeamRun, head).status == "queued" and s.get(tm.TeamRun, c).status == "cancelled"


def test_prioritize_queued_moves_it_to_the_front_and_names_the_run_to_stop() -> None:
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x)
    head = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "a"})["run_id"]
    b = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "b"})["run_id"]
    c = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "c"})["run_id"]
    # 当前一轮还没领出去：没有可替换的，409
    api(h, "POST", f"/v1/chats/{chat['id']}/queued/{c}/prioritize", x.alice, status=409)
    poll(h)
    # 领出去的不是排队项；别人的对话 403
    api(h, "POST", f"/v1/chats/{chat['id']}/queued/{head}/prioritize", x.alice, status=409)
    api(h, "POST", f"/v1/chats/{chat['id']}/queued/{c}/prioritize", x.bob, status=403)
    got = api(h, "POST", f"/v1/chats/{chat['id']}/queued/{c}/prioritize", x.alice)
    assert got == {"run_id": c, "active_run_id": head}
    pending = api(h, "GET", f"/v1/chats/{chat['id']}/pending", x.alice)
    assert pending["run_id"] == head and [q["run_id"] for q in pending["queued"]] == [c, b]
    # 再引导 b：b 到最前，c 退回普通优先级但仍排在 b 后面
    api(h, "POST", f"/v1/chats/{chat['id']}/queued/{b}/prioritize", x.alice)
    assert [q["run_id"] for q in api(h, "GET", f"/v1/chats/{chat['id']}/pending", x.alice)["queued"]] == [b, c]
    # 停掉当前一轮后，被提前的 b 先被领取，c 继续排队
    api(h, "POST", f"/v1/runs/{head}/cancel", x.alice)
    assert [c_["run"]["run_id"] for c_ in poll(h)] == [b]
    pending = api(h, "GET", f"/v1/chats/{chat['id']}/pending", x.alice)
    assert pending["run_id"] == b and [q["run_id"] for q in pending["queued"]] == [c]


def test_rename_project_pin_archive_delete() -> None:
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x)
    cid = chat["id"]
    api(h, "PATCH", f"/v1/chats/{cid}", x.alice, {"title": "x", "project_id": None}, status=400)
    assert api(h, "PATCH", f"/v1/chats/{cid}", x.alice, {"title": " New "})["title"] == "New"
    assert api(h, "PATCH", f"/v1/chats/{cid}", x.alice, {"project_id": "tpj"})["project_id"] == "tpj"
    assert api(h, "PATCH", f"/v1/chats/{cid}", x.alice, {"project_id": None})["project_id"] is None
    assert api(h, "PATCH", f"/v1/chats/{cid}/pin", x.alice, {"pinned": True})["pinned"] is True
    assert api(h, "PATCH", f"/v1/chats/{cid}/archive", x.alice, {"archived": True})["status"] == "archived"
    assert api(h, "GET", "/v1/spaces/tsp/chats", x.alice) == []
    assert [c["id"] for c in api(h, "GET", "/v1/spaces/tsp/chats?status=all", x.alice)] == [cid]
    api(h, "POST", f"/v1/chats/{cid}/messages", x.alice, {"content": "q"}, status=409)
    api(h, "PATCH", f"/v1/chats/{cid}/archive", x.alice, {"archived": False})
    run_id = api(h, "POST", f"/v1/chats/{cid}/messages", x.alice, {"content": "q"})["run_id"]
    api(h, "DELETE", f"/v1/chats/{cid}", x.alice)
    api(h, "GET", f"/v1/chats/{cid}", x.alice, status=404)
    with h.ctx.session() as s:
        assert s.get(tm.TeamRun, run_id).status == "cancelled"
        assert s.query(tm.TeamChatMessage).filter(tm.TeamChatMessage.chat_id == cid).count() == 0
    assert any(p == {"chat_id": cid} for _, _, p in events(h, type_="chat:session_deleted"))


def test_unread_count_sums_assistant_replies_across_own_active_chats() -> None:
    h = TeamHarness()
    x = setup(h)
    url = "/v1/spaces/tsp/chats/unread-count"
    assert api(h, "GET", url, x.alice) == {"count": 0, "by_chat": {}}
    c1, c2 = new_chat(h, x)["id"], new_chat(h, x)["id"]
    _answer(h, x, {"id": c1}, "q1", "a1")
    _answer(h, x, {"id": c1}, "q2", "a2")
    _answer(h, x, {"id": c2}, "q3", "a3")
    assert api(h, "GET", url, x.alice) == {"count": 3, "by_chat": {c1: 2, c2: 1}}
    assert api(h, "GET", "/v1/chats/unread-summary", x.alice) == {"tsp": 3}
    # 别人看不到我的对话未读
    assert api(h, "GET", url, x.bob) == {"count": 0, "by_chat": {}}
    assert api(h, "GET", "/v1/chats/unread-summary", x.bob) == {}
    api(h, "POST", f"/v1/chats/{c1}/read", x.alice)
    assert api(h, "GET", url, x.alice) == {"count": 1, "by_chat": {c2: 1}}
    # 归档的对话不计入
    api(h, "PATCH", f"/v1/chats/{c2}/archive", x.alice, {"archived": True})
    assert api(h, "GET", url, x.alice) == {"count": 0, "by_chat": {}}
    assert api(h, "GET", "/v1/chats/unread-summary", x.alice) == {}


def test_messages_pagination() -> None:
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x)
    with h.ctx.session() as s:
        for i in range(5):
            s.add(tm.TeamChatMessage(id=f"tcmsg_{i}", chat_id=chat["id"], role="user", content=str(i),
                                     created_at=f"2026-01-01T00:00:0{i}.000001Z"))
    page = api(h, "GET", f"/v1/chats/{chat['id']}/messages?limit=2", x.alice)
    assert [m["content"] for m in page["messages"]] == ["3", "4"] and page["has_more"]
    page = api(h, "GET", f"/v1/chats/{chat['id']}/messages?limit=2&before={page['next_cursor']}", x.alice)
    assert [m["content"] for m in page["messages"]] == ["1", "2"]
    page = api(h, "GET", f"/v1/chats/{chat['id']}/messages?limit=2&before={page['next_cursor']}", x.alice)
    assert [m["content"] for m in page["messages"]] == ["0"] and not page["has_more"]


def test_llm_title_replaces_fallback_unless_renamed() -> None:
    h = TeamHarness(node_handler=lambda node_id, method, params: {"text": "修复 登录 问题"})
    x = setup(h)
    chat = new_chat(h, x)
    svc = h.ctx.services["chat"]
    api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "登录老是失败"})
    for t in __import__("threading").enumerate():
        if t.name == "team-chat-title":
            t.join(5)
    assert api(h, "GET", f"/v1/chats/{chat['id']}", x.alice)["title"] == "修复 登录 问题"
    calls = [c for c in h.node_calls if c[1] == "team_oneshot"]
    assert calls and calls[0][2]["user_id"] == x.emp and calls[0][2]["engine"] == "claude"
    # 期间被手动改名：不覆盖
    assert svc.generate_title(chat["id"], x.emp, "claude", "旧标题", "x", "zh-CN") is False


def test_issue_reference_marks_chat_and_titles_it() -> None:
    h = TeamHarness(node_handler=lambda node_id, method, params: {"text": "总结任务"})
    x = setup(h)
    chat = new_chat(h, x)
    assert chat["issue_id"] is None
    content = "[S-16 示例运行](mention://issue/tis16)\n\n总结这个任务"
    api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": content})
    for t in __import__("threading").enumerate():
        if t.name == "team-chat-title":
            t.join(5)
    view = api(h, "GET", f"/v1/chats/{chat['id']}", x.alice)
    assert view["issue_id"] == "tis16"
    assert [c["issue_id"] for c in api(h, "GET", "/v1/spaces/tsp/chats", x.alice)] == ["tis16"]
    # 标题照常按用户原话起（AI 起名的结果），不用任务名：同一任务下的多段对话要能分辨
    assert view["title"] == "总结任务"
    prompts = [c[2]["prompt"] for c in h.node_calls if c[1] == "team_oneshot"]
    assert prompts and "S-16 示例运行" in prompts[-1] and "总结这个任务" in prompts[-1]
    # 普通消息里的提及：起标题看到的是名字，不是 mention:// 链接
    assert fallback_title("看看 [S-1](mention://issue/x1) 吧") == "看看 S-1 吧"
    assert fallback_title(content) == "总结这个任务"
    assert fallback_title("[S-1](mention://issue/x1) [@Eve](mention://employee/e1)") == "S-1 Eve"
    assert fallback_title(f"{content}\n第二行不进标题") == "总结这个任务"
    assert fallback_title("# 看 [文档](https://example.com)  ```code```\n第二行") == "看 文档"
    assert fallback_title("🧪" * 31) == "🧪" * 29 + "…"
    # 引用不在开头 / 不是任务：不算
    other = new_chat(h, x)
    api(h, "POST", f"/v1/chats/{other['id']}/messages", x.alice, {"content": "看看 [S-1](mention://issue/x1)"})
    assert api(h, "GET", f"/v1/chats/{other['id']}", x.alice)["issue_id"] is None


def test_selected_skill_stays_out_of_the_title() -> None:
    """标题不带 slash:// 链接，技能写成 `/名`。"""
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x)
    api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "用 [/lint](slash://skill/tsk) 看看"})
    assert api(h, "GET", f"/v1/chats/{chat['id']}", x.alice)["title"] == "用 /lint 看看"
    assert plain_mentions("[/lint](slash://skill/tsk) 和 [@Eve](mention://employee/e1)") == "/lint 和 Eve"


def test_title_output_is_validated_like_solo() -> None:
    # 与 Solo validateTitleOutput 同口径：去成对引号、拒元信息前缀 / 角色标签 / 多行 / 指令回声 / 超 40 字
    assert validate_title_output('"修复登录问题"') == "修复登录问题"
    assert validate_title_output("「修复登录问题」") == "修复登录问题"
    assert validate_title_output("  Fix   login  ") == "Fix login"
    assert validate_title_output("标题：修复登录问题") is None
    assert validate_title_output("Here is the title: Fix login") is None
    assert validate_title_output("User: 登录老是失败") is None
    assert validate_title_output("修复\n登录") is None
    assert validate_title_output("生成简洁中文标题。") is None
    assert validate_title_output("Generate a concise title.") is None
    assert validate_title_output("a" * 41) is None
    assert validate_title_output("a" * 40) == "a" * 40
    assert validate_title_output(None) is None
    assert normalize_auto_title("  a\n b  ") == "a b"
    assert normalize_auto_title("字" * 50) == "字" * 40


def test_chat_tools_only_read_current_chat() -> None:
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x)
    other = new_chat(h, x)
    run_id = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "hello"})["run_id"]
    token = poll(h)[0]["run"]["run_token"]

    def tool(name, args):
        return h.client.post("/team/node/v1/tool", json={"token": token, "name": name, "args": args},
                             headers=h.default_node["headers"])

    r = tool("chat_history", {})
    assert r.status_code == 200, r.text
    assert [m["content"] for m in r.json()["result"]["messages"]] == ["hello"]
    assert tool("chat_thread", {}).json()["result"]["chat_id"] == chat["id"]
    assert tool("chat_thread", {"id": other["id"]}).status_code == 403
    # 对话里 attachment_upload 的文件挂到这次回复上
    r = tool("attachment_upload", {"content": "report", "filename": "r.txt"})
    assert r.status_code == 200, r.text
    node(h, f"runs/{run_id}/start", {})
    node(h, f"runs/{run_id}/complete", {"output": "see file"})
    reply = api(h, "GET", f"/v1/chats/{chat['id']}/messages", x.alice)["messages"][-1]
    assert reply["role"] == "assistant" and [a["filename"] for a in reply["attachments"]] == ["r.txt"]


def test_direct_chat_requester_stays_on_the_issue_after_run_history_is_removed() -> None:
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x, x.bob, title="Request a new issue")
    sent = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.bob, {"content": "Create an issue for me"})
    token = poll(h)[0]["run"]["run_token"]

    def tool(name, args):
        response = h.client.post("/team/node/v1/tool", json={"token": token, "name": name, "args": args},
                                 headers=h.default_node["headers"])
        assert response.status_code == 200, response.text
        return response.json()["result"]

    created = tool("issue_create", {"title": "Requested in chat"})
    assert (created["creator_id"], created["requester_id"]) == (x.emp, x.bob["id"])
    assert [r["id"] for r in tool("issue_list", {"created_by_user_id": x.bob["id"]})["issues"]] == [created["id"]]
    with h.ctx.session() as s:
        source = s.get(tm.TeamRun, sent["run_id"])
        source.context_json = {}
    automatic = tool("issue_create", {"title": "No direct input evidence"})
    assert automatic["requester_id"] is None
    with h.ctx.session() as s:
        s.delete(s.get(tm.TeamRun, sent["run_id"]))
    detail = api(h, "GET", f"/v1/issues/{created['id']}", x.bob)
    assert detail["requester_id"] == x.bob["id"]
    mine = api(h, "GET", "/v1/spaces/tsp/my-issues?scope=created", x.bob)
    assert [r["id"] for r in mine["issues"]] == [created["id"]]
    assert api(h, "GET", "/v1/spaces/tsp/my-issues?scope=created", x.alice)["issues"] == []


def test_reply_image_shown_inline_is_not_attached_again() -> None:
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x)
    run_id = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "hello"})["run_id"]
    token = poll(h)[0]["run"]["run_token"]

    def tool(name, args):
        return h.client.post("/team/node/v1/tool", json={"token": token, "name": name, "args": args},
                             headers=h.default_node["headers"])

    cat = tool("attachment_upload", {"content": "cat", "filename": "cat.png", "content_type": "image/png"}).json()["result"]["blob_id"]
    notes = tool("attachment_upload", {"content": "note", "filename": "notes.txt"}).json()["result"]["blob_id"]
    node(h, f"runs/{run_id}/start", {})
    node(h, f"runs/{run_id}/complete", {"output": f"![猫](attachment://{cat})"})
    reply = api(h, "GET", f"/v1/chats/{chat['id']}/messages", x.alice)["messages"][-1]
    # 图已经内联在正文里，只剩没被引用的文件挂卡片
    assert f"attachment://{cat}" in reply["content"]
    assert [(a["filename"], a["blob_id"]) for a in reply["attachments"]] == [("notes.txt", notes)]


def test_reply_only_claims_files_from_its_own_run_not_a_concurrent_private_chat() -> None:
    """同一名员工同时在跑 alice 和 bob 的私聊：alice 那轮先完成时，不能把 bob 那轮刚传的文件认领成自己的附件。"""
    h = TeamHarness()
    x = setup(h)
    a_chat, b_chat = new_chat(h, x), new_chat(h, x, x.bob)
    a_run = api(h, "POST", f"/v1/chats/{a_chat['id']}/messages", x.alice, {"content": "a"})["run_id"]
    b_run = api(h, "POST", f"/v1/chats/{b_chat['id']}/messages", x.bob, {"content": "b"})["run_id"]
    tokens = {c["run"]["run_id"]: c["run"]["run_token"] for c in poll(h) if c.get("type") == "run"}

    def upload(run_id, name):
        r = h.client.post("/team/node/v1/tool", json={"token": tokens[run_id], "name": "attachment_upload",
                                                       "args": {"content": name, "filename": name}},
                          headers=h.default_node["headers"])
        assert r.status_code == 200, r.text

    upload(a_run, "alice.txt")
    upload(b_run, "bob-private.txt")
    for run_id, user, chat in ((a_run, x.alice, a_chat), (b_run, x.bob, b_chat)):
        node(h, f"runs/{run_id}/start", {})
        node(h, f"runs/{run_id}/complete", {"output": "done"})
    a_reply = api(h, "GET", f"/v1/chats/{a_chat['id']}/messages", x.alice)["messages"][-1]
    b_reply = api(h, "GET", f"/v1/chats/{b_chat['id']}/messages", x.bob)["messages"][-1]
    assert [a["filename"] for a in a_reply["attachments"]] == ["alice.txt"]
    assert [a["filename"] for a in b_reply["attachments"]] == ["bob-private.txt"]


def test_space_runs_include_only_own_chat_runs_when_asked() -> None:
    h = TeamHarness()
    x = setup(h)
    mine = new_chat(h, x, title="排查测试")
    my_run = api(h, "POST", f"/v1/chats/{mine['id']}/messages", x.alice, {"content": "q"})["run_id"]
    theirs = new_chat(h, x, x.bob)
    their_run = api(h, "POST", f"/v1/chats/{theirs['id']}/messages", x.bob, {"content": "q"})["run_id"]
    base = f"/v1/spaces/tsp/runs?employee_id={x.emp}"
    # 默认不列私聊运行（任务页等旧调用方不变）
    assert api(h, "GET", base, x.alice) == []
    rows = api(h, "GET", f"{base}&include_chats=true", x.alice)
    assert [(r["id"], r["kind"], r["chat_title"]) for r in rows] == [(my_run, "chat", "排查测试")]
    assert [r["id"] for r in api(h, "GET", f"{base}&include_chats=true", x.bob)] == [their_run]
    # 管理员也看不到别人的私聊运行
    assert api(h, "GET", f"{base}&include_chats=true", x.carol) == []


def test_space_runs_carry_issue_identifier_and_title() -> None:
    h = TeamHarness()
    x = setup(h)
    with h.ctx.session() as s:
        s.add(tm.TeamIssue(id="tis7", space_id="tsp", number=7, title="修登录", status="todo", priority="none",
                           creator_type="member", creator_id=x.alice["id"], properties_json={},
                           last_activity_at=iso(), created_at=iso(), updated_at=iso()))
        for rid, issue_id in (("trun-issue", "tis7"), ("trun-gone", "tis-deleted"), ("trun-none", None)):
            s.add(tm.TeamRun(id=rid, space_id="tsp", employee_id=x.emp, kind="issue" if issue_id else "quick",
                             issue_id=issue_id, status="completed", trigger_source="assign",
                             coalesced_comment_ids_json=[], delivered_comment_ids_json=[], context_json={},
                             issue_snapshot_json={}, engine="claude", model="m", created_at=iso()))
    rows = {r["id"]: r for r in api(h, "GET", f"/v1/spaces/tsp/runs?employee_id={x.emp}", x.alice)}
    # 运行列表一次带齐任务编号和标题，客户端不用逐个取任务；任务已删或没有任务时是 null
    assert (rows["trun-issue"]["issue_identifier"], rows["trun-issue"]["issue_title"]) == ("S-7", "修登录")
    assert (rows["trun-gone"]["issue_identifier"], rows["trun-gone"]["issue_title"]) == (None, None)
    assert (rows["trun-none"]["issue_identifier"], rows["trun-none"]["issue_title"]) == (None, None)


def _join_quick_actions() -> None:
    import threading
    for t in threading.enumerate():
        if t.name == "team-chat-quick-actions":
            t.join(5)


def _answer(h, x, chat, content="q", output="answer"):
    run_id = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": content})["run_id"]
    poll(h)
    node(h, f"runs/{run_id}/start", {"work_dir": "/w"})
    node(h, f"runs/{run_id}/complete", {"output": output, "session_id": "sdk-1", "work_dir": "/w"})
    _join_quick_actions()
    return run_id


def test_next_prompt_prediction_after_reply() -> None:
    from awb_cp.team.chat import parse_quick_actions

    replies = iter([
        "```json\n" '{"actions":[{"label":"看测试","prompt":"帮我看看 test_x 为什么失败"},'
        '{"label":"看测试","prompt":"重复"},{"label":"  改   配置 ","prompt":"","primary":true},'
        '{"label":"再来","prompt":"p"},{"label":"第四个","prompt":"p"}]}' "\n```",
    ])
    prompts: list[str] = []

    def handler(node_id, method, params):
        if "predict what the user will type next" not in str(params.get("prompt")):
            return {"text": "标题"}
        prompts.append(params["prompt"])
        reply = next(replies)
        if isinstance(reply, Exception):
            raise reply
        return {"text": reply}

    h = TeamHarness(node_handler=handler)
    x = setup(h)
    chat = new_chat(h, x)
    _answer(h, x, chat, "登录老是失败，帮我查查", "看了一下，是 test_x 在 CI 上超时")
    (done,) = [p for _, _, p in events(h, type_="chat:done")]
    assert done["quick_actions_pending"] is True
    reply = api(h, "GET", f"/v1/chats/{chat['id']}/messages", x.alice)["messages"][-1]
    # 清洗：只留第一条、label 压空白、prompt 缺省用 label、primary 补上
    assert reply["quick_actions"] == [{"label": "看测试", "prompt": "帮我看看 test_x 为什么失败", "primary": True}]
    (qa,) = [p for _, _, p in events(h, type_="chat:quick_actions")]
    assert qa["message_id"] == reply["id"] and qa["failed"] is False and len(qa["quick_actions"]) == 1
    # 提示词带对话、语言规则；以数字员工身份、它的引擎调辅助模型
    assert "[user]: 登录老是失败" in prompts[0] and "[agent]: 看了一下" in prompts[0] and "LANGUAGE RULE" in prompts[0]
    call = [c for c in h.node_calls if "predict what the user will type next" in str(c[2].get("prompt"))][0]
    assert call[1] == "team_oneshot" and call[2]["user_id"] == x.emp and call[2]["engine"] == "claude"
    # 解析宽松：裸数组、前面有话的方括号
    assert [a["label"] for a in parse_quick_actions('好的：[{"label":"A"}]')] == ["A"]
    assert parse_quick_actions("") == [] and parse_quick_actions("{}") == []


def test_regenerate_quick_actions_for_the_latest_reply() -> None:
    """手动重新生成（Multica regenerate）：只对最新一条正常回复；生成失败推 failed=True；有一轮在跑时 409。"""
    replies = iter(['{"actions":[{"label":"第一次"}]}', '{"actions":[{"label":"第二次"}]}', "not json"])

    def handler(node_id, method, params):
        if "predict what the user will type next" not in str(params.get("prompt")):
            return {"text": "标题"}
        return {"text": next(replies)}

    h = TeamHarness(node_handler=handler)
    x = setup(h)
    chat = new_chat(h, x)
    _answer(h, x, chat, "q1", "a1")
    first = api(h, "GET", f"/v1/chats/{chat['id']}/messages", x.alice)["messages"][-1]
    path = f"/v1/chats/{chat['id']}/quick-actions/regenerate"
    api(h, "POST", path, x.alice, {"message_id": first["id"]})
    _join_quick_actions()
    reply = api(h, "GET", f"/v1/chats/{chat['id']}/messages", x.alice)["messages"][-1]
    assert [a["label"] for a in reply["quick_actions"]] == ["第二次"]
    api(h, "POST", path, x.alice, {"message_id": first["id"]})
    _join_quick_actions()
    last = [p for _, _, p in events(h, type_="chat:quick_actions")][-1]
    assert last["failed"] is True and [a["label"] for a in last["quick_actions"]] == ["第二次"]  # 失败不清掉原来的
    assert api(h, "POST", path, x.bob, {"message_id": first["id"]}, status=403)["code"] == "team_chat_forbidden"
    run_id = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "q2"})["run_id"]
    assert api(h, "POST", path, x.alice, {"message_id": first["id"]}, status=409)["code"] == \
        "team_chat_quick_actions_busy"
    assert run_id


def test_failed_reply_gets_no_quick_actions() -> None:
    h = TeamHarness(node_handler=lambda node_id, method, params: {"text": '{"actions":[{"label":"x"}]}'})
    x = setup(h)
    chat = new_chat(h, x)
    run_id = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "q"})["run_id"]
    for _ in range(2):  # 第一次失败会自动重试
        poll(h)
        with h.ctx.session() as s:
            run_id = s.query(tm.TeamRun).filter(tm.TeamRun.chat_id == chat["id"]).order_by(
                tm.TeamRun.created_at.desc()).first().id
        node(h, f"runs/{run_id}/start", {})
        node(h, f"runs/{run_id}/fail", {"failure_reason": "timeout", "error": "slow"})
    _join_quick_actions()
    assert all(p.get("quick_actions_pending") is False for _, _, p in events(h, type_="chat:done"))
    assert not [c for c in h.node_calls if "predict what the user will type next" in str(c[2].get("prompt"))]
    reply = api(h, "GET", f"/v1/chats/{chat['id']}/messages", x.alice)["messages"][-1]
    assert reply["failure_reason"] == "timeout" and reply["quick_actions"] == []


def test_pinned_employees_per_user_and_space() -> None:
    h = TeamHarness()
    x = setup(h)
    base = "/v1/spaces/tsp/chat-pinned-employees"
    assert api(h, "GET", base, x.alice) == []
    assert api(h, "POST", base, x.alice, {"employee_id": x.emp})["employee_id"] == x.emp
    api(h, "POST", base, x.alice, {"employee_id": x.emp})  # 幂等
    assert [p["employee_id"] for p in api(h, "GET", base, x.alice)] == [x.emp]
    assert api(h, "GET", base, x.bob) == []  # 每人一组
    api(h, "POST", base, x.alice, {"employee_id": "nope"}, status=404)
    # 最多 5 个
    extra = []
    for n in range(5):
        u = h.store.create_user(username=f"emp-p{n}", password="x", kind="ai")
        with h.ctx.session() as s:
            s.add(tm.TeamEmployee(user_id=u["id"], space_id="tsp", owner_id=x.alice["id"], name=f"E{n}",
                                  engine="codex", model="m", access="space", starters_json=[], access_members_json=[],
                                  custom_env_json={}, mcp_config_json={}, created_at=iso(),
                                  updated_at=iso()))
        extra.append(u["id"])
    for emp in extra[:4]:
        api(h, "POST", base, x.alice, {"employee_id": emp})
    assert api(h, "POST", base, x.alice, {"employee_id": extra[4]}, status=400)["code"] == "team_chat_pin_limit"
    assert [p["employee_id"] for p in api(h, "GET", base, x.alice)] == [x.emp, *extra[:4]]
    # 归档 / 调不动了：列表里不再出现
    with h.ctx.session() as s:
        s.get(tm.TeamEmployee, extra[0]).archived_at = iso()
    assert extra[0] not in {p["employee_id"] for p in api(h, "GET", base, x.alice)}
    # 上限按列表里看得见的行算：归档一个之后还能再置顶，不会卡在「已达上限」
    assert api(h, "POST", base, x.alice, {"employee_id": extra[4]})["employee_id"] == extra[4]
    with h.ctx.session() as s:
        assert s.get(tm.TeamChatPinnedEmployee, ("tsp", x.alice["id"], extra[0])) is None
    api(h, "DELETE", f"{base}/{x.emp}", x.alice)
    assert x.emp not in {p["employee_id"] for p in api(h, "GET", base, x.alice)}
    api(h, "GET", "/v1/spaces/tsp/chat-pinned-employees", h.add_user("zed"), status=404)


def test_pin_employee_race_is_idempotent(monkeypatch) -> None:
    """并发的另一次置顶刚插入过：这次撞主键当作已置顶，回已有那条，不冒 500。"""
    from awb_cp.team import chat

    h = TeamHarness()
    x = setup(h)
    base = "/v1/spaces/tsp/chat-pinned-employees"
    first = api(h, "POST", base, x.alice, {"employee_id": x.emp})
    monkeypatch.setattr(chat, "_pinned", lambda *_: [])  # 查的时候还没有，插的时候撞了
    again = api(h, "POST", base, x.alice, {"employee_id": x.emp})
    assert again == first
    monkeypatch.undo()
    assert [p["employee_id"] for p in api(h, "GET", base, x.alice)] == [x.emp]


def test_pending_list_flags_a_run_waiting_for_an_answer() -> None:
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x)
    sent = api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "帮我改一下"})
    rows = lambda: {p["run_id"]: p["awaiting"] for p in api(h, "GET", "/v1/spaces/tsp/chats/pending", x.alice)}
    assert rows() == {sent["run_id"]: False}
    with h.ctx.session() as s:
        generation = s.get(tm.TeamChat, chat["id"]).generation
        s.add(tm.TeamChatInteraction(id="tci_wait", chat_id=chat["id"], run_id=sent["run_id"], generation=generation,
                                     request_key="ask-1", request_id_json="ask-1", kind="ask_user", request_json={},
                                     status="pending", created_at=iso()))
    assert rows() == {sent["run_id"]: True}
    with h.ctx.session() as s:
        s.get(tm.TeamChatInteraction, "tci_wait").status = "replied"
    assert rows() == {sent["run_id"]: False}


def test_regenerate_title_returns_a_title_and_leaves_the_chat_alone() -> None:
    h = TeamHarness(node_handler=lambda node_id, method, params: {"text": "修复 登录 问题"})
    x = setup(h)
    chat = new_chat(h, x, title="旧标题")
    api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "登录老是失败"})
    got = api(h, "POST", f"/v1/chats/{chat['id']}/title/regenerate", x.alice)
    assert got == {"title": "修复 登录 问题", "reason": None}
    assert api(h, "GET", f"/v1/chats/{chat['id']}", x.alice)["title"] == "旧标题"
    prompts = [c[2]["prompt"] for c in h.node_calls if c[1] == "team_oneshot" and "conversation below" in c[2]["prompt"]]
    assert prompts and "User: 登录老是失败" in prompts[-1] and "Write the title in Simplified Chinese." in prompts[-1]
    api(h, "POST", f"/v1/chats/{chat['id']}/title/regenerate", x.bob, status=403)


def test_failed_reply_can_be_dismissed_and_the_list_dot_clears() -> None:
    """W-1024：最后一轮失败时列表红点（last_message.failure_reason）由服务端派生；
    忽略这条失败回复后红点熄灭、消息本身保留并标记已忽略，只有对话主人能忽略，只认失败回复。"""
    h = TeamHarness()
    x = setup(h)
    chat = new_chat(h, x)
    cid = chat["id"]
    run_id = api(h, "POST", f"/v1/chats/{cid}/messages", x.alice, {"content": "q"})["run_id"]
    poll(h)
    node(h, f"runs/{run_id}/start", {})
    node(h, f"runs/{run_id}/fail", {"failure_reason": "timeout", "error": "slow"})
    with h.ctx.session() as s:
        retry = s.query(tm.TeamRun).filter(tm.TeamRun.retry_of_run_id == run_id).one().id
    poll(h)
    node(h, f"runs/{retry}/start", {})
    node(h, f"runs/{retry}/fail", {"failure_reason": "timeout", "error": "slow again"})

    assert api(h, "GET", f"/v1/chats/{cid}", x.alice)["last_message"]["failure_reason"] == "timeout"
    msgs = api(h, "GET", f"/v1/chats/{cid}/messages", x.alice)["messages"]
    failed = msgs[-1]
    assert failed["failure_reason"] == "timeout" and failed["failure_dismissed"] is False

    # 别人不能忽略，对话里的用户消息也不能忽略（只认失败回复）
    api(h, "POST", f"/v1/chats/{cid}/messages/{failed['id']}/dismiss-failure", x.bob, status=403)
    user_msg = next(m for m in msgs if m["role"] == "user")
    api(h, "POST", f"/v1/chats/{cid}/messages/{user_msg['id']}/dismiss-failure", x.alice, status=400)

    after = api(h, "POST", f"/v1/chats/{cid}/messages/{failed['id']}/dismiss-failure", x.alice)
    assert after["last_message"]["failure_reason"] is None
    assert api(h, "GET", f"/v1/chats/{cid}", x.alice)["last_message"]["failure_reason"] is None
    msgs = api(h, "GET", f"/v1/chats/{cid}/messages", x.alice)["messages"]
    assert msgs[-1]["content"] == "slow again" and msgs[-1]["failure_dismissed"] is True
    # 幂等：再忽略一次照常成功
    api(h, "POST", f"/v1/chats/{cid}/messages/{failed['id']}/dismiss-failure", x.alice)


def test_regenerate_title_says_why_it_gave_no_title() -> None:
    calls = []

    def handler(node_id, method, params):
        calls.append(method)
        return {"text": "旧标题"}

    h = TeamHarness(node_handler=handler)
    x = setup(h)
    chat = new_chat(h, x, title="旧标题")
    # 还没有消息：不叫模型，直接说原因
    assert api(h, "POST", f"/v1/chats/{chat['id']}/title/regenerate", x.alice) == {"title": None, "reason": "no_messages"}
    assert "team_oneshot" not in calls
    api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "登录老是失败"})
    # 模型给回的和当前标题一样也照给（和 Solo 一样，不做「未变化」特判）
    assert api(h, "POST", f"/v1/chats/{chat['id']}/title/regenerate", x.alice) == {"title": "旧标题", "reason": None}


def test_regenerate_title_needs_the_interface_locale() -> None:
    h = TeamHarness(node_handler=lambda node_id, method, params: {"text": "修复 登录 问题"})
    x = setup(h)
    chat = new_chat(h, x)
    api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "登录老是失败"})
    r = h.client.post(f"/team/v1/chats/{chat['id']}/title/regenerate", json={}, headers=x.alice["headers"])
    assert r.status_code == 400 and r.json()["code"] == "team_invalid"
    r = h.client.post(f"/team/v1/chats/{chat['id']}/title/regenerate", json={"locale": "fr"}, headers=x.alice["headers"])
    assert r.status_code == 400 and r.json()["code"] == "team_invalid"


def test_regenerate_prompt_carries_the_opening_only_when_the_window_misses_it() -> None:
    # 与 Solo buildRegenerateTitlePrompt 同一套口径：开场只在窗口没覆盖到时单独给出，素材按分隔符包住、转义
    with_opening = build_regenerate_title_prompt("开场 <A & B>", "User: 后来的话", "en")
    assert "Write the title in English." in with_opening
    assert "<conversation_opening>\n开场 &lt;A &amp; B&gt;\n</conversation_opening>" in with_opening
    assert "<recent_conversation>\nUser: 后来的话\n</recent_conversation>" in with_opening
    without = build_regenerate_title_prompt(None, "User: 后来的话", "ja")
    assert "Write the title in Japanese." in without and "conversation_opening" not in without


def test_a_failed_first_title_keeps_the_placeholder_and_is_not_retried() -> None:
    # 和 Solo 一样：AI 起名没成就留着用户原话占位，后面的消息不再重试
    h = TeamHarness(node_handler=lambda node_id, method, params: {"text": ""})
    x = setup(h)
    chat = new_chat(h, x)
    api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "登录老是失败"})
    for t in __import__("threading").enumerate():
        if t.name == "team-chat-title":
            t.join(5)
    api(h, "POST", f"/v1/chats/{chat['id']}/messages", x.alice, {"content": "顺便看看日志"})
    for t in __import__("threading").enumerate():
        if t.name == "team-chat-title":
            t.join(5)
    assert api(h, "GET", f"/v1/chats/{chat['id']}", x.alice)["title"] == "登录老是失败"
    prompts = [c[2]["prompt"] for c in h.node_calls if c[1] == "team_oneshot" and "conversation" not in c[2]["prompt"]]
    assert len(prompts) == 1


def test_renaming_or_ai_titling_does_not_move_the_chat_in_the_list() -> None:
    """列表按最近活动排（updated_at）：改名、AI 起名写回标题都不刷新排序时间，照 Solo（标题是只改设置的字段）。"""
    h = TeamHarness(node_handler=lambda node_id, method, params: {"text": "修复 登录 问题"})
    x = setup(h)
    older = new_chat(h, x, title="旧对话")
    time.sleep(0.01)
    newer = new_chat(h, x, title="新对话")

    def order() -> list[str]:
        return [c["id"] for c in api(h, "GET", "/v1/spaces/tsp/chats", x.alice)]

    assert order() == [newer["id"], older["id"]]
    before = api(h, "GET", f"/v1/chats/{older['id']}", x.alice)["updated_at"]
    time.sleep(0.01)
    renamed = api(h, "PATCH", f"/v1/chats/{older['id']}", x.alice, {"title": "改名后"})
    assert renamed["title"] == "改名后"
    assert renamed["updated_at"] == before, "改名不该刷新排序时间"
    assert order() == [newer["id"], older["id"]], "改名把对话顶到了列表最上面"

    # AI 起名写回标题也不刷新：另开一条没改过名的对话发消息（发送本身算活动），等起名线程写完，排序时间仍是发送那一刻的
    fresh = new_chat(h, x)
    api(h, "POST", f"/v1/chats/{fresh['id']}/messages", x.alice, {"content": "登录老是失败"})
    sent_at = api(h, "GET", f"/v1/chats/{fresh['id']}", x.alice)["updated_at"]
    for t in __import__("threading").enumerate():
        if t.name == "team-chat-title":
            t.join(5)
    assert api(h, "GET", f"/v1/chats/{fresh['id']}", x.alice)["title"] == "修复 登录 问题"
    assert api(h, "GET", f"/v1/chats/{fresh['id']}", x.alice)["updated_at"] == sent_at, "AI 起名写回不该刷新排序时间"
