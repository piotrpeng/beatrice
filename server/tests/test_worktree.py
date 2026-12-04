"""worktree.py 生命周期单元测试 — 用临时 git 仓库验证 detect/branches/suggest/create/remove。"""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest

from awb_node.workspace.worktree import (
    WorktreeError,
    create,
    detect,
    list_branches,
    remove,
    restore,
    suggest_name,
    validate_worktree_name,
)


def _git(repo: Path, *args: str) -> None:
    subprocess.run(["git", *args], cwd=str(repo), check=True, capture_output=True, text=True)


@pytest.fixture()
def git_repo(tmp_path: Path) -> Path:
    repo = tmp_path / "repo"
    repo.mkdir()
    _git(repo, "init", "-b", "main")
    _git(repo, "config", "user.email", "t@example.com")
    _git(repo, "config", "user.name", "Tester")
    (repo / "README.md").write_text("hello", encoding="utf-8")
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "init")
    (repo / "feature.txt").write_text("feature", encoding="utf-8")
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "feature")
    return repo


def test_detect_git_repo(git_repo: Path) -> None:
    info = detect(git_repo)
    assert info["git_installed"] is True
    assert info["is_git_repo"] is True
    assert info["is_inside_worktree"] is False
    assert info["current_branch"] == "main"
    assert info["repo_root"] == str(git_repo.resolve())


def test_detect_non_git(tmp_path: Path) -> None:
    plain = tmp_path / "plain"
    plain.mkdir()
    info = detect(plain)
    assert info["git_installed"] is True
    assert info["is_git_repo"] is False
    assert info["repo_root"] is None


def test_detect_inside_worktree(git_repo: Path) -> None:
    meta = create(git_repo, "alpha", "main")
    wt = Path(meta["path"])
    info = detect(wt)
    assert info["is_git_repo"] is True
    assert info["is_inside_worktree"] is True
    assert info["current_branch"] == "kwork/alpha"


def test_restore_reuses_retained_branch_and_commits(git_repo: Path) -> None:
    created = create(git_repo, "restored", "main")
    checkout = Path(created["path"])
    (checkout / "retained.txt").write_text("kept on the worktree branch", encoding="utf-8")
    _git(checkout, "add", "retained.txt")
    _git(checkout, "commit", "-m", "keep worktree change")
    directory = checkout.parent.name
    assert remove(git_repo, "restored", dir_name=directory)
    assert restore(git_repo, "restored", dir_name=directory, apply=False) == {
        "state": "restorable", "branch": "kwork/restored",
    }
    assert not checkout.exists()
    assert restore(git_repo, "restored", dir_name=directory, apply=True) == {
        "state": "present", "branch": "kwork/restored",
    }
    assert (checkout / "retained.txt").read_text(encoding="utf-8") == "kept on the worktree branch"
    assert not (git_repo / "retained.txt").exists()


def test_restore_attaches_path_with_stale_git_registration(git_repo: Path) -> None:
    created = create(git_repo, "stale", "main")
    checkout = Path(created["path"])
    shutil.rmtree(checkout)
    assert restore(git_repo, "stale", dir_name=checkout.parent.name, apply=True) == {
        "state": "present", "branch": "kwork/stale",
    }
    assert (checkout / "README.md").is_file()


def test_restore_rejects_managed_directory_symlink(git_repo: Path, tmp_path: Path) -> None:
    _git(git_repo, "branch", "kwork/elsewhere")
    outside = tmp_path / "outside"
    outside.mkdir()
    directory = ".kwork-worktrees"
    (git_repo / directory).symlink_to(outside, target_is_directory=True)
    with pytest.raises(WorktreeError) as error:
        restore(git_repo, "elsewhere", dir_name=directory, apply=True)
    assert error.value.kind == "fs_path_escape"
    assert not list(outside.iterdir())


