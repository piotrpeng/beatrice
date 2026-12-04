#!/usr/bin/env python3
"""Unit tests for FS isolation: symlink escape, special files, archive safety."""

from __future__ import annotations

import os
import stat
import sys
import zipfile
from pathlib import Path

import pytest

_SERVER = Path(__file__).resolve().parents[1]
if str(_SERVER) not in sys.path:
    sys.path.insert(0, str(_SERVER))

from awb_node.workspace.fs import (  # noqa: E402
    FsError,
    assert_not_operator_state,
    chown_tree_to_operator,
    fs_delete,
    fs_extract_archive,
    fs_list,
    fs_read,
    fs_write,
    fs_write_bytes,
    is_under_operator_state,
    resolve_under,
)


def _expect(code: str, fn) -> None:
    try:
        fn()
    except FsError as e:
        assert e.code == code, f"expected {code}, got {e.code}: {e.message}"
    else:
        raise AssertionError(f"expected FsError {code}")


def _can_symlink() -> bool:
    # Windows needs developer mode/admin to create symlinks; skip tests there.
    if os.name != "posix":
        return False
    try:
        import tempfile

        with tempfile.TemporaryDirectory() as td:
            p = Path(td)
            (p / "s").symlink_to(p / "d", target_is_directory=False)
        return True
    except OSError:
        return False


@pytest.mark.skipif(not _can_symlink(), reason="symlinks unavailable")
def test_editor_rejects_retargeted_directory_link(tmp_path: Path) -> None:
    for name in ("first", "second"):
        (tmp_path / name).mkdir()
        (tmp_path / name / "note.txt").write_text(name, encoding="utf-8")
    link = tmp_path / "draft"
    link.symlink_to("first", target_is_directory=True)
    assert next(item for item in fs_list(tmp_path)["entries"] if item["name"] == "draft")["type"] == "dir"
    result = fs_read(tmp_path, "draft/note.txt")
    link.unlink()
    link.symlink_to("second", target_is_directory=True)
    _expect("fs_target_changed", lambda: fs_write(
        tmp_path, "draft/note.txt", "edited", expected_target_id=result["targetId"],
    ))
    assert (tmp_path / "first" / "note.txt").read_text(encoding="utf-8") == "first"
    assert (tmp_path / "second" / "note.txt").read_text(encoding="utf-8") == "second"


def test_symlink_escape_rejected(tmp_path: Path) -> None:
    if not _can_symlink():
        print("  [skip] symlink tests on non-POSIX")
        return
    root = tmp_path / "ws"
    outside = tmp_path / "outside"
    root.mkdir(parents=True)
    outside.mkdir()
    (outside / "secret.txt").write_text("top-secret", encoding="utf-8")
    (root / "link").symlink_to(outside, target_is_directory=True)
    _expect("fs_path_escape", lambda: fs_read(root, "link/secret.txt"))
    _expect("fs_path_escape", lambda: resolve_under(root, "link/secret.txt"))


def test_symlink_file_escape_rejected(tmp_path: Path) -> None:
    if not _can_symlink():
        return
    root = tmp_path / "ws"
    outside = tmp_path / "secret.txt"
    root.mkdir(parents=True)
    outside.write_text("data", encoding="utf-8")
    (root / "link.txt").symlink_to(outside)
    _expect("fs_path_escape", lambda: fs_read(root, "link.txt"))


def test_chown_tree_never_follows_symlinks(tmp_path: Path, monkeypatch) -> None:
    if not _can_symlink():
        return
    root = tmp_path / "root"
    outside = tmp_path / "outside"
    root.mkdir()
    outside.mkdir()
    (root / "file.txt").write_text("inside", encoding="utf-8")
    (outside / "secret.txt").write_text("outside", encoding="utf-8")
    (root / "outside-dir").symlink_to(outside, target_is_directory=True)
    (root / "outside-file").symlink_to(outside / "secret.txt")
    seen: list[tuple[str, bool]] = []

    def _fake_chown(path, uid, gid, *, dir_fd=None, follow_symlinks=True):
        seen.append((str(path), follow_symlinks))

    # 改属主全程按目录 fd + 名字做（fchown / fchownat），不按路径重新解析
    monkeypatch.setattr(os, "chown", _fake_chown)
    monkeypatch.setattr(os, "fchown", lambda fd, uid, gid: None)
    assert chown_tree_to_operator(root, uid=30001, gid=30001) == 4
    assert all(not follow for _, follow in seen)
    touched = {name for name, _ in seen}
    assert touched == {"file.txt", "outside-dir", "outside-file"}
    assert "secret.txt" not in touched


