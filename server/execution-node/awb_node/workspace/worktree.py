"""Git worktree lifecycle for AWB workspaces (mirrors the desktop workflow).

AWB creates isolated git worktrees at ``<repo>/.kwork-worktrees/<name>`` on
branch ``kwork/<name>``; sessions then run inside the worktree so agent edits
never touch the base checkout.  AWB workspaces live on the
Server, so the same lifecycle runs here against the workspace's real directory:

- ``detect``        — is the workspace a git repo / already inside a worktree
- ``list_branches`` — local branch list + current branch
- ``suggest_name``  — unique adjective-scientist worktree name
- ``create``        — ``git worktree add -b kwork/<name> <ws>/.kwork-worktrees/<name>``
- ``remove``        — remove worktree directory, keep the branch

Worktrees created before the rename live under ``.cindy-worktrees`` /
``.xdt-worktrees``; they are still recognised for naming and removal.

Path safety mirrors the desktop: names must match ``[a-z0-9-]`` (single safe path
segment), worktree paths always stay under one of ``MANAGED_WORKTREE_DIR_NAMES``.
All functions take the workspace root explicitly; RPC layer resolves it from the
workspace name and enforces personal-root containment.
"""

from __future__ import annotations

import os
import re
import subprocess
from pathlib import Path
from typing import Any

from awb_common.ownership import chown_path_to_operator
from awb_node.workspace.fs import FsError, chown_tree_to_operator
from awb_node.git.git_probe import run_git

MANAGED_WORKTREE_DIR_NAME = ".kwork-worktrees"
#: New dir first, then legacy dirs (kept for naming / removal of existing worktrees).
MANAGED_WORKTREE_DIR_NAMES = (MANAGED_WORKTREE_DIR_NAME, ".cindy-worktrees", ".xdt-worktrees")
BRANCH_PREFIX = "kwork"

_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,18}[a-z0-9]$|^[a-z0-9]$")

# 与桌面 nameGenerator 同风格的形容词-名人词表（避免争议人物）。
_ADJECTIVES = (
    "pensive eager jolly silly epic brave calm clever curious dazzling earnest "
    "elegant fierce gentle happy humble inspiring keen lively loyal merry noble "
    "optimistic peaceful proud quirky radiant serene sharp silent sincere steady "
    "stoic sturdy sweet swift tender thoughtful tranquil trusty upbeat vibrant "
    "vigilant warm wise witty zealous amazing bold cheerful".split()
)
_SURNAMES = (
    "lederberg turing lovelace hopper knuth dijkstra ritchie thompson kernighan "
    "torvalds wozniak curie darwin einstein feynman galileo hawking newton "
    "pasteur tesla faraday babbage boole hamilton shannon lamport backus "
    "golomb nash vonneumann wilkes".split()
)


class WorktreeError(Exception):
    def __init__(self, message: str, kind: str = "unknown") -> None:
        super().__init__(message)
        self.kind = kind
        self.message = message


def _git(
    root: Path,
    *args: str,
    uid: int | None,
    gid: int | None,
    timeout: int = 60,
) -> subprocess.CompletedProcess[str]:
    """Run a git command inside the workspace as the operator.

    Never as root: ``.git/config`` in the workspace is fully user-controlled and
    git executes several of its keys. ``git worktree add`` also checks out a
    whole tree — as root every restored file would land root-owned and the
    operator's Claude could no longer write it. Demotion and the env allowlist
    both live in :mod:`git_probe`.
    """
    try:
        proc = run_git(root, list(args), uid=uid, gid=gid, timeout=timeout, text=True)
    except FileNotFoundError:
        raise WorktreeError("git 未安装", "git_not_installed") from None
    except subprocess.TimeoutExpired:
        raise WorktreeError("git 命令超时", "unknown") from None
    if proc.returncode != 0:
        raise WorktreeError((proc.stderr or "").strip() or f"git {' '.join(args)} 失败", "git_error")
    return proc


