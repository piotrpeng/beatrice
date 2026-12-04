"""Node-side workspace savepoints for AWB Codex file rewind.

Codex has no native file checkpoint (unlike Claude's SDK ``rewindFiles``), so the
product layer provides git savepoints. Locally that lives in the desktop's
``main/git-snapshot`` modules and runs git against the user's own disk. For an
AWB session the workspace is on the node instead, so the same semantics run
here: a hidden per-session ref chain of worktree snapshots, taken with plumbing
only so HEAD / the branch / the user's index / the worktree are never touched.

Design constraints this module inherits from the local implementation:

* **Plumbing only.** ``read-tree`` + ``add -A`` into a *temporary* index,
  ``write-tree``, ``commit-tree``, ``update-ref``. No ``stash``/``commit`` on the
  user's branch, no checkout of HEAD.
* **Operator identity.** Every git process runs demoted to the operator's
  uid/gid and with the deny-by-default env from :mod:`git_probe`. The temp index
  lives under the operator's ``state`` dir (operator-owned, and already fenced
  out of workspace scans by ``fs.assert_not_operator_state``).
* **Server owns argv and env.** The RPC surface takes semantic parameters
  (session, kind, anchor, paths) and never accepts raw argv or env from the
  client — widening the review panel's ``git_exec`` allowlist with plumbing
  commands, or letting the client set ``GIT_*``, would both be security-relevant
  changes this feature does not need.

Trailer format is the same ``X-Kwork-*`` block the desktop writes
(``main/git-snapshot/snapshotTrailers.ts``), so the planner on the desktop can
parse node-produced chains with the existing parser.
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import tempfile
import threading
from pathlib import Path
from typing import Any

from awb_common.isolation import IsolationError, operator_identity, spawn_as_operator
from awb_common.store.types import Operator
from awb_node.git.git_probe import run_git

#: Hidden ref namespace. Outside refs/heads and refs/tags, so clone / push /
#: git log never carry savepoints; the user's branch history stays clean.
REF_NAMESPACE = "refs/kwork/savepoints/"

#: Snapshot kinds the desktop planner understands. Kept identical to
#: ``SNAPSHOT_KIND_VALUES`` in snapshotTrailers.ts — a kind the planner does not
#: know is skipped rather than mis-read, but writing an unknown one would make
#: the chain unreadable, so reject at the boundary.
VALID_KINDS = frozenset(
    {
        "turn-start",
        "before-edit",
        "after-edit",
        "manual",
        "pre-rollback",
        "rewind-blocked",
        "rollback",
        "rollback-undo",
    }
)

#: Session ids are embedded into a refname; keep them to the character set git
#: accepts and the desktop validates (``SAFE_SESSION_ID_RE``).
_SAFE_SESSION_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")

TRAILER_PREFIX = "X-Kwork"

#: Fixed identity so savepoint commits never depend on the operator's gitconfig
#: (mirrors SHADOW_IDENTITY_ENV on the desktop).
_IDENTITY_ENV = {
    "GIT_AUTHOR_NAME": "Kwork",
    "GIT_AUTHOR_EMAIL": "savepoint@kwork.local",
    "GIT_COMMITTER_NAME": "Kwork",
    "GIT_COMMITTER_EMAIL": "savepoint@kwork.local",
}

#: Git state markers that mean a merge/rebase is mid-flight. Snapshotting then
#: would record a half-applied tree; the local coordinator fails closed too.
_BLOCKED_STATE_MARKERS = (
    "MERGE_HEAD",
    "rebase-merge",
    "rebase-apply",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
)

_GIT_TIMEOUT_SEC = 120.0
_team_git_settings: Any = None


def configure_team_git(settings: Any) -> None:
    global _team_git_settings
    _team_git_settings = settings


def _team_scope(root: Path, op: Operator) -> Any:
    from awb_node.team.repos import platform_git_scope

    if _team_git_settings is None:
        raise SavepointError("Team Git sandbox is unavailable", "team_git_scope_unavailable")
    try:
        if root != root.resolve(strict=True):
            raise ValueError("Team Git workspace must be a canonical path")
        return platform_git_scope(_team_git_settings, op, root)
    except (ValueError, OSError, IsolationError) as error:
        raise SavepointError(str(error), "team_git_scope_unavailable") from error


def _run_team(
    root: Path, args: list[str], op: Operator, extra_env: dict[str, str], stdin: bytes | None,
) -> subprocess.CompletedProcess[bytes]:
    from awb_node.team.repos import published_view_path, scoped_git_env

    scope = _team_scope(root, op)
    env = {**scoped_git_env(_team_git_settings, op, scope), **extra_env}
    command = ["git", *args]
    published = published_view_path(_team_git_settings, op, scope.cwd)
    try:
        proc = spawn_as_operator(
            _team_git_settings, op, command, cwd=scope.cwd, env=env, scoped_root=scope.root,
            scoped_team_git_objects=published if published.is_dir() else None, include_agent_tools=False, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            new_session=False,
        )
    except (OSError, IsolationError) as error:
        raise SavepointError(str(error), "team_git_scope_unavailable") from error
    try:
        stdout, stderr = proc.communicate(stdin, timeout=_GIT_TIMEOUT_SEC)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.communicate()
        raise
    return subprocess.CompletedProcess(command, proc.returncode, stdout, stderr)


#: One savepoint-chain writer at a time per (repo, session): the RPC layer runs
#: every request on a pool thread (``_dispatch_rpc``), so two concurrent
#: captures for the same session would otherwise both read the same chain tip
#: and race on ``update-ref``, silently dropping whichever commit-tree the
#: loser produced. Mirrors ``git_exec._write_lock``'s per-repo table.
_chain_locks: dict[str, threading.Lock] = {}
_chain_locks_guard = threading.Lock()

#: How many times to retry a CAS-losing update-ref before giving up.
_CAS_RETRIES = 3


def _chain_lock(root: Path, session_id: str) -> threading.Lock:
    key = f"{root}:{session_id}"
    with _chain_locks_guard:
        lock = _chain_locks.get(key)
        if lock is None:
            lock = threading.Lock()
            _chain_locks[key] = lock
        return lock


#: 每个 (仓库, 会话) 一份常驻的快照索引：同一会话的快照串行用它（见 :func:`_staged_tree`）
_index_locks: dict[str, threading.Lock] = {}
#: 多久没用的快照索引删掉（会话结束后没人再拍快照）
_INDEX_IDLE_SEC = 7 * 86400


def _index_lock(key: str) -> threading.Lock:
    with _chain_locks_guard:
        return _index_locks.setdefault(key, threading.Lock())


def _cas_update_ref(root: Path, op: Operator, sid: str, commit: str, parent: str | None) -> bool:
    """``update-ref <ref> <new> <old>``: only lands if the ref is still at ``parent``.

    Empty ``old`` means "the ref must not exist yet" — same convention as the
    desktop's ``commitTreeToSavepointRef`` (``gitSnapshotService.ts``).
    """
    proc = _run(root, ["update-ref", _ref_for(sid), commit, parent or ""], op=op)
    return proc.returncode == 0

#: Trailers are continuation-folded with a leading space, like git trailer blocks.
_TRAILER_RE = re.compile(r"^X-Kwork-([A-Za-z0-9]+):\s?(.*)$")


class SavepointError(RuntimeError):
    """Carries a stable code for the RPC layer to surface."""

    def __init__(self, message: str, code: str = "savepoint_error") -> None:
        super().__init__(message)
        self.message = message
        self.code = code


def _require_session_id(session_id: Any) -> str:
    s = str(session_id or "").strip()
    if not _SAFE_SESSION_ID_RE.match(s):
        raise SavepointError("session id is not a valid savepoint ref component", "bad_params")
    return s


def _ref_for(session_id: str) -> str:
    return f"{REF_NAMESPACE}{session_id}"


def _identity(op: Operator) -> tuple[int | None, int | None]:
    """(uid, gid) to demote git to, or (None, None) when the host has no POSIX
    identity (unit tests, non-POSIX) — same degradation as :mod:`git_probe`."""
    try:
        ident = operator_identity(op)
    except IsolationError:
        return None, None
    return ident.unix_uid, ident.unix_gid


def _run(
    root: Path,
    args: list[str],
    *,
    op: Operator,
    extra_env: dict[str, str] | None = None,
    stdin: bytes | None = None,
) -> subprocess.CompletedProcess[bytes]:
    env = dict(_IDENTITY_ENV)
    if extra_env:
        env.update(extra_env)
    try:
        if getattr(op, "kind", None) == "ai":
            return _run_team(root, args, op, env, stdin)
        uid, gid = _identity(op)
        return run_git(
            root,
            args,
            uid=uid,
            gid=gid,
            timeout=_GIT_TIMEOUT_SEC,
            stdin=stdin,
            extra_env=env,
        )
    except subprocess.TimeoutExpired as exc:
        if extra_env and "GIT_INDEX_FILE" in extra_env:
            # subprocess.run 已经杀死并等待 git。只清它写入的专用索引锁，否则重试会一直报 index.lock exists。
            Path(extra_env["GIT_INDEX_FILE"] + ".lock").unlink(missing_ok=True)
        raise SavepointError(f"git {args[0]} timed out after {exc.timeout:g}s in {root}", "git_timeout") from exc


def _run_ok(
    root: Path,
    args: list[str],
    *,
    op: Operator,
    extra_env: dict[str, str] | None = None,
    what: str = "git",
    stdin: bytes | None = None,
) -> bytes:
    proc = _run(root, args, op=op, extra_env=extra_env, stdin=stdin)
    if proc.returncode != 0:
        stderr = (proc.stderr or b"").decode("utf-8", "replace").strip()
        raise SavepointError(f"{what} failed: {stderr or 'git exited ' + str(proc.returncode)}", "git_error")
    return proc.stdout or b""


def _state_dir(op: Operator, root: Path) -> Path:
    """Operator-owned scratch dir for temporary indexes.

    Under ``personal_root/state`` — the same tree ``fs.assert_not_operator_state``
    fences out of every workspace read, so a leftover temp index can never show up
    as a workspace file.
    """
    if getattr(op, "kind", None) == "ai":
        return _team_scope(root, op).state
    d = Path(op.personal_root) / "state" / "kwork-savepoints"
    d.mkdir(parents=True, exist_ok=True)
    try:
        if op.unix_uid is not None and op.unix_gid is not None:
            os.chown(d, int(op.unix_uid), int(op.unix_gid))
        os.chmod(d, 0o700)
    except OSError:
        pass
    return d


def _ensure_ready(root: Path, op: Operator) -> None:
    """Verify the workspace is a usable git repo and no merge/rebase is mid-flight."""
    proc = _run(root, ["rev-parse", "--is-inside-work-tree"], op=op)
    if proc.returncode != 0 or (proc.stdout or b"").strip() != b"true":
        raise SavepointError("workspace is not a git repository", "not_a_git_repo")

    # ``git rev-parse --git-path <marker>`` resolves inside the real git dir even
    # for a linked worktree, where .git is a file.
    paths = _run(
        root,
        ["rev-parse", *[part for marker in _BLOCKED_STATE_MARKERS for part in ("--git-path", marker)]],
        op=op,
    )
    if paths.returncode != 0:
        raise SavepointError("could not resolve repository state paths", "blocked_git_state")
    resolved_paths = os.fsdecode((paths.stdout or b"").removesuffix(b"\n")).split("\n")
    if len(resolved_paths) != len(_BLOCKED_STATE_MARKERS) or any(
        Path(resolved).name != marker
        for marker, resolved in zip(_BLOCKED_STATE_MARKERS, resolved_paths)
    ):
        # A linked worktree's Git directory can contain a literal newline.
        # Individual calls can distinguish it from the record separator.
        resolved_paths = []
        for marker in _BLOCKED_STATE_MARKERS:
            resolved = _run(root, ["rev-parse", "--git-path", marker], op=op)
            if resolved.returncode != 0 or not resolved.stdout:
                raise SavepointError("could not resolve repository state paths", "blocked_git_state")
            resolved_paths.append(os.fsdecode(resolved.stdout.removesuffix(b"\n")))
    for marker, resolved_path in zip(_BLOCKED_STATE_MARKERS, resolved_paths):
        marker_path = Path(resolved_path)
        if not marker_path.is_absolute():
            marker_path = root / marker_path
        if marker_path.exists():
            raise SavepointError(
                f"repository has an in-progress git operation ({marker})", "blocked_git_state"
            )


def _head_commit_or_none(root: Path, op: Operator) -> str | None:
    proc = _run(root, ["rev-parse", "--verify", "--quiet", "HEAD"], op=op)
    if proc.returncode != 0:
        return None
    sha = (proc.stdout or b"").decode().strip()
    return sha or None


def _current_branch(root: Path, op: Operator) -> str | None:
    proc = _run(root, ["rev-parse", "--abbrev-ref", "HEAD"], op=op)
    if proc.returncode != 0:
        return None
    name = (proc.stdout or b"").decode().strip()
    return name if name and name != "HEAD" else None


def savepoint_tip(root: Path, op: Operator, session_id: str) -> str | None:
    """Current tip commit of the session's chain, or None when absent."""
    proc = _run(root, ["rev-parse", "--verify", "--quiet", _ref_for(session_id)], op=op)
    if proc.returncode != 0:
        return None
    sha = (proc.stdout or b"").decode().strip()
    return sha or None


