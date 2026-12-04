"""Team · 收件箱与订阅：W-68 ~ W-70、W-400。只经控制面 /team/v1 对外接口；通知都发给临时号，marcus 只做操作者。"""

from __future__ import annotations

from typing import Any

import pytest

from lab import ASSIGNED_ISSUE, HAND_IN, Cp, Node, acc_name, fake
from test_team_employees import add_member, must, team
from test_team_spaces import listen, new_space
from test_team_tools import by_employee, team_space, wait_run


def m(kind: str, ident: str) -> str:
    return f"[@acc](mention://{kind}/{ident})"


def inbox(node: Node, sid: str) -> list[dict[str, Any]]:
    return must(team("GET", f"/spaces/{sid}/inbox", node), "列收件箱")["items"]


def kinds(node: Node, sid: str, issue_id: str | None = None) -> list[str]:
    return sorted(i["type"] for i in inbox(node, sid) if issue_id is None or i["issue_id"] == issue_id)


def new_issue(node: Node, sid: str, **body: Any) -> dict[str, Any]:
    return must(team("POST", f"/spaces/{sid}/issues", node, {"title": acc_name("issue"), **body}), "建任务")


def comment(node: Node, issue_id: str, content: str) -> dict[str, Any]:
    return must(team("POST", f"/issues/{issue_id}/comments", node, {"content": content}), "发评论")


def my_id(node: Node, sid: str) -> str:
    return next(x["user_id"] for x in must(team("GET", f"/spaces/{sid}/members", node), "列成员") if x["role"] == "owner")


