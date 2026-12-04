"""Fork export contracts; Windows covers real git, not POSIX isolation.

Run directly with unittest to avoid the shared pytest/MySQL fixtures. The import
shim only supplies absent POSIX constants while loading the existing node
modules; no production POSIX copy/write boundary is simulated as a real OS test.
"""
from __future__ import annotations

import os
import subprocess
import tempfile
import unittest
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

# Existing awb_common.ownership defines POSIX-only flags at import time.
with patch.object(os, "O_DIRECTORY", getattr(os, "O_DIRECTORY", 0), create=True), \
        patch.object(os, "O_NOFOLLOW", getattr(os, "O_NOFOLLOW", 0), create=True):
    from awb_node.git import savepoints
    from awb_node.team import fork_workspace as fork


def git(root: Path, *args: str) -> bytes:
    return subprocess.run(["git", *args], cwd=root, capture_output=True, check=True).stdout


def _test_operator(personal_root: Path) -> SimpleNamespace:
    if os.name == "posix":
        import pwd

        account = pwd.getpwuid(os.geteuid())
        return SimpleNamespace(personal_root=str(personal_root), name=account.pw_name,
                               unix_user=account.pw_name, unix_uid=account.pw_uid,
                               unix_gid=os.getegid(), home_dir=account.pw_dir)
    return SimpleNamespace(personal_root=str(personal_root), name="windows-test",
                           unix_user=None, unix_uid=None, unix_gid=None, home_dir=None)


class SnapshotExportTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.personal = Path(self.temp.name) / "operator"
        self.source = self.personal / "workspaces" / "team-chat-source"
        self.source.mkdir(parents=True)
        self.op = _test_operator(self.personal)
        git(self.source, "init", "-q")
        git(self.source, "config", "user.email", "test@example.invalid")
        git(self.source, "config", "user.name", "Test")
        (self.source / "hello.txt").write_bytes(b"selected\n")
        git(self.source, "add", "hello.txt")
        git(self.source, "commit", "-qm", "seed")
        chown_compat = (patch.object(os, "chown", lambda *a, **k: None, create=True)
                        if os.name == "nt" else nullcontext())
        with chown_compat:
            self.snapshot = savepoints.capture(self.source, self.op, session_id="team-chat-source",
                                               kind="turn-start", anchor="run-selected")
        self.payload = {"chat_id": "source", "workspace": {"type": "scratch", "workspace": "team-chat-source"}}
        self.command = {"type": "fork", "target_chat_id": "target-123456789012", "anchor": {
            "run_id": "run-selected", "file_snapshot": {"session_id": "team-chat-source",
            "run_id": "run-selected", "commit": self.snapshot["commit"]}}}

    def test_registered_snapshot_reads_selected_blobs_without_touching_source(self):
        (self.source / "hello.txt").write_bytes(b"current\n")
        (self.source / "later.txt").write_bytes(b"later\n")
        git(self.source, "add", "later.txt")
        head = git(self.source, "rev-parse", "HEAD")
        index = (self.source / ".git" / "index").read_bytes()
        refs = git(self.source, "show-ref")
        entries = fork._registered_snapshot(self.source, self.op, self.payload, self.command)
        self.assertEqual([row[0] for row in entries], [("hello.txt",)])
        content = savepoints._run_ok(self.source, ["cat-file", "blob", entries[0][1]], op=self.op)
        self.assertEqual(content, b"selected\n")
        self.assertEqual((self.source / "hello.txt").read_bytes(), b"current\n")
        self.assertEqual((self.source / ".git" / "index").read_bytes(), index)
        self.assertEqual(git(self.source, "rev-parse", "HEAD"), head)
        self.assertEqual(git(self.source, "show-ref"), refs)

    def test_rejects_wrong_chat_run_or_unregistered_commit(self):
        for changes in ({"session_id": "team-chat-other"}, {"run_id": "other-run"},
                        {"commit": git(self.source, "rev-parse", "HEAD").decode().strip()}):
            snapshot = {**self.command["anchor"]["file_snapshot"], **changes}
            command = {**self.command, "anchor": {**self.command["anchor"], "file_snapshot": snapshot}}
            with self.subTest(changes=changes), self.assertRaises(fork.ForkWorkspaceError) as raised:
                fork._registered_snapshot(self.source, self.op, self.payload, command)
            self.assertEqual(raised.exception.code, "invalid_anchor")

    def test_export_only_writes_selected_blob_using_operator_git(self):
        entries = fork._registered_snapshot(self.source, self.op, self.payload, self.command)
        with patch.object(fork, "os", SimpleNamespace(dup=lambda fd: 51, close=lambda fd: None)), \
                patch.object(fork, "_write_file") as write, \
                patch.object(savepoints, "_run_ok", wraps=savepoints._run_ok) as run:
            fork._export_snapshot(self.source, self.op, 50, entries, 101, 102)
        self.assertEqual(write.call_args.args, (51, "hello.txt", (b"selected\n",), 0o644, 101, 102))
        self.assertEqual(run.call_args.kwargs["op"], self.op)
        self.assertEqual(run.call_args.args[1][0:2], ["cat-file", "blob"])


    def test_inherit_real_objects_restores_multiple_turns_without_source_credentials(self):
        target = self.source.parent / "fork-target"
        target.mkdir()
        snapshots = []
        for index in range(1, 4):
            (self.source / "hello.txt").write_text(f"turn {index}\n", encoding="utf-8")
            (self.source / ".codex").mkdir(exist_ok=True)
            (self.source / ".codex" / "auth.json").write_text('credential-secret', encoding="utf-8")
            captured = savepoints.capture(self.source, self.op, session_id="team-chat-source",
                kind="after-edit", anchor=f"native-turn:t{index}:after")
            snapshots.append({"session_id": "team-chat-source", "run_id": "run-selected",
                              "commit": captured["commit"], "anchor_id": f"native-turn:t{index}:after"})
        secret_oid = git(self.source, "hash-object", ".codex/auth.json").decode().strip()
        mappings = fork.inherit_snapshots(self.source, target, self.op, self.payload,
                                          {**self.command, "history_snapshots": snapshots})
        self.assertEqual(len(mappings), 3)
        git(target, "config", "user.name", "Target")
        git(target, "config", "user.email", "target@example.invalid")
        self.assertNotEqual(subprocess.run(["git", "-C", str(target), "cat-file", "-e", secret_oid],
                                          capture_output=True).returncode, 0)
        for index, mapping in enumerate(mappings, 1):
            snapshot = mapping["target"]
            self.assertEqual(snapshot["session_id"], "team-chat-" + self.command["target_chat_id"])
            rows = savepoints.list_savepoints(target, self.op, snapshot["session_id"])
            self.assertTrue(any(r["commit"] == snapshot["commit"] and r["anchor"] == snapshot["anchor_id"] for r in rows))
            savepoints.restore_paths(target, self.op, session_id=snapshot["session_id"], target_commit=snapshot["commit"])
            self.assertEqual((target / "hello.txt").read_text(encoding="utf-8"), f"turn {index}\n")
            self.assertFalse((target / ".codex").exists())
        self.assertEqual((self.source / "hello.txt").read_text(encoding="utf-8"), "turn 3\n")

    def test_inherit_same_repo_registers_target_namespace_without_touching_files(self):
        source_snapshot = self.command["anchor"]["file_snapshot"]
        mappings = fork.inherit_snapshots(self.source, self.source, self.op, self.payload,
                                          {**self.command, "history_snapshots": [source_snapshot]})
        target = mappings[0]["target"]
        self.assertNotEqual(target["commit"], source_snapshot["commit"])
        rows = savepoints.list_savepoints(self.source, self.op, target["session_id"])
        self.assertEqual(rows[0]["commit"], target["commit"])
        self.assertEqual(git(self.source, "rev-parse", target["commit"] + "^{tree}"),
                         git(self.source, "rev-parse", source_snapshot["commit"] + "^{tree}"))
        self.assertEqual((self.source / "hello.txt").read_bytes(), b"selected\n")

    def test_inherit_rejects_other_chat_before_importing_objects(self):
        target = self.source.parent / "refused-target"
        target.mkdir()
        snapshot = {**self.command["anchor"]["file_snapshot"], "session_id": "team-chat-foreign"}
        with self.assertRaises(fork.ForkWorkspaceError):
            fork.inherit_snapshots(self.source, target, self.op, self.payload,
                                   {**self.command, "history_snapshots": [snapshot]})
        self.assertFalse((target / ".git").exists())

    def test_history_import_preserves_exact_safe_versions_across_engines_and_resources(self):
        secret = "secret-source-token"
        secret_path = self.source / ".env"
        secret_path.write_text(secret, encoding="utf-8")
        snapshots = [self.command["anchor"]["file_snapshot"]]
        (self.source / "hello.txt").write_bytes(b"second snapshot\n")
        newer = savepoints.capture(self.source, self.op, session_id="team-chat-source",
                                  kind="after-edit", anchor="native-turn:second:after")
        snapshots.append({"session_id": "team-chat-source", "run_id": "run-selected",
                          "anchor_id": "native-turn:second:after", "commit": newer["commit"]})
        head = git(self.source, "rev-parse", "HEAD")
        refs = git(self.source, "show-ref")
        index = (self.source / ".git" / "index").read_bytes()
        secret_oid = git(self.source, "hash-object", ".env").decode().strip()
        for engine in ("claude-code", "codex"):
            for resource in ("git", "shared", "ssh", "scratch"):
                with self.subTest(engine=engine, resource=resource):
                    target = self.source.parent / f"history-{engine}-{resource}"
                    target.mkdir()
                    result = fork.inherit_snapshots(self.source, target, self.op,
                        {**self.payload, "engine": engine, "workspace": {"type": resource}},
                        {**self.command, "history_snapshots": snapshots})
                    for mapping, expected in zip(result, (b"selected\n", b"second snapshot\n"), strict=True):
                        registered = mapping["target"]
                        self.assertEqual(registered["session_id"], "team-chat-" + self.command["target_chat_id"])
                        self.assertEqual(git(target, "show", registered["commit"] + ":hello.txt"), expected)
                        self.assertEqual(git(target, "ls-tree", "--name-only", registered["commit"]), b"hello.txt\n")
                    self.assertNotEqual(subprocess.run(["git", "-C", str(target), "cat-file", "-e", secret_oid],
                                                       capture_output=True).returncode, 0)
                    self.assertEqual(git(target, "for-each-ref", "--format=%(refname)").decode().strip(),
                                     savepoints.REF_NAMESPACE + result[0]["target"]["session_id"])
                    self.assertEqual(git(self.source, "rev-parse", "HEAD"), head)
                    self.assertEqual(git(self.source, "show-ref"), refs)
                    self.assertEqual((self.source / ".git" / "index").read_bytes(), index)
                    self.assertEqual((self.source / "hello.txt").read_bytes(), b"second snapshot\n")

    def test_snapshot_budget_rejects_before_loading_blob(self):
        entries = [(("huge.bin",), "a" * 40, 0o644)]
        with patch.object(savepoints, "_run_ok", return_value=str(fork._MAX_FILE_BYTES + 1).encode()) as run:
            with self.assertRaises(fork.ForkWorkspaceError) as raised:
                fork._export_snapshot(self.source, self.op, 50, entries, 101, 102)
        self.assertEqual(raised.exception.code, "fork_workspace_too_large")
        self.assertEqual(run.call_count, 1)
        self.assertEqual(run.call_args.args[1][0:2], ["cat-file", "-s"])


