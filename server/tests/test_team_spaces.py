"""第 1 项：团队空间、成员与角色、置顶。"""

from __future__ import annotations

from typing import Any

from sqlalchemy import func, select

from awb_cp.team import models as tm
from team_harness import TeamHarness


def _new(h: TeamHarness, owner: dict, slug: str = "acme", **extra: Any) -> dict:
    r = h.client.post("/team/v1/spaces", json={"name": "Acme", "slug": slug, **extra}, headers=owner["headers"])
    assert r.status_code == 200, r.text
    return r.json()["result"]


def _add(h: TeamHarness, actor: dict, space: str, user: dict, role: str = "member") -> Any:
    return h.client.post(f"/team/v1/spaces/{space}/members", json={"user_id": user["id"], "role": role},
                         headers=actor["headers"])


def _role(h: TeamHarness, actor: dict, space: str, user: dict, role: str) -> Any:
    return h.client.patch(f"/team/v1/spaces/{space}/members/{user['id']}", json={"role": role},
                          headers=actor["headers"])


def _events(h: TeamHarness, user: dict) -> list[dict]:
    return h.events_for(user)


def test_create_space_owner_statuses_and_validation() -> None:
    h = TeamHarness()
    alice = h.add_user("alice")
    space = _new(h, alice, "front-end")
    assert space["role"] == "owner" and space["issue_prefix"] == "FRON" and space["slug"] == "front-end"
    with h.ctx.session() as session:
        keys = session.scalars(select(tm.TeamStatus.key).where(tm.TeamStatus.space_id == space["id"])).all()
    assert len(keys) == 7 and "backlog" in keys

    def code(**body: Any) -> tuple[int, str]:
        r = h.client.post("/team/v1/spaces", json={"name": "X", **body}, headers=alice["headers"])
        return r.status_code, r.json().get("code", "")

    assert code(slug="front-end") == (409, "team_slug_taken")
    assert code(slug="Bad_Slug") == (400, "team_slug_invalid")
    assert code(slug="-a") == (400, "team_slug_invalid")
    assert code(slug="settings") == (400, "team_slug_reserved")
    assert code(slug="ok", issue_prefix="toolongprefix") == (400, "team_prefix_invalid")
    assert code(slug="ok", issue_prefix="a-b") == (400, "team_prefix_invalid")
    assert code(slug="ok", name=" ") == (400, "team_name_required")
    assert _new(h, alice, "ok2", issue_prefix=" mul ")["issue_prefix"] == "MUL"
    created = [e for e in _events(h, alice) if e["type"] == "space:created"]
    assert [e["payload"]["space"]["slug"] for e in created] == ["front-end", "ok2"]
    assert all(e["user_id"] == alice["id"] for e in created)


def test_update_settings_admin_only_and_slug_immutable() -> None:
    h = TeamHarness()
    alice, bob, carol = h.add_user("alice"), h.add_user("bob"), h.add_user("carol")
    sid = _new(h, alice)["id"]
    _add(h, alice, sid, bob, "admin")
    _add(h, alice, sid, carol, "member")
    url = f"/team/v1/spaces/{sid}"
    assert h.client.patch(url, json={"name": "N"}, headers=carol["headers"]).status_code == 403
    r = h.client.patch(url, json={"name": "New", "issue_prefix": "new", "slug": "zzz", "context": "ctx",
                                  "settings": {"system_wakeup_child_done": True}}, headers=bob["headers"])
    got = r.json()["result"]
    assert got["name"] == "New" and got["issue_prefix"] == "NEW" and got["slug"] == "acme"
    assert got["context"] == "ctx" and got["settings"] == {"system_wakeup_child_done": True}
    got = h.client.patch(url, json={"settings": {"vcs_auto_link": False}}, headers=bob["headers"]).json()["result"]
    assert got["settings"] == {"system_wakeup_child_done": True, "vcs_auto_link": False}
    assert h.client.patch(url, json={"issue_prefix": "x!"}, headers=bob["headers"]).status_code == 400
    # 子任务唤醒的默认指令最多 4000 字节（一个汉字 3 字节）
    ok_ = h.client.patch(url, json={"settings": {"system_wakeup_child_done_instruction": "字" * 1333}},
                         headers=bob["headers"])
    assert ok_.status_code == 200
    for bad in ("字" * 1334, 42):
        r = h.client.patch(url, json={"settings": {"system_wakeup_child_done_instruction": bad}},
                           headers=bob["headers"])
        assert r.status_code == 400 and r.json()["code"] == "team_settings_invalid", r.text
    assert "space:updated" in [e["type"] for e in _events(h, carol)]


