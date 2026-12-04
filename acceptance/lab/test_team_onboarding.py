"""Team · 首次引导：W-560。只经控制面 /team/v1 对外接口，用临时号。"""

from __future__ import annotations

import pytest

from lab import CP_URL, acc_name, http
from test_team_tools import must, team


@pytest.mark.case("W-560")
def test_onboarding_complete_is_recorded_once_per_user(tmp_account) -> None:
    bob, carol = tmp_account().login(), tmp_account().login()
    assert must(team("GET", "/me", bob), "读个人资料")["onboarded_at"] is None
    must(team("PATCH", "/me", bob, {"profile_description": "acc 运维"}), "写关于你")
    first = must(team("POST", "/me/onboarding/complete", bob), "走完引导")
    assert first["onboarded_at"], first
    assert first["profile_description"] == "acc 运维", "走完引导把「关于你」改了"
    again = must(team("POST", "/me/onboarding/complete", bob), "再走完一次")
    assert again["onboarded_at"] == first["onboarded_at"], "再调一次时间变了"
    assert must(team("GET", "/me", bob), "再读")["onboarded_at"] == first["onboarded_at"]
    assert must(team("GET", "/me", carol), "读别人")["onboarded_at"] is None, "引导记录不是按人存的"
    slug = acc_name("onboard")
    sid = must(team("POST", "/spaces", carol, {"name": slug, "slug": slug}), "建团队空间")["id"]
    try:
        assert must(team("GET", "/me", carol), "建空间后再读")["onboarded_at"], "建了团队空间还算没进过 Team"
    finally:
        must(team("DELETE", f"/spaces/{sid}", carol), "删团队空间")
    assert http("POST", f"{CP_URL}/team/v1/me/onboarding/complete", json_body={}).status == 401
