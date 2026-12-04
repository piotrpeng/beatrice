"""Team 工具对齐 Multica CLI：建 / 改空间、邀请成员、个人资料、MCP 库、仓库、任务排序 / 元数据 / 属性筛选、技能搜索。

两种身份各测：数字员工（运行令牌，写操作按它的所有者判）和 Solo 里的用户本人（会话令牌）。
"""

from __future__ import annotations

from typing import Any

import pytest

from awb_cp.team import models as tm
from awb_cp.team import skills
from test_team_solo_tools import SoloEnv


class Env(SoloEnv):
    """alice 是空间 owner；bob 加进空间当普通成员；carol 在空间外。"""

    def __init__(self) -> None:
        super().__init__()
        self.carol = self.h.add_user("carol")
        r = self.h.client.post(f"/team/v1/spaces/{self.space}/members", json={"user_id": self.bob["id"], "role": "member"},
                               headers=self.alice["headers"])
        assert r.status_code == 200, r.text
        self.bob_emp = self.employee(self.space, "Bobbot", owner=self.bob["id"])

    def employee(self, space: str, name: str, owner: str | None = None) -> str:  # type: ignore[override]
        emp = super().employee(space, name)
        if owner:
            with self.h.ctx.session() as s:
                s.get(tm.TeamEmployee, emp).owner_id = owner
        return emp

    def fail(self, token: str, name: str, args: dict | None, status: int, code: str) -> None:
        r = self.call(token, name, args)
        assert (r.status_code, r.json()["code"]) == (status, code), r.text


# ---------------------------------------------------------------------------
# 空间：建 / 改 / 邀请
# ---------------------------------------------------------------------------


def test_member_creates_updates_space_and_invites() -> None:
    e = Env()
    token = e.solo_token()
    made = e.ok(token, "space_create", {"name": "Lab", "slug": "lab", "issue_prefix": "LAB", "description": "d"})
    assert (made["role"], made["slug"], made["issue_prefix"]) == ("owner", "lab", "LAB")
    spaces = {s["id"] for s in e.ok(token, "space_list")["spaces"]}
    assert made["id"] in spaces
    e.fail(token, "space_create", {"name": "Dup", "slug": "lab"}, 409, "team_slug_taken")
    e.fail(token, "space_create", {"name": "Bad", "slug": "Bad Slug"}, 400, "team_slug_invalid")

    changed = e.ok(token, "space_update", {"space": "lab", "name": "Lab2", "context": "ctx", "icon": "🧪"})
    assert (changed["name"], changed["context"]) == ("Lab2", "ctx")

    invited = e.ok(token, "space_member_invite", {"space": "lab", "user": "Carol"})  # 账号名不分大小写
    assert (invited["user_id"], invited["role"]) == (e.carol["id"], "member")
    members = e.ok(token, "space_member_list", {"space": "lab"})["members"]
    assert {m["user_id"]: m["role"] for m in members} == {e.alice["id"]: "owner", e.carol["id"]: "member"}
    e.fail(token, "space_member_invite", {"space": "lab", "user": e.carol["id"]}, 409, "team_already_member")
    e.fail(token, "space_member_invite", {"space": "lab", "user": e.bob["username"], "role": "owner"}, 400,
           "INVALID_ARGS")
    e.fail(token, "space_member_invite", {"space": "lab", "user": "nobody-here"}, 404, "team_user_not_found")
    admin = e.ok(token, "space_member_invite", {"space": "lab", "user": e.bob["id"], "role": "admin"})
    assert admin["role"] == "admin"


def test_plain_member_cannot_update_space_or_invite() -> None:
    e = Env()
    token = e.solo_token(e.bob, "bob-session")
    e.fail(token, "space_update", {"name": "Hacked"}, 403, "team_admin_required")
    e.fail(token, "space_member_invite", {"user": e.carol["username"]}, 403, "team_admin_required")
    assert e.ok(token, "space_get")["name"] == "Acme"
    # 但任何成员都能建自己的空间
    assert e.ok(token, "space_create", {"name": "Bob", "slug": "bobs"})["role"] == "owner"