def test_space_settings_only_accept_known_keys() -> None:
    h = TeamHarness()
    alice = h.add_user("alice")
    sid = _new(h, alice)["id"]
    url = f"/team/v1/spaces/{sid}"
    # 前端和 Server 各处读写过的全部空间设置键都要收
    known = {
        "auto_archive_days": 7, "system_wakeup_child_done": False,
        "system_wakeup_child_done_instruction": "wrap up", "vcs_pr_sidebar": False, "vcs_auto_link": False,
        "vcs_co_author": False, "pr_merge_status": "qa",
    }
    for key, value in known.items():
        r = h.client.patch(url, json={"settings": {key: value}}, headers=alice["headers"])
        assert r.status_code == 200, (key, r.text)
    r = h.client.patch(url, json={"settings": {"vcs_co_authr": False}}, headers=alice["headers"])
    assert (r.status_code, r.json()["code"]) == (400, "team_settings_invalid")
    r = h.client.patch(url, json={"settings": {"system_wakeup_child_done": True, "no_such_switch": None}},
                       headers=alice["headers"])
    assert (r.status_code, r.json()["code"]) == (400, "team_settings_invalid")
    got = h.client.get(url, headers=alice["headers"]).json()["result"]
    assert got["settings"] == known


def test_space_icon_text_or_uploaded_image(object_store) -> None:
    """空间图标：表情 / 短文字原样存；上传的图转存对象存储（列里只留引用），读回仍是 data URL；不收外链。"""
    import base64
    import hashlib

    from sqlalchemy import Text, type_coerce

    h = TeamHarness()
    alice = h.add_user("alice")
    sid = _new(h, alice)["id"]
    url = f"/team/v1/spaces/{sid}"

    def patch(icon: str) -> Any:
        return h.client.patch(url, json={"icon": icon}, headers=alice["headers"])

    assert patch("🚀").json()["result"]["icon"] == "🚀"
    image = b"RIFF\x00\x00\x00\x00WEBPVP8 icon"
    data_url = "data:image/webp;base64," + base64.b64encode(image).decode()
    assert patch(data_url).json()["result"]["icon"] == data_url
    assert h.client.get("/team/v1/spaces", headers=alice["headers"]).json()["result"][0]["icon"] == data_url
    sha = hashlib.sha256(image).hexdigest()
    assert object_store.objects[f"avatars/{sha}"][0] == image
    with h.ctx.session() as session:
        raw = session.scalar(select(type_coerce(tm.TeamSpace.icon, Text)).where(tm.TeamSpace.id == sid))
    assert raw == f"avatar:{sha}"

    assert patch("https://example.invalid/a.png").json()["code"] == "team_icon_invalid"
    assert patch("data:text/html;base64,PGI+").json()["code"] == "team_icon_invalid"
    too_big = "data:image/png;base64," + base64.b64encode(b"x" * (256 * 1024 + 3)).decode()
    assert patch(too_big).json()["code"] == "team_icon_too_large"
    assert patch("").json()["result"]["icon"] == ""


