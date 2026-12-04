"""第 16 项：快捷操作（CRUD 与校验、可见性与权限、运行走评论触发、渲染、实时事件）。"""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import select

from awb_cp.team import models as tm
from awb_cp.team.core import iso, new_id
from team_harness import TeamHarness


class Env:
    def __init__(self) -> None:
        self.h = h = TeamHarness()
        self.alice, self.bob, self.carol = h.add_user("alice"), h.add_user("bob"), h.add_user("carol")
        self.outsider = h.add_user("dave")
        self.space = self.call("POST", "/spaces", json={"name": "Acme", "slug": "acme", "issue_prefix": "ACM"})["id"]
        for user in (self.bob, self.carol):
            self.call("POST", f"/spaces/{self.space}/members", json={"user_id": user["id"], "role": "member"})

    def raw(self, method: str, path: str, user: dict | None = None, **kw: Any) -> Any:
        return self.h.client.request(method, f"/team/v1{path}", headers=(user or self.alice)["headers"], **kw)

    def call(self, method: str, path: str, user: dict | None = None, **kw: Any) -> Any:
        r = self.raw(method, path, user, **kw)
        assert r.status_code == 200, r.text
        return r.json()["result"]

    def employee(self, owner: dict | None = None, *, access: str = "space", name: str = "Bot") -> str:
        ai = self.h.store.create_user(username=f"emp_{uuid.uuid4().hex[:8]}", password="x", kind="ai")
        with self.h.ctx.session() as s:
            s.add(tm.TeamEmployee(model="m", user_id=ai["id"], space_id=self.space, owner_id=(owner or self.alice)["id"],
                                  name=name, avatar="", engine="claude", access=access, access_members_json=[],
                                  starters_json=[], custom_env_json={}, mcp_config_json={},
                                  created_at=iso(), updated_at=iso()))
        return ai["id"]

    def squad(self, leader: str, name: str = "Delivery") -> str:
        sid = new_id("tsq")
        with self.h.ctx.session() as s:
            s.add(tm.TeamSquad(id=sid, space_id=self.space, name=name, leader_id=leader, creator_id=self.alice["id"],
                               created_at=iso(), updated_at=iso()))
        return sid

    def create(self, user: dict | None = None, **body: Any) -> Any:
        return self.raw("POST", f"/spaces/{self.space}/quick-actions", user,
                        json={"name": "Review", "prompt": "Please review.", **body})

    def qa(self, user: dict | None = None, **body: Any) -> dict:
        r = self.create(user, **body)
        assert r.status_code == 200, r.text
        return r.json()["result"]

    def listing(self, user: dict | None = None, **params: Any) -> list[dict]:
        return self.call("GET", f"/spaces/{self.space}/quick-actions", user, params=params)

    def issue(self) -> dict:
        return self.call("POST", f"/spaces/{self.space}/issues", json={"title": "T", "allow_duplicate": True})

    def runs_of(self, issue_id: str) -> list[tm.TeamRun]:
        with self.h.ctx.session() as s:
            rows = list(s.scalars(select(tm.TeamRun).where(tm.TeamRun.issue_id == issue_id)))
            s.expunge_all()
            return rows

    def events(self, prefix: str) -> list[dict]:
        return [ev for ev in self.h.delivered if ev["type"].startswith(prefix)]


def test_create_validates_fields_and_prompt() -> None:
    e = Env()
    emp = e.employee()
    assert e.create(name="x" * 33).status_code == 400
    assert e.create(description="d" * 201).status_code == 400
    assert e.create(prompt="p" * 4001).status_code == 400
    r = e.create(prompt="Summarise {{issue.title}}")
    assert r.status_code == 400 and "{{issue.title}}" in r.json()["error"]
    for kind in ("employee", "squad", "member", "all"):
        assert e.create(prompt=f"ping [@x](mention://{kind}/abc)").status_code == 400, kind
    assert e.create(prompt="see [ACM-1](mention://issue/abc)").status_code == 200
    assert e.create(target_type="agent", target_id=emp).status_code == 400
    assert e.create(target_type="employee").status_code == 400
    assert e.create(target_type="employee", target_id="nope").status_code == 400
    qa = e.qa(name="  Code review ", target_type="employee", target_id=emp, description=" d ")
    assert (qa["name"], qa["description"], qa["target_name"], qa["target_public"], qa["target_missing"],
            qa["visibility"], qa["status"], qa["use_count"]) == ("Code review", "d", "Bot", True, False,
                                                                 "public", "active", 0)


