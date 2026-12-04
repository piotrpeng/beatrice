"""Team · 空间库：W-1169 空间 MCP 库增删改、W-1170 手动建 Skill 撞名、W-1171 模板装进新空间且不启用 Amadeus。

只经控制面 /team/v1 对外接口；界面上的红框、禁用按钮、弹窗字段不在这里验。
"""

from __future__ import annotations

import json

import pytest

from lab import Cp, Node, acc_name, delete_operator
from test_team_employees import lab_model, new_employee, space_with_employees
from test_team_skills import space, team, must
from test_team_templates import create_all, preview


@pytest.mark.case("W-1169")
def test_mcp_library_add_replace_rename_delete(cp: Cp, me: Node) -> None:
    secret = acc_name("token")
    name = acc_name("mcp")
    with space(cp, me) as (sid, _made):
        lib = f"/spaces/{sid}/mcp-servers"
        created = must(team("POST", lib, me, {"name": name, "config": {"command": "npx", "args": ["x"],
                                                                       "env": {"TOKEN": secret}}}), "添加")
        assert (created["name"], created["transport"]) == (name, "stdio")
        rows = must(team("GET", lib, me), "读库")
        assert [(s["name"], s["transport"]) for s in rows] == [(name, "stdio")]
        assert secret not in json.dumps(rows), "库列表读到了环境变量的值"

        # 替换配置：整份换成 Streamable HTTP
        url = "https://example.invalid/mcp"
        replaced = must(team("PUT", f"{lib}/{created['id']}", me, {"name": name, "config": {"type": "http", "url": url}}),
                        "替换配置")
        assert replaced["transport"] == "http"
        assert [(s["name"], s["transport"]) for s in must(team("GET", lib, me), "读库")] == [(name, "http")]

        # 重命名
        renamed = acc_name("mcp2")
        must(team("PUT", f"{lib}/{created['id']}", me, {"name": renamed, "config": {"type": "http", "url": url}}),
             "重命名")
        assert [s["name"] for s in must(team("GET", lib, me), "读库")] == [renamed]

        # 删除：服务端库里不再有它
        must(team("DELETE", f"{lib}/{created['id']}", me), "删除")
        assert must(team("GET", lib, me), "读库") == []


@pytest.mark.case("W-1170")
def test_manual_skill_create_rejects_taken_name(cp: Cp, me: Node) -> None:
    # 清空 SKILL.md 时禁用「创建」是界面守卫；服务端 create_skill 对空 content 不拒，所以这里只验撞名。
    with space(cp, me) as (sid, _made):
        taken = must(team("POST", f"/spaces/{sid}/skills", me, {"name": acc_name("skill"), "content": "# acc"}),
                     "先建一个同名 Skill")
        r = team("POST", f"/spaces/{sid}/skills", me, {"name": taken["name"], "content": "# again"})
        assert (r.status, r.code) == (409, "team_skill_name_taken"), f"撞名没被拒: {r.status} {r.body!r:.300}"
        names = [s["name"] for s in must(team("GET", f"/spaces/{sid}/skills", me), "列 Skill")]
        assert names.count(taken["name"]) == 1, "撞名的那次把已有的覆盖或重复建了"


@pytest.mark.case("W-1171")
def test_template_installs_into_new_space_without_amadeus(cp: Cp, me: Node) -> None:
    with space_with_employees(cp, me) as (src, made_src):
        emp = new_employee(me, src, made_src, access="space")
        tpl = must(team("POST", f"/spaces/{src}/templates", me, {"name": acc_name("tpl"), "description": "acc",
                                                                 "employee_ids": [emp["id"]]}), "发布模板")
        dst_slug = acc_name("team")
        dst = must(team("POST", "/spaces", me, {"name": dst_slug, "slug": dst_slug}), "建新团队空间")["id"]
        made_dst: list[dict] = []
        try:
            # 不调 Amadeus 启用接口：「启用 Amadeus」关着，只按模板装。
            items = preview(me, tpl["id"], dst)["items"]
            out = must(team("POST", f"/templates/{tpl['id']}/install", me,
                            {"space_id": dst, "items": create_all(items, "claude", lab_model(me, dst, "claude"))}),
                       "安装模板")
            made_dst.extend(out["created"]["employees"])
            emps = must(team("GET", f"/spaces/{dst}/employees", me), "列新空间员工")
            assert any(e["name"] == emp["name"] for e in emps), "模板里的数字员工没装进新空间"
            assert not any(e.get("system_key") == "kwork" for e in emps), "关掉了还建了 Amadeus"
        finally:
            must(team("DELETE", f"/spaces/{dst}", me), "删新团队空间")
            for e in made_dst:
                delete_operator(cp, e["username"])
            must(team("POST", f"/templates/{tpl['id']}/withdraw", me), "撤回模板")
