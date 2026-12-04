"""数字员工 / 小队复制到另一个团队空间（Multica #4019）。"""

from __future__ import annotations

from sqlalchemy import select

from awb_cp.team import models as tm
from awb_cp.team.core import iso
from team_harness import TeamHarness
from test_team_employees import _add, _emp, _space


def _skill(h: TeamHarness, space: str, user: dict, sid: str, name: str, content: str, files: dict | None = None) -> None:
    with h.ctx.session() as s:
        s.add(tm.TeamSkill(id=sid, space_id=space, name=name, description="d", content=content, config_json={},
                           created_by=user["id"], created_at=iso(), updated_at=iso()))
        for path, body in (files or {}).items():
            s.add(tm.TeamSkillFile(id=f"{sid}_{path}", skill_id=sid, path=path, content=body,
                                   created_at=iso(), updated_at=iso()))


def test_employee_copy_into_another_space_reuses_or_copies_skills() -> None:
    h = TeamHarness()
    alice, bob, carol = h.add_user("alice"), h.add_user("bob"), h.add_user("carol")
    a, b = _space(h, alice, "acme"), _space(h, alice, "beta")
    _add(h, alice, a, bob)
    _add(h, alice, b, carol)
    _skill(h, a, alice, "tsk_rev", "review", "A review", {"ref.md": "notes"})
    _skill(h, a, alice, "tsk_doc", "docs", "A docs")
    _skill(h, b, alice, "tsk_rev_b", "review", "B review")
    src = _emp(h, alice, a, access="members", access_members=[bob["id"]], instructions="do",
               custom_env={"TOKEN": "x"}, skill_ids=["tsk_rev", "tsk_doc"])

    url = f"/team/v1/employees/{src['id']}/copy"
    # 不是目标空间成员：拒
    assert h.client.post(url, json={"target_space_id": b}, headers=bob["headers"]).status_code == 404  # 不是目标空间成员
    r = h.client.post(url, json={"target_space_id": b}, headers=alice["headers"])
    assert r.status_code == 200, r.text
    cp = r.json()["result"]
    assert cp["space_id"] == b and cp["name"] == "Reviewer" and cp["owner_id"] == alice["id"]
    assert cp["instructions"] == "do" and cp["custom_env_count"] == 0
    # 「指定成员」里 bob 不在 beta：去掉
    assert cp["access"] == "members" and cp["access_members"] == []
    with h.ctx.session() as s:
        skills = {k.name: k for k in s.scalars(select(tm.TeamSkill).where(tm.TeamSkill.space_id == b))}
        assert set(skills) == {"review", "docs"}
        assert skills["review"].id == "tsk_rev_b"  # 同名接上已有的
        assert skills["docs"].content == "A docs"  # 没有的复制一份
        linked = set(s.scalars(select(tm.TeamEmployeeSkill.skill_id).where(
            tm.TeamEmployeeSkill.employee_id == cp["id"])))
        assert linked == {"tsk_rev_b", skills["docs"].id}
    # 再复制一次：名字撞了加（副本），Skill 不再多建
    again = h.client.post(url, json={"target_space_id": b}, headers=alice["headers"]).json()["result"]
    assert again["name"] == "Reviewer（副本）"
    with h.ctx.session() as s:
        assert len(list(s.scalars(select(tm.TeamSkill).where(tm.TeamSkill.space_id == b)))) == 2


def test_squad_copy_into_another_space() -> None:
    h = TeamHarness()
    alice, bob, carol = h.add_user("alice"), h.add_user("bob"), h.add_user("carol")
    a, b = _space(h, alice, "acme"), _space(h, alice, "beta")
    _add(h, alice, a, bob)
    _add(h, alice, a, carol)
    _add(h, alice, b, carol)
    lead = _emp(h, alice, a, name="Lead", access="space")
    dev = _emp(h, alice, a, name="Dev", access="space")
    sq = h.client.post(f"/team/v1/spaces/{a}/squads", json={"name": "Core", "leader_id": lead["id"],
                                                           "instructions": "plan"},
                       headers=alice["headers"]).json()["result"]
    for mt, mid, role in (("employee", dev["id"], "builds"), ("member", bob["id"], "pm"), ("member", carol["id"], "qa")):
        r = h.client.post(f"/team/v1/squads/{sq['id']}/members", json={"member_type": mt, "member_id": mid,
                                                                       "role": role}, headers=alice["headers"])
        assert r.status_code == 200, r.text
    assert h.client.post(f"/team/v1/squads/{sq['id']}/copy", json={"target_space_id": a},
                         headers=alice["headers"]).status_code == 400
    r = h.client.post(f"/team/v1/squads/{sq['id']}/copy", json={"target_space_id": b}, headers=alice["headers"])
    assert r.status_code == 200, r.text
    new = r.json()["result"]
    assert new["space_id"] == b and new["name"] == "Core" and new["instructions"] == "plan"
    with h.ctx.session() as s:
        emps = {e.user_id: e.name for e in s.scalars(select(tm.TeamEmployee).where(tm.TeamEmployee.space_id == b))}
        assert sorted(emps.values()) == ["Dev", "Lead"] and new["leader_id"] in emps
        members = {(m.member_type, emps.get(m.member_id, m.member_id), m.role) for m in s.scalars(
            select(tm.TeamSquadMember).where(tm.TeamSquadMember.squad_id == new["id"]))}
    # bob 不在 beta：不带；carol 在：带上
    assert ("employee", "Dev", "builds") in members and ("member", carol["id"], "qa") in members
    assert not any(m[1] == bob["id"] for m in members)