def build_trailer_block(meta: dict[str, Any]) -> str:
    """Serialize snapshot metadata into the ``X-Kwork-*`` trailer block.

    Field set and order mirror ``buildTrailerBlock`` in snapshotTrailers.ts so
    both the desktop parser and any human reading ``git log`` see one format.
    """
    keys = [
        ("Session", "sessionId"),
        ("Kind", "kind"),
        ("Anchor", "anchor"),
        ("RollbackId", "rollbackId"),
        ("RollbackTarget", "rollbackTarget"),
        ("Reverts", "reverts"),
        ("ProtectRef", "protectRef"),
        ("Branch", "branch"),
        ("BaseHead", "baseHead"),
        ("Baseline", "baselineCommit"),
        ("PreRollback", "preRollbackCommit"),
    ]
    lines: list[str] = []
    for key, field in keys:
        value = meta.get(field)
        if value is None or value == "" or value == []:
            continue
        if isinstance(value, (list, tuple)):
            value = ",".join(str(v) for v in value)
        lines.append(f"{TRAILER_PREFIX}-{key}: {value}")
    return "\n".join(lines)


def parse_trailer_block(message: str) -> tuple[str, dict[str, str]]:
    """Split a commit message into (label, trailer fields).

    Trailers are the trailing run of ``X-Kwork-*`` lines plus their folded
    continuation lines; everything before them is the human label.
    """
    lines = message.splitlines()

    def is_trailerish(line: str) -> bool:
        return line.startswith(f"{TRAILER_PREFIX}-") or line.startswith((" ", "\t"))

    idx = len(lines)
    while idx > 0 and (is_trailerish(lines[idx - 1]) or lines[idx - 1].strip() == ""):
        idx -= 1

    fields: dict[str, str] = {}
    last_key: str | None = None
    for line in lines[idx:]:
        m = _TRAILER_RE.match(line)
        if m:
            last_key = m.group(1)
            fields[last_key] = m.group(2).strip()
        elif line.startswith((" ", "\t")) and last_key:
            fields[last_key] = f"{fields[last_key]} {line.strip()}".strip()
    label = "\n".join(lines[:idx]).strip()
    return label, fields


