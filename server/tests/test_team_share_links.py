"""团队空间分享链接：生成 / 撤销 / 预览 / 加入，照 Multica share_link.go。"""

from __future__ import annotations

from typing import Any

from awb_cp.team import models as tm
from team_harness import TeamHarness


def _space(h: TeamHarness, owner: dict) -> str:
    r = h.client.post("/team/v1/spaces", json={"name": "Acme", "slug": "acme"}, headers=owner["headers"])
    return r.json()["result"]["id"]


def _create(h: TeamHarness, actor: dict, sid: str, **body: Any) -> Any:
    return h.client.post(f"/team/v1/spaces/{sid}/share-links", json={"role": "member", **body},
                         headers=actor["headers"])


def _join(h: TeamHarness, user: dict, code: str) -> Any:
    return h.client.post("/team/v1/share-links/join", json={"code": code}, headers=user["headers"])


def test_admin_creates_one_active_link_and_member_joins_with_its_role() -> None:
    h = TeamHarness()
    alice, bob, carol, dave = (h.add_user(n) for n in ("alice", "bob", "carol", "dave"))
    sid = _space(h, alice)
    first = _create(h, alice, sid).json()["result"]
    second = _create(h, alice, sid, role="admin", expires_in=168).json()["result"]
    assert second["expires_at"] and len(second["code"]) == 24
    assert second["url"] == f"http://testserver/team/join?code={second['code']}"
    # 新链接生成后旧的立即作废，列表只剩一条
    listed = h.client.get(f"/team/v1/spaces/{sid}/share-links", headers=alice["headers"]).json()["result"]
    assert [link["id"] for link in listed] == [second["id"]]
    assert _join(h, bob, first["code"]).json()["code"] == "team_share_link_invalid"

    info = h.client.get(f"/team/v1/share-links/{second['code']}", headers=bob["headers"]).json()["result"]
    assert info == {"space_name": "Acme", "space_icon": "", "role": "admin", "creator_name": "Alice",
                    "already_member": False}
    got = _join(h, bob, second["code"]).json()["result"]
    assert got["member"]["role"] == "admin" and got["space"]["id"] == sid
    assert any(e["type"] == "member:added" and e["user_id"] == bob["id"] for e in h.events_for(bob))
    # 已是成员：预览给出空间 id 让客户端直接进，再加入 409
    again = h.client.get(f"/team/v1/share-links/{second['code']}", headers=bob["headers"]).json()["result"]
    assert again["already_member"] and again["space_id"] == sid
    assert _join(h, bob, second["code"]).status_code == 409
    # 刚加入的 admin 也能管链接；普通成员不行
    assert h.client.get(f"/team/v1/spaces/{sid}/share-links", headers=bob["headers"]).status_code == 200
    _join(h, carol, _create(h, bob, sid).json()["result"]["code"])
    assert _create(h, carol, sid).status_code == 403
    assert h.client.get(f"/team/v1/spaces/{sid}/share-links", headers=carol["headers"]).status_code == 403
    # 外人看不到空间的链接列表（404，不暴露空间存在）
    assert h.client.get(f"/team/v1/spaces/{sid}/share-links", headers=dave["headers"]).status_code == 404
    listed = h.client.get(f"/team/v1/spaces/{sid}/share-links", headers=alice["headers"]).json()["result"]
    assert listed[0]["use_count"] == 1


def test_revoked_and_expired_links_cannot_join() -> None:
    h = TeamHarness()
    alice, bob = h.add_user("alice"), h.add_user("bob")
    sid = _space(h, alice)
    link = _create(h, alice, sid).json()["result"]
    r = h.client.delete(f"/team/v1/spaces/{sid}/share-links/{link['id']}", headers=alice["headers"])
    assert r.status_code == 200
    assert h.client.get(f"/team/v1/share-links/{link['code']}", headers=bob["headers"]).status_code == 404
    assert _join(h, bob, link["code"]).status_code == 404

    link = _create(h, alice, sid, expires_in=24).json()["result"]
    with h.ctx.session() as session:
        session.get(tm.TeamShareLink, link["id"]).expires_at = "2000-01-01T00:00:00Z"
    assert _join(h, bob, link["code"]).json()["code"] == "team_share_link_invalid"
    assert h.client.get(f"/team/v1/spaces/{sid}/share-links", headers=alice["headers"]).json()["result"] == []


def test_validation_and_ai_accounts() -> None:
    h = TeamHarness()
    alice = h.add_user("alice")
    sid = _space(h, alice)
    assert _create(h, alice, sid, role="owner").json()["code"] == "team_role_invalid"
    assert _create(h, alice, sid, role="").json()["code"] == "team_role_invalid"
    assert _create(h, alice, sid, expires_in=0).status_code == 400
    assert _create(h, alice, sid, expires_in="24").status_code == 400
    assert _join(h, alice, "").status_code == 404


def test_space_delete_clears_links() -> None:
    h = TeamHarness()
    alice, bob = h.add_user("alice"), h.add_user("bob")
    sid = _space(h, alice)
    code = _create(h, alice, sid).json()["result"]["code"]
    assert h.client.delete(f"/team/v1/spaces/{sid}", headers=alice["headers"]).status_code == 200
    assert _join(h, bob, code).status_code == 404
    with h.ctx.session() as session:
        assert session.query(tm.TeamShareLink).count() == 0


def test_join_page_needs_no_login_and_rejects_bad_codes() -> None:
    h = TeamHarness()
    page = h.client.get("/team/join?code=0123456789abcdef01234567")
    assert page.status_code == 200 and "kwork://team/join/0123456789abcdef01234567" in page.text
    assert "<title>加入 Kwork 团队空间</title>" in page.text
    assert '<img src="/admin/favicon.svg"' in page.text
    bad = h.client.get('/team/join?code="><script>alert(1)</script>')
    assert "kwork://" not in bad.text and "<script>alert" not in bad.text
