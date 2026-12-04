"""第 20 项：收件箱与订阅。经真实的 issues / comments / inbox HTTP 接口驱动。"""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import select

from awb_cp.team import inbox as inbox_mod
from awb_cp.team import models as tm
from awb_cp.team.core import RunIdentity, iso, iso_after, new_token, now_dt, sha256_hex
from team_harness import TeamHarness


class Env:
    def __init__(self) -> None:
        self.h = h = TeamHarness()
        self.alice, self.bob, self.carol = h.add_user("alice"), h.add_user("bob"), h.add_user("carol")
        self.space = h.client.post("/team/v1/spaces", json={"name": "Acme", "slug": "acme"},
                                   headers=self.alice["headers"]).json()["result"]["id"]
        for user in (self.bob, self.carol):
            h.client.post(f"/team/v1/spaces/{self.space}/members", json={"user_id": user["id"], "role": "member"},
                          headers=self.alice["headers"])

    def req(self, method: str, path: str, user: dict | None = None, status: int = 200, **kw: Any) -> Any:
        r = self.h.client.request(method, f"/team/v1{path}", headers=(user or self.alice)["headers"], **kw)
        assert r.status_code == status, r.text
        return r.json().get("result") if status == 200 else r.json()

    def employee(self) -> str:
        ai = self.h.store.create_user(username=f"emp_{uuid.uuid4().hex[:8]}", password="x", kind="ai")
        with self.h.ctx.session() as s:
            s.add(tm.TeamEmployee(model="m", user_id=ai["id"], space_id=self.space, owner_id=self.alice["id"], name="Bot",
                                  avatar="", engine="claude", access="space", access_members_json=[],
                                  starters_json=[], custom_env_json={}, mcp_config_json={},
                                  created_at=iso(), updated_at=iso()))
        return ai["id"]

    def issue(self, user: dict | None = None, **body: Any) -> dict:
        return self.req("POST", f"/spaces/{self.space}/issues", user, json={"title": "T", "allow_duplicate": True, **body})

    def patch(self, issue_id: str, user: dict | None = None, **body: Any) -> dict:
        return self.req("PATCH", f"/issues/{issue_id}", user, json=body)

    def comment(self, issue_id: str, content: str, user: dict | None = None) -> dict:
        return self.req("POST", f"/issues/{issue_id}/comments", user, json={"content": content})

    def inbox(self, user: dict) -> list[dict]:
        """这个人在本空间全部未归档的通知（逐条，不合并；列表接口一组一行，见 test_list_shows_one_row_per_group）。"""
        with self.h.ctx.session() as s:
            return inbox_mod.item_views(s, inbox_mod._active_rows(s, user["id"], [self.space]), preview=True)  # noqa: SLF001

    def types(self, user: dict) -> list[str]:
        return sorted(i["type"] for i in self.inbox(user))

    def subs(self, issue_id: str) -> dict[str, str]:
        return {s["user_id"]: s["reason"] for s in self.req("GET", f"/issues/{issue_id}/subscribers")}

    def events(self, user_id: str, prefix: str = "inbox:") -> list[dict]:
        return [ev for ev in self.h.delivered if ev["user_id"] == user_id and ev["type"].startswith(prefix)]


def m(kind: str, ident: str) -> str:
    return f"[@x](mention://{kind}/{ident})"


def test_create_assign_and_mentions_subscribe_and_notify() -> None:
    e = Env()
    emp = e.employee()
    issue = e.issue(assignee_type="member", assignee_id=e.bob["id"], description=f"hi {m('member', e.carol['id'])}")
    assert e.subs(issue["id"]) == {e.alice["id"]: "creator", e.bob["id"]: "assignee", e.carol["id"]: "mentioned"}
    (assigned,) = e.inbox(e.bob)
    assert (assigned["type"], assigned["severity"], assigned["actor_id"], assigned["actor_name"]) == \
        ("issue_assigned", "action_required", e.alice["id"], "Alice")
    assert assigned["issue_identifier"].endswith("-1") and assigned["issue_status"] == "todo"
    assert e.types(e.carol) == ["mentioned"]
    assert e.inbox(e.alice) == []  # 自己的动作不通知自己
    assert [ev["type"] for ev in e.events(e.bob["id"])] == ["inbox:new"]

    # 换人：新负责人 issue_assigned、旧负责人 unassigned、其余订阅者 assignee_changed；数字员工不收
    e.patch(issue["id"], assignee_type="member", assignee_id=e.carol["id"])
    assert e.types(e.bob) == ["issue_assigned", "unassigned"]
    assert e.types(e.carol) == ["issue_assigned", "mentioned"]
    e.patch(issue["id"], user=e.carol, assignee_type="employee", assignee_id=emp)
    assert "assignee_changed" in e.types(e.alice) and e.subs(issue["id"])[emp] == "assignee"
    with e.h.ctx.session() as s:
        assert not list(s.scalars(select(tm.TeamInboxItem).where(tm.TeamInboxItem.recipient_id == emp)))

    # 描述里新增的 @ 才通知并订阅
    e.req("POST", f"/spaces/{e.space}/members", json={"user_id": e.h.add_user("dave")["id"], "role": "member"})
    dave = e.req("GET", f"/spaces/{e.space}/members")
    dave_id = next(x["user_id"] for x in dave if x["username"] == "dave")
    e.patch(issue["id"], description=f"hi {m('member', e.carol['id'])} {m('member', dave_id)}")
    assert e.subs(issue["id"])[dave_id] == "mentioned"
    assert e.types(e.carol).count("mentioned") == 1


def test_reassign_notice_names_the_new_assignee() -> None:
    """改派给别人：原负责人的 unassigned 通知带上新负责人的名字（客户端据此写「负责人改为 X」）。"""
    e = Env()
    issue = e.issue(assignee_type="member", assignee_id=e.bob["id"])
    e.patch(issue["id"], assignee_type="member", assignee_id=e.carol["id"])
    (removed,) = [i for i in e.inbox(e.bob) if i["type"] == "unassigned"]
    assert removed["details"]["new_assignee_id"] == e.carol["id"]
    assert removed["details"]["new_assignee_name"] == "Carol"
    # 清空负责人：没有新负责人，details 里也没有名字
    e.patch(issue["id"], assignee_type=None, assignee_id=None)
    cleared = [i for i in e.inbox(e.carol) if i["type"] == "unassigned"]
    assert cleared and "new_assignee_name" not in cleared[0]["details"]


def test_mention_notice_carries_the_comment_body_like_new_comment() -> None:
    """被 @ 的通知第二行是评论正文，截断口径和 new_comment 一样（列表预览，正文全文存库）。"""
    e = Env()
    issue = e.issue()
    e.req("POST", f"/issues/{issue['id']}/subscribe", user=e.bob)
    e.comment(issue["id"], f"{m('member', e.carol['id'])} 请看一下这个 " + "长" * 300, user=e.alice)
    (mentioned,) = [i for i in e.inbox(e.carol) if i["type"] == "mentioned"]
    (commented,) = [i for i in e.inbox(e.bob) if i["type"] == "new_comment"]
    assert "请看一下这个" in mentioned["body"]
    assert len(mentioned["body"]) == inbox_mod.LIST_BODY_PREVIEW and mentioned["body"].endswith("…")
    assert mentioned["body"] == commented["body"]


