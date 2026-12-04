"""D-1965 real POSIX regressions for publication failure and early capture budgets."""
from __future__ import annotations

import difflib
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

with patch.object(os, "O_DIRECTORY", getattr(os, "O_DIRECTORY", 0), create=True), \
        patch.object(os, "O_NOFOLLOW", getattr(os, "O_NOFOLLOW", 0), create=True):
    from awb_node.team import turn_patches as module
    from awb_node.team.turn_patches import TurnPatchStore


@unittest.skipUnless(os.name == "posix" and shutil.which("git"), "requires real POSIX ownership, no-follow and fsync")
class TurnPatchRecoveryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name)
        self.cwd = self.base / "operator" / "workspaces" / "chat"
        self.cwd.mkdir(parents=True)
        self.op = SimpleNamespace(name="employee", personal_root=str(self.base / "operator"),
                                  unix_uid=os.getuid(), unix_gid=os.getgid())
        self.payload = {"chat_id": "chat", "run_id": "run", "employee": {"user_id": "employee"}}
        self.store = TurnPatchStore(self.base / "node")

    def test_fsync_failure_after_replace_restores_all_published_files(self):
        raw = "diff --git a/value.txt b/value.txt\n--- a/value.txt\n+++ b/value.txt\n@@ -1 +1 @@\n-old\n+new\n"
        path = self.cwd / "value.txt"
        path.write_bytes(b"new\n")
        event = self.store.register(self.op, str(self.cwd), self.payload, "turn", raw, [])
        self.assertTrue(event["is_reversible"])
        actual_replace = module.os.replace
        actual_fsync = module.os.fsync
        published = [False]
        injected = [False]
        def replace(*args, **kwargs):
            result = actual_replace(*args, **kwargs)
            # Only fail after the private staging image has reached the real workspace.
            if kwargs.get("dst_dir_fd") is not None and args[1] == "value.txt":
                published[0] = True
            return result
        def fsync(fd):
            if published[0] and not injected[0]:
                injected[0] = True
                raise OSError("post-publication fsync failure")
            return actual_fsync(fd)
        with patch.object(module.os, "replace", side_effect=replace), patch.object(module.os, "fsync", side_effect=fsync):
            with self.assertRaisesRegex(OSError, "post-publication"):
                self.store.apply(self.op, str(self.cwd), self.payload, event, "undo", "applied", "undo")
        self.assertTrue(injected[0])
        self.assertEqual(path.read_bytes(), b"new\n")
        self.assertEqual(path.stat().st_uid, self.op.unix_uid)
        record = self.store.load(event["record_id"], event["digest"])
        self.assertEqual(record["workspace_state"], "applied")
        self.assertIsNone(record["pending"])
        reopened = TurnPatchStore(self.base / "node")
        reopened.apply(self.op, str(self.cwd), self.payload, event, "undo", "applied", "undo")
        self.assertEqual(path.read_bytes(), b"old\n")

    @unittest.skipUnless(hasattr(os, "geteuid") and os.geteuid() == 0, "requires root for a real operator identity")
    def test_root_publication_is_readable_and_writable_by_real_operator(self):
        import pwd
        import stat
        import subprocess
        import sys
        account = pwd.getpwnam("nobody")
        uid, gid = account.pw_uid, account.pw_gid
        self.base.chmod(0o755)
        for path in (self.base / "operator", self.base / "operator" / "workspaces", self.cwd):
            os.chown(path, uid, gid)
            path.chmod(0o700)
        self.op.unix_uid, self.op.unix_gid = uid, gid
        raw = "diff --git a/nested/value.txt b/nested/value.txt\nnew file mode 100644\n--- /dev/null\n+++ b/nested/value.txt\n@@ -0,0 +1 @@\n+new\n"
        directory = self.cwd / "nested"
        directory.mkdir(mode=0o700)
        os.chown(directory, uid, gid)
        path = directory / "value.txt"
        path.write_bytes(b"new\n")
        os.chown(path, uid, gid)
        path.chmod(0o644)
        event = self.store.register(self.op, str(self.cwd), self.payload, "turn", raw, [])
        self.assertTrue(event["is_reversible"])
        self.store.apply(self.op, str(self.cwd), self.payload, event, "undo", "applied", "undo")
        self.assertFalse(path.exists())
        directory.rmdir()  # Reapply must also recreate a correctly owned parent.
        self.store.apply(self.op, str(self.cwd), self.payload, event, "reapply", "undone", "redo")
        self.assertEqual((path.stat().st_uid, path.stat().st_gid, stat.S_IMODE(path.stat().st_mode)), (uid, gid, 0o644))
        self.assertEqual((directory.stat().st_uid, directory.stat().st_gid, stat.S_IMODE(directory.stat().st_mode)), (uid, gid, 0o700))
        code = "import pathlib,sys; p=pathlib.Path(sys.argv[1]); assert p.read_bytes()==b'new\\n'; p.write_bytes(b'operator-write\\n'); assert p.read_bytes()==b'operator-write\\n'"
        def become_operator():
            os.setgroups([])
            os.setgid(gid)
            os.setuid(uid)
        result = subprocess.run([sys.executable, "-I", "-c", code, str(path)], cwd="/", capture_output=True,
                                preexec_fn=become_operator, timeout=15)
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        self.assertEqual(path.read_bytes(), b"operator-write\n")

    def test_runner_trusted_command_applies_real_patch_and_replays_durable_ack(self):
        from awb_node.team.runner import TeamRunner
        runner = TeamRunner(resources=lambda: None, settings=SimpleNamespace(data_dir=self.base / "runner-node"),
                            store=None, ccmgr=None, codex=None, credential="")
        runner.operator_for = lambda payload: self.op
        prepared = []
        def prepare(op, payload, **_):
            prepared.append(payload["workspace"]["workspace"])
            return {"cwd": str(self.cwd), "workspace": "chat"}
        runner.prepare_workspace = prepare
        raw = "diff --git a/value.txt b/value.txt\n--- a/value.txt\n+++ b/value.txt\n@@ -1 +1 @@\n-old\n+new\n"
        path = self.cwd / "value.txt"
        path.write_bytes(b"new\n")
        payload = {**self.payload, "engine": "claude", "generation": "generation", "chat_revision": 1,
                   "workspace": {"type": "scratch", "workspace": "chat"}}
        identity = runner.patch_store.register(self.op, str(self.cwd), payload, "turn", raw, [])
        command = {"command_id": "undo-command", "run_id": "run", "chat_id": "chat", "generation": "generation",
                   "revision": 1, "command": {"type": "turn_change", "run": payload, "record": identity,
                                               "action": "undo", "expected_state": "applied"}}
        with patch.object(runner.cp, "post", return_value={"allowed": True}) as permission:
            runner._chat_command(command)
        self.assertEqual(permission.call_count, 2)
        for request in permission.call_args_list:
            self.assertEqual(request.args, ("/node/v1/chat-commands/undo-command/permission", {}))
        ack = runner._command_results["undo-command"]
        self.assertEqual(ack["status"], "completed", ack)
        self.assertEqual(ack["result"]["workspace_state"], "undone")
        self.assertEqual(path.read_bytes(), b"old\n")
        reopened = TeamRunner(resources=lambda: None, settings=SimpleNamespace(data_dir=self.base / "runner-node"),
                              store=None, ccmgr=None, codex=None, credential="")
        self.assertEqual(reopened._command_results["undo-command"], ack)
        self.assertEqual(prepared, ["chat"])

    def test_aggregate_budget_rejects_before_reading_the_next_large_file(self):
        # Tiny patch, large unchanged tails: names/hunks alone cannot bound capture IO.
        old = "before\n" + "unchanged\n" * 30
        new = "after\n" + "unchanged\n" * 30
        names = ["first.txt", "second.txt", "third.txt"]
        raw = "".join("diff --git a/" + name + " b/" + name + "\n" + "".join(difflib.unified_diff(
            old.splitlines(True), new.splitlines(True), fromfile="a/" + name, tofile="b/" + name, n=1)) for name in names)
        for name in names:
            (self.cwd / name).write_bytes(new.encode())
        actual_fdopen = module.os.fdopen
        opened_for_content = []
        def fdopen(fd, *args, **kwargs):
            # Real Linux descriptor target: record content reads, not fstat/path checks.
            target = os.readlink("/proc/self/fd/" + str(fd))
            if target.startswith(str(self.cwd) + "/"):
                opened_for_content.append(Path(target).name)
            return actual_fdopen(fd, *args, **kwargs)
        # The second file may be opened/fstat'ed, but must never be read into memory.
        class Reader:
            def __init__(self, stream, name):
                self.stream, self.name = stream, name
            def __enter__(self):
                self.stream.__enter__()
                return self
            def __exit__(self, *args):
                return self.stream.__exit__(*args)
            def fileno(self):
                return self.stream.fileno()
            def read(self, *args):
                read_names.append(self.name)
                return self.stream.read(*args)
        read_names = []
        def tracked(fd, *args, **kwargs):
            target = os.readlink("/proc/self/fd/" + str(fd))
            stream = fdopen(fd, *args, **kwargs)
            if target.startswith(str(self.cwd) + "/"):
                return Reader(stream, Path(target).name)
            return stream
        with patch.object(module, "MAX_IMAGE_BYTES", len(new.encode()) + 1), \
                patch.object(module.os, "fdopen", side_effect=tracked):
            event = self.store.register(self.op, str(self.cwd), self.payload, "turn", raw, [])
        self.assertFalse(event["is_reversible"])
        self.assertEqual(read_names, ["first.txt"])
        self.assertNotIn("third.txt", opened_for_content)
        record = self.store.load(event["record_id"], event["digest"])
        self.assertEqual(record["immutable"]["before"], {})
        self.assertEqual(record["immutable"]["after"], {})


if __name__ == "__main__":
    unittest.main()