def validate_worktree_name(name: str) -> str | None:
    """Return an error message if the name is unsafe, else None (desktop parity).

    Desktop requires the *original* name to match ``[a-z0-9][a-z0-9-]{0,18}[a-z0-9]``
    (no upper case, no leading/trailing dash, no double dash, ≤20 chars).
    """
    if not isinstance(name, str):
        return "必须是字符串"
    n = name.strip()
    if not n:
        return "不能为空"
    if len(n) > 20:
        return "不能超过 20 字符"
    if not _NAME_RE.match(n):
        return "只能含小写字母、数字与中划线，且首尾必须为字母或数字"
    if "--" in n:
        return "不能含连续中划线"
    return None


def detect(root: Path, *, uid: int | None = None, gid: int | None = None) -> dict[str, Any]:
    """Probe workspace for git eligibility (desktop DetectCwdResp semantics)."""
    root = Path(root).resolve()
    out: dict[str, Any] = {
        "is_git_repo": False,
        "is_inside_worktree": False,
        "git_installed": True,
        "current_branch": None,
        "repo_root": None,
        "base_repo_root": None,
    }
    try:
        _git(root, "--version", uid=uid, gid=gid)
    except WorktreeError:
        out["git_installed"] = False
        return out

    try:
        proc = _git(root, "rev-parse", "--show-toplevel", uid=uid, gid=gid)
        toplevel = proc.stdout.strip()
        if toplevel:
            out["is_git_repo"] = True
            out["repo_root"] = str(Path(toplevel).resolve())
    except WorktreeError:
        out["is_git_repo"] = False
        return out

    if not out["is_git_repo"]:
        return out

    try:
        proc = _git(root, "rev-parse", "--abbrev-ref", "HEAD", uid=uid, gid=gid)
        branch = proc.stdout.strip()
        if branch and branch != "HEAD":
            out["current_branch"] = branch
    except WorktreeError:
        pass

    try:
        git_dir = _git(root, "rev-parse", "--git-dir", uid=uid, gid=gid).stdout.strip()
        git_common = _git(root, "rev-parse", "--git-common-dir", uid=uid, gid=gid).stdout.strip()
        if git_dir and git_common and git_dir != git_common:
            out["is_inside_worktree"] = True
    except WorktreeError:
        pass
    try:
        listing = _git(root, "worktree", "list", "--porcelain", "-z", uid=uid, gid=gid).stdout
        first = next((entry[9:] for entry in listing.split("\0") if entry.startswith("worktree ")), None)
        out["base_repo_root"] = str(Path(first).resolve()) if first else out["repo_root"]
    except WorktreeError:
        pass
    return out


def list_branches(root: Path, *, uid: int | None = None, gid: int | None = None) -> dict[str, Any]:
    proc = _git(root, "branch", "--format=%(refname:short)", uid=uid, gid=gid)
    branches = [b.strip() for b in proc.stdout.splitlines() if b.strip()]
    current = ""
    try:
        current = _git(root, "rev-parse", "--abbrev-ref", "HEAD", uid=uid, gid=gid).stdout.strip()
    except WorktreeError:
        pass
    return {"branches": branches, "current": current}


def _taken_names(root: Path, *, uid: int | None, gid: int | None) -> set[str]:
    """Worktree names already in use (existing dirs + managed branches)."""
    taken: set[str] = set()
    for dir_name in MANAGED_WORKTREE_DIR_NAMES:
        wt_dir = root / dir_name
        if wt_dir.is_dir():
            for child in wt_dir.iterdir():
                if child.is_dir():
                    taken.add(child.name)
    try:
        proc = _git(root, "branch", "--format=%(refname:short)", uid=uid, gid=gid)
        marker = f"{BRANCH_PREFIX}/"
        for line in proc.stdout.splitlines():
            b = line.strip()
            if b.startswith(marker) and len(b) > len(marker):
                name = b[len(marker):]
                if "/" not in name:
                    taken.add(name)
    except WorktreeError:
        pass
    return taken


def suggest_name(root: Path, *, uid: int | None = None, gid: int | None = None) -> str:
    taken = _taken_names(root, uid=uid, gid=gid)
    idx = 0
    while idx < 10000:
        name = f"{_ADJECTIVES[idx % len(_ADJECTIVES)]}-{_SURNAMES[(idx // len(_ADJECTIVES)) % len(_SURNAMES)]}"
        idx += 1
        if name not in taken:
            return name
    return f"auto-{os.urandom(3).hex()}"