def test_status_priority_dates_comments_reactions() -> None:
    e = Env()
    for user in (e.bob, e.carol):
        e.req("PUT", f"/spaces/{e.space}/notification-preferences", user,
              json={"preferences": {"status_changes": "all"}})
    parent = e.issue(user=e.bob)
    child = e.issue(parent_id=parent["id"])
    e.req("POST", f"/issues/{child['id']}/subscribe", user=e.carol)
    e.patch(child["id"], status="in_progress", priority="high", due_date="2026-11-01")
    carol = {i["type"]: i for i in e.inbox(e.carol)}
    assert carol["status_changed"]["details"] == {"from": "todo", "to": "in_progress"}
    assert carol["priority_changed"]["details"] == {"from": "none", "to": "high"}
    assert carol["due_date_changed"]["details"] == {"from": "", "to": "2026-11-01"}
    # 只有状态冒泡给父任务订阅者，通知指向子任务
    (bubbled,) = e.inbox(e.bob)
    assert (bubbled["type"], bubbled["issue_id"]) == ("status_changed", child["id"])

    # 评论：评论者订阅；@all 与订阅重叠只发 mention
    c = e.comment(child["id"], f"look {m('all', 'all')}", user=e.carol)
    assert e.subs(child["id"])[e.carol["id"]] == "manual"  # 已有订阅不改原因
    alice = [i for i in e.inbox(e.alice) if i["type"] in ("new_comment", "mentioned")]
    assert [i["type"] for i in alice] == ["mentioned"]
    assert all(i["details"]["comment_id"] == c["id"] for i in alice)
    assert "mentioned" in e.types(e.bob) and "new_comment" not in e.types(e.bob)

    # 表情：给评论作者 / 任务创建者
    e.req("POST", f"/comments/{c['id']}/reactions", user=e.bob, json={"emoji": "👍"})
    (reacted,) = [i for i in e.inbox(e.carol) if i["type"] == "reaction_added"]
    assert reacted["details"] == {"emoji": "👍", "comment_id": c["id"]}
    e.req("POST", f"/issues/{parent['id']}/reactions", json={"emoji": "🎉"})
    assert "reaction_added" in e.types(e.bob)


def test_preferences_mute_groups_but_not_ungrouped() -> None:
    e = Env()
    assert e.req("GET", f"/spaces/{e.space}/notification-preferences", e.bob) == \
        {"space_id": e.space, "preferences": {}}
    e.req("PUT", f"/spaces/{e.space}/notification-preferences", e.bob,
          json={"preferences": {"assignments": "muted", "comments": "muted"}})
    e.req("PUT", f"/spaces/{e.space}/notification-preferences", e.bob, status=400,
          json={"preferences": {"bogus": "muted"}})
    # 系统横幅开关只存着给桌面读，不影响收件箱
    e.req("PUT", f"/spaces/{e.space}/notification-preferences", e.bob,
          json={"preferences": {"assignments": "muted", "comments": "muted", "system_notifications": "muted"}})
    assert e.req("GET", f"/spaces/{e.space}/notification-preferences", e.bob)["preferences"][
        "system_notifications"] == "muted"
    issue = e.issue(assignee_type="member", assignee_id=e.bob["id"])
    e.comment(issue["id"], f"hey {m('member', e.bob['id'])}")
    e.req("POST", f"/issues/{issue['id']}/reactions", user=e.carol, json={"emoji": "x"})
    # 分配、评论静音；提及照常（创建者是 alice，bob 不收表情）
    assert e.types(e.bob) == ["mentioned"]
    with e.h.ctx.session() as s:
        e.h.ctx.services["inbox"].notify(s, space_id=e.space, recipient_id=e.bob["id"], type="children_done",
                                         issue_id=issue["id"], title="T")
    assert e.types(e.bob) == ["children_done", "mentioned"]


def test_default_status_mute_and_mentions_fall_back_to_comment() -> None:
    e = Env()
    issue = e.issue(user=e.bob)
    e.patch(issue["id"], status="in_progress")
    assert e.types(e.bob) == []
    e.req("PUT", f"/spaces/{e.space}/notification-preferences", e.bob,
          json={"preferences": {"status_changes": "all", "mentions": "muted", "reactions": "muted"}})
    e.patch(issue["id"], status="in_review")
    e.comment(issue["id"], m("member", e.bob["id"]))
    e.req("POST", f"/issues/{issue['id']}/reactions", json={"emoji": "🎉"})
    assert e.types(e.bob) == ["new_comment", "status_changed"]


def test_passive_delivery_uses_assignment_threads_and_preferences() -> None:
    e = Env()
    issue = e.issue(e.bob, assignee_type="member", assignee_id=e.alice["id"])
    iid = issue["id"]

    def delivery(user: dict) -> str:
        return next(s["delivery"] for s in e.req("GET", f"/issues/{iid}/subscribers")
                    if s["user_id"] == user["id"])

    assert delivery(e.bob) == "key_updates" and delivery(e.alice) == "all"
    e.comment(iid, "top-level", e.carol)
    e.patch(iid, priority="high")
    assert e.types(e.bob) == []
    root = e.comment(iid, "a thread I started", e.bob)
    reply = e.req("POST", f"/issues/{iid}/comments", e.carol, json={"content": "reply", "parent_id": root["id"]})
    assert e.inbox(e.bob)[0]["details"]["comment_id"] == reply["id"]
    e.req("PUT", f"/spaces/{e.space}/notification-preferences", e.bob,
          json={"preferences": {"status_changes": "all"}})
    e.patch(iid, status="in_progress")
    e.patch(iid, status="in_review")
    assert e.types(e.bob) == ["new_comment", "status_changed"]
    e.req("PUT", f"/spaces/{e.space}/notification-preferences", e.bob, json={"preferences": {"others_issues": "all"}})
    assert delivery(e.bob) == "all"
    e.comment(iid, "full delivery again", e.carol)
    assert e.types(e.bob).count("new_comment") == 2
    e.req("POST", f"/issues/{iid}/subscribe", e.bob)
    e.req("PUT", f"/spaces/{e.space}/notification-preferences", e.bob,
          json={"preferences": {"others_issues": "key_updates"}})
    assert delivery(e.bob) == "all" and e.subs(iid)[e.bob["id"]] == "manual"


