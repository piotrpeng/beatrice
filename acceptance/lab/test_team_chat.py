"""Team · 对话：W-58 ~ W-60、W-401、W-402、W-601、W-720、W-731、W-886、W-887、W-1032、W-1112。只经控制面 /team/v1 对外接口；W-60、W-401 等数字员工在节点上真跑完（[双]）。"""

from __future__ import annotations

import json
import time
from typing import Any

import pytest

from lab import Cp, Node, acc_name, fake
from test_team_employees import add_member, must, new_employee, space_with_employees, team
from test_team_spaces import listen
from test_team_tools import ENGINES, RUN_TIMEOUT, TERMINAL, new_issue, team_space


def new_chat(node: Node, sid: str, emp: dict[str, Any], **body: Any) -> dict[str, Any]:
    return must(team("POST", f"/spaces/{sid}/chats", node, {"employee_id": emp["id"], **body}), "建对话")


def send(node: Node, chat_id: str, content: str) -> dict[str, Any]:
    # 起标题跟界面语言走，桌面每次发消息都带 locale
    return must(team("POST", f"/chats/{chat_id}/messages", node, {"content": content, "locale": "zh-CN"}), "发消息")


def messages(node: Node, chat_id: str) -> list[dict[str, Any]]:
    return must(team("GET", f"/chats/{chat_id}/messages?limit=200", node), "读消息")["messages"]


def wait_reply(node: Node, chat_id: str, count: int, timeout: float = RUN_TIMEOUT) -> dict[str, Any]:
    """等对话里出现第 count 条数字员工回复。"""
    deadline, replies = time.time() + timeout, []
    while time.time() < deadline:
        replies = [m for m in messages(node, chat_id) if m["role"] == "assistant"]
        if len(replies) >= count:
            return replies[count - 1]
        time.sleep(3)
    raise AssertionError(f"{timeout:.0f}s 内没等到第 {count} 条回复: {replies!r:.400}")


