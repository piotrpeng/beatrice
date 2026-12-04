"""第 4 项（控制面）：评论线程、解决与结论、表情、编辑权限、墓碑、附件、时间线。"""

from __future__ import annotations

from typing import Any

from sqlalchemy import select

from awb_cp.team import models as tm
from awb_cp.team.core import ACTOR_EMPLOYEE
from awb_cp.team.mentions import parse_mentions
from team_harness import TeamHarness


class Env:
    def __init__(self) -> None:
        self.h = h = TeamHarness()
        self.alice, self.bob, self.carol, self.dave = (h.add_user(n) for n in ("alice", "bob", "carol", "dave"))
        self.space = h.client.post("/team/v1/spaces", json={"name": "Acme", "slug": "acme"},
                                   headers=self.alice["headers"]).json()["result"]["id"]
        for user, role in ((self.bob, "member"), (self.dave, "admin")):
            h.client.post(f"/team/v1/spaces/{self.space}/members", json={"user_id": user["id"], "role": role},
                          headers=self.alice["headers"])
        self.issue = self.req("POST", f"/spaces/{self.space}/issues", json={"title": "T", "allow_duplicate": True}).json()["result"]
        self.bus: list[tuple[str, dict[str, Any]]] = []
        for name in ("comment.created", "comment.updated", "comment.deleted", "reaction.added"):
            h.ctx.bus.on(name, lambda session, _n=name, **kw: self.bus.append((_n, kw)))

    def req(self, method: str, path: str, user: dict | None = None, **kw: Any) -> Any:
        return self.h.client.request(method, f"/team/v1{path}", headers=(user or self.alice)["headers"], **kw)

    def comment(self, user: dict | None = None, issue_id: str | None = None, **body: Any) -> Any:
        return self.req("POST", f"/issues/{issue_id or self.issue['id']}/comments", user,
                        json={"content": "hello", **body})

    def post(self, user: dict | None = None, **body: Any) -> dict:
        r = self.comment(user, **body)
        assert r.status_code == 200, r.text
        return r.json()["result"]

    def get(self, comment_id: str) -> dict | None:
        rows = self.req("GET", f"/issues/{self.issue['id']}/comments").json()["result"]
        return next((c for c in rows if c["id"] == comment_id), None)

    def revision(self) -> int:
        return self.req("GET", f"/issues/{self.issue['id']}").json()["result"]["revision"]

    def events(self) -> list[dict]:
        return self.h.events_for(self.alice)


def test_thread_structure_validation_and_bus() -> None:
    e = Env()
    rev = e.revision()
    root = e.post(content="root", suppress_employee_ids=["emp1"], steer_run_ids=["run1"])
    assert root["thread_root_id"] == root["id"] and root["parent_id"] is None and root["trigger_outcomes"] == []
    assert e.revision() == rev + 1
    name, kw = e.bus[-1]
    assert name == "comment.created" and kw["comment"].id == root["id"] and kw["issue"].id == e.issue["id"]
    assert kw["suppress_employee_ids"] == ["emp1"] and kw["steer_run_ids"] == ["run1"] and kw["run_id"] is None
    assert isinstance(kw["outcomes"], list)
    reply = e.post(e.bob, content="reply", parent_id=root["id"], type="progress_update")
    nested = e.post(content="nested", parent_id=reply["id"])
    assert (reply["thread_root_id"], nested["thread_root_id"], nested["parent_id"]) == (root["id"], root["id"],
                                                                                         reply["id"])
    other = e.req("POST", f"/spaces/{e.space}/issues", json={"title": "other"}).json()["result"]
    assert e.comment(issue_id=other["id"], parent_id=root["id"]).json()["code"] == "team_comment_parent_invalid"
    assert e.comment(type="system").status_code == 400
    assert e.comment(content="  ").status_code == 400
    assert e.comment(content="x" * (64 * 1024 + 1)).json()["code"] == "team_comment_too_large"
    created = [ev for ev in e.events() if ev["type"] == "comment:created"][0]["payload"]
    assert created["comment"]["id"] == root["id"] and created["issue_revision"] == rev + 1
    # 数字员工经服务函数发评论：记下 source_run_id
    with e.h.ctx.session() as s:
        svc = e.h.ctx.services["comments"]
        row = svc.create_comment(s, e.h.ctx, issue_id=e.issue["id"], actor_type=ACTOR_EMPLOYEE, actor_id="emp_x",
                                 content="done", parent_id=root["id"], run_id="trun_1")
        view = svc.comment_view(s, row)
    assert view["source_run_id"] == "trun_1" and view["author_type"] == "employee" and e.bus[-1][1]["run_id"] == "trun_1"