def test_completion_archives_only_actor_and_ends_snooze() -> None:
    e = Env()
    issue = e.issue(e.bob)
    iid = issue["id"]
    e.req("POST", f"/issues/{iid}/subscribe", e.carol)
    e.comment(iid, "opened before", e.alice)
    (row,) = e.inbox(e.bob)
    e.req("POST", f"/inbox/{row['id']}/read", e.bob)
    e.req("PUT", f"/issues/{iid}/inbox/snooze", e.bob, json={"until": iso_after(100)})
    e.patch(iid, e.bob, status="done")
    (archived,) = e.req("GET", f"/spaces/{e.space}/inbox/archived/page", e.bob)["items"]
    assert archived["id"] == row["id"] and archived["read"] is True
    assert e.req("GET", f"/issues/{iid}/inbox/snooze", e.bob)["until"] is None
    assert [i["issue_id"] for i in e.inbox(e.carol)] == [iid]

    e.req("PUT", f"/spaces/{e.space}/notification-preferences", e.bob,
          json={"preferences": {"auto_archive_completed": "muted"}})
    e.comment(iid, "arrived after completion", e.alice)
    e.patch(iid, e.bob, status="cancelled")
    assert [i["issue_id"] for i in e.inbox(e.bob)] == [iid]


def test_unsubscribe_and_archive_is_personal_and_undo_restores_reason() -> None:
    e = Env()
    issue = e.issue(e.bob, assignee_type="member", assignee_id=e.alice["id"])
    iid = issue["id"]
    e.comment(iid, m("member", e.bob["id"]), e.carol)
    (item,) = e.inbox(e.bob)
    path = f"/inbox/{item['id']}/unsubscribe-archive"
    e.req("POST", path, e.carol, status=404, json={"scope": "issue"})
    result = e.req("POST", path, e.bob, json={"scope": "issue"})
    assert e.bob["id"] not in e.subs(iid) and e.inbox(e.bob) == []
    e.req("POST", f"{path}/undo", e.bob, json=result)
    assert e.subs(iid)[e.bob["id"]] == "creator"
    assert [(i["id"], i["read"]) for i in e.inbox(e.bob)] == [(item["id"], False)]

    child = e.issue(e.bob, parent_id=iid)
    e.comment(child["id"], "child", e.carol)
    e.req("POST", path, e.bob, json={"scope": "subtree"})
    assert e.bob["id"] not in e.subs(child["id"])
    assert [i["issue_id"] for i in e.inbox(e.bob)] == [child["id"]]


def test_project_subscription_covers_existing_and_new_issues_and_respects_opt_out() -> None:
    e = Env()
    p = e.req("POST", f"/spaces/{e.space}/projects", json={"title": "Demo"})["id"]
    given = e.issue(project_id=p)
    path = f"/projects/{p}/subscription"
    assert e.req("PUT", path, e.bob, json={"subscribed": True}) == {"subscribed": True}
    assert e.req("GET", path, e.carol) == {"subscribed": False}
    assert e.subs(given["id"])[e.bob["id"]] == "project"
    e.comment(given["id"], "update")
    fresh = e.issue(project_id=p, title="New")
    e.req("POST", f"/issues/{given['id']}/unsubscribe", e.bob)
    e.comment(given["id"], "no more updates")
    assert e.bob["id"] not in e.subs(given["id"])
    assert [(r["issue_id"], r["type"]) for r in e.inbox(e.bob)] == [
        (fresh["id"], "issue_created"), (given["id"], "new_comment"),
    ]
    filtered = e.req("GET", f"/spaces/{e.space}/issues?subscribed=true", e.bob)["issues"]
    assert [r["id"] for r in filtered] == [fresh["id"]]
    e.req("PUT", path, e.bob, json={"subscribed": False})
    assert e.bob["id"] not in e.subs(fresh["id"])


def test_snooze_personal_removes_from_unread_and_wakes_on_direct_mention_or_due() -> None:
    e = Env()
    issue = e.issue(assignee_type="member", assignee_id=e.bob["id"])
    path = f"/issues/{issue['id']}/inbox/snooze"
    hidden = f"/spaces/{e.space}/inbox/snoozed"
    e.req("PUT", path, e.carol, status=404, json={"until": iso_after(3600)})
    e.req("PUT", path, e.bob, status=400, json={"until": "2099-12-31"})
    e.req("PUT", path, e.bob, json={"until": iso_after(3600)})
    e.comment(issue["id"], f"all {m('all', 'all')}")
    assert e.inbox(e.bob) == []
    assert e.req("GET", "/inbox/unread-summary", e.bob) == {}
    assert e.req("POST", f"/spaces/{e.space}/inbox/archive-all", e.bob)["count"] == 0
    assert [x["issue_id"] for x in e.req("GET", hidden, e.bob)] == [issue["id"]]
    e.comment(issue["id"], m("member", e.bob["id"]))
    assert e.req("GET", hidden, e.bob) == []
    assert e.req("GET", "/inbox/unread-summary", e.bob) == {e.space: 1}
    e.req("PUT", path, e.bob, json={"until": iso_after(3600)})
    with e.h.ctx.session() as session:
        session.get(tm.TeamInboxSnooze, (issue["id"], e.bob["id"])).until = iso_after(-60)
    inbox_mod._expire_snoozes(e.h.ctx)  # noqa: SLF001
    assert e.req("GET", hidden, e.bob) == []
    assert e.inbox(e.bob)[0]["type"] == "snooze_due"
    assert e.inbox(e.bob)[0]["details"]["updates"] == 0


def test_unsubscribe_tombstone_and_subtree() -> None:
    e = Env()
    root = e.issue(user=e.bob)
    child = e.issue(user=e.bob, parent_id=root["id"])
    e.req("POST", f"/issues/{root['id']}/unsubscribe", e.bob)
    assert e.bob["id"] not in e.subs(root["id"])
    # 墓碑不被自动订阅复活（评论者），也不再收普通更新
    e.comment(root["id"], "x", user=e.bob)
    assert e.bob["id"] not in e.subs(root["id"])
    e.comment(root["id"], "y")
    assert "new_comment" not in e.types(e.bob)
    # 直接 @ 仍通知
    e.comment(root["id"], m("member", e.bob["id"]))
    assert "mentioned" in e.types(e.bob)
    # 显式订阅清墓碑
    e.req("POST", f"/issues/{root['id']}/subscribe", e.bob)
    assert e.subs(root["id"])[e.bob["id"]] == "manual"
    # 子树退订：子任务也退订；可替别人订阅（成员或数字员工），外人 403
    res = e.req("POST", f"/issues/{root['id']}/unsubscribe/subtree", e.bob)
    assert set(res["issue_ids"]) == {root["id"], child["id"]}
    assert e.bob["id"] not in e.subs(child["id"])
    emp = e.employee()
    e.req("POST", f"/issues/{root['id']}/subscribe", json={"user_id": emp})
    assert e.req("GET", f"/issues/{root['id']}/subscribers")[-1]["user_type"] == "employee"
    outsider = e.h.add_user("zed")
    e.req("POST", f"/issues/{root['id']}/subscribe", json={"user_id": outsider["id"]}, status=403)
    e.req("GET", f"/issues/{root['id']}/subscribers", outsider, status=404)


