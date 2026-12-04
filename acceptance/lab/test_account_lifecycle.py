"""账号与登录:A-02 ~ A-04(A-01 见 test_account.py)。"""

from __future__ import annotations

import pytest

from lab import Cp


@pytest.mark.case("A-02")
def test_disable_account_revokes_token_immediately(cp: Cp, tmp_account) -> None:
    acct = tmp_account()
    node = acct.login()
    assert node.must("whoami")["kind"] == "operator"

    cp.must("admin_operator_set_active", {"name": acct.username, "active": False})

    relogin = cp.login_raw(acct.username, acct.password)
    assert relogin.status == 400, f"禁用后应无法用原密码重新登录,实际 {relogin.status} {relogin.body!r:.300}"

    r = node.rpc("whoami")
    assert not r.ok, f"禁用前已拿到的 token 应立即失效,实际仍可用: {r.status} {r.body!r:.300}"


@pytest.mark.case("A-03")
def test_reset_password_old_fails_new_succeeds(cp: Cp, tmp_account) -> None:
    acct = tmp_account()
    old_password = acct.password
    acct.login()  # 确认旧密码此刻能登

    reset = cp.must("admin_operator_reset_password", {"name": acct.username})
    new_password = str(reset["password"])
    assert new_password and new_password != old_password

    old_login = cp.login_raw(acct.username, old_password)
    assert old_login.status == 400, f"旧密码应登录失败,实际 {old_login.status} {old_login.body!r:.300}"

    node = cp.login(acct.username, new_password)  # 内部已 assert HTTP 200
    who = node.must("whoami")
    assert who["display_name"] == acct.username


@pytest.mark.case("A-04")
def test_logout_invalidates_token(cp: Cp, tmp_account) -> None:
    acct = tmp_account()
    node = acct.login()
    assert node.must("whoami")["kind"] == "operator"

    out = cp.logout(node)
    assert out.status == 200, f"登出请求本身应成功: {out.status} {out.body!r:.300}"

    r = node.rpc("whoami")
    assert not r.ok, f"登出前的 token 不能再用,实际仍可用: {r.status} {r.body!r:.300}"
