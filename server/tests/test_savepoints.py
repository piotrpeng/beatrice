"""Node-side savepoint module: the AWB Codex file-rewind substrate.

These run against real git repos in a temp dir. The operator has no unix_uid on
the test host, so ``operator_identity`` raises and git runs undemoted — the same
degradation ``git_probe`` documents for non-POSIX/unit-test hosts. What is under
test is the git plumbing and the invariants, not the demotion.

Covered invariants:
  * capture writes a hidden ref chain, never touching HEAD / branch / index
  * turn-start + after-edit pairs are readable newest-first with trailer metadata
  * a `skip_if_tree_equals` capture on an unchanged worktree produces no commit
  * restore puts differing paths back to the target tree and deletes files the
    target did not have
  * restore never leaves the user's index dirty
"""

from __future__ import annotations

import subprocess
import tempfile
import unittest
from pathlib import Path

from awb_node.git import savepoints
from awb_common.store.types import Operator


def make_operator(personal_root: str) -> Operator:
    return Operator(
        id="op_test",
        name="alice",
        display_name="Alice",
        personal_root=personal_root,
        created_at="2026-01-01T00:00:00+08:00",
        active=True,
        unix_user=None,
        unix_uid=None,
        unix_gid=None,
        home_dir=None,
        credential_mode="inherit",
        lifecycle="active",
        created_unix=False,
    )


def _git(root: Path, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", *args], cwd=str(root), capture_output=True, text=True, check=True
    )


class SavepointTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.root = base / "workspace"
        self.root.mkdir()
        self.op = make_operator(str(base / "operator"))
        Path(self.op.personal_root).mkdir(parents=True, exist_ok=True)

        _git(self.root, "init", "-q", "-b", "main")
        _git(self.root, "config", "user.email", "test@example.com")
        _git(self.root, "config", "user.name", "Test")
        (self.root / "seed.txt").write_text("seed\n", encoding="utf-8")
        _git(self.root, "add", "-A")
        _git(self.root, "commit", "-q", "-m", "seed")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    # ── capture ────────────────────────────────────────────────────────────

    def test_ai_savepoints_spawn_only_inside_platform_scope(self) -> None:
        from types import SimpleNamespace
        from unittest.mock import patch

        self.op.kind = "ai"
        scoped = Path(self.tmp.name) / "platform"
        state = scoped / "state"
        state.mkdir(parents=True)
        fake_scope = SimpleNamespace(cwd=self.root, state=state, root=scoped, home=scoped / "home")
        calls = []
        def spawn(_settings, _op, args, *, cwd, env, scoped_root, **kwargs):
            calls.append((cwd, scoped_root, env))
            io = {name: kwargs[name] for name in ("stdin", "stdout", "stderr")}
            return subprocess.Popen(args, cwd=cwd, env=env, **io)
        with (
            patch.object(savepoints, "_team_git_settings", SimpleNamespace(data_dir=state)),
            patch("awb_node.team.repos.platform_git_scope", return_value=fake_scope),
            patch("awb_node.team.repos.scoped_git_env", return_value={"HOME": str(fake_scope.home)}),
            patch.object(savepoints, "run_git", side_effect=AssertionError("unscoped Git")),
            patch.object(savepoints, "spawn_as_operator", side_effect=spawn),
        ):
            result = savepoints.capture(self.root, self.op, session_id="team-chat-test", kind="turn-start")
        self.assertTrue(result["commit"])
        self.assertTrue(calls)
        self.assertTrue(all(cwd == self.root and scope == scoped for cwd, scope, _ in calls))
        self.assertTrue(all(Path(env["GIT_INDEX_FILE"]).is_relative_to(state)
                            for _, _, env in calls if "GIT_INDEX_FILE" in env))

    def test_capture_reports_git_timeout(self) -> None:
        from unittest.mock import patch

        run_git = savepoints.run_git

        def timeout_on_add(root, args, **kwargs):
            if args == ["add", "-A"]:
                Path(kwargs["extra_env"]["GIT_INDEX_FILE"] + ".lock").touch()
                raise subprocess.TimeoutExpired(args, kwargs["timeout"])
            return run_git(root, args, **kwargs)

        with patch.object(savepoints, "run_git", side_effect=timeout_on_add):
            with self.assertRaises(savepoints.SavepointError) as caught:
                savepoints.capture(self.root, self.op, session_id="sess_1", kind="turn-start")
        self.assertEqual(caught.exception.code, "git_timeout")
        retried = savepoints.capture(self.root, self.op, session_id="sess_1", kind="turn-start")
        self.assertTrue(retried["commit"])

    def test_capture_writes_hidden_ref_without_touching_head_or_index(self) -> None:
        head_before = _git(self.root, "rev-parse", "HEAD").stdout.strip()

        (self.root / "new.txt").write_text("hello\n", encoding="utf-8")
        result = savepoints.capture(
            self.root,
            self.op,
            session_id="sess_1",
            kind="turn-start",
            label="Turn start",
            anchor="msg_1",
        )
        self.assertTrue(result["commit"])
        self.assertFalse(result["skipped"])

        # HEAD and the branch must not move; the new file must stay unstaged.
        self.assertEqual(_git(self.root, "rev-parse", "HEAD").stdout.strip(), head_before)
        self.assertEqual(_git(self.root, "rev-parse", "--abbrev-ref", "HEAD").stdout.strip(), "main")
        status = _git(self.root, "status", "--porcelain").stdout
        self.assertIn("?? new.txt", status)

        # The chain exists under the hidden namespace.
        refs = _git(self.root, "for-each-ref", "--format=%(refname)", savepoints.REF_NAMESPACE).stdout
        self.assertIn(savepoints.REF_NAMESPACE + "sess_1", refs)

    def test_capture_records_trailer_metadata_and_pairs_are_listable(self) -> None:
        (self.root / "a.txt").write_text("one\n", encoding="utf-8")
        start = savepoints.capture(
            self.root,
            self.op,
            session_id="sess_1",
            kind="turn-start",
            anchor="msg_1",
        )
        (self.root / "b.txt").write_text("two\n", encoding="utf-8")
        after = savepoints.capture(
            self.root,
            self.op,
            session_id="sess_1",
            kind="after-edit",
            anchor="msg_1",
            baseline_commit=start["commit"],
        )

        entries = savepoints.list_savepoints(self.root, self.op, "sess_1")
        self.assertEqual([e["kind"] for e in entries], ["after-edit", "turn-start"])
        self.assertEqual(entries[0]["anchor"], "msg_1")
        self.assertEqual(entries[0]["baselineCommit"], start["commit"])
        self.assertEqual(entries[0]["commit"], after["commit"])
        # Every entry mirrors the planner's expectation of a non-merge commit.
        self.assertTrue(all(e["parentCount"] <= 1 for e in entries))

    def test_list_uses_one_history_read_and_preserves_foreign_merge_metadata(self) -> None:
        from unittest.mock import patch

        first = savepoints.capture(self.root, self.op, session_id="sess_batch", kind="turn-start", anchor="m")
        original_run = savepoints._run
        with patch.object(savepoints, "_run", wraps=original_run) as calls:
            short = savepoints.list_savepoints(self.root, self.op, "sess_batch")
            short_count = calls.call_count
        self.assertEqual([entry["commit"] for entry in short], [first["commit"]])
        tree = _git(self.root, "rev-parse", "HEAD^{tree}").stdout.strip()
        head = _git(self.root, "rev-parse", "HEAD").stdout.strip()
        foreign = _git(self.root, "commit-tree", tree, "-p", first["commit"], "-m", "Foreign message").stdout.strip()
        message = "Batch label\nsecond line\n\n" + savepoints.build_trailer_block({
            "sessionId": "sess_batch", "kind": "after-edit", "anchor": "m",
            "baselineCommit": first["commit"], "branch": "main",
        }) + "\nX-Kwork-ProtectRef: refs/kwork/example\n continuation"
        merge = _git(self.root, "commit-tree", tree, "-p", foreign, "-p", head, "-m", message).stdout.strip()
        _git(self.root, "update-ref", savepoints._ref_for("sess_batch"), merge)
        with patch.object(savepoints, "_run", wraps=original_run) as calls:
            entries = savepoints.list_savepoints(self.root, self.op, "sess_batch")
            self.assertEqual(calls.call_count, short_count)
            history_reads = [call.args[1] for call in calls.call_args_list if call.args[1][0] in {"log", "rev-list"}]
            self.assertEqual(len(history_reads), 1)
        self.assertEqual([entry["commit"] for entry in entries], [merge, first["commit"]])
        self.assertEqual(entries[0]["parentCount"], 2)
        self.assertEqual(entries[0]["anchor"], "m")
        self.assertEqual(entries[0]["baselineCommit"], first["commit"])
        self.assertEqual(entries[0]["branch"], "main")
        self.assertEqual(entries[0]["label"], "Batch label\nsecond line")
        self.assertEqual(entries[0]["protectRef"], "refs/kwork/example continuation")

    def test_capture_skips_when_tree_matches_baseline(self) -> None:
        (self.root / "a.txt").write_text("one\n", encoding="utf-8")
        start = savepoints.capture(
            self.root, self.op, session_id="sess_1", kind="turn-start", anchor="m"
        )
        # No file changed between the two captures.
        after = savepoints.capture(
            self.root,
            self.op,
            session_id="sess_1",
            kind="after-edit",
            anchor="m",
            baseline_commit=start["commit"],
            skip_if_tree_equals=start["commit"],
        )
        self.assertTrue(after["skipped"])
        self.assertIsNone(after["commit"])
        # The chain is unchanged: still only the turn-start.
        self.assertEqual(len(savepoints.list_savepoints(self.root, self.op, "sess_1")), 1)

    def test_concurrent_captures_do_not_lose_a_savepoint(self) -> None:
        """Two threads racing capture() for the same session must both land on
        the chain — no lock/CAS means the second update-ref silently drops the
        first commit from ``refs/kwork/savepoints/<sid>``."""
        import threading

        results: dict[str, str | None] = {}
        errors: list[BaseException] = []
        barrier = threading.Barrier(2)

        def do_capture(name: str) -> None:
            (self.root / f"{name}.txt").write_text(f"{name}\n", encoding="utf-8")
            barrier.wait()
            try:
                result = savepoints.capture(
                    self.root, self.op, session_id="sess_race", kind="manual", label=name
                )
                results[name] = result["commit"]
            except BaseException as error:  # noqa: BLE001
                errors.append(error)

        threads = [threading.Thread(target=do_capture, args=(name,)) for name in ("alpha", "beta")]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        self.assertEqual(errors, [])
        self.assertEqual(set(results), {"alpha", "beta"})
        self.assertNotEqual(results["alpha"], results["beta"])
        chain = _git(self.root, "rev-list", savepoints._ref_for("sess_race")).stdout.split()
        self.assertIn(results["alpha"], chain)
        self.assertIn(results["beta"], chain)

    def test_capture_rejects_non_git_workspace(self) -> None:
        plain = Path(self.tmp.name) / "not-a-repo"
        plain.mkdir()
        with self.assertRaises(savepoints.SavepointError) as cm:
            savepoints.capture(plain, self.op, session_id="sess_1", kind="turn-start")
        self.assertEqual(cm.exception.code, "not_a_git_repo")

    def test_capture_rejects_bad_session_and_kind(self) -> None:
        with self.assertRaises(savepoints.SavepointError) as cm:
            savepoints.capture(self.root, self.op, session_id="../evil", kind="turn-start")
        self.assertEqual(cm.exception.code, "bad_params")
        with self.assertRaises(savepoints.SavepointError) as cm2:
            savepoints.capture(self.root, self.op, session_id="sess_1", kind="not-a-kind")
        self.assertEqual(cm2.exception.code, "bad_params")

    # ── restore ────────────────────────────────────────────────────────────

    def test_restore_returns_modified_and_added_files_to_target_tree(self) -> None:
        (self.root / "keep.txt").write_text("original\n", encoding="utf-8")
        _git(self.root, "add", "-A")
        _git(self.root, "commit", "-q", "-m", "add keep")
        baseline = savepoints.capture(
            self.root, self.op, session_id="sess_1", kind="turn-start", anchor="m1"
        )

        # The turn modifies one file and creates another.
        (self.root / "keep.txt").write_text("changed\n", encoding="utf-8")
        (self.root / "added.txt").write_text("new\n", encoding="utf-8")

        result = savepoints.restore_paths(
            self.root,
            self.op,
            session_id="sess_1",
            target_commit=baseline["commit"],
        )
        self.assertEqual((self.root / "keep.txt").read_text(encoding="utf-8"), "original\n")
        # The added file was absent from the baseline tree, so it must be removed.
        self.assertFalse((self.root / "added.txt").exists())
        self.assertIn("added.txt", result["deleted"])
        self.assertIn("keep.txt", result["restored"])

    def test_restore_deletes_only_differing_paths_and_leaves_index_clean(self) -> None:
        (self.root / "keep.txt").write_text("original\n", encoding="utf-8")
        _git(self.root, "add", "-A")
        _git(self.root, "commit", "-q", "-m", "add keep")
        status_before = _git(self.root, "status", "--porcelain").stdout

        baseline = savepoints.capture(
            self.root, self.op, session_id="sess_1", kind="turn-start", anchor="m1"
        )
        (self.root / "temp.txt").write_text("junk\n", encoding="utf-8")

        result = savepoints.restore_paths(
            self.root, self.op, session_id="sess_1", target_commit=baseline["commit"]
        )
        self.assertEqual(result["deleted"], ["temp.txt"])
        # The index was never involved: status matches the pre-rewind state.
        self.assertEqual(_git(self.root, "status", "--porcelain").stdout, status_before)

    def test_changed_paths_lists_worktree_delta_from_target(self) -> None:
        (self.root / "keep.txt").write_text("original\n", encoding="utf-8")
        baseline = savepoints.capture(
            self.root, self.op, session_id="sess_1", kind="turn-start", anchor="m1"
        )
        (self.root / "keep.txt").write_text("changed\n", encoding="utf-8")
        (self.root / "extra.txt").write_text("new\n", encoding="utf-8")

        diff = savepoints.diff_worktree_vs_commit(self.root, self.op, baseline["commit"])
        self.assertIn("keep.txt", diff["paths"])
        self.assertIn("extra.txt", diff["paths"])
        # An untouched tracked file is not in the restore set.
        self.assertNotIn("seed.txt", diff["paths"])

    def test_diff_reports_line_counts_in_the_rewind_direction(self) -> None:
        # The rewind preview shows `+insertions / -deletions` for the change it is
        # about to apply, so the counts must describe worktree → target, not the
        # other way round. Direction is the whole point of this test: reading the
        # diff backwards would swap the two numbers and no other assertion notices.
        (self.root / "shrinks.txt").write_text("keep1\nkeep2\nextra1\nextra2\nextra3\n", encoding="utf-8")
        _git(self.root, "add", "-A")
        _git(self.root, "commit", "-q", "-m", "base")
        baseline = savepoints.capture(
            self.root, self.op, session_id="sess_1", kind="turn-start", anchor="m1"
        )

        # The turn deletes three lines. Undoing that must report +3 insertions.
        (self.root / "shrinks.txt").write_text("keep1\nkeep2\n", encoding="utf-8")

        diff = savepoints.diff_worktree_vs_commit(self.root, self.op, baseline["commit"])
        self.assertIn("shrinks.txt", diff["paths"])
        self.assertEqual(diff["insertions"], 3)
        self.assertEqual(diff["deletions"], 0)

    def test_diff_counts_a_deleted_file_as_insertions(self) -> None:
        # A file the turn deleted comes back on rewind, so it reads as insertions
        # — the reverse of what a forward diff would report.
        (self.root / "vanish.txt").write_text("one\ntwo\n", encoding="utf-8")
        _git(self.root, "add", "-A")
        _git(self.root, "commit", "-q", "-m", "base")
        baseline = savepoints.capture(
            self.root, self.op, session_id="sess_1", kind="turn-start", anchor="m1"
        )

        (self.root / "vanish.txt").unlink()

        diff = savepoints.diff_worktree_vs_commit(self.root, self.op, baseline["commit"])
        self.assertIn("vanish.txt", diff["paths"])
        self.assertEqual(diff["insertions"], 2)
        self.assertEqual(diff["deletions"], 0)

    def test_diff_counts_binary_files_as_zero_lines(self) -> None:
        (self.root / "blob.bin").write_bytes(b"\x00\x01\x02\x03")
        _git(self.root, "add", "-A")
        _git(self.root, "commit", "-q", "-m", "add binary")
        baseline = savepoints.capture(
            self.root, self.op, session_id="sess_1", kind="turn-start", anchor="m1"
        )

        (self.root / "blob.bin").write_bytes(b"\x00\x01\x02\x03\x04\x05")

        diff = savepoints.diff_worktree_vs_commit(self.root, self.op, baseline["commit"])
        # git reports `-`/`-` for binary; the path is still listed, lines count 0.
        self.assertIn("blob.bin", diff["paths"])
        self.assertEqual(diff["insertions"], 0)
        self.assertEqual(diff["deletions"], 0)

    def test_restore_handles_paths_with_spaces(self) -> None:
        spaced = self.root / "my docs"
        spaced.mkdir()
        target_file = spaced / "notes v2.txt"
        target_file.write_text("before\n", encoding="utf-8")
        _git(self.root, "add", "-A")
        _git(self.root, "commit", "-q", "-m", "add spaced")
        baseline = savepoints.capture(
            self.root, self.op, session_id="sess_1", kind="turn-start", anchor="m1"
        )

        target_file.write_text("after\n", encoding="utf-8")
        savepoints.restore_paths(
            self.root, self.op, session_id="sess_1", target_commit=baseline["commit"]
        )
        self.assertEqual(target_file.read_text(encoding="utf-8"), "before\n")

    # ── markers ────────────────────────────────────────────────────────────

    def test_marker_appends_metadata_only_entry_without_new_bytes(self) -> None:
        (self.root / "a.txt").write_text("one\n", encoding="utf-8")
        start = savepoints.capture(
            self.root, self.op, session_id="sess_1", kind="turn-start", anchor="m1"
        )
        marker = savepoints.marker(
            self.root,
            self.op,
            session_id="sess_1",
            kind="rewind-blocked",
            label="gap",
            anchor="m1",
        )
        self.assertTrue(marker)

        entries = savepoints.list_savepoints(self.root, self.op, "sess_1")
        self.assertEqual(entries[0]["kind"], "rewind-blocked")
        # A marker reuses the tip tree, so it holds no worktree bytes of its own.
        start_tree = _git(self.root, "rev-parse", f"{start['commit']}^{{tree}}").stdout.strip()
        marker_tree = _git(self.root, "rev-parse", f"{marker}^{{tree}}").stdout.strip()
        self.assertEqual(start_tree, marker_tree)

    def test_marker_on_empty_chain_creates_root_so_a_gap_survives(self) -> None:
        # First-turn gap: no snapshot exists yet, so the marker must still land
        # and stay visible to the planner.
        marker = savepoints.marker(
            self.root, self.op, session_id="sess_fresh", kind="rewind-blocked", label="gap"
        )
        self.assertTrue(marker)
        entries = savepoints.list_savepoints(self.root, self.op, "sess_fresh")
        self.assertEqual([e["kind"] for e in entries], ["rewind-blocked"])

    def test_delete_session_savepoints_removes_only_that_chain(self) -> None:
        savepoints.capture(self.root, self.op, session_id="sess_1", kind="turn-start")
        savepoints.capture(self.root, self.op, session_id="sess_2", kind="turn-start")
        self.assertTrue(savepoints.delete_session_savepoints(self.root, self.op, "sess_1"))
        self.assertEqual(savepoints.list_savepoints(self.root, self.op, "sess_1"), [])
        self.assertEqual(len(savepoints.list_savepoints(self.root, self.op, "sess_2")), 1)