def test_outsider_gets_404_everywhere() -> None:
    h = TeamHarness()
    alice, eve = h.add_user("alice"), h.add_user("eve")
    sid = _new(h, alice)["id"]
    hd = eve["headers"]
    for method, path in [
        ("get", f"/team/v1/spaces/{sid}"),
        ("patch", f"/team/v1/spaces/{sid}"),
        ("delete", f"/team/v1/spaces/{sid}"),
        ("post", f"/team/v1/spaces/{sid}/leave"),
        ("get", f"/team/v1/spaces/{sid}/members"),
        ("get", f"/team/v1/spaces/{sid}/candidates"),
        ("get", f"/team/v1/spaces/{sid}/pins"),
        ("get", "/team/v1/spaces/tsp_nope"),
    ]:
        r = getattr(h.client, method)(path, headers=hd) if method in ("get", "delete") else \
            getattr(h.client, method)(path, json={}, headers=hd)
        assert r.status_code == 404, (method, path, r.text)
    assert _add(h, eve, sid, eve).status_code == 404
    assert h.client.get("/team/v1/spaces", headers=hd).json()["result"] == []


def test_added_member_sees_space_and_gets_event() -> None:
    h = TeamHarness()
    alice, bob = h.add_user("alice"), h.add_user("bob")
    sid = _new(h, alice)["id"]
    cands = h.client.get(f"/team/v1/spaces/{sid}/candidates?q=BO", headers=alice["headers"]).json()["result"]
    assert [c["username"] for c in cands] == ["bob"]
    r = _add(h, alice, sid, bob)
    assert r.json()["result"]["role"] == "member"
    assert _add(h, alice, sid, bob).status_code == 409
    spaces = h.client.get("/team/v1/spaces", headers=bob["headers"]).json()["result"]
    assert [(s["id"], s["role"]) for s in spaces] == [(sid, "member")]
    personal = [e for e in _events(h, bob) if e["type"] == "member:added" and e["user_id"] == bob["id"]]
    assert personal and personal[0]["payload"]["space"]["id"] == sid
    members = h.client.get(f"/team/v1/spaces/{sid}/members", headers=bob["headers"]).json()["result"]
    assert {(m["username"], m["role"], m["kind"]) for m in members} == {("alice", "owner", "human"),
                                                                        ("bob", "member", "human")}
    assert h.client.get(f"/team/v1/spaces/{sid}/candidates", headers=alice["headers"]).json()["result"] == []


def test_pin_team_space_is_personal_and_idempotent() -> None:
    h = TeamHarness()
    alice, bob = h.add_user("alice"), h.add_user("bob")
    first = _new(h, alice, "first")["id"]
    second = _new(h, alice, "second")["id"]
    assert _add(h, alice, second, bob).status_code == 200

    def pin(user, space_id, value):
        return h.client.put(f"/team/v1/spaces/{space_id}/pin", json={"pinned": value}, headers=user["headers"])

    assert pin(bob, first, True).status_code == 404
    pinned = pin(alice, second, True).json()["result"]["pinned_at"]
    assert pin(alice, second, True).json()["result"]["pinned_at"] == pinned
    visible = h.client.get("/team/v1/spaces", headers=alice["headers"]).json()["result"]
    assert [space["id"] for space in visible] == [second, first]
    visible = h.client.get("/team/v1/spaces", headers=bob["headers"]).json()["result"]
    assert visible[0]["pinned_at"] is None
    assert not h.events_for(bob, type_="space:pin_changed")
    assert pin(alice, second, False).json()["result"]["pinned_at"] is None


def test_candidates_continue_after_last_username(monkeypatch) -> None:
    monkeypatch.setattr("awb_cp.team.spaces.CANDIDATE_LIMIT", 1)
    h = TeamHarness()
    alice = h.add_user("alice")
    bob = h.add_user("bob")
    h.add_user("cara")
    sid = _new(h, alice)["id"]
    path = f"/team/v1/spaces/{sid}/candidates"

    def names(after):
        response = h.client.get(path, params={"after": after}, headers=alice["headers"])
        return [row["username"] for row in response.json()["result"]]

    assert names("") == ["bob"]
    assert _add(h, alice, sid, bob).status_code == 200
    assert names("bob") == ["cara"]
    assert names("cara") == []