def test_chown_tree_rejects_symlink_root(tmp_path: Path, monkeypatch) -> None:
    if not _can_symlink():
        return
    outside = tmp_path / "outside"
    outside.mkdir()
    root = tmp_path / "root"
    root.symlink_to(outside, target_is_directory=True)
    seen: list[Path] = []
    monkeypatch.setattr(
        os,
        "chown",
        lambda path, uid, gid, **kwargs: seen.append(Path(path)),
    )
    assert chown_tree_to_operator(root, uid=30001, gid=30001) == 0
    assert seen == []


def test_fifo_rejected(tmp_path: Path) -> None:
    root = tmp_path / "ws"
    root.mkdir(parents=True)
    fifo = root / "pipe"
    if os.name == "posix":
        os.mkfifo(fifo)
        _expect("fs_special_file", lambda: fs_read(root, "pipe"))
        _expect("fs_special_file", lambda: fs_delete(root, "pipe"))
    else:
        # Windows: no mkfifo; simulate via os.mknod when available or skip.
        print("  [skip] fifo test on non-POSIX")


def test_regular_read_write_ok(tmp_path: Path) -> None:
    root = tmp_path / "ws"
    root.mkdir(parents=True)
    fs_write(root, "a.txt", "hello")
    assert fs_read(root, "a.txt")["content"] == "hello"
    fs_write_bytes(root, "b.bin", b"\x00\x01")
    assert fs_read(root, "b.bin", as_text=False)["size"] == 2


def test_zip_slip_rejected(tmp_path: Path) -> None:
    root = tmp_path / "ws"
    outside = tmp_path / "evil.txt"
    root.mkdir(parents=True)
    archive = root / "evil.zip"
    outside.write_text("boom", encoding="utf-8")
    with zipfile.ZipFile(archive, "w") as zf:
        zf.writestr("../../evil.txt", "boom")
    _expect("fs_archive_traversal", lambda: fs_extract_archive(root, "evil.zip"))
    assert not outside.read_text(encoding="utf-8") != "boom"


def test_zip_absolute_rejected(tmp_path: Path) -> None:
    root = tmp_path / "ws"
    root.mkdir(parents=True)
    archive = root / "abs.zip"
    with zipfile.ZipFile(archive, "w") as zf:
        zf.writestr("/etc/passwd", "pwned")
    _expect("fs_archive_traversal", lambda: fs_extract_archive(root, "abs.zip"))


def test_zip_symlink_entry_rejected(tmp_path: Path) -> None:
    root = tmp_path / "ws"
    root.mkdir(parents=True)
    archive = root / "symlink.zip"
    info = zipfile.ZipInfo("link")
    info.create_system = 3
    info.external_attr = (stat.S_IFLNK | 0o777) << 16
    with zipfile.ZipFile(archive, "w") as zf:
        zf.writestr(info, "target")
    _expect("fs_archive_symlink", lambda: fs_extract_archive(root, "symlink.zip"))
    assert not (root / "link").exists()


def test_zip_declared_size_limit_rejected_before_write(tmp_path: Path) -> None:
    root = tmp_path / "ws"
    root.mkdir(parents=True)
    archive = root / "large.zip"
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("new/a.txt", "a" * 64)
    _expect("fs_too_large", lambda: fs_extract_archive(root, "large.zip", max_bytes=32))
    assert not (root / "new").exists()


def test_zip_duplicate_path_rejected(tmp_path: Path) -> None:
    root = tmp_path / "ws"
    root.mkdir(parents=True)
    archive = root / "duplicate.zip"
    with pytest.warns(UserWarning, match="Duplicate name"):
        with zipfile.ZipFile(archive, "w") as zf:
            zf.writestr("same.txt", "first")
            zf.writestr("same.txt", "second")

    _expect("fs_archive_conflict", lambda: fs_extract_archive(root, "duplicate.zip"))
    assert not (root / "same.txt").exists()