def test_personal_saved_view_can_be_read_and_used_after_creation() -> None:
    e = Env()
    token = e.solo_token()
    issue = e.issue(title="My issue")
    view = e.ok(token, "view_create", {"name": "My created issues",
        "config": {"scope": "my", "my_scope": "created"}})
    assert e.ok(token, "view_get", {"view": view["id"]})["config"]["scope"] == "my"
    assert view["id"] in {item["id"] for item in e.ok(token, "view_list")}
    assert issue["id"] in {item["id"] for item in e.ok(token, "view_issues", {"view": view["id"]})["issues"]}

    shared = e.ok(token, "view_create", {"name": "Shared", "shared": True})
    change_scope = {"view": shared["id"], "expected_revision": shared["revision"], "config": {"scope": "my"}}
    e.fail(token, "view_update", change_scope, 400, "team_issue_view_invalid")
    e.fail(token, "view_create", {"name": "Out of scope", "config": {"scope": "invalid"}}, 400, "team_issue_view_invalid")
    assert e.ok(token, "view_get", {"view": shared["id"]})["shared"] is True


def test_issue_delete_dry_run_checks_all_refs_without_deleting() -> None:
    e = Env()
    token = e.solo_token()
    issue = e.issue(title="Keep this issue")
    payload = {"issue_ids": [issue["identifier"], "not-an-issue"], "dry_run": True}
    result = e.ok(token, "issue_delete", payload)
    assert result["dry_run"] is True
    assert [row["can_delete"] for row in result["results"]] == [True, False]
    assert e.ok(token, "issue_get", {"issue_id": issue["id"]})["id"] == issue["id"]
    e.fail(token, "issue_delete", {"issue_ids": [issue["id"]]}, 403, "team_issue_delete_forbidden")
    result = e.ok(token, "issue_delete", {"issue_ids": [issue["identifier"]], "confirmed": True})
    assert result == {"deleted": 1, "results": [{"issue_id": issue["id"], "outcome": "deleted"}]}


def test_share_link_tools_for_people_only() -> None:
    e = Env()
    token = e.solo_token()
    made = e.ok(token, "space_share_link_create", {"role": "member", "expires_in": 168})
    assert made["url"] == f"kwork://team/join/{made['code']}"  # 没配对外访问地址时给桌面深链
    assert [link["id"] for link in e.ok(token, "space_share_link_list")["links"]] == [made["id"]]
    e.ok(token, "space_share_link_revoke", {"link_id": made["id"]})
    assert e.ok(token, "space_share_link_list")["links"] == []
    e.fail(e.solo_token(e.bob, "bob-session"), "space_share_link_create", {"role": "member"}, 403,
           "team_admin_required")
    owned, _ = e.token()  # 员工即使所有者是 owner 也不能管链接
    e.fail(owned, "space_share_link_create", {"role": "member"}, 404, "UNKNOWN_TOOL")  # 员工的工具清单里就没有


def test_employee_space_writes_follow_its_owner_role() -> None:
    e = Env()
    owned, _ = e.token()  # Eve 的所有者 alice 是 owner
    changed = e.ok(owned, "space_update", {"description": "by Eve"})
    assert changed["description"] == "by Eve"
    invited = e.ok(owned, "space_member_invite", {"user": e.carol["username"], "role": "admin"})
    assert (invited["user_id"], invited["role"]) == (e.carol["id"], "admin")
    e.fail(owned, "space_member_invite", {"user": e.carol["username"], "role": "owner"}, 400, "INVALID_ARGS")
    created = e.ok(owned, "space_create", {"name": "From Eve", "slug": "from-eve"})
    with e.h.ctx.session() as s:  # 新空间属于员工的所有者，不是员工
        assert s.get(tm.TeamMember, (created["id"], e.alice["id"])).role == "owner"
        assert s.get(tm.TeamMember, (created["id"], e.emp)) is None

    plain, _ = e.token(employee=e.bob_emp)  # Bobbot 的所有者 bob 只是普通成员
    e.fail(plain, "space_update", {"name": "No"}, 403, "team_admin_required")
    dave = e.h.add_user("dave")
    e.fail(plain, "space_member_invite", {"user": dave["username"]}, 403, "team_admin_required")
    with e.h.ctx.session() as s:
        assert s.get(tm.TeamMember, (e.space, dave["id"])) is None