def test_candidates_and_add_exclude_ai_and_inactive() -> None:
    h = TeamHarness()
    alice = h.add_user("alice")
    sid = _new(h, alice)["id"]
    ai = h.store.create_user(username="robot", password="x", kind="ai")
    off = h.store.create_user(username="offline", password="x", active=False)
    names = [c["username"] for c in
             h.client.get(f"/team/v1/spaces/{sid}/candidates", headers=alice["headers"]).json()["result"]]
    assert "robot" not in names and "offline" not in names
    assert _add(h, alice, sid, ai).status_code == 404
    assert _add(h, alice, sid, off).status_code == 404
    assert _add(h, alice, sid, {"id": "nobody"}).status_code == 404


def test_role_matrix() -> None:
    h = TeamHarness()
    owner, admin, member, x, y = (h.add_user(n) for n in ("owner", "admin", "member", "x", "y"))
    sid = _new(h, owner)["id"]
    assert _add(h, owner, sid, admin, "admin").status_code == 200
    assert _add(h, owner, sid, member).status_code == 200
    # 加成员：member 不行；不能直接加 owner
    assert _add(h, member, sid, x).status_code == 403
    assert _add(h, admin, sid, x, "owner").status_code == 400
    assert _add(h, admin, sid, x, "admin").status_code == 200
    assert _add(h, admin, sid, y).status_code == 200
    # admin 在 admin/member 间调整
    assert _role(h, admin, sid, x, "member").status_code == 200
    assert _role(h, admin, sid, x, "admin").status_code == 200
    assert _role(h, member, sid, y, "admin").status_code == 403
    # 涉及 owner 的只有 owner
    assert _role(h, admin, sid, y, "owner").status_code == 403
    assert _role(h, admin, sid, owner, "member").status_code == 403
    assert h.client.delete(f"/team/v1/spaces/{sid}/members/{owner['id']}", headers=admin["headers"]).status_code == 403
    assert _role(h, owner, sid, y, "owner").status_code == 200
    assert _role(h, owner, sid, y, "member").status_code == 200
    assert _role(h, owner, sid, y, "boss").status_code == 400
    # 移除：admin 能移除 member，member 不能移除别人
    assert h.client.delete(f"/team/v1/spaces/{sid}/members/{x['id']}", headers=member["headers"]).status_code == 403
    assert h.client.delete(f"/team/v1/spaces/{sid}/members/{y['id']}", headers=admin["headers"]).status_code == 200
    assert h.client.delete(f"/team/v1/spaces/{sid}/members/{y['id']}", headers=admin["headers"]).status_code == 404
    # 删空间只有 owner
    assert h.client.delete(f"/team/v1/spaces/{sid}", headers=admin["headers"]).status_code == 403


def test_disabled_account_cannot_be_promoted_by_team_admin() -> None:
    h = TeamHarness()
    alice, bob = h.add_user("alice"), h.add_user("bob")
    sid = _new(h, alice)["id"]
    assert _add(h, alice, sid, bob).status_code == 200
    h.store.update_user(bob["id"], active=False)
    r = _role(h, alice, sid, bob, "admin")
    assert (r.status_code, r.json()["code"]) == (404, "team_user_not_found")
    assert _role(h, alice, sid, bob, "owner").json()["code"] == "team_user_not_found"

    h.store.update_user(bob["id"], active=True)
    assert _role(h, alice, sid, bob, "admin").status_code == 200
    h.store.update_user(bob["id"], active=False)
    # 已经在空间里的人，降级不要求启用
    assert _role(h, alice, sid, bob, "member").status_code == 200


def test_member_role_change_records_space_activity_as_the_actor() -> None:
    h = TeamHarness()
    alice, bob = h.add_user("alice"), h.add_user("bob")
    sid = _new(h, alice)["id"]
    assert _add(h, alice, sid, bob).status_code == 200
    assert _role(h, alice, sid, bob, "admin").status_code == 200
    with h.ctx.session() as s:
        acts = list(s.scalars(select(tm.TeamActivity).where(tm.TeamActivity.action == "member_role_changed")))
    assert [(a.space_id, a.issue_id, a.actor_type, a.actor_id, a.details_json) for a in acts] == [
        (sid, None, "member", alice["id"], {"user_id": bob["id"], "from_role": "member", "to_role": "admin"})]


