"""LDAP / AD 登录：A-06 ~ A-12。连的是测试 AD（默认 192.0.2.14，company.local，和 lab 平时连的是同一台）。

测试域账号（ACC_LDAP_USER，现用 administrator）要求：在 AD 里存在、启用，且 lab 上没有同名 Kwork 账号、没被任何账号绑定。
绑定密码和测试域账号的密码走环境变量；缺了直接判失败，不 skip。
lab 自己平时开着 LDAP（marcus 绑了域账号走域登录）。用例把设置临时指向测试 AD，收尾放回原值；
接口读不出原来的绑定密码，所以要 ACC_LAB_LDAP_BIND_PASSWORD 把它带回去，缺了不改设置直接判失败，
免得收尾后 lab 的 LDAP 绑不上、marcus 登不进。
"""

from __future__ import annotations

import os
from typing import Any, Iterator

import pytest

from lab import Cp

LDAP = {
    "enabled": True,
    "label": "acc-ldap",
    "host": os.environ.get("ACC_LDAP_HOST", "192.0.2.14"),
    "port": int(os.environ.get("ACC_LDAP_PORT", "389")),
    "tls": os.environ.get("ACC_LDAP_TLS", "none"),
    "bind_dn": os.environ.get("ACC_LDAP_BIND_DN", "Administrator@company.local"),
    "bind_password": os.environ.get("ACC_LDAP_BIND_PASSWORD", ""),
    "search_base": os.environ.get("ACC_LDAP_BASE", "DC=company,DC=local"),
    "username_attr": "sAMAccountName",
    "mail_attr": "mail",
    "filter": "(&(objectCategory=person)(objectClass=user))",
}
AD_USER = os.environ.get("ACC_LDAP_USER", "").lower()
AD_PASSWORD = os.environ.get("ACC_LDAP_USER_PASSWORD", "")
LAB_BIND_PASSWORD = os.environ.get("ACC_LAB_LDAP_BIND_PASSWORD", "")


@pytest.fixture
def ldap_on(cp: Cp) -> Iterator[dict[str, Any]]:
    """把 LDAP 指向测试 AD 并启用，收尾按原值放回（含 lab 原来的绑定密码）。"""
    missing = [k for k, v in (("ACC_LDAP_BIND_PASSWORD", LDAP["bind_password"]), ("ACC_LDAP_USER", AD_USER),
                              ("ACC_LDAP_USER_PASSWORD", AD_PASSWORD)) if not v]
    if missing:
        pytest.fail(f"没配测试 AD 凭据：{', '.join(missing)}")
    before = cp.must("admin_ldap_settings_get")
    if before["bind_password_configured"] and not LAB_BIND_PASSWORD:
        pytest.fail("lab 已配了 LDAP，没有 ACC_LAB_LDAP_BIND_PASSWORD 收尾放不回原绑定密码")
    cp.must("admin_ldap_settings_set", LDAP)
    try:
        yield LDAP
    finally:
        restore = {k: v for k, v in before.items() if k not in ("bind_password_configured", "tls_modes")}
        restore["bind_password"] = LAB_BIND_PASSWORD
        cp.must("admin_ldap_settings_set", restore)


def _entry(cp: Cp, name: str) -> dict[str, Any] | None:
    rows = cp.must("admin_ldap_directory", timeout=120)["entries"]
    return next((r for r in rows if r["ldap_username"] == name), None)


@pytest.mark.case("A-06")
def test_connect_test_ad_and_list_directory(cp: Cp, ldap_on) -> None:
    tested = cp.must("admin_ldap_settings_test", LDAP, timeout=120)
    assert tested["ok"] and tested["user_count"] > 0
    view = cp.must("admin_ldap_settings_get")
    assert view["enabled"] and view["bind_password_configured"] and "bind_password" not in view
    entry = _entry(cp, AD_USER)
    assert entry is not None, f"目录里没有测试域账号 {AD_USER}"
    assert "department" in entry and "ou" in entry
    # 只列人：每个 AD 都有的内置组 Domain Users 不能出现
    names = {r["ldap_username"] for r in cp.must("admin_ldap_directory", timeout=120)["entries"]}
    assert "domain users" not in names, "目录里混进了 AD 组"
    assert entry["user"] is None and entry["suggested_user"] is None, f"测试域账号应是未开号: {entry}"
    # 绑定密码错 → 测试连接报 ldap_unavailable，不落库
    bad = cp.admin("admin_ldap_settings_test", {**LDAP, "bind_password": "acc-wrong-password"}, timeout=120)
    assert bad.code == "ldap_unavailable", bad.body