# ---------------------------------------------------------------------------
# 个人资料
# ---------------------------------------------------------------------------


def test_user_profile_get_update_for_both_identities() -> None:
    e = Env()
    token = e.solo_token()
    got = e.ok(token, "user_profile_get")
    assert got["id"] == e.alice["id"] and "solo_team_tools" not in got
    done = e.ok(token, "user_profile_update", {"display_name": "Alice L", "profile_description": "ops",
                                               "timezone": "Asia/Shanghai"})
    assert (done["display_name"], done["profile_description"], done["timezone"]) == ("Alice L", "ops", "Asia/Shanghai")
    e.fail(token, "user_profile_update", {"timezone": "Mars/Base"}, 400, "team_invalid_timezone")
    e.fail(token, "user_profile_update", {}, 400, "INVALID_ARGS")
    e.fail(token, "user_profile_update", {"solo_team_tools": False}, 400, "INVALID_ARGS")  # 开关不让 AI 关

    emp_token, _ = e.token()  # 员工看到、改的是它所有者的资料
    assert e.ok(emp_token, "user_profile_get")["id"] == e.alice["id"]
    assert e.ok(emp_token, "user_profile_update", {"timezone": "UTC"})["timezone"] == "UTC"
    bob_emp, _ = e.token(employee=e.bob_emp)
    assert e.ok(bob_emp, "user_profile_get")["id"] == e.bob["id"]
    assert e.ok(token, "user_profile_get")["timezone"] == "UTC"


# ---------------------------------------------------------------------------
# MCP 库
# ---------------------------------------------------------------------------


def test_member_manages_mcp_library_and_assignments() -> None:
    e = Env()
    token = e.solo_token()
    added = e.ok(token, "space_mcp_add", {"name": "fs", "config": {"command": "npx", "args": ["-y", "fs"],
                                                                    "env": {"TOKEN": "s3cret"}}})
    assert added["name"] == "fs" and "s3cret" not in str(added) and "config" not in added  # 只写不回读
    listed = e.ok(token, "space_mcp_list")["servers"]
    assert [(s["name"], s["employee_count"]) for s in listed] == [("fs", 0)] and "s3cret" not in str(listed)
    e.fail(token, "space_mcp_add", {"name": "fs", "config": {"command": "x"}}, 409, "team_mcp_name_taken")
    e.fail(token, "space_mcp_add", {"name": "bad name", "config": {"command": "x"}}, 400, "team_mcp_invalid")
    renamed = e.ok(token, "space_mcp_update", {"server": "fs", "name": "files"})
    assert renamed["name"] == "files"

    assigned = e.ok(token, "employee_mcp_add", {"employee": "Eve", "server": "files"})["servers"]
    assert [(s["name"], s["enabled"]) for s in assigned] == [("files", True)]
    off = e.ok(token, "employee_mcp_disable", {"employee": "Eve", "server": "files"})["servers"]
    assert off[0]["enabled"] is False
    assert e.ok(token, "employee_mcp_enable", {"employee": "Eve", "server": "files"})["servers"][0]["enabled"] is True
    assert e.ok(token, "space_mcp_list")["servers"][0]["employee_count"] == 1
    assert e.ok(token, "employee_mcp_list", {"employee": "Eve"})["servers"][0]["name"] == "files"
    assert e.ok(token, "employee_mcp_remove", {"employee": "Eve", "server": "files"}) == {"servers": []}
    assert e.ok(token, "space_mcp_remove", {"server": "files"}) == {"deleted": True}
    assert e.ok(token, "space_mcp_list")["servers"] == []
    e.fail(token, "space_mcp_remove", {"server": "files"}, 404, "team_mcp_not_found")