def test_delegated_subscriber_narrow_tier_and_subtree_optout() -> None:
    e = Env()
    e.req("PUT", f"/spaces/{e.space}/notification-preferences", e.bob,
          json={"preferences": {"status_changes": "all"}})
    emp = e.employee()
    runs = e.h.ctx.services["runs"]
    issues = e.h.ctx.services["issues"]
    base = e.issue(assignee_type="employee", assignee_id=emp, user=e.bob)
    with e.h.ctx.session() as s:
        run_id = runs.enqueue(s, employee_id=emp, trigger_source="assign", issue_id=base["id"],
                              originator_user_id=e.bob["id"])["run_id"]
        made = issues.create_issue(s, e.h.ctx, space_id=e.space, allow_duplicate=True, actor_type="employee", actor_id=emp,
                                   fields={"title": "sub", "parent_id": base["id"]}, run_id=run_id)
        made_id = made.id
    assert e.subs(made_id) == {emp: "creator", e.bob["id"]: "delegated"}
    before = len(e.inbox(e.bob))
    e.patch(made_id, priority="high")
    e.comment(made_id, "result", user=e.carol)
    e.patch(made_id, status="in_progress")  # 非交接状态：代理人不收，也不经父任务漏进来
    assert len(e.inbox(e.bob)) == before + 1 and e.inbox(e.bob)[0]["type"] == "new_comment"
    e.patch(made_id, status="in_review")
    assert e.inbox(e.bob)[0]["type"] == "status_changed"
    # 被直接 @ 后升级成直接订阅
    e.comment(made_id, m("member", e.bob["id"]), user=e.carol)
    e.patch(made_id, description=m("member", e.bob["id"]))
    assert e.subs(made_id)[e.bob["id"]] == "mentioned"
    # 子树退订后，数字员工再建子任务不会把人订回来
    e.req("POST", f"/issues/{base['id']}/unsubscribe/subtree", e.bob)
    with e.h.ctx.session() as s:
        again = issues.create_issue(s, e.h.ctx, space_id=e.space, allow_duplicate=True, actor_type="employee", actor_id=emp,
                                    fields={"title": "sub2", "parent_id": made_id}, run_id=run_id).id
    assert e.bob["id"] not in e.subs(again)


def test_automation_descendant_does_not_subscribe_the_arming_user() -> None:
    e = Env()
    employee = e.employee()
    issues, runs = e.h.ctx.services["issues"], e.h.ctx.services["runs"]
    base = e.issue()
    with e.h.ctx.session() as session:
        root = runs.enqueue(session, employee_id=employee, kind="autopilot", trigger_source="autopilot",
                            originator_user_id=e.bob["id"])["run_id"]
        delegated = runs.enqueue(session, employee_id=employee, issue_id=base["id"], trigger_source="assign",
                                 originator_user_id=e.bob["id"], delegated_from_run_id=root)["run_id"]
        made = issues.create_issue(session, e.h.ctx, space_id=e.space, actor_type="employee", actor_id=employee, allow_duplicate=True,
                                   fields={"title": "Automated downstream issue"}, run_id=delegated).id
    assert e.bob["id"] not in e.subs(made)


def test_delegated_subscriber_of_a_goal_issue_only_gets_mentions() -> None:
    e = Env()
    emp = e.employee()
    runs = e.h.ctx.services["runs"]
    issues = e.h.ctx.services["issues"]
    base = e.issue(assignee_type="employee", assignee_id=emp, user=e.bob)
    with e.h.ctx.session() as s:
        run_id = runs.enqueue(s, employee_id=emp, trigger_source="assign", issue_id=base["id"],
                              originator_user_id=e.bob["id"])["run_id"]
        made = issues.create_issue(s, e.h.ctx, space_id=e.space, allow_duplicate=True, actor_type="employee", actor_id=emp,
                                   fields={"title": "goal work"}, run_id=run_id)
        made.goal_id = "tgoal_x"  # 目标下的任务：归目标负责人验收，代理人看目标就够
        made_id = made.id
    assert e.subs(made_id)[e.bob["id"]] == "delegated"
    before = len(e.inbox(e.bob))
    for status in ("in_review", "blocked", "done"):
        e.patch(made_id, status=status)
    with e.h.ctx.session() as s:
        run = runs.enqueue(s, employee_id=emp, trigger_source="assign", issue_id=made_id,
                           originator_user_id=e.bob["id"])["run_id"]
        runs.fail(s, s.get(tm.TeamRun, run), "agent_error.unknown", "boom")
    assert len(e.inbox(e.bob)) == before
    # @ 他照推（要他动手的解阻请求挂在目标上，见 test_team_goals）
    e.comment(made_id, m("member", e.bob["id"]), user=e.carol)
    assert "mentioned" in set(e.types(e.bob))


def test_run_failed_notifies_and_handoff_auto_archives() -> None:
    e = Env()
    emp = e.employee()
    issue = e.issue(assignee_type="employee", assignee_id=emp)
    runs = e.h.ctx.services["runs"]
    with e.h.ctx.session() as s:
        run = s.scalar(select(tm.TeamRun).where(tm.TeamRun.issue_id == issue["id"]))
        runs.fail(s, run, "agent_error.unknown", "boom")
    failed = [i for i in e.inbox(e.alice) if i["type"] == "task_failed"]
    assert len(failed) == 1 and failed[0]["severity"] == "action_required" and failed[0]["actor_id"] == emp
    e.patch(issue["id"], status="blocked")
    assert any(i["type"] == "task_failed" for i in e.inbox(e.alice))
    e.patch(issue["id"], status="in_review")
    assert not any(i["type"] == "task_failed" for i in e.inbox(e.alice))
    assert any(ev["payload"].get("reason") == "issue_status_terminal" for ev in e.events(e.alice["id"], "inbox:batch"))