def test_last_owner_protection() -> None:
    h = TeamHarness()
    alice, bob = h.add_user("alice"), h.add_user("bob")
    sid = _new(h, alice)["id"]
    _add(h, alice, sid, bob)
    assert _role(h, alice, sid, alice, "admin").json()["code"] == "team_last_owner"
    assert h.client.post(f"/team/v1/spaces/{sid}/leave", headers=alice["headers"]).json()["code"] == "team_last_owner"
    r = h.client.delete(f"/team/v1/spaces/{sid}/members/{alice['id']}", headers=alice["headers"])
    assert r.json()["code"] == "team_last_owner"
    assert _role(h, alice, sid, bob, "owner").status_code == 200
    assert h.client.post(f"/team/v1/spaces/{sid}/leave", headers=alice["headers"]).status_code == 200
    assert h.client.get(f"/team/v1/spaces/{sid}", headers=alice["headers"]).status_code == 404
    assert h.client.post(f"/team/v1/spaces/{sid}/leave", headers=bob["headers"]).json()["code"] == "team_last_owner"


def test_remove_member_emits_bus_and_events() -> None:
    h = TeamHarness()
    alice, bob, carol = h.add_user("alice"), h.add_user("bob"), h.add_user("carol")
    sid = _new(h, alice)["id"]
    _add(h, alice, sid, bob)
    _add(h, alice, sid, carol)
    seen: list[dict] = []
    h.ctx.bus.on("member.removed", lambda session, **kw: seen.append(kw))
    assert h.client.delete(f"/team/v1/spaces/{sid}/members/{bob['id']}", headers=alice["headers"]).status_code == 200
    h.client.post(f"/team/v1/spaces/{sid}/leave", headers=carol["headers"])
    assert seen == [{"space_id": sid, "user_id": bob["id"], "actor_id": alice["id"], "actor_type": "member"},
                    {"space_id": sid, "user_id": carol["id"], "actor_id": carol["id"], "actor_type": "member"}]
    assert h.client.get(f"/team/v1/spaces/{sid}", headers=bob["headers"]).status_code == 404
    removed = [e for e in _events(h, bob) if e["type"] == "member:removed"]
    assert removed and removed[0]["payload"]["user_id"] == bob["id"]
    assert [e["payload"]["user_id"] for e in _events(h, alice) if e["type"] == "member:removed"] == \
        [bob["id"], carol["id"]]


def test_delete_space_removes_rows_and_notifies(object_store) -> None:
    h = TeamHarness()
    alice, bob = h.add_user("alice"), h.add_user("bob")
    sid = _new(h, alice)["id"]
    keep = _new(h, alice, "keep")["id"]
    _add(h, alice, sid, bob)
    blob = h.client.post(f"/team/v1/spaces/{sid}/blobs", content=b"x",
                         headers={**alice["headers"], "X-Filename": "a.txt"}).json()["result"]
    with h.ctx.session() as session:
        session.add(tm.TeamSkill(id="tsk_1", space_id=sid, name="s", description="", content="", config_json={},
                                 created_by=alice["id"], created_at="t", updated_at="t"))
        session.add(tm.TeamSkillFile(id="tsf_1", skill_id="tsk_1", path="a", content="", created_at="t",
                                     updated_at="t"))
        session.add(tm.TeamChat(id="tch_1", space_id=sid, employee_id="emp", user_id=alice["id"],
                                created_at="t", updated_at="t"))
        session.add(tm.TeamChatEventBatch(chat_id="tch_1", first_seq=1, last_seq=1, run_id="run_1", first_run_seq=1,
                                          last_run_seq=1, object_key="acc-batch-1", created_at="t"))
    object_store.put_bytes("acc-batch-1", b"[]")
    assert h.client.delete(f"/team/v1/spaces/{sid}", headers=alice["headers"]).status_code == 200
    with h.ctx.session() as session:
        for model in (tm.TeamMember, tm.TeamStatus, tm.TeamBlob, tm.TeamSkill):
            assert session.scalar(select(func.count()).select_from(model).where(model.space_id == sid)) == 0
        assert session.get(tm.TeamSkillFile, "tsf_1") is None
        assert session.scalar(select(func.count()).select_from(tm.TeamChatEventBatch)) == 0
        assert session.get(tm.TeamSpace, sid) is None
        assert session.scalar(select(func.count()).select_from(tm.TeamStatus)
                              .where(tm.TeamStatus.space_id == keep)) == 7
    assert f"team-blobs/{blob['id']}" not in object_store.objects
    assert "acc-batch-1" not in object_store.objects
    assert "space:deleted" in [e["type"] for e in _events(h, bob)]
    assert h.client.get("/team/v1/spaces", headers=bob["headers"]).json()["result"] == []


