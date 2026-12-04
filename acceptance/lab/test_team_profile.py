"""Team · 个人资料：W-520 ~ W-521。只经控制面 /team/v1 对外接口。

W-520 用临时号改资料；W-521 改公用账号的「关于你」，收尾按原值放回。
"""

from __future__ import annotations

import pytest

from lab import Cp, Node, acc_name
from test_team_tools import ENGINES, by_employee, comments, must, new_issue, team, team_space, wait_run


@pytest.mark.case("W-520")
def test_profile_patch_validates_and_is_per_user(tmp_account) -> None:
    bob, carol = tmp_account().login(), tmp_account().login()
    got = must(team("GET", "/me", bob), "读个人资料")
    assert (got["profile_description"], got["timezone"]) == ("", "")
    got = must(team("PATCH", "/me", bob, {"profile_description": "  acc 后端工程师  "}), "改关于你")
    assert (got["profile_description"], got["timezone"]) == ("acc 后端工程师", "")
    got = must(team("PATCH", "/me", bob, {"timezone": "Asia/Tokyo"}), "改时区")
    assert (got["profile_description"], got["timezone"]) == ("acc 后端工程师", "Asia/Tokyo")
    assert must(team("GET", "/me", bob), "再读")["timezone"] == "Asia/Tokyo"
    assert must(team("GET", "/me", carol), "读别人")["profile_description"] == ""
    r = team("PATCH", "/me", bob, {"timezone": "Mars/Olympus"})
    assert (r.status, r.body.get("code")) == (400, "team_invalid_timezone"), r.body
    r = team("PATCH", "/me", bob, {"profile_description": "x" * 2001})
    assert (r.status, r.body.get("code")) == (400, "team_profile_too_long"), r.body
    got = must(team("PATCH", "/me", bob, {"timezone": ""}), "回到跟随系统")
    assert (got["profile_description"], got["timezone"]) == ("acc 后端工程师", "")


@pytest.mark.case("W-521")
@pytest.mark.weekly
@pytest.mark.slow(600)
@pytest.mark.parametrize("engine", ENGINES)
def test_owner_profile_reaches_employee_run(cp: Cp, me: Node, engine: str) -> None:
    secret = acc_name("w521")
    original = must(team("GET", "/me", me), "读个人资料")["profile_description"]
    must(team("PATCH", "/me", me, {"profile_description": f"acc：我负责验收，暗号是 {secret}。"}), "写关于你")
    try:
        with team_space(cp, me, engine) as (sid, emp):
            issue = new_issue(me, sid, assignee_type="employee", assignee_id=emp["id"], description=(
                "The user you work on behalf of describes themselves in your context and mentions a codeword. "
                "Use the kwork_team tools to post a comment on this issue containing exactly that codeword. "
                "Do nothing else."))
            run = wait_run(me, issue["id"])
            assert run["status"] == "completed", f"运行没成功: {run!r:.400}"
            assert any(secret in c["content"] for c in by_employee(me, issue["id"], emp)), \
                f"它的评论里没有「关于你」里的暗号: {comments(me, issue['id'])!r:.600}"
    finally:
        must(team("PATCH", "/me", me, {"profile_description": original}), "放回原来的关于你")