def _commit_parent_count(root: Path, op: Operator, commit: str) -> int:
    out = _run_ok(root, ["rev-list", "--parents", "-n", "1", commit], op=op, what="rev-list")
    return max(0, len(out.split()) - 1)


def register_snapshot(root: Path, op: Operator, *, session_id: str, source_commit: str,
                      kind: str, anchor: str) -> dict[str, Any]:
    """Register an already trusted tree in a different conversation namespace."""
    sid = _require_session_id(session_id)
    if kind not in VALID_KINDS or not re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", source_commit):
        raise SavepointError("invalid snapshot registration", "bad_params")
    _ensure_ready(root, op)
    tree = _run_ok(root, ["rev-parse", f"{source_commit}^{{tree}}"], op=op).decode().strip()
    message = "Conversation snapshot\n\n" + build_trailer_block({
        "sessionId": sid, "kind": kind, "anchor": anchor})
    with _chain_lock(root.resolve(), sid):
        for _ in range(_CAS_RETRIES):
            parent = savepoint_tip(root, op, sid)
            args = ["commit-tree", tree, *(["-p", parent] if parent else [])]
            commit = _run_ok(root, args, op=op, stdin=message.encode()).decode().strip()
            if _cas_update_ref(root, op, sid, commit, parent):
                return {"commit": commit, "tree": tree}
    raise SavepointError("snapshot registration changed concurrently", "git_error")


