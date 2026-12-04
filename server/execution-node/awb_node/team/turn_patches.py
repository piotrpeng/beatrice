"""Node-owned immutable turn patches and crash-recoverable, exact-file actions.

Only the runner registers native output. HTTP commands select a registered identity;
no client patch, executable arguments or working directory enter this module.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import stat
import subprocess
import tempfile
import threading
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from awb_common import json_codec
from awb_node.team.turn_changes import _sensitive

MAX_BYTES = 12 * 1024 * 1024
MAX_IMAGE_BYTES = 12 * 1024 * 1024
MAX_FILE_BYTES = 10 * 1024 * 1024
MAX_FILES = 200
_LOCKS: dict[str, threading.RLock] = {}
_LOCK_GUARD = threading.Lock()
_ID = re.compile(r"[a-f0-9]{64}\Z")


class TurnPatchError(RuntimeError):
    def __init__(self, message: str, code: str = "team_turn_change_conflict"):
        super().__init__(message)
        self.code = code


@contextmanager
def workspace_lock(cwd: str):
    key = os.path.normcase(os.path.realpath(cwd))
    with _LOCK_GUARD:
        lock = _LOCKS.setdefault(key, threading.RLock())
    with lock:
        yield


def _canonical(value: Any) -> bytes:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()


def _digest(value: Any) -> str:
    return hashlib.sha256(_canonical(value)).hexdigest()


def _safe_path(value: str) -> str:
    if (not value or value.startswith("/") or "\\" in value or any(ord(c) < 32 for c in value)
            or any(p in ("", ".", "..") for p in value.split("/")) or ":" in value
            or any(p.lower() == ".git" for p in value.split("/")) or _sensitive(value)):
        raise TurnPatchError("unsafe or sensitive patch target", "team_turn_change_unsupported")
    return value


def _git(root: Path, args: list[str], patch: bytes) -> subprocess.CompletedProcess:
    # Sterile staging directory: no repository config, hooks, attributes or shell.
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(HOME=str(root), XDG_CONFIG_HOME=str(root), GIT_CONFIG_NOSYSTEM="1",
               GIT_CONFIG_GLOBAL=os.devnull, GIT_CEILING_DIRECTORIES=str(root.parent))
    try:
        return subprocess.run(["git", "-c", "core.autocrlf=false", "-c", "core.safecrlf=false",
                               "apply", *args], cwd=root, input=patch, capture_output=True,
                              timeout=30, env=env)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise TurnPatchError("Git patch execution unavailable", "team_turn_change_unsupported") from error


def patch_paths(patch: str, staging_root: Path | None = None) -> list[str]:
    raw = patch.encode("utf-8", "strict")
    if not raw or len(raw) > MAX_BYTES or b"\0" in raw:
        raise TurnPatchError("empty or oversized patch", "team_turn_change_unsupported")
    if re.search(r"^(?:GIT binary patch|Binary files |old mode |new mode |rename |copy |similarity |dissimilarity )", patch, re.M):
        raise TurnPatchError("only exact ordinary text changes are reversible", "team_turn_change_unsupported")
    if any(mode != "100644" for mode in re.findall(r"^(?:new|deleted) file mode (\d+)$", patch, re.M)):
        raise TurnPatchError("file mode changes are not reversible", "team_turn_change_unsupported")
    if re.search(r"^index .* 160000$", patch, re.M):
        raise TurnPatchError("submodule changes are not reversible", "team_turn_change_unsupported")
    # Match Solo: zero-context insert/delete hunks in existing files cannot prove position.
    for block in re.split(r"(?=^diff --git )", patch, flags=re.M):
        if not block:
            continue
        hunks = re.findall(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@", block, re.M)
        if not hunks:
            raise TurnPatchError("patch has no text hunks", "team_turn_change_unsupported")
        if not re.search(r"^(?:new|deleted) file mode ", block, re.M) and any(
                old == "0" or new == "0" for _, old, _, new in hunks):
            raise TurnPatchError("zero-context edits are not reversible", "team_turn_change_unsupported")
    with tempfile.TemporaryDirectory(prefix="kwork-patch-parse-", dir=staging_root) as tmp:
        parsed = _git(Path(tmp), ["--numstat", "-z", "-"], raw)
    if parsed.returncode:
        raise TurnPatchError("malformed text patch", "team_turn_change_unsupported")
    paths = []
    for entry in filter(None, parsed.stdout.split(b"\0")):
        parts = entry.split(b"\t", 2)
        if len(parts) != 3 or not parts[0].isdigit() or not parts[1].isdigit():
            raise TurnPatchError("unsupported patch entry", "team_turn_change_unsupported")
        paths.append(_safe_path(parts[2].decode("utf-8", "strict")))
    if not paths or len(paths) > MAX_FILES or len(paths) != len(set(paths)):
        raise TurnPatchError("overlapping or excessive patch targets", "team_turn_change_unsupported")
    ordered = sorted(paths)
    if any(b.startswith(a + "/") for a, b in zip(ordered, ordered[1:])):
        raise TurnPatchError("overlapping patch targets", "team_turn_change_unsupported")
    return paths


class TurnPatchStore:
    def __init__(self, data_dir: Path):
        # Outside operator HOME/state: employees must never be able to forge records.
        self.root = Path(data_dir) / "team-turn-patches"
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.root.chmod(0o700)
        if self.root.is_symlink():
            raise TurnPatchError("patch store must not be a symlink")
        self._lock = threading.RLock()

    def _path(self, record_id: str) -> Path:
        if not isinstance(record_id, str) or not _ID.fullmatch(record_id):
            raise TurnPatchError("invalid patch record", "team_turn_change_not_found")
        return self.root / (record_id + ".json")

    def _save(self, record: dict) -> None:
        target = self._path(record["record_id"])
        fd, tmp = tempfile.mkstemp(dir=self.root, prefix="pending-")
        try:
            with os.fdopen(fd, "wb") as stream:
                stream.write(_canonical(record))
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(tmp, target)
            if os.name == "posix":
                directory = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY)
                try:
                    os.fsync(directory)
                finally:
                    os.close(directory)
        finally:
            Path(tmp).unlink(missing_ok=True)

    def load(self, record_id: str, digest: str) -> dict:
        try:
            record = json_codec.loads(self._path(record_id).read_bytes())
        except (FileNotFoundError, ValueError) as error:
            raise TurnPatchError("registered patch unavailable", "team_turn_change_not_found") from error
        if record.get("digest") != digest or _digest(record["immutable"]) != digest:
            raise TurnPatchError("registered patch identity mismatch", "team_turn_change_invalid_identity")
        return record

    @staticmethod
    def _root(op: Any, cwd: str) -> int:
        if os.name != "posix" or op.unix_uid is None or op.unix_gid is None:
            raise TurnPatchError("patch writes require a POSIX operator identity", "team_turn_change_unsupported")
        path = Path(cwd)
        if not path.is_absolute() or ".." in path.parts:
            raise TurnPatchError("invalid registered workspace")
        path.relative_to(Path(op.personal_root) / "workspaces")
        fd = os.open(path.anchor, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            for part in path.parts[1:]:
                child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                os.close(fd)
                fd = child
            info = os.fstat(fd)
            if info.st_uid != op.unix_uid:
                raise TurnPatchError("workspace owner mismatch")
            result, fd = fd, -1
            return result
        finally:
            if fd >= 0:
                os.close(fd)

    def _parent(self, root: int, path: str, op: Any, *, create=False) -> int | None:
        fd = os.dup(root)
        try:
            for part in path.split("/")[:-1]:
                try:
                    child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                except FileNotFoundError:
                    if not create:
                        return None
                    staging = Path(tempfile.mkdtemp(prefix="parent-", dir=self.root))
                    try:
                        staging.chmod(0o700)
                        os.chown(staging, op.unix_uid, op.unix_gid)
                        created = os.open(staging, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
                        try:
                            os.fsync(created)
                        finally:
                            os.close(created)
                        os.rename(staging, part, dst_dir_fd=fd)
                    finally:
                        if staging.exists():
                            staging.rmdir()
                    child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                    os.fsync(fd)
                if os.fstat(child).st_uid != op.unix_uid:
                    os.close(child)
                    raise TurnPatchError("patch parent owner mismatch")
                os.close(fd)
                fd = child
            result, fd = fd, -1
            return result
        finally:
            if fd >= 0:
                os.close(fd)

    def _read(self, root: int, path: str, op: Any, budget: list[int] | None = None) -> dict | None:
        parent = self._parent(root, path, op)
        if parent is None:
            return None
        try:
            try:
                fd = os.open(path.split("/")[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
            except FileNotFoundError:
                return None
            with os.fdopen(fd, "rb") as stream:
                info = os.fstat(stream.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != op.unix_uid:
                    raise TurnPatchError("patch target owner/type/link rejected")
                if budget is not None:
                    if info.st_size > budget[0]:
                        raise TurnPatchError("captured files exceed safe aggregate budget")
                    budget[0] -= info.st_size
                raw = stream.read(min(MAX_FILE_BYTES + 1, info.st_size + 1))
                if len(raw) > MAX_FILE_BYTES or len(raw) > info.st_size or b"\0" in raw:
                    raise TurnPatchError("patch target exceeds safe text limit")
                raw.decode("utf-8", "strict")
                return {"data": base64.b64encode(raw).decode(), "mode": stat.S_IMODE(info.st_mode)}
        finally:
            os.close(parent)

    def _write(self, root: int, path: str, value: dict | None, op: Any):
        parent = self._parent(root, path, op, create=value is not None)
        if parent is None:
            return
        leaf = path.split("/")[-1]
        stage_fd, stage_name = tempfile.mkstemp(prefix="publish-", dir=self.root)
        try:
            if value is None:
                try:
                    os.unlink(leaf, dir_fd=parent)
                except FileNotFoundError:
                    pass
            else:
                # The untrusted workspace never contains a named writable staging file.
                # Cross-device publication fails closed rather than exposing a temp file.
                with os.fdopen(os.dup(stage_fd), "wb") as stream:
                    stream.write(base64.b64decode(value["data"]))
                    stream.flush()
                    os.fsync(stream.fileno())
                os.fchown(stage_fd, op.unix_uid, op.unix_gid)
                os.fchmod(stage_fd, value["mode"] & 0o777)
                os.fsync(stage_fd)
                os.replace(stage_name, leaf, dst_dir_fd=parent)
                info = os.stat(leaf, dir_fd=parent, follow_symlinks=False)
                pinned = os.fstat(stage_fd)
                if (info.st_ino, info.st_dev) != (pinned.st_ino, pinned.st_dev):
                    raise TurnPatchError("published file was replaced externally")
                os.fsync(stage_fd)
            os.fsync(parent)
        finally:
            os.close(stage_fd)
            Path(stage_name).unlink(missing_ok=True)
            os.close(parent)

    def register(self, op: Any, cwd: str, payload: dict, native_turn_id: str, patch: str,
                 reasons: list[str]) -> dict:
        immutable = {"chat_id": payload["chat_id"], "run_id": payload["run_id"],
                     "native_turn_id": native_turn_id, "cwd": cwd, "patch": patch,
                     "employee_id": str((payload.get("employee") or {}).get("user_id") or op.name)}
        record_id = _digest({k: immutable[k] for k in ("chat_id", "run_id", "native_turn_id", "employee_id")})
        with self._lock:
            if self._path(record_id).exists():
                existing = json_codec.loads(self._path(record_id).read_bytes())
                if existing["immutable"]["patch"] != patch or existing["immutable"]["cwd"] != cwd:
                    raise TurnPatchError("native turn was registered with different contents")
                return self.state(existing)
            before, after = {}, {}
            reversible = False
            reasons = list(reasons)
            try:
                if "concurrent-workspace" in reasons:
                    raise TurnPatchError("overlapping workspace capture")
                paths = patch_paths(patch, self.root)
                root = self._root(op, cwd)
                try:
                    budget = [MAX_IMAGE_BYTES]
                    after = {p: self._read(root, p, op, budget) for p in paths}
                finally:
                    os.close(root)
                with tempfile.TemporaryDirectory(prefix="kwork-patch-capture-", dir=self.root) as tmp:
                    stage = Path(tmp)
                    for p, value in after.items():
                        if value is not None:
                            target = stage / p
                            target.parent.mkdir(parents=True, exist_ok=True)
                            target.write_bytes(base64.b64decode(value["data"]))
                    result = _git(stage, ["--reverse", "--check", "--whitespace=nowarn", "-"], patch.encode())
                    if result.returncode or _git(stage, ["--reverse", "--whitespace=nowarn", "-"], patch.encode()).returncode:
                        raise TurnPatchError("native patch does not match completed files")
                    budget = MAX_IMAGE_BYTES
                    for p in paths:
                        target = stage / p
                        if target.exists() and target.stat().st_size > min(MAX_FILE_BYTES, budget):
                            raise TurnPatchError("preimages exceed safe aggregate budget")
                        raw = target.read_bytes() if target.exists() else None
                        budget -= len(raw) if raw is not None else 0
                        if raw is not None:
                            raw.decode("utf-8", "strict")
                            if b"\0" in raw or len(raw) > MAX_FILE_BYTES:
                                raise TurnPatchError("unsafe preimage")
                        before[p] = None if raw is None else {"data": base64.b64encode(raw).decode(),
                                                              "mode": (after[p] or {}).get("mode", 0o644)}
                if sum(len((v or {}).get("data", "")) for v in [*before.values(), *after.values()]) > MAX_BYTES * 3:
                    raise TurnPatchError("captured file images exceed safe budget")
                reversible = True
            except (TurnPatchError, OSError, ValueError, UnicodeError):
                reasons = sorted(set([*reasons, "unsupported-patch"]))
                before, after = {}, {}
            immutable.update(before=before, after=after)
            record = {"record_id": record_id, "digest": _digest(immutable), "immutable": immutable,
                      "workspace_state": "applied", "is_reversible": reversible,
                      "incomplete_reasons": reasons, "commands": {}, "pending": None}
            self._save(record)
            return self.state(record)

    @staticmethod
    def state(record: dict, command_id: str | None = None) -> dict:
        return {"type": "team_turn_change_state", "native_turn_id": record["immutable"]["native_turn_id"],
                **{k: record[k] for k in ("record_id", "digest", "workspace_state", "is_reversible", "incomplete_reasons")},
                **({"command_id": command_id} if command_id else {})}

    def apply(self, op: Any, cwd: str, payload: dict, identity: dict, action: str,
              expected_state: str, command_id: str) -> dict:
        with workspace_lock(cwd), self._lock:
            record = self.load(identity["record_id"], identity["digest"])
            value = record["immutable"]
            if (value["chat_id"] != payload["chat_id"] or value["cwd"] != cwd or
                    value["native_turn_id"] != identity["native_turn_id"]):
                raise TurnPatchError("patch does not belong to this chat/workspace", "team_turn_change_invalid_identity")
            signature = _digest({"action": action, "expected_state": expected_state})
            prior = record["commands"].get(command_id)
            if prior:
                if prior["signature"] != signature:
                    raise TurnPatchError("command id reused for a different action")
                return prior["result"]
            if action not in ("undo", "reapply") or expected_state != ("applied" if action == "undo" else "undone"):
                raise TurnPatchError("invalid turn patch action")
            if not record["is_reversible"]:
                raise TurnPatchError("recorded changes are not safely reversible", "team_turn_change_unsupported")
            pending = record.get("pending")
            if pending and (pending.get("command_id") != command_id or pending.get("signature") != signature):
                raise TurnPatchError("another patch action requires recovery")
            if record["workspace_state"] != expected_state:
                raise TurnPatchError("turn patch state changed", "team_turn_change_wrong_state")
            root = self._root(op, cwd)
            try:
                paths = patch_paths(value["patch"], self.root)
                budget = [MAX_IMAGE_BYTES * (2 if pending else 1)]
                current = {p: self._read(root, p, op, budget) for p in paths}
                if pending:
                    source, target = pending["source"], pending["target"]
                    if any(current[p] not in (source[p], target[p]) for p in paths):
                        raise TurnPatchError("workspace changed during interrupted patch action")
                else:
                    source, target = current, {}
                    with tempfile.TemporaryDirectory(prefix="kwork-patch-action-", dir=self.root) as tmp:
                        stage = Path(tmp)
                        for p, image in source.items():
                            if image is not None:
                                path = stage / p
                                path.parent.mkdir(parents=True, exist_ok=True)
                                path.write_bytes(base64.b64decode(image["data"]))
                        args = (["--reverse"] if action == "undo" else []) + ["--whitespace=nowarn"]
                        patch = value["patch"].encode()
                        if _git(stage, [*args, "--check", "-"], patch).returncode:
                            raise TurnPatchError("workspace no longer matches the recorded patch")
                        if _git(stage, [*args, "-"], patch).returncode:
                            raise TurnPatchError("recorded patch could not be applied")
                        budget = MAX_IMAGE_BYTES
                        for p in paths:
                            path = stage / p
                            if path.exists() and path.stat().st_size > min(MAX_FILE_BYTES, budget):
                                raise TurnPatchError("patch results exceed safe aggregate budget")
                            raw = path.read_bytes() if path.exists() else None
                            budget -= len(raw) if raw is not None else 0
                            if raw is not None:
                                raw.decode("utf-8", "strict")
                                if len(raw) > MAX_FILE_BYTES or b"\0" in raw:
                                    raise TurnPatchError("result exceeds safe text bounds")
                            target[p] = None if raw is None else {"data": base64.b64encode(raw).decode(),
                                "mode": (source[p] or {}).get("mode", 0o644)}
                    # A conflict anywhere is detected before changing any real file.
                    if any(self._read(root, p, op) != source[p] for p in paths):
                        raise TurnPatchError("workspace changed before patch publication")
                    record["pending"] = {"command_id": command_id, "signature": signature,
                                         "source": source, "target": target}
                    self._save(record)
                published = []
                try:
                    for p in paths:
                        observed = self._read(root, p, op)
                        allowed = (source[p], target[p]) if pending else (source[p],)
                        if observed not in allowed:
                            raise TurnPatchError("workspace changed during patch publication")
                        if observed != target[p]:
                            published.append(p)
                            self._write(root, p, target[p], op)
                except Exception:
                    # Restore only our own published image; never overwrite an external edit.
                    for p in reversed(published):
                        if self._read(root, p, op) == target[p]:
                            self._write(root, p, source[p], op)
                    if all(self._read(root, p, op) == source[p] for p in paths):
                        record["pending"] = None
                        self._save(record)
                    raise
                if any(self._read(root, p, op) != target[p] for p in paths):
                    raise TurnPatchError("published files changed externally before acknowledgement")
                record["workspace_state"] = "undone" if action == "undo" else "applied"
                result = self.state(record, command_id)
                record["commands"][command_id] = {"signature": signature, "result": result}
                record["pending"] = None
                self._save(record)
                return result
            finally:
                os.close(root)

    def inherit(self, op: Any, source_cwd: str, target_cwd: str, source_payload: dict,
                target_chat_id: str, identities: list[dict]) -> list[dict]:
        mapped = []
        ordered = sorted({source_cwd, target_cwd}, key=lambda path: os.path.normcase(os.path.realpath(path)))
        from contextlib import ExitStack
        with ExitStack() as stack:
            for cwd in ordered:
                stack.enter_context(workspace_lock(cwd))
            stack.enter_context(self._lock)
            for identity in identities:
                source = self.load(identity["record_id"], identity["digest"])
                original = source["immutable"]
                if original["chat_id"] != source_payload["chat_id"] or original["cwd"] != source_cwd:
                    raise TurnPatchError("inherited patch does not belong to source chat")
                immutable = {**original, "chat_id": target_chat_id, "cwd": target_cwd}
                record_id = _digest({"source": source["record_id"], "chat_id": target_chat_id})
                target = {**source, "record_id": record_id, "digest": _digest(immutable), "immutable": immutable,
                          "workspace_state": "applied", "commands": {}, "pending": None}
                if target["is_reversible"]:
                    try:
                        paths = patch_paths(original["patch"], self.root)
                        root = self._root(op, target_cwd)
                        try:
                            budget = [MAX_IMAGE_BYTES]
                            images = {p: self._read(root, p, op, budget) for p in paths}
                        finally:
                            os.close(root)
                        with tempfile.TemporaryDirectory(prefix="inherit-check-", dir=self.root) as tmp:
                            stage = Path(tmp)
                            for path, image in images.items():
                                if image is not None:
                                    leaf = stage / path
                                    leaf.parent.mkdir(parents=True, exist_ok=True)
                                    leaf.write_bytes(base64.b64decode(image["data"]))
                            raw = original["patch"].encode()
                            applied = _git(stage, ["--reverse", "--check", "-"], raw).returncode == 0
                            undone = _git(stage, ["--check", "-"], raw).returncode == 0
                            if applied == undone:
                                raise TurnPatchError("inherited patch state is ambiguous")
                            target["workspace_state"] = "applied" if applied else "undone"
                    except (TurnPatchError, OSError, ValueError):
                        target["is_reversible"] = False
                        target["incomplete_reasons"] = sorted(set([*target["incomplete_reasons"], "inherited-state-conflict"]))
                self._save(target)
                mapped.append({"source": identity, "event": self.state(target)})
        return mapped
