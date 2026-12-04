"""账号与登录：A-01 ~ A-04。"""

from __future__ import annotations

import pytest

from lab import Cp


@pytest.mark.case("A-01")
def test_new_account_can_login_and_reach_own_node(cp: Cp, tmp_account) -> None:
    acct = tmp_account()
    node = acct.login()
    assert node.login["node"]["id"] == acct.node_id
    who = node.must("whoami")
    assert who["kind"] == "operator"
    assert who["display_name"] == acct.username