def test_zip_file_directory_conflict_rejected_without_temp_files(tmp_path: Path) -> None:
    root = tmp_path / "ws"
    root.mkdir(parents=True)
    archive = root / "conflict.zip"
    with zipfile.ZipFile(archive, "w") as zf:
        zf.writestr("path", "file")
        zf.writestr("path/child.txt", "child")

    _expect("fs_archive_conflict", lambda: fs_extract_archive(root, "conflict.zip"))
    assert not (root / "path").exists()
    assert not list(root.rglob(".awb-extract-*"))


def test_zip_file_cannot_replace_existing_directory(tmp_path: Path) -> None:
    root = tmp_path / "ws"
    existing = root / "path"
    existing.mkdir(parents=True)
    archive = root / "conflict.zip"
    with zipfile.ZipFile(archive, "w") as zf:
        zf.writestr("path", "replacement")

    _expect("fs_archive_conflict", lambda: fs_extract_archive(root, "conflict.zip"))
    assert existing.is_dir()
    assert not list(root.rglob(".awb-extract-*"))


def test_zip_runtime_capacity_failure_cleans_new_content_and_preserves_existing(
    tmp_path: Path,
) -> None:
    root = tmp_path / "ws"
    root.mkdir(parents=True)
    existing = root / "existing.txt"
    existing.write_text("original", encoding="utf-8")
    archive = root / "capacity.zip"
    with zipfile.ZipFile(archive, "w") as zf:
        zf.writestr("new/a.txt", "new file")
        zf.writestr("existing.txt", "replacement")

    checks = 0

    def _capacity_check(_delta: int) -> None:
        nonlocal checks
        checks += 1
        if checks >= 2:
            raise FsError("workspace full", "workspace_quota_exceeded")

    _expect(
        "workspace_quota_exceeded",
        lambda: fs_extract_archive(root, "capacity.zip", capacity_check=_capacity_check),
    )
    assert existing.read_text(encoding="utf-8") == "original"
    assert not (root / "new").exists()
    assert not list(root.rglob(".awb-extract-*"))


def test_zip_response_entries_are_bounded(tmp_path: Path) -> None:
    root = tmp_path / "ws"
    root.mkdir(parents=True)
    archive = root / "many.zip"
    with zipfile.ZipFile(archive, "w") as zf:
        for index in range(105):
            zf.writestr(f"files/{index}.txt", str(index))
    res = fs_extract_archive(root, "many.zip")
    assert res["extracted"] == 105
    assert len(res["entries"]) == 100
    assert res["entries_truncated"] is True
    assert res["declared_bytes"] == sum(len(str(index)) for index in range(105))
    assert res["written_bytes"] == res["declared_bytes"]


def test_zip_normal_extract_ok(tmp_path: Path) -> None:
    root = tmp_path / "ws"
    root.mkdir(parents=True)
    archive = root / "ok.zip"
    with zipfile.ZipFile(archive, "w") as zf:
        zf.writestr("dir/a.txt", "hi")
        zf.writestr("b.txt", "yo")
    res = fs_extract_archive(root, "ok.zip")
    assert res["extracted"] == 2
    assert (root / "dir" / "a.txt").read_text(encoding="utf-8") == "hi"
    assert (root / "b.txt").read_text(encoding="utf-8") == "yo"