def test_read_archive_bulk_and_unread_summary() -> None:
    e = Env()
    a = e.issue(user=e.bob, title="A")
    b = e.issue(user=e.bob, title="B")
    c = e.issue(user=e.bob, title="C")
    for issue in (a, b, c):
        e.comment(issue["id"], "1")
        e.comment(issue["id"], "2")
    assert e.req("GET", "/inbox/unread-summary", e.bob) == {e.space: 3}
    assert e.req("GET", f"/spaces/{e.space}/inbox/unread-count", e.bob) == {"count": 3}
    rows = e.inbox(e.bob)
    newest_a = next(i for i in rows if i["issue_id"] == a["id"])
    assert e.req("POST", f"/inbox/{newest_a['id']}/read", e.bob)["read"] is True
    assert all(i["read"] for i in e.inbox(e.bob) if i["issue_id"] == a["id"])
    assert e.req("GET", "/inbox/unread-summary", e.bob) == {e.space: 2}  # 只看每组最新一条
    e.req("POST", f"/inbox/{newest_a['id']}/unread", e.bob)
    e.req("POST", f"/inbox/{newest_a['id']}/read", e.bob)
    # 归档已读：A 整组归档
    assert e.req("POST", f"/spaces/{e.space}/inbox/archive-all-read", e.bob)["count"] == 2
    assert {i["issue_id"] for i in e.inbox(e.bob)} == {b["id"], c["id"]}
    archived = e.req("GET", f"/spaces/{e.space}/inbox/archived/page", e.bob)["items"]
    assert {i["issue_id"] for i in archived} == {a["id"]}
    # 恢复整组
    e.req("POST", f"/inbox/{archived[0]['id']}/unarchive", e.bob)
    assert len([i for i in e.inbox(e.bob) if i["issue_id"] == a["id"]]) == 2
    # 归档单条 = 整组
    one = next(i for i in e.inbox(e.bob) if i["issue_id"] == b["id"])
    e.req("POST", f"/inbox/{one['id']}/archive", e.bob)
    assert not any(i["issue_id"] == b["id"] for i in e.inbox(e.bob))
    # 归档已完成任务
    e.patch(c["id"], status="done")
    assert e.req("POST", f"/spaces/{e.space}/inbox/archive-completed", e.bob)["count"] >= 2
    assert not any(i["issue_id"] == c["id"] for i in e.inbox(e.bob))
    e.req("POST", f"/inbox/{newest_a['id']}/unread", e.bob)
    assert e.req("POST", f"/spaces/{e.space}/inbox/mark-all-read", e.bob)["count"] == 1
    assert e.req("GET", "/inbox/unread-summary", e.bob) == {}
    e.req("POST", f"/spaces/{e.space}/inbox/archive-all", e.bob)
    assert e.inbox(e.bob) == []
    # 别人的通知 404
    e.req("POST", f"/inbox/{one['id']}/read", e.carol, status=404)
    types = {ev["type"] for ev in e.events(e.bob["id"])}
    assert {"inbox:new", "inbox:read", "inbox:unread", "inbox:archived", "inbox:batch"} <= types


def test_issue_delete_and_member_removed_cleanup() -> None:
    e = Env()
    issue = e.issue(assignee_type="member", assignee_id=e.bob["id"])
    e.req("DELETE", f"/issues/{issue['id']}")
    assert e.inbox(e.bob) == []
    other = e.issue(assignee_type="member", assignee_id=e.carol["id"])
    e.req("DELETE", f"/spaces/{e.space}/members/{e.carol['id']}")
    with e.h.ctx.session() as s:
        assert s.get(tm.TeamSubscriber, (other["id"], e.carol["id"])) is None


def test_subscriber_tools() -> None:
    e = Env()
    emp = e.employee()
    issue = e.issue()
    ident = RunIdentity(run_id="r", employee_id=emp, space_id=e.space, issue_id=issue["id"], chat_id=None,
                        originator_user_id=e.alice["id"])
    with e.h.ctx.session() as s:
        s.add(tm.TeamRun(id=ident.run_id, employee_id=emp, space_id=e.space, issue_id=issue["id"],
                         status="running", engine="claude", originator_user_id=e.alice["id"], created_at=iso()))
        s.flush()
        e.h.ctx.tools.get("issue_subscriber_add").handler(s, e.h.ctx, ident, {"issue_id": issue["identifier"]})
        e.h.ctx.tools.get("issue_subscriber_add").handler(s, e.h.ctx, ident, {"issue_id": issue["id"],
                                                                               "user": "carol"})
        listed = e.h.ctx.tools.get("issue_subscriber_list").handler(s, e.h.ctx, ident, {"issue_id": issue["id"]})
        e.h.ctx.tools.get("issue_subscriber_remove").handler(s, e.h.ctx, ident, {"issue_id": issue["id"]})
    assert {x["user_id"] for x in listed} == {e.alice["id"], emp, e.carol["id"]}
    assert emp not in e.subs(issue["id"])


def test_inbox_mcp_reads_stored_recipient_for_verified_live_and_delegated_runs() -> None:
    e = Env()
    emp = e.employee()
    own = e.issue(e.bob, assignee_type="member", assignee_id=e.alice["id"], title="my notice")
    project = e.req("POST", f"/spaces/{e.space}/projects", e.bob, json={
        "title": "Archived work", "visibility": "private", "member_ids": [e.alice["id"]],
    })
    archived = e.issue(e.bob, assignee_type="member", assignee_id=e.alice["id"],
                       title="my archived notice", project_id=project["id"])
    e.issue(e.alice, assignee_type="member", assignee_id=e.bob["id"], title="someone else's notice")
    item = next(i for i in e.inbox(e.alice) if i["issue_id"] == archived["id"])
    e.req("POST", f"/inbox/{item['id']}/archive", e.alice)
    headers = e.h.default_node["headers"]
    tokens = {}
    with e.h.ctx.session() as session:
        for label, originator in (("self", e.alice["id"]), ("derived", e.alice["id"]),
                                  ("other", e.bob["id"]), ("none", None)):
            run_id, token = f"trun_{label}", new_token("trt")
            session.add(tm.TeamRun(id=run_id, space_id=e.space, employee_id=emp, kind="issue", status="running",
                                   trigger_source="assign", originator_user_id=originator, engine="claude",
                                   delegated_from_run_id="trun_self" if label == "derived" else None, created_at=iso()))
            session.add(tm.TeamRunToken(token_hash=sha256_hex(token), run_id=run_id, employee_id=emp,
                                        space_id=e.space, expires_at=iso_after(3600), created_at=iso()))
            tokens[label] = token
    for label, token in tokens.items():
        is_allowed = label in ("self", "derived")
        listed = e.h.client.post("/team/node/v1/tools/list", json={"token": token, "category": "issue"}, headers=headers)
        assert listed.status_code == 200
        names = {tool["name"] for tool in listed.json()["result"]["tools"]}
        assert ("inbox_list" in names) is is_allowed
        assert "inbox_update" not in names
        call = e.h.client.post("/team/node/v1/tool", headers=headers, json={
            "token": token, "name": "inbox_update", "args": {"action": "archive-all-read"},
        })
        assert call.status_code == 404, call.text
        for is_archived, title in ((False, own["title"]), (True, archived["title"])):
            call = e.h.client.post("/team/node/v1/tool", headers=headers, json={
                "token": token, "name": "inbox_list", "args": {"archived": is_archived, "type": "issue_assigned"},
            })
            assert call.status_code == (200 if is_allowed else 404), call.text
            if is_allowed:
                assert [(r["title"], r["read"]) for r in call.json()["result"]["items"]] == [(title, False)]
    e.req("DELETE", f"/projects/{project['id']}/members/{e.alice['id']}", e.bob)
    archived_after = e.h.client.post("/team/node/v1/tool", headers=headers, json={
        "token": tokens["self"], "name": "inbox_list", "args": {"archived": True, "limit": 1, "type": "issue_assigned"},
    })
    assert archived_after.status_code == 200, archived_after.text
    assert archived_after.json()["result"] == {"items": [], "has_more": False, "next_cursor": None}