class TrailerParseTests(unittest.TestCase):
    def test_parses_label_and_fields(self) -> None:
        message = (
            "Turn start\n\n"
            "X-Kwork-Session: sess_1\n"
            "X-Kwork-Kind: turn-start\n"
            "X-Kwork-Anchor: msg_1\n"
            "X-Kwork-Baseline: abc123\n"
        )
        label, fields = savepoints.parse_trailer_block(message)
        self.assertEqual(label, "Turn start")
        self.assertEqual(fields["Session"], "sess_1")
        self.assertEqual(fields["Kind"], "turn-start")
        self.assertEqual(fields["Baseline"], "abc123")

    def test_message_without_trailers_yields_empty_fields(self) -> None:
        label, fields = savepoints.parse_trailer_block("just a normal commit")
        self.assertEqual(label, "just a normal commit")
        self.assertEqual(fields, {})


if __name__ == "__main__":
    unittest.main()


class SessionIndexReuseTests(unittest.TestCase):
    """同一会话的快照复用自己的索引（文件状态缓存留着，只重读改过的文件），拍出的树仍和工作树完全一致。"""

    setUp = SavepointTests.setUp
    tearDown = SavepointTests.tearDown

    def _tree(self, kind: str = "turn-start") -> str:
        return savepoints.capture(self.root, self.op, session_id="sess-idx", kind=kind)["tree"]

    def _expected_tree(self) -> str:
        """拿一份全新的索引对工作树 add -A：和每次从空索引起步的旧做法一样的结果。"""
        env_index = Path(self.tmp.name) / "fresh-index"
        env_index.unlink(missing_ok=True)
        env = {"GIT_INDEX_FILE": str(env_index), "PATH": "/usr/bin:/bin"}
        run = lambda *a: subprocess.run(["git", *a], cwd=str(self.root), env=env, capture_output=True,  # noqa: E731
                                        text=True, check=True).stdout.strip()
        run("read-tree", "HEAD")
        run("add", "-A")
        return run("write-tree")

    def test_reused_index_tracks_edits_deletes_new_files_and_new_commits(self) -> None:
        self.assertEqual(self._tree(), self._expected_tree())
        indexes = list((Path(self.op.personal_root) / "state" / "kwork-savepoints").glob("sp-index-*"))
        self.assertEqual(len(indexes), 1)
        (self.root / "seed.txt").write_text("edited\n", encoding="utf-8")
        (self.root / "new.txt").write_text("new\n", encoding="utf-8")
        self.assertEqual(self._tree("after-edit"), self._expected_tree())
        (self.root / "new.txt").unlink()
        (self.root / "seed.txt").write_text("seed\n", encoding="utf-8")
        self.assertEqual(self._tree(), self._expected_tree())
        # 两次快照之间用户自己提交了：按新的 HEAD 算
        (self.root / "committed.txt").write_text("c\n", encoding="utf-8")
        _git(self.root, "add", "committed.txt")
        _git(self.root, "commit", "-q", "-m", "more")
        (self.root / "committed.txt").unlink()
        self.assertEqual(self._tree(), self._expected_tree())
        self.assertEqual(list(indexes[0].parent.glob("sp-index-*")), indexes)
        # 用户自己的索引没被动过
        self.assertEqual(_git(self.root, "diff", "--cached", "--name-only").stdout.strip(), "")

    def test_damaged_index_is_rebuilt_from_head(self) -> None:
        self._tree()
        index = next((Path(self.op.personal_root) / "state" / "kwork-savepoints").glob("sp-index-*"))
        index.write_bytes(b"garbage")
        (self.root / "seed.txt").write_text("after damage\n", encoding="utf-8")
        self.assertEqual(self._tree(), self._expected_tree())
