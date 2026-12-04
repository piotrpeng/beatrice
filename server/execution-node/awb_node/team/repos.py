"""每个 Team Git 任务、私聊有独立检出。节点按员工凭证刷新已发布对象的缓存，
通过 Git 对象传输初始化工作副本。Git 一律以 operator 身份在沙箱里运行。
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
import re
import secrets
import shlex
import shutil
import stat
import tempfile
import threading
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Callable, Iterable

from awb_common.config import Settings
from awb_common.fs_identity import root_only
from awb_common.ownership import chown_path_to_operator
from awb_common.store.types import Operator

WORKSPACE_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
#: 与控制面 projects.issue_branch 同口径（并发同任务时第 6 项可加后缀）
BRANCH_RE = re.compile(r"^agent/[a-z0-9-]{1,30}/[a-z0-9-]{1,64}$")
LEGACY_REPO_DIR = "repo"
CACHE_DIR = "remote-cache"
_CACHE_LOCKS = [threading.Lock() for _ in range(64)]
_CHECKOUT_LOCKS = [threading.Lock() for _ in range(64)]
_START_COMMIT = "kwork.startCommit"
_BASE_COMMIT = "kwork.baseCommit"
WORKTREES_DIR = "worktrees"
CLONE_TIMEOUT = 600.0
GIT_TIMEOUT = 120.0
#: ext:: 等会执行外部程序的传输一律不许；file 只在 operator 沙箱里，读不到别人的树
ALLOWED_PROTOCOLS = "http:https:ssh:git:file"
#: 远端认证不过：要用户名 / 密码却不许交互（没带令牌）、令牌或 SSH 密钥被拒、没有推送权限
AUTH_FAILED = re.compile(r"could not read (Username|Password)|Authentication failed|HTTP Basic: Access denied"
                         r"|returned error: 40[13]|Permission denied \(publickey|not allowed to push", re.I)


class RepoError(Exception):
    def __init__(self, message: str, code: str = "team_repo_failed") -> None:
        super().__init__(message)
        self.message = message
        self.code = code


# ---------------------------------------------------------------------------
# git 执行
# ---------------------------------------------------------------------------


def with_git_config(env: dict[str, str], pairs: Iterable[tuple[str, str]]) -> dict[str, str]:
    """在已有 ``GIT_CONFIG_COUNT`` 后面追加进程级 git 配置。"""
    out = dict(env)
    count = int(out.get("GIT_CONFIG_COUNT") or 0)
    for key, value in pairs:
        out[f"GIT_CONFIG_KEY_{count}"] = key
        out[f"GIT_CONFIG_VALUE_{count}"] = value
        count += 1
    out["GIT_CONFIG_COUNT"] = str(count)
    out["GIT_ALLOW_PROTOCOL"] = ALLOWED_PROTOCOLS
    return out


def platform_git_scope(settings: Settings, operator: Operator, cwd: Path, *, transport: bool = False) -> Any:
    from awb_node.session.runtime_scope import TeamRuntimeScope

    if transport:
        scope = TeamRuntimeScope(
            root=TeamRuntimeScope.employee_root(settings, operator) / "git-transport",
            cwd=cwd,
            key="git-transport",
        )
    else:
        scope = TeamRuntimeScope.for_run(settings, operator, {"run_id": "git-platform"}, cwd)
    scope.prepare(operator)
    return scope


def scoped_git_env(settings: Settings, operator: Operator, scope: Any) -> dict[str, str]:
    from awb_node.git.git_exec import build_git_env

    env = build_git_env(settings, operator)
    env.update(HOME=str(scope.home), TMPDIR=str(scope.home / "tmp"), GIT_CONFIG_NOSYSTEM="1",
               GIT_CONFIG_GLOBAL="/dev/null", XDG_CONFIG_HOME=str(scope.home / ".config"))
    return env


def _spawn_git(
    settings: Settings, operator: Operator, args: list[str], *, cwd: Path, config: list[tuple[str, str]], timeout: float,
    ro_binds: tuple[Path, ...] = (), transport: bool = False, extra_env: dict[str, str] | None = None,
    executable: str = "git", stdin: bytes = b"", published: Path | None = None,
) -> tuple[int, str, str]:
    from awb_common.isolation import IsolationError
    from awb_node.git.git_exec import MAX_STDOUT_BYTES_HARD, GitExecError, _spawn_operator

    try:
        scope = platform_git_scope(settings, operator, cwd, transport=transport)
        env = with_git_config({**scoped_git_env(settings, operator, scope), **(extra_env or {})}, config)
        mounts = list(map(str, ro_binds))
        if transport and args[0] in ("clone", "fetch", "ls-remote", "push"):
            ssh = Path(operator.personal_root).resolve() / "home" / ".ssh"
            if ssh.is_dir():
                mounts.append(str(ssh))
                known_hosts = shlex.quote(str(scope.home / "known_hosts"))
                env["GIT_SSH_COMMAND"] += f" -F /dev/null -o UserKnownHostsFile={known_hosts}"
        # 工位用到的 git 命令输出都很小（rev-parse / status / ls-files），上限只防失控
        trusted_view = published or published_view_path(settings, operator, cwd)
        out, err, code, timed_out, truncated = _spawn_operator(
            settings, operator, [executable, *args], cwd=cwd, env=env, stdin_bytes=stdin, timeout=timeout,
            stdout_cap=MAX_STDOUT_BYTES_HARD, scoped_root=scope.root, scoped_git_ro_binds=mounts,
            scoped_team_git_objects=trusted_view if trusted_view.is_dir() else None,
        )
    except (GitExecError, IsolationError) as e:
        raise RepoError(e.message, e.code) from e
    except (OSError, ValueError) as e:
        raise RepoError(str(e), "team_git_scope_unavailable") from e
    if truncated:
        raise RepoError("Git output exceeded the node limit", "team_repo_output_limit")
    if timed_out:
        raise RepoError(f"git {args[0]} timed out", "team_repo_timeout")
    return (code if code is not None else -1), out.decode("utf-8", "replace"), err.decode("utf-8", "replace")


#: (settings, operator, args, *, cwd, config, timeout) -> (exit code, stdout, stderr)。
#: 单测替换成直接跑 git 的版本（spawn_as_operator 要 root + bwrap）。
run_git = _spawn_git


def _git(
    settings: Settings,
    operator: Operator,
    cwd: Path,
    *args: str,
    config: list[tuple[str, str]] | None = None,
    timeout: float = GIT_TIMEOUT,
    check: bool = True,
    ro_binds: tuple[Path, ...] = (),
    transport: bool = False,
    extra_env: dict[str, str] | None = None,
    executable: str = "git",
    stdin: bytes = b"",
    published: Path | None = None,
) -> tuple[int, str]:
    options: dict[str, Any] = {}
    if ro_binds:
        options["ro_binds"] = ro_binds
    if transport:
        options["transport"] = True
    if extra_env:
        options["extra_env"] = extra_env
    if executable != "git":
        options["executable"] = executable
    if stdin:
        options["stdin"] = stdin
    if published is not None:
        options["published"] = published
    code, out, err = run_git(settings, operator, list(args), cwd=cwd, config=config or [], timeout=timeout, **options)
    if check and code != 0:
        reason = "team_repo_auth_failed" if AUTH_FAILED.search(err) else "team_repo_git_failed"
        raise RepoError(err.strip()[-2000:] or f"git {args[0]} failed", reason)
    return code, out


def _gitlab_urls(env: dict[str, str], gitlab_hosts: Iterable[str]) -> list[urllib.parse.SplitResult]:
    """认作 GitLab 的地址：团队空间连过的 GitLab（``gitlab_hosts``，控制面随运行下发；连接只有空间管理员能加）、
    ``GITLAB_URL`` / ``GITLAB_HOST``（员工环境变量）、平台设置的 GitLab 地址。没写协议的按 https。"""
    urls = [env.get("GITLAB_URL"), env.get("GITLAB_HOST"), *gitlab_hosts]
    try:
        from awb_common.admin import platform_settings as platset

        urls.append(platset.gitlab_base_url())
    except Exception:  # noqa: BLE001 - 平台设置不可用时只认员工自己的环境变量
        pass
    parsed = [urllib.parse.urlsplit(u if "://" in u else f"https://{u}") for u in urls if u]
    return [p for p in parsed if p.scheme in ("http", "https") and p.hostname]


def _origin(parts: urllib.parse.SplitResult) -> str:
    return f"{parts.scheme}://{parts.hostname}" + (f":{parts.port}" if parts.port else "") + "/"


def _token_header(origin: str, token: str) -> tuple[str, str]:
    basic = base64.b64encode(f"oauth2:{token}".encode()).decode()
    return f"http.{origin}.extraHeader", f"Authorization: Basic {basic}"


def auth_config(git_url: str, env: dict[str, str], gitlab_hosts: list[str] | tuple[str, ...] = ()
                ) -> list[tuple[str, str]]:
    """节点替员工克隆 / 拉取 / 推送时带的令牌：员工自己的 ``GITLAB_TOKEN``，只发给 GitLab 主机（见 ``_gitlab_urls``）。

    资源 URL 团队成员都能改；不限主机的话，填一个外部地址就能把员工的令牌钓走。
    """
    token = (env or {}).get("GITLAB_TOKEN") or ""
    parts = urllib.parse.urlsplit(git_url)
    if not token or parts.scheme not in ("http", "https") or not parts.hostname:
        return []
    if parts.hostname not in {p.hostname for p in _gitlab_urls(env, gitlab_hosts)}:
        return []
    return [_token_header(_origin(parts), token)]


def agent_git_config(env: dict[str, str], gitlab_hosts: Iterable[str]) -> list[tuple[str, str]]:
    """员工进程里自己跑的 git（拉项目以外的仓库、在工位里 fetch）也带上 ``GITLAB_TOKEN``：
    每个认作 GitLab 的地址（按协议 + 主机 + 端口去重，同一地址只发一个头）一条 ``extraHeader``。
    令牌本来就在员工环境变量里，这里只是让 git 用上它，发放范围和 ``auth_config`` 一样。"""
    token = (env or {}).get("GITLAB_TOKEN") or ""
    if not token:
        return []
    return [_token_header(origin, token) for origin in dict.fromkeys(_origin(p) for p in _gitlab_urls(env, gitlab_hosts))]


# ---------------------------------------------------------------------------
# 路径
# ---------------------------------------------------------------------------


def _workspaces_root(operator: Operator) -> Path:
    return Path(operator.personal_root).resolve() / "workspaces"


def _inside(raw: Path, root: Path) -> Path:
    """不是 symlink、解析后仍在 root 里（隔离不变量 4）。"""
    if raw.is_symlink():
        raise RepoError(f"refusing symlink: {raw}", "fs_path_escape")
    resolved = raw.resolve()
    if not resolved.is_relative_to(root):
        raise RepoError(f"path escapes personal root: {raw}", "fs_path_escape")
    return resolved


def _workspace_path(store: Any, operator: Operator, name: str) -> Path:
    if not WORKSPACE_RE.match(name or ""):
        raise RepoError(f"invalid workspace name: {name!r}", "bad_params")
    expected = _workspaces_root(operator) / name
    if expected.resolve() != expected:
        raise RepoError(f"refusing workspace link: {expected}", "fs_path_escape")
    ws = store.get_workspace(operator, name)
    if ws is None:
        try:
            ws = store.create_workspace(operator, name)
        except ValueError:  # 并发创建撞了唯一键，用对方那份
            ws = store.get_workspace(operator, name)
            if ws is None:
                raise
    path = Path(ws.path)
    if path != expected:
        raise RepoError(f"unexpected workspace path: {path}", "fs_path_escape")
    if not path.exists() and not path.is_symlink():
        path.mkdir(parents=True)
        chown_path_to_operator(path, uid=operator.unix_uid, gid=operator.unix_gid, mode=0o755)
    return _inside(path, _workspaces_root(operator))


def _repo(operator: Operator, repo_path: str | Path) -> Path:
    repo = _inside(Path(repo_path), _workspaces_root(operator))
    if (repo / ".git").is_symlink() or not (repo / ".git").is_dir():
        raise RepoError(f"not a git checkout: {repo}", "team_repo_not_git")
    return repo


def checkout_path(workspace: Path, branch: str) -> Path:
    if not BRANCH_RE.match(branch or ""):
        raise RepoError(f"invalid branch: {branch!r}", "bad_params")
    path = workspace / WORKTREES_DIR / branch[len("agent/") :]
    for p in (path.parent.parent, path.parent, path):
        if p.is_symlink():
            raise RepoError(f"refusing symlink: {p}", "fs_path_escape")
    return path


# ---------------------------------------------------------------------------
# 对外
# ---------------------------------------------------------------------------


def resolve_base_ref(settings: Settings, operator: Operator, repo: Path, ref: str | None = None, *,
                     transport: bool = False) -> str | None:
    """新任务分支从哪里分出来：指定 ref 优先取远端的（fetch 后才是新的），其次 tag / commit；
    没指定就用远端默认分支（Multica getRemoteDefaultBranch 的顺序）。仓库一个提交都没有返回 None。"""
    if ref and (ref.startswith("-") or any(c.isspace() for c in ref)):
        raise RepoError(f"invalid ref: {ref!r}", "bad_params")
    candidates = [f"origin/{ref}", ref] if ref else ["origin/HEAD", "origin/main", "origin/master", "HEAD"]
    for candidate in candidates:
        code, _ = _git(settings, operator, repo, "rev-parse", "--verify", "--quiet", f"{candidate}^{{commit}}",
                       check=False, transport=transport)
        if code == 0:
            return candidate
    if ref:
        raise RepoError(f"ref not found: {ref}", "team_repo_ref_not_found")
    return None


#: 运行环境变量（节点按空间设置 vcs_co_author 给，见 runner.build_turn_request）；没有就不动提交信息
COAUTHOR_ENV = "KWORK_COAUTHOR_TRAILER"
COAUTHOR_HOOK_MARKER = "# kwork:prepare-commit-msg:co-authored-by"
COAUTHOR_HOOK = f"""#!/bin/sh
{COAUTHOR_HOOK_MARKER}
# 数字员工提交时在末尾加触发人的 Co-authored-by；开关在运行环境变量里，关了就是空操作。
[ -n "${COAUTHOR_ENV}" ] || exit 0
case "$2" in merge|squash) exit 0 ;; esac
grep -qxF "${COAUTHOR_ENV}" "$1" 2>/dev/null && exit 0
git interpret-trailers --in-place --trailer "${COAUTHOR_ENV}" "$1"
"""


def install_coauthor_hook(operator: Operator, repo: Path) -> None:
    """在独立检出安装 ``.git/hooks/prepare-commit-msg``。仓库自带的同名 hook 不覆盖；
    节点是 root，沿 ``O_NOFOLLOW`` 逐级打开，operator 把 ``.git`` / ``hooks`` / 文件换成链接也写不到别处。"""
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fds: list[int] = []
    try:
        fds.append(os.open(repo, flags))
        fds.append(os.open(".git", flags, dir_fd=fds[-1]))
        try:
            fds.append(os.open("hooks", flags, dir_fd=fds[-1]))
        except FileNotFoundError:
            os.mkdir("hooks", 0o755, dir_fd=fds[-1])
            fds.append(os.open("hooks", flags, dir_fd=fds[-1]))
            _chown_fd(operator, fds[-1], 0o755)
        name = "prepare-commit-msg"
        try:
            read_fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fds[-1])
            with os.fdopen(read_fd, encoding="utf-8", errors="replace") as fh:
                if not stat.S_ISREG(os.fstat(fh.fileno()).st_mode):
                    return
                current = fh.read(64 * 1024)
        except FileNotFoundError:
            current = ""
        if current == COAUTHOR_HOOK or (current and COAUTHOR_HOOK_MARKER not in current):
            return
        pending = f".{name}-{secrets.token_hex(8)}"
        fd = os.open(pending, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o755, dir_fd=fds[-1])
        try:
            os.write(fd, COAUTHOR_HOOK.encode())
            _chown_fd(operator, fd, 0o755)
            os.rename(pending, name, src_dir_fd=fds[-1], dst_dir_fd=fds[-1])
        finally:
            os.close(fd)
            try:
                os.unlink(pending, dir_fd=fds[-1])
            except FileNotFoundError:
                pass
    except OSError as e:  # 装不上只是少一个 trailer，不挡运行
        logging.getLogger(__name__).warning("co-author hook not installed in %s: %s", repo, e)
    finally:
        for fd in fds:
            os.close(fd)


def _chown_fd(operator: Operator, fd: int, mode: int) -> None:
    if operator.unix_uid is None or operator.unix_gid is None:
        return
    try:
        os.fchown(fd, int(operator.unix_uid), int(operator.unix_gid))
        os.fchmod(fd, mode)
    except OSError:  # 非 root 的单测环境
        pass


def _make_directory(operator: Operator, path: Path) -> None:
    if path.is_symlink():
        raise RepoError(f"refusing symlink: {path}", "fs_path_escape")
    try:
        path.mkdir(mode=0o700)
    except FileExistsError:
        if not path.is_dir():
            raise RepoError(f"not a directory: {path}", "team_repo_corrupt")
    else:
        chown_path_to_operator(path, uid=operator.unix_uid, gid=operator.unix_gid, mode=0o700)


def published_root(settings: Settings, operator: Operator) -> Path:
    return Path(settings.data_dir).resolve() / "team-git-published" / hashlib.sha256(str(operator.id).encode()).hexdigest()


def published_view_path(settings: Settings, operator: Operator, path: Path) -> Path:
    return published_root(settings, operator) / "views" / hashlib.sha256(str(path).encode()).hexdigest()


@root_only
def worksite_git_views(settings: Settings, operator: Operator, workspace: Path,
                       selected: Path | None = None) -> tuple[Path, ...]:
    """The caller authorizes the public workspace; never derive mounts from a task's Git config."""
    root = _workspaces_root(operator)
    if (
        workspace.parent != root or not re.fullmatch(r"tp-[a-f0-9]{10}-[a-f0-9]{10}(?:-tasks)*", workspace.name)
        or workspace.resolve() != workspace
    ):
        return ()
    if selected is None:
        paths = sorted((workspace / WORKTREES_DIR).glob("*/*"))
    else:
        if not selected.is_relative_to(workspace / WORKTREES_DIR):
            return ()
        parts = selected.relative_to(workspace).parts
        paths = [workspace.joinpath(*parts[:3])] if len(parts) >= 3 else []
    views = []
    for checkout in paths:
        if checkout.resolve() != checkout or (checkout / ".git").is_symlink() or not (checkout / ".git").is_dir():
            continue
        view = published_view_path(settings, operator, checkout)
        if (view / "binding.json").is_file():
            views.append(view)
    return tuple(views)