def test_plain_member_cannot_write_mcp_library() -> None:
    e = Env()
    owner = e.solo_token()
    e.ok(owner, "space_mcp_add", {"name": "fs", "config": {"command": "x"}})
    token = e.solo_token(e.bob, "bob-session")
    assert [s["name"] for s in e.ok(token, "space_mcp_list")["servers"]] == ["fs"]  # 成员能读
    e.fail(token, "space_mcp_add", {"name": "mine", "config": {"command": "x"}}, 403, "team_admin_required")
    e.fail(token, "space_mcp_update", {"server": "fs", "name": "y"}, 403, "team_admin_required")
    e.fail(token, "space_mcp_remove", {"server": "fs"}, 403, "team_admin_required")


def test_employee_reads_mcp_but_cannot_write() -> None:
    e = Env()
    owner = e.solo_token()
    e.ok(owner, "space_mcp_add", {"name": "fs", "config": {"command": "x"}})
    e.ok(owner, "employee_mcp_add", {"employee": "Eve", "server": "fs"})
    token, _ = e.token()
    assert [s["name"] for s in e.ok(token, "space_mcp_list")["servers"]] == ["fs"]
    assert e.ok(token, "employee_mcp_list", {"employee": "Eve"})["servers"][0]["enabled"] is True
    for name, args in (("space_mcp_add", {"name": "evil", "config": {"command": "x"}}),
                       ("space_mcp_update", {"server": "fs", "name": "y"}), ("space_mcp_remove", {"server": "fs"}),
                       ("employee_mcp_add", {"employee": "Eve", "server": "fs"}),
                       ("employee_mcp_enable", {"employee": "Eve", "server": "fs"}),
                       ("employee_mcp_disable", {"employee": "Eve", "server": "fs"}),
                       ("employee_mcp_remove", {"employee": "Eve", "server": "fs"})):
        e.fail(token, name, args, 404, "UNKNOWN_TOOL")  # 员工的工具清单里就没有写入口
    names = {t["name"] for t in e.h.client.post("/team/node/v1/tools/list", json={"token": token, "category": "mcp"},
                                                headers=e.h.default_node["headers"]).json()["result"]["tools"]}
    assert names == {
        "space_mcp_list", "employee_mcp_list", "employee_local_mcp_list", "employee_own_mcp_list",
        "my_mcp_list", "my_mcp_set", "my_mcp_remove",
    }
    assert len(e.ok(owner, "space_mcp_list")["servers"]) == 1


def test_employee_installs_its_own_mcp() -> None:
    """ADR-0024 第 10 条：员工经 my_mcp_* 改它自己那份 MCP，碰不到库、分配和别的员工；派发时照常合进去。"""
    from awb_cp.team.mcp import employee_mcp_servers

    e = Env()
    with e.h.ctx.session() as s:
        s.get(tm.TeamEmployee, e.emp).mcp_config_json = {"keep": {"url": "https://k.example"}}
    token, run_id = e.token()
    cfg = {"command": "npx", "args": ["-y", "pw"], "env": {"TOKEN": "secret"}}
    servers = e.ok(token, "my_mcp_set", {"name": "pw", "config": cfg})["servers"]
    assert servers == [{"name": "keep", "transport": "http", "enabled": True},
                       {"name": "pw", "transport": "stdio", "enabled": True}]
    assert "secret" not in str(e.ok(token, "my_mcp_list")) and "npx" not in str(e.ok(token, "my_mcp_list"))
    e.ok(token, "my_mcp_set", {"name": "keep", "config": {"url": "https://new.example"}})  # 同名整条替换
    with e.h.ctx.session() as s:
        emp = s.get(tm.TeamEmployee, e.emp)
        assert employee_mcp_servers(s, emp) == {"keep": {"url": "https://new.example"}, "pw": cfg}
        rev = s.query(tm.TeamEmployeeRevision).filter_by(employee_id=e.emp, field="mcp_config").all()
        assert rev and {(r.actor_type, r.actor_id, r.run_id) for r in rev} == {("employee", e.emp, run_id)}
        assert s.get(tm.TeamEmployee, e.bob_emp).mcp_config_json in ({}, None)
    e.fail(token, "my_mcp_set", {"name": "bad name", "config": {"command": "x"}}, 400, "team_mcp_invalid")
    e.fail(token, "my_mcp_set", {"name": "x", "config": {}}, 400, "team_mcp_invalid")
    assert [x["name"] for x in e.ok(token, "my_mcp_remove", {"name": "pw"})["servers"]] == ["keep"]
    e.fail(token, "my_mcp_remove", {"name": "pw"}, 404, "team_mcp_not_found")
    # 用户本人（Solo）没有这组工具：员工的 MCP 他在界面上改
    e.fail(e.solo_token(), "my_mcp_set", {"name": "pw", "config": cfg}, 404, "UNKNOWN_TOOL")


