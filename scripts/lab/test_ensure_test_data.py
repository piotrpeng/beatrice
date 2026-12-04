from __future__ import annotations

import importlib.util
import sys
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("ensure_test_data.py")
SPEC = importlib.util.spec_from_file_location("ensure_test_data", SCRIPT)
assert SPEC and SPEC.loader
ensure = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = ensure
SPEC.loader.exec_module(ensure)


class FakeClient:
    """按方法名应答，并记录每次调用；不打网络。"""

    def __init__(self, operators=None, hosts=None, node_url="http://node-a:8789"):
        self.operators = list(operators or [])
        self.hosts = list(hosts or [])
        self.node_url = node_url
        self.calls: list[tuple[str, dict]] = []
        self.fail_on: set[str] = set()

    def admin_rpc(self, method, params=None):
        self.calls.append((f"admin:{method}", params or {}))
        if method in self.fail_on:
            raise ensure.LabError(f"forced failure {method}")
        if method == "admin_operator_list":
            return {"operators": list(self.operators)}
        if method == "admin_operator_create":
            row = {
                "id": f"op_{params['username']}",
                "username": params["username"],
                "home_node_id": params.get("node_id"),
            }
            self.operators.append(row)
            return {"operator": row}
        return {}

    def login(self, username, password):
        self.calls.append(("login", {"username": username}))
        return {"node": {"url": self.node_url}, "node_token": "tok"}

    def node_rpc(self, node_url, node_token, method, params=None):
        self.calls.append((f"node:{method}", params or {}))
        if method in self.fail_on:
            raise ensure.LabError(f"forced failure {method}")
        if method == "ssh_host_list":
            return {"hosts": list(self.hosts)}
        if method == "ssh_host_add":
            self.hosts.append({"id": params["id"]})
            return {}
        return {}


ACCOUNT = {
    "username": "marcus",
    "display_name": "Marcus",
    "password": "123456Aa",
    "node": "node_a",
}


def _methods(client):
    return [name for name, _ in client.calls]


class EnsureAccountTests(unittest.TestCase):
    def test_creates_missing_account_then_pins_password(self):
        client = FakeClient()
        actions: list[str] = []
        ensure.ensure_account(client, ACCOUNT, actions, dry_run=False)
        create = next(p for n, p in client.calls if n == "admin:admin_operator_create")
        self.assertEqual(create["username"], "marcus")
        self.assertEqual(create["node_id"], "node_a")
        # create_operator 不吃 password，密码必须由随后的 update 钉住。
        self.assertNotIn("password", create)
        update = next(p for n, p in client.calls if n == "admin:admin_operator_update")
        self.assertEqual(update["password"], "123456Aa")
        self.assertTrue(any("create account marcus" in a for a in actions))
        self.assertTrue(any("pin password marcus" in a for a in actions))

    def test_pins_password_when_account_exists(self):
        client = FakeClient(operators=[{"id": "op_marcus", "username": "marcus", "home_node_id": "node_a"}])
        actions: list[str] = []
        ensure.ensure_account(client, ACCOUNT, actions, dry_run=False)
        update = next(p for n, p in client.calls if n == "admin:admin_operator_update")
        self.assertEqual(update, {"name": "marcus", "password": "123456Aa"})
        self.assertNotIn("admin:admin_operator_create", _methods(client))

    def test_leaves_domain_bound_password_alone(self):
        client = FakeClient(operators=[
            {"id": "op_marcus", "username": "marcus", "home_node_id": "node_a", "ldap_username": "marcus"}])
        actions: list[str] = []
        ensure.ensure_account(client, ACCOUNT, actions, dry_run=False)
        self.assertNotIn("admin:admin_operator_update", _methods(client))
        self.assertTrue(any("skip password marcus" in a for a in actions))

    def test_assigns_only_on_node_mismatch(self):
        same = FakeClient(operators=[{"id": "op_marcus", "username": "marcus", "home_node_id": "node_a"}])
        ensure.ensure_account(same, ACCOUNT, [], dry_run=False)
        self.assertNotIn("admin:admin_operator_assign", _methods(same))

        other = FakeClient(operators=[{"id": "op_marcus", "username": "marcus", "home_node_id": "node_b"}])
        ensure.ensure_account(other, ACCOUNT, [], dry_run=False)
        assign = next(p for n, p in other.calls if n == "admin:admin_operator_assign")
        self.assertEqual(assign, {"user_id": "op_marcus", "node_id": "node_a"})

    def test_dry_run_writes_nothing(self):
        client = FakeClient()
        actions: list[str] = []
        ensure.ensure_account(client, ACCOUNT, actions, dry_run=True)
        self.assertEqual(_methods(client), ["admin:admin_operator_list"])
        self.assertTrue(any("create account marcus" in a for a in actions))


