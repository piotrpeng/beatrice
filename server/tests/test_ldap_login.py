"""LDAP / AD 登录：登录分流、空密码、未开号、对照表、绑定、开号、存量库迁移。

目录服务用 ldap3 自带的 MOCK_SYNC 替身，bind 按条目的 userPassword 判定。
"""

from __future__ import annotations

import unittest
from unittest.mock import patch

import ldap3
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from sqlalchemy import inspect, text

from awb_common.config import Settings
from awb_common.node_tokens import NodeTokenSigner
from awb_cp import ldap_auth
from awb_cp.control_store import ConflictError, ControlStore, NotFoundError
from awb_cp.service import (
    AccountNotProvisionedError,
    ControlPlaneError,
    ControlPlaneService,
    LdapBoundError,
    LdapUnavailableError,
    LoginError,
)
from test_control_plane import sqlite_control_store

BASE = "dc=corp,dc=local"
SERVICE_DN = f"cn=svc,{BASE}"
CFG = {
    "enabled": True, "host": "ad.test", "port": 389, "tls": "none",
    "bind_dn": SERVICE_DN, "bind_password": "svc-pw", "search_base": BASE,
    "username_attr": "sAMAccountName", "mail_attr": "mail", "filter": "",  # 和 lab 一样留空
}
PEOPLE = {
    # sAMAccountName: (密码, userAccountControl)
    "Zhangsan": ("zs-pw", "512"),
    "marcus": ("ad-marcus-pw", "512"),
    "lisi": ("ls-pw", "512"),
    "gone": ("gone-pw", "514"),  # AD 里已停用
}
DISPLAY: dict[str, str] = {}


def mock_connect(_cfg, user, password):
    server = ldap3.Server("ad.test")
    conn = ldap3.Connection(server, user=user, password=password, client_strategy=ldap3.MOCK_SYNC)
    conn.strategy.add_entry(SERVICE_DN, {"objectClass": "person", "userPassword": "svc-pw"})
    for name, (pw, uac) in PEOPLE.items():
        conn.strategy.add_entry(f"cn={name},ou=Dev,ou=HQ,{BASE}", {
            "objectClass": ["top", "person", "organizationalPerson", "user"], "sAMAccountName": name, "userPassword": pw,
            "displayName": DISPLAY.get(name, f"{name} 显示名"), "mail": f"{name.lower()}@corp.local",
            "userAccountControl": uac, "department": "研发部" if name != "lisi" else "",
        })
    conn.strategy.add_entry(f"cn=PC01,{BASE}", {"objectClass": ["person", "user", "computer"], "sAMAccountName": "PC01$", "userPassword": "x"})
    # AD 内置组同样有 sAMAccountName，不是人
    conn.strategy.add_entry(f"cn=Account Operators,cn=Builtin,{BASE}", {"objectClass": ["top", "group"], "sAMAccountName": "Account Operators"})
    conn.bind()
    return conn


def down_connect(*_args):
    raise ldap3.core.exceptions.LDAPSocketOpenError("connection refused")