def test_resolve_conclusion_and_auto_reopen() -> None:
    e = Env()
    root = e.post(content="q")
    r1, r2 = e.post(content="a1", parent_id=root["id"]), e.post(content="a2", parent_id=root["id"])
    resolved = e.req("POST", f"/comments/{root['id']}/resolve", e.bob).json()["result"]
    assert resolved["id"] == root["id"] and resolved["resolved_at"] and resolved["resolved_by_id"] == e.bob["id"]
    assert resolved["conclusion_comment_id"] is None
    # 设为结论；一条讨论只一个结论
    assert e.req("POST", f"/comments/{r1['id']}/resolve").json()["result"]["conclusion_comment_id"] == r1["id"]
    assert e.req("POST", f"/comments/{r2['id']}/resolve").json()["result"]["conclusion_comment_id"] == r2["id"]
    # 已解决的讨论里回复 → 自动重开
    e.post(content="more", parent_id=r1["id"])
    after = e.get(root["id"])
    assert after["resolved_at"] is None and after["conclusion_comment_id"] is None
    types = [ev["type"] for ev in e.events()]
    assert types.count("comment:resolved") == 3 and types.count("comment:unresolved") == 1
    e.req("POST", f"/comments/{r2['id']}/resolve")
    reopened = e.req("DELETE", f"/comments/{r1['id']}/resolve").json()["result"]
    assert reopened["id"] == root["id"] and reopened["resolved_at"] is None
    # 删掉结论那条，线程仍算已解决但结论清空
    e.req("POST", f"/comments/{r2['id']}/resolve")
    e.req("DELETE", f"/comments/{r2['id']}")
    assert e.get(root["id"])["resolved_at"] and e.get(root["id"])["conclusion_comment_id"] is None


def test_reactions_idempotent_on_comment_and_issue() -> None:
    e = Env()
    c = e.post()
    a = e.req("POST", f"/comments/{c['id']}/reactions", json={"emoji": "👍"}).json()["result"]
    b = e.req("POST", f"/comments/{c['id']}/reactions", json={"emoji": "👍"}).json()["result"]
    assert a["id"] == b["id"] and [n for n, _ in e.bus].count("reaction.added") == 1
    assert e.bus[-1][1]["target"].id == c["id"] and e.bus[-1][1]["reaction"].emoji == "👍"
    e.req("POST", f"/comments/{c['id']}/reactions", e.bob, json={"emoji": "👍"})
    assert len(e.get(c["id"])["reactions"]) == 2
    assert e.req("DELETE", f"/comments/{c['id']}/reactions", json={"emoji": "👍"}).json()["result"]["removed"]
    assert not e.req("DELETE", f"/comments/{c['id']}/reactions", json={"emoji": "👍"}).json()["result"]["removed"]
    assert [r["actor_id"] for r in e.get(c["id"])["reactions"]] == [e.bob["id"]]
    e.req("POST", f"/issues/{e.issue['id']}/reactions", json={"emoji": "🎉"})
    detail = e.req("GET", f"/issues/{e.issue['id']}").json()["result"]
    assert [r["emoji"] for r in detail["reactions"]] == ["🎉"]
    assert e.req("POST", f"/comments/{c['id']}/reactions", json={"emoji": ""}).status_code == 400
    types = [ev["type"] for ev in e.events()]
    assert types.count("reaction:added") == 3 and types.count("reaction:removed") == 1


