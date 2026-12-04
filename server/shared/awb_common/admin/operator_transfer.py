"""账号跨节点迁移：按清单比对、只传差异，把 operator 的落盘数据同步到目标节点。

这一层负责文件树，账本行交给 ``store/transfer.py``。两件事必须同时做对，少一半
会静默坏掉：只搬文件不搬行 → 侧栏空空；只搬行不搬文件 → 会话点进去没内容。

**一轮同步**（控制面逐段转发，节点之间不直连）：

1. 源节点 :meth:`OperatorTransfer.manifest_chunks` 吐出清单：每个条目的路径、类型、
   大小、修改时间、权限、软链目标。
2. 目标节点 :meth:`OperatorTransfer.plan` 拿清单比对暂存树：目录和软链当场建好，
   源上已没有的条目删掉，内容不同的普通文件记进 need 清单。
3. 源节点 :meth:`OperatorTransfer.export_chunks` 按 need 清单流式吐出文件内容
   （最后一轮顺带账本行），帧格式见下。
4. 目标节点 :meth:`OperatorTransfer.stage` 边收边写进暂存树，属主、权限、修改时间
   当场落好，不再事后整棵 chown。

预拷贝时用户照常在用，可以跑多轮；冻结后再跑一轮补齐增量，然后
:meth:`OperatorTransfer.commit` 把暂存树改名落位、导入账本行。暂存树放在
``operators_root/.awb-migrate/<user_id>/``，与账号目录同盘，落位是改名不是复制；
失败时保留，下次重试只补缺的部分。

文件比对看「大小 + 纳秒修改时间 + 权限」。目标写入的修改时间取自清单而不是读到
的内容：预拷贝中途被改过的文件，内容和清单时间对不上，下一轮必然重传。冻结后的
最后一轮没人再写，两边一致。

搬什么：``personal_root`` 下的 ``home/``、``workspaces/``，以及 ``state/`` 里的用户数据
（``_STATE_KEEP`` 列的那几项）。**不搬**运行态（``state/{ccmgr,tmux-logs}``、codex 的
socket、``home/tmp/``）、套接字/管道这类特殊文件，和派生凭据（``codex-home/auth.json``）——后者由目标节点按平台订阅
重新派生；搬过去等于复制认证目录，违反隔离不变量第 13 条。硬链按普通文件各传一份。

注意 ``home/.xdt-server/v1/claude-home/projects``（Claude transcript）与
``codex-home/{sessions,archived_sessions}``（Codex rollout）**必须搬**：那正是续聊
要用的东西。这两个 home 目录只能按文件排除凭据，不能整棵不要。

``codex-home/config.toml`` **要搬**：它现在不装凭证（provider 锁走 spawn 时的 ``-c``），
装的是用户自己的东西——装了哪些 codex 插件、信任了哪些 hook、信过哪些项目目录。不搬
的表现是迁移完插件全没了，而且是静默的（文件在、启用条目不在）。与
``~/.claude/settings.json`` 同等对待。

**源节点读用户目录时一律不跟软链**（``os.fwalk`` + 逐级 ``O_NOFOLLOW``）：预拷贝期间
用户在线，能把某个目录换成指向 ``/etc`` 的软链，跟进去就等于以 root 身份替用户读
系统文件。

帧格式（export → stage）：每帧一行 JSON 头，后跟头里声明的字节数。

- ``{"f": rel, "n": size}`` + 文件内容
- ``{"rows": n, "counts": {...}, "root": 源 personal_root}`` + 账本行 JSON（只在最后一轮）
- ``{"end": true, "files": k, "bytes": b, "sha256": hex}``：结尾，摘要覆盖全部文件内容
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import shutil
import stat
import uuid
from pathlib import Path
from typing import Any, BinaryIO, Iterable, Iterator

from awb_common import json_codec
from awb_common.ownership import chown_fd_to_operator, chown_path_to_operator
from awb_common.store.transfer import TransferError
from awb_common.team_runtime import employee_published_root, employee_runtime_root

log = logging.getLogger("awb.node-ops.transfer")

PROTOCOL_VERSION = 2

#: 暂存根目录名，放在 operators_root 下（与账号目录同盘，落位靠改名）。
STAGING_DIRNAME = ".awb-migrate"

#: 归档里 home 下的排除项（相对 personal_root 的 posix 路径）。运行态 tmp，以及
#: 由平台在目标节点重新派生的 codex 凭证文件。
#:
#: ``codex-home/config.toml`` **不在这里**：它不再是平台生成的文件，而是用户/agent
#: 自己的配置（插件启用、hook 信任、信任项目），是用户数据，必须跟着人走。
_HOME_EXCLUDES = frozenset(
    {
        "home/tmp",
        "home/.xdt-server/v1/codex-home/auth.json",
    }
)

#: ``state`` 下要搬的用户数据：会话到 SSH 主机的绑定、Codex 智能子代理开关、Kwork
#: 记忆（``maker-memory`` 里的全文索引 fts.db 也跟着搬，到了目标节点打开时会重建）。cc-mgr /
#: codex / tmux 的运行态 socket、日志都不搬——目标节点重建即可。落盘时逐项整体替换，
#: 迁回曾经待过的节点也不会残留上次的旧绑定。
_STATE_KEEP = (
    "state/ssh/targets",
    "state/codex/smart-subagent.json",
    "state/maker-memory",
)

_CHUNK = 1024 * 1024
#: 头行上限：路径再长也到不了这个数，超了说明流坏了。
_MAX_HEADER = 64 * 1024
_TMP_PREFIX = ".awb-tmp-"


def frame_header(obj: dict[str, Any]) -> bytes:
    return json.dumps(obj, ensure_ascii=True, separators=(",", ":")).encode("ascii") + b"\n"


def _excluded(rel_posix: str) -> bool:
    if rel_posix.startswith("team-git-published/"):
        parts = rel_posix.split("/")
        if parts[1] not in {"views", "snapshots"} or any(part.startswith(".") for part in parts[1:]):
            return True
        return len(parts) > 3 and parts[1] == "views" and parts[3:] != ["binding.json"]
    if rel_posix == "team-runtime/git-transport" or rel_posix.startswith("team-runtime/git-transport/"):
        return True
    if rel_posix.startswith("team-runtime/"):
        parts = rel_posix.split("/", 2)
        if len(parts) == 3:
            rel_posix = parts[2]
    if rel_posix in _HOME_EXCLUDES:
        return True
    return any(rel_posix.startswith(item + "/") for item in _HOME_EXCLUDES)


def _safe_rel(rel: Any) -> str:
    """清单 / need / 帧里的路径只认 ``home``、``workspaces``、``state`` 下的相对路径。"""
    if not isinstance(rel, str) or not rel or "\x00" in rel or rel.startswith("/"):
        raise TransferError(f"unsafe path: {rel!r}", "transfer_unsafe_member")
    parts = rel.split("/")
    if any(part in ("", ".", "..") for part in parts) or parts[0] not in ("home", "workspaces", "state", "team-runtime", "team-git-published"):
        raise TransferError(f"unsafe path: {rel!r}", "transfer_unsafe_member")
    return rel


def _entry(rel: str, st: os.stat_result, link: str = "") -> list[Any]:
    if stat.S_ISDIR(st.st_mode):
        kind = "d"
    elif stat.S_ISLNK(st.st_mode):
        kind = "l"
    else:
        kind = "f"
    size = st.st_size if kind == "f" else 0
    return [rel, kind, size, st.st_mtime_ns, stat.S_IMODE(st.st_mode) & 0o777, link]


def iter_entries(personal_root: Path, *, team_root: Path | None = None, published: Path | None = None) -> Iterator[list[Any]]:
    """按「父目录先于内容、同级按名字排序」列出要搬的条目（不跟软链）。

    只收目录、普通文件、软链。套接字、管道、设备是运行态，搬过去也用不了。
    """

    def walk(top_rel: str, top: Path | None = None) -> Iterator[list[Any]]:
        top = top if top is not None else personal_root / top_rel
        try:
            top_st = os.lstat(top)
        except OSError:
            return
        if not stat.S_ISDIR(top_st.st_mode):
            return
        yield _entry(top_rel, top_st)
        for dirpath, dirnames, filenames, dirfd in os.fwalk(top, follow_symlinks=False):
            rel_dir = (Path(top_rel) / Path(dirpath).relative_to(top)).as_posix()
            keep: list[str] = []
            for name in sorted(dirnames + filenames):
                rel = f"{rel_dir}/{name}"
                if _excluded(rel):
                    continue
                try:
                    st = os.stat(name, dir_fd=dirfd, follow_symlinks=False)
                except OSError:
                    continue
                if stat.S_ISLNK(st.st_mode):
                    try:
                        link = os.readlink(name, dir_fd=dirfd)
                    except OSError:
                        continue
                    yield _entry(rel, st, link)
                elif stat.S_ISDIR(st.st_mode):
                    yield _entry(rel, st)
                    keep.append(name)
                elif stat.S_ISREG(st.st_mode):
                    yield _entry(rel, st)
            # fwalk 只按这里留下的名字往下走；软链目录不在 dirnames 之外的分支里。
            dirnames[:] = sorted(name for name in dirnames if name in keep)

    yield from walk("home")
    yield from walk("workspaces")
    if team_root is not None:
        yield from walk("team-runtime", team_root)
    if published is not None:
        yield from walk("team-git-published", published)

    emitted: set[str] = set()
    for rel in _STATE_KEEP:
        path = personal_root / rel
        try:
            st = os.lstat(path)
        except OSError:
            continue
        # 中间目录（state、state/ssh）也要进清单，目标侧才有父目录可放、删除时不误删。
        parts = rel.split("/")
        for depth in range(1, len(parts)):
            ancestor = "/".join(parts[:depth])
            if ancestor in emitted:
                continue
            try:
                ancestor_st = os.lstat(personal_root / ancestor)
            except OSError:
                break
            if not stat.S_ISDIR(ancestor_st.st_mode):
                break
            emitted.add(ancestor)
            yield _entry(ancestor, ancestor_st)
        else:
            if stat.S_ISDIR(st.st_mode):
                yield from walk(rel)
            elif stat.S_ISREG(st.st_mode):
                yield _entry(rel, st)
            elif stat.S_ISLNK(st.st_mode):
                try:
                    yield _entry(rel, st, os.readlink(path))
                except OSError:
                    pass


def _open_nofollow(root: Path, rel: str) -> int:
    """逐级 ``O_NOFOLLOW`` 打开 ``root/rel``，路上任何一级是软链都打不开。"""
    parts = rel.split("/")
    fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in parts[:-1]:
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = child
        # O_NONBLOCK：中途被换成管道时 open 不会卡住，下面按类型拒掉。
        return os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    finally:
        os.close(fd)


def _remove(path: Path) -> None:
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return
    if stat.S_ISDIR(st.st_mode):
        shutil.rmtree(path)
    else:
        path.unlink()


def wipe_personal_files(personal_root: Path) -> list[str]:
    """清空 ``home/``、``workspaces/`` 的内容和 ``_STATE_KEEP`` 列的用户数据，保留顶层目录。

    迁移搬走的就是这些；其余 ``state/`` 是节点运行态，不属于用户数据。返回删不掉的条目
    （相对路径加原因），空表示全部清掉。
    """
    targets: list[Path] = []
    for top in ("home", "workspaces"):
        directory = personal_root / top
        if directory.is_dir() and not directory.is_symlink():
            targets.extend(sorted(directory.iterdir()))
    targets.extend(personal_root / rel for rel in _STATE_KEEP)
    failed: list[str] = []
    for path in targets:
        try:
            _remove(path)
        except OSError as error:
            failed.append(f"{path.relative_to(personal_root).as_posix()}: {error}")
    return failed


def _read_header(stream: BinaryIO) -> dict[str, Any] | None:
    line = stream.readline(_MAX_HEADER)
    if not line:
        return None
    if not line.endswith(b"\n"):
        raise TransferError("transfer stream truncated or header too long", "transfer_truncated")
    try:
        header = json_codec.loads(line)
    except ValueError as error:
        raise TransferError(f"bad frame header: {error}", "transfer_bad_stream") from error
    if not isinstance(header, dict):
        raise TransferError("bad frame header", "transfer_bad_stream")
    return header


def _read_exact(stream: BinaryIO, size: int) -> Iterator[bytes]:
    remaining = size
    while remaining:
        data = stream.read(min(remaining, _CHUNK))
        if not data:
            raise TransferError("transfer stream truncated", "transfer_truncated")
        remaining -= len(data)
        yield data


class OperatorTransfer:
    """一个 operator 的迁移同步。源节点用 manifest/export，目标节点用 plan/stage/commit。"""

    def __init__(self, store: Any, settings: Any, admin: Any) -> None:
        self.store = store
        self.settings = settings
        self.admin = admin

    # ── 暂存目录 ────────────────────────────────────────────────────────
    def _stage_dir(self, operator: Any) -> Path:
        root = Path(self.store.operators_root) / STAGING_DIRNAME
        root.mkdir(mode=0o700, exist_ok=True)
        os.chmod(root, 0o700)
        return root / operator.name

    def need_path(self, operator: Any) -> Path:
        return self._stage_dir(operator) / "need.jsonl"

    def clear_staging(self, operator: Any) -> dict[str, Any]:
        stage = self._stage_dir(operator)
        existed = stage.exists()
        shutil.rmtree(stage, ignore_errors=True)
        return {"ok": True, "removed": existed}

    # ── 源节点 ─────────────────────────────────────────────────────────
    def manifest_chunks(self, operator: Any) -> Iterator[bytes]:
        """先校验再返回生成器：错误要在响应开始前抛出，而不是流到一半断掉。"""
        personal_root = Path(operator.personal_root).resolve()
        if not personal_root.is_dir():
            raise TransferError(f"personal root missing: {personal_root}", "transfer_root_missing")
        return self._manifest_gen(personal_root, self._team_root(operator), self._published_root(operator))

    def _team_root(self, operator):
        if getattr(operator, "kind", None) == "ai":
            return employee_runtime_root(self.settings.data_dir, operator.id)
        return None

    def _published_root(self, operator):
        if getattr(operator, "kind", None) == "ai":
            return employee_published_root(self.settings.data_dir, operator.id)
        return None

    def _manifest_gen(self, personal_root: Path, team_root: Path | None = None, published: Path | None = None) -> Iterator[bytes]:
        buf = bytearray(frame_header({"v": PROTOCOL_VERSION, "root": str(personal_root)}))
        count = 0
        for entry in iter_entries(personal_root, team_root=team_root, published=published):
            buf += json.dumps(entry, ensure_ascii=True, separators=(",", ":")).encode("ascii") + b"\n"
            count += 1
            if len(buf) >= _CHUNK:
                yield bytes(buf)
                buf.clear()
        buf += frame_header({"end": True, "count": count})
        yield bytes(buf)

    def export_chunks(
        self, operator: Any, need_lines: Iterable[bytes], *, rows: bool
    ) -> Iterator[bytes]:
        """按 need 清单的顺序吐出文件内容帧。期间消失或变成非普通文件的条目跳过。"""
        personal_root = Path(operator.personal_root).resolve()
        digest = hashlib.sha256()
        files = 0
        total = 0
        buf = bytearray()
        for line in need_lines:
            if not line.strip():
                continue
            rel = _safe_rel(json_codec.loads(line)[0])
            try:
                if rel.startswith(("team-runtime/", "team-git-published/")):
                    top, remainder = rel.split("/", 1)
                    team_root = self._team_root(operator) if top == "team-runtime" else self._published_root(operator)
                    if team_root is None or _excluded(rel):
                        raise TransferError("unexpected runtime data", "transfer_unsafe_member")
                    fd = _open_nofollow(team_root, remainder)
                else:
                    fd = _open_nofollow(personal_root, rel)
            except OSError:
                continue
            try:
                st = os.fstat(fd)
                if not stat.S_ISREG(st.st_mode):
                    continue
                size = st.st_size
                buf += frame_header({"f": rel, "n": size})
                remaining = size
                while remaining:
                    data = os.read(fd, min(remaining, _CHUNK))
                    if not data:
                        # 读的途中文件被截短：补零凑够声明的长度。清单里的修改时间
                        # 对不上现状，下一轮会重传；冻结后的最后一轮不会遇到。
                        data = bytes(min(remaining, _CHUNK))
                    digest.update(data)
                    buf += data
                    remaining -= len(data)
                    if len(buf) >= _CHUNK:
                        yield bytes(buf)
                        buf.clear()
            finally:
                os.close(fd)
            files += 1
            total += size
        if rows:
            payload = self.store.export_operator_rows(operator)
            data = json.dumps(payload, ensure_ascii=False, sort_keys=True).encode("utf-8")
            counts = {k: len(v) if isinstance(v, list) else 1 for k, v in payload.items()}
            buf += frame_header({"rows": len(data), "counts": counts, "root": str(personal_root)})
            buf += data
        buf += frame_header({"end": True, "files": files, "bytes": total, "sha256": digest.hexdigest()})
        yield bytes(buf)
        log.info("operator export: user=%s files=%d bytes=%d rows=%s", operator.username, files, total, rows)

    # ── 目标节点 ───────────────────────────────────────────────────────
    def _identity(self, operator: Any) -> tuple[int, int]:
        if operator.unix_uid is None or operator.unix_gid is None:
            # fail-closed：没有目标 uid/gid 就没法把文件交给 operator，宁可不搬。
            raise TransferError("target operator has no unix identity", "transfer_target_unprovisioned")
        return int(operator.unix_uid), int(operator.unix_gid)

    def plan(self, operator: Any, manifest: BinaryIO) -> dict[str, Any]:
        """拿源清单比对暂存树，把暂存树修到「只差普通文件内容」，need 清单落盘。"""
        uid, gid = self._identity(operator)
        stage = self._stage_dir(operator)
        tree = stage / "tree"
        tree.mkdir(parents=True, exist_ok=True)
        # 本轮之前的账本行作废：只有冻结后那一轮带的行才算数。
        (stage / "rows.json").unlink(missing_ok=True)
        head = _read_header(manifest)
        if not head or head.get("v") != PROTOCOL_VERSION:
            raise TransferError("unsupported manifest", "transfer_bad_stream")

        # ponytail: 源条目集合整个放内存（百万条目约 150MB），用来删目标上多出来的；
        # 真遇到千万级文件再换成两边同序归并。
        seen: set[str] = set()
        stats = {"total_files": 0, "total_bytes": 0, "need_files": 0, "need_bytes": 0, "stream_bytes": 0}
        need_tmp = stage / "need.jsonl.tmp"
        # 暂存期间目录一律保留属主可写（Go 模块缓存那种只读目录也要能往里放文件），
        # 真实权限记下来，落位前才改回去。
        dirmodes_tmp = stage / "dirmodes.jsonl.tmp"
        ended = False
        with need_tmp.open("wb") as need, dirmodes_tmp.open("wb") as dirmodes:
            while True:
                line = manifest.readline(_MAX_HEADER)
                if not line:
                    break
                if not line.endswith(b"\n"):
                    raise TransferError("manifest truncated", "transfer_truncated")
                try:
                    item = json_codec.loads(line)
                    if isinstance(item, dict):
                        if item.get("end") and int(item.get("count", -1)) == len(seen):
                            ended = True
                            break
                        raise TransferError("manifest count mismatch", "transfer_truncated")
                    rel, kind, size, mtime_ns, mode, link = item
                    size, mtime_ns = int(size), int(mtime_ns)
                    # 去掉 setuid/setgid/sticky：搬过来的文件归 operator，不该带特权位。
                    mode = int(mode) & 0o777
                except (ValueError, TypeError) as error:
                    raise TransferError(f"bad manifest line: {error}", "transfer_bad_stream") from error
                rel = _safe_rel(rel)
                seen.add(rel)
                path = tree / rel
                if "/" in rel:
                    parent = os.lstat(path.parent)  # 清单父目录先于内容，这里必须已是真目录
                    if not stat.S_ISDIR(parent.st_mode):
                        raise TransferError(f"parent is not a directory: {rel}", "transfer_unsafe_member")
                try:
                    st: os.stat_result | None = os.lstat(path)
                except FileNotFoundError:
                    st = None
                if kind == "d":
                    if st is not None and not stat.S_ISDIR(st.st_mode):
                        _remove(path)
                        st = None
                    if st is None:
                        os.mkdir(path, 0o700)
                        chown_path_to_operator(path, uid=uid, gid=gid)
                    staged_mode = mode | 0o700
                    if st is None or stat.S_IMODE(st.st_mode) != staged_mode:
                        os.chmod(path, staged_mode)
                    if staged_mode != mode:
                        dirmodes.write(json.dumps([rel, mode], ensure_ascii=True).encode("ascii") + b"\n")
                elif kind == "l":
                    if st is not None and stat.S_ISLNK(st.st_mode) and os.readlink(path) == link:
                        continue
                    _remove(path)
                    os.symlink(link, path)
                    chown_path_to_operator(path, uid=uid, gid=gid)
                    os.utime(path, ns=(mtime_ns, mtime_ns), follow_symlinks=False)
                elif kind == "f":
                    stats["total_files"] += 1
                    stats["total_bytes"] += size
                    if (
                        st is not None
                        and stat.S_ISREG(st.st_mode)
                        and st.st_size == size
                        and st.st_mtime_ns == mtime_ns
                    ):
                        if stat.S_IMODE(st.st_mode) != mode:
                            os.chmod(path, mode)
                        continue
                    if st is not None and stat.S_ISDIR(st.st_mode):
                        _remove(path)
                    need.write(json.dumps([rel, size, mtime_ns, mode], ensure_ascii=True).encode("ascii") + b"\n")
                    stats["need_files"] += 1
                    stats["need_bytes"] += size
                    stats["stream_bytes"] += len(frame_header({"f": rel, "n": size})) + size
                else:
                    raise TransferError(f"unknown entry kind: {kind!r}", "transfer_bad_stream")
        if not ended:
            need_tmp.unlink(missing_ok=True)
            dirmodes_tmp.unlink(missing_ok=True)
            raise TransferError("manifest truncated", "transfer_truncated")

        # 暂存树里源上已没有的条目（含上一轮中断留下的临时文件）一律删掉。
        for dirpath, dirnames, filenames in os.walk(tree):
            rel_dir = Path(dirpath).relative_to(tree).as_posix()
            prefix = "" if rel_dir == "." else rel_dir + "/"
            for name in list(dirnames):
                if prefix + name not in seen:
                    _remove(Path(dirpath) / name)
                    dirnames.remove(name)
            for name in filenames:
                if prefix + name not in seen:
                    _remove(Path(dirpath) / name)
        os.replace(need_tmp, stage / "need.jsonl")
        os.replace(dirmodes_tmp, stage / "dirmodes.jsonl")
        log.info("operator plan: user=%s %s", operator.username, stats)
        return {"ok": True, **stats}

    def stage(self, operator: Any, frames: BinaryIO) -> dict[str, Any]:
        """收 export 的帧流写进暂存树。每个文件先写临时名，落完属主/权限/时间再改名。"""
        uid, gid = self._identity(operator)
        stage = self._stage_dir(operator)
        tree = stage / "tree"
        need_file = self.need_path(operator)
        if not need_file.is_file():
            raise TransferError("no transfer plan for this user", "transfer_no_plan")
        digest = hashlib.sha256()
        files = 0
        total = 0
        counts: dict[str, Any] | None = None
        # 账本行收完、结尾校验也过了才改名成 rows.json：落位只认完整的那一份。
        rows_tmp = stage / "rows.json.tmp"
        rows_tmp.unlink(missing_ok=True)
        with need_file.open("rb") as need:

            def next_need(rel: str) -> list[Any]:
                # 源节点按 need 顺序发，跳过的只会是期间消失的文件。
                for line in need:
                    entry = json_codec.loads(line)
                    if entry[0] == rel:
                        return entry
                raise TransferError(f"file not in transfer plan: {rel}", "transfer_bad_stream")

            while True:
                header = _read_header(frames)
                if header is None:
                    raise TransferError("transfer stream truncated", "transfer_truncated")
                if "f" in header:
                    rel = _safe_rel(header["f"])
                    size = int(header["n"])
                    _, _, mtime_ns, mode = next_need(rel)
                    path = tree / rel
                    tmp = path.parent / f"{_TMP_PREFIX}{uuid.uuid4().hex[:12]}"
                    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
                    try:
                        for data in _read_exact(frames, size):
                            digest.update(data)
                            _write_all(fd, data)
                        chown_fd_to_operator(fd, uid=uid, gid=gid)
                        os.fchmod(fd, mode)
                        os.utime(fd, ns=(mtime_ns, mtime_ns))
                    except BaseException:
                        os.close(fd)
                        tmp.unlink(missing_ok=True)
                        raise
                    os.close(fd)
                    os.replace(tmp, path)
                    files += 1
                    total += size
                elif "rows" in header:
                    counts = dict(header.get("counts") or {})
                    with rows_tmp.open("wb") as handle:
                        handle.write(frame_header({"root": header.get("root"), "counts": counts}))
                        for data in _read_exact(frames, int(header["rows"])):
                            handle.write(data)
                elif header.get("end"):
                    break
                else:
                    raise TransferError("unknown frame", "transfer_bad_stream")
        if (
            int(header.get("files", -1)) != files
            or int(header.get("bytes", -1)) != total
            or header.get("sha256") != digest.hexdigest()
        ):
            # 内容校验不过：分不清哪个文件坏了，整个暂存作废重来。
            shutil.rmtree(stage, ignore_errors=True)
            raise TransferError("transfer checksum mismatch", "transfer_checksum_mismatch")
        if counts is not None:
            os.replace(rows_tmp, stage / "rows.json")
        log.info("operator stage: user=%s files=%d bytes=%d", operator.username, files, total)
        return {"ok": True, "files": files, "bytes": total, "rows": counts}

    def commit(self, operator: Any) -> dict[str, Any]:
        """暂存树落位 + 导入账本行。调用方保证最后一轮同步已在冻结后完成。"""
        self._identity(operator)
        stage = self._stage_dir(operator)
        tree = stage / "tree"
        rows_file = stage / "rows.json"
        if not tree.is_dir() or not rows_file.is_file():
            raise TransferError("staging incomplete: no final sync", "transfer_no_plan")
        with rows_file.open("rb") as handle:
            meta = json_codec.loads(handle.readline())
            rows = json_codec.loads(handle.read())
        source_root = str(meta.get("root") or "").strip()
        if not source_root:
            raise TransferError("staging has no source root", "transfer_bad_manifest")
        files_total = sum(
            1
            for dirpath, _dirs, names in os.walk(tree)
            for name in names
            if stat.S_ISREG(os.lstat(os.path.join(dirpath, name)).st_mode)
        )
        dirmodes = stage / "dirmodes.jsonl"
        if dirmodes.is_file():
            # 子先于父：父目录先变只读也不挡住子目录改权限（root 本就不受限，这里是保险）。
            for line in reversed(dirmodes.read_bytes().splitlines()):
                rel, mode = json_codec.loads(line)
                os.chmod(tree / _safe_rel(rel), int(mode) & 0o777)
        target_root = Path(operator.personal_root).resolve()
        replaced = self.store.replace_operator_rows(
            operator, rows, source_root=source_root, target_root=str(target_root)
        )
        placed = self._place_files(tree, target_root, operator)
        shutil.rmtree(stage, ignore_errors=True)
        return {
            "ok": True,
            "user_id": operator.name,
            "username": operator.username,
            "personal_root": str(target_root),
            "rows": replaced,
            "files": placed,
            # 与源清单的普通文件数同口径，控制面校验阶段拿来对账。
            "files_total": files_total,
        }

    def _place_files(self, tree: Path, target_root: Path, operator: Any) -> dict[str, int]:
        # 替换固定目录会改变 inode；落位失败也不能继续信任旧修复标记。
        self.admin._invalidate_repair_marker(operator, self.settings)
        placed: dict[str, int] = {}
        target_root.mkdir(parents=True, exist_ok=True)
        for top in ("home", "workspaces"):
            source = tree / top
            if not source.exists():
                continue
            destination = target_root / top
            _remove(destination)
            os.replace(source, destination)
            placed[top] = _count_entries(destination)
        runtime = self._team_root(operator)
        if runtime is not None:
            source = tree / "team-runtime"
            if source.is_symlink():
                raise TransferError("invalid runtime root", "transfer_unsafe_member")
            if source.is_dir():
                # Operator owns each home/state, never the directories selecting the scope.
                for scope in (source, *source.iterdir()):
                    if scope.is_symlink() or not scope.is_dir():
                        raise TransferError("invalid runtime scope", "transfer_unsafe_member")
                    if os.geteuid() == 0:
                        os.chown(scope, 0, 0)
                    os.chmod(scope, 0o711)
                runtime.parent.mkdir(mode=0o711, parents=True, exist_ok=True)
            _remove(runtime)
            if source.is_dir():
                os.replace(source, runtime)
                placed["team-runtime"] = _count_entries(runtime)
        published = tree / "team-git-published"
        if published.exists():
            if self._published_root(operator) is None or published.is_symlink():
                raise TransferError("unexpected published Git objects", "transfer_unsafe_member")
            from awb_node.team.repos import restore_published_views

            restore_published_views(self.settings, operator, published)
            placed["team-git-published"] = _count_entries(published)
        # state 下逐项整体替换：归档里没有的那项也要删掉目标上的旧副本，否则迁回
        # 曾经待过的节点会捡回上次留下的旧绑定 / 旧开关。
        for rel in _STATE_KEEP:
            destination = target_root / rel
            _remove(destination)
            source = tree / rel
            if source.exists() or source.is_symlink():
                destination.parent.mkdir(parents=True, exist_ok=True)
                os.replace(source, destination)
        placed["state"] = sum(
            _count_entries(target_root / rel) if (target_root / rel).is_dir() else int((target_root / rel).exists())
            for rel in _STATE_KEEP
        )
        # 归位后跑一次隔离供给：补建缺失的固定目录、摆正 mode、重连 skills/plugins
        # 的软链桥。检查通过才记录新目录的修复标记，翻归属推投影不再重复遍历。
        self.admin._repair_operator_tree(operator)
        doctor = self.admin.operator_doctor(operator.id)
        if not doctor.get("ok"):
            raise TransferError("operator isolation check failed after placement", "transfer_isolation_failed")
        self.admin._record_repair_marker(operator, self.settings)
        return placed


def _write_all(fd: int, data: bytes) -> None:
    view = memoryview(data)
    while view:
        view = view[os.write(fd, view):]


def _count_entries(root: Path) -> int:
    count = 0
    for _dirpath, _dirnames, filenames in os.walk(root, followlinks=False):
        count += len(filenames)
    return count
