"""Team · 成员资料：W-540 ~ W-541。只经控制面 /team/v1 和管理端 RPC 的对外接口。

W-540 临时号改自己的显示名、头像（照 Multica PATCH /api/me），所在团队空间的名册和实时事件都带上；
W-541 管理端改显示名照旧生效、名册跟着变。都用临时号，账号由 fixture 收尾删掉。
"""

from __future__ import annotations

import pytest

from lab import Cp, Node
from test_team_spaces import listen, new_space, team

#: 1×1 透明 PNG
PNG = (
    "data:image/png;base64,"
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
)


def _join(me: Node, sid: str, user_id: str) -> None:
    r = team("POST", f"/spaces/{sid}/members", me, {"user_id": user_id, "role": "member"})
    assert r.ok, f"加成员失败: {r.status} {r.body!r:.300}"


def _row(me: Node, sid: str, user_id: str) -> dict:
    return next(m for m in team("GET", f"/spaces/{sid}/members", me).result if m["user_id"] == user_id)


@pytest.mark.case("W-540")
def test_member_edits_own_name_and_avatar(me: Node, tmp_account) -> None:
    acct = tmp_account()
    bob = acct.login()
    got = team("GET", "/me/profile", bob)
    assert got.ok, got.body
    assert (got.result["display_name"], got.result["avatar"]) == (acct.username, "")
    with new_space(me) as space:
        sid = space["id"]
        _join(me, sid, acct.user_id)
        assert _row(me, sid, acct.user_id)["avatar"] == ""
        with listen(me) as tap:
            r = team("PATCH", "/me/profile", bob, {"display_name": " acc 鲍勃 ", "avatar": PNG})
            assert r.ok, r.body
            assert (r.result["display_name"], r.result["avatar"]) == ("acc 鲍勃", PNG)
            row = _row(me, sid, acct.user_id)
            assert (row["display_name"], row["avatar"]) == ("acc 鲍勃", PNG)
            pushed = tap.wait(lambda e: e["type"] == "member:updated" and e["space_id"] == sid
                              and e["payload"]["member"]["user_id"] == acct.user_id, "member:updated")
        assert pushed[-1]["payload"]["member"]["avatar"] == PNG, f"member:updated 的头像不对: {pushed!r:.300}"
        r = team("PATCH", "/me/profile", bob, {"avatar": "https://example.com/a.png"})
        assert (r.status, r.body.get("code")) == (400, "team_avatar_invalid"), r.body
        r = team("PATCH", "/me/profile", bob, {"display_name": "  "})
        assert (r.status, r.body.get("code")) == (400, "team_display_name_required"), r.body
        r = team("PATCH", "/me/profile", bob, {"avatar": ""})
        assert r.ok and r.result["avatar"] == "" and r.result["display_name"] == "acc 鲍勃", r.body
        assert _row(me, sid, acct.user_id)["avatar"] == ""


@pytest.mark.case("W-541")
def test_admin_rename_still_reaches_roster(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    bob = acct.login()
    with new_space(me) as space:
        sid = space["id"]
        _join(me, sid, acct.user_id)
        cp.must("admin_operator_update", {"name": acct.username, "display_name": "acc 管理端改的名字"})
        assert _row(me, sid, acct.user_id)["display_name"] == "acc 管理端改的名字"
        assert team("GET", "/me/profile", bob).result["display_name"] == "acc 管理端改的名字"
