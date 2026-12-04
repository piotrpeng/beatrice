"""共享文件夹在节点上的同步（控制面见 ``awb_cp/team/project_files.py``，方案见 ADR-0038）。

- 运行开始 :func:`pull`：先把工位里上次没传上去的改动传上去（上次传回失败，或老的目录资源头一回：没有基线时工位里的
  文件都按「新增」传，撞上就另存副本），再把工位变成共享文件夹现在的样子
- 运行结束 :func:`push`：和基线比，新增 / 修改 / 删除逐个传回。共享文件夹里同一个文件已被别人改过（409）：文本先做
  三方合并（``git merge-file``），改的不是同一处就合进去；合不了、或不是文本，另存为「名字（员工名 的版本）.扩展名」。
  别人改过的文件这边删了：不删

动工位文件的事都以 operator 身份做（降权起 ``shared_folder_worker.py``），root 只读写自己的状态目录
``<data_dir>/team-shared/<uid>/<工作区>.json`` 和内容缓存 ``<data_dir>/team-shared-cache/<sha>``（合并要基线内容）。
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import posixpath
import re
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Callable, Iterator
from urllib.parse import quote

from awb_common import json_codec


log = logging.getLogger(__name__)

WORKER = Path(__file__).with_name("shared_folder_worker.py")
#: worker 多久没有进展（读写不动）就当卡死
WORKER_TIMEOUT = 900.0
WATCH_SEC = 5.0
CHUNK = 1024 * 1024
CACHE_DAYS = 14
MERGE_MAX_BYTES = 5 * 1024 * 1024


class SyncError(Exception):
    pass


# ---------------------------------------------------------------------------
# operator 身份的工位读写
# ---------------------------------------------------------------------------


def _argv(command: str, ws: Path) -> list[str]:
    # 脚本内容经 -c 交给子进程：节点代码目录是 awb:awb 0750，operator 读不到包里的文件
    return [sys.executable, "-I", "-c", WORKER.read_text(encoding="utf-8"), command, str(ws)]


def _env() -> dict[str, str]:
    return {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "LANG": "C.UTF-8"}


def _spawn_worker(settings: Any, op: Any, command: str, ws: Path, *, stderr: Any) -> subprocess.Popen:
    from awb_common.isolation import spawn_as_operator
    from awb_node.git.git_probe import drop_privileges_preexec

    argv = _argv(command, ws)
    io = {"stdin": subprocess.PIPE, "stdout": subprocess.PIPE, "stderr": stderr}
    if getattr(op, "kind", None) != "ai":
        return subprocess.Popen(argv, cwd="/", env=_env(), **io,
                                preexec_fn=drop_privileges_preexec(op.unix_uid, op.unix_gid))
    from awb_node.team.repos import platform_git_scope

    if ws != ws.resolve(strict=True):
        raise SyncError("shared folder workspace must be a canonical path")
    scope = platform_git_scope(settings, op, ws)
    argv[0] = "python3"
    env = {**_env(), "HOME": str(scope.home), "TMPDIR": str(scope.home / "tmp")}
    return spawn_as_operator(settings, op, argv, cwd=ws, env=env, **io, scoped_root=scope.root,
                             include_agent_tools=False, new_session=False)


def _worker(settings: Any, op: Any, command: str, ws: Path, stdin: bytes) -> bytes:
    with _spawn_worker(settings, op, command, ws, stderr=subprocess.PIPE) as worker:
        try:
            out, err = worker.communicate(stdin, timeout=WORKER_TIMEOUT)
        except subprocess.TimeoutExpired:
            worker.kill()
            worker.communicate()
            raise
        if worker.returncode:
            raise SyncError(f"shared folder {command} failed: {err.decode('utf-8', 'replace')[-500:]}")
        return out


def scan(settings: Any, op: Any, ws: Path, known: dict[str, Any]) -> dict[str, Any]:
    return json_codec.loads(_worker(settings, op, "scan", ws, json.dumps({"known": known}).encode()))


class _Reader:
    """包一层读流：每读一块记一次进展；给了 ``out`` 就把读到的同时写进去、算哈希（边下载边进缓存）。"""

    def __init__(self, raw: Any, touch: Callable[[], None], out: Any = None) -> None:
        self.raw, self.touch, self.out = raw, touch, out
        self.digest = hashlib.sha256()
        self.size = 0

    def read(self, n: int = CHUNK) -> bytes:
        data = self.raw.read(n if n is not None and n >= 0 else CHUNK)
        self.touch()
        if self.out is not None:
            self.digest.update(data)
            self.out.write(data)
        self.size += len(data)
        return data


class _Stream:
    """边写边读的 worker（往工位写、从工位导出）：文件内容走管道，不整份进内存。多久（``WORKER_TIMEOUT``）没有进展
    才算卡死、杀掉：整个共享文件夹传下来可以花很久。"""

    def __init__(self, settings: Any, op: Any, command: str, ws: Path) -> None:
        self.command = command
        self._err = tempfile.TemporaryFile()
        try:
            self.proc = _spawn_worker(settings, op, command, ws, stderr=self._err)
        except BaseException:
            self._err.close()
            raise
        self.last = time.monotonic()
        self._done = threading.Event()
        threading.Thread(target=self._watch, daemon=True, name=f"shared-folder-{command}").start()

    def touch(self) -> None:
        self.last = time.monotonic()

    def _watch(self) -> None:
        while not self._done.wait(WATCH_SEC):
            if time.monotonic() - self.last > WORKER_TIMEOUT:
                log.warning("shared folder %s made no progress for %ss, killing it", self.command, WORKER_TIMEOUT)
                self.proc.kill()
                return

    def finish(self, *, keep: bool) -> bytes:
        """输入给完了：关掉 stdin，收完输出（``keep`` 为假只读掉不留），等它退出。"""
        assert self.proc.stdin is not None and self.proc.stdout is not None
        if not self.proc.stdin.closed:
            self.proc.stdin.close()
        if keep:
            out = self.proc.stdout.read()
        else:
            out = b""
            while self.proc.stdout.read(CHUNK):
                self.touch()
        if self.proc.wait():
            raise self._failed()
        return out

    def _failed(self) -> SyncError:
        self._err.seek(0)
        return SyncError(f"shared folder {self.command} failed: {self._err.read().decode('utf-8', 'replace')[-500:]}")

    def __enter__(self) -> _Stream:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self._done.set()
        if self.proc.poll() is None:
            self.proc.kill()
        code = self.proc.wait()
        for pipe in (self.proc.stdin, self.proc.stdout):
            try:
                if pipe is not None:
                    pipe.close()
            except OSError:
                pass
        try:
            if isinstance(exc, BrokenPipeError) and code:
                raise self._failed() from exc  # worker 先退出了：报它自己的错，不报「管道断了」
        finally:
            self._err.close()


class _Export:
    """worker 按给定顺序（排好序）把工位里这些文件打成 tar 流出来；``take(路径)`` 按同样的顺序逐个取，取到的是正从管道
    里来的读流，读完（或取下一个时跳过没读完的）再往后走。读不到的文件 worker 会跳过，``take`` 返回 None。"""

    def __init__(self, settings: Any, op: Any, ws: Path, paths: list[str]) -> None:
        self._worker: _Stream | None = None
        self._tar: tarfile.TarFile | None = None
        self._pending: tarfile.TarInfo | None = None
        self._eof = not paths
        if paths:
            self._worker = _Stream(settings, op, "export", ws)
            assert self._worker.proc.stdin is not None
            self._worker.proc.stdin.write(json.dumps(paths).encode())
            self._worker.proc.stdin.close()
            self._tar = tarfile.open(fileobj=_Reader(self._worker.proc.stdout, self._worker.touch), mode="r|")

    def take(self, path: str) -> tuple[int, Any] | None:
        while True:
            if self._pending is None and not self._eof:
                assert self._tar is not None
                self._pending = self._tar.next()
                self._eof = self._pending is None
            if self._pending is None:
                return None
            if self._pending.name < path:
                self._pending = None
                continue
            if self._pending.name > path or not self._pending.isfile():
                return None
            info, self._pending = self._pending, None
            assert self._tar is not None
            return info.size, self._tar.extractfile(info)

    def __enter__(self) -> _Export:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        if self._worker is None:
            return
        with self._worker:
            if exc_type is None:
                self._worker.finish(keep=False)


@contextmanager
def _export_one(settings: Any, op: Any, ws: Path, path: str) -> Iterator[tuple[int, Any]]:
    """单独再从工位读一个文件（大文件另存副本时内容要再传一遍）。"""
    with _Export(settings, op, ws, [path]) as exported:
        got = exported.take(path)
        if got is None:
            raise SyncError(f"{path} could not be read")
        yield got


def remove(settings: Any, op: Any, ws: Path, paths: list[str]) -> None:
    if paths:
        _worker(settings, op, "remove", ws, json.dumps(paths).encode())


# ---------------------------------------------------------------------------
# root 的状态与缓存
# ---------------------------------------------------------------------------


def _private_dir(path: Path) -> Path:
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(path, 0o700)
    return path


def state_path(settings: Any, op: Any, workspace: str) -> Path:
    return _private_dir(Path(settings.data_dir) / "team-shared" / str(op.unix_uid)) / f"{workspace}.json"


def load_state(settings: Any, op: Any, workspace: str, resource_id: str) -> dict[str, Any] | None:
    try:
        state = json_codec.loads(state_path(settings, op, workspace).read_text())
    except (OSError, ValueError):
        return None
    return state if state.get("resource_id") == resource_id else None


def save_state(settings: Any, op: Any, workspace: str, resource_id: str, base: dict[str, str],
               stat: dict[str, Any], *, migrated: bool = False) -> None:
    path = state_path(settings, op, workspace)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json_codec.dump_text({"resource_id": resource_id, "base": base, "stat": stat, "migrated": migrated}))
    os.replace(tmp, path)


def _cache_dir(settings: Any) -> Path:
    return _private_dir(Path(settings.data_dir) / "team-shared-cache")


def _cached(settings: Any, sha: str) -> Path | None:
    """缓存里按内容哈希存的文件；内容和键对不上（旧版本按清单里的旧哈希存进来的）就删掉、当没命中。按块算哈希，不整份读。"""
    path = _cache_dir(settings) / sha
    try:
        with path.open("rb") as fh:
            ok = hashlib.file_digest(fh, "sha256").hexdigest() == sha
    except OSError:
        return None
    if not ok:
        path.unlink(missing_ok=True)
        return None
    return path


def cache_get(settings: Any, sha: str) -> bytes | None:
    """合并用的内容：只取 ``MERGE_MAX_BYTES`` 以内的（更大的不做合并），没命中或内容对不上返回 None。"""
    try:
        if (_cache_dir(settings) / sha).stat().st_size > MERGE_MAX_BYTES:
            return None
    except OSError:
        return None
    path = _cached(settings, sha)
    return path.read_bytes() if path is not None else None


def cache_put(settings: Any, sha: str, data: bytes) -> None:
    if hashlib.sha256(data).hexdigest() != sha:
        return
    path = _cache_dir(settings) / sha
    if path.exists():
        os.utime(path)
        return
    fd, tmp = tempfile.mkstemp(dir=_cache_dir(settings))
    with os.fdopen(fd, "wb") as fh:
        fh.write(data)
    os.replace(tmp, path)


def cache_prune(settings: Any) -> None:
    cutoff = time.time() - CACHE_DAYS * 86400
    for entry in _cache_dir(settings).iterdir():
        try:
            if entry.stat().st_mtime < cutoff:
                entry.unlink()
        except OSError:
            continue


# ---------------------------------------------------------------------------
# 和控制面
# ---------------------------------------------------------------------------


def _q(path: str) -> str:
    return quote(path, safe="")


def remote_files(cp: Any, resource_id: str, run_id: str = "") -> tuple[dict[str, str], list[str]]:
    """→ ({文件路径: sha}, [空文件夹])"""
    suffix = f"?run_id={_q(run_id)}" if run_id else ""
    data = cp.get_json(f"/node/v1/project-resources/{resource_id}/manifest{suffix}")
    files = {f["path"]: f["sha256"] for f in data["files"] if f["kind"] == "file"}
    dirs = [f["path"] for f in data["files"] if f["kind"] == "dir"]
    return files, dirs


def download(settings: Any, cp: Any, resource_id: str, path: str,
             consume: Callable[[int, Any], None] | None = None, *, run_id: str = "") -> str:
    """下载共享文件夹里的一个文件：边下边算哈希、写进缓存，给了 ``consume(大小, 读流)`` 就同时交给它（写工位的 tar）。
    整份内容不进内存。返回内容真实的 sha（拿清单和取内容之间别人改了，就是新内容的）。"""
    fd, tmp = tempfile.mkstemp(dir=_cache_dir(settings))
    suffix = f"&run_id={_q(run_id)}" if run_id else ""
    try:
        with os.fdopen(fd, "wb") as out, cp.open_stream(
                f"/node/v1/project-resources/{resource_id}/files/content?path={_q(path)}{suffix}") as (size, body):
            tee = _Reader(body, lambda: None, out)
            if consume is not None:
                consume(size, tee)
            while tee.read(CHUNK):
                pass
        if tee.size != size:
            raise SyncError(f"{path}: got {tee.size} of {size} bytes")
        sha = tee.digest.hexdigest()
        os.replace(tmp, _cache_dir(settings) / sha)
        return sha
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def _write(settings: Any, cp: Any, op: Any, ws: Path, resource_id: str, files: dict[str, str],
           dirs: list[str], run_id: str) -> dict[str, str]:
    """把共享端这些文件（路径 → 清单里的 sha）写进工位：缓存里有就从缓存读，没有就边下载边写（同时进缓存），
    整份内容不进内存。返回 {路径: 写进去的内容的 sha}。"""
    written: dict[str, str] = {}
    with _Stream(settings, op, "write", ws) as worker:
        assert worker.proc.stdin is not None
        with tarfile.open(fileobj=worker.proc.stdin, mode="w|") as tar:
            for d in dirs:
                info = tarfile.TarInfo(d)
                info.type, info.mode = tarfile.DIRTYPE, 0o755
                tar.addfile(info)
            for rel, sha in files.items():
                def add(size: int, body: Any, rel: str = rel) -> None:
                    info = tarfile.TarInfo(rel)
                    info.size, info.mode, info.mtime = size, 0o644, int(time.time())
                    tar.addfile(info, _Reader(body, worker.touch))

                cached = _cached(settings, sha)
                if cached is None:
                    written[rel] = download(settings, cp, resource_id, rel, add, run_id=run_id)
                    continue
                with cached.open("rb") as fh:
                    add(os.fstat(fh.fileno()).st_size, fh)
                written[rel] = sha
        worker.finish(keep=True)
    return written


def _conflict_sha(error: Any) -> str | None:
    """409 冲突 → 共享文件夹里现在的 sha（不存在为空串）；别的错误返回 None。"""
    if getattr(error, "status", 0) == 409 and getattr(error, "code", "") == "team_project_file_conflict":
        return str((getattr(error, "data", None) or {}).get("sha256") or "")
    return None


def is_text(data: bytes) -> bool:
    if len(data) > MERGE_MAX_BYTES or b"\x00" in data[:8192]:
        return False
    try:
        data.decode("utf-8")
    except UnicodeDecodeError:
        return False
    return True


def merge3(mine: bytes, base: bytes, theirs: bytes) -> bytes | None:
    """``git merge-file``：两边改的不是同一处就返回合并结果，有冲突返回 None。"""
    with tempfile.TemporaryDirectory() as tmp:
        names = []
        for name, data in (("mine", mine), ("base", base), ("theirs", theirs)):
            path = os.path.join(tmp, name)
            with open(path, "wb") as fh:
                fh.write(data)
            names.append(path)
        # git merge-file is standalone. Use the temporary directory so Git
        # does not try to open the node process's enclosing checkout.
        done = subprocess.run(["git", "merge-file", "-p", *names], cwd=tmp, env=_env(),
                              capture_output=True, timeout=60, check=False)
    return done.stdout if done.returncode == 0 else None


def copy_name(path: str, employee: str, n: int) -> str:
    head, name = posixpath.split(path)
    stem, ext = posixpath.splitext(name)
    if stem.startswith(".") and not ext:
        stem, ext = name, ""
    suffix = f"（{employee or 'digital employee'} 的版本{'' if n == 1 else f' {n}'}）"
    return posixpath.join(head, f"{stem}{suffix}{ext}")


def upload_changes(settings: Any, cp: Any, op: Any, ws: Path, run_id: str, resource_id: str, employee: str, *,
                   local: dict[str, Any], base: dict[str, str],
                   remote: dict[str, str]) -> tuple[dict[str, Any], dict[str, str]]:
    """把工位相对基线的改动传回。返回 (结果, 新基线)。``base`` 为空 = 没有基线（工位里的都按新增传）。

    文件内容边从工位读边传（worker 导出的 tar 流），不整份进内存；只有能做三方合并的小文件（``MERGE_MAX_BYTES`` 以内）
    先读出来，撞上 409 时合并要用。"""
    result: dict[str, Any] = {"ok": True, "applied": 0, "merged": 0, "copies": [], "skipped": []}
    new_base = dict(base)
    url = f"/node/v1/project-resources/{resource_id}/files"

    def put(path: str, content: bytes | tuple[int, Any], expected: str, conflict_of: str = "") -> None:
        target = (f"{url}/content?path={_q(path)}&base={expected}&run_id={_q(run_id)}"
                  + (f"&conflict_of={_q(conflict_of)}" if conflict_of else ""))
        if isinstance(content, bytes):
            cp.put_bytes(target, content)
        else:
            cp.put_stream(target, content[1], content[0])

    def save_copy(path: str, data: bytes | None, sha: str) -> None:
        """另存副本；``data`` 为 None（大文件）时每次重新从工位读一遍。"""
        for n in range(1, 50):
            target = copy_name(path, employee, n)
            try:
                if data is not None:
                    put(target, data, "none", conflict_of=path)
                else:
                    with _export_one(settings, op, ws, path) as content:
                        put(target, content, "none", conflict_of=path)
            except Exception as error:  # noqa: BLE001
                conflict = _conflict_sha(error)
                if conflict is None:
                    raise
                if conflict != sha:
                    continue
            result["copies"].append({"path": path, "copy": target})
            return
        raise SyncError(f"no free name for a copy of {path}")

    changed = sorted(p for p, f in local.items() if f["sha"] != base.get(p) and remote.get(p) != f["sha"])
    with _Export(settings, op, ws, changed) as exported:
        for path in sorted(set(local) | set(base)):
            mine = local.get(path)
            was = base.get(path)
            try:
                if mine is None:  # 删了
                    if was is None:
                        continue
                    if path in remote and remote[path] == was:
                        cp.delete(f"{url}?path={_q(path)}&base={was}&run_id={_q(run_id)}")
                        result["applied"] += 1
                    elif path in remote:
                        result["skipped"].append({"path": path, "reason": "changed_by_others"})
                    new_base.pop(path, None)
                    continue
                if mine["sha"] == was or remote.get(path) == mine["sha"]:
                    new_base[path] = mine["sha"]
                    continue
                got = exported.take(path)
                if got is None:
                    raise SyncError(f"{path} could not be read")
                size, body = got
                data = body.read() if size <= MERGE_MAX_BYTES else None
                try:
                    put(path, data if data is not None else got, was or "none")
                    result["applied"] += 1
                except Exception as error:  # noqa: BLE001
                    current = _conflict_sha(error)
                    if current is None:
                        raise
                    merged = None
                    old = cache_get(settings, was) if was and data is not None and is_text(data) else None
                    if current and old is not None and is_text(old):
                        theirs = cache_get(settings, current)
                        if theirs is None:
                            current = download(settings, cp, resource_id, path, run_id=run_id)
                            theirs = cache_get(settings, current)
                        if theirs is not None and is_text(theirs):
                            merged = merge3(data, old, theirs)  # type: ignore[arg-type]
                    if merged is not None:
                        put(path, merged, current)
                        result["merged"] += 1
                    else:
                        save_copy(path, data, mine["sha"])
                new_base[path] = mine["sha"]
            except Exception as error:  # noqa: BLE001 - 一个文件传不上去不挡别的；基线不动，下次运行开始再传
                log.warning("shared folder: %s not synced: %s", path, error)
                result["ok"] = False
                result.setdefault("error", f"{path}: {error}")
                result["skipped"].append({"path": path, "reason": "error"})
    return result, new_base


# ---------------------------------------------------------------------------
# 入口
# ---------------------------------------------------------------------------


def _held(skipped: list[dict[str, Any]]) -> Callable[[str], bool]:
    """这次扫描跳过的路径（太大、读不到、软链、软链目录下的）：既不当成删除，也不拿远端的覆盖。"""
    roots = {s["path"] for s in skipped}
    return lambda path: path in roots or any(path.startswith(r + "/") for r in roots)


def _catch_up_legacy(
    settings: Any, cp: Any, op: Any, payload: dict[str, Any], ws: Path, *, resource_id: str, employee: str,
) -> None:
    """Upload the old project workdir's pending edits once, without exposing that directory to a turn."""
    from awb_node.team.turn_patches import workspace_lock

    name = (payload.get("workspace") or {}).get("legacy_shared_workspace")
    if not name or payload.get("chat_id"):
        return
    if not re.fullmatch(r"tp-[a-f0-9]{10}-[a-f0-9]{10}(?:-tasks)*", name):
        raise SyncError("invalid legacy shared workspace")
    legacy = ws.with_name(name)
    if legacy == ws or legacy.is_symlink() or not legacy.is_dir():
        return
    run_id = str(payload["run_id"])
    with workspace_lock(str(legacy)):
        state = load_state(settings, op, name, resource_id) or {}
        if state.get("migrated"):
            return
        base = state.get("base") or {}
        local = scan(settings, op, legacy, state.get("stat") or {})["files"]
        remote, _ = remote_files(cp, resource_id, run_id)
        pending = {p: file for p, file in local.items() if file["sha"] != base.get(p)}
        if not pending:
            save_state(settings, op, name, resource_id, base, local, migrated=True)
            return
        result, updated = upload_changes(
            settings, cp, op, legacy, run_id, resource_id, employee, local=pending,
            base={p: base[p] for p in pending if p in base}, remote=remote,
        )
        save_state(settings, op, name, resource_id, {**base, **updated}, local, migrated=result["ok"])
        if not result["ok"]:
            raise SyncError(f"shared folder: legacy changes could not be uploaded: {result.get('error', '')}")