def capture(
    root: Path,
    op: Operator,
    *,
    session_id: str,
    kind: str,
    label: str = "",
    anchor: str | None = None,
    baseline_commit: str | None = None,
    extra_meta: dict[str, Any] | None = None,
    skip_if_tree_equals: str | None = None,
) -> dict[str, Any]:
    """Write one worktree snapshot onto the session's hidden ref chain.

    Returns ``{"commit": <sha|None>, "tree": <sha>, "skipped": bool}``. ``commit``
    is None when ``skip_if_tree_equals`` matched — the chain is unchanged.

    Plumbing only: the session's own index (kept between captures, see
    :func:`_staged_tree`) is reset to HEAD, the worktree is staged into it, and
    the resulting tree is committed with ``commit-tree``. HEAD, the current
    branch, the user's index and the worktree are all untouched.
    """
    sid = _require_session_id(session_id)
    if kind not in VALID_KINDS:
        raise SavepointError(f"unknown snapshot kind: {kind}", "bad_params")
    if isinstance(skip_if_tree_equals, str) and re.search(r"[^0-9a-fA-F]", skip_if_tree_equals.strip()):
        raise SavepointError("baseline must be a commit sha", "bad_params")

    _ensure_ready(root, op)
    root = root.resolve()

    head = _head_commit_or_none(root, op)
    branch = _current_branch(root, op) if head else None

    tree = _staged_tree(root, op, sid, head)
    if skip_if_tree_equals:
        base_proc = _run(root, ["rev-parse", f"{skip_if_tree_equals.strip()}^{{tree}}"], op=op)
        if base_proc.returncode == 0:
            base_tree = (base_proc.stdout or b"").decode().strip()
            if base_tree and base_tree == tree:
                return {"commit": None, "tree": tree, "skipped": True}

    meta: dict[str, Any] = {
        "sessionId": sid,
        "kind": kind,
        **({"anchor": anchor} if anchor else {}),
        **(extra_meta or {}),
    }
    if branch:
        meta["branch"] = branch
    if head:
        meta["baseHead"] = head
    if baseline_commit:
        meta["baselineCommit"] = baseline_commit

    message = f"{label or kind}\n\n{build_trailer_block(meta)}"

    # Read-tip -> commit-tree -> update-ref must be one atomic step: two
    # concurrent captures for the same session (turn-end and the next
    # turn-start commonly overlap) must not both build on the same parent
    # and have the loser's commit vanish from the chain.
    with _chain_lock(root, sid):
        for _attempt in range(_CAS_RETRIES):
            parent = savepoint_tip(root, op, sid)
            commit_args = ["commit-tree", tree]
            if parent:
                commit_args += ["-p", parent]
            commit_args += ["-m", message]
            commit = _run_ok(root, commit_args, op=op, what="commit-tree").decode().strip()
            if not commit:
                raise SavepointError("commit-tree produced no commit", "git_error")
            if _cas_update_ref(root, op, sid, commit, parent):
                return {"commit": commit, "tree": tree, "skipped": False}
        raise SavepointError("savepoint chain tip changed concurrently", "savepoint_conflict")