class EnsureSshHostTests(unittest.TestCase):
    def _account(self, hosts):
        return {**ACCOUNT, "ssh_hosts": hosts}

    def test_adds_missing_host_and_project(self):
        client = FakeClient(hosts=[])
        account = self._account(
            [{"id": "h1", "host": "192.0.2.11", "port": 13002, "user": "dev", "secret": "pw", "projects": [{"dir": "/home/dev"}]}]
        )
        actions: list[str] = []
        errors: list[str] = []
        ensure.ensure_ssh_hosts(client, account, actions, errors, dry_run=False)
        self.assertIn("node:ssh_host_add", _methods(client))
        add = next(p for n, p in client.calls if n == "node:ssh_host_add")
        self.assertEqual(add["secret"], "pw")
        self.assertIn("node:ssh_project_add", _methods(client))
        self.assertEqual(errors, [])

    def test_skips_existing_host(self):
        client = FakeClient(hosts=[{"id": "h1"}])
        account = self._account(
            [{"id": "h1", "host": "192.0.2.11", "port": 13002, "user": "dev", "secret": "pw", "projects": [{"dir": "/home/dev"}]}]
        )
        actions: list[str] = []
        errors: list[str] = []
        ensure.ensure_ssh_hosts(client, account, actions, errors, dry_run=False)
        self.assertNotIn("node:ssh_host_add", _methods(client))
        self.assertTrue(any("already present" in a for a in actions))

    def test_skips_existing_project(self):
        client = FakeClient(hosts=[{"id": "h1", "projects": [{"dir": "/home/dev", "name": "dev"}]}])
        account = self._account(
            [{"id": "h1", "host": "192.0.2.11", "port": 13002, "user": "dev", "secret": "pw", "projects": [{"dir": "/home/dev"}]}]
        )
        actions: list[str] = []
        ensure.ensure_ssh_hosts(client, account, actions, [], dry_run=False)
        self.assertNotIn("node:ssh_project_add", _methods(client))
        self.assertTrue(any("ssh project marcus/h1:/home/dev already present" in a for a in actions))

    def test_unreachable_host_is_warning_not_crash(self):
        client = FakeClient(hosts=[])
        client.fail_on.add("ssh_host_add")
        account = self._account(
            [{"id": "h1", "host": "192.0.2.17", "port": 22, "user": "testuser", "secret": "pw", "projects": []}]
        )
        errors: list[str] = []
        ensure.ensure_ssh_hosts(client, account, [], errors, dry_run=False)
        self.assertTrue(any("add ssh host marcus/h1 failed" in e for e in errors))


class RunTests(unittest.TestCase):
    def test_run_aggregates_actions(self):
        client = FakeClient()
        report = ensure.run(client, dry_run=True)
        self.assertTrue(report["dry_run"])
        self.assertTrue(any("create account marcus" in a for a in report["actions"]))
        self.assertEqual(report["errors"], [])


if __name__ == "__main__":
    unittest.main()