def test_visibility_rules() -> None:
    e = Env()
    public_emp, private_emp = e.employee(), e.employee(e.bob, access="private")
    # 成员不能建团队操作；私有可以，可用自己能调用的私有数字员工
    r = e.create(e.bob, visibility="public")
    assert r.status_code == 403 and r.json()["code"] == "team_admin_required"
    mine = e.qa(e.bob, visibility="private", target_type="employee", target_id=private_emp)
    assert mine["target_public"] is False
    # 团队操作的目标必须人人可调用
    assert e.create(target_type="employee", target_id=private_emp).status_code == 400
    sq_private = e.squad(private_emp)
    assert e.create(target_type="squad", target_id=sq_private).status_code == 400
    team = e.qa(target_type="squad", target_id=e.squad(public_emp))
    assert team["target_name"] == "Delivery"
    # 列表：别人的私有操作看不到；外人 404
    assert {a["id"] for a in e.listing(e.bob)} == {mine["id"], team["id"]}
    assert {a["id"] for a in e.listing(e.carol)} == {team["id"]}
    assert e.raw("GET", f"/spaces/{e.space}/quick-actions", e.outsider).status_code == 404
    # 别人的私有操作：改 / 删 / 运行都 404
    issue = e.issue()
    assert e.raw("PATCH", f"/quick-actions/{mine['id']}", e.carol, json={"name": "x"}).status_code == 404
    assert e.raw("DELETE", f"/quick-actions/{mine['id']}", e.alice).status_code == 404
    assert e.raw("POST", f"/issues/{issue['id']}/quick-actions/{mine['id']}/run", e.carol).status_code == 404
    # 成员不能改团队操作，也不能把私有的改成团队的
    assert e.raw("PATCH", f"/quick-actions/{team['id']}", e.bob, json={"prompt": "x"}).status_code == 403
    assert e.raw("PATCH", f"/quick-actions/{mine['id']}", e.bob, json={"visibility": "public"}).status_code == 403
    # admin 把团队操作改绑私有员工被拒
    r = e.raw("PATCH", f"/quick-actions/{team['id']}", json={"target_type": "employee", "target_id": private_emp})
    assert r.status_code == 400
    # 成员删不了团队操作；创建者删自己的私有操作
    assert e.raw("DELETE", f"/quick-actions/{team['id']}", e.bob).status_code == 403
    assert e.call("DELETE", f"/quick-actions/{mine['id']}", e.bob) == {"deleted": True}


def test_archive_restore_limit_and_ordering() -> None:
    e = Env()
    ids = [e.qa(name=f"A{i}")["id"] for i in range(30)]
    r = e.create(name="overflow")
    assert r.status_code == 400 and r.json()["code"] == "team_quick_action_limit"
    e.call("PATCH", f"/quick-actions/{ids[0]}", json={"status": "archived"})
    assert len(e.listing()) == 29 and len(e.listing(include_archived="true")) == 30
    extra = e.qa(name="extra")
    r = e.raw("PATCH", f"/quick-actions/{ids[0]}", json={"status": "active"})
    assert r.status_code == 400 and r.json()["code"] == "team_quick_action_limit"
    e.call("PATCH", f"/quick-actions/{extra['id']}", json={"status": "archived"})
    assert e.call("PATCH", f"/quick-actions/{ids[0]}", json={"status": "active"})["status"] == "active"
    # 按 use_count 降序
    issue = e.issue()
    for _ in range(2):
        e.call("POST", f"/issues/{issue['id']}/quick-actions/{ids[5]}/run")
    e.call("POST", f"/issues/{issue['id']}/quick-actions/{ids[7]}/run")
    top = e.listing()[:2]
    assert [(a["id"], a["use_count"]) for a in top] == [(ids[5], 2), (ids[7], 1)]
    assert top[0]["last_used_at"]
    # 归档的不能运行
    r = e.raw("POST", f"/issues/{issue['id']}/quick-actions/{extra['id']}/run")
    assert r.status_code == 400 and r.json()["code"] == "team_quick_action_archived"


def test_run_posts_comment_and_triggers() -> None:
    e = Env()
    emp = e.employee(name="Reviewer")
    issue = e.issue()
    qa = e.qa(target_type="employee", target_id=emp, prompt="Please review the change.")
    res = e.call("POST", f"/issues/{issue['id']}/quick-actions/{qa['id']}/run", e.bob)
    assert res["content"] == f"[@Reviewer](mention://employee/{emp})\n\nPlease review the change."
    assert (res["quick_action_id"], res["author_type"], res["author_id"], res["type"]) == (
        qa["id"], "member", e.bob["id"], "comment")
    assert [(o["target_id"], o["status"]) for o in res["trigger_outcomes"]] == [(emp, "queued")]
    (run,) = e.runs_of(issue["id"])
    assert (run.employee_id, run.trigger_comment_id, run.originator_user_id) == (emp, res["id"], e.bob["id"])
    # 评论事件里带 quick_action_id（时间线据此折叠成卡片）
    created = [ev for ev in e.events("comment:created") if ev["payload"]["comment"]["id"] == res["id"]]
    assert created[0]["payload"]["comment"]["quick_action_id"] == qa["id"]
    # 小队目标：提及写小队，leader 跑
    leader = e.employee(name="Lead")
    sq = e.squad(leader, name="Squad A")
    sq_qa = e.qa(name="Plan", target_type="squad", target_id=sq)
    issue2 = e.issue()
    res = e.call("POST", f"/issues/{issue2['id']}/quick-actions/{sq_qa['id']}/run")
    assert res["content"].startswith(f"[@Squad A](mention://squad/{sq})\n\n")
    (run,) = e.runs_of(issue2["id"])
    assert (run.employee_id, run.squad_id) == (leader, sq)
    # 无目标：只有提示词，不触发
    plain = e.qa(name="Checklist", prompt="- [ ] tests\n- [ ] docs")
    res = e.call("POST", f"/issues/{issue2['id']}/quick-actions/{plain['id']}/run")
    assert res["content"] == "- [ ] tests\n- [ ] docs" and res["trigger_outcomes"] == []