class TreeSafetyTests(unittest.TestCase):
    def test_size_budgets_reject_growth_and_total_overflow(self):
        budget = fork._Budget()
        budget.consume(3, 3)
        with patch.object(fork, "_MAX_FILE_BYTES", 4), patch.object(fork, "_MAX_TOTAL_BYTES", 5):
            with self.assertRaises(fork.ForkWorkspaceError):
                budget.consume(1, 5)
            with self.assertRaises(fork.ForkWorkspaceError):
                budget.check_file(3)
            budget.check_file(2)

    def test_rejects_traversal_symlinks_gitlinks_and_ambiguous_names(self):
        oid = "a" * 40
        for entry in (f"100644 blob {oid}\t../escape", f"100644 blob {oid}\t/absolute",
                      f"100644 blob {oid}\ta\\b", f"100644 blob {oid}\tC:/escape",
                      f"120000 blob {oid}\tlink", f"160000 commit {oid}\tsubmodule",
                      f"100644 blob {oid}\tA\0" + f"100644 blob {oid}\ta"):
            with self.subTest(entry=entry), self.assertRaises(fork.ForkWorkspaceError):
                fork._snapshot_entries(entry.encode() + b"\0")

    def test_filters_credentials_and_operator_state(self):
        oid = "a" * 40
        names = ["ok.txt", ".git/config", ".ssh/id_rsa", "state/session", ".env",
                 "src/.env.production", ".codex/auth.json", "secret.pem", ".npmrc"]
        raw = b"".join(f"100644 blob {oid}\t{name}\0".encode() for name in names)
        self.assertEqual(fork._snapshot_entries(raw), [(("ok.txt",), oid, 0o644)])

    def test_all_resources_require_operator_identity_before_preparing_target(self):
        for kind in ("scratch", "git", "shared", "ssh"):
            with self.subTest(kind=kind), \
                    patch.object(fork, "_identity", side_effect=fork.ForkWorkspaceError("identity required")):
                with self.assertRaisesRegex(fork.ForkWorkspaceError, "identity required"):
                    fork.prepare_fork_workspace(op=None, payload={"chat_id": "source", "workspace": {"type": kind}},
                        command={"target_chat_id": "target"}, source_prepared={"cwd": "source"},
                        prepare_workspace=lambda *a: self.fail("must validate identity before preparing"))

    def test_windows_requires_real_posix_identity_for_filesystem_boundary(self):
        if os.name != "nt":
            self.skipTest("Windows capability refusal")
        with self.assertRaisesRegex(fork.ForkWorkspaceError, "POSIX"):
            fork._identity(SimpleNamespace(unix_uid=1001, unix_gid=1001))