def test_edit_permissions_and_employee_comments() -> None:
    e = Env()
    c = e.post(e.bob, content="v1")
    assert e.req("PATCH", f"/comments/{c['id']}", e.alice, json={"content": "owner edit"}).status_code == 200
    assert e.req("PATCH", f"/comments/{c['id']}", e.dave, json={"content": "admin edit"}).status_code == 200
    mine = e.post(content="alice's")
    assert e.req("PATCH", f"/comments/{mine['id']}", e.bob, json={"content": "x"}).status_code == 403
    assert e.req("DELETE", f"/comments/{mine['id']}", e.bob).status_code == 403
    r = e.req("PATCH", f"/comments/{c['id']}", e.bob, json={"content": "v2", "expected_revision": 3})
    assert r.status_code == 200 and r.json()["result"]["revision"] == 4 and r.json()["result"]["trigger_outcomes"] == []
    name, kw = e.bus[-1]
    assert name == "comment.updated" and kw["prev_content"] == "admin edit" and kw["comment"].content == "v2"
    assert e.req("PATCH", f"/comments/{c['id']}", e.bob, json={"content": "v3", "expected_revision": 1}).status_code == 409
    with e.h.ctx.session() as s:
        bot = e.h.ctx.services["comments"].create_comment(
            s, e.h.ctx, issue_id=e.issue["id"], actor_type=ACTOR_EMPLOYEE, actor_id="emp_x", content="bot says")
        bot_id = bot.id
    assert e.req("PATCH", f"/comments/{bot_id}", e.alice, json={"content": "x"}).status_code == 403
    with e.h.ctx.session() as s:  # 它自己可以改
        e.h.ctx.services["comments"].update_comment(s, e.h.ctx, bot_id, actor_type=ACTOR_EMPLOYEE, actor_id="emp_x",
                                                    content="bot fixed")
    assert e.req("DELETE", f"/comments/{bot_id}", e.dave).status_code == 200
    assert e.get(bot_id) is None


def test_delete_tombstone_and_prune() -> None:
    e = Env()
    root = e.post(content="root")
    reply = e.post(e.bob, content="reply", parent_id=root["id"])
    e.req("POST", f"/comments/{root['id']}/reactions", json={"emoji": "👍"})
    assert e.req("DELETE", f"/comments/{root['id']}").status_code == 200
    stone = e.get(root["id"])
    assert stone["deleted_at"] and stone["content"] == "" and stone["reactions"] == []
    assert e.bus[-1][0] == "comment.deleted" and e.bus[-1][1]["comment"].id == root["id"]
    assert e.req("PATCH", f"/comments/{root['id']}", json={"content": "x"}).status_code == 404
    assert e.req("POST", f"/comments/{root['id']}/reactions", json={"emoji": "x"}).status_code == 404
    # 删掉最后一条回复 → 墓碑也随之消失
    assert e.req("DELETE", f"/comments/{reply['id']}", e.bob).status_code == 200
    assert e.get(root["id"]) is None and e.get(reply["id"]) is None
    deleted = [ev["payload"]["comment_id"] for ev in e.events() if ev["type"] == "comment:deleted"]
    assert deleted == [reply["id"], root["id"]]
    leaf = e.post(content="leaf")
    e.req("DELETE", f"/comments/{leaf['id']}")
    assert e.get(leaf["id"]) is None


def test_attachments_link_to_comment_and_issue() -> None:
    e = Env()

    def upload(space: str, user: dict) -> dict:
        return e.h.client.post(f"/team/v1/spaces/{space}/blobs", content=b"data",
                               headers={**user["headers"], "X-Filename": "log.txt", "Content-Type": "text/plain"}
                               ).json()["result"]

    blob = upload(e.space, e.alice)
    c = e.post(content="see file", attachment_ids=[blob["id"]], steer_run_ids=["run1"])
    att = c["attachments"][0]
    assert (att["blob_id"], att["filename"], att["size_bytes"], att["comment_id"]) == (blob["id"], "log.txt", 4, c["id"])
    assert e.bus[-1][1]["steer_run_ids"] == []  # 带附件不插话
    assert e.h.client.get(f"/team/v1/blobs/{att['blob_id']}", headers=e.alice["headers"]).content == b"data"
    s2 = e.h.client.post("/team/v1/spaces", json={"name": "B", "slug": "bee"}, headers=e.carol["headers"]).json()["result"]
    foreign = upload(s2["id"], e.carol)
    assert e.comment(attachment_ids=[foreign["id"]]).json()["code"] == "team_attachment_not_found"
    issue_blob = upload(e.space, e.bob)
    r = e.req("PATCH", f"/issues/{e.issue['id']}", e.bob, json={"attachment_ids": [issue_blob["id"]]})
    assert [a["blob_id"] for a in r.json()["result"]["attachments"]] == [issue_blob["id"]]
    again = e.req("PATCH", f"/issues/{e.issue['id']}", e.bob, json={"attachment_ids": [issue_blob["id"]]}).json()
    assert len(again["result"]["attachments"]) == 1  # 重复挂是空操作
    with e.h.ctx.session() as s:
        assert len(s.scalars(select(tm.TeamAttachment)).all()) == 2


