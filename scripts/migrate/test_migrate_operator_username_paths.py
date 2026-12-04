from __future__ import annotations

import copy
import importlib.util
import os
import sys
import tempfile
import unittest
from pathlib import Path, PurePosixPath

SCRIPT = Path(__file__).with_name("migrate_operator_username_paths.py")
SPEC = importlib.util.spec_from_file_location("migrate_operator_username_paths", SCRIPT)
assert SPEC and SPEC.loader
migration = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = migration
SPEC.loader.exec_module(migration)


class FakeNodeStore:
    def __init__(self, node_id, operators, workspaces, *, fail_validation=False, add_workspace_on_lock=False):
        self.node_id = node_id
        self.operators = copy.deepcopy(operators)
        self.workspaces = copy.deepcopy(workspaces)
        self.snapshot = None
        self.fail_validation = fail_validation
        self.add_workspace_on_lock = add_workspace_on_lock
        self.load_calls = 0

    def begin(self):
        self.snapshot = (copy.deepcopy(self.operators), copy.deepcopy(self.workspaces))

    def commit(self):
        self.snapshot = None

    def rollback(self):
        if self.snapshot is not None:
            self.operators, self.workspaces = self.snapshot
            self.snapshot = None

    def close(self):
        pass

    def load(self, *, for_update=False):
        self.load_calls += 1
        if for_update and self.add_workspace_on_lock:
            self.workspaces.append(
                migration.WorkspaceRecord("late-ws", self.operators[0].id, "/data/operators/user-1/workspaces/late")
            )
            self.add_workspace_on_lock = False
        operators = copy.deepcopy(self.operators)
        workspaces = copy.deepcopy(self.workspaces)
        if self.fail_validation and not for_update and self.load_calls > 1:
            operators[0] = migration.OperatorRecord(
                operators[0].id, operators[0].name, "/corrupted", operators[0].home_dir
            )
        return operators, workspaces

    def update_paths(self, plan, *, reverse=False):
        for index, operator in enumerate(self.operators):
            if operator.id == plan.operator_id:
                expected_root = plan.new_runtime_root if reverse else plan.old_runtime_root
                if operator.name != plan.operator_name or operator.personal_root != expected_root:
                    raise migration.MigrationError("operator changed")
                self.operators[index] = migration.OperatorRecord(
                    operator.id,
                    operator.name,
                    plan.old_runtime_root if reverse else plan.new_runtime_root,
                    plan.old_home_dir if reverse else plan.new_home_dir,
                )
                break
        else:
            raise migration.MigrationError("operator missing")
        changes = {item["id"]: item for item in plan.workspaces}
        for index, workspace in enumerate(self.workspaces):
            if workspace.id in changes:
                change = changes[workspace.id]
                self.workspaces[index] = migration.WorkspaceRecord(
                    workspace.id,
                    workspace.operator_id,
                    change["old_path"] if reverse else change["new_path"],
                )