def test_pins_personal() -> None:
    h = TeamHarness()
    alice, bob = h.add_user("alice"), h.add_user("bob")
    sid = _new(h, alice)["id"]
    _add(h, alice, sid, bob)
    with h.ctx.session() as session:
        for n in (1, 2):
            session.add(tm.TeamIssue(id=f"tis_{n}", space_id=sid, number=n, title=f"i{n}", status="todo",
                                     priority="none", creator_type="member", creator_id=alice["id"], last_activity_at="t",
                                     created_at="t", updated_at="t"))
        session.add(tm.TeamProject(id="tpj_1", space_id=sid, title="Website", created_by=alice["id"],
                                   created_at="t", updated_at="t"))
    url = f"/team/v1/spaces/{sid}/pins"
    p1 = h.client.post(url, json={"item_type": "issue", "item_id": "tis_1"}, headers=alice["headers"]).json()["result"]
    p2 = h.client.post(url, json={"item_type": "issue", "item_id": "tis_2"}, headers=alice["headers"]).json()["result"]
    assert p2["position"] > p1["position"]
    assert p1["title"] == "ACME-1 i1"
    listed0 = {p["item_id"]: p for p in h.client.get(url, headers=alice["headers"]).json()["result"]}
    assert (listed0["tis_1"]["status"], listed0["tis_1"]["status_category"]) == ("todo", "unstarted")
    assert listed0["tis_1"]["status_color"]
    proj = h.client.post(url, json={"item_type": "project", "item_id": "tpj_1"}, headers=alice["headers"])
    assert proj.json()["result"]["title"] == "Website"
    assert "icon" in proj.json()["result"]
    h.client.delete(f"/team/v1/pins/{proj.json()['result']['id']}", headers=alice["headers"])
    assert h.client.post(url, json={"item_type": "issue", "item_id": "tis_1"},
                         headers=alice["headers"]).status_code == 409
    assert h.client.post(url, json={"item_type": "issue", "item_id": "nope"},
                         headers=alice["headers"]).status_code == 404
    assert h.client.post(url, json={"item_type": "bogus", "item_id": "tis_1"},
                         headers=alice["headers"]).status_code == 400
    # view = 保存的任务视图（test_team_issue_views 覆盖），id 不是视图 → 404
    assert h.client.post(url, json={"item_type": "view", "item_id": "tis_1"},
                         headers=alice["headers"]).status_code == 404
    h.client.put(f"{url}/reorder", json={"items": [{"id": p1["id"], "position": 5}]}, headers=alice["headers"])
    listed = h.client.get(url, headers=alice["headers"]).json()["result"]
    assert [(p["item_id"], p["title"]) for p in listed] == [("tis_2", "ACME-2 i2"), ("tis_1", "ACME-1 i1")]
    assert h.client.get(url, headers=bob["headers"]).json()["result"] == []
    assert h.client.delete(f"/team/v1/pins/{p1['id']}", headers=bob["headers"]).status_code == 404
    assert h.client.delete(f"/team/v1/pins/{p1['id']}", headers=alice["headers"]).status_code == 200
    assert [p["id"] for p in h.client.get(url, headers=alice["headers"]).json()["result"]] == [p2["id"]]
    assert not [e for e in _events(h, bob) if e["type"].startswith("pin:")]
    assert {e["type"] for e in _events(h, alice) if e["type"].startswith("pin:")} == \
        {"pin:created", "pin:reordered", "pin:deleted"}