class LdapLoginTests(unittest.TestCase):
    def setUp(self) -> None:
        self.store = sqlite_control_store()
        self.service = ControlPlaneService(
            self.store, NodeTokenSigner(Ed25519PrivateKey.generate()), Settings(),
            node_access_ttl_seconds=600, node_admin_ttl_seconds=120,
        )
        self.node_id = self.service.create_node(name="n1", public_url="https://n1.example")["node"]["id"]
        self._orig_connect = ldap_auth.connect
        ldap_auth.connect = mock_connect
        self.addCleanup(setattr, ldap_auth, "connect", self._orig_connect)
        self.marcus = self.service.create_user(username="marcus", password="local-pw-123", node_id=self.node_id)["user"]
        self.zs = self.service.create_user(username="zs", password="local-zs-123", node_id=self.node_id)["user"]

    def enable(self) -> None:
        self.service.set_ldap_settings(CFG)

    def login(self, name: str, pw: str) -> dict:
        return self.service.password_login(username=name, password=pw)

    def test_disabled_ldap_keeps_local_password(self) -> None:
        self.assertEqual(self.login("marcus", "local-pw-123")["user"]["id"], self.marcus["id"])

    def test_bound_account_only_accepts_domain_password(self) -> None:
        self.enable()
        self.service.bind_ldap_users([{"user_id": self.zs["id"], "ldap_username": "Zhangsan"}])
        # 域账号名、Kwork 账号名都能登，进的是同一个账号
        self.assertEqual(self.login("zhangsan", "zs-pw")["user"]["id"], self.zs["id"])
        self.assertEqual(self.login("zs", "zs-pw")["user"]["id"], self.zs["id"])
        with self.assertRaises(LoginError):
            self.login("zs", "local-zs-123")
        with self.assertRaises(LoginError):
            self.login("zhangsan", "wrong")
        # 未绑定的账号照旧用本地密码
        self.assertEqual(self.login("marcus", "local-pw-123")["user"]["id"], self.marcus["id"])

    def test_local_account_name_wins_over_someone_elses_domain_name(self) -> None:
        self.enable()
        lisi = self.service.create_user(username="lisi", password="local-lisi-1", node_id=self.node_id)["user"]
        self.service.bind_ldap_users([{"user_id": self.zs["id"], "ldap_username": "lisi"}])
        self.assertEqual(self.login("lisi", "local-lisi-1")["user"]["id"], lisi["id"])
        self.assertEqual(self.login("zs", "ls-pw")["user"]["id"], self.zs["id"])

    def test_empty_password_never_passes(self) -> None:
        self.enable()
        self.service.bind_ldap_users([{"user_id": self.zs["id"], "ldap_username": "zhangsan"}])
        with self.assertRaises(LoginError):
            self.login("zhangsan", "")

    def test_disabled_ad_account_cannot_login(self) -> None:
        self.enable()
        gone = self.service.create_user(username="gone", node_id=self.node_id)["user"]
        self.service.bind_ldap_users([{"user_id": gone["id"], "ldap_username": "gone"}])
        with self.assertRaises(LoginError):
            self.login("gone", "gone-pw")

    def test_unprovisioned_domain_user_gets_distinct_error_only_with_right_password(self) -> None:
        self.enable()
        with self.assertRaises(AccountNotProvisionedError):
            self.login("lisi", "ls-pw")
        with self.assertRaises(LoginError) as ctx:
            self.login("lisi", "wrong")
        self.assertNotIsInstance(ctx.exception, AccountNotProvisionedError)

    def test_ldap_down_is_reported_as_unavailable(self) -> None:
        self.enable()
        self.service.bind_ldap_users([{"user_id": self.zs["id"], "ldap_username": "zhangsan"}])
        ldap_auth.connect = down_connect
        with self.assertRaises(LdapUnavailableError):
            self.login("zhangsan", "zs-pw")

    def test_directory_matches_existing_accounts_and_lists_unprovisioned(self) -> None:
        self.enable()
        view = self.service.ldap_directory()
        rows = {r["ldap_username"]: r for r in view["entries"]}
        self.assertNotIn("pc01$", rows)  # 计算机账号不是人
        self.assertNotIn("account operators", rows)  # 组不是人
        self.assertEqual(rows["marcus"]["suggested_user"]["id"], self.marcus["id"])
        self.assertIsNone(rows["lisi"]["user"])
        self.assertIsNone(rows["lisi"]["suggested_user"])  # 未开号
        self.assertTrue(rows["gone"]["disabled"])
        self.assertEqual([u["id"] for u in view["unmatched_users"]], [self.zs["id"]])
        self.service.bind_ldap_users([
            {"user_id": self.marcus["id"], "ldap_username": "marcus"},
            {"user_id": self.zs["id"], "ldap_username": "zhangsan"},
        ])
        view = self.service.ldap_directory()
        rows = {r["ldap_username"]: r for r in view["entries"]}
        self.assertEqual(rows["zhangsan"]["user"]["id"], self.zs["id"])
        self.assertEqual(view["unmatched_users"], [])

    def test_bind_rejects_unknown_and_duplicate_and_allows_swap(self) -> None:
        self.enable()
        with self.assertRaises(NotFoundError):
            self.service.bind_ldap_users([{"user_id": self.zs["id"], "ldap_username": "nobody"}])
        with self.assertRaises(ConflictError):
            self.service.bind_ldap_users([
                {"user_id": self.zs["id"], "ldap_username": "lisi"},
                {"user_id": self.marcus["id"], "ldap_username": "lisi"},
            ])
        self.service.bind_ldap_users([{"user_id": self.zs["id"], "ldap_username": "lisi"}])
        with self.assertRaises(ConflictError):
            self.service.bind_ldap_users([{"user_id": self.marcus["id"], "ldap_username": "lisi"}])
        # 互换在同一批里不撞唯一键
        self.service.bind_ldap_users([{"user_id": self.marcus["id"], "ldap_username": "zhangsan"}])
        self.service.bind_ldap_users([
            {"user_id": self.zs["id"], "ldap_username": "zhangsan"},
            {"user_id": self.marcus["id"], "ldap_username": "lisi"},
        ])
        self.assertEqual(self.store.get_user(self.zs["id"])["ldap_username"], "zhangsan")
        # 解绑
        self.service.bind_ldap_users([{"user_id": self.zs["id"], "ldap_username": None}])
        self.assertIsNone(self.store.get_user(self.zs["id"])["ldap_username"])

    def test_open_account_for_domain_user(self) -> None:
        self.enable()
        created = self.service.create_operator(
            {"username": "lisi", "display_name": "李四", "home_node_id": self.node_id, "ldap_username": "LiSi"},
            lambda *_: {"ok": True},
        )
        self.assertEqual(created["operator"]["ldap_username"], "lisi")
        self.assertEqual(self.login("lisi", "ls-pw")["user"]["username"], "lisi")

    def test_deleting_opened_domain_account_falls_back_to_not_provisioned(self) -> None:
        self.enable()
        created = self.service.create_operator(
            {"username": "lisi", "display_name": "李四", "home_node_id": self.node_id, "ldap_username": "lisi"},
            lambda *_: {"ok": True},
        )
        self.assertEqual(self.login("lisi", "ls-pw")["user"]["username"], "lisi")
        self.service.delete_operator(created["operator"]["id"])
        with self.assertRaises(AccountNotProvisionedError):
            self.login("lisi", "ls-pw")

    def test_batch_open_reports_each_item(self) -> None:
        self.enable()
        pushed: list[str] = []
        result = self.service.provision_ldap_users(
            {"items": [
                {"ldap_username": "LiSi", "username": "lisi", "node_id": self.node_id},
                {"ldap_username": "nobody", "username": "nobody", "node_id": self.node_id},
                {"ldap_username": "gone", "username": "marcus", "node_id": self.node_id},  # 账号名已被占用
            ]},
            lambda node_id, user: pushed.append(user["username"]) or {"ok": True},
        )
        by = {r["ldap_username"]: r for r in result["results"]}
        self.assertEqual(result["created"], 1)
        self.assertTrue(by["lisi"]["ok"])
        self.assertEqual(by["lisi"]["operator"]["display_name"], "Lisi 显示名")  # 显示名取自目录，首字母大写
        self.assertEqual(by["lisi"]["operator"]["home_node_id"], self.node_id)
        self.assertIn("not found", by["nobody"]["error"])
        self.assertFalse(by["gone"]["ok"])
        self.assertEqual(pushed, ["lisi"])
        self.assertEqual(self.login("lisi", "ls-pw")["user"]["username"], "lisi")
        with self.assertRaises(ConflictError):
            self.service.provision_ldap_users(
                {"items": [{"ldap_username": "a", "username": "a", "node_id": self.node_id},
                           {"ldap_username": "A", "username": "b", "node_id": self.node_id}]},
                lambda *_: {"ok": True},
            )
        with self.assertRaises(NotFoundError):
            self.service.provision_ldap_users({"items": [{"ldap_username": "lisi", "node_id": "node_missing"}]}, lambda *_: {"ok": True})
        with self.assertRaises(ControlPlaneError):
            self.service.provision_ldap_users({"items": [{"ldap_username": "lisi", "username": "x"}]}, lambda *_: {"ok": True})

    def test_batch_open_can_spread_over_nodes(self) -> None:
        self.enable()
        node2 = self.service.create_node(name="n2", public_url="https://n2.example")["node"]["id"]
        self.service.create_user(username="seed", node_id=self.node_id)
        result = self.service.provision_ldap_users(
            {"items": [{"ldap_username": "lisi", "username": "lisi", "node_id": node2},
                       {"ldap_username": "zhangsan", "username": "zhangsan", "node_id": self.node_id}]},
            lambda *_: {"ok": True},
        )
        homes = {r["ldap_username"]: r["operator"]["home_node_id"] for r in result["results"]}
        self.assertEqual(homes, {"lisi": node2, "zhangsan": self.node_id})

    def test_directory_carries_department_and_ou(self) -> None:
        self.enable()
        rows = {r["ldap_username"]: r for r in self.service.ldap_directory()["entries"]}
        self.assertEqual(rows["marcus"]["department"], "研发部")
        self.assertEqual(rows["marcus"]["ou"], "HQ/Dev")
        self.assertEqual(rows["lisi"]["department"], "")

    def test_sync_suspends_disabled_and_resumes_only_its_own(self) -> None:
        self.enable()
        self.service.bind_ldap_users([
            {"user_id": self.zs["id"], "ldap_username": "zhangsan"},
            {"user_id": self.marcus["id"], "ldap_username": "marcus"},
        ])
        lisi = self.service.create_user(username="lisi", node_id=self.node_id)["user"]
        self.service.bind_ldap_users([{"user_id": lisi["id"], "ldap_username": "lisi"}])
        self.service.update_user(lisi["id"], active=False)  # 管理员手动停的
        epoch = self.store.get_user(self.zs["id"])["session_epoch"]
        with patch.dict(PEOPLE, {"Zhangsan": ("zs-pw", "514")}):
            status = self.service.sync_ldap_users()
        self.assertTrue(status["ok"])
        self.assertEqual(status["changes"]["suspended"], ["zs"])
        zs = self.store.get_user(self.zs["id"])
        self.assertFalse(zs["active"])
        self.assertGreater(zs["session_epoch"], epoch)  # 已签发的票作废
        self.assertEqual(status["suspended_by_sync"], [self.zs["id"]])
        # AD 里恢复 → 同步停的那个恢复；管理员手动停的 lisi 不动
        status = self.service.sync_ldap_users()
        self.assertEqual(status["changes"]["resumed"], ["zs"])
        self.assertTrue(self.store.get_user(self.zs["id"])["active"])
        self.assertFalse(self.store.get_user(lisi["id"])["active"])
        self.assertEqual(status["suspended_by_sync"], [])

    def test_sync_follows_display_name_and_removed_accounts(self) -> None:
        self.enable()
        self.service.bind_ldap_users([
            {"user_id": self.zs["id"], "ldap_username": "zhangsan"},
            {"user_id": self.marcus["id"], "ldap_username": "marcus"},
        ])
        lisi = self.service.create_user(username="lisi", node_id=self.node_id)["user"]
        self.service.bind_ldap_users([{"user_id": lisi["id"], "ldap_username": "lisi"}])
        removed = {k: v for k, v in PEOPLE.items() if k != "lisi"}
        with patch.dict(DISPLAY, {"Zhangsan": "张三"}), patch.dict(PEOPLE, removed, clear=True):
            status = self.service.sync_ldap_users()
        self.assertEqual(self.store.get_user(self.zs["id"])["display_name"], "张三")
        self.assertIn("zs", status["changes"]["renamed"])
        self.assertEqual(status["changes"]["suspended"], ["lisi"])

    def test_bound_display_name_is_owned_by_directory(self) -> None:
        """绑了域账号：本地改显示名直接拒绝（否则 15 分钟后同步又改回去）；同步本身照改；原样提交不算改。"""
        self.enable()
        self.service.bind_ldap_users([{"user_id": self.zs["id"], "ldap_username": "zhangsan"}])
        current = self.store.get_user(self.zs["id"])["display_name"]
        with self.assertRaises(LdapBoundError):
            self.service.admin_operator_update(self.zs["id"], display_name="马库斯")
        self.service.admin_operator_update(self.zs["id"], display_name=current, active=True)
        with patch.dict(DISPLAY, {"Zhangsan": "张三"}):
            self.service.sync_ldap_users()
        self.assertEqual(self.store.get_user(self.zs["id"])["display_name"], "张三")
        # 没绑域账号的人照常改
        self.service.admin_operator_update(self.marcus["id"], display_name="Marcus Zhang")
        self.assertEqual(self.store.get_user(self.marcus["id"])["display_name"], "Marcus Zhang")

    def test_sync_pauses_when_directory_looks_misconfigured(self) -> None:
        self.enable()
        users = [self.service.create_user(username=f"u{i}", node_id=self.node_id)["user"] for i in range(4)]
        for user, name in zip(users, ["zhangsan", "marcus", "lisi", "gone"]):
            self.store.set_user_ldap_usernames({user["id"]: name})
        with patch.dict(PEOPLE, {"Zhangsan": ("zs-pw", "514"), "marcus": ("x", "514")}):
            status = self.service.sync_ldap_users()  # 4 个里 3 个停用
        self.assertFalse(status["ok"])
        self.assertIn("同步暂停", status["error"])
        self.assertTrue(all(self.store.get_user(u["id"])["active"] for u in users))

    def test_sync_keeps_everyone_when_ldap_is_down(self) -> None:
        self.enable()
        self.service.bind_ldap_users([{"user_id": self.zs["id"], "ldap_username": "zhangsan"}])
        ldap_auth.connect = down_connect
        status = self.service.sync_ldap_users()
        self.assertFalse(status["ok"])
        self.assertTrue(self.store.get_user(self.zs["id"])["active"])

    def test_pending_count_tracks_suggestions_and_unmatched(self) -> None:
        self.enable()
        self.service.ldap_directory()
        # marcus 有同名建议、zs 对不上
        self.assertEqual(self.service.ldap_sync_status()["pending"], 2)
        self.service.bind_ldap_users([
            {"user_id": self.marcus["id"], "ldap_username": "marcus"},
            {"user_id": self.zs["id"], "ldap_username": "zhangsan"},
        ])
        self.service.ldap_directory()
        self.assertEqual(self.service.ldap_sync_status()["pending"], 0)

    def test_reset_password_refused_for_bound_account(self) -> None:
        self.enable()
        self.service.bind_ldap_users([{"user_id": self.zs["id"], "ldap_username": "zhangsan"}])
        with self.assertRaises(LdapBoundError):
            self.service.update_user(self.zs["id"], password="new-pw-12345")

    def test_settings_hide_password_and_keep_it_when_blank(self) -> None:
        view = self.service.set_ldap_settings(CFG)
        self.assertNotIn("bind_password", view)
        self.assertTrue(view["bind_password_configured"])
        self.service.set_ldap_settings({**CFG, "bind_password": "", "host": "ad2.test"})
        self.assertEqual(self.service.ldap_config()["bind_password"], "svc-pw")
        with self.assertRaises(ControlPlaneError):
            self.service.set_ldap_settings({**CFG, "filter": "objectClass=user"})
        self.assertEqual(self.service.test_ldap_settings(CFG)["user_count"], 4)


class LdapColumnMigrationTests(unittest.TestCase):
    def test_existing_users_table_gets_nullable_ldap_column(self) -> None:
        store = sqlite_control_store()
        store.create_user(username="old", password="old-pw-1234")
        # 造一张没有 ldap_username 的老 users 表（SQLite 删不掉带唯一约束的列，只能重建）
        cols = ", ".join(c["name"] for c in inspect(store.engine).get_columns("users") if c["name"] != "ldap_username")
        with store.engine.begin() as conn:
            conn.execute(text("PRAGMA foreign_keys=OFF"))
            conn.execute(text(f"CREATE TABLE users_old AS SELECT {cols} FROM users"))
            conn.execute(text("DROP TABLE users"))
            conn.execute(text("ALTER TABLE users_old RENAME TO users"))
            conn.execute(text("PRAGMA foreign_keys=ON"))
        upgraded = ControlStore(engine=store.engine)
        self.assertIn("ldap_username", {c["name"] for c in inspect(upgraded.engine).get_columns("users")})
        user = upgraded.get_user_by_username("old")
        self.assertIsNone(user["ldap_username"])
        self.assertIsNotNone(upgraded.authenticate_user("old", "old-pw-1234"))


if __name__ == "__main__":
    unittest.main()