def create(
    root: Path,
    name: str,
    source_branch: str,
    *,
    uid: int | None = None,
    gid: int | None = None,
) -> dict[str, Any]:
    """Create an isolated worktree at ``<root>/.kwork-worktrees/<name>``.

    Mirrors desktop WorktreeManager.createWorktreeInner's guard order:
    detect → source branch check → name collision avoidance → git worktree add.
    ``uid/gid`` (operator identity) are chowned onto the new tree so Claude
    running under isolation can write inside the worktree.
    """
    root = Path(root).resolve()
    cwd_info = detect(root, uid=uid, gid=gid)
    if not cwd_info["git_installed"]:
        raise WorktreeError("git 未安装", "git_not_installed")
    if not cwd_info["is_git_repo"]:
        raise WorktreeError("当前目录不是 git 仓库", "not_a_git_repo")
    if cwd_info["is_inside_worktree"]:
        raise WorktreeError("当前目录已在 git worktree 内，不能在其中再创建 worktree", "unknown")

    name = name.strip()
    if not name:
        name = suggest_name(root)
    err = validate_worktree_name(name)
    if err:
        raise WorktreeError(f"worktree 名称非法: {err}", "unknown")

    taken = _taken_names(root, uid=uid, gid=gid)
    if name in taken:
        raise WorktreeError(f"worktree 名称已存在: {name}", "unknown")

    if not isinstance(source_branch, str) or not source_branch.strip() or source_branch.startswith("-") or any(ord(c) < 32 for c in source_branch):
        raise WorktreeError("源分支必须是有效的分支或提交", "unknown")
    source_branch = source_branch.strip()
    # sourceBranch 必须是本地分支或可解析的 commit-ish。
    if source_branch and source_branch != "HEAD":
        branches = list_branches(root, uid=uid, gid=gid)["branches"]
        if source_branch not in branches:
            try:
                _git(root, "rev-parse", "--verify", "--end-of-options", f"{source_branch}^{{commit}}", uid=uid, gid=gid)
            except WorktreeError:
                raise WorktreeError(f"源分支 {source_branch} 不存在", "unknown") from None

    wt_dir = root / MANAGED_WORKTREE_DIR_NAME
    wt_path = wt_dir / name
    wt_dir.mkdir(parents=True, exist_ok=True)
    # git worktree add 以 operator 身份在 wt_dir 下建目录；root 建的空壳要先交给 operator。
    chown_path_to_operator(wt_dir, uid=uid, gid=gid)
    branch = f"{BRANCH_PREFIX}/{name}"
    # git performs checkout as the operator so the new tree is immediately usable.
    try:
        args = ["worktree", "add", "-b", branch, str(wt_path)]
        if source_branch and source_branch != "HEAD":
            args.append(source_branch)
        _git(root, *args, uid=uid, gid=gid)
    except WorktreeError as e:
        raise WorktreeError(f"git worktree add 失败: {e.message}", "git_error") from None

    # 容器内 root 创建的目录必须交给 operator（isolation 下 Claude 以 operator 运行）。
    chown_tree_to_operator(wt_path, uid=uid, gid=gid)
    return {
        "name": name,
        "branch": branch,
        "path": str(wt_path),
        "rel": f"{MANAGED_WORKTREE_DIR_NAME}/{name}",
        "base_repo": str(root),
    }