def test_profile_name_and_avatar_reach_every_space() -> None:
    """M2：本人改显示名、头像存 Server，名册带上，所在团队空间都收到 member:updated。"""
    h = TeamHarness()
    alice, bob, eve = h.add_user("alice"), h.add_user("bob"), h.add_user("eve")
    s1, s2 = _new(h, alice, "one")["id"], _new(h, bob, "two")["id"]
    _add(h, bob, s2, alice)
    url = "/team/v1/me/profile"
    got = h.client.get(url, headers=alice["headers"]).json()["result"]
    assert got == {"id": alice["id"], "username": "alice", "display_name": "Alice", "avatar": "",
                   "avatar_missing": False, "display_name_managed": False}

    png = "data:image/png;base64,iVBORw0KGgo="
    r = h.client.patch(url, json={"display_name": " 爱丽丝 ", "avatar": png}, headers=alice["headers"])
    assert r.status_code == 200, r.text
    assert r.json()["result"]["display_name"] == "爱丽丝" and r.json()["result"]["avatar"] == png
    for sid, viewer in ((s1, alice), (s2, bob)):
        row = next(m for m in h.client.get(f"/team/v1/spaces/{sid}/members", headers=viewer["headers"]).json()["result"]
                   if m["user_id"] == alice["id"])
        assert row["display_name"] == "爱丽丝" and row["avatar"] == png
        updated = [e for e in _events(h, viewer) if e["type"] == "member:updated" and e["space_id"] == sid]
        assert updated and updated[-1]["payload"]["member"]["avatar"] == png
    assert not [e for e in _events(h, eve) if e["type"] == "member:updated"]
    # 只改传来的键；空串清头像；同值不再推事件
    h.client.patch(url, json={"avatar": ""}, headers=alice["headers"])
    assert h.client.get(url, headers=alice["headers"]).json()["result"] == {
        "id": alice["id"], "username": "alice", "display_name": "爱丽丝", "avatar": "", "avatar_missing": False,
        "display_name_managed": False}
    before = len(_events(h, bob))
    h.client.patch(url, json={"display_name": "爱丽丝"}, headers=alice["headers"])
    assert len(_events(h, bob)) == before

    def code(**body: Any) -> tuple[int, str]:
        res = h.client.patch(url, json=body, headers=alice["headers"])
        return res.status_code, res.json().get("code", "")

    assert code(display_name=" ") == (400, "team_display_name_required")
    assert code(display_name="x" * 101) == (400, "team_display_name_too_long")
    assert code(avatar="https://evil.example/a.png") == (400, "team_avatar_invalid")
    assert code(avatar="javascript:alert(1)") == (400, "team_avatar_invalid")
    assert code(avatar="data:image/png;base64," + "A" * (256 * 1024 * 4 // 3 + 8)) == (400, "team_avatar_too_large")
    assert h.client.get(url).status_code == 401


def test_profile_name_is_read_only_when_synced_from_ldap() -> None:
    """绑了域账号、LDAP 开着：显示名从 AD 同步，本人改名被拒（不然下次同步又改回去），头像照常能改。"""
    h = TeamHarness()
    alice = h.add_user("alice")
    h.store.set_platform_setting("auth.ldap", {"enabled": True, "host": "ldap.example"})
    h.store.set_user_ldap_usernames({alice["id"]: "alice"})
    url = "/team/v1/me/profile"
    assert h.client.get(url, headers=alice["headers"]).json()["result"]["display_name_managed"] is True
    r = h.client.patch(url, json={"display_name": "马库斯"}, headers=alice["headers"])
    assert r.status_code == 400 and r.json()["code"] == "display_name_managed_by_directory", r.text
    png = "data:image/png;base64,iVBORw0KGgo="
    ok_r = h.client.patch(url, json={"display_name": "Alice", "avatar": png}, headers=alice["headers"])
    assert ok_r.status_code == 200, ok_r.text


def test_profile_reports_avatar_lost_from_object_store(object_store) -> None:
    """头像对象在对象存储里丢了：资料里头像是空串、``avatar_missing`` 为真；传回同一张图就补好了。"""
    from awb_cp import avatar_store

    h = TeamHarness()
    alice = h.add_user("alice")
    url = "/team/v1/me/profile"
    png = "data:image/png;base64,iVBORw0KGgo="
    h.client.patch(url, json={"avatar": png}, headers=alice["headers"])
    key = next(k for k in object_store.objects if k.startswith("avatars/"))
    del object_store.objects[key]
    avatar_store._load.cache_clear()

    got = h.client.get(url, headers=alice["headers"]).json()["result"]
    assert (got["avatar"], got["avatar_missing"]) == ("", True)
    # 只改名字的回包也要报丢失，不然客户端拿空头像覆盖本机那份
    renamed = h.client.patch(url, json={"display_name": "A"}, headers=alice["headers"]).json()["result"]
    assert (renamed["avatar"], renamed["avatar_missing"]) == ("", True)

    healed = h.client.patch(url, json={"avatar": png}, headers=alice["headers"]).json()["result"]
    assert (healed["avatar"], healed["avatar_missing"]) == (png, False)
    assert key in object_store.objects
    avatar_store._load.cache_clear()
    got = h.client.get(url, headers=alice["headers"]).json()["result"]
    assert (got["avatar"], got["avatar_missing"]) == (png, False)


def test_existing_users_table_gets_avatar_column() -> None:
    """已经是 v14、没有 users.avatar 的库，CP 启动补上这一列，存量账号头像为空。"""
    from sqlalchemy import create_engine, inspect, text

    from awb_cp.control_store import ControlStore

    engine = create_engine("sqlite://", future=True)
    ControlStore(engine=engine).create_user(username="old", password="pw-old-123456")
    with engine.begin() as conn:
        conn.execute(text("ALTER TABLE users DROP COLUMN avatar"))
    ControlStore(engine=engine)
    assert "avatar" in {col["name"] for col in inspect(engine).get_columns("users")}
    with engine.connect() as conn:
        assert conn.scalar(text("SELECT avatar FROM users WHERE username = 'old'")) is None


# 没有 space_id 列、也不随空间删除的全局表
# team_chat_event_trash：合并掉的旧对象，不分空间，10 分钟后自己删掉
_GLOBAL_TABLES = {"team_chat_event_trash", "team_solo_tokens", "team_spaces", "team_templates", "team_user_profiles"}


def test_every_space_scoped_table_is_cleared_on_space_delete() -> None:
    """新增 team_ 表时：要么带 space_id，要么登记进 _CHILD_TABLES，要么明确是全局表。"""
    from awb_cp.team.spaces import _CHILD_TABLES

    covered = {child.__tablename__ for child, *_ in _CHILD_TABLES}
    missing = [t.name for t in tm.ControlBase.metadata.sorted_tables
               if t.name.startswith("team_") and "space_id" not in t.c
               and t.name not in covered and t.name not in _GLOBAL_TABLES]
    assert missing == []


def test_pin_and_space_text_validation() -> None:
    h = TeamHarness()
    alice = h.add_user("alice")
    sid = _new(h, alice)["id"]
    url = f"/team/v1/spaces/{sid}/pins"
    with h.ctx.session() as session:
        session.add(tm.TeamIssue(id="tis_1", space_id=sid, number=1, title="i1", status="todo", priority="none",
                                 creator_type="member", creator_id=alice["id"], last_activity_at="t",
                                 created_at="t", updated_at="t"))
    pin = h.client.post(url, json={"item_type": "issue", "item_id": "tis_1"}, headers=alice["headers"]).json()["result"]
    for bad in ("x", [1], {"a": 1}, True):
        r = h.client.put(f"{url}/reorder", json={"items": [{"id": pin["id"], "position": bad}]},
                         headers=alice["headers"])
        assert r.status_code == 400, (bad, r.text)
    long_text = "x" * 20001
    for field in ("description", "context"):
        r = h.client.patch(f"/team/v1/spaces/{sid}", json={field: long_text}, headers=alice["headers"])
        assert r.status_code == 400 and r.json()["code"] == f"team_{field}_invalid"