def test_embedded_attachments_are_marked_and_kept() -> None:
    """正文里粘贴 / 拖入嵌进去的附件带 embedded 标记（任务 / 评论都是），回形针加的不带；删掉正文引用不影响附件记录。"""
    e = Env()

    def upload(name: str) -> dict:
        image = bytes.fromhex("474946383961a0007800000000")
        return e.h.client.post(f"/team/v1/spaces/{e.space}/blobs", content=image,
                               headers={**e.alice["headers"], "X-Filename": name, "Content-Type": "image/gif"}
                               ).json()["result"]

    pasted, clip = upload("pasted.gif"), upload("clip.gif")
    r = e.req("PATCH", f"/issues/{e.issue['id']}", e.alice,
              json={"attachment_ids": [clip["id"]], "inline_attachment_ids": [pasted["id"]]})
    flags = {a["filename"]: a["embedded"] for a in r.json()["result"]["attachments"]}
    assert flags == {"pasted.gif": True, "clip.gif": False}
    c = e.post(content="![x](attachment://%s)" % pasted["id"], inline_attachment_ids=[pasted["id"]],
               attachment_ids=[clip["id"]])
    assert {a["filename"]: a["embedded"] for a in c["attachments"]} == {"pasted.gif": True, "clip.gif": False}
    assert {(a["image_width"], a["image_height"]) for a in c["attachments"]} == {(160, 120)}
    path = f"/issues/{e.issue['id']}/timeline/attachments"
    album = e.req("GET", path).json()["result"]
    assert [a["comment_id"] for a in album] == [None, None, c["id"], c["id"]]
    assert [a["comment_created_at"] for a in album] == [None, None, c["created_at"], c["created_at"]]
    assert [a["comment_content"] for a in album] == [None, None, c["content"], None]
    assert {(a["image_width"], a["image_height"]) for a in album} == {(160, 120)}
    assert e.req("GET", path, e.carol).status_code == 404
    # 任务描述改成不含图：附件记录还在，仍是 embedded
    r = e.req("PATCH", f"/issues/{e.issue['id']}", e.alice, json={"description": "no image now"})
    assert {a["filename"]: a["embedded"] for a in r.json()["result"]["attachments"]}["pasted.gif"] is True


def test_timeline_merges_comments_and_activity() -> None:
    e = Env()
    root = e.post(content="first")
    e.req("PATCH", f"/issues/{e.issue['id']}", json={"status": "in_progress"})
    e.post(content="second", parent_id=root["id"])
    e.req("POST", f"/comments/{root['id']}/reactions", json={"emoji": "👀"})
    entries = e.req("GET", f"/issues/{e.issue['id']}/timeline").json()["result"]["entries"]
    kinds = [(x["type"], x.get("action") or x.get("content")) for x in entries]
    assert kinds == [("activity", "created"), ("comment", "first"), ("activity", "status_changed"),
                     ("comment", "second")]
    assert entries[1]["comment_type"] == "comment" and entries[1]["reactions"][0]["emoji"] == "👀"
    assert entries[3]["thread_root_id"] == root["id"]
    assert entries[2]["details"] == {"from": "todo", "to": "in_progress"}


def test_timeline_pages_mix_activity_and_comments_with_context(monkeypatch) -> None:
    from awb_cp.team import comments as team_comments

    e = Env()
    path = f"/issues/{e.issue['id']}/timeline"
    roots = [e.post(content=f"c{i}") for i in range(3)]
    reply = e.post(content="late reply", parent_id=roots[0]["id"])
    full = e.req("GET", path).json()["result"]
    assert [x.get("content") or x.get("action") for x in full["entries"]] == ["created", "c0", "c1", "c2", "late reply"]
    assert full["next_cursor"] is None

    monkeypatch.setattr(team_comments, "TIMELINE_PAGE_SIZE", 2)
    first = e.req("GET", path).json()["result"]
    assert [x["content"] for x in first["entries"]] == ["c0", "c2", "late reply"]
    earlier = e.req("GET", path, params={"cursor": first["next_cursor"]}).json()["result"]
    assert [x["content"] for x in earlier["entries"]] == ["c0", "c1"]
    last = e.req("GET", path, params={"cursor": earlier["next_cursor"]}).json()["result"]
    assert last["next_cursor"] is None
    assert [x["action"] for x in last["entries"]] == ["created"]
    thread = e.req("GET", f"{path}/thread/{reply['id']}").json()["result"]
    assert {x["id"] for x in thread} == {roots[0]["id"], reply["id"]}
    hits = e.req("GET", f"{path}/search", params={"q": "C1"}).json()["result"]
    assert hits == [{
        "id": roots[1]["id"], "content": "c1", "thread_root_id": roots[1]["id"],
        "thread_created_at": roots[1]["created_at"], "thread_resolved": False,
        "conclusion_comment_id": None, "thread_is_quick_action": False,
    }]
    assert e.req("POST", f"/comments/{reply['id']}/resolve").status_code == 200
    hits = e.req("GET", f"{path}/search", params={"q": "late reply"}).json()["result"]
    assert hits[0]["thread_root_id"] == roots[0]["id"]
    assert hits[0]["thread_resolved"] is True
    assert hits[0]["conclusion_comment_id"] == reply["id"]