def test_zip_extract_rejects_dir_swapped_for_symlink_mid_extraction(tmp_path: Path, monkeypatch) -> None:
    """S06/BF-004 regression.

    fs_extract_archive used to validate every entry's path with a resolve() +
    relative_to() check, then reuse that same path string for the actual
    mkdir/open/replace later. A concurrent process owned by the same operator
    (their own running agent turn, say) could swap an already-existing
    intermediate directory for a symlink in the gap between the check and the
    write, and root would follow it and write outside the workspace. The fix
    walks each directory component through an O_NOFOLLOW dir_fd chain instead,
    so the swap makes the open fail rather than being followed. Confirm on
    the pre-fix code that this reproduces (fails without the fix) before
    trusting it as a regression guard.
    """
    if not _can_symlink():
        print("  [skip] symlink tests on non-POSIX")
        return
    root = tmp_path / "ws"
    (root / "sub").mkdir(parents=True)
    outside = tmp_path / "outside"
    outside.mkdir()
    archive = root / "race.zip"
    with zipfile.ZipFile(archive, "w") as zf:
        zf.writestr("sub/payload.txt", "pwned")

    real_open = os.open
    swapped = False

    def _racy_open(path, flags, mode=0o777, *, dir_fd=None):
        nonlocal swapped
        if not swapped and path == "sub" and (flags & os.O_DIRECTORY):
            swapped = True
            (root / "sub").rmdir()
            (root / "sub").symlink_to(outside, target_is_directory=True)
        return real_open(path, flags, mode, dir_fd=dir_fd)

    monkeypatch.setattr("awb_node.workspace.fs.os.open", _racy_open)
    _expect("fs_archive_traversal", lambda: fs_extract_archive(root, "race.zip"))
    assert swapped, "race hook never fired — test stopped exercising the code path"
    assert list(outside.iterdir()) == []
    assert (root / "sub").is_symlink()


def test_zip_extract_chowns_only_what_it_wrote(tmp_path: Path, monkeypatch) -> None:
    # Extraction chowns via dir_fd/fd (chown_fd_to_operator / chown_name_to_operator)
    # rather than re-resolving a path string — see fs_extract_archive. Reconstruct
    # each call's target path from its fd (os.readlink on /proc/self/fd) so this
    # still asserts "only what it wrote", without needing real chown privileges.
    root = tmp_path / "ws"
    (root / "old").mkdir(parents=True)
    (root / "old" / "x.txt").write_text("pre-existing", encoding="utf-8")
    archive = root / "ok.zip"
    with zipfile.ZipFile(archive, "w") as zf:
        zf.writestr("dir/a.txt", "hi")
        zf.writestr("old/y.txt", "yo")
    seen: list[tuple[Path, int, int]] = []

    def _fake_chown_fd(fd, *, uid, gid, mode=None):
        seen.append((Path(os.readlink(f"/proc/self/fd/{fd}")), uid, gid))

    def _fake_chown_name(dir_fd, name, *, uid, gid):
        parent = Path(os.readlink(f"/proc/self/fd/{dir_fd}"))
        seen.append((parent / name, uid, gid))

    monkeypatch.setattr("awb_node.workspace.fs.chown_fd_to_operator", _fake_chown_fd)
    monkeypatch.setattr("awb_node.workspace.fs.chown_name_to_operator", _fake_chown_name)
    fs_extract_archive(root, "ok.zip", owner_uid=30002, owner_gid=30002)
    ws = root.resolve()
    assert sorted(seen) == sorted(
        [
            (ws / "dir", 30002, 30002),
            (ws / "dir" / "a.txt", 30002, 30002),
            (ws / "old" / "y.txt", 30002, 30002),
        ]
    )


def test_mark_plugin_enabled_chowns_settings(tmp_path: Path, monkeypatch) -> None:
    from awb_node.workspace.fs import _mark_plugin_enabled
    from awb_common.ownership import replace_operator_file

    home = tmp_path / "home"
    home.mkdir()
    seen: list[tuple[Path, int | None, int | None]] = []

    def _record_replace(fd, name, data, *, uid, gid, mode):
        seen.append((Path(os.readlink(f"/proc/self/fd/{fd}")) / name, uid, gid))
        replace_operator_file(fd, name, data, uid=uid, gid=gid, mode=mode)

    monkeypatch.setattr("awb_node.workspace.fs.replace_operator_file", _record_replace)
    _mark_plugin_enabled(home, "demo-plugin", owner_uid=30001, owner_gid=30001)
    # 真正跑起来的 Claude Code 读 $CLAUDE_CONFIG_DIR/settings.json
    # (<home>/.xdt-server/v1/claude-home)，不是 <home>/.claude —— 那份没有桥接
    # 给真实进程，写在那里等于开关没接线。
    settings_path = home / ".xdt-server" / "v1" / "claude-home" / "settings.json"
    assert settings_path.exists()
    assert seen == [(settings_path, 30001, 30001)]