def restore(
    root: Path,
    name: str,
    *,
    dir_name: str,
    apply: bool,
    uid: int | None = None,
    gid: int | None = None,
) -> dict[str, Any]:
    """Locate a retained managed branch and optionally attach its original directory."""
    root = root.resolve()
    wt_path = resolve_managed_worktree_path(root, name, dir_name=dir_name)
    expected = root / dir_name / name
    if expected.parent.is_symlink() or expected.is_symlink() or wt_path != expected:
        raise WorktreeError("工作副本路径必须在仓库的托管目录中", "fs_path_escape")
    branches = [f"{prefix}/{name}" for prefix in ("kwork", "cindy", "xdt")]
    if wt_path.exists():
        if not wt_path.is_dir():
            return {"state": "gone"}
        try:
            branch = _git(wt_path, "symbolic-ref", "--short", "HEAD", uid=uid, gid=gid).stdout.strip()
        except WorktreeError:
            return {"state": "gone"}
        return {"state": "present", "branch": branch} if branch in branches else {"state": "gone"}
    if not root.is_dir():
        return {"state": "gone"}
    local_refs = [f"refs/heads/{branch}" for branch in branches]
    origin_refs = [f"refs/remotes/origin/{branch}" for branch in branches]
    refs = set(_git(root, "for-each-ref", "--format=%(refname)", *local_refs, *origin_refs,
                    uid=uid, gid=gid).stdout.splitlines())
    local = [branch for branch, ref in zip(branches, local_refs) if ref in refs]
    remote = [branch for branch, ref in zip(branches, origin_refs) if ref in refs]
    candidates = local or remote
    if len(candidates) != 1:
        return {"state": "gone"}
    branch = candidates[0]
    if not apply:
        return {"state": "restorable", "branch": branch}
    if local:
        registrations = _git(root, "worktree", "list", "--porcelain", "-z", uid=uid, gid=gid).stdout
        stale = False
        for record in registrations.split("\0\0"):
            fields = record.split("\0")
            if f"branch refs/heads/{branch}" not in fields:
                continue
            if fields[0] != f"worktree {wt_path}" or not any(
                field.startswith("prunable ") for field in fields
            ):
                raise WorktreeError("工作副本分支已在其他检出中使用", "git_error")
            stale = True
        # The operator's Git handles a stale registration for this exact path.
        # Do not prune other registrations or remove files in the restore flow.
        flags = ["--force"] if stale else []
        _git(root, "worktree", "add", *flags, str(wt_path), branch, uid=uid, gid=gid)
    else:
        _git(root, "worktree", "add", "--track", "-b", branch, str(wt_path),
             f"refs/remotes/origin/{branch}", uid=uid, gid=gid)
    return {"state": "present", "branch": branch}


def remove(
    root: Path,
    name: str,
    *,
    dir_name: str = MANAGED_WORKTREE_DIR_NAME,
    uid: int | None = None,
    gid: int | None = None,
) -> bool:
    """Remove a managed worktree directory; keep its branch.

    Only removes directories that live under ``<root>/<dir_name>/`` (one of
    ``MANAGED_WORKTREE_DIR_NAMES``) and are real git worktrees. Returns True when
    the directory no longer exists.
    """
    root = Path(root).resolve()
    wt_path = resolve_managed_worktree_path(root, name, dir_name=dir_name)

    if not wt_path.exists():
        try:
            _git(root, "worktree", "prune", uid=uid, gid=gid)
        except WorktreeError:
            pass
        return True

    try:
        _git(root, "worktree", "remove", "--force", str(wt_path), uid=uid, gid=gid)
        return True
    except WorktreeError:
        pass
    # 兜底：注册已被 git 记录为 worktree 时直接移除目录（分支保留）。
    try:
        import shutil

        shutil.rmtree(wt_path)
        try:
            _git(root, "worktree", "prune", uid=uid, gid=gid)
        except WorktreeError:
            pass
        return not wt_path.exists()
    except OSError:
        raise WorktreeError("worktree 目录移除失败", "unknown") from None


def resolve_managed_worktree_path(
    root: Path, name: str, *, dir_name: str = MANAGED_WORKTREE_DIR_NAME
) -> Path:
    """Resolve and validate a managed worktree path under one of the managed dirs."""
    root = Path(root).resolve()
    if dir_name not in MANAGED_WORKTREE_DIR_NAMES:
        raise WorktreeError(f"不是托管的 worktree 目录: {dir_name}", "unknown")
    name = name.strip()
    err = validate_worktree_name(name)
    if err:
        raise WorktreeError(f"worktree 名称非法: {err}", "unknown")
    wt_path = (root / dir_name / name).resolve()
    try:
        wt_path.relative_to((root / dir_name).resolve())
    except ValueError:
        raise WorktreeError("worktree 路径越界", "unknown") from None
    return wt_path