def _staged_tree(root: Path, op: Operator, sid: str, head: str | None) -> str:
    """把工作树整棵 stage 进这个会话自己的索引，返回树对象。HEAD、当前分支、用户的索引和工作树都不动。

    索引在两次快照之间留着：``read-tree -m HEAD`` 换成 HEAD 的内容，内容没变的路径保留上次的文件状态（大小、修改
    时间），``add -A`` 就只重读改过的文件。每次都从空索引起步的话，整个仓库的文件每次都要重新读一遍、算哈希。
    """
    import hashlib

    state = _state_dir(op, root)
    name = "sp-index-" + hashlib.sha256(f"{root}\0{sid}".encode()).hexdigest()[:24]
    index_path = state / name
    extra_env = {"GIT_INDEX_FILE": str(index_path)}
    with _index_lock(name):
        if not head:
            # Unborn HEAD: start from an empty index so `add -A` records every file.
            _run_ok(root, ["read-tree", "--empty"], op=op, extra_env=extra_env, what="read-tree")
        elif not index_path.exists() or _run(root, ["read-tree", "-m", head], op=op, extra_env=extra_env).returncode:
            index_path.unlink(missing_ok=True)  # 没有或读不了（损坏、半截）：从 HEAD 重新起一份
            _run_ok(root, ["read-tree", head], op=op, extra_env=extra_env, what="read-tree")
        # `add -A` honours .gitignore, so node_modules / build output stay out.
        # It also records nested repos as gitlinks (submodule semantics) — the
        # same thing the local snapshot does.
        _run_ok(root, ["add", "-A"], op=op, extra_env=extra_env, what="add")
        tree = _run_ok(root, ["write-tree"], op=op, extra_env=extra_env, what="write-tree").decode().strip()
    if not tree:
        raise SavepointError("write-tree produced no tree", "git_error")
    _prune_indexes(state, keep=name)
    return tree


def _prune_indexes(state: Path, *, keep: str) -> None:
    import time

    cutoff = time.time() - _INDEX_IDLE_SEC
    for entry in state.glob("sp-index-*"):
        try:
            if entry.name != keep and entry.stat().st_mtime < cutoff:
                entry.unlink()
        except OSError:
            continue