def pull(settings: Any, cp: Any, op: Any, payload: dict[str, Any], ws: Path) -> dict[str, Any]:
    """运行开始：传上没传的改动，再把工位变成共享文件夹现在的样子。返回给收尾用的 ``shared`` 信息。"""
    spec = payload.get("workspace") or {}
    resource_id, workspace = str(spec["resource_id"]), str(spec["workspace"])
    employee = str((payload.get("employee") or {}).get("name") or "")
    cache_prune(settings)
    _catch_up_legacy(settings, cp, op, payload, ws, resource_id=resource_id, employee=employee)
    state = load_state(settings, op, workspace, resource_id)
    found = scan(settings, op, ws, (state or {}).get("stat") or {})
    local = found["files"]
    private = bool(payload.get("chat_id"))
    if private and (state or local):
        return {"resource_id": resource_id, "workspace": workspace}
    base: dict[str, str] = (state or {}).get("base") or {}
    remote, _ = remote_files(cp, resource_id, str(payload["run_id"]))
    # 只补传新增和修改；删除不在这里补（工位被回收后重建是空的，不能当成「全删了」）
    pending = [p for p, f in local.items() if base.get(p) != f["sha"] and remote.get(p) != f["sha"]]
    if not private and pending:
        uploaded, _ = upload_changes(settings, cp, op, ws, str(payload["run_id"]), resource_id, employee,
                                     local={p: local[p] for p in pending},
                                     base={p: base[p] for p in pending if p in base}, remote=remote)
        if not uploaded["ok"]:
            # 没传上去的改动只在工位里有：这时再按共享端覆盖 / 删除就丢了，工位和基线都不动，等下一次
            raise SyncError(f"shared folder: local changes could not be uploaded: {uploaded.get('error', '')}")
    remote, dirs = remote_files(cp, resource_id, str(payload["run_id"]))
    held = _held(found["skipped"])
    to_write = {p: sha for p, sha in remote.items() if (local.get(p) or {}).get("sha") != sha and not held(p)}
    # 拿清单和取内容之间别人改了：写进去的是新内容，基线就记新内容的哈希（下载时已按真实哈希进缓存）
    remote.update(_write(settings, cp, op, ws, resource_id, to_write, dirs, str(payload["run_id"])))
    remove(settings, op, ws, [p for p in local if p not in remote and not held(p)])
    stat = scan(settings, op, ws, local)["files"]
    # 合并要基线内容：没在缓存里的小文件补进去（头一回全量，之后只有新的）
    missing = sorted(p for p, f in stat.items()
                     if f["size"] <= MERGE_MAX_BYTES and not (_cache_dir(settings) / f["sha"]).exists())
    with _Export(settings, op, ws, missing) as exported:
        for p in missing:
            if (got := exported.take(p)) is not None:
                cache_put(settings, stat[p]["sha"], got[1].read())
    save_state(settings, op, workspace, resource_id, dict(remote), stat)
    return {"resource_id": resource_id, "workspace": workspace}