def test_solo_inbox_updates_own_notifications_and_bulk_archives_read_groups_in_a_project() -> None:
    e = Env()
    project = e.req("POST", f"/spaces/{e.space}/projects", e.bob, json={"title": "Release"})
    first = e.issue(e.bob, assignee_type="member", assignee_id=e.alice["id"], project_id=project["id"])
    mixed = e.issue(e.bob, assignee_type="member", assignee_id=e.alice["id"], project_id=project["id"])
    outside = e.issue(e.bob, assignee_type="member", assignee_id=e.alice["id"])
    other = e.issue(e.alice, assignee_type="member", assignee_id=e.bob["id"], project_id=project["id"])
    own_items = {i["issue_id"]: i["id"] for i in e.inbox(e.alice)}
    first_id, mixed_id, outside_id = (own_items[i["id"]] for i in (first, mixed, outside))
    other_id = next(i["id"] for i in e.inbox(e.bob) if i["issue_id"] == other["id"])
    token = e.req("POST", "/me/solo-token", json={"session_id": "personal-inbox-test"})["token"]
    headers = e.h.default_node["headers"]

    def tool(name: str, status: int = 200, **args: Any) -> Any:
        response = e.h.client.post("/team/node/v1/tool", headers=headers, json={
            "token": token, "name": name, "args": {"space": e.space, **args},
        })
        assert response.status_code == status, response.text
        return response.json().get("result")

    tools = e.h.client.post("/team/node/v1/tools/list", headers=headers, json={"token": token, "category": "issue"})
    assert {"inbox_update", "issue_inbox_snooze"} <= {t["name"] for t in tools.json()["result"]["tools"]}
    tool("inbox_update", 404, action="read", item_ids=[first_id, other_id])
    assert {i["id"] for i in tool("inbox_list", read=False)["items"]} == set(own_items.values())
    assert tool("inbox_update", action="read", item_ids=[first_id, first_id, mixed_id, outside_id])["count"] == 3
    assert tool("inbox_update", action="read", item_ids=[first_id])["count"] == 0
    e.comment(mixed["id"], "new unread reply", e.bob)
    assert tool("inbox_update", action="archive-all-read", project=project["id"])["count"] == 1
    assert {i["id"] for i in tool("inbox_list", archived=True)["items"]} == {first_id}
    assert outside_id in {i["id"] for i in tool("inbox_list", read=True)["items"]}
    assert tool("inbox_update", action="unarchive", item_ids=[first_id])["count"] == 1
    assert tool("inbox_update", action="unread", item_ids=[first_id])["count"] == 1
    assert first_id in {i["id"] for i in tool("inbox_list", read=False)["items"]}
    assert tool("inbox_update", action="archive", item_ids=[first_id])["count"] == 1
    assert any(i["id"] == other_id and not i["read"] for i in e.inbox(e.bob))

    private = e.req("POST", f"/spaces/{e.space}/projects", e.bob, json={
        "title": "Private notes", "visibility": "private", "member_ids": [e.alice["id"]],
    })
    hidden_issue = e.issue(e.bob, assignee_type="member", assignee_id=e.alice["id"], project_id=private["id"])
    hidden_item = next(i for i in e.inbox(e.alice) if i["issue_id"] == hidden_issue["id"])
    e.req("DELETE", f"/projects/{private['id']}/members/{e.alice['id']}", e.bob)
    tool("inbox_update", 404, action="archive", item_ids=[hidden_item["id"]])


def test_solo_inbox_item_actions_leave_hidden_previous_project_notifications_unchanged() -> None:
    e = Env()
    private = e.req("POST", f"/spaces/{e.space}/projects", e.bob, json={
        "title": "Previous private project", "visibility": "private", "member_ids": [e.alice["id"]],
    })
    issue = e.issue(e.bob, assignee_type="member", assignee_id=e.alice["id"], project_id=private["id"])
    hidden_id = next(i["id"] for i in e.inbox(e.alice) if i["issue_id"] == issue["id"])
    e.patch(issue["id"], user=e.bob, project_id=None)
    e.req("DELETE", f"/projects/{private['id']}/members/{e.alice['id']}", e.bob)
    e.comment(issue["id"], "new visible notification", e.bob)
    visible_ids = {i["id"] for i in e.inbox(e.alice) if i["issue_id"] == issue["id"]}
    assert visible_ids and hidden_id not in visible_ids
    token = e.req("POST", "/me/solo-token", json={"session_id": "personal-inbox-visibility-test"})["token"]

    def update(action: str) -> int:
        r = e.h.client.post("/team/node/v1/tool", headers=e.h.default_node["headers"], json={
            "token": token, "name": "inbox_update", "args": {
                "space": e.space, "action": action, "item_ids": sorted(visible_ids),
            },
        })
        assert r.status_code == 200, r.text
        return r.json()["result"]["count"]

    assert update("read") == len(visible_ids)
    assert update("archive") == len(visible_ids)
    with e.h.ctx.session() as session:
        hidden = session.get(tm.TeamInboxItem, hidden_id)
        assert not hidden.read and not hidden.archived
        hidden.archived = True  # 此成员看不到之前归档的私有通知。
    assert update("unarchive") == len(visible_ids)
    with e.h.ctx.session() as session:
        assert session.get(tm.TeamInboxItem, hidden_id).archived


def test_archived_page_cursor_filters_and_facets() -> None:
    e = Env()
    issues = [e.issue(user=e.bob, title=f"I{n}", priority="high" if n % 2 else "low") for n in range(5)]
    for issue in issues:
        e.comment(issue["id"], "1")
        e.comment(issue["id"], "2")
    e.req("POST", f"/spaces/{e.space}/inbox/archive-all", e.bob)
    base = f"/spaces/{e.space}/inbox/archived"
    first = e.req("GET", f"{base}/page?limit=2", e.bob)
    assert first["has_more"] is True and first["next_cursor"]
    # 按组翻页，一组合并成一行（组里最新那条）
    assert len({i["issue_id"] for i in first["items"]}) == 2 and len(first["items"]) == 2
    seen = {i["issue_id"] for i in first["items"]}
    cursor = first["next_cursor"]
    while cursor:
        page = e.req("GET", f"{base}/page?limit=2&cursor={cursor}", e.bob)
        assert not seen & {i["issue_id"] for i in page["items"]}
        seen |= {i["issue_id"] for i in page["items"]}
        cursor = page["next_cursor"]
    assert seen == {i["id"] for i in issues}
    # 服务端筛选覆盖全部归档；游标换了筛选不能接着用
    high = e.req("GET", f"{base}/page?priorities=high", e.bob)
    assert {i["issue_id"] for i in high["items"]} == {issues[1]["id"], issues[3]["id"]}
    e.req("GET", f"{base}/page?priorities=high&cursor={first['next_cursor']}", e.bob, status=400)
    e.req("GET", f"{base}/page?limit=101", e.bob, status=400)
    # 只查一组（深链接到翻页外）
    one = e.req("GET", f"{base}/page?group_id={issues[0]['id']}", e.bob)
    assert {i["issue_id"] for i in one["items"]} == {issues[0]["id"]}
    # 计数：每维按其他维的筛选算
    facets = e.req("GET", f"{base}/facets?priorities=high", e.bob)
    assert facets["priorities"] == {"high": 2, "low": 3}
    assert facets["statuses"] == {"todo": 2}
    assert facets["actors"] == {f"member:{e.alice['id']}": 2}
    assert facets["unread_count"] == 2
    assert facets["actor_names"] == {f"member:{e.alice['id']}": "Alice"}
    # 任务又来了新通知（未归档）→ 整组不在归档里
    e.comment(issues[0]["id"], "3")
    assert issues[0]["id"] not in {i["issue_id"] for i in e.req("GET", f"{base}/page", e.bob)["items"]}



