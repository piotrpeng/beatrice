"""名字 / 标题 / 头像 / 图标改了就发 ``display:changed``（core._publish_display_changes）。

接口里到处带着别的对象的显示快照（``employee_name``、``issue_title``、``leader_name``……），前端收到这条事件后
把在看的数据全部重取，所以这里只验「真改了才发、发到对的空间、回滚不发」，不逐个接口验快照。
"""

from __future__ import annotations

import uuid
from typing import Any

import pytest

from awb_cp import models as cm
from awb_cp.team import models as tm
from awb_cp.team.core import DISPLAY_CHANGED, iso
from team_harness import TeamHarness


class Env:
    def __init__(self) -> None:
        self.h = h = TeamHarness()
        self.alice, self.bob = h.add_user("alice"), h.add_user("bob")
        self.space = self.call("POST", "/spaces", json={"name": "Acme", "slug": "acme", "issue_prefix": "ACM"})["id"]
        self.other = self.call("POST", "/spaces", json={"name": "Other", "slug": "other", "issue_prefix": "OTH"})["id"]
        self.call("POST", f"/spaces/{self.space}/members", json={"user_id": self.bob["id"], "role": "member"})
        self.call("POST", f"/spaces/{self.other}/members", json={"user_id": self.bob["id"], "role": "member"})

    def call(self, method: str, path: str, user: dict | None = None, **kw: Any) -> Any:
        r = self.h.client.request(method, f"/team/v1{path}", headers=(user or self.alice)["headers"], **kw)
        assert r.status_code == 200, r.text
        return r.json()["result"]

    def employee(self, name: str = "Bot") -> str:
        ai = self.h.store.create_user(username=f"emp_{uuid.uuid4().hex[:8]}", password="x", kind="ai")
        with self.h.ctx.session() as s:
            s.add(tm.TeamEmployee(model="m", user_id=ai["id"], space_id=self.space, owner_id=self.alice["id"],
                                  name=name, avatar="", engine="claude", access="space", access_members_json=[],
                                  starters_json=[], custom_env_json={}, mcp_config_json={},
                                  created_at=iso(), updated_at=iso()))
        return ai["id"]

    def changed(self) -> list[tuple[str, str, str]]:
        """发出过的 display:changed：(空间, 表, id)"""
        return [(e["space_id"], e["payload"]["kind"], e["payload"]["id"])
                for e in self.h.delivered if e["type"] == DISPLAY_CHANGED]


@pytest.fixture
def e() -> Any:
    env = Env()
    yield env
    env.h.close()


def test_rename_or_new_avatar_announces_to_the_employees_space(e: Env) -> None:
    emp = e.employee()
    e.h.delivered.clear()
    with e.h.ctx.session() as s:
        s.get(tm.TeamEmployee, emp).name = "Renamed"
    assert e.changed() == [(e.space, "team_employees", emp)]
    e.h.delivered.clear()
    with e.h.ctx.session() as s:
        s.get(tm.TeamEmployee, emp).avatar = "preset:anime/kurisu"
    assert e.changed() == [(e.space, "team_employees", emp)]


def test_other_columns_and_same_value_do_not_announce(e: Env) -> None:
    emp = e.employee("Same")
    e.h.delivered.clear()
    with e.h.ctx.session() as s:
        row = s.get(tm.TeamEmployee, emp)
        row.description = "only the description"
        row.name = "Same"
    assert e.changed() == []


def test_rolled_back_change_does_not_announce(e: Env) -> None:
    emp = e.employee()
    e.h.delivered.clear()
    with pytest.raises(RuntimeError), e.h.ctx.session() as s:
        s.get(tm.TeamEmployee, emp).name = "Never"
        s.flush()
        raise RuntimeError("abort")
    assert e.changed() == []


def test_member_profile_change_reaches_every_space_they_are_in(e: Env) -> None:
    e.h.delivered.clear()
    e.call("PATCH", "/me/profile", e.bob, json={"display_name": "Bobby"})
    assert sorted(space for space, kind, _ in e.changed() if kind == cm.User.__tablename__) == sorted([e.space, e.other])


def test_issue_title_change_through_the_api_announces(e: Env) -> None:
    issue = e.call("POST", f"/spaces/{e.space}/issues", json={"title": "Old"})
    e.h.delivered.clear()
    e.call("PATCH", f"/issues/{issue['id']}", json={"title": "New"})
    assert (e.space, "team_issues", issue["id"]) in e.changed()
    e.h.delivered.clear()
    e.call("PATCH", f"/issues/{issue['id']}", json={"priority": "high"})
    assert e.changed() == []


def test_space_rename_announces_to_that_space(e: Env) -> None:
    e.h.delivered.clear()
    e.call("PATCH", f"/spaces/{e.space}", json={"name": "Acme 2"})
    assert e.changed() == [(e.space, "team_spaces", e.space)]