# ---------------------------------------------------------------------------
# 仓库
# ---------------------------------------------------------------------------

URL = "https://example.com/acme/app.git"


def test_repo_add_remove_for_both_identities() -> None:
    e = Env()
    project = e.ok(e.token()[0], "project_create", {"title": "App"})
    owned, _ = e.token()
    added = e.ok(owned, "repo_add", {"project_id": "App", "url": URL, "ref": "main"})
    assert added["ref"]["git_url"] == URL
    listed = e.ok(owned, "repo_list")["repos"]
    assert [(r["url"], r["ref"], r["project_title"]) for r in listed] == [(URL, "main", "App")]
    e.fail(owned, "repo_add", {"project_id": "App", "url": URL, "ref": "main"}, 409, "team_resource_duplicate")
    e.fail(owned, "repo_add", {"project_id": "App", "url": "https://u:pw@example.com/a.git"}, 400, "team_invalid")

    plain, _ = e.token(employee=e.bob_emp)  # 所有者只是普通成员：和界面上一样能登记、删除项目仓库
    assert len(e.ok(plain, "repo_list")["repos"]) == 1
    e.ok(plain, "repo_add", {"project_id": "App", "url": "https://example.com/x/y.git"})
    assert e.ok(plain, "repo_remove", {"url": "https://example.com/x/y.git"}) == {"deleted": 1}

    e.fail(owned, "repo_remove", {}, 400, "INVALID_ARGS")
    e.fail(owned, "repo_remove", {"url": "https://example.com/none.git"}, 404, "team_resource_not_found")
    assert e.ok(owned, "repo_remove", {"url": URL}) == {"deleted": 1}
    assert e.ok(owned, "repo_list")["repos"] == []
    assert project["title"] == "App"


def test_member_repo_tools_and_checkout_spec() -> None:
    e = Env()
    token = e.solo_token()
    e.ok(token, "project_create", {"title": "App"})
    e.ok(token, "repo_add", {"project_id": "App", "url": URL, "ref": "dev"})
    spec = e.ok(token, "repo_checkout", {"url": URL})
    assert spec["checkout"] == {"url": URL, "ref": "dev"}
    for alias in ("git@example.com:acme/app", "ssh://git@EXAMPLE.COM:22/acme/app.git/"):
        assert e.ok(token, "repo_checkout", {"url": alias})["checkout"] == spec["checkout"]
    assert e.ok(token, "repo_checkout", {"url": URL, "ref": "v1"})["checkout"]["ref"] == "v1"
    e.fail(token, "repo_checkout", {"url": "ssh://example.com:2222/acme/app.git"}, 404, "team_resource_not_found")
    e.fail(token, "repo_checkout", {"url": "git@example.com:ACME/app.git"}, 404, "team_resource_not_found")
    e.fail(token, "repo_checkout", {"url": "https://example.com/other.git"}, 404, "team_resource_not_found")
    bob = e.solo_token(e.bob, "bob-session")
    e.ok(bob, "repo_add", {"project_id": "App", "url": "https://example.com/x/y.git"})
    assert e.ok(token, "repo_remove", {"url": URL}) == {"deleted": 1}


def test_employee_checkout_still_returns_instructions() -> None:
    e = Env()
    token, _ = e.token()
    out = e.ok(token, "repo_checkout", {"url": URL})
    assert "checkout" not in out and "git clone" in out["instructions"]


# ---------------------------------------------------------------------------
# 任务：排序 / 元数据 / 属性筛选
# ---------------------------------------------------------------------------