def test_zip_extract_with_dest_prefix_and_delete(tmp_path: Path) -> None:
    root = tmp_path / "ws"
    root.mkdir(parents=True)
    archive = root / ".awb-upload-tmp" / "pack.zip"
    archive.parent.mkdir(parents=True)
    with zipfile.ZipFile(archive, "w") as zf:
        zf.writestr("nested/a.txt", "hi")
        zf.writestr("b.txt", "yo")
        zf.writestr("empty/", "")
    res = fs_extract_archive(
        root,
        ".awb-upload-tmp/pack.zip",
        dest_prefix="docs/MyFolder",
        delete_archive=True,
    )
    assert res["extracted"] >= 2
    assert res["dest_prefix"] == "docs/MyFolder"
    assert res["deleted_archive"] is True
    assert (root / "docs" / "MyFolder" / "nested" / "a.txt").read_text(encoding="utf-8") == "hi"
    assert (root / "docs" / "MyFolder" / "b.txt").read_text(encoding="utf-8") == "yo"
    assert (root / "docs" / "MyFolder" / "empty").is_dir()
    assert not archive.exists()


def test_operator_state_rejected(tmp_path: Path) -> None:
    personal = tmp_path / "op"
    ws = personal / "workspaces" / "default"
    state = personal / "state"
    ws.mkdir(parents=True)
    state.mkdir(parents=True)
    (state / "ccmgr").mkdir()
    (state / "secret.log").write_text("nope", encoding="utf-8")
    (ws / "ok.txt").write_text("ok", encoding="utf-8")

    assert is_under_operator_state(state, personal)
    assert is_under_operator_state(state / "secret.log", personal)
    assert not is_under_operator_state(ws / "ok.txt", personal)
    _expect("fs_path_forbidden", lambda: assert_not_operator_state(state, personal))
    _expect(
        "fs_path_forbidden",
        lambda: resolve_under(personal, "state/secret.log", personal_root=personal),
    )
    listed = fs_list(personal, "", personal_root=personal)
    names = {e["name"] for e in listed["entries"]}
    assert "state" not in names
    assert "workspaces" in names
    assert fs_read(ws, "ok.txt", personal_root=personal)["content"] == "ok"
    _expect("fs_path_forbidden", lambda: fs_read(personal, "state/secret.log", personal_root=personal))
    _expect("fs_path_forbidden", lambda: fs_write(personal, "state/x.txt", "x", personal_root=personal))
    _expect("fs_path_forbidden", lambda: fs_delete(personal, "state/secret.log", personal_root=personal))


def _type_of(entries: list[dict], name: str) -> str:
    return next(e["type"] for e in entries if e["name"] == name)


def test_fs_list_reports_symlink_target_type_inside_root(tmp_path: Path) -> None:
    """A linked directory must list as a directory, not as a file.

    The desktop panel has only file/directory and collapses ``link`` to a file,
    so a linked directory right-clicked for download was planned as a single
    file and ``/fs/download`` answered "not a file".
    """
    if not _can_symlink():
        print("  [skip] symlink tests on non-POSIX")
        return
    root = tmp_path / "ws"
    (root / "shared" / "buzz").mkdir(parents=True)
    (root / "shared" / "buzz" / "x.rs").write_text("x", encoding="utf-8")
    (root / "note.txt").write_text("n", encoding="utf-8")
    (root / "linked-dir").symlink_to(root / "shared" / "buzz", target_is_directory=True)
    (root / "linked-file").symlink_to(root / "note.txt")

    entries = fs_list(root, "")["entries"]
    assert _type_of(entries, "linked-dir") == "dir"
    assert _type_of(entries, "linked-file") == "file"
    assert _type_of(entries, "shared") == "dir"
    assert _type_of(entries, "note.txt") == "file"