@pytest.mark.case("W-58")
def test_chat_is_private_and_manageable(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    other = acct.login()
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")
        private = new_employee(me, sid, made, access="private")
        add_member(me, sid, acct.user_id, role="admin")
        project = must(team("POST", f"/spaces/{sid}/projects", me, {"title": acc_name("proj")}), "建项目")
        with listen(other) as tap:  # 先连上再建对话
            chat = new_chat(me, sid, emp)
            cid = chat["id"]
            assert [c["id"] for c in must(team("GET", f"/spaces/{sid}/chats", me), "列对话")] == [cid]
            # 管理员也看不见别人的对话
            assert must(team("GET", f"/spaces/{sid}/chats?status=all", other), "临时号列对话") == []
            for method, path in (("GET", f"/chats/{cid}"), ("GET", f"/chats/{cid}/messages"), ("DELETE", f"/chats/{cid}")):
                r = team(method, path, other)  # 照 Multica loadChatSessionForUser：「not your chat session」403
                assert (r.status, r.code) == (403, "team_chat_forbidden"), f"临时号 {method} {path}: {r.status} {r.body!r:.200}"
            assert not [e for e in tap.settle() if e["type"].startswith("chat:")], "临时号收到了别人的对话事件"

        assert must(team("PATCH", f"/chats/{cid}", me, {"title": "acc-改名"}), "改名")["title"] == "acc-改名"
        assert must(team("PATCH", f"/chats/{cid}", me, {"project_id": project["id"]}), "挂项目")["project_id"] == project["id"]
        assert must(team("PATCH", f"/chats/{cid}", me, {"project_id": None}), "取消项目")["project_id"] is None
        assert must(team("PATCH", f"/chats/{cid}/pin", me, {"pinned": True}), "置顶")["pinned"] is True
        must(team("PATCH", f"/chats/{cid}/archive", me, {"archived": True}), "归档")
        assert team("POST", f"/chats/{cid}/messages", me,
                    {"content": "acc 归档后", "locale": "zh-CN"}).status == 409
        assert cid not in [c["id"] for c in must(team("GET", f"/spaces/{sid}/chats", me), "列对话")]
        must(team("PATCH", f"/chats/{cid}/archive", me, {"archived": False}), "取消归档")
        send(me, cid, "acc 取消归档后")
        must(team("DELETE", f"/chats/{cid}", me), "删对话")
        assert team("GET", f"/chats/{cid}", me).status == 404

        r = team("POST", f"/spaces/{sid}/chats", other, {"employee_id": private["id"]})
        assert r.status == 403 and r.body.get("code") == "invocation_not_allowed", f"{r.status} {r.body!r:.300}"
        assert must(team("GET", f"/spaces/{sid}/chats?status=all", other), "临时号列对话") == []


@pytest.mark.case("W-1112")
def test_full_chat_lists_keep_identity_and_refresh_employee_permissions(cp: Cp, me: Node, tmp_account) -> None:
    """只建对话、不发消息；覆盖同一空间的两引擎，不涉及 AWB / SSH 项目执行。

    HTTP 只能守住完整列表和权限行为；身份 SQL 不随对话数增长由 server/tests/test_team_chat.py 计数验证。
    """
    owner_acct, member_acct = tmp_account(), tmp_account()
    employee_owner, member = owner_acct.login(), member_acct.login()
    my_id = me.login["user"]["id"]
    with space_with_employees(cp, me) as (sid, made):  # finally 删空间（含对话）及员工账号
        add_member(me, sid, owner_acct.user_id)
        add_member(me, sid, member_acct.user_id)
        employees = [new_employee(employee_owner, sid, made, engine=engine, access="space") for engine in ENGINES]
        expected: dict[str, dict[str, dict[str, Any]]] = {my_id: {}, member_acct.user_id: {}}
        for emp in employees:
            assert emp["owner_id"] == owner_acct.user_id
            for actor, user_id, count in ((me, my_id, 20), (member, member_acct.user_id, 4)):
                for index in range(count):
                    title = acc_name(f"chat-{emp['engine']}-{index}")
                    chat = new_chat(actor, sid, emp, title=title)
                    status = "archived" if index % 4 == 0 else "active"
                    if status == "archived":
                        must(team("PATCH", f"/chats/{chat['id']}/archive", actor, {"archived": True}), "归档对话")
                    expected[user_id][chat["id"]] = {
                        "id": chat["id"], "space_id": sid, "employee_id": emp["id"], "employee_name": emp["name"],
                        "employee_archived": False, "user_id": user_id, "title": title, "status": status,
                        "project_id": None,
                    }

        def check_lists(actor: Node, user_id: str, permissions: dict[str, bool]) -> None:
            # 每次调用各列表只 GET 一次：不轮询、不重试，改权限后的下一 GET 必须就是新结果。
            for suffix, status in (("", "active"), ("?status=archived", "archived"), ("?status=all", None)):
                rows = must(team("GET", f"/spaces/{sid}/chats{suffix}", actor), f"列对话 {suffix or '默认'}")
                want = {cid: row for cid, row in expected[user_id].items()
                        if row["employee_id"] in permissions and (status is None or row["status"] == status)}
                ids = [row["id"] for row in rows]
                assert len(ids) == len(set(ids)), f"{suffix}: 对话重复: {ids}"
                assert set(ids) == set(want), f"{suffix}: 对话遗漏或越权，多 {set(ids) - set(want)}，少 {set(want) - set(ids)}"
                for row in rows:
                    assert {key: row[key] for key in want[row["id"]]} == want[row["id"]], row
                    assert row["can_invoke"] is permissions[row["employee_id"]], row

        allowed = {emp["id"]: True for emp in employees}
        member_visible = dict(allowed)
        check_lists(me, my_id, allowed)
        check_lists(member, member_acct.user_id, member_visible)
        # 员工所有者也不能看到这两个调用者的私聊。
        for suffix in ("", "?status=archived", "?status=all"):
            assert must(team("GET", f"/spaces/{sid}/chats{suffix}", employee_owner), "员工所有者列对话") == []

        for emp in employees:
            eid = emp["id"]
            url = f"/employees/{eid}"
            # 空间 owner 仍可见，但不在指定名单就不能调用；普通成员在名单内照常可见、可调用。
            must(team("PATCH", url, employee_owner,
                      {"access": "members", "access_members": [member_acct.user_id]}), "改为指定临时成员")
            allowed[eid] = False
            check_lists(me, my_id, allowed)
            check_lists(member, member_acct.user_id, member_visible)

            must(team("PATCH", url, employee_owner, {"access": "private"}), "改为仅员工所有者")
            member_visible.pop(eid)
            check_lists(member, member_acct.user_id, member_visible)
            check_lists(me, my_id, allowed)

            must(team("PATCH", url, employee_owner,
                      {"access": "members", "access_members": [my_id, member_acct.user_id]}), "指定两名调用者")
            allowed[eid] = member_visible[eid] = True
            check_lists(me, my_id, allowed)
            check_lists(member, member_acct.user_id, member_visible)

            must(team("PATCH", url, employee_owner, {"access": "space"}), "恢复整个团队空间")
            check_lists(me, my_id, allowed)
            check_lists(member, member_acct.user_id, member_visible)


@pytest.mark.case("W-59")
def test_queue_clear_and_stop_restores_draft(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")
        cid = new_chat(me, sid, emp)["id"]
        first = send(me, cid, fake({"bash": "sleep 60"}, {"text": "OK"}))
        second = send(me, cid, "acc 第二条")
        third = send(me, cid, "acc 第三条")
        assert (first["queued"], second["queued"], third["queued"]) == (False, True, True)
        pending = must(team("GET", f"/chats/{cid}/pending", me), "读排队")
        assert pending["run_id"] == first["run_id"]
        assert [(q["run_id"], q["content"]) for q in pending["queued"]] == [
            (second["run_id"], "acc 第二条"), (third["run_id"], "acc 第三条")]

        out = must(team("DELETE", f"/chats/{cid}/queued?run_id={second['run_id']}", me), "取消第二条")["cancelled"]
        assert [o["content"] for o in out] == ["acc 第二条"]
        assert "acc 第二条" not in [m["content"] for m in messages(me, cid)]
        out = must(team("DELETE", f"/chats/{cid}/queued", me), "清空排队")["cancelled"]
        assert [o["content"] for o in out] == ["acc 第三条"]
        assert must(team("GET", f"/chats/{cid}/pending", me), "读排队")["queued"] == []

        run_id = first["run_id"]
        with listen(me) as tap:
            stopped = must(team("POST", f"/runs/{run_id}/cancel", me), "停止")
            assert stopped["status"] == "cancelled"
            texts = [(m["role"], m["content"]) for m in messages(me, cid)]
            done = [e["payload"] for e in tap.wait(
                lambda e: e["type"] == "chat:done" and e["payload"].get("run_id") == run_id, "停止后的 chat:done")]
        if ("user", first["message"]["content"]) in texts:
            # 这一轮已经有执行记录：保留消息，写一条 Stopped.
            assert texts[-1] == ("assistant", "Stopped."), texts
            assert must(team("GET", f"/runs/{run_id}/messages", me), "执行记录"), "没有执行记录却没把消息还给输入框"
        else:
            # 还没有执行记录：消息删掉，内容随 chat:done 带回给输入框
            assert [r["content"] for r in done[-1]["restored"]] == [first["message"]["content"]]


@pytest.mark.case("W-601")
def test_cancelled_input_stays_restorable_until_consumed(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")
        cid = new_chat(me, sid, emp)["id"]
        first = send(me, cid, fake({"bash": "sleep 60"}, {"text": "OK"}))
        second = send(me, cid, "acc 迟到的草稿")
        assert second["queued"] is True
        try:
            # 不走「取消排队」，直接停掉排在后面、还没开始的这一轮（等同在别处取消）
            with listen(me) as tap:
                assert must(team("POST", f"/runs/{second['run_id']}/cancel", me), "停掉第二条")["status"] == "cancelled"
                assert "acc 迟到的草稿" not in [m["content"] for m in messages(me, cid)]
                done = [e["payload"] for e in tap.wait(
                    lambda e: e["type"] == "chat:done" and e["payload"].get("run_id") == second["run_id"], "chat:done")]
            assert [r["content"] for r in done[-1]["restored"]] == ["acc 迟到的草稿"]
            # 没来得及放进输入框：重新取，内容还在，取几次都在
            for _ in range(2):
                got = must(team("GET", f"/chats/{cid}/draft-restores", me), "读待恢复输入")["restores"]
                assert [(r["id"], r["content"]) for r in got] == [(done[-1]["restored"][0]["id"], "acc 迟到的草稿")]
            # 放进输入框后消费；重复消费不报错，之后是空的
            rid = got[0]["id"]
            must(team("DELETE", f"/chats/{cid}/draft-restores/{rid}", me), "消费")
            must(team("DELETE", f"/chats/{cid}/draft-restores/{rid}", me), "重复消费")
            assert must(team("GET", f"/chats/{cid}/draft-restores", me), "读待恢复输入")["restores"] == []
        finally:
            team("POST", f"/runs/{first['run_id']}/cancel", me)


@pytest.mark.case("W-60")
@pytest.mark.weekly
@pytest.mark.slow(900)
@pytest.mark.parametrize("engine", ENGINES)
def test_reply_resume_and_history_tool(cp: Cp, me: Node, engine: str) -> None:
    code = acc_name("code")
    with team_space(cp, me, engine) as (sid, emp):
        cid = new_chat(me, sid, emp)["id"]
        send(me, cid, f"请记住这个暗号：{code}。这一条只回复 OK。")
        first = wait_reply(me, cid, 1)
        assert not first["failure_reason"], first
        view = must(team("GET", f"/chats/{cid}", me), "读对话")
        assert view["title"] and view["unread_count"] == 1
        assert must(team("POST", f"/chats/{cid}/read", me), "标已读")["unread_count"] == 0

        sessions = cp.must("admin_operator_node_session_list", {"name": emp["username"]})["sessions"]
        assert not any(cid in (session.get("title") or "") for session in sessions)
        second = send(me, cid, "刚才的暗号是什么？只回复暗号本身。")
        reply = wait_reply(me, cid, 2)
        assert reply["run_id"] == second["run_id"] and code in reply["content"]
        if engine == "codex":
            events = must(team("GET", f"/chats/{cid}/events?limit=2000", me), "读取自己的对话事件")["events"]
            started = [row["event"]["result"]["thread"]["id"] for row in events
                       if row["run_id"] == first["run_id"] and isinstance(row["event"], dict)
                       and isinstance((row["event"].get("result") or {}).get("thread"), dict)]
            resumed = [row["event"].get("params", {}).get("threadId") for row in events
                       if row["run_id"] == second["run_id"] and isinstance(row["event"], dict)
                       and row["event"].get("method") == "thread/resume"]
            assert started and resumed == [started[-1]]

        send(me, cid, "用 chat_history 工具读这个对话，数一数我（user）一共发过几条消息，只回复阿拉伯数字。")
        assert wait_reply(me, cid, 3)["content"].strip().strip(".。") == "3"
        runs = [m["run_id"] for m in messages(me, cid) if m["role"] == "assistant"]
        for run_id in runs:
            assert must(team("GET", f"/runs/{run_id}", me), "读运行")["status"] in TERMINAL


@pytest.mark.case("W-401")
@pytest.mark.weekly
@pytest.mark.slow(900)
@pytest.mark.parametrize("engine", ENGINES)
def test_next_prompt_prediction_after_reply(cp: Cp, me: Node, engine: str) -> None:
    with team_space(cp, me, engine) as (sid, emp):
        cid = new_chat(me, sid, emp)["id"]
        with listen(me) as tap:  # 事件只在内存里推，发消息之前就要连上
            send(me, cid, "我想给一个 Python 项目加单元测试，用一两句话告诉我可以先从哪几步做起。")
            reply = wait_reply(me, cid, 1)
            assert not reply["failure_reason"], reply
            done = [e["payload"] for e in tap.wait(
                lambda e: e["type"] == "chat:done" and e["payload"].get("run_id") == reply["run_id"], "chat:done")]
            assert done[-1]["quick_actions_pending"] is True, done
            pushed = tap.wait(lambda e: e["type"] == "chat:quick_actions"
                              and e["payload"].get("message_id") == reply["id"], "下一句预测推送", timeout=120)[0]["payload"]
        actions = pushed["quick_actions"]
        assert len(actions) == 1 and pushed["failed"] is False, pushed
        assert actions[0]["prompt"].strip() and len(actions[0]["prompt"]) <= 140, actions
        # 存在这条回复上，重开对话还在
        assert messages(me, cid)[-1]["quick_actions"] == actions


@pytest.mark.case("W-402")
def test_pinned_employees(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    other = acct.login()
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")
        mine = new_employee(me, sid, made, access="private")
        add_member(me, sid, acct.user_id)
        base = f"/spaces/{sid}/chat-pinned-employees"
        assert must(team("GET", base, me), "列常用员工") == []
        must(team("POST", base, me, {"employee_id": emp["id"]}), "置顶")
        must(team("POST", base, me, {"employee_id": mine["id"]}), "置顶")
        must(team("POST", base, me, {"employee_id": emp["id"]}), "重复置顶")
        assert [p["employee_id"] for p in must(team("GET", base, me), "列常用员工")] == [emp["id"], mine["id"]]
        # 每人一组：临时号的是空的，也置顶不了调不动的「仅自己」员工
        assert must(team("GET", base, other), "临时号列常用员工") == []
        assert team("POST", base, other, {"employee_id": mine["id"]}).status == 404
        must(team("POST", base, other, {"employee_id": emp["id"]}), "临时号置顶")
        assert [p["employee_id"] for p in must(team("GET", base, other), "临时号列常用员工")] == [emp["id"]]
        # 改成「仅自己」后，临时号的列表里不再出现；取消置顶
        must(team("PATCH", f"/employees/{emp['id']}", me, {"access": "private"}), "改 Access")
        assert must(team("GET", base, other), "临时号列常用员工") == []
        must(team("DELETE", f"{base}/{mine['id']}", me), "取消置顶")
        assert [p["employee_id"] for p in must(team("GET", base, me), "列常用员工")] == [emp["id"]]


def wait_head_status(node: Node, chat_id: str, status: str, timeout: float = 120) -> dict[str, Any]:
    deadline, pending = time.time() + timeout, {}
    while time.time() < deadline:
        pending = must(team("GET", f"/chats/{chat_id}/pending", node), "读排队")
        if pending["status"] == status:
            return pending
        time.sleep(2)
    raise AssertionError(f"{timeout:.0f}s 内这段对话没进入 {status}: {pending!r:.300}")


@pytest.mark.case("W-720")
@pytest.mark.parametrize("engine", ["claude"])
def test_steer_queued_message_to_the_front_and_stop_current_turn(cp: Cp, me: Node, engine: str) -> None:
    code = acc_name("steer")
    with team_space(cp, me, engine) as (sid, emp):
        cid = new_chat(me, sid, emp)["id"]
        first = send(me, cid, fake({"bash": "sleep 60"}, {"text": "OK"}))
        try:
            wait_head_status(me, cid, "running")
            early = send(me, cid, fake({"text": "EARLY"}))
            late = send(me, cid, fake({"text": code}))
            assert early["queued"] and late["queued"]
            assert order_ids(me, cid) == [early["run_id"], late["run_id"]]

            # 只能提排队中的：正在跑的那一轮、不存在的运行都拒绝
            assert team("POST", f"/chats/{cid}/queued/{first['run_id']}/prioritize", me).status == 409
            assert team("POST", f"/chats/{cid}/queued/nope/prioritize", me).status in (404, 409)

            # 引导后排最后的那条排到队首，并告诉调用方该停哪一轮
            got = must(team("POST", f"/chats/{cid}/queued/{late['run_id']}/prioritize", me), "引导")
            assert got == {"run_id": late["run_id"], "active_run_id": first["run_id"]}
            assert order_ids(me, cid) == [late["run_id"], early["run_id"]]

            # 停掉当前这一轮：被引导的先被领取并回复；另一条在它之后才跑
            must(team("POST", f"/runs/{got['active_run_id']}/cancel", me), "停当前一轮")
            assert must(team("GET", f"/runs/{first['run_id']}", me), "读运行")["status"] == "cancelled"
            reply = wait_reply(me, cid, 1)
            assert code in reply["content"] and reply["run_id"] == late["run_id"], reply
            assert "EARLY" not in reply["content"]
            wait_reply(me, cid, 2)
        finally:
            for run_id in (first["run_id"], *order_ids(me, cid)):
                team("POST", f"/runs/{run_id}/cancel", me)


def order_ids(node: Node, chat_id: str) -> list[str]:
    return [q["run_id"] for q in must(team("GET", f"/chats/{chat_id}/pending", node), "读排队")["queued"]]


@pytest.mark.case("W-731")
@pytest.mark.parametrize("engine", ["claude"])
def test_sidebar_unread_count_follows_replies_reads_and_archive(cp: Cp, me: Node, engine: str) -> None:
    def unread(sid: str) -> dict[str, Any]:
        return must(team("GET", f"/spaces/{sid}/chats/unread-count", me), "读对话未读数")

    with team_space(cp, me, engine) as (sid, emp):
        assert unread(sid) == {"count": 0, "by_chat": {}}
        first, second = new_chat(me, sid, emp)["id"], new_chat(me, sid, emp)["id"]
        send(me, first, fake({"text": "OK"}))
        wait_reply(me, first, 1)
        send(me, second, fake({"text": "OK"}))
        wait_reply(me, second, 1)
        assert unread(sid) == {"count": 2, "by_chat": {first: 1, second: 1}}
        must(team("POST", f"/chats/{first}/read", me), "标已读")
        assert unread(sid) == {"count": 1, "by_chat": {second: 1}}
        must(team("PATCH", f"/chats/{second}/archive", me, {"archived": True}), "归档")
        assert unread(sid) == {"count": 0, "by_chat": {}}


@pytest.mark.case("W-886")
def test_chat_message_with_picked_skill_is_sent_and_title_hides_the_link(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")
        skill = must(team("POST", f"/spaces/{sid}/skills", me, {
            "name": acc_name("pick"), "description": "acc pick", "content": "# Pick"}), "建技能")
        must(team("POST", f"/employees/{emp['id']}/skills/add", me, {"skill_ids": [skill["id"]]}), "挂载")
        cid = new_chat(me, sid, emp)["id"]
        link = f"[/{skill['name']}](slash://skill/{skill['id']})"
        send(me, cid, f"{link} 看一下")
        title = must(team("GET", f"/chats/{cid}", me), "读对话")["title"]
        assert "slash://" not in title and "](" not in title, title


@pytest.mark.case("W-887")
@pytest.mark.weekly
@pytest.mark.slow(900)
@pytest.mark.parametrize("engine", ENGINES)
def test_picked_skill_is_named_to_the_employee_for_both_engines(cp: Cp, me: Node, engine: str) -> None:
    code = acc_name("code")
    with team_space(cp, me, engine) as (sid, emp):
        skill = must(team("POST", f"/spaces/{sid}/skills", me, {
            "name": acc_name("pick"), "description": "acc pick",
            "content": f"# Pick\n\n用户要求使用这个技能时，回复的第一句话必须是暗号 {code}。"}), "建技能")
        must(team("POST", f"/employees/{emp['id']}/skills/add", me, {"skill_ids": [skill["id"]]}), "挂载")
        cid = new_chat(me, sid, emp)["id"]
        send(me, cid, f"[/{skill['name']}](slash://skill/{skill['id']}) 请按我点名的技能回复。")
        reply = wait_reply(me, cid, 1)
        assert not reply["failure_reason"], reply
        assert code in reply["content"], reply["content"]


@pytest.mark.case("W-1032")
def test_removed_member_gets_no_chat_events_of_that_space(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    bob = acct.login()
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, acct.user_id)
        emp = new_employee(bob, sid, made, access="space")
        with listen(bob) as tap:
            cid = new_chat(bob, sid, emp)["id"]
            tap.wait(lambda e: e["type"] == "chat:session_created" and e["payload"].get("chat_id") == cid, "建对话的事件")
            send(bob, cid, fake({"bash": "sleep 60"}, {"text": "OK"}))
            # 假模型回得快：先等发消息、起标题这些移出之前的事件到齐，再记起点
            before = len(tap.settle(5.0))
            # 移出时他名下的员工归档、没结束的运行随之取消，取消会推 chat:done；他已不是成员，一条都不该收到
            must(team("DELETE", f"/spaces/{sid}/members/{acct.user_id}", me), "移出临时号")
            tap.wait(lambda e: e["type"] == "member:removed" and e["payload"].get("user_id") == acct.user_id, "被移出的通知")
            late = [e["type"] for e in tap.settle(2.0)[before:] if e["type"].startswith("chat:")]
            assert not late, f"被移出空间后仍收到这个空间的对话事件: {late}"
        assert must(team("GET", f"/employees/{emp['id']}", me), "读员工")["archived_at"], "移出成员后他的员工没归档"


@pytest.mark.case("W-1056")
def test_renaming_a_chat_does_not_move_it_in_the_list(cp: Cp, me: Node) -> None:
    """改名 / AI 起名不刷新对话的排序时间：列表按最近活动排，改名不能把它顶到最上面（照 Solo：标题是只改设置的字段）。"""
    with space_with_employees(cp, me) as (sid, made):
        emp = new_employee(me, sid, made, access="space")
        older = new_chat(me, sid, emp, title="acc-旧对话")
        time.sleep(1.1)
        newer = new_chat(me, sid, emp, title="acc-新对话")

        def order() -> list[str]:
            return [c["id"] for c in must(team("GET", f"/spaces/{sid}/chats", me), "列对话")]

        assert order() == [newer["id"], older["id"]]
        before = must(team("GET", f"/chats/{older['id']}", me), "读对话")["updated_at"]
        time.sleep(1.1)
        renamed = must(team("PATCH", f"/chats/{older['id']}", me, {"title": "acc-改名后"}), "改名")
        assert renamed["title"] == "acc-改名后"
        assert renamed["updated_at"] == before, "改名不该刷新排序时间"
        assert order() == [newer["id"], older["id"]], "改名把对话顶到了列表最上面"


@pytest.mark.case("W-1181")
@pytest.mark.parametrize("engine", ENGINES)
def test_running_chat_receives_guidance_and_ineligible_input_stays_queued(cp: Cp, me: Node, engine: str) -> None:
    with team_space(cp, me, engine, fake=True) as (sid, emp):
        cid = new_chat(me, sid, emp)["id"]
        first = send(me, cid, fake({"bash": "sleep 12"}, {"text": "first turn never received guidance"}))
        pending = wait_head_status(me, cid, "running", timeout=40)
        assert pending["can_supplement"]
        deadline = time.monotonic() + 9
        while True:
            running = must(team("GET", f"/runs/{first['run_id']}", me), "读运行上下文")
            receipt = running.get("context_receipt")
            if receipt:
                break
            assert time.monotonic() < deadline, "引擎未在运行中记录送达的上下文"
            time.sleep(0.2)
        assert running["status"] == "running"
        assert {"team_rules", "run_input"} <= {source["kind"] for source in receipt["sources"]}
        marker = acc_name("guidance")
        submission = {"content": fake({"text": marker}), "steer": True, "locale": "zh-CN"}
        guidance = must(team("POST", f"/chats/{cid}/messages", me, submission), "发送当前轮插话")
        assert guidance["steered"] and guidance["run_id"] == first["run_id"] and not guidance["queued"]
        fallback_text = acc_name("queued")
        fallback = must(team("POST", f"/chats/{cid}/messages", me, {
            "content": "[chosen](slash://skill/tsk_unknown)\n" + fake({"text": fallback_text}),
            "steer": True, "locale": "zh-CN",
        }), "带技能的输入回落排队")
        assert fallback["queued"] and not fallback["steered"]
        reply = wait_reply(me, cid, 1, timeout=70)
        assert reply["run_id"] == first["run_id"] and marker in reply["content"], reply
        later = wait_reply(me, cid, 2, timeout=45)
        assert later["run_id"] == fallback["run_id"] and fallback_text in later["content"], later
        assert sum(row["id"] == guidance["message"]["id"] for row in messages(me, cid)) == 1


@pytest.mark.case("W-1182")
def test_chat_condition_resumes_the_same_conversation_and_archive_stops_future_checks(cp: Cp, me: Node) -> None:
    with team_space(cp, me, "claude", fake=True) as (sid, emp):
        watched = new_issue(me, sid, status="todo")
        cid = new_chat(me, sid, emp)["id"]
        archived = new_chat(me, sid, emp)["id"]
        marker = acc_name("wakeup")

        script = fake(
            {"tool": "chat_wakeup_create", "input": {"title": "acc-汇报", "instruction": fake({"text": marker}),
             "condition": {"type": "issue", "issue_id": watched["id"], "status": "in_review"}}},
            {"text": "acc-等待汇报"},
        )
        send(me, cid, script)
        send(me, archived, script)
        first = wait_reply(me, cid, 1, timeout=45)
        wait_reply(me, archived, 1, timeout=45)
        [pending] = must(team("GET", f"/chats/{cid}/wakeups", me), "读等待条件")
        assert pending["status"] == "active" and pending["last_run_id"] is None
        must(team("PATCH", f"/chats/{archived}/archive", me, {"archived": True}), "归档另一段等待中的对话")
        must(team("PATCH", f"/issues/{watched['id']}", me, {"status": "in_review"}), "走到约定的任务状态")

        update = wait_reply(me, cid, 2, timeout=85)
        assert first["run_id"] != update["run_id"] and marker in update["content"], update
        [fired] = must(team("GET", f"/chats/{cid}/wakeups", me), "读对话跟进结果")
        assert fired["id"] == update["wakeup_id"] and fired["status"] == "fired"
        [cancelled] = must(team("GET", f"/chats/{archived}/wakeups", me), "读归档后的跟进")
        assert cancelled["status"] == "cancelled" and cancelled["last_run_id"] is None
        assert len([message for message in messages(me, archived) if message["role"] == "assistant"]) == 1
