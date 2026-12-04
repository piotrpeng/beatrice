from __future__ import annotations

import importlib.util
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

SCRIPT = Path(__file__).with_name("migrate_legacy_multinode.py")
SPEC = importlib.util.spec_from_file_location("migrate_legacy_multinode", SCRIPT)
assert SPEC and SPEC.loader
migration = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = migration
SPEC.loader.exec_module(migration)


class MigrationHelperTests(unittest.TestCase):
    def sample(self):
        operators = [
            {"id": "op_a", "name": "alice", "display_name": "Alice", "created_at": "now", "active": 1, "password_hash": "scrypt$1$1$1$00$00", "isolation_mode": "off"},
            {"id": "op_b", "name": "bob", "display_name": "Bob", "created_at": "now", "active": 1, "password_hash": "scrypt$1$1$1$00$00", "isolation_mode": "os_user"},
        ]
        workspaces = [
            {"id": "ws_a", "operator_id": "op_a", "name": "proj", "path": "/old/alice/workspaces/proj", "created_at": "now"},
            {"id": "ws_b", "operator_id": "op_b", "name": "proj", "path": "/old/bob/workspaces/proj", "created_at": "now"},
        ]
        sessions = [
            {"id": "sess_a", "operator_id": "op_a", "workspace_id": "ws_a"},
            {"id": "sess_b", "operator_id": "op_b", "workspace_id": "ws_b"},
        ]
        turns = [
            {"id": "turn_a", "operator_id": "op_a", "session_id": "sess_a", "input_tokens": 10, "output_tokens": 2, "cache_read_tokens": None, "cache_creation_tokens": 1, "total_cost_usd": 0.5},
            {"id": "turn_b", "operator_id": "op_b", "session_id": "sess_b", "input_tokens": 7, "output_tokens": 3, "cache_read_tokens": 4, "cache_creation_tokens": 0, "total_cost_usd": 0.25},
        ]
        approvals = [{"id": "appr_a", "turn_id": "turn_a", "session_id": "sess_a"}]
        return {"operators": operators, "workspaces": workspaces, "sessions": sessions, "turns": turns, "approvals": approvals, "platform_settings": []}

    def test_routes_rows_and_preserves_foreign_key_groups(self):
        legacy = self.sample()
        routed = migration.route_rows(legacy, {"alice": "node_a", "bob": "node_b"})
        self.assertEqual([row["id"] for row in routed["node_a"]["operators"]], ["op_a"])
        self.assertNotIn("approvals", routed["node_a"])
        self.assertEqual([row["session_id"] for row in routed["node_b"]["turns"]], ["sess_b"])
        self.assertEqual(migration.orphan_checks(legacy), [])

    def test_orphan_check_reports_broken_fk(self):
        legacy = self.sample()
        legacy["turns"][0]["session_id"] = "missing"
        issues = migration.orphan_checks(legacy)
        self.assertEqual(issues[0]["table"], "turns")
        self.assertEqual(issues[0]["sample"], ["missing"])

    def test_operator_identity_uses_user_id_and_paths_use_username(self):
        operator = self.sample()["operators"][0]
        workspace = self.sample()["workspaces"][0]
        target = Path("/data/node-a")
        projected = migration.transformed_operator(operator, target)
        rewritten = migration.transformed_workspace(workspace, operator, target)
        self.assertEqual(projected["name"], "op_a")
        self.assertNotIn("password_hash", projected)
        self.assertNotIn("isolation_mode", projected)
        self.assertEqual(projected["personal_root"], str((target / "operators" / "alice").resolve()))
        self.assertEqual(rewritten["path"], str((target / "operators" / "alice" / "workspaces" / "proj").resolve()))

    def test_legacy_password_hash_is_accepted_for_control_plane_user(self):
        operator = self.sample()["operators"][0]
        status = migration.password_status(operator, "AWB_MIGRATE_PASSWORD_")
        self.assertTrue(status["stored_hash_valid"])
        self.assertTrue(status["ready"])
        self.assertEqual(operator["password_hash"], "scrypt$1$1$1$00$00")

    def test_usage_and_counts_are_per_user_without_join_multiplication(self):
        legacy = self.sample()
        self.assertEqual(migration.user_counts(legacy)["alice"]["turns"], 1)
        usage = migration.usage_summary(legacy)
        self.assertEqual(usage["alice"]["input_tokens"], 10)
        self.assertEqual(usage["alice"]["cache_read_tokens"], 0)
        self.assertEqual(usage["bob"]["total_cost_usd"], 0.25)

    def test_sqlite_is_difference_only(self):
        legacy = self.sample()
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "awb.sqlite3"
            conn = sqlite3.connect(path)
            for table in migration.BUSINESS_TABLES:
                conn.execute(f"CREATE TABLE {table}(id TEXT PRIMARY KEY)")
            conn.execute("INSERT INTO operators(id) VALUES('sqlite-only')")
            conn.commit()
            conn.close()
            report = migration.sqlite_difference(path, legacy)
        self.assertEqual(report["tables"]["operators"]["only_sqlite_count"], 1)
        self.assertEqual(report["tables"]["operators"]["only_mysql_count"], 2)

    def test_manifest_and_file_swap_are_content_stable(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source, destination = root / "source", root / "destination"
            source.mkdir()
            (source / "a.txt").write_text("new", encoding="utf-8")
            destination.mkdir()
            (destination / "old.txt").write_text("old", encoding="utf-8")
            swap = migration.FileSwap(source, destination)
            swap.prepare()
            swap.install()
            self.assertEqual((destination / "a.txt").read_text(encoding="utf-8"), "new")
            self.assertEqual(migration.manifest(source)["manifest_sha256"], migration.manifest(destination)["manifest_sha256"])
            swap.rollback()
            self.assertEqual((destination / "old.txt").read_text(encoding="utf-8"), "old")

    def test_manifest_includes_symlink_path_and_link_text(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "target.txt").write_text("content", encoding="utf-8")
            link = root / "current"
            original_rglob = Path.rglob

            def rglob(path, pattern):
                return [*original_rglob(path, pattern), link]

            with patch.object(Path, "rglob", rglob), patch.object(Path, "is_symlink", lambda path: path == link), patch.object(migration.os, "readlink", return_value="target.txt"):
                first = migration.manifest(root)
            with patch.object(Path, "rglob", rglob), patch.object(Path, "is_symlink", lambda path: path == link), patch.object(migration.os, "readlink", return_value="other.txt"):
                changed_text = migration.manifest(root)
            renamed = root / "latest"

            def renamed_rglob(path, pattern):
                return [*original_rglob(path, pattern), renamed]

            with patch.object(Path, "rglob", renamed_rglob), patch.object(Path, "is_symlink", lambda path: path == renamed), patch.object(migration.os, "readlink", return_value="target.txt"):
                changed_path = migration.manifest(root)
            self.assertEqual(first["symlinks"], 1)
            self.assertNotEqual(first["manifest_sha256"], changed_text["manifest_sha256"])
            self.assertNotEqual(first["manifest_sha256"], changed_path["manifest_sha256"])

    def test_readiness_runs_provision_and_doctor_for_every_operator(self):
        context = {
            "node_dsns": {"node_a": object(), "node_b": object()},
            "routed": {
                "node_a": {"operators": [{"id": "op_a"}, {"id": "op_b"}]},
                "node_b": {"operators": [{"id": "op_c"}]},
            },
        }
        results = [
            {"ok": True},
            {"ok": True},
            {"ok": False, "code": "isolation_unix_user_missing"},
            {"ok": True},
            {"ok": True},
            migration.MigrationError("admin_operator_node_doctor HTTP 400"),
        ]
        with patch.object(migration, "control_plane_rpc", side_effect=results) as rpc:
            readiness = migration.run_node_readiness(context, "http://cp:8788", "admin-token")
        self.assertFalse(readiness["ok"])
        self.assertEqual(len(readiness["nodes"]["node_a"]), 4)
        self.assertEqual(len(readiness["nodes"]["node_b"]), 2)
        self.assertFalse(readiness["nodes"]["node_a"][2]["ok"])
        self.assertIn("HTTP 400", readiness["nodes"]["node_b"][1]["error"])
        self.assertEqual(
            rpc.call_args_list[0].args,
            ("http://cp:8788", "admin-token", "admin_operator_node_provision", {"user_id": "op_a"}),
        )
        self.assertEqual(
            rpc.call_args_list[-1].args,
            ("http://cp:8788", "admin-token", "admin_operator_node_doctor", {"user_id": "op_c"}),
        )

    def test_apply_requires_control_plane_url_and_admin_token(self):
        args = SimpleNamespace(map=["alice=node_a"], cp_url=None)
        with self.assertRaisesRegex(migration.MigrationError, "--cp-url"):
            migration.apply_migration(args, {"blockers": []}, {"node_dsns": {"node_a": object()}})
        args = SimpleNamespace(map=["alice=node_a"], cp_url="http://cp:8788")
        with patch.dict(migration.os.environ, {"AWB_ADMIN_TOKEN": ""}):
            with self.assertRaisesRegex(migration.MigrationError, "AWB_ADMIN_TOKEN"):
                migration.apply_migration(args, {"blockers": []}, {"node_dsns": {"node_a": object()}})

    def test_pair_parser_rejects_duplicates(self):
        with self.assertRaises(migration.MigrationError):
            migration.parse_pairs(["alice=node_a", "alice=node_b"], "--map")


if __name__ == "__main__":
    unittest.main()