def list_savepoints(root: Path, op: Operator, session_id: str) -> list[dict[str, Any]]:
    """Walk the session's savepoint chain, newest first.

    Reads ``refs/kwork/savepoints/<sessionId>`` and its parents, returning only
    commits carrying our trailer block (a foreign commit on the chain is skipped
    rather than mis-reported as a savepoint).
    """
    sid = _require_session_id(session_id)
    _ensure_ready(root, op)
    root = root.resolve()

    tip = savepoint_tip(root, op, sid)
    if not tip:
        return []

    # NUL-delimited fields keep multiline/folded trailers intact; one Git process
    # returns messages and parent lists for the complete first-parent chain.
    out = _run_ok(
        root,
        ["log", "--first-parent", "--no-show-signature", "-z", "--format=%H%x00%P%x00%B", tip],
        op=op,
        what="log",
    ).decode("utf-8", "replace")
    records = out.split("\0")

    entries: list[dict[str, Any]] = []
    for index in range(0, len(records) - 2, 3):
        commit, parents, message = records[index:index + 3]
        label, fields = parse_trailer_block(message)
        if fields.get("Session") != sid or not fields.get("Kind"):
            continue
        entry: dict[str, Any] = {
            "commit": commit,
            "kind": fields["Kind"],
            "label": label,
            "parentCount": len(parents.split()),
        }
        optional = {
            "Anchor": "anchor",
            "RollbackId": "rollbackId",
            "RollbackTarget": "rollbackTarget",
            "ProtectRef": "protectRef",
            "Branch": "branch",
            "BaseHead": "baseHead",
            "Baseline": "baselineCommit",
            "PreRollback": "preRollbackCommit",
        }
        for trailer_key, field in optional.items():
            if fields.get(trailer_key):
                entry[field] = fields[trailer_key]
        if fields.get("Reverts"):
            entry["reverts"] = [c for c in fields["Reverts"].split(",") if c]
        entries.append(entry)
    return entries


def _nearest_existing_ancestor(root: Path, path: Path) -> Path | None:
    cur = path.parent
    while True:
        if cur.exists() or cur.is_symlink():
            return cur
        if cur == cur.parent:
            return None
        cur = cur.parent


def _assert_inside_repo(root: Path, path: Path) -> None:
    """Refuse a path whose nearest existing ancestor resolves outside the repo.

    ``git checkout-index`` follows a symlinked parent when it creates leading
    directories, so a workspace symlink pointing out of the tree could otherwise
    turn a restore into a write somewhere else entirely. The local executor has
    the same fence (``nearestExistingAncestorEscapes``).
    """
    ancestor = _nearest_existing_ancestor(root, path)
    if ancestor is None:
        return
    resolved = Path(os.path.realpath(ancestor))
    root_real = Path(os.path.realpath(root))
    if resolved != root_real and root_real not in resolved.parents:
        raise SavepointError(
            f"refusing to touch {path.relative_to(root)}: its parent escapes the workspace",
            "path_escapes_repo",
        )


def _tree_paths(root: Path, op: Operator, commit: str, paths: list[str]) -> set[str]:
    """Which of ``paths`` exist in ``commit``'s tree (file/symlink/gitlink)."""
    if not paths:
        return set()
    present: set[str] = set()
    # Chunk to stay well under argv limits on a wide rewind.
    for i in range(0, len(paths), 100):
        chunk = paths[i : i + 100]
        out = _run_ok(
            root,
            ["ls-tree", "-z", "--name-only", commit, "--", *[f":(literal){p}" for p in chunk]],
            op=op,
            what="ls-tree",
        )
        for raw in out.split(b"\0"):
            if raw:
                present.add(raw.decode("utf-8", "replace"))
    return present