def ensure_published_view(settings: Settings, operator: Operator, path: Path) -> Path:
    """Create an empty node-owned inode for both engines to bind before lazy checkout."""
    view = published_view_path(settings, operator, path)
    for parent in (view.parents[2], view.parents[1], view.parent):
        parent.mkdir(exist_ok=True, mode=0o700)
    view.mkdir(exist_ok=True, mode=0o555)
    if view.resolve() != view or view.stat().st_uid != os.geteuid() or view.stat().st_mode & 0o222:
        raise RepoError("invalid published objects view", "team_repo_corrupt")
    view.chmod(0o555)
    return view


_PACK_NAME = re.compile(r"pack-(?:[a-f0-9]{40}|[a-f0-9]{64})\.(?:pack|idx)")
_GENERATION = re.compile(r"[a-f0-9]{64}")


def _install_published_snapshot(root: Path, source: Path, revision: str, *, strict: bool = False) -> Path:
    snapshot = root / revision
    if snapshot.is_dir():
        os.utime(snapshot)
        return snapshot
    with tempfile.TemporaryDirectory(dir=root, prefix=".repack-") as temp:
        staged = Path(temp) / revision
        staged.mkdir(mode=0o700)
        for src in source.iterdir():
            if not _PACK_NAME.fullmatch(src.name):
                if strict:
                    raise RepoError("invalid transferred Git pack name", "team_repo_corrupt")
                continue
            fd = os.open(src, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            with os.fdopen(fd, "rb") as inp, (staged / src.name).open("xb") as out:
                if not stat.S_ISREG(os.fstat(inp.fileno()).st_mode):
                    raise RepoError("Git cache contains an invalid pack", "team_repo_corrupt")
                shutil.copyfileobj(inp, out)
                os.fchmod(out.fileno(), 0o444)
        staged.rename(snapshot)
        snapshot.chmod(0o555)
    return snapshot


def _published_snapshot(settings: Settings, operator: Operator, cache: Path, revision: str) -> Path:
    root = published_root(settings, operator) / "snapshots"
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    if not (root / revision).is_dir():
        _git(settings, operator, cache, "repack", "-a", "-d", timeout=CLONE_TIMEOUT, transport=True)
    return _install_published_snapshot(root, cache / "objects" / "pack", revision)


def _publish_view(view: Path, snapshot: Path, checkout: str) -> None:
    # A daemon may already have mounted view. Keep its inode and replace only pack entries.
    # Node-only immutable files may be hardlinked safely into any number of per-task views.
    if os.geteuid() != 0:
        view.chmod(0o755)
    try:
        packs = view / "pack"
        packs.mkdir(exist_ok=True, mode=0o555)
        if os.geteuid() != 0:
            packs.chmod(0o755)
        try:
            names = {src.name for src in snapshot.iterdir()}
            for entry in packs.iterdir():
                if entry.name not in names:
                    entry.unlink()
            for name in names:
                if not (packs / name).exists():
                    os.link(snapshot / name, packs / name)
        finally:
            packs.chmod(0o555)
        with tempfile.NamedTemporaryFile(dir=view, mode="w", encoding="utf-8", delete=False) as stream:
            pending = Path(stream.name)
            try:
                json.dump({"checkout": checkout, "generation": snapshot.name}, stream)
                stream.close()
                pending.chmod(0o444)
                pending.replace(view / "binding.json")
            finally:
                pending.unlink(missing_ok=True)
    finally:
        view.chmod(0o555)


def _clear_view(view: Path) -> None:
    packs = view / "pack"
    if os.geteuid() != 0:
        view.chmod(0o755)
    try:
        (view / "binding.json").unlink(missing_ok=True)
        if packs.is_dir():
            if os.geteuid() != 0:
                packs.chmod(0o755)
            try:
                for entry in packs.iterdir():
                    entry.unlink()
            finally:
                packs.chmod(0o555)
    finally:
        view.chmod(0o555)


def clear_published_view(settings: Settings, operator: Operator, path: Path) -> None:
    view = published_view_path(settings, operator, path)
    if view.is_dir():
        _clear_view(view)


def restore_published_views(settings: Settings, operator: Operator, staging: Path) -> None:
    """Rebuild target-node Git views from the staged immutable generations and bindings."""
    target = published_root(settings, operator)
    source_views, source_snapshots = staging / "views", staging / "snapshots"
    if any(path.is_symlink() for path in (staging, source_views, source_snapshots)):
        raise RepoError("invalid transferred Git cache path", "team_repo_corrupt")
    targets = []
    workspaces = _workspaces_root(operator)
    for view in source_views.iterdir() if source_views.is_dir() else ():
        if not _GENERATION.fullmatch(view.name) or view.is_symlink() or not view.is_dir():
            raise RepoError("invalid transferred Git view", "team_repo_corrupt")
        fd = os.open(view / "binding.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, encoding="utf-8") as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                raise RepoError("invalid transferred Git binding", "team_repo_corrupt")
            binding = json.loads(stream.read(4096))
        if not isinstance(binding, dict):
            raise RepoError("invalid transferred Git binding", "team_repo_corrupt")
        checkout, revision = binding.get("checkout"), binding.get("generation")
        if not isinstance(checkout, str) or not isinstance(revision, str):
            raise RepoError("invalid transferred Git binding", "team_repo_corrupt")
        parts = checkout.split("/")
        if (
            len(parts) != 4 or not WORKSPACE_RE.fullmatch(parts[0]) or parts[1] != WORKTREES_DIR
            or not BRANCH_RE.fullmatch(f"agent/{parts[2]}/{parts[3]}") or not _GENERATION.fullmatch(revision)
        ):
            raise RepoError("invalid transferred Git binding", "team_repo_corrupt")
        path = workspaces / checkout
        source = source_snapshots / revision
        if source.is_symlink() or not source.is_dir() or path.resolve() != path or (path / ".git").is_symlink() or not (path / ".git").is_dir():
            raise RepoError("transferred Git binding does not match a checkout", "team_repo_corrupt")
        targets.append((path, source, checkout, revision))
    views = target / "views"
    if views.is_dir():
        for existing in views.iterdir():
            if _GENERATION.fullmatch(existing.name) and existing.is_dir():
                _clear_view(existing)
    if not targets:
        return
    snapshots = target / "snapshots"
    snapshots.mkdir(parents=True, exist_ok=True, mode=0o700)
    for path, source, checkout, revision in targets:
        snapshot = _install_published_snapshot(snapshots, source, revision, strict=True)
        _publish_view(ensure_published_view(settings, operator, path), snapshot, checkout)


def prune_published_snapshots(settings: Settings, operator: Operator, cutoff: float) -> None:
    root = published_root(settings, operator) / "snapshots"
    if not root.is_dir():
        return
    for snapshot in root.iterdir():
        if not re.fullmatch(r"[a-f0-9]{64}", snapshot.name) or snapshot.stat().st_mtime > cutoff:
            continue
        if all(pack.stat().st_nlink == 1 for pack in snapshot.iterdir()):
            snapshot.chmod(0o755)
            shutil.rmtree(snapshot)


def _published_refs(settings: Settings, operator: Operator, cache: Path) -> tuple[str, str, str]:
    _, refs = _git(settings, operator, cache, "for-each-ref", "--format=%(objectname) %(refname)",
                   "refs/heads", "refs/tags", transport=True)
    _, head = _git(settings, operator, cache, "symbolic-ref", "--quiet", "HEAD", check=False, transport=True)
    _, object_format = _git(settings, operator, cache, "rev-parse", "--show-object-format", transport=True)
    return refs, head.strip(), object_format.strip()


def _write_alternates(settings: Settings, operator: Operator, path: Path, view: Path) -> None:
    _operator_script(settings, operator, path, r"""
import os
import sys
import tempfile
from pathlib import Path

info = Path.cwd() / '.git' / 'objects' / 'info'
if info.resolve() != info or not info.is_dir():
    raise ValueError('invalid Git object directory')
dest = info / 'alternates'
desired = sys.argv[1] + '\n'
if dest.is_file() and not dest.is_symlink() and dest.read_text() == desired:
    raise SystemExit(0)
with tempfile.NamedTemporaryFile(mode='w', dir=info, delete=False) as stream:
    try:
        stream.write(desired)
        stream.close()
        os.replace(stream.name, dest)
    finally:
        Path(stream.name).unlink(missing_ok=True)
""", str(view))


def _initialize_from_view(
    settings: Settings, operator: Operator, path: Path, git_url: str, view: Path, refs: str, head: str,
    object_format: str,
) -> None:
    _git(settings, operator, path, "init", "--template=", f"--object-format={object_format}", ".")
    _write_alternates(settings, operator, path, view)
    _git(settings, operator, path, "remote", "add", "origin", git_url)
    changes = []
    refs_set = set()
    for line in refs.splitlines():
        oid, source = line.split(" ", 1)
        target = source.replace("refs/heads/", "refs/remotes/origin/", 1) if source.startswith("refs/heads/") else source
        changes.append(f"create {target} {oid}")
        refs_set.add(source)
    if changes:
        _git(settings, operator, path, "update-ref", "--stdin", stdin=("\n".join(changes) + "\n").encode())
    if head.startswith("refs/heads/") and head in refs_set:
        _git(settings, operator, path, "symbolic-ref", "refs/remotes/origin/HEAD",
             head.replace("refs/heads/", "refs/remotes/origin/", 1))


def _cache_lock(git_url: str) -> Any:
    return _CACHE_LOCKS[hash(git_url) % len(_CACHE_LOCKS)]


def _refresh_cache(
    settings: Settings, operator: Operator, git_url: str, auth: list[tuple[str, str]]
) -> Path:
    if not git_url or git_url.startswith("-"):
        raise RepoError("git_url required", "bad_params")
    scope = platform_git_scope(settings, operator, _workspaces_root(operator), transport=True)
    cache = scope.state / CACHE_DIR
    _make_directory(operator, cache)
    repo = cache / hashlib.sha256(git_url.encode()).hexdigest()
    if repo.is_symlink():
        raise RepoError(f"refusing symlink: {repo}", "fs_path_escape")
    if not repo.exists():
        with tempfile.TemporaryDirectory(dir=cache, prefix=".clone-") as temp:
            staged = Path(temp)
            chown_path_to_operator(staged, uid=operator.unix_uid, gid=operator.unix_gid, mode=0o700)
            _git(settings, operator, staged, "clone", "--bare", "--no-local", "--", git_url, ".",
                 config=auth, timeout=CLONE_TIMEOUT, transport=True)
            staged.rename(repo)
        return repo
    # Explicit refspecs keep the cache limited to advertised heads and tags.
    # The remote's HEAD may change, including when an initially empty repository gets its first commit.
    _git(settings, operator, repo, "fetch", "--prune", "--no-tags", "--", git_url,
         "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*", config=auth, timeout=CLONE_TIMEOUT, transport=True)
    _, advertised = _git(settings, operator, repo, "ls-remote", "--symref", "--", git_url, "HEAD",
                         config=auth, timeout=CLONE_TIMEOUT, transport=True)
    for line in advertised.splitlines():
        if line.startswith("ref: refs/heads/") and line.endswith("\tHEAD"):
            _git(settings, operator, repo, "symbolic-ref", "HEAD", line[5:-5], transport=True)
            break
    return repo


def prepare_project_workspace(
    settings: Settings,
    store: Any,
    operator: Operator,
    *,
    workspace: str,
    git_url: str | None,
    ref: str | None = None,
    env: dict[str, str] | None = None,
    gitlab_hosts: list[str] | tuple[str, ...] = (),
) -> dict[str, Any]:
    """预热员工凭证可访问的远端对象。"""
    _workspace_path(store, operator, workspace)
    with _cache_lock(git_url or ""):
        cache = _refresh_cache(settings, operator, git_url or "", auth_config(git_url or "", env or {}, gitlab_hosts))
        base = resolve_base_ref(settings, operator, cache, ref, transport=True)
    return {"path": str(cache), "is_git": True, "base_ref": base}


def issue_dir(store: Any, operator: Operator, workspace: str, branch: str) -> Path:
    """开工只建目录，等员工调用 repo_checkout 时再联网。"""
    ws = _workspace_path(store, operator, workspace)
    path = checkout_path(ws, branch)
    for parent in (path.parent.parent, path.parent, path):
        _make_directory(operator, parent)
    return path


def _commit(settings: Settings, operator: Operator, repo: Path, ref: str | None) -> str | None:
    if not ref:
        return None
    code, out = _git(settings, operator, repo, "rev-parse", "--verify", "--quiet", "--end-of-options",
                     f"{ref}^{{commit}}", check=False)
    return out.strip() if code == 0 else None


def _branch_start(settings: Settings, operator: Operator, repo: Path, start_from: str | None) -> str | None:
    if start_from and BRANCH_RE.fullmatch(start_from):
        ref = f"refs/remotes/origin/{start_from}"
        if _commit(settings, operator, repo, ref):
            return ref
    return None


def _set_baseline(settings: Settings, operator: Operator, repo: Path, base: str, start: str) -> None:
    _git(settings, operator, repo, "config", "--local", _BASE_COMMIT, base)
    _git(settings, operator, repo, "config", "--local", _START_COMMIT, start)


def checkout_refs(settings: Settings, operator: Operator, path: Path) -> dict[str, Any]:
    repo = _repo(operator, path)
    _, base = _git(settings, operator, repo, "config", "--local", "--get", _BASE_COMMIT, check=False)
    _, start = _git(settings, operator, repo, "config", "--local", "--get", _START_COMMIT, check=False)
    return {"repo": str(repo), "base_ref": base.strip() or None, "start_ref": start.strip() or None}


# The helper runs as the employee. Legacy Git metadata and worktree pointers are
# employee-controlled, so the node must not follow or copy those paths as root.
_MIGRATE = r"""
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path


git_env = {**os.environ, "GIT_NO_REPLACE_OBJECTS": "1", "GIT_NO_LAZY_FETCH": "1", "GIT_ALLOW_PROTOCOL": ""}
git_command = ["git", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"]


def git(*args, cwd, data=None):
    env = git_env if cwd == worktree else {k: v for k, v in git_env.items() if k not in ("GIT_DIR", "GIT_WORK_TREE")}
    return subprocess.run([*git_command, *args], cwd=cwd, env=env, input=data,
                          check=True, stdout=subprocess.PIPE).stdout


def copy_metadata(source, dest):
    if source.is_symlink():
        raise ValueError(f"refusing symlink in Git metadata: {source}")
    if source.is_dir():
        dest.mkdir()
        for item in source.iterdir():
            copy_metadata(item, dest / item.name)
    elif source.is_file():
        shutil.copyfile(source, dest)
    else:
        raise ValueError(f"invalid Git metadata: {source}")


path, common, branch, url, base, start, savepoint_ref = sys.argv[1:]
worktree = Path(path)
linked = (worktree / ".git").is_file()
local_ref = f"refs/heads/{branch}"
source = worktree if linked else Path(common).parent
if linked:
    marker = (worktree / ".git").read_text().strip()
    label, _, recorded = marker.partition(": ")
    recorded_path = Path(recorded)
    if label != "gitdir" or recorded_path.parent.name != "worktrees" or not recorded_path.name:
        raise ValueError("invalid legacy worktree association")
    admin = Path(common) / "worktrees" / recorded_path.name
    if admin.resolve() != admin or not admin.is_dir():
        raise ValueError("legacy Git checkout has an unexpected worktree association")
    backlink = Path((admin / "gitdir").read_text().strip())
    target_suffix = str(worktree / ".git").rsplit("/workspaces/", 1)[-1]
    if not backlink.is_absolute() or str(backlink).rsplit("/workspaces/", 1)[-1] != target_suffix:
        raise ValueError("legacy Git worktree association belongs to another checkout")
    git_env.update(GIT_DIR=str(admin), GIT_WORK_TREE=str(worktree))
    reported = Path(os.fsdecode(git("rev-parse", "--path-format=absolute", "--git-common-dir",
                                    cwd=worktree).rstrip(b"\n")))
    if reported.resolve() != Path(common):
        raise ValueError("legacy Git checkout has an unexpected common directory")
    if (admin / "index.lock").exists() or (admin / "HEAD.lock").exists():
        raise ValueError("legacy Git checkout has a pending transaction")
    head_file = (admin / "HEAD").read_bytes()
    if head_file.startswith(b"ref: ") and head_file.strip() != b"ref: " + local_ref.encode():
        raise ValueError("legacy Git checkout is on an unexpected branch")
    head = git("rev-parse", "--verify", "HEAD", cwd=worktree).strip()
else:
    admin = None
    head_file = f"ref: {local_ref}\n".encode()
task_tip = git("rev-parse", "--verify", local_ref, cwd=source).strip()
if not linked:
    head = task_tip

with tempfile.TemporaryDirectory(prefix=".team-git-migrate-", dir=worktree) as temp:
    git_dir = Path(temp) / ".git"
    object_format = git("rev-parse", "--show-object-format", cwd=source).decode().strip()
    git("init", "--template=", f"--object-format={object_format}", temp, cwd=temp)
    roots = {head, task_tip, base.encode(), start.encode()} - {b""}
    saved = None
    if savepoint_ref:
        existing = subprocess.run([*git_command, "rev-parse", "--verify", "--quiet", savepoint_ref],
                                  cwd=source, env=git_env, stdout=subprocess.PIPE, check=False)
        if existing.returncode == 0:
            saved = existing.stdout.strip()
            roots.add(saved)
    if admin:
        def preserve_object(oid):
            if re.fullmatch(rb"[0-9a-f]{4,64}", oid) and int(oid, 16):
                found = subprocess.run([*git_command, "rev-parse", "--verify", "--quiet", oid.decode()],
                                       cwd=worktree, env=git_env, stdout=subprocess.PIPE, check=False)
                if found.returncode == 0:
                    roots.add(found.stdout.strip())

        own_log = admin / "logs" / "HEAD"
        if own_log.is_file() and not own_log.is_symlink():
            for line in own_log.read_bytes().splitlines():
                for oid in line.split(b" ", 2)[:2]:
                    preserve_object(oid)
            (git_dir / "logs").mkdir()
            copy_metadata(own_log, git_dir / "logs" / "HEAD")
        for name in ("MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD", "ORIG_HEAD", "AUTO_MERGE"):
            metadata = admin / name
            if metadata.exists():
                copy_metadata(metadata, git_dir / name)
                for oid in metadata.read_bytes().split():
                    preserve_object(oid)
        for name in ("rebase-apply", "rebase-merge", "sequencer"):
            metadata = admin / name
            if metadata.exists():
                copy_metadata(metadata, git_dir / name)
                for entry in ("onto", "orig-head", "head", "abort-safety", "stopped-sha", "autostash", "original-commit"):
                    value = metadata / entry
                    if value.is_file():
                        preserve_object(value.read_bytes().strip())
                for entry in ("todo", "git-rebase-todo", "done"):
                    value = metadata / entry
                    if value.is_file():
                        for row in value.read_bytes().splitlines():
                            parts = row.split()
                            if len(parts) > 1 and parts[0] in (
                                b"pick", b"p", b"reword", b"r", b"edit", b"e", b"squash",
                                b"s", b"fixup", b"f", b"drop", b"d", b"merge", b"m",
                            ):
                                preserve_object(parts[2] if len(parts) > 2 and parts[1] in (b"-c", b"-C") else parts[1])
        for name in ("index", "MERGE_MSG", "MERGE_MODE", "SQUASH_MSG", "MERGE_RR"):
            metadata = admin / name
            if metadata.exists():
                copy_metadata(metadata, git_dir / name)
        shared_index = git("rev-parse", "--shared-index-path", cwd=worktree).strip()
        if shared_index:
            index = worktree / os.fsdecode(shared_index)
            if index.resolve().parent not in (admin, Path(common)):
                raise ValueError("split index escapes the legacy Git directory")
            copy_metadata(index, git_dir / index.name)
        for entry in git("ls-files", "--stage", "-z", cwd=worktree).split(b"\0"):
            if entry:
                mode, oid, _ = entry.split(b"\t", 1)[0].split()
                if mode != b"160000":
                    roots.add(oid)
    git("pack-objects", "--revs", str(git_dir / "objects" / "pack" / "pack"),
        cwd=source, data=b"\n".join(sorted(roots)) + b"\n")
    git("update-ref", local_ref, task_tip.decode(), cwd=temp)
    (git_dir / "HEAD").write_bytes(head_file)
    if saved:
        git("update-ref", savepoint_ref, saved.decode(), cwd=temp)
    git("remote", "add", "origin", url, cwd=temp)
    if base:
        git("config", "--local", "kwork.baseCommit", base, cwd=temp)
    if start:
        git("config", "--local", "kwork.startCommit", start, cwd=temp)

    # Linux rename exchange atomically swaps the .git file for the new .git directory.
    # Neither the checkout inode nor the worktree's contents move.
    if linked:
        import ctypes
        libc = ctypes.CDLL(None, use_errno=True)
        if libc.renameat2(-100, os.fsencode(git_dir), -100, os.fsencode(worktree / ".git"), 2):
            raise OSError(ctypes.get_errno(), "could not install the independent Git directory")
    else:
        os.rename(git_dir, worktree / ".git")
        git("reset", "--hard", "HEAD", cwd=worktree)
"""


def _operator_script(
    settings: Settings, operator: Operator, cwd: Path, script: str, *args: str, ro_binds: tuple[Path, ...] = (),
) -> None:
    _git(settings, operator, cwd, "-c", script, *args, timeout=CLONE_TIMEOUT, ro_binds=ro_binds,
         executable="python3")


def resume_checkout(
    settings: Settings, operator: Operator, path: Path, workspace: Path, branch: str, *, git_url: str,
    ref: str | None, start_from: str | None, chat_id: str | None = None,
) -> dict[str, Any]:
    view = ensure_published_view(settings, operator, path)
    marker = path / ".git"
    if marker.is_symlink():
        raise RepoError(f"refusing symlink: {marker}", "fs_path_escape")
    legacy_path = workspace / LEGACY_REPO_DIR
    if not marker.exists() and (not (legacy_path / ".git").is_dir() or any(path.iterdir())):
        return {}
    if not marker.exists() or marker.is_file():
        from awb_node.git import savepoints

        legacy = _repo(operator, legacy_path)
        if not marker.exists() and not _commit(settings, operator, legacy, f"refs/heads/{branch}"):
            return {}
        # Only the previous origin can supply a baseline. Legacy refs/heads also
        # contain private branches from sibling tasks and must never be used here.
        remote_base = f"refs/remotes/origin/{ref.removeprefix('refs/heads/')}" if ref else None
        base = (_commit(settings, operator, legacy, remote_base)
                or _commit(settings, operator, legacy, "refs/remotes/origin/HEAD"))
        start = _commit(settings, operator, legacy, _branch_start(settings, operator, legacy, start_from)) or base
        snapshot_ref = savepoints._ref_for(savepoints._require_session_id(f"team-chat-{chat_id}")) if chat_id else ""
        _operator_script(settings, operator, path, _MIGRATE, str(path), str(legacy / ".git"), branch, git_url,
                         base or "", start or "", snapshot_ref, ro_binds=(legacy / ".git",))
        install_coauthor_hook(operator, path)
    elif (view / "binding.json").is_file():
        _write_alternates(settings, operator, path, view)
    return checkout_refs(settings, operator, path)


def checkout(
    settings: Settings, operator: Operator, path: Path, branch: str, *, git_url: str, ref: str | None,
    start_from: str | None, env: dict[str, str], gitlab_hosts: list[str],
) -> dict[str, Any]:
    with _CHECKOUT_LOCKS[hash(path) % len(_CHECKOUT_LOCKS)]:
        if (path / ".git").is_symlink():
            raise RepoError(f"refusing symlink: {path / '.git'}", "fs_path_escape")
        if (path / ".git").exists():
            return checkout_refs(settings, operator, path)
        if any(path.iterdir()):
            raise RepoError(f"{path} already has files in it; move them out of the working directory, then check "
                            "out again", "team_repo_worktree_conflict")
        auth = auth_config(git_url, env, gitlab_hosts)
        with _cache_lock(git_url):
            cache = _refresh_cache(settings, operator, git_url, auth)
            refs, head, object_format = _published_refs(settings, operator, cache)
            generation = hashlib.sha256(f"{cache.name}\n{head}\n{refs}".encode()).hexdigest()
            view = ensure_published_view(settings, operator, path)
            _publish_view(view, _published_snapshot(settings, operator, cache, generation),
                          path.relative_to(_workspaces_root(operator)).as_posix())
        try:
            _initialize_from_view(settings, operator, path, git_url, view, refs, head, object_format)
            base_ref = resolve_base_ref(settings, operator, path, ref)
            base = _commit(settings, operator, path, base_ref)
            start = _commit(settings, operator, path, _branch_start(settings, operator, path, start_from)) or base
            if not base or not start:
                raise RepoError("repository has no commit to branch from", "team_repo_empty")
            _, original = _git(settings, operator, path, "symbolic-ref", "--short", "HEAD")
            _git(settings, operator, path, "switch", "--no-track", "-C", branch, start)
            if original.strip() != branch and _commit(settings, operator, path, f"refs/heads/{original.strip()}"):
                _git(settings, operator, path, "branch", "-D", "--", original.strip())
            _set_baseline(settings, operator, path, base, start)
        except RepoError:
            # An initialization with no branch checked out can be retried in the same directory.
            if all(entry.name == ".git" for entry in path.iterdir()):
                marker = path / ".git"
                if marker.is_dir() and not marker.is_symlink():
                    _operator_script(settings, operator, path, "import shutil, sys; shutil.rmtree(sys.argv[1])",
                                     str(marker))
                clear_published_view(settings, operator, path)
            raise
        install_coauthor_hook(operator, path)
        return checkout_refs(settings, operator, path)


def push_issue_branch(
    settings: Settings, operator: Operator, repo_path: str | Path, branch: str, *, start_ref: str | None,
    auth: list[tuple[str, str]], git_url: str, authorize: Callable[[], bool] | None = None,
) -> dict[str, Any] | None:
    """运行结束把任务分支推到远端（同名分支）。分支不在了（没改动被删了）或相对起点没有新提交时不推，返回 None；
    推成功 ``{"ok": True, "sha"}``，推不上去 ``{"ok": False, "error"}``（git 原文最后几行；认证不过另带 ``"reason": "auth"``）。"""
    repo = _repo(operator, repo_path)
    ref = f"refs/heads/{branch}"
    code, sha = _git(settings, operator, repo, "rev-parse", "--verify", "--quiet", ref, check=False)
    if code != 0:
        return None
    if start_ref:
        code, count = _git(settings, operator, repo, "rev-list", "--count", f"{start_ref}..{ref}", check=False)
        if code == 0 and count.strip() == "0":
            return None
    try:
        # In the transport process the only task input is the selected ref's objects.
        # A task's Git config, hooks and remote cannot influence authenticated Git.
        objects = repo / ".git" / "objects"
        scope = platform_git_scope(settings, operator, repo, transport=True)
        stage_root = scope.state / "push"
        _make_directory(operator, stage_root)
        _, object_format = _git(settings, operator, repo, "rev-parse", "--show-object-format")
        with tempfile.TemporaryDirectory(dir=stage_root) as temp:
            stage = Path(temp)
            chown_path_to_operator(stage, uid=operator.unix_uid, gid=operator.unix_gid, mode=0o700)
            _git(settings, operator, stage, "init", "--bare", "--template=",
                 f"--object-format={object_format.strip()}", ".", transport=True)
            alternate = {"GIT_ALTERNATE_OBJECT_DIRECTORIES": str(objects)}
            published = published_view_path(settings, operator, repo)
            _git(settings, operator, stage, "update-ref", ref, sha.strip(), ro_binds=(objects,), extra_env=alternate,
                 transport=True, published=published)
            _git(settings, operator, stage, "repack", "-a", "-d", ro_binds=(objects,), extra_env=alternate,
                 timeout=CLONE_TIMEOUT, transport=True, published=published)
            if authorize is not None and not authorize():
                return {"ok": False, "reason": "access_revoked", "error": "run is no longer authorized to deliver"}
            _git(settings, operator, stage, "push", "--", git_url, f"{ref}:{ref}", config=auth, timeout=CLONE_TIMEOUT,
                 transport=True)
    except RepoError as e:
        error = "\n".join(e.message.strip().splitlines()[-5:])[:1000]
        return {"ok": False, "error": error, **({"reason": "auth"} if e.code == "team_repo_auth_failed" else {})}
    return {"ok": True, "sha": sha.strip()}


_CLEAN_CHECKOUT = """
import shutil
import sys
from pathlib import Path
for entry in Path(sys.argv[1]).iterdir():
    if entry.is_dir() and not entry.is_symlink():
        shutil.rmtree(entry)
    else:
        entry.unlink()
"""


def drop_empty_issue_branch(
    settings: Settings, operator: Operator, repo_path: str | Path, branch: str, *, base_ref: str | None = None
) -> bool:
    """运行结束后：worktree 干净、分支相对起点没有任何提交，就删掉 worktree 和分支（Multica
    「没有产生改动的运行不留下任何东西」）。承载了之前几轮成果的分支、有未提交改动的都保留。"""
    repo = _repo(operator, repo_path)
    code, status = _git(settings, operator, repo, "status", "--porcelain", "--ignored", check=False)
    if code != 0 or status.strip() or not base_ref:
        return False
    head = _commit(settings, operator, repo, "HEAD")
    if head != base_ref or _commit(settings, operator, repo, f"refs/heads/{branch}") != head:
        return False
    # Other local branches and stashes can contain private work even when HEAD is unchanged.
    _, refs = _git(settings, operator, repo, "for-each-ref", "--format=%(refname)",
                   "refs/heads", "refs/stash", "refs/kwork")
    if refs.splitlines() != [f"refs/heads/{branch}"]:
        return False
    _operator_script(settings, operator, repo, _CLEAN_CHECKOUT, str(repo))
    clear_published_view(settings, operator, repo)
    return True


def admin_handlers(node_ops: Any) -> dict[str, Any]:
    """``team_repo_prepare {user_id, workspace, git_url, ref?, env?}``：CP 预热 / 测试用。"""
    from awb_common.node_ops import NodeOpsError

    def prepare(params: dict[str, Any]) -> dict[str, Any]:
        operator = node_ops._operator(params)  # noqa: SLF001 - 与 NodeOperations 内置操作同一套取 operator
        try:
            return prepare_project_workspace(
                node_ops.settings,
                node_ops.store,
                operator,
                workspace=str(params.get("workspace") or ""),
                git_url=params.get("git_url") or None,
                ref=params.get("ref") or None,
                env=dict(params.get("env") or {}),
            )
        except RepoError as e:
            raise NodeOpsError(e.message, e.code) from e

    return {"team_repo_prepare": prepare}