def test_list_branches_after_create(git_repo: Path) -> None:
    create(git_repo, "bravo", "main")
    res = list_branches(git_repo)
    assert "kwork/bravo" in res["branches"]
    assert res["current"] == "main"


def test_suggest_name_avoids_taken(git_repo: Path) -> None:
    create(git_repo, "charlie", "main")
    for _ in range(20):
        name = suggest_name(git_repo)
        assert name != "charlie"
        assert validate_worktree_name(name) is None


def test_create_and_remove_roundtrip(git_repo: Path) -> None:
    meta = create(git_repo, "delta", "main")
    wt = Path(meta["path"])
    assert wt.is_dir()
    assert meta["branch"] == "kwork/delta"
    assert wt.parent.name == ".kwork-worktrees"
    assert meta["rel"] == ".kwork-worktrees/delta"
    assert (wt / "README.md").exists()

    removed = remove(git_repo, "delta")
    assert removed is True
    assert not wt.exists()
    # 分支保留(与桌面口径一致: 只删目录, 不带 -D)。
    branches = list_branches(git_repo)["branches"]
    assert "kwork/delta" in branches


def test_create_hands_managed_dir_to_operator_before_git(git_repo: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """root 建的 .kwork-worktrees 要先交给 operator，否则降权的 git worktree add 建不了子目录。"""
    import awb_node.workspace.worktree as wtmod

    events: list[tuple[str, object]] = []
    real_git = wtmod._git

    def fake_chown(path: Path, *, uid: int | None, gid: int | None, mode: int | None = None) -> None:
        events.append(("chown", (Path(path).name, uid, gid)))

    def fake_git(root: Path, *args: str, uid: int | None, gid: int | None, timeout: int = 60):
        if args[:2] == ("worktree", "add"):
            events.append(("git", uid))
        return real_git(root, *args, uid=None, gid=None, timeout=timeout)

    monkeypatch.setattr(wtmod, "chown_path_to_operator", fake_chown)
    monkeypatch.setattr(wtmod, "chown_tree_to_operator", lambda *a, **k: None)
    monkeypatch.setattr(wtmod, "_git", fake_git)
    wtmod.create(git_repo, "echo", "main", uid=4242, gid=4242)
    assert events[:2] == [("chown", (".kwork-worktrees", 4242, 4242)), ("git", 4242)]


def _legacy_worktree(repo: Path, name: str) -> Path:
    """改名前建在 .cindy-worktrees 下的托管 worktree。"""
    wt = repo / ".cindy-worktrees" / name
    subprocess.run(
        ["git", "worktree", "add", "-b", f"kwork/{name}", str(wt), "main"],
        cwd=repo,
        check=True,
        capture_output=True,
    )
    return wt


def test_legacy_worktree_dir_still_removable(git_repo: Path) -> None:
    from awb_node.workspace.worktree import WorktreeError

    wt = _legacy_worktree(git_repo, "golf")
    # 按新目录找不到它；必须带上它实际所在的旧目录。
    assert remove(git_repo, "golf") is True
    assert wt.exists()
    assert remove(git_repo, "golf", dir_name=".cindy-worktrees") is True
    assert not wt.exists()
    with pytest.raises(WorktreeError):
        remove(git_repo, "golf", dir_name="elsewhere")


def test_suggest_name_skips_legacy_dir_names(git_repo: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import awb_node.workspace.worktree as wtmod

    (git_repo / ".cindy-worktrees" / "pensive-lederberg").mkdir(parents=True)
    assert "pensive-lederberg" in wtmod._taken_names(git_repo, uid=None, gid=None)
    assert suggest_name(git_repo) != "pensive-lederberg"


def test_list_branches_in_worktree_reports_its_own_checkout(git_repo: Path) -> None:
    meta = create(git_repo, "hotel", "main")
    assert list_branches(Path(meta["path"]))["current"] == "kwork/hotel"
    assert list_branches(git_repo)["current"] == "main"


def test_create_invalid_name(git_repo: Path) -> None:
    from awb_node.workspace.worktree import WorktreeError

    with pytest.raises(WorktreeError):
        create(git_repo, "../evil", "main")
    with pytest.raises(WorktreeError):
        create(git_repo, "UPPER Case", "main")
    with pytest.raises(WorktreeError):
        create(git_repo, "a--b", "main")


def test_create_missing_source_branch(git_repo: Path) -> None:
    from awb_node.workspace.worktree import WorktreeError

    with pytest.raises(WorktreeError):
        create(git_repo, "echo", "no-such-branch")


def test_detect_subdirectory_and_linked_checkout_have_same_base(git_repo: Path) -> None:
    subdir = git_repo / "packages" / "app"
    subdir.mkdir(parents=True)
    linked = Path(create(git_repo, "linked", "main")["path"])
    main_info = detect(subdir)
    linked_info = detect(linked)
    assert main_info["repo_root"] == str(git_repo.resolve())
    assert linked_info["repo_root"] == str(linked.resolve())
    assert main_info["base_repo_root"] == linked_info["base_repo_root"] == str(git_repo.resolve())


def test_create_from_detached_commit_preserves_actual_checkout(git_repo: Path) -> None:
    _git(git_repo, "checkout", "--detach", "HEAD~1")
    assert detect(git_repo)["current_branch"] is None
    meta = create(git_repo, "detached", "HEAD")
    assert not (Path(meta["path"]) / "feature.txt").exists()


@pytest.mark.parametrize("source", ["-invalid", "bad\nref", ""])
def test_create_rejects_unsafe_source(git_repo: Path, source: str) -> None:
    from awb_node.workspace.worktree import WorktreeError

    with pytest.raises(WorktreeError, match="有效"):
        create(git_repo, "unsafe", source)
    assert not (git_repo / ".kwork-worktrees" / "unsafe").exists()


def test_rpc_detect_preserves_target_checkout_and_main_repository(git_repo: Path) -> None:
    from awb_node.rpc import RpcRouter

    linked = Path(create(git_repo, "rpc-linked", "main")["path"])
    router = RpcRouter(object(), settings=object())
    router._workspace_root = lambda *_: git_repo
    router._savepoint_repo_root = lambda *_: linked
    router._owner_ids = lambda *_: (None, None)
    result = router.worktree_detect(object(), {"workspace": "project", "cwd": ".kwork-worktrees/rpc-linked"})
    assert result["repo_rel"] == ".kwork-worktrees/rpc-linked"
    assert result["base_repo_rel"] == ""
    assert result["current_branch"] == "kwork/rpc-linked"


def test_rpc_nested_repository_create_and_remove(git_repo: Path) -> None:
    from awb_node.rpc import RpcRouter

    workspace = git_repo.parent
    router = RpcRouter(object(), settings=object())
    router._workspace_root = lambda *_: workspace
    router._savepoint_repo_root = lambda *_: git_repo
    router._owner_ids = lambda *_: (None, None)
    router._quota_check = lambda *_: None
    router._quota_invalidate = lambda *_: None
    meta = router.worktree_create(object(), {"workspace": "project", "cwd": "repo", "name": "rpc-nested", "source_branch": "main"})
    assert meta["rel"] == "repo/.kwork-worktrees/rpc-nested"
    assert router.worktree_remove(object(), {"workspace": "project", "cwd": "repo", "name": "rpc-nested", "dir": ".kwork-worktrees"}) == {"removed": True}


def test_validate_worktree_name() -> None:
    assert validate_worktree_name("pensive-lederberg") is None
    assert validate_worktree_name("x") is None
    assert validate_worktree_name("") is not None
    assert validate_worktree_name("UPPER") is not None
    assert validate_worktree_name("a/b") is not None
    assert validate_worktree_name("a--b") is not None
    assert validate_worktree_name("x" * 21) is not None