def test_fs_list_keeps_link_type_for_escapes_and_broken_links(tmp_path: Path) -> None:
    """Only in-root targets are resolved; escapes and dangling links stay `link`.

    Resolving an escaping symlink to its real target would advertise outside
    content as browsable, so those keep the unresolved type and stay rejected
    downstream by ``resolve_under``.
    """
    if not _can_symlink():
        print("  [skip] symlink tests on non-POSIX")
        return
    root = tmp_path / "ws"
    outside = tmp_path / "outside"
    root.mkdir()
    outside.mkdir()
    (outside / "secret.txt").write_text("top-secret", encoding="utf-8")
    (root / "escape-dir").symlink_to(outside, target_is_directory=True)
    (root / "broken").symlink_to(root / "missing")

    entries = fs_list(root, "")["entries"]
    assert _type_of(entries, "escape-dir") == "link"
    assert _type_of(entries, "broken") == "link"


def test_fs_list_does_not_resolve_symlink_out_of_personal_root(tmp_path: Path) -> None:
    """A symlink escaping the personal root must not be relabelled from its target."""
    if not _can_symlink():
        print("  [skip] symlink tests on non-POSIX")
        return
    personal = tmp_path / "op"
    ws = personal / "workspaces" / "default"
    outside = tmp_path / "outside"
    ws.mkdir(parents=True)
    outside.mkdir()
    (outside / "secret.txt").write_text("top-secret", encoding="utf-8")
    (ws / "leak").symlink_to(outside, target_is_directory=True)

    entries = fs_list(personal, "workspaces/default", personal_root=personal)["entries"]
    assert _type_of(entries, "leak") == "link"
    _expect("fs_path_escape", lambda: fs_read(ws, "leak/secret.txt"))


def test_fs_list_survives_symlink_loop(tmp_path: Path) -> None:
    """A looping symlink must not abort the listing.

    ``Path.resolve`` raises RuntimeError (not OSError) on a symlink loop in
    Python 3.11+, so the containment and state checks have to swallow it or one
    bad entry takes down the whole directory.
    """
    if not _can_symlink():
        print("  [skip] symlink tests on non-POSIX")
        return
    root = tmp_path / "ws"
    root.mkdir()
    (root / "ok.txt").write_text("ok", encoding="utf-8")
    (root / "loop").symlink_to(root / "loop")

    entries = fs_list(root, "")["entries"]
    assert _type_of(entries, "loop") == "link"
    assert _type_of(entries, "ok.txt") == "file"

    personal = tmp_path / "op"
    ws = personal / "workspaces" / "default"
    ws.mkdir(parents=True)
    (ws / "selfloop").symlink_to(ws / "selfloop")
    pentries = fs_list(personal, "workspaces/default", personal_root=personal)["entries"]
    assert _type_of(pentries, "selfloop") == "link"


def test_rpc_rejects_workspace_pointing_at_state() -> None:
    import tempfile

    from awb_node.rpc import RpcError, RpcRouter
    from awb_common.store.types import AuthContext, Operator, Workspace

    with tempfile.TemporaryDirectory() as td:
        personal = Path(td) / "alice"
        (personal / "state").mkdir(parents=True)

        class _Store:
            def get_workspace(self, operator, key):
                return Workspace(
                    id="ws_bad",
                    operator_id=operator.id,
                    name="state",
                    path=str(Path(operator.personal_root) / "state"),
                    created_at="t",
                )

        op = Operator(
            id="op_1",
            name="alice",
            display_name="Alice",
            personal_root=str(personal),
            created_at="t",
        )
        router = RpcRouter(_Store())  # type: ignore[arg-type]
        ctx = AuthContext(kind="operator", operator=op)
        try:
            router._workspace_root(ctx, {"workspace": "state"})
        except RpcError as e:
            assert e.code == "fs_path_forbidden"
        else:
            raise AssertionError("expected fs_path_forbidden")


def main() -> int:
    import tempfile

    with tempfile.TemporaryDirectory() as td:
        base = Path(td)
        test_symlink_escape_rejected(base / "t1")
        test_symlink_file_escape_rejected(base / "t2")
        test_fifo_rejected(base / "t3")
        test_regular_read_write_ok(base / "t4")
        test_zip_slip_rejected(base / "t5")
        test_zip_absolute_rejected(base / "t6")
        test_zip_normal_extract_ok(base / "t7")
        test_zip_extract_with_dest_prefix_and_delete(base / "t8")
        test_operator_state_rejected(base / "t9")
        test_rpc_rejects_workspace_pointing_at_state()
    print("FS_ISOLATION_OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
