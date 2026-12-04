"""Persistent filesystem identity and idle leases for Team engine daemons."""

from __future__ import annotations

import hashlib
import json
import os
import stat
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from awb_common.fs_identity import as_operator, root_only
from awb_common.isolation import claude_home_link_target, codex_home_links, platform_socket_root
from awb_common.team_runtime import chat_temp_path, employee_runtime_root, prepare_chat_temp_path
from awb_common.ownership import open_operator_dir
from awb_node.session.runtime_assets import UserRuntimeSettings

IDLE_SECONDS = 300


def _digest(*parts: Any) -> str:
    return hashlib.sha256(json.dumps(parts, separators=(",", ":")).encode()).hexdigest()


def scope_key(digest: str) -> str:
    # Keep Codex's server-side socket alias below Linux's 108-byte sun_path,
    # including the daemon-generated 64-character socket filename.
    return "t-" + digest[:22]


def _directory(parent: int, name: str, uid: int, gid: int, mode: int) -> int:
    try:
        os.mkdir(name, mode, dir_fd=parent)
    except FileExistsError:
        pass
    fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    try:
        info = os.fstat(fd)
        if stat.S_IMODE(info.st_mode) != mode:
            os.fchmod(fd, mode)
        if (info.st_uid, info.st_gid) != (uid, gid):
            os.fchown(fd, uid, gid)
        return fd
    except BaseException:
        os.close(fd)
        raise


def _user_asset_mounts(operator: Any, target_home: Path) -> tuple[tuple[str, str], ...]:
    personal_home = Path(operator.personal_root) / "home"
    mounts: dict[Path, Path] = {}
    if not personal_home.is_dir() or personal_home.is_symlink():
        return ()
    with as_operator(getattr(operator, "unix_uid", None), getattr(operator, "unix_gid", None)):
        for name in (".claude", ".agents", ".codex"):
            base = personal_home / name / "skills"
            if not base.is_dir() or base.resolve() != base:
                continue
            for source in sorted(base.iterdir()):
                if (source.name.startswith((".", "team-")) or any(c in source.name for c in "\r\n")
                        or not source.is_dir()
                        or source.resolve() != source):
                    continue
                for native in ((name, ".agents", ".claude") if name != ".codex" else (name,)):
                    target = target_home / native / "skills" / source.name
                    if native == name:
                        mounts[target] = source
                    else:
                        mounts.setdefault(target, source)
        for path in ((".claude", "commands"), (".claude", "agents")):
            source = personal_home.joinpath(*path)
            if source.is_dir() and source.resolve() == source:
                mounts[target_home.joinpath(*path)] = source
        local_plugins = personal_home / ".claude" / "plugins"
        if local_plugins.is_dir() and local_plugins.resolve() == local_plugins:
            for source in sorted(local_plugins.iterdir()):
                if (source.name.startswith(".") or source.name in ("cache", "data", "marketplaces")
                        or not source.is_dir() or source.resolve() != source):
                    continue
                if any(marker.is_file() and marker.resolve() == marker
                       for marker in (source / ".claude-plugin" / "plugin.json", source / "plugin.json")):
                    mounts[target_home / source.relative_to(personal_home)] = source
        for engine, manifest in ((".claude", ".claude-plugin"), (".codex", ".codex-plugin")):
            cache = personal_home / engine / "plugins" / "cache"
            if not cache.is_dir() or cache.resolve() != cache:
                continue
            for source in sorted(cache.glob("*/*/*")):
                marker = source / manifest / "plugin.json"
                if source.is_dir() and source.resolve() == source and marker.is_file() and marker.resolve() == marker:
                    mounts[target_home / source.relative_to(personal_home)] = source
    return tuple((str(source), str(target)) for target, source in sorted(mounts.items()))


