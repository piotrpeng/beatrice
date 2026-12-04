"""Team · 员工和小队的头像校验：W-1029。只经控制面 /team/v1 的对外接口。

表情、文字原样存；图片 data URL 格式和大小按统一规则校验；外链地址不收。
"""

from __future__ import annotations

import base64

import pytest

from lab import Node, acc_name
from test_team_employees import lab_model, must, new_employee, team
from test_team_spaces import new_space

PNG = "data:image/png;base64," + base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"x" * 32).decode()
TOO_BIG = "data:image/png;base64," + "A" * (256 * 1024 * 4 // 3 + 8)


@pytest.mark.case("W-1029")
def test_employee_and_squad_avatar_checks(me: Node) -> None:
    made: list[dict] = []
    with new_space(me) as space:
        sid = space["id"]
        # 表情原样存，员工能建
        emp = new_employee(me, sid, made, avatar="🤖")
        assert emp["avatar"] == "🤖"
        model = lab_model(me, sid, "claude")
        # 员工：外链不收，超大图片不收
        r = team("POST", f"/spaces/{sid}/employees", me,
                 {"name": acc_name("emp"), "engine": "claude", "model": model, "avatar": "https://example.com/a.png"})
        assert (r.status, r.body.get("code")) == (400, "team_avatar_invalid"), r.body
        r = team("POST", f"/spaces/{sid}/employees", me,
                 {"name": acc_name("emp"), "engine": "claude", "model": model, "avatar": TOO_BIG})
        assert (r.status, r.body.get("code")) == (400, "team_avatar_too_large"), r.body
        # 小队：表情、图片照常；外链不收
        squad = must(team("POST", f"/spaces/{sid}/squads", me,
                          {"name": acc_name("squad"), "leader_id": emp["id"], "avatar": "🚀"}), "建小队")
        assert squad["avatar"] == "🚀"
        r = team("POST", f"/spaces/{sid}/squads", me,
                 {"name": acc_name("squad"), "leader_id": emp["id"], "avatar": "javascript:alert(1)"})
        assert (r.status, r.body.get("code")) == (400, "team_avatar_invalid"), r.body
        pic = must(team("POST", f"/spaces/{sid}/squads", me,
                        {"name": acc_name("squad"), "leader_id": emp["id"], "avatar": PNG}), "建小队（图片）")
        assert pic["avatar"] == PNG