def test_issue_reorder_and_metadata_get() -> None:
    e = Env()
    token, _ = e.token()
    a, b, c = (e.ok(token, "issue_create", {"title": t, "status": "todo"})["identifier"] for t in "abc")

    def order() -> list[str]:
        return [i["identifier"] for i in e.ok(token, "issue_list", {"status": "todo"})["issues"]]

    assert order() == [c, b, a]  # 新建的排在列首
    e.ok(token, "issue_reorder", {"issue_id": c, "bottom": True})
    assert order() == [b, a, c]
    e.ok(token, "issue_reorder", {"issue_id": c, "before": b})
    assert order() == [c, b, a]
    e.ok(token, "issue_reorder", {"issue_id": c, "after": b})
    assert order() == [b, c, a]
    e.ok(token, "issue_reorder", {"issue_id": a, "top": True})
    assert order() == [a, b, c]
    e.fail(token, "issue_reorder", {"issue_id": a}, 400, "INVALID_ARGS")
    e.fail(token, "issue_reorder", {"issue_id": a, "top": True, "bottom": True}, 400, "INVALID_ARGS")
    e.fail(token, "issue_reorder", {"issue_id": a, "before": a}, 400, "INVALID_ARGS")
    other = e.ok(token, "issue_create", {"title": "other column", "status": "in_review"})["identifier"]
    e.fail(token, "issue_reorder", {"issue_id": a, "before": other}, 400, "INVALID_ARGS")

    e.ok(token, "issue_metadata_set", {"issue_id": a, "key": "pr", "value": 42})
    assert e.ok(token, "issue_metadata_get", {"issue_id": a, "key": "pr"})["value"] == 42
    assert e.ok(token, "issue_metadata_get", {"issue_id": a, "key": "nope"}) | {} == {
        "issue_id": e.ok(token, "issue_get", {"issue_id": a})["id"], "key": "nope", "value": None, "found": False}

    user = e.solo_token()  # 用户身份同样可用
    e.ok(user, "issue_reorder", {"issue_id": c, "top": True})
    assert e.ok(user, "issue_metadata_get", {"issue_id": a, "key": "pr"})["found"] is True


def test_issue_list_metadata_property_filters_and_sort() -> None:
    e = Env()
    token, _ = e.token()
    admin = e.solo_token()
    e.ok(admin, "property_create", {"name": "Size", "type": "select", "options": ["S", "M", "L"]})
    options = {o["name"]: o["id"] for o in e.ok(admin, "property_get", {"property_id": "Size"})["config"]["options"]}
    one, two, three = (e.ok(token, "issue_create", {"title": t})["identifier"] for t in ("one", "two", "three"))
    for ident, size in ((one, "L"), (two, "S")):
        e.ok(token, "issue_property_set", {"issue_id": ident, "name": "Size", "value": options[size]})
    e.ok(token, "issue_metadata_set", {"issue_id": one, "key": "pr", "value": 7})
    e.ok(token, "issue_metadata_set", {"issue_id": two, "key": "pr", "value": "7"})

    def ids(args: dict) -> list[str]:
        return sorted(i["identifier"] for i in e.ok(token, "issue_list", args)["issues"])

    assert ids({"metadata": ["pr=7"]}) == [one]  # 7 按数字比，"7" 才是字符串
    assert ids({"metadata": ['pr="7"']}) == [two]
    assert ids({"metadata": ["pr=7", "other=1"]}) == []
    assert ids({"property": ["Size=L"]}) == [one]
    assert ids({"property": ["Size=L", "Size=s"]}) == sorted([one, two])  # 同一属性多值 OR，选项名不分大小写
    assert ids({"property": ["Size=__none__"]}) == [three]
    e.fail(token, "issue_list", {"property": ["Size=XL"]}, 400, "INVALID_ARGS")
    e.fail(token, "issue_list", {"property": ["Size"]}, 400, "INVALID_ARGS")
    ordered = [i["identifier"] for i in e.ok(token, "issue_list", {"sort": "property:Size", "direction": "asc"})["issues"]]
    assert ordered.index(one) < ordered.index(two) or ordered.index(two) < ordered.index(one)
    assert ordered[-1] == three  # 没填的排最后
    got = e.ok(token, "issue_get", {"issue_id": one})["properties_resolved"][0]
    assert (got["name"], got["value"], got["display"]) == ("Size", options["L"], "L")