def test_run_permission_gate_and_target_unavailable() -> None:
    e = Env()
    emp = e.employee(e.bob, access="space")
    qa = e.qa(target_type="employee", target_id=emp)
    issue = e.issue()
    # 员工之后改成私有：别人点了 403 invocation_not_allowed，不发评论
    with e.h.ctx.session() as s:
        s.get(tm.TeamEmployee, emp).access = "private"
    listed = e.listing(e.carol)[0]
    assert listed["target_public"] is False
    for path in ("run", "render"):
        r = e.raw("POST", f"/issues/{issue['id']}/quick-actions/{qa['id']}/{path}", e.carol)
        assert r.status_code == 403 and r.json()["code"] == "invocation_not_allowed"
    assert e.call("GET", f"/issues/{issue['id']}/comments") == []
    # 所有者仍可用
    assert e.call("POST", f"/issues/{issue['id']}/quick-actions/{qa['id']}/run", e.bob)["trigger_outcomes"]
    # 员工归档：409 target_unavailable，列表标 target_missing
    with e.h.ctx.session() as s:
        s.get(tm.TeamEmployee, emp).archived_at = iso()
    r = e.raw("POST", f"/issues/{issue['id']}/quick-actions/{qa['id']}/run", e.bob)
    assert r.status_code == 409 and r.json()["code"] == "target_unavailable"
    assert e.listing()[0]["target_missing"] is True
    # 外人看不到任务
    assert e.raw("POST", f"/issues/{issue['id']}/quick-actions/{qa['id']}/run", e.outsider).status_code == 404


def test_render_returns_body_without_posting() -> None:
    e = Env()
    emp = e.employee(name="Reviewer")
    qa = e.qa(target_type="employee", target_id=emp, prompt="Check it.")
    issue = e.issue()
    out = e.call("POST", f"/issues/{issue['id']}/quick-actions/{qa['id']}/render", e.bob)
    assert out == {"content": f"[@Reviewer](mention://employee/{emp})\n\nCheck it."}
    assert e.call("GET", f"/issues/{issue['id']}/comments") == [] and e.runs_of(issue["id"]) == []
    assert e.listing()[0]["use_count"] == 0


def test_realtime_events_scope() -> None:
    e = Env()
    team = e.qa(name="Team")
    mine = e.qa(e.bob, name="Mine", visibility="private")
    evs = e.events("quick_action:created")
    by_id = {ev["payload"]["quick_action"]["id"]: ev for ev in evs}
    assert by_id[team["id"]]["user_id"] is None and by_id[team["id"]]["space_id"] == e.space
    assert by_id[mine["id"]]["user_id"] == e.bob["id"]
    # 团队 → 私有：全空间收到 deleted
    e.call("PATCH", f"/quick-actions/{team['id']}", json={"visibility": "private"})
    deleted = e.events("quick_action:deleted")
    assert [(ev["payload"]["quick_action_id"], ev["user_id"]) for ev in deleted] == [(team["id"], None)]
    e.call("DELETE", f"/quick-actions/{mine['id']}", e.bob)
    assert e.events("quick_action:deleted")[-1]["user_id"] == e.bob["id"]


def test_patch_without_binding_fields_skips_binding_validation() -> None:
    """目标员工后来被归档：只改名字 / 提示词不被绑定校验卡住；改绑定才重验。"""
    e = Env()
    emp = e.employee()
    qa = e.qa(target_type="employee", target_id=emp)
    with e.h.ctx.session() as s:
        s.get(tm.TeamEmployee, emp).archived_at = iso()
    renamed = e.raw("PATCH", f"/quick-actions/{qa['id']}", json={"name": "Renamed"})
    assert renamed.status_code == 200 and renamed.json()["result"]["name"] == "Renamed"
    assert e.raw("PATCH", f"/quick-actions/{qa['id']}", json={"target_id": emp}).status_code == 400