@pytest.mark.case("W-1180")
def test_employee_reads_owner_inbox_only_in_owner_triggered_run(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    other = acct.login()
    with team_space(cp, me, "claude", fake=True) as (sid, employee):
        add_member(me, sid, acct.user_id)
        owner_id = my_id(me, sid)
        active = new_issue(other, sid, title=acc_name("inbox-owner-live"), assignee_type="member", assignee_id=owner_id)
        archived = new_issue(other, sid, title=acc_name("inbox-owner-archive"), assignee_type="member", assignee_id=owner_id)
        archive_row = next(row for row in inbox(me, sid) if row["issue_id"] == archived["id"])
        must(team("POST", f"/inbox/{archive_row['id']}/archive", me), "准备归档通知")
        new_issue(me, sid, title=acc_name("inbox-other-live"), assignee_type="member", assignee_id=acct.user_id)

        script = fake(
            {"tool": "inbox_list", "input": {"type": "issue_assigned"}},
            {"tool": "inbox_list", "input": {"type": "issue_assigned", "archived": True}},
            {"tool": "issue_comment_add", "input": {
                "issue_id": ASSIGNED_ISSUE,
                "content": (
                    'active={{recall:"title"\\s*:\\s*"(acc-inbox-owner-live-[^"]+)"}}\n'
                    'archived={{recall:"title"\\s*:\\s*"(acc-inbox-owner-archive-[^"]+)"}}\n'
                    'other={{recall:"title"\\s*:\\s*"(acc-inbox-other-live-[^"]+)"}}\n'
                    'denial={{recall:(unknown tool: inbox_list)}}'
                ),
            }},
            HAND_IN,
            {"text": "done"},
        )
        for actor, allowed in ((me, True), (other, False)):
            issue = new_issue(actor, sid, assignee_type="employee", assignee_id=employee["id"], description=script)
            run = wait_run(me, issue["id"])
            assert run["status"] == "completed", run
            output = "\n".join(c["content"] for c in by_employee(me, issue["id"], employee))
            if allowed:
                assert f'active={active["title"]}' in output and f'archived={archived["title"]}' in output, output
            else:
                assert "active=RECALL-NONE" in output and "archived=RECALL-NONE" in output, output
                assert "denial=unknown tool: inbox_list" in output, output
            assert "other=RECALL-NONE" in output, output
        assert any(row["issue_id"] == active["id"] and not row["read"] for row in inbox(me, sid))


@pytest.mark.case("W-68")
def test_assign_mention_comment_notify_and_mute(me: Node, tmp_account) -> None:
    acct = tmp_account()
    other = acct.login()
    with new_space(me) as space:
        sid = space["id"]
        add_member(me, sid, acct.user_id)
        issue = new_issue(me, sid, assignee_type="member", assignee_id=acct.user_id,
                          description=f"acc {m('member', acct.user_id)}")
        assert kinds(other, sid) == ["issue_assigned"], "负责人同时被 @ 只收「已分配」一条（照 Multica）"
        assigned = next(i for i in inbox(other, sid) if i["type"] == "issue_assigned")
        assert assigned["issue_identifier"] == issue["identifier"] and assigned["actor_id"] == my_id(me, sid)
        assert inbox(me, sid) == [], "自己的操作不该通知自己"
        # 同一任务的多条通知算一个未读
        assert must(team("GET", "/inbox/unread-summary", other), "未读汇总").get(sid) == 1
        assert must(team("GET", f"/spaces/{sid}/inbox/unread-count", other), "未读数") == {"count": 1}
        assert {s["user_id"]: s["reason"] for s in must(team("GET", f"/issues/{issue['id']}/subscribers", me), "订阅者")} \
            == {my_id(me, sid): "creator", acct.user_id: "assignee"}
        # 静音「评论」：新评论不进收件箱，@他照样通知
        must(team("PUT", f"/spaces/{sid}/notification-preferences", other, {"preferences": {"comments": "muted"}}),
             "改通知偏好")
        comment(me, issue["id"], "acc 普通评论")
        assert "new_comment" not in kinds(other, sid)
        comment(me, issue["id"], f"acc {m('member', acct.user_id)}")
        assert kinds(other, sid).count("mentioned") == 1
        # 退订后普通更新不再来，但直接 @ 还来；自己发评论也不会把订阅复活
        must(team("POST", f"/issues/{issue['id']}/unsubscribe", other), "退订")
        must(team("PUT", f"/spaces/{sid}/notification-preferences", other, {"preferences": {}}), "恢复通知偏好")
        comment(other, issue["id"], "acc 我说一句")
        comment(me, issue["id"], "acc 再一条")
        assert "new_comment" not in kinds(other, sid)
        assert acct.user_id not in {s["user_id"] for s in must(team("GET", f"/issues/{issue['id']}/subscribers", me), "订阅者")}


@pytest.mark.case("W-69")
def test_read_unread_archive_and_bulk(me: Node, tmp_account) -> None:
    acct = tmp_account()
    other = acct.login()
    with new_space(me) as space:
        sid = space["id"]
        add_member(me, sid, acct.user_id)
        with listen(other) as tap:  # 事件只在内存里推，先连上再动手
            a = new_issue(me, sid, title="acc-a", assignee_type="member", assignee_id=acct.user_id)
            b = new_issue(me, sid, title="acc-b", assignee_type="member", assignee_id=acct.user_id)
            c = new_issue(me, sid, title="acc-c", assignee_type="member", assignee_id=acct.user_id)
            comment(me, a["id"], "acc 1")
            newest_a = next(i for i in inbox(other, sid) if i["issue_id"] == a["id"] and i["type"] == "new_comment")
            assert must(team("POST", f"/inbox/{newest_a['id']}/read", other), "标已读")["read"] is True
            assert must(team("GET", "/inbox/unread-summary", other), "未读汇总").get(sid) == 2
            assert must(team("POST", f"/inbox/{newest_a['id']}/unread", other), "标未读")["read"] is False
            must(team("POST", f"/inbox/{newest_a['id']}/read", other), "标已读")
            # 归档已读：a 整组进已归档，b、c 还在
            assert must(team("POST", f"/spaces/{sid}/inbox/archive-all-read", other), "归档已读")["count"] == 2
            assert {i["issue_id"] for i in inbox(other, sid)} == {b["id"], c["id"]}
            archived = must(team("GET", f"/spaces/{sid}/inbox/archived/page", other), "已归档")["items"]
            assert {i["issue_id"] for i in archived} == {a["id"]}
            must(team("POST", f"/inbox/{archived[0]['id']}/unarchive", other), "取消归档")
            assert a["id"] in {i["issue_id"] for i in inbox(other, sid)}
            # 归档单条 = 整个任务；归档已完成任务的通知
            one = next(i for i in inbox(other, sid) if i["issue_id"] == b["id"])
            must(team("POST", f"/inbox/{one['id']}/archive", other), "归档")
            assert b["id"] not in {i["issue_id"] for i in inbox(other, sid)}
            must(team("PATCH", f"/issues/{c['id']}", me, {"status": "done"}), "改状态")
            must(team("POST", f"/spaces/{sid}/inbox/archive-completed", other), "归档已完成")
            assert c["id"] not in {i["issue_id"] for i in inbox(other, sid)}
            must(team("POST", f"/spaces/{sid}/inbox/mark-all-read", other), "全部已读")
            assert must(team("GET", "/inbox/unread-summary", other), "未读汇总").get(sid, 0) == 0
            must(team("POST", f"/spaces/{sid}/inbox/archive-all", other), "归档全部")
            assert inbox(other, sid) == []
            # 别人的通知看不到也动不了
            assert team("POST", f"/inbox/{one['id']}/read", me).status == 404
            got = {e["type"] for e in tap.settle(1.5) if e.get("space_id") == sid}
            assert {"inbox:new", "inbox:read", "inbox:unread", "inbox:archived", "inbox:batch"} <= got


@pytest.mark.case("W-70")
def test_parent_bubble_and_subtree_unsubscribe(me: Node, tmp_account) -> None:
    acct = tmp_account()
    other = acct.login()
    with new_space(me) as space:
        sid = space["id"]
        add_member(me, sid, acct.user_id)
        parent = new_issue(me, sid, title="acc-parent")
        child = new_issue(me, sid, title="acc-child", parent_id=parent["id"])
        must(team("POST", f"/issues/{parent['id']}/subscribe", other), "订阅父任务")
        must(team("PUT", f"/spaces/{sid}/notification-preferences", other,
                  {"preferences": {"status_changes": "all"}}), "打开状态变更通知")
        # 子任务的状态冒泡给父任务订阅者（通知指向子任务），评论、优先级不冒泡
        must(team("PATCH", f"/issues/{child['id']}", me, {"status": "in_progress", "priority": "high"}), "改子任务")
        comment(me, child["id"], "acc 子任务评论")
        rows = inbox(other, sid)
        assert [(i["type"], i["issue_id"]) for i in rows] == [("status_changed", child["id"])]
        assert rows[0]["details"] == {"from": "todo", "to": "in_progress"}
        # 父任务上「连同子任务一起退订」：父子都不再收普通更新，新建的子任务也一样；直接 @ 照常
        must(team("POST", f"/issues/{child['id']}/subscribe", other), "订阅子任务")
        res = must(team("POST", f"/issues/{parent['id']}/unsubscribe/subtree", other), "子树退订")
        assert set(res["issue_ids"]) == {parent["id"], child["id"]}
        must(team("POST", f"/spaces/{sid}/inbox/archive-all", other), "归档全部")
        must(team("PATCH", f"/issues/{child['id']}", me, {"status": "in_review"}), "改子任务")
        comment(me, parent["id"], "acc 父任务评论")
        assert inbox(other, sid) == []
        comment(me, child["id"], f"acc {m('member', acct.user_id)}")
        assert kinds(other, sid) == ["mentioned"]


@pytest.mark.case("W-400")
def test_archived_pages_and_server_filters(me: Node, tmp_account) -> None:
    acct = tmp_account()
    other = acct.login()
    with new_space(me) as space:
        sid = space["id"]
        add_member(me, sid, acct.user_id)
        issues = [new_issue(me, sid, title=f"acc-arch-{n}", priority=p, assignee_type="member",
                            assignee_id=acct.user_id) for n, p in enumerate(("high", "low", "high"))]
        for issue in issues:
            comment(me, issue["id"], "acc 1")
        must(team("POST", f"/spaces/{sid}/inbox/archive-all", other), "归档全部")
        base = f"/spaces/{sid}/inbox/archived"
        # 按组翻页：每页 1 组、一组合并成一行，翻完正好三组、不重复
        seen: list[str] = []
        cursor = ""
        for _ in range(5):
            page = must(team("GET", f"{base}/page?limit=1" + (f"&cursor={cursor}" if cursor else ""), other), "翻页")
            groups = {i["issue_id"] for i in page["items"]}
            assert len(groups) == 1 and len(page["items"]) == 1, page["items"]
            seen += list(groups)
            cursor = page["next_cursor"] or ""
            assert page["has_more"] is bool(cursor)
            if not cursor:
                break
        assert sorted(seen) == sorted(i["id"] for i in issues) and len(seen) == 3
        # 筛选在服务端做、覆盖全部归档；游标换了筛选就作废
        first = must(team("GET", f"{base}/page?limit=1", other), "第一页")
        high = must(team("GET", f"{base}/page?priorities=high", other), "按优先级筛")
        assert {i["issue_id"] for i in high["items"]} == {issues[0]["id"], issues[2]["id"]}
        assert team("GET", f"{base}/page?priorities=high&cursor={first['next_cursor']}", other).status == 400
        # 筛选计数：每一维按其他维的筛选算
        facets = must(team("GET", f"{base}/facets?priorities=high", other), "筛选计数")
        assert facets["priorities"] == {"high": 2, "low": 1}
        assert sum(facets["statuses"].values()) == 2
        assert facets["actors"] == {f"member:{my_id(me, sid)}": 2}
        # 深链接到没翻到的那组：按 group_id 单查
        one = must(team("GET", f"{base}/page?group_id={issues[1]['id']}", other), "单查一组")
        assert {i["issue_id"] for i in one["items"]} == {issues[1]["id"]}
        # 别人看不到我的归档
        assert must(team("GET", f"{base}/page", me), "我的归档")["items"] == []

@pytest.mark.case("W-1045")
def test_read_an_issues_notifications_when_opened_outside_inbox(me: Node, tmp_account) -> None:
    acct = tmp_account()
    member = acct.login()
    outsider = tmp_account().login()
    with new_space(me) as space:
        sid = space["id"]
        add_member(me, sid, acct.user_id)
        a = new_issue(me, sid, title="acc-a", assignee_type="member", assignee_id=acct.user_id)
        comment(me, a["id"], "acc one")
        comment(me, a["id"], "acc two")
        b = new_issue(me, sid, title="acc-b", assignee_type="member", assignee_id=acct.user_id)
        comment(me, b["id"], "acc other")
        # 另一任务 B 的通知先归档：读 A 不动它
        archive_b = next(i for i in inbox(member, sid) if i["issue_id"] == b["id"])
        must(team("POST", f"/inbox/{archive_b['id']}/archive", member), "归档 B")
        first = must(team("POST", f"/issues/{a['id']}/inbox/read", member), "在任务上标已读")
        assert first["count"] >= 3, first  # 「已分配」加两条评论，都是未读
        assert must(team("POST", f"/issues/{a['id']}/inbox/read", member), "再读一次")["count"] == 0
        assert must(team("POST", f"/issues/{b['id']}/inbox/read", member), "已归档的任务")["count"] == 0
        assert team("POST", f"/issues/{a['id']}/inbox/read", outsider).status == 404