def test_label_resource_type_skill() -> None:
    e = Env()
    token, _ = e.token()
    made = e.ok(token, "label_create", {"name": "infra", "color": "#112233", "resource_type": "skill"})
    assert made["resource_type"] == "skill"
    assert e.ok(token, "label_list")["labels"] == []  # 默认只看任务标签
    assert [x["name"] for x in e.ok(token, "label_list", {"resource_type": "skill"})["labels"]] == ["infra"]
    assert e.ok(token, "label_get", {"label_id": "infra", "resource_type": "skill"})["id"] == made["id"]
    e.fail(token, "label_get", {"label_id": "infra"}, 404, "team_label_not_found")
    changed = e.ok(token, "label_update", {"label_id": "infra", "resource_type": "skill", "color": "#445566"})
    assert changed["color"] == "#445566"
    assert e.ok(token, "label_delete", {"label_id": "infra", "resource_type": "skill"}) == {"deleted": True}


# ---------------------------------------------------------------------------
# 技能：搜索 / 从来源更新
# ---------------------------------------------------------------------------


def test_skill_search_normalizes_clawhub(monkeypatch: pytest.MonkeyPatch) -> None:
    e = Env()
    token, _ = e.token()
    seen: list[str] = []

    def fake_json(self: Any, url: str) -> Any:
        seen.append(url)
        if "/search?" in url:
            return {"results": [{"slug": "react", "displayName": "React", "summary": "s", "ownerHandle": "ivan"},
                                {"slug": "", "displayName": "skipped"}, {"slug": "vue"}]}
        if url.endswith("/skills/react"):
            return {"skill": {"stats": {"installsAllTime": 62}}}
        raise skills.TeamError("down", "team_skill_import_unavailable", status=502)

    monkeypatch.setattr(skills._Fetcher, "json", fake_json)
    found = e.ok(token, "skill_search", {"query": "react app"})["skills"]
    assert found == [
        {"name": "React", "source": "clawhub.ai", "description": "s", "url": "https://clawhub.ai/ivan/react",
         "install_count": 62},
        {"name": "vue", "source": "clawhub.ai", "description": "", "url": "https://clawhub.ai/vue"}]
    assert "q=react%20app" in seen[0]
    e.fail(token, "skill_search", {"query": "  "}, 400, "team_skill_search_invalid")
    assert e.ok(e.solo_token(), "skill_search", {"query": "x"})["skills"]


def test_skill_refresh_requires_a_remote_origin_and_permission(monkeypatch: pytest.MonkeyPatch) -> None:
    e = Env()
    token, _ = e.token()
    local = e.ok(token, "skill_create", {"name": "local", "content": "# local"})
    e.fail(token, "skill_refresh", {"skill_id": local["id"]}, 400, "team_skill_not_refreshable")

    bundle = skills.Bundle(name="remote", description="d", content="# v2", files={},
                           origin={"type": "github", "source_url": "https://github.com/a/b"})
    monkeypatch.setattr(skills, "fetch_url", lambda url: bundle)
    with e.h.ctx.session() as s:
        row = s.get(tm.TeamSkill, local["id"])
        row.config_json = {"origin": {"type": "github", "source_url": "https://github.com/a/b"}}
    refreshed = e.ok(token, "skill_refresh", {"skill_id": local["id"]})
    assert refreshed["content"] == "# v2" and refreshed["version"] == local["version"] + 1
    plain, _ = e.token(employee=e.bob_emp)  # 不是创建者也不是 owner/admin
    e.fail(plain, "skill_refresh", {"skill_id": local["id"]}, 403, "team_skill_manage_forbidden")


def test_tool_categories_cover_new_tools() -> None:
    e = Env()
    token, _ = e.token()
    cats = {c["name"] for c in e.h.client.post("/team/node/v1/tools/list", json={"token": token},
                                               headers=e.h.default_node["headers"]).json()["result"]["categories"]}
    assert {"mcp", "user"} <= cats
    script = (__import__("pathlib").Path(__file__).resolve().parents[1] / "shared" / "awb_common" / "libexec"
              / "awb-team-mcp.py").read_text(encoding="utf-8")
    assert all(f'"{c}"' in script for c in cats), cats