class MigrationTests(unittest.TestCase):
    def fixture(self, root: Path, *, workspace_path="/data/operators/user-1/workspaces/demo"):
        data = root / "node-data"
        source = data / "operators" / "user-1"
        (source / "home").mkdir(parents=True)
        (source / "workspaces" / "demo").mkdir(parents=True)
        (source / "home" / "profile.txt").write_text("profile", encoding="utf-8")
        if os.name == "posix":
            (source / "home" / "profile-link").symlink_to("profile.txt")
        (source / "workspaces" / "demo" / "project.txt").write_text("project", encoding="utf-8")
        assignments = [migration.UserAssignment("user-1", "alice", "node-a")]
        operators = [
            migration.OperatorRecord(
                "local-op-1", "user-1", "/data/operators/user-1", "/data/operators/user-1/home"
            )
        ]
        workspaces = [migration.WorkspaceRecord("ws-1", "local-op-1", workspace_path)]
        plan = migration.build_plan(
            assignments,
            {"node-a": (operators, workspaces)},
            {"node-a": data},
            {"node-a": PurePosixPath("/data")},
        )
        return data, operators, workspaces, plan

    def test_dry_run_only_builds_plan(self):
        with tempfile.TemporaryDirectory() as tmp:
            data, operators, workspaces, plan = self.fixture(Path(tmp))
            self.assertTrue(plan.ready)
            self.assertTrue((data / "operators" / "user-1").is_dir())
            self.assertFalse((data / "operators" / "alice").exists())
            self.assertEqual(plan.operators[0].new_runtime_root, "/data/operators/alice")
            self.assertEqual(plan.operators[0].new_home_dir, "/data/operators/alice/home")
            self.assertEqual(plan.operators[0].workspaces[0]["new_path"], "/data/operators/alice/workspaces/demo")
            self.assertEqual(operators[0].name, "user-1")
            self.assertEqual(workspaces[0].path, "/data/operators/user-1/workspaces/demo")

    def test_success_renames_directory_and_updates_paths(self):
        with tempfile.TemporaryDirectory() as tmp:
            data, operators, workspaces, plan = self.fixture(Path(tmp))
            store = FakeNodeStore("node-a", operators, workspaces)
            migration.execute_plan(plan, {"node-a": store})
            self.assertFalse((data / "operators" / "user-1").exists())
            self.assertEqual((data / "operators" / "alice" / "home" / "profile.txt").read_text(), "profile")
            if os.name == "posix":
                self.assertTrue((data / "operators" / "alice" / "home" / "profile-link").is_symlink())
                self.assertEqual((data / "operators" / "alice" / "home" / "profile-link").readlink(), Path("profile.txt"))
            self.assertEqual(store.operators[0].id, "local-op-1")
            self.assertEqual(store.operators[0].name, "user-1")
            self.assertEqual(store.operators[0].personal_root, "/data/operators/alice")
            self.assertEqual(store.operators[0].home_dir, "/data/operators/alice/home")
            self.assertEqual(store.workspaces[0].path, "/data/operators/alice/workspaces/demo")
            self.assertEqual(plan.operators[0].manifest_before, plan.operators[0].manifest_after)

    def test_existing_target_is_a_conflict(self):
        with tempfile.TemporaryDirectory() as tmp:
            data, _, _, _ = self.fixture(Path(tmp))
            (data / "operators" / "alice").mkdir()
            assignments = [migration.UserAssignment("user-1", "alice", "node-a")]
            operators = [migration.OperatorRecord("local-op-1", "user-1", "/data/operators/user-1", "/data/operators/user-1/home")]
            workspaces = [migration.WorkspaceRecord("ws-1", "local-op-1", "/data/operators/user-1/workspaces/demo")]
            plan = migration.build_plan(
                assignments, {"node-a": (operators, workspaces)}, {"node-a": data},
                {"node-a": PurePosixPath("/data")},
            )
            self.assertFalse(plan.ready)
            self.assertIn("target directory already exists", plan.blockers[0]["error"])

    def test_username_equal_to_user_id_keeps_directory_in_place(self):
        with tempfile.TemporaryDirectory() as tmp:
            data, operators, workspaces, _ = self.fixture(Path(tmp))
            plan = migration.build_plan(
                [migration.UserAssignment("user-1", "user-1", "node-a")],
                {"node-a": (operators, workspaces)}, {"node-a": data},
                {"node-a": PurePosixPath("/data")},
            )
            self.assertTrue(plan.ready)
            self.assertTrue(plan.operators[0].same_directory)
            migration.execute_plan(plan, {"node-a": FakeNodeStore("node-a", operators, workspaces)})
            self.assertTrue((data / "operators" / "user-1").is_dir())

    def test_workspace_path_outside_old_root_blocks_plan(self):
        with tempfile.TemporaryDirectory() as tmp:
            _, _, _, plan = self.fixture(Path(tmp), workspace_path="/data/operators/other/workspaces/demo")
            self.assertFalse(plan.ready)
            self.assertIn("outside old root", plan.blockers[0]["error"])

    def test_failure_rolls_back_database_and_directory(self):
        with tempfile.TemporaryDirectory() as tmp:
            data, operators, workspaces, plan = self.fixture(Path(tmp))
            store = FakeNodeStore("node-a", operators, workspaces, fail_validation=True)
            with self.assertRaises(migration.MigrationError):
                migration.execute_plan(plan, {"node-a": store})
            self.assertTrue((data / "operators" / "user-1" / "home" / "profile.txt").is_file())
            self.assertFalse((data / "operators" / "alice").exists())
            self.assertEqual(store.operators, operators)
            self.assertEqual(store.workspaces, workspaces)

    def test_unsafe_username_and_orphan_workspace_are_blockers(self):
        with tempfile.TemporaryDirectory() as tmp:
            data, operators, _, _ = self.fixture(Path(tmp))
            plan = migration.build_plan(
                [migration.UserAssignment("user-1", "../alice", "node-a")],
                {"node-a": (operators, [migration.WorkspaceRecord("orphan", "missing", "/data/operators/missing/ws")])},
                {"node-a": data}, {"node-a": PurePosixPath("/data")},
            )
            self.assertIn("unsafe_username", {item["code"] for item in plan.blockers})
            self.assertIn("orphan_workspace", {item["code"] for item in plan.blockers})

    def test_missing_assignment_and_unassigned_node_operator_are_blockers(self):
        with tempfile.TemporaryDirectory() as tmp:
            data, operators, workspaces, _ = self.fixture(Path(tmp))
            unassigned_user = migration.build_plan(
                [migration.UserAssignment("user-1", "alice", None)],
                {"node-a": (operators, workspaces)}, {"node-a": data},
                {"node-a": PurePosixPath("/data")},
            )
            self.assertIn("missing_assignment", {item["code"] for item in unassigned_user.blockers})
            self.assertIn("unassigned_operator", {item["code"] for item in unassigned_user.blockers})

    def test_apply_rejects_workspace_added_after_planning(self):
        with tempfile.TemporaryDirectory() as tmp:
            data, operators, workspaces, plan = self.fixture(Path(tmp))
            store = FakeNodeStore("node-a", operators, workspaces, add_workspace_on_lock=True)
            with self.assertRaisesRegex(migration.MigrationError, "workspace records changed"):
                migration.execute_plan(plan, {"node-a": store})
            self.assertTrue((data / "operators" / "user-1").is_dir())
            self.assertFalse((data / "operators" / "alice").exists())
            self.assertEqual(store.operators, operators)
            self.assertEqual(store.workspaces, workspaces)


if __name__ == "__main__":
    unittest.main()