@dataclass(frozen=True)
class TeamRuntimeScope:
    root: Path
    cwd: Path
    key: str
    memory_bind: tuple[str, str] | None = None
    git_objects: Path | None = None
    user_assets: tuple[tuple[str, str], ...] = ()
    user_settings: UserRuntimeSettings = UserRuntimeSettings()
    disabled_paths: tuple[str, ...] = ()
    chat_dir: Path | None = None

    @property
    def home(self) -> Path:
        return self.root / "home"

    @property
    def state(self) -> Path:
        return self.root / "state"

    @staticmethod
    def employee_root(settings: Any, operator: Any) -> Path:
        return employee_runtime_root(settings.data_dir, operator.id)

    @classmethod
    def for_run(cls, settings: Any, operator: Any, payload: dict[str, Any], cwd: Path | str) -> TeamRuntimeScope:
        cwd = Path(cwd)
        if cwd != cwd.resolve(strict=True):
            raise ValueError("Team runtime workspace must be a canonical path")
        for field in ("chat_id", "issue_id", "goal_id", "run_id"):
            if payload.get(field):
                break
        else:
            raise ValueError("Team runtime requires a conversation, task, goal or run ID")
        anchor = (payload.get("resume") or {}).get("resume_anchor") or {}
        spec = anchor.get("workspace_spec") or payload.get("workspace") or {}
        project = spec.get("project_id")
        owner = (payload.get("employee") or {}).get("user_id") or operator.name
        workspace = cwd.relative_to(Path(operator.personal_root))
        digest = _digest(owner, project, field, str(payload[field]), workspace.as_posix())
        root = cls.employee_root(settings, operator) / digest
        chat_dir = None
        if field == "chat_id" and not (payload.get("issue_id") or payload.get("goal_id")):
            chat_dir = chat_temp_path(Path(operator.personal_root), payload[field])
        memory = payload.get("memory") or {}
        memory_key = memory.get("scope_key")
        memory_bind = None
        if memory.get("enabled") and isinstance(memory_key, str) and memory_key.startswith("ssh:awb:"):
            directory = "ssh-awb-" + hashlib.sha256(memory_key.encode()).hexdigest()[:16]
            source = Path(operator.personal_root) / "state" / "maker-memory" / directory
            memory_bind = (str(source), str(root / "state" / "maker-memory" / directory))
        git_objects = None
        if spec.get("type") == "git":
            from awb_node.team.repos import published_view_path

            git_objects = published_view_path(settings, operator, cwd)
        home = root / "home"
        assets = _user_asset_mounts(operator, home)
        disabled = set(payload.get("disabled_skills") or [])
        disabled_paths = tuple(
            str(Path(target) / name)
            for source, target in assets
            if Path(target).parent.name == "skills" and Path(target).name in disabled
            for name in ("SKILL.md", "skill.md")
            if (Path(source) / name).is_file()
        )
        return cls(root=root, cwd=cwd, key=scope_key(digest), memory_bind=memory_bind,
                   git_objects=git_objects, user_assets=assets,
                   user_settings=UserRuntimeSettings.read(operator, home), disabled_paths=disabled_paths,
                   chat_dir=chat_dir)

    def claude_local_plugins(self) -> list[dict[str, str]]:
        enabled = dict(self.user_settings.claude_plugins)
        return [
            {"type": "local", "path": target}
            for _, target in self.user_assets
            if Path(target).parent == self.home / ".claude" / "plugins"
            and enabled.get(Path(target).name, True)
        ]

    def mount_identity(self) -> tuple[tuple[Path, int, int], ...]:
        paths = [self.root, self.cwd]
        if self.memory_bind:
            paths.append(Path(self.memory_bind[0]))
        if self.git_objects is not None:
            paths.append(self.git_objects)
        if self.chat_dir is not None:
            if self.chat_dir.resolve(strict=True) != self.chat_dir:
                raise ValueError("Team chat temp mount must be a canonical path")
            paths.append(self.chat_dir)
        identity = []
        for path in [*paths, *(Path(source) for source, _ in self.user_assets)]:
            info = path.lstat()
            if not stat.S_ISDIR(info.st_mode):
                raise ValueError(f"Team runtime mount is not a directory: {path}")
            identity.append((path, info.st_dev, info.st_ino))
        return tuple(identity)

    def mount_key(self) -> tuple:
        return self.mount_identity(), self.memory_bind, self.user_assets, self.user_settings, self.disabled_paths

    def socket_dir(self, settings: Any, operator: Any, engine: str) -> Path:
        return platform_socket_root(settings.data_dir, operator.id) / "team" / self.key / engine

    @root_only
    def prepare(self, operator: Any) -> None:
        if operator.unix_uid is None or operator.unix_gid is None:
            raise ValueError("Team runtime requires an operator OS identity")
        uid, gid = operator.unix_uid, operator.unix_gid
        if self.chat_dir is not None:
            personal = Path(operator.personal_root)
            if self.chat_dir != chat_temp_path(personal, self.chat_dir.name):
                raise ValueError("invalid Team chat temp mount")
            prepare_chat_temp_path(personal, self.chat_dir.name, uid=uid, gid=gid)
        opened: list[int] = []
        try:
            base = os.open(self.root.parents[2], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            opened.append(base)
            for name in self.root.parts[-3:]:
                base = _directory(base, name, 0, 0, 0o711)
                opened.append(base)
            for name in ("home", "state"):
                opened.append(_directory(base, name, uid, gid, 0o700))
            home, state = opened[-2:]
            for parts in (("tmp",), (".agents", "skills"), (".claude", "skills"), (".codex", "skills"),
                          (".claude", "commands"), (".claude", "agents"),
                          (".claude", "plugins"), (".codex", "plugins"),
                          (".xdt-server", "v1", "claude-home"), (".xdt-server", "v1", "codex-home")):
                parent = home
                for name in parts:
                    parent = _directory(parent, name, uid, gid, 0o700)
                    opened.append(parent)
            links = [
                (self.home / ".xdt-server" / "v1" / "claude-home" / name, claude_home_link_target(name))
                for name in ("skills", "commands", "agents", "plugins")
            ] + list(codex_home_links(self.root))
            for path, target in links:
                relative = path.relative_to(self.home)
                parent = open_operator_dir(home, relative.parts[:-1], uid=uid, gid=gid, mode=0o700)
                try:
                    try:
                        os.symlink(target, relative.name, dir_fd=parent)
                    except FileExistsError:
                        if os.readlink(relative.name, dir_fd=parent) != target:
                            raise ValueError(f"invalid Team runtime customization link: {relative}")
                    os.chown(relative.name, uid, gid, dir_fd=parent, follow_symlinks=False)
                finally:
                    os.close(parent)
            if self.memory_bind:
                source, target = map(Path, self.memory_bind)
                opened.append(open_operator_dir(Path(operator.personal_root),
                                                source.relative_to(operator.personal_root).parts,
                                                uid=uid, gid=gid, mode=0o700))
                opened.append(open_operator_dir(state, target.relative_to(self.state).parts,
                                                uid=uid, gid=gid, mode=0o700))
        finally:
            for fd in reversed(opened):
                os.close(fd)


class ScopedDaemonLeases:
    """Keep a scoped daemon available while its adapter is connected."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._users: dict[str, int] = {}
        self._timers: dict[str, threading.Timer] = {}

    def acquire(self, key: str) -> None:
        with self._lock:
            timer = self._timers.pop(key, None)
            if timer is not None:
                timer.cancel()
            self._users[key] = self._users.get(key, 0) + 1

    def release(self, key: str, stop: Any) -> None:
        def reap() -> None:
            with self._lock:
                if self._timers.get(key) is timer:
                    self._timers.pop(key)
                    stop(key)

        with self._lock:
            users = self._users[key] - 1
            if users:
                self._users[key] = users
                return
            self._users.pop(key)
            timer = threading.Timer(IDLE_SECONDS, reap)
            timer.daemon = True
            self._timers[key] = timer
            timer.start()