def test_timeline_search_includes_escaped_punctuation_and_entities() -> None:
    e = Env()
    comment = e.post(content=r"First a\*b, then Chips &amp; Salsa")
    for query in ("a*b", "Chips & Salsa"):
        result = e.req("GET", f"/issues/{e.issue['id']}/timeline/search", params={"q": query})
        assert result.status_code == 200, result.text
        assert [hit["id"] for hit in result.json()["result"]] == [comment["id"]]


def test_quoted_mentions_escaped_by_client_do_not_parse() -> None:
    # 客户端批注把引用里的标点转成实体（reply-annotation.ts quoteText）
    quoted = "> &#91;@Eve&#93;&#40;mention&#58;//employee/e1&#41;\n\nok [@Bob](mention://member/u2)"
    assert [(m.type, m.id) for m in parse_mentions(quoted)] == [("member", "u2")]


def test_outsider_gets_404() -> None:
    e = Env()
    c = e.post()
    for method, path, body in (
        ("GET", f"/issues/{e.issue['id']}/comments", None),
        ("POST", f"/issues/{e.issue['id']}/comments", {"content": "x"}),
        ("GET", f"/issues/{e.issue['id']}/timeline", None),
        ("GET", f"/issues/{e.issue['id']}/timeline/search?q=hello", None),
        ("PATCH", f"/comments/{c['id']}", {"content": "x"}),
        ("DELETE", f"/comments/{c['id']}", None),
        ("POST", f"/comments/{c['id']}/resolve", None),
        ("DELETE", f"/comments/{c['id']}/resolve", None),
        ("POST", f"/comments/{c['id']}/reactions", {"emoji": "x"}),
        ("POST", f"/issues/{e.issue['id']}/reactions", {"emoji": "x"}),
    ):
        assert e.req(method, path, e.carol, json=body).status_code == 404, (method, path)
    assert e.get(c["id"])["content"] == "hello"


def test_resolution_reaction_removal_and_detach_events() -> None:
    e = Env()
    for name in ("comment.resolved", "comment.unresolved", "reaction.removed", "attachment.detached"):
        e.h.ctx.bus.on(name, lambda session, _n=name, **kw: e.bus.append((_n, kw)))
    root = e.post(content="root")
    e.req("POST", f"/comments/{root['id']}/resolve", e.bob)
    name, kw = e.bus[-1]
    assert name == "comment.resolved" and kw["comment"].id == root["id"] and kw["actor_id"] == e.bob["id"]
    assert kw["run_id"] is None and kw["issue"].id == e.issue["id"]
    e.post(content="reply reopens", parent_id=root["id"])
    assert [n for n, _ in e.bus[-2:]] == ["comment.unresolved", "comment.created"]
    e.req("POST", f"/comments/{root['id']}/resolve")
    e.req("DELETE", f"/comments/{root['id']}/resolve")
    assert e.bus[-1][0] == "comment.unresolved"
    e.req("POST", f"/comments/{root['id']}/reactions", json={"emoji": "👍"})
    e.req("DELETE", f"/comments/{root['id']}/reactions", json={"emoji": "👍"})
    name, kw = e.bus[-1]
    assert name == "reaction.removed" and kw["reaction"].emoji == "👍" and kw["target"].id == root["id"]

    def upload(user: dict) -> str:
        return e.h.client.post(f"/team/v1/spaces/{e.space}/blobs", content=b"x",
                               headers={**user["headers"], "X-Filename": "a.txt", "Content-Type": "text/plain"}
                               ).json()["result"]["id"]

    detail = e.req("PATCH", f"/issues/{e.issue['id']}", e.bob, json={"attachment_ids": [upload(e.bob)]}).json()
    att = detail["result"]["attachments"][0]
    assert e.req("DELETE", f"/attachments/{att['id']}", e.carol).status_code == 404  # 空间外看不到
    e.h.client.post(f"/team/v1/spaces/{e.space}/members", json={"user_id": e.carol["id"], "role": "member"},
                    headers=e.alice["headers"])
    assert e.req("DELETE", f"/attachments/{att['id']}", e.carol).json()["code"] == "team_attachment_forbidden"
    assert e.req("DELETE", f"/attachments/{att['id']}", e.bob).status_code == 200
    name, kw = e.bus[-1]
    assert name == "attachment.detached" and kw["attachment"].id == att["id"] and kw["actor_id"] == e.bob["id"]
    assert e.req("GET", f"/issues/{e.issue['id']}").json()["result"]["attachments"] == []
    # 删评论时它的附件一起摘掉
    c = e.post(content="file", attachment_ids=[upload(e.alice)])
    e.req("DELETE", f"/comments/{c['id']}")
    assert [n for n, _ in e.bus[-2:]] == ["comment.deleted", "attachment.detached"]


