"""D-1965 node patch identity, exact-byte action and recovery contracts."""
from __future__ import annotations

import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

with patch.object(os, "O_DIRECTORY", getattr(os, "O_DIRECTORY", 0), create=True), \
        patch.object(os, "O_NOFOLLOW", getattr(os, "O_NOFOLLOW", 0), create=True):
    from awb_node.team.turn_patches import TurnPatchError, TurnPatchStore, patch_paths

PATCH = "diff --git a/value.txt b/value.txt\n--- a/value.txt\n+++ b/value.txt\n@@ -1 +1 @@\n-before\n+after\n"


class TurnPatchTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name)
        self.cwd = self.base / "operator" / "workspaces" / "chat"
        self.cwd.mkdir(parents=True)
        self.op = SimpleNamespace(name="employee", personal_root=str(self.base / "operator"),
                                  unix_uid=os.getuid() if os.name == "posix" else None,
                                  unix_gid=os.getgid() if os.name == "posix" else None)
        self.payload = {"chat_id": "chat-one", "run_id": "run-one", "employee": {"user_id": "employee"}}
        self.store = TurnPatchStore(self.base / "node-data")

    @unittest.skipUnless(shutil.which("git"), "requires Git")
    def test_git_parses_exact_paths_without_a_repository(self):
        self.assertEqual(patch_paths(PATCH), ["value.txt"])
        self.assertFalse((self.cwd / ".git").exists())
        for target in ("../escape", ".git/config", ".ssh/id_rsa", "credentials.json", "secrets/value.txt"):
            raw = PATCH.replace("value.txt", target)
            with self.assertRaises(TurnPatchError):
                patch_paths(raw)

    def test_rejects_binary_mode_and_empty_context(self):
        for raw in ("GIT binary patch\n", PATCH + "old mode 100644\nnew mode 100755\n",
                    PATCH.replace("@@ -1 +1 @@", "@@ -1,0 +1 @@"), ""):
            with self.assertRaises(TurnPatchError):
                patch_paths(raw)

    def test_record_is_durable_and_tampering_detected(self):
        event = self.store.register(self.op, str(self.cwd), self.payload, "turn-one", "", [])
        self.assertFalse(event["is_reversible"])
        self.assertEqual(len(event["record_id"]), 64)
        reopened = TurnPatchStore(self.base / "node-data")
        record = reopened.load(event["record_id"], event["digest"])
        self.assertEqual(record["immutable"]["chat_id"], "chat-one")
        target = reopened._path(event["record_id"])
        record["immutable"]["patch"] = PATCH
        target.write_text(json.dumps(record))
        with self.assertRaises(TurnPatchError):
            reopened.load(event["record_id"], event["digest"])

    def test_identity_cannot_be_rebound_to_a_different_patch(self):
        self.store.register(self.op, str(self.cwd), self.payload, "turn-one", "", [])
        with self.assertRaises(TurnPatchError):
            self.store.register(self.op, str(self.cwd), self.payload, "turn-one", PATCH, [])

    def test_fork_record_is_owned_by_target_chat(self):
        event = self.store.register(self.op, str(self.cwd), self.payload, "turn-one", "", [])
        target = self.cwd.parent / "fork"
        target.mkdir()
        result = self.store.inherit(self.op, str(self.cwd), str(target), self.payload, "target-chat", [event])
        registered = result[0]["event"]
        self.assertNotEqual(registered["record_id"], event["record_id"])
        self.assertNotEqual(registered["digest"], event["digest"])
        with self.assertRaises(TurnPatchError):
            self.store.apply(self.op, str(target), {**self.payload, "chat_id": "target-chat"}, event,
                             "undo", "applied", "command-forged")

    @unittest.skipUnless(os.name == "posix" and shutil.which("git"), "requires POSIX operator file boundary")
    def test_real_files_undo_reapply_and_persistent_idempotency(self):
        path = self.cwd / "value.txt"
        path.write_bytes(b"after\n")
        event = self.store.register(self.op, str(self.cwd), self.payload, "turn-one", PATCH, [])
        self.assertTrue(event["is_reversible"])
        state = self.store.apply(self.op, str(self.cwd), self.payload, event, "undo", "applied", "command-undo")
        self.assertEqual(path.read_bytes(), b"before\n")
        self.assertEqual(state["workspace_state"], "undone")
        reopened = TurnPatchStore(self.base / "node-data")
        self.assertEqual(reopened.apply(self.op, str(self.cwd), self.payload, event, "undo", "applied", "command-undo"), state)
        reopened.apply(self.op, str(self.cwd), self.payload, event, "reapply", "undone", "command-reapply")
        self.assertEqual(path.read_bytes(), b"after\n")
        path.write_bytes(b"external edit\n")
        with self.assertRaises(TurnPatchError):
            reopened.apply(self.op, str(self.cwd), self.payload, event, "undo", "applied", "command-conflict")
        self.assertEqual(path.read_bytes(), b"external edit\n")
        self.assertFalse((self.cwd / ".git").exists())

    @unittest.skipUnless(os.name == "posix" and shutil.which("git"), "requires POSIX operator file boundary")
    def test_preserves_nonoverlapping_later_edit(self):
        path = self.cwd / "value.txt"
        before = "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\n"
        after = before.replace("two\n", "changed-two\n")
        import difflib
        raw = "diff --git a/value.txt b/value.txt\n" + "".join(difflib.unified_diff(
            before.splitlines(True), after.splitlines(True), fromfile="a/value.txt", tofile="b/value.txt", n=3))
        path.write_bytes(after.encode())
        event = self.store.register(self.op, str(self.cwd), self.payload, "turn-one", raw, [])
        self.assertTrue(event["is_reversible"])
        path.write_bytes(after.replace("nine\n", "later-nine\n").encode())
        self.store.apply(self.op, str(self.cwd), self.payload, event, "undo", "applied", "undo")
        self.assertEqual(path.read_bytes(), before.replace("nine\n", "later-nine\n").encode())
        self.store.apply(self.op, str(self.cwd), self.payload, event, "reapply", "undone", "redo")
        self.assertEqual(path.read_bytes(), after.replace("nine\n", "later-nine\n").encode())

    @unittest.skipUnless(os.name == "posix" and shutil.which("git"), "requires POSIX operator file boundary")
    def test_multifile_publish_failure_rolls_back_and_retry_succeeds(self):
        raw = PATCH + PATCH.replace("value.txt", "second.txt")
        for name in ("value.txt", "second.txt"):
            (self.cwd / name).write_bytes(b"after\n")
        event = self.store.register(self.op, str(self.cwd), self.payload, "turn-one", raw, [])
        real_write = self.store._write
        calls = []
        def fail_second(root, path, value, op):
            calls.append(path)
            if len(calls) == 2:
                raise OSError("injected disk failure")
            real_write(root, path, value, op)
        with patch.object(self.store, "_write", side_effect=fail_second):
            with self.assertRaises(OSError):
                self.store.apply(self.op, str(self.cwd), self.payload, event, "undo", "applied", "undo")
        for name in ("value.txt", "second.txt"):
            self.assertEqual((self.cwd / name).read_bytes(), b"after\n")
        self.store.apply(self.op, str(self.cwd), self.payload, event, "undo", "applied", "undo")
        for name in ("value.txt", "second.txt"):
            self.assertEqual((self.cwd / name).read_bytes(), b"before\n")

    @unittest.skipUnless(os.name == "posix" and shutil.which("git"), "requires POSIX operator file boundary")
    def test_pending_mixed_images_recover_above_normal_aggregate_limit(self):
        import difflib
        from awb_node.team import turn_patches as module
        old = {"value.txt": "before\n" + "x" * 80 + "\n", "second.txt": "small\n"}
        new = {"value.txt": "after\n", "second.txt": "large\n" + "y" * 80 + "\n"}
        raw = "".join("diff --git a/" + name + " b/" + name + "\n" + "".join(difflib.unified_diff(
            old[name].splitlines(True), new[name].splitlines(True), fromfile="a/" + name, tofile="b/" + name)) for name in old)
        for name, text in new.items():
            (self.cwd / name).write_bytes(text.encode())
        event = self.store.register(self.op, str(self.cwd), self.payload, "turn-one", raw, [])
        self.assertTrue(event["is_reversible"])
        original = self.store._write
        calls = []
        def crash_after_first(root, path, value, op):
            original(root, path, value, op)
            calls.append(path)
            if len(calls) == 1:
                raise KeyboardInterrupt("simulated process death after publication")
        with patch.object(self.store, "_write", side_effect=crash_after_first):
            with self.assertRaises(KeyboardInterrupt):
                self.store.apply(self.op, str(self.cwd), self.payload, event, "undo", "applied", "undo")
        # Mixed files are ~175 bytes while each complete side fits in 100 bytes.
        with patch.object(module, "MAX_IMAGE_BYTES", 100):
            self.store.apply(self.op, str(self.cwd), self.payload, event, "undo", "applied", "undo")
        for name in old:
            self.assertEqual((self.cwd / name).read_bytes(), old[name].encode())

    @unittest.skipUnless(os.name == "posix" and shutil.which("git"), "requires POSIX operator file boundary")
    def test_links_are_rejected_and_foreign_chat_cannot_apply(self):
        path = self.cwd / "value.txt"
        path.write_bytes(b"after\n")
        event = self.store.register(self.op, str(self.cwd), self.payload, "turn-one", PATCH, [])
        with self.assertRaises(TurnPatchError):
            self.store.apply(self.op, str(self.cwd), {**self.payload, "chat_id": "other"}, event, "undo", "applied", "forged")
        secret = self.base / "secret"
        secret.write_bytes(b"after\n")
        path.unlink()
        path.symlink_to(secret)
        with self.assertRaises((TurnPatchError, OSError)):
            self.store.apply(self.op, str(self.cwd), self.payload, event, "undo", "applied", "linked")
        self.assertEqual(secret.read_bytes(), b"after\n")


if __name__ == "__main__":
    unittest.main()