def test_issue_read_marks_every_unread_row_in_its_group_and_skips_archived() -> None:
    """在任务页打开任务 → 我在这条任务上的未读通知全标已读（组里每条），已归档的不动；别的任务不动；
    没有未读时计数 0；外人 404（照 Multica MarkInboxReadByIssue）。"""
    e = Env()
    a = e.issue(title="A")["id"]
    b = e.issue(title="B")["id"]
    for text in ("one", "two"):
        e.comment(a, text, e.bob)
    e.comment(b, "other", e.bob)
    with e.h.ctx.session() as s:
        rows = list(s.scalars(select(tm.TeamInboxItem).where(tm.TeamInboxItem.issue_id == a,
                                                             tm.TeamInboxItem.recipient_id == e.alice["id"])))
        assert len(rows) >= 2
        rows[0].archived = True
        archived_id = rows[0].id
    unread_a = sum(1 for r in e.inbox(e.alice) if r["issue_id"] == a and not r["read"])
    assert unread_a >= 1
    assert e.req("POST", f"/issues/{a}/inbox/read", e.alice) == {"count": unread_a}
    after = e.inbox(e.alice)
    assert all(x["read"] for x in after if x["issue_id"] == a)
    assert any(not x["read"] for x in after if x["issue_id"] == b)
    with e.h.ctx.session() as s:
        assert s.get(tm.TeamInboxItem, archived_id).read is False
    assert any(ev["type"] == "inbox:batch" for ev in e.h.events_for(e.alice))
    assert e.req("POST", f"/issues/{a}/inbox/read", e.alice) == {"count": 0}
    outsider = e.h.add_user("dave")  # 没加进团队空间的人
    assert e.h.client.post(f"/team/v1/issues/{a}/inbox/read", headers=outsider["headers"]).status_code == 404


def test_list_shows_one_row_per_group() -> None:
    """列表接口一组一行：显示最新通知，定位最早有落点的未读内容；最近一次运行失败的标 failed，
    失败原因取失败后数字员工发的报错评论；目标通知各占一行。整份通知不再逐条下发。"""
    e = Env()
    e.req("PUT", f"/spaces/{e.space}/notification-preferences", e.alice,
          json={"preferences": {"status_changes": "all"}})
    emp = e.employee()
    issue = e.issue(user=e.bob, assignee_type="member", assignee_id=e.alice["id"])
    other = e.issue(user=e.bob)
    first = e.comment(issue["id"], "first", e.bob)
    second = e.comment(issue["id"], "second", e.bob)
    e.patch(issue["id"], e.bob, status="in_progress")
    rows = e.inbox(e.alice)
    mine = [r for r in rows if r["issue_id"] == issue["id"]]
    assert len(mine) >= 3
    listed = e.req("GET", f"/spaces/{e.space}/inbox", e.alice)["items"]
    assert [r["issue_id"] for r in listed].count(issue["id"]) == 1
    row = next(r for r in listed if r["issue_id"] == issue["id"])
    assert row["id"] == mine[0]["id"] and row["type"] == "status_changed"
    assert row["landing"] == {"kind": "comment", "id": first["id"]}
    e.req("POST", f"/inbox/{row['id']}/read", e.alice)
    (old,) = e.req("GET", f"/spaces/{e.space}/inbox", e.alice)["items"]
    assert old["landing"] == {"kind": "comment", "id": second["id"]}
    e.patch(issue["id"], e.bob, status="in_review")
    (latest,) = e.req("GET", f"/spaces/{e.space}/inbox", e.alice)["items"]
    assert latest["landing"] is None
    with e.h.ctx.session() as s:
        for n, (type_, actor_type, actor_id, body) in enumerate((
                ("task_failed", "employee", emp, "run failed"),
                ("new_comment", "employee", emp, "fatal: unable to access " + "x" * 300))):
            s.add(tm.TeamInboxItem(id=f"tinb_f{n}", space_id=e.space, recipient_id=e.alice["id"], type=type_,
                                   severity="info", issue_id=other["id"], title="t", body=body, actor_type=actor_type,
                                   actor_id=actor_id, details_json={"run_id": "run-f"} if n == 0 else {}, read=False, archived=False,
                                   created_at=f"2099-01-01T00:00:0{n}Z"))
        for n in range(2):
            s.add(tm.TeamInboxItem(id=f"tinb_g{n}", space_id=e.space, recipient_id=e.alice["id"], type="goal_paused",
                                   severity="action_required", issue_id=None, title="g", body="", actor_type=None,
                                   actor_id=None, details_json={"goal_id": "g1"}, read=False, archived=False,
                                   created_at=f"2098-01-01T00:00:0{n}Z"))
    listed = e.req("GET", f"/spaces/{e.space}/inbox", e.alice)["items"]
    failed = next(r for r in listed if r["issue_id"] == other["id"])
    assert failed["id"] == "tinb_f1" and failed["failed"] is True
    assert failed["landing"] == {"kind": "run", "id": "run-f"}
    assert failed["failure_text"].startswith("fatal: unable to access") and failed["failure_text"].endswith("…")
    assert "failed" not in row
    assert {r["id"] for r in listed if r["type"] == "goal_paused"} == {"tinb_g0", "tinb_g1"}


