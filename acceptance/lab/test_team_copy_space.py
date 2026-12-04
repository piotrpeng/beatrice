"""Team · 数字员工 / 小队复制到另一个团队空间（Multica #4019）：W-1100。只经控制面 /team/v1 对外接口。"""

from __future__ import annotations

import pytest

from lab import Cp, Node, acc_name
from test_team_employees import lab_model, must, new_employee, space_with_employees, team


@pytest.mark.case("W-1100")
@pytest.mark.slow(300)
def test_copy_employee_and_squad_to_another_space(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (a, made), space_with_employees(cp, me) as (b, made_b):
        shared, only_a = acc_name("skill-shared"), acc_name("skill-a")
        sa = must(team("POST", f"/spaces/{a}/skills", me, {"name": shared, "content": "# A"}), "建 A 的同名技能")
        sx = must(team("POST", f"/spaces/{a}/skills", me, {"name": only_a, "content": "# only A",
                                                           "files": [{"path": "refs/x.md", "content": "X"}]}), "建技能")
        sb = must(team("POST", f"/spaces/{b}/skills", me, {"name": shared, "content": "# B"}), "建 B 的同名技能")
        emp = new_employee(me, a, made, access="space", instructions="acc copy me", skill_ids=[sa["id"], sx["id"]],
                           custom_env={"ACC_SECRET": "x"})
        cp_emp = must(team("POST", f"/employees/{emp['id']}/copy", me, {"target_space_id": b}), "复制员工")
        made_b.append(cp_emp)
        assert cp_emp["space_id"] == b and cp_emp["name"] == emp["name"] and cp_emp["instructions"] == "acc copy me"
        assert cp_emp["custom_env_count"] == 0, "环境变量不该被复制"
        skills_b = {s["name"]: s for s in must(team("GET", f"/spaces/{b}/skills", me), "列 B 的技能")}
        assert {s["id"] for s in cp_emp["skills"]} == {sb["id"], skills_b[only_a]["id"]}, f"{cp_emp['skills']!r:.400}"
        assert skills_b[shared]["id"] == sb["id"]  # 同名的接上 B 已有的，不另建

        lead = new_employee(me, a, made, access="space", model=lab_model(me, a, "claude"))
        sq = must(team("POST", f"/spaces/{a}/squads", me, {"name": acc_name("squad"), "leader_id": lead["id"]}), "建小队")
        must(team("POST", f"/squads/{sq['id']}/members", me, {"member_type": "employee", "member_id": emp["id"],
                                                             "role": "acc dev"}), "加成员")
        new = must(team("POST", f"/squads/{sq['id']}/copy", me, {"target_space_id": b}), "复制小队")
        employees_b = must(team("GET", f"/spaces/{b}/employees", me), "列 B 的员工")
        made_b.extend(e for e in employees_b if e["id"] != cp_emp["id"])
        assert new["space_id"] == b and new["name"] == sq["name"]
        names = {e["id"]: e["name"] for e in employees_b}
        assert names[new["leader_id"]] == lead["name"]
        members = must(team("GET", f"/squads/{new['id']}/members", me), "列新小队成员")
        roles = {names.get(m["member_id"], m["member_id"]): m["role"] for m in members if m["member_type"] == "employee"}
        assert roles.get(f"{emp['name']} (copy)") == "acc dev", f"{roles!r}"