@unittest.skipUnless(os.name == "posix", "real fd/UID/GID boundary requires POSIX; Windows is not proof")
class PosixForkTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.personal = Path(self.temp.name)
        self.root = self.personal / "workspaces"
        self.source = self.root / "team-chat-source"
        self.source.mkdir(parents=True)
        self.op = _test_operator(self.personal)
        self.payload = {"chat_id": "source", "run_id": "run-source", "workspace": {
            "type": "scratch", "workspace": self.source.name}}
        self.command = {"type": "fork", "target_chat_id": "tchat_123456789012", "anchor": {"run_id": "run-source"}}
        self.prepared = {"cwd": str(self.source), "workspace": object()}
        self.calls = []

    def prepare(self, op, payload):
        self.calls.append(payload)
        path = self.root / payload["workspace"]["workspace"]
        path.mkdir(exist_ok=True)
        prepared = {"cwd": str(path), "workspace": SimpleNamespace(path=str(path))}
        if payload["workspace"]["type"] == "ssh":
            prepared["ssh"] = payload["workspace"]["ssh"]
        return prepared

    def perform(self):
        return fork.prepare_fork_workspace(op=self.op, payload=self.payload, command=self.command,
            source_prepared=self.prepared, prepare_workspace=self.prepare)

    def test_current_copy_is_independent_and_targets_followup_workspace(self):
        (self.source / "src").mkdir()
        (self.source / "src" / "main.py").write_bytes(b"original")
        (self.source / ".env").write_bytes(b"secret")
        result = self.perform()
        target = self.root / "team-chat-123456789012"
        self.assertEqual(result["cwd"], str(target))
        self.assertEqual(result["file_state"], "current")
        self.assertEqual(self.calls[0]["chat_id"], self.command["target_chat_id"])
        self.assertEqual(self.calls[0]["workspace"]["workspace"], target.name)
        self.assertEqual(self.payload["chat_id"], "source")
        self.assertFalse((target / ".env").exists())
        (target / "src" / "main.py").write_bytes(b"fork")
        self.assertEqual((self.source / "src" / "main.py").read_bytes(), b"original")
        self.assertEqual((target / "src" / "main.py").stat().st_uid, os.getuid())

    def test_second_fork_uses_real_preparer_and_keeps_native_source_context(self):
        import copy
        from awb_node.team.runner import TeamRunner

        for engine in ("claude-code", "codex"):
            for kind in ("scratch", "ssh"):
                with self.subTest(engine=engine, kind=kind):
                    source_name = f"first-fork-{engine}-{kind}"
                    source = self.root / source_name
                    source.mkdir()
                    (source / "hello.txt").write_bytes(b"first fork content")
                    source_spec = {"type": kind, "workspace": source_name}
                    if kind == "ssh":
                        source_spec["ssh"] = {"host_id": "server-1", "remote_path": "/external/source"}
                    resume = {"session_id": "native-source-session", "engine": engine,
                              "resume_anchor": {"workspace_spec": source_spec, "run_id": "source-run",
                                                "turn_id": "native-source-turn"}}
                    payload = {"chat_id": "source", "run_id": "fork-run", "engine": engine,
                               "workspace": source_spec, "resume": resume}
                    original = copy.deepcopy(payload)
                    command = {"target_chat_id": f"next-{engine}-{kind}", "anchor": {"run_id": "source-run"}}
                    prepared_payloads = []

                    def workspace(op, name):
                        target = self.root / name
                        target.mkdir(exist_ok=True)
                        return SimpleNamespace(path=str(target))

                    # Exercise the production routing precedence, mocking only
                    # skill provisioning and workspace registration side effects.
                    runner = object.__new__(TeamRunner)
                    with patch.object(runner, "materialize_skills"), \
                            patch.object(runner, "apply_disabled_skills"), \
                            patch.object(runner, "_workspace", side_effect=workspace) as get_workspace:
                        def prepare(op, target_payload):
                            prepared_payloads.append(target_payload)
                            return runner.prepare_workspace(op, target_payload)

                        result = fork.prepare_fork_workspace(op=self.op, payload=payload, command=command,
                            source_prepared={"cwd": str(source)}, prepare_workspace=prepare)
                    expected = self.root / ("team-chat-" + command["target_chat_id"][-12:])
                    self.assertEqual(Path(result["cwd"]), expected)
                    get_workspace.assert_called_once_with(self.op, expected.name)
                    self.assertEqual((expected / "hello.txt").read_bytes(), b"first fork content")
                    self.assertEqual(result.get("ssh"), source_spec.get("ssh"))
                    prepared_resume = prepared_payloads[0]["resume"]
                    self.assertEqual(prepared_resume["session_id"], "native-source-session")
                    self.assertEqual(prepared_resume["engine"], engine)
                    self.assertEqual(prepared_resume["resume_anchor"]["turn_id"], "native-source-turn")
                    self.assertEqual(prepared_resume["resume_anchor"]["run_id"], "source-run")
                    self.assertEqual(prepared_resume["resume_anchor"]["workspace_spec"], result["workspace_spec"])
                    self.assertEqual(payload, original)
                    (expected / "hello.txt").write_bytes(b"second fork change")
                    self.assertEqual((source / "hello.txt").read_bytes(), b"first fork content")

    def test_existing_user_data_is_never_deleted(self):
        target = self.root / "team-chat-123456789012"
        target.mkdir()
        (target / "precious.txt").write_bytes(b"keep")
        with self.assertRaisesRegex(fork.ForkWorkspaceError, "not empty"):
            self.perform()
        self.assertEqual((target / "precious.txt").read_bytes(), b"keep")
        self.assertEqual(self.calls, [])

    def test_links_and_special_files_are_refused(self):
        (self.source / "link").symlink_to(self.personal / "outside")
        with self.assertRaises(fork.ForkWorkspaceError):
            self.perform()

    def test_hardlinks_are_refused(self):
        outside = self.personal / "outside"
        outside.write_bytes(b"private")
        os.link(outside, self.source / "hardlink")
        with self.assertRaises(fork.ForkWorkspaceError):
            self.perform()
        self.assertEqual(outside.read_bytes(), b"private")

    def test_snapshot_export_contains_selected_history_and_no_source_git(self):
        git(self.source, "init", "-q")
        (self.source / "x.txt").write_bytes(b"selected")
        snapshot = savepoints.capture(self.source, self.op, session_id="team-chat-source",
                                       kind="turn-start", anchor="run-source")
        self.command["anchor"]["file_snapshot"] = {"session_id": "team-chat-source",
            "run_id": "run-source", "commit": snapshot["commit"]}
        (self.source / "x.txt").write_bytes(b"current")
        result = self.perform()
        target = Path(result["cwd"])
        self.assertEqual(result["file_state"], "snapshot")
        self.assertEqual((target / "x.txt").read_bytes(), b"selected")
        self.assertFalse((target / ".git").exists())
        self.assertEqual((self.source / "x.txt").read_bytes(), b"current")

    def test_resource_and_engine_matrix_exports_independent_current_or_exact_snapshot(self):
        for engine in ("claude-code", "codex"):
            for kind in ("scratch", "git", "shared", "ssh"):
                for is_git in (False, True):
                    with self.subTest(engine=engine, kind=kind, is_git=is_git):
                        label = f"{engine}-{kind}-{int(is_git)}"
                        # Git repos/worktrees may be nested below the assigned workspace.
                        source = self.root / label / "repo" if kind == "git" else self.root / label
                        source.mkdir(parents=True)
                        (source / "hello.txt").write_bytes(b"selected")
                        (source / ".env").write_bytes(b"secret")
                        ssh = {"host_id": "server-1", "remote_path": "/external/do-not-write"}
                        self.payload = {"chat_id": "source", "engine": engine, "run_id": "run-source",
                                        "workspace": {"type": kind, "workspace": label}}
                        if kind == "ssh":
                            self.payload["workspace"]["ssh"] = ssh
                        self.prepared = {"cwd": str(source), "workspace": SimpleNamespace(path=str(source))}
                        if kind == "ssh":
                            self.prepared["ssh"] = ssh
                        self.command = {"target_chat_id": label, "anchor": {"run_id": "run-source"}}
                        head = index = refs = None
                        if is_git:
                            git(source, "init", "-q")
                            captured = savepoints.capture(source, self.op, session_id="team-chat-source",
                                                          kind="turn-start", anchor="run-source")
                            self.command["anchor"]["file_snapshot"] = {"session_id": "team-chat-source",
                                "run_id": "run-source", "commit": captured["commit"]}
                            (source / "hello.txt").write_bytes(b"current")
                            (source / "later.txt").write_bytes(b"later")
                            git(source, "add", "later.txt")
                            head = git(source, "symbolic-ref", "HEAD")
                            index = (source / ".git" / "index").read_bytes()
                            refs = git(source, "show-ref")
                        result = self.perform()
                        target = Path(result["cwd"])
                        self.assertNotEqual(target, source)
                        self.assertEqual(result["workspace"].path, str(target))
                        self.assertEqual(result["workspace_spec"], self.calls[-1]["workspace"])
                        self.assertEqual(result["workspace_spec"]["type"], "ssh" if kind == "ssh" else "scratch")
                        self.assertEqual(result["file_state"], "snapshot" if is_git else "current")
                        self.assertEqual((target / "hello.txt").read_bytes(), b"selected")
                        self.assertFalse((target / ".env").exists())
                        self.assertFalse((target / ".git").exists())
                        self.assertFalse((target / "later.txt").exists())
                        self.assertEqual(result.get("ssh"), ssh if kind == "ssh" else None)
                        (target / "hello.txt").write_bytes(b"fork change")
                        self.assertEqual((source / "hello.txt").read_bytes(), b"current" if is_git else b"selected")
                        if is_git:
                            self.assertEqual(git(source, "symbolic-ref", "HEAD"), head)
                            self.assertEqual((source / ".git" / "index").read_bytes(), index)
                            self.assertEqual(git(source, "show-ref"), refs)
                        info = (target / "hello.txt").stat()
                        self.assertEqual((info.st_uid, info.st_gid), (self.op.unix_uid, self.op.unix_gid))
                        self.assertEqual(info.st_mode & 0o777, 0o644)

    def test_git_source_without_selected_snapshot_fails_before_preparing(self):
        git(self.source, "init", "-q")
        with self.assertRaisesRegex(fork.ForkWorkspaceError, "no selected file snapshot"):
            self.perform()
        self.assertEqual(self.calls, [])

    def test_source_outside_workspace_or_through_symlink_is_refused(self):
        outside = self.personal / "outside"
        outside.mkdir()
        (outside / "private.txt").write_bytes(b"private")
        for source in (outside, self.root / "linked"):
            if source.parent == self.root:
                source.symlink_to(outside, target_is_directory=True)
            self.prepared["cwd"] = str(source)
            with self.subTest(source=source), self.assertRaises(fork.ForkWorkspaceError):
                self.perform()
        self.assertEqual(self.calls, [])
        self.assertEqual((outside / "private.txt").read_bytes(), b"private")

    @unittest.skipUnless(hasattr(os, "geteuid") and os.geteuid() == 0, "requires root to verify operator access")
    def test_root_export_is_readable_and_writable_as_operator(self):
        import pwd

        account = pwd.getpwnam("nobody")
        uid, gid = account.pw_uid, account.pw_gid
        self.op = SimpleNamespace(personal_root=str(self.personal), name=account.pw_name,
                                  unix_user=account.pw_name, unix_uid=uid, unix_gid=gid,
                                  home_dir=str(self.personal / "home"))
        for directory in (self.personal, self.root, self.source):
            os.chown(directory, uid, gid)
            directory.chmod(0o700)
        (self.source / "data.txt").write_bytes(b"operator data")
        os.chown(self.source / "data.txt", uid, gid)

        def prepare(op, payload):
            prepared = self.prepare(op, payload)
            os.chown(prepared["cwd"], uid, gid)
            return prepared

        result = fork.prepare_fork_workspace(op=self.op, payload=self.payload, command=self.command,
                                             source_prepared=self.prepared, prepare_workspace=prepare)
        target = Path(result["cwd"])
        for entry, mode in ((target, 0o700), (target / "data.txt", 0o644)):
            info = entry.stat()
            self.assertEqual((info.st_uid, info.st_gid, info.st_mode & 0o777), (uid, gid, mode))

        def demote():
            os.setgroups([])
            os.setgid(gid)
            os.setuid(uid)

        import sys

        child = subprocess.run([sys.executable, "-I", "-c",
            "from pathlib import Path; import sys; p=Path(sys.argv[1]); "
            "assert p.read_bytes()==b'operator data'; p.write_bytes(b'operator wrote')", str(target / "data.txt")],
            cwd="/", preexec_fn=demote, capture_output=True)
        self.assertEqual(child.returncode, 0, child.stderr.decode())
        self.assertEqual((target / "data.txt").read_bytes(), b"operator wrote")
        self.assertEqual((self.source / "data.txt").read_bytes(), b"operator data")

    def test_foreign_owner_and_wrong_target_are_refused(self):
        with self.assertRaises(fork.ForkWorkspaceError):
            fork._owned(SimpleNamespace(st_uid=os.getuid() + 1, st_gid=os.getgid()), os.getuid(), os.getgid())
        self.command["target_chat_id"] = "../../escape"
        with self.assertRaises(fork.ForkWorkspaceError):
            self.perform()


if __name__ == "__main__":
    unittest.main()