def test_employee_writes_carry_run_id() -> None:
    from awb_cp.team import comments

    e = Env()
    seen: list[tuple[str, Any]] = []
    for name in ("comment.updated", "comment.deleted", "comment.resolved", "reaction.added"):
        e.h.ctx.bus.on(name, lambda session, _n=name, **kw: seen.append((_n, kw.get("run_id"))))
    with e.h.ctx.session() as s:
        c = comments.create_comment(s, e.h.ctx, issue_id=e.issue["id"], actor_type=ACTOR_EMPLOYEE, actor_id="emp1",
                                    content="by bot", run_id="run1")
        comments.update_comment(s, e.h.ctx, c.id, actor_type=ACTOR_EMPLOYEE, actor_id="emp1", content="v2",
                                run_id="run1")
        comments.resolve_comment(s, e.h.ctx, c.id, actor_type=ACTOR_EMPLOYEE, actor_id="emp1", run_id="run1")
        comments.add_reaction(s, e.h.ctx, target_type="comment", target_id=c.id, actor_type=ACTOR_EMPLOYEE,
                              actor_id="emp1", emoji="👀", run_id="run1")
        comments.delete_comment(s, e.h.ctx, c.id, actor_type=ACTOR_EMPLOYEE, actor_id="emp1", run_id="run1")
    assert seen == [("comment.updated", "run1"), ("comment.resolved", "run1"), ("reaction.added", "run1"),
                    ("comment.deleted", "run1")]


def test_update_comment_expected_revision_checked() -> None:
    e = Env()
    c = e.post()
    patch = lambda **b: e.req("PATCH", f"/comments/{c['id']}", json={"content": "v2", **b})  # noqa: E731
    assert patch(expected_revision="x").status_code == 400
    assert patch(expected_revision=c["revision"] + 5).status_code == 409
    assert patch(expected_revision=c["revision"]).status_code == 200


def test_mentions_in_code_are_examples_not_mentions() -> None:
    """MUL-6546 / #7397：围栏代码块（长围栏包短围栏、~~~、没闭合）和行内代码里的提及不算，引用块里的照算。"""
    tick = "`"
    mention = "[@a](mention://employee/e1)"
    assert [m.id for m in parse_mentions(mention)] == ["e1"]
    assert parse_mentions(f"{tick}{mention}{tick}") == []
    assert parse_mentions(f"{tick * 3}\n{mention}\n{tick * 3}") == []
    assert parse_mentions(f"~~~\n{mention}\n~~~") == []
    assert parse_mentions(f"{tick * 3}\n{mention}") == []  # 没闭合：管到结尾
    assert [m.id for m in parse_mentions(f"{tick * 4}md\n{tick * 3}\n{mention}\n{tick * 3}\n{tick * 4}\n{mention}")] == ["e1"]
    assert parse_mentions(f"{tick * 2}x{tick * 2} {mention}") != []
    assert parse_mentions(f"{tick * 2}{mention}{tick * 2}") == []
    assert [m.id for m in parse_mentions(f"> {mention}")] == ["e1"]


def test_comment_retry_returns_receipt_without_repeating_creation() -> None:
    e = Env()
    payload = {"content": "once", "request_id": "comment-submit-1"}
    first, retry = e.post(**payload), e.post(**payload)
    assert retry["id"] == first["id"] and retry["details"] is None
    assert [name for name, _ in e.bus].count("comment.created") == 1
    conflict = e.comment(content="different", request_id=payload["request_id"])
    assert conflict.status_code == 409
    assert e.post(**{**payload, "request_id": "comment-submit-2"})["id"] != first["id"]