def push(settings: Any, cp: Any, op: Any, payload: dict[str, Any], ws: Path, shared: dict[str, Any]) -> dict[str, Any]:
    """运行结束：工位相对基线的改动传回共享文件夹。返回上报给控制面的 ``sync``。"""
    resource_id, workspace = shared["resource_id"], shared["workspace"]
    employee = str((payload.get("employee") or {}).get("name") or "")
    state = load_state(settings, op, workspace, resource_id) or {}
    base: dict[str, str] = state.get("base") or {}
    try:
        found = scan(settings, op, ws, state.get("stat") or {})
        local = found["files"]
        remote, _ = remote_files(cp, resource_id, str(payload["run_id"]))
        held = _held(found["skipped"])
        kept = {p: sha for p, sha in base.items() if held(p)}
        result, new_base = upload_changes(settings, cp, op, ws, str(payload["run_id"]), resource_id, employee,
                                          local=local,
                                          base={p: sha for p, sha in base.items() if p not in kept}, remote=remote)
        new_base.update(kept)  # 跳过的文件基线照旧，下次能读到了再按改动算
        result["skipped"] += found["skipped"]
        save_state(settings, op, workspace, resource_id, new_base, local)
        return result
    except Exception as error:  # noqa: BLE001 - 传回失败照样上报结果；基线不动，下次运行开始再传
        log.warning("shared folder push failed: %s", error)
        return {"ok": False, "applied": 0, "merged": 0, "copies": [], "skipped": [], "error": str(error)[:1000]}