def diff_worktree_vs_commit(root: Path, op: Operator, target_commit: str) -> dict[str, Any]:
    """What a restore to ``target_commit`` would change, with line counts.

    Returns ``{"paths": [...], "insertions": N, "deletions": N}`` — the restore
    set for a rewind (every path whose content or existence differs) plus the
    line totals the rewind preview shows the user.

    Computed by writing the worktree into a temporary index (``add -A``, so
    .gitignore is honoured exactly as it was when the snapshot was taken) and
    diffing that tree against the target. Direction is worktree → target, i.e.
    the direction the rewind will actually apply, so the counts need no
    swapping. Binary files come back as ``-``/``-`` and contribute 0.
    """
    _ensure_ready(root, op)
    root = root.resolve()

    proc = _run(root, ["rev-parse", f"{target_commit}^{{commit}}"], op=op)
    if proc.returncode != 0:
        raise SavepointError(f"target commit not found: {target_commit}", "bad_params")
    target = (proc.stdout or b"").decode().strip()

    fd, index_path = tempfile.mkstemp(prefix="sp-diff-", dir=str(_state_dir(op, root)))
    os.close(fd)
    os.unlink(index_path)
    extra_env = {"GIT_INDEX_FILE": index_path}
    try:
        _run_ok(root, ["read-tree", "--empty"], op=op, extra_env=extra_env, what="read-tree")
        _run_ok(root, ["add", "-A"], op=op, extra_env=extra_env, what="add")
        worktree_tree = _run_ok(
            root, ["write-tree"], op=op, extra_env=extra_env, what="write-tree"
        ).decode().strip()
        if not worktree_tree:
            raise SavepointError("write-tree produced no tree", "git_error")
        out = _run_ok(
            root,
            ["diff-tree", "-r", "--numstat", "--no-renames", "-z", worktree_tree, target],
            op=op,
            what="diff-tree",
        )
        # Each record is `added \t deleted \t path \0`. Splitting on the first two
        # tabs (not on every tab) keeps paths that themselves contain tabs intact
        # — `-z` suppresses git's quoting, so the path is the literal remainder.
        paths: list[str] = []
        insertions = 0
        deletions = 0
        for record in out.decode("utf-8", "replace").split("\0"):
            if not record:
                continue
            parts = record.split("\t", 2)
            if len(parts) != 3:
                continue
            added_raw, deleted_raw, path = parts
            if not path:
                continue
            paths.append(path)
            insertions += _parse_numstat(added_raw)
            deletions += _parse_numstat(deleted_raw)
        return {"paths": paths, "insertions": insertions, "deletions": deletions}
    finally:
        try:
            os.unlink(index_path)
        except OSError:
            pass


def _parse_numstat(value: str) -> int:
    """A numstat column as an int; ``-`` (binary) and anything unparsable are 0."""
    try:
        n = int(value)
    except (TypeError, ValueError):
        return 0
    return n if n > 0 else 0


def restore_paths(
    root: Path,
    op: Operator,
    *,
    session_id: str,
    target_commit: str,
    paths: list[str] | None = None,
) -> dict[str, Any]:
    """Rewrite the worktree so ``paths`` match ``target_commit``'s tree.

    ``paths=None`` restores everything that differs from the target (the rewind
    case); an explicit list is used when the caller already knows the scope.

    Files present in the target are checked out from it; files absent from the
    target are removed (the target turn did not have them). The operator's index
    is never touched, so ``git status`` keeps telling the truth.

    Deletions run before the checkout: a turn that replaced a directory with a
    file makes the reverse delete the file and recreate its former children —
    deleting afterwards would wipe what was just restored.
    """
    sid = _require_session_id(session_id)
    _ensure_ready(root, op)
    root = root.resolve()

    proc = _run(root, ["rev-parse", f"{target_commit}^{{commit}}"], op=op)
    if proc.returncode != 0:
        raise SavepointError(f"target commit not found: {target_commit}", "bad_params")
    target = (proc.stdout or b"").decode().strip()

    if paths is None:
        raw_paths = diff_worktree_vs_commit(root, op, target)["paths"]
    else:
        raw_paths = list(paths)

    clean_paths = [p.replace("\\", "/").lstrip("/") for p in raw_paths if p and not p.startswith("/")]
    clean_paths = [p for p in clean_paths if p and ".." not in Path(p).parts and p != ".git"]
    if not clean_paths:
        return {"restored": [], "deleted": []}

    present = _tree_paths(root, op, target, clean_paths)

    # Every path must pass the fence before anything is written: the contract is
    # "reported success ⇒ all affected paths match the target".
    for rel in clean_paths:
        _assert_inside_repo(root, root / rel)

    to_delete = [p for p in clean_paths if p not in present]
    to_restore = [p for p in clean_paths if p in present]

    deleted: list[str] = []
    for rel in to_delete:
        abs_path = root / rel
        if abs_path.is_symlink() or abs_path.exists():
            try:
                if abs_path.is_dir() and not abs_path.is_symlink():
                    shutil.rmtree(abs_path)
                else:
                    abs_path.unlink()
                deleted.append(rel)
            except FileNotFoundError:
                pass
        # prune now-empty parents so a removed file does not leave an empty dir
        parent = abs_path.parent
        while parent != root and parent.is_dir():
            try:
                next(parent.iterdir())
                break
            except StopIteration:
                parent.rmdir()
                parent = parent.parent
            except OSError:
                break

    # A turn may have replaced a file with a directory; checkout-index cannot
    # write a blob over a directory, so clear such collisions first (their
    # contents are recoverable from the pre-rollback savepoint).
    for rel in to_restore:
        abs_path = root / rel
        if abs_path.is_dir() and not abs_path.is_symlink():
            shutil.rmtree(abs_path)

    restored: list[str] = []
    if to_restore:
        fd, index_path = tempfile.mkstemp(prefix="sp-restore-", dir=str(_state_dir(op, root)))
        os.close(fd)
        os.unlink(index_path)
        extra_env = {"GIT_INDEX_FILE": index_path}
        try:
            _run_ok(root, ["read-tree", target], op=op, extra_env=extra_env, what="read-tree")
            # --stdin with NUL separation takes the paths literally: no pathspec
            # magic, and spaces / leading dashes in file names need no quoting.
            for i in range(0, len(to_restore), 100):
                chunk = to_restore[i : i + 100]
                _run_ok(
                    root,
                    ["checkout-index", "-f", "-z", "--stdin"],
                    op=op,
                    extra_env=extra_env,
                    what="checkout-index",
                    stdin=b"\0".join(p.encode("utf-8") for p in chunk) + b"\0",
                )
                restored.extend(chunk)
        finally:
            try:
                os.unlink(index_path)
            except OSError:
                pass

    return {"restored": restored, "deleted": deleted}