def test_active_inbox_pages_groups_and_filters_outside_first_page() -> None:
    e = Env()
    first = e.issue(user=e.bob, title="earliest", priority="high")
    e.comment(first["id"], "First comment")
    for n in range(51):
        issue = e.issue(user=e.bob, title=f"newer {n}", priority="low")
        e.comment(issue["id"], "Comment")
    base = f"/spaces/{e.space}/inbox"
    page = e.req("GET", base, e.bob)
    assert page["has_more"] and len(page["items"]) == 50
    tail = e.req("GET", base, e.bob, params={"cursor": page["next_cursor"]})
    assert not tail["has_more"] and len(tail["items"]) == 2
    assert tail["items"][-1]["issue_id"] == first["id"]
    assert len({i["issue_id"] for i in page["items"] + tail["items"]}) == 52
    filtered = e.req("GET", base, e.bob, params={"priorities": "high"})
    assert filtered["items"] == [tail["items"][-1]] and not filtered["has_more"]
    e.req("GET", base, e.bob, params={"cursor": page["next_cursor"], "priorities": "high"}, status=400)
    e.req("GET", base, e.alice, params={"cursor": page["next_cursor"]}, status=400)
    targeted = e.req("GET", base, e.bob, params={"group_id": first["id"]})
    assert targeted["items"] == filtered["items"]
    facets = e.req("GET", f"{base}/facets", e.bob)
    assert facets["priorities"] == {"high": 1, "low": 51}
    assert facets["unread_count"] == 52


def test_inbox_filters_group_notifications_by_type_and_local_received_day() -> None:
    e = Env()
    today_issue = e.issue(title="Today's assignment", assignee_type="member", assignee_id=e.bob["id"])
    old_issue = e.issue(title="Older assignment", assignee_type="member", assignee_id=e.bob["id"])
    third_issue = e.issue(user=e.bob, title="Commented task")
    e.comment(third_issue["id"], "An update")
    today = now_dt().date().isoformat()
    with e.h.ctx.session() as s:
        for item in s.scalars(select(tm.TeamInboxItem).where(tm.TeamInboxItem.recipient_id == e.bob["id"])):
            item.created_at = iso_after(-10 * 86400) if item.issue_id == old_issue["id"] else f"{today}T00:10:00Z"

    base = f"/spaces/{e.space}/inbox"
    assignment = {"types": "group:assign", "today": today, "time_zone": "UTC"}
    this_week = e.req("GET", base, e.bob, params={**assignment, "received_dates": "last_7_days"})
    assert [row["issue_id"] for row in this_week["items"]] == [today_issue["id"]]
    today_in_los_angeles = e.req("GET", base, e.bob, params={**assignment, "received_dates": "today",
                                                         "time_zone": "America/Los_Angeles"})
    assert today_in_los_angeles["items"] == []
    other_types = e.req("GET", base, e.bob, params={**assignment, "negated": "types"})
    assert [row["issue_id"] for row in other_types["items"]] == [third_issue["id"]]
    facets = e.req("GET", f"{base}/facets", e.bob, params=assignment)
    assert facets["received_dates"] == {"today": 1, "last_7_days": 1, "last_30_days": 2}


def test_opted_in_assignment_archives_only_the_initiator_notifications() -> None:
    e = Env()
    employee = e.employee()
    issue = e.issue(e.bob)
    e.req("POST", f"/issues/{issue['id']}/subscribe", e.carol)
    e.comment(issue["id"], "New discussion")
    original = {row["id"] for row in e.inbox(e.bob)}
    assert original
    e.req("PUT", f"/spaces/{e.space}/notification-preferences", e.bob,
          json={"preferences": {"auto_archive_agent_trigger": "all"}})
    e.patch(issue["id"], e.bob, assignee_type="employee", assignee_id=employee)
    assert not (original & {row["id"] for row in e.inbox(e.bob)})
    assert any(event["payload"].get("reason") == "agent_triggered" for event in e.events(e.bob["id"]))
    assert any(row["issue_id"] == issue["id"] for row in e.inbox(e.carol))


def test_muting_squad_handoffs_keeps_human_mentions_and_replies() -> None:
    e = Env()
    leader, member = e.employee(), e.employee()
    squad = e.req("POST", f"/spaces/{e.space}/squads", json={"name": "Review", "leader_id": leader})
    squad_id = squad["id"]
    e.req("POST", f"/squads/{squad_id}/members", json={"member_type": "employee", "member_id": member})
    issue_id = e.issue(assignee_type="squad", assignee_id=squad_id)["id"]
    e.req("POST", f"/issues/{issue_id}/subscribe", e.bob)
    e.req("POST", f"/issues/{issue_id}/subscribe", e.carol)
    e.req("PUT", f"/spaces/{e.space}/notification-preferences", e.bob,
          json={"preferences": {"squad_handoffs": "muted"}})

    def leader_post(content, *, parent=None):
        with e.h.ctx.session() as session:
            comments = e.h.ctx.services["comments"]
            return comments.create_comment(session, e.h.ctx, issue_id=issue_id, actor_type="employee",
                                           actor_id=leader, content=content, parent_id=parent).id

    internal = leader_post(m("employee", member))
    assert internal not in {row["details"].get("comment_id") for row in e.inbox(e.bob)}
    assert internal in {row["details"].get("comment_id") for row in e.inbox(e.carol)}
    direct = leader_post(f"{m('employee', member)} {m('member', e.bob['id'])}")
    assert any(row["type"] == "mentioned" and row["details"].get("comment_id") == direct for row in e.inbox(e.bob))
    human = e.comment(issue_id, "Request", e.alice)["id"]
    response = leader_post(m("employee", member), parent=human)
    assert response in {row["details"].get("comment_id") for row in e.inbox(e.bob)}


def test_muting_a_called_in_squad_drops_dispatch_but_keeps_human_reply() -> None:
    e = Env()
    lead, worker = e.employee(), e.employee()
    squad = e.req("POST", f"/spaces/{e.space}/squads", json={"name": "Review", "leader_id": lead})
    e.req("POST", f"/squads/{squad['id']}/members", json={"member_type": "employee", "member_id": worker})
    issue = e.issue(assignee_type="member", assignee_id=e.alice["id"])
    for user in (e.bob, e.carol):
        e.req("POST", f"/issues/{issue['id']}/subscribe", user)
    e.req("PUT", f"/spaces/{e.space}/notification-preferences", e.bob,
          json={"preferences": {"squad_handoffs": "muted"}})
    invoked = e.comment(issue["id"], m("squad", squad["id"]))
    with e.h.ctx.session() as session:
        run = session.scalars(select(tm.TeamRun).where(tm.TeamRun.issue_id == issue["id"],
                                                       tm.TeamRun.employee_id == lead)).one()
        assert run.trigger_comment_id == invoked["id"]
        create = e.h.ctx.services["comments"].create_comment
        dispatch = create(session, e.h.ctx, issue_id=issue["id"], actor_type="employee", actor_id=lead,
                          content=f"{m('employee', worker)} review", run_id=run.id).id
        reply = create(session, e.h.ctx, issue_id=issue["id"], actor_type="employee", actor_id=lead,
                       content="I am reviewing this", run_id=run.id, parent_id=invoked["id"]).id
    bob = {row["details"].get("comment_id") for row in e.inbox(e.bob)}
    carol = {row["details"].get("comment_id") for row in e.inbox(e.carol)}
    assert reply in bob and dispatch not in bob
    assert {reply, dispatch} <= carol
