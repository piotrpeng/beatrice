"""Team · 第六轮「少一步」：W-895 技能文件重命名、W-896 空间唤醒清单按员工筛选 / 搜员工名、W-897「我的任务」全部。

只经控制面 /team/v1 对外接口；任务都带 suppress_run，不会真起运行。
"""

from __future__ import annotations

from typing import Any

import pytest

from lab import Cp, Node, acc_name
from test_team_employees import add_member, must, new_employee, space_with_employees, team
from test_team_wakeups import new_issue, stop_all, wake


@pytest.mark.case("W-895")
def test_skill_file_rename_keeps_content_and_makes_a_version(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, _made):
        skill = must(team("POST", f"/spaces/{sid}/skills", me, {
            "name": acc_name("skill"), "description": "acc", "content": "# acc",
            "files": [{"path": "a.md", "content": "AAA"}, {"path": "b.md", "content": "BBB"}]}), "建 skill")
        base = f"/skills/{skill['id']}"
        files = {f["path"]: f for f in must(team("GET", f"{base}/files", me), "列文件")}
        a, v0 = files["a.md"], must(team("GET", base, me), "读 skill")["version"]
        renamed = must(team("PATCH", f"{base}/files/{a['id']}", me,
                            {"path": "docs/c.md", "expected_version": v0}), "重命名")
        assert (renamed["id"], renamed["path"], renamed["version"]) == (a["id"], "docs/c.md", v0 + 1)
        after = {f["path"]: f for f in must(team("GET", f"{base}/files", me), "再列文件")}
        assert sorted(after) == ["b.md", "docs/c.md"] and after["docs/c.md"]["content"] == "AAA"
        assert len(must(team("GET", f"{base}/versions", me), "版本史")) >= 2
        clash = team("PATCH", f"{base}/files/{a['id']}", me, {"path": "b.md"})
        assert (clash.status, clash.code) == (409, "team_skill_file_exists")
        assert team("PATCH", f"{base}/files/{a['id']}", me, {"path": "SKILL.md"}).status == 400
        assert team("PATCH", f"{base}/files/{a['id']}", me, {"path": "x.md", "expected_version": v0}).status == 409
        assert team("PATCH", f"{base}/files/nope", me, {"path": "x.md"}).status == 404


@pytest.mark.case("W-896")
def test_wakeup_inventory_lists_employees_and_searches_their_names(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (sid, made):
        e1 = new_employee(me, sid, made, access="space")
        e2 = new_employee(me, sid, made, access="space")
        i1 = new_issue(me, sid, assignee_type="employee", assignee_id=e1["id"], suppress_run=True)["id"]
        i2 = new_issue(me, sid, assignee_type="employee", assignee_id=e2["id"], suppress_run=True)["id"]
        try:
            w1 = wake(me, i1, e1["id"], kind="at", after_seconds=3600)
            w2 = wake(me, i2, e2["id"], kind="at", after_seconds=3600)

            def inventory(query: str = "") -> dict[str, Any]:
                return must(team("GET", f"/spaces/{sid}/wakeups?scope=active{query}", me), "唤醒清单")

            base = inventory()
            assert {w["id"] for w in base["wakeups"]} == {w1["id"], w2["id"]}
            assert {e["id"]: e["name"] for e in base["employees"]} == {e1["id"]: e1["name"], e2["id"]: e2["name"]}
            only = inventory(f"&employee_id={e1['id']}")
            assert [w["id"] for w in only["wakeups"]] == [w1["id"]]
            assert len(only["employees"]) == 2  # 下拉的选项不受当前筛选影响
            by_name = inventory(f"&search={e2['name']}")
            assert [w["id"] for w in by_name["wakeups"]] == [w2["id"]]
        finally:
            stop_all(me, i1)
            stop_all(me, i2)


@pytest.mark.case("W-897")
def test_my_issues_all_is_the_union_of_the_three_scopes(cp: Cp, me: Node, tmp_account) -> None:
    acct = tmp_account()
    other = acct.login()
    with space_with_employees(cp, me) as (sid, made):
        add_member(me, sid, acct.user_id)
        emp = new_employee(me, sid, made, access="space")
        first = new_issue(me, sid, title="acc-created", suppress_run=True)  # 我创建的
        created, my_id = first["id"], first["creator_id"]
        assigned = new_issue(other, sid, title="acc-assigned", assignee_type="member", assignee_id=my_id,
                             suppress_run=True)["id"]  # 别人建、分给我
        agent = new_issue(other, sid, title="acc-agent", assignee_type="employee", assignee_id=emp["id"],
                          suppress_run=True)["id"]  # 别人建、分给我的数字员工
        unrelated = new_issue(other, sid, title="acc-unrelated", suppress_run=True)["id"]

        def ids(scope: str) -> set[str]:
            r = must(team("GET", f"/spaces/{sid}/my-issues?scope={scope}", me), f"我的任务 {scope}")
            return {i["id"] for i in r["issues"]}

        try:
            assert (ids("created"), ids("assigned"), ids("involved")) == ({created}, {assigned}, {agent})
            assert ids("all") == {created, assigned, agent} and unrelated not in ids("all")
            assert team("GET", f"/spaces/{sid}/my-issues?scope=bogus", me).status == 400
        finally:
            stop_all(me, agent)