def marker(
    root: Path,
    op: Operator,
    *,
    session_id: str,
    kind: str,
    label: str = "",
    anchor: str | None = None,
    extra_meta: dict[str, Any] | None = None,
) -> str | None:
    """Append a metadata-only commit to the chain, reusing the tip's tree.

    Gap and rollback records carry no worktree bytes; a marker whose tree
    matched the worktree would otherwise masquerade as a real snapshot. An empty
    chain gets the empty tree so a first-turn gap survives later savepoints —
    otherwise the planner would never see it and a rewind to the first message
    would silently keep that turn's file changes.
    """
    sid = _require_session_id(session_id)
    if kind not in VALID_KINDS:
        raise SavepointError(f"unknown snapshot kind: {kind}", "bad_params")
    _ensure_ready(root, op)
    root = root.resolve()

    head = _head_commit_or_none(root, op)
    branch = _current_branch(root, op) if head else None
    meta: dict[str, Any] = {
        "sessionId": sid,
        "kind": kind,
        **({"anchor": anchor} if anchor else {}),
        **(extra_meta or {}),
    }
    if branch:
        meta["branch"] = branch
    if head:
        meta["baseHead"] = head
    message = f"{label or kind}\n\n{build_trailer_block(meta)}"

    # Same chain-tip race as capture(): the tree a marker reuses depends on the
    # parent it reads, so read-tip -> commit-tree -> update-ref is one step.
    with _chain_lock(root, sid):
        for _attempt in range(_CAS_RETRIES):
            parent = savepoint_tip(root, op, sid)
            if parent:
                proc = _run(root, ["rev-parse", f"{parent}^{{tree}}"], op=op)
                if proc.returncode != 0:
                    return None
                tree = (proc.stdout or b"").decode().strip()
            else:
                fd, index_path = tempfile.mkstemp(prefix="sp-empty-", dir=str(_state_dir(op, root)))
                os.close(fd)
                os.unlink(index_path)
                try:
                    tree = _run_ok(
                        root,
                        ["write-tree"],
                        op=op,
                        extra_env={"GIT_INDEX_FILE": index_path},
                        what="write-tree",
                    ).decode().strip()
                except SavepointError:
                    return None
                finally:
                    try:
                        os.unlink(index_path)
                    except OSError:
                        pass
            if not tree:
                return None

            commit_args = ["commit-tree", tree]
            if parent:
                commit_args += ["-p", parent]
            commit_args += ["-m", message]
            commit = _run_ok(root, commit_args, op=op, what="commit-tree").decode().strip()
            if not commit:
                return None
            if _cas_update_ref(root, op, sid, commit, parent):
                return commit
        return None


def delete_session_savepoints(root: Path, op: Operator, session_id: str) -> bool:
    """Drop the session's savepoint chain (session delete / cleanup)."""
    sid = _require_session_id(session_id)
    ref = _ref_for(sid)
    proc = _run(root, ["update-ref", "-d", ref], op=op)
    return proc.returncode == 0
