from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
import platform
import re
import shutil
import subprocess
import tarfile
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path
from threading import Lock
from typing import Any, Callable

from awb_common import json_codec


log = logging.getLogger("awb.engine-update")

ENGINE_CLAUDE = "claude"
ENGINE_CODEX = "codex"
_VALID_ENGINES = frozenset({ENGINE_CLAUDE, ENGINE_CODEX})
_VERSION_RE = re.compile(r"^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$")
# Codex 按平台单独发 npm 包（@openai/codex@<ver>-linux-x64），包内二进制与 GitHub
# release 是同一个文件；走 npm 与 Claude Code 同源，也避开 GitHub 下载慢和 API 限流。
_CODEX_NPM_PLATFORMS = {"x86_64": ("linux-x64", "x86_64-unknown-linux-musl"), "aarch64": ("linux-arm64", "aarch64-unknown-linux-musl")}
# 下载总时限。urlopen 的 timeout 只管单次读，对端一点点往回滴数据时永远不触发，
# 节点会一直停在 downloading。Codex 包约 160MB，正常链路不到一分钟；10 分钟相当于
# 要求不低于约 270KB/s，再慢就判失败交给管理员重试。
_DOWNLOAD_DEADLINE_SEC = 10 * 60
# 没配 AWB_ENGINE_NPM_REGISTRY 时按顺序试：官方源不通（国内常见）就退到镜像。
_DEFAULT_NPM_REGISTRIES = ("https://registry.npmjs.org", "https://registry.npmmirror.com")
# 镜像里的默认引擎路径。环境变量等于它们不算管理员手工指定，节点照常自己更新。
_DEFAULT_ENGINE_BINARIES = {ENGINE_CLAUDE: "claude", ENGINE_CODEX: "/opt/awb/codex/packages/standalone/current/codex"}


def claude_installation_kind(binary: str | Path | None) -> str:
    """Classify the executable without invoking it.

    Native installs live outside node_modules (the supported installer uses
    ~/.local/bin/claude); npm installs resolve into a node_modules tree.
    """
    if not binary:
        return "missing"
    try:
        resolved = Path(binary).expanduser().resolve()
    except OSError:
        return "unknown"
    parts = set(resolved.parts)
    if "node_modules" in parts:
        return "npm"
    if resolved.name in {"claude", "claude.exe"}:
        return "native"
    return "unknown"


class EngineUpdateError(RuntimeError):
    def __init__(self, message: str, code: str = "engine_update_failed") -> None:
        super().__init__(message)
        self.code = code


def _version(value: Any) -> str:
    result = str(value or "").strip()
    if not _VERSION_RE.fullmatch(result):
        raise EngineUpdateError(f"invalid engine version: {result}", "invalid_version")
    return result


def explicit_engine_binaries(environ: Any) -> set[str]:
    """管理员用 AWB_CLAUDE_BIN / AWB_CODEX_BIN 指到默认值以外的路径的引擎，更新器不碰。"""
    return {
        engine
        for engine, env_name in ((ENGINE_CLAUDE, "AWB_CLAUDE_BIN"), (ENGINE_CODEX, "AWB_CODEX_BIN"))
        if (environ.get(env_name) or "").strip() not in {"", _DEFAULT_ENGINE_BINARIES[engine]}
    }


def _npm_registries() -> list[str]:
    configured = os.environ.get("AWB_ENGINE_NPM_REGISTRY")
    return [configured.rstrip("/")] if configured else list(_DEFAULT_NPM_REGISTRIES)


def _hash_file(path: Path, algorithm: str = "sha256") -> str:
    digest = hashlib.new(algorithm)
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _integrity_hash(integrity: str) -> tuple[str, str]:
    raw = str(integrity or "")
    if "-" not in raw:
        raise EngineUpdateError("npm package has no integrity", "integrity_missing")
    algorithm, encoded = raw.split("-", 1)
    if algorithm not in {"sha256", "sha512"}:
        raise EngineUpdateError(f"unsupported npm integrity algorithm: {algorithm}", "integrity_invalid")
    try:
        return algorithm, base64.b64decode(encoded).hex()
    except Exception as error:  # noqa: BLE001
        raise EngineUpdateError("invalid npm integrity", "integrity_invalid") from error


class EngineRuntimeManager:
    """Install and atomically switch the two managed engine runtimes.

    Explicit AWB_CLAUDE_BIN/AWB_CODEX_BIN overrides remain outside this manager. The
    manager only owns versions under ``data_dir/engine-runtimes`` and never writes
    into the image layer or an operator directory.
    """

    def __init__(
        self,
        data_dir: Path,
        *,
        command_runner: Callable[..., Any] | None = None,
        urlopen: Callable[..., Any] | None = None,
        claude_binary: str | Path | None = None,
    ) -> None:
        self.root = Path(data_dir) / "engine-runtimes"
        self.root.mkdir(parents=True, exist_ok=True)
        os.chmod(self.root, 0o755)
        self._run = command_runner or subprocess.run
        self._urlopen = urlopen or urllib.request.urlopen
        self._lock = Lock()
        self._update_lock = Lock()
        self._draining: set[str] = set()
        self._on_progress: Callable[..., None] | None = None
        self._state_path = self.root / "state.json"
        self.claude_binary = str(claude_binary or "claude")
        # Tests and embedded callers that omit the path retain the managed npm
        # updater; the node app passes the resolved executable explicitly.
        self.claude_installation = claude_installation_kind(claude_binary) if claude_binary else "managed"
        self._state = self._load_state()
        # 进程刚起还没有更新在跑，staging 里只可能是上个进程中途被停留下的半截下载。
        shutil.rmtree(self.root / "staging", ignore_errors=True)

    def _report(self, **fields: Any) -> None:
        if self._on_progress is not None:
            self._on_progress(**fields)

    def _load_state(self) -> dict[str, Any]:
        try:
            value = json_codec.loads(self._state_path.read_text(encoding="utf-8"))
        except (FileNotFoundError, OSError, ValueError):
            return {"engines": {}}
        return value if isinstance(value, dict) else {"engines": {}}

    def _save_state(self) -> None:
        temp = self._state_path.with_suffix(".tmp")
        temp.write_text(json.dumps(self._state, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.chmod(temp, 0o600)
        with temp.open("rb") as handle:
            os.fsync(handle.fileno())
        os.replace(temp, self._state_path)

    def _engine_dir(self, engine: str) -> Path:
        if engine not in _VALID_ENGINES:
            raise EngineUpdateError(f"unsupported engine: {engine}", "unsupported_engine")
        path = self.root / engine / "versions"
        path.mkdir(parents=True, exist_ok=True)
        os.chmod(path.parent, 0o755)
        os.chmod(path, 0o755)
        return path

    def gate(self, engine: str) -> str | None:
        return "engine_updating" if engine in self._draining else None

    def begin_drain(self, engine: str) -> None:
        if engine not in _VALID_ENGINES:
            raise EngineUpdateError(f"unsupported engine: {engine}", "unsupported_engine")
        self._draining.add(engine)

    def end_drain(self, engine: str) -> None:
        self._draining.discard(engine)

    def status(self) -> dict[str, Any]:
        result: dict[str, Any] = {"root": str(self.root), "engines": {}}
        for engine in sorted(_VALID_ENGINES):
            item = dict(self._state.get("engines", {}).get(engine) or {})
            current = self.root / engine / "current"
            item["current_path"] = str(current)
            if current.is_symlink():
                item["current_version"] = current.resolve().name
            result["engines"][engine] = item
        result["draining"] = sorted(self._draining)
        return result

    def binary_path(self, engine: str) -> Path | None:
        if engine not in _VALID_ENGINES:
            raise EngineUpdateError(f"unsupported engine: {engine}", "unsupported_engine")
        current = self.root / engine / "current"
        if not current.is_symlink():
            return None
        if engine == ENGINE_CLAUDE:
            candidate = current / "node_modules" / ".bin" / "claude"
        else:
            candidate = current / "codex"
        return candidate if candidate.exists() else None

    def incomplete(self, engine: str) -> bool:
        """已激活的 Codex 缺 codex-code-mode-host（旧安装器只取了 codex），同版本也要重装。"""
        current = self.root / engine / "current"
        return engine == ENGINE_CODEX and current.is_symlink() and not (current / "codex-code-mode-host").exists()

    def _download(self, url: str, destination: Path) -> None:
        deadline = time.monotonic() + _DOWNLOAD_DEADLINE_SEC
        try:
            with self._urlopen(urllib.request.Request(url, headers={"User-Agent": "kwork-engine-updater"}), timeout=120) as response:
                # read1 每次至多一次 socket 读就返回，到点能立刻放弃；read(n) 会一直攒满 n 字节。
                read = getattr(response, "read1", response.read)
                headers = getattr(response, "headers", None)
                try:
                    total = int(headers.get("Content-Length") or 0) if headers is not None else 0
                except (TypeError, ValueError):
                    total = 0
                done = 0
                self._report(stage="downloading", downloaded_bytes=0, total_bytes=total or None)
                with destination.open("wb") as handle:
                    while chunk := read(1024 * 1024):
                        handle.write(chunk)
                        done += len(chunk)
                        self._report(downloaded_bytes=done)
                        if time.monotonic() > deadline:
                            raise EngineUpdateError(
                                f"download too slow: not finished within {_DOWNLOAD_DEADLINE_SEC // 60} minutes: {url}",
                                "download_timeout",
                            )
        except (OSError, urllib.error.URLError) as error:
            raise EngineUpdateError(f"download failed: {url}: {error}", "download_failed") from error

    def _npm_metadata(self, package: str, version: str) -> tuple[dict[str, Any], str]:
        """返回 (元数据, 取到它的 registry)。"""
        failures: list[str] = []
        self._report(stage="resolving")
        for registry in _npm_registries():
            url = f"{registry}/{package.replace('/', '%2f')}/{version}"
            try:
                with self._urlopen(url, timeout=30) as response:
                    value = json_codec.loads(response.read())
            except Exception as error:  # noqa: BLE001
                failures.append(f"{registry}: {error}")
                continue
            if not isinstance(value, dict) or not isinstance(value.get("dist"), dict):
                failures.append(f"{registry}: invalid metadata")
                continue
            self._report(registry=registry)
            return value, registry
        raise EngineUpdateError(f"{package} package metadata unavailable: {'; '.join(failures)}", "resolve_failed")

    def _download_npm(self, package: str, version: str, archive: Path) -> tuple[str, str]:
        metadata, registry = self._npm_metadata(package, version)
        dist = metadata["dist"]
        expected_algorithm, expected = _integrity_hash(str(dist.get("integrity") or ""))
        self._download(str(dist.get("tarball") or ""), archive)
        actual = _hash_file(archive, expected_algorithm)
        if actual != expected:
            raise EngineUpdateError(f"{package} package integrity mismatch", "integrity_failed")
        return actual, registry

    def _install_claude(self, version: str, staging: Path) -> str:
        archive = staging / "claude.tgz"
        actual, registry = self._download_npm("@anthropic-ai/claude-code", version, archive)
        prefix = staging / "release"
        prefix.mkdir(mode=0o755)
        package = staging / "claude-package.tgz"
        shutil.copy2(archive, package)
        self._report(stage="installing")
        try:
            completed = self._run(
                ["npm", "install", "--no-audit", "--no-fund", "--registry", registry, "--prefix", str(prefix), str(package)],
                check=False,
                capture_output=True,
                text=True,
                timeout=600,
            )
        except subprocess.TimeoutExpired as error:
            raise EngineUpdateError("Claude package install timed out", "install_timeout") from error
        if getattr(completed, "returncode", 1) != 0:
            raise EngineUpdateError("Claude package install failed", "install_failed")
        binary = prefix / "node_modules" / ".bin" / "claude"
        if not binary.exists():
            raise EngineUpdateError("Claude binary missing after install", "verify_failed")
        self._verify_binary(binary, version)
        for directory in (prefix, *prefix.rglob("*")):
            if directory.is_dir():
                os.chmod(directory, 0o755)
        return actual

    def _install_codex(self, version: str, staging: Path) -> str:
        machine = platform.machine().lower()
        target_platform = _CODEX_NPM_PLATFORMS.get({"amd64": "x86_64", "arm64": "aarch64"}.get(machine, machine))
        if target_platform is None:
            raise EngineUpdateError(f"unsupported Codex platform: {machine}", "unsupported_platform")
        suffix, triple = target_platform
        archive = staging / "codex.tgz"
        actual, _ = self._download_npm("@openai/codex", f"{version}-{suffix}", archive)
        target = staging / "release"
        target.mkdir(mode=0o755)
        self._report(stage="extracting")
        # 包里还有语音、zsh 等附带资源（解开近 400MB），只取 bin/ 下的可执行文件。
        # codex-code-mode-host 必须和 codex 同目录：code mode 下的工具调用都由它执行。
        with tarfile.open(archive, "r:gz") as bundle:
            for name, required in (("codex", True), ("codex-code-mode-host", False)):
                try:
                    source = bundle.extractfile(f"package/vendor/{triple}/bin/{name}")
                except KeyError:
                    source = None
                if source is None:
                    if required:
                        raise EngineUpdateError("Codex binary missing in npm package", "verify_failed")
                    continue
                with source, (target / name).open("wb") as handle:
                    shutil.copyfileobj(source, handle, length=1024 * 1024)
                os.chmod(target / name, 0o555)
        self._verify_binary(target / "codex", version)
        return actual

    def _verify_binary(self, binary: Path, version: str) -> None:
        self._report(stage="verifying")
        result = self._run([str(binary), "--version"], check=False, capture_output=True, text=True, timeout=30)
        output = f"{getattr(result, 'stdout', '')} {getattr(result, 'stderr', '')}"
        if getattr(result, "returncode", 1) != 0 or version not in output:
            raise EngineUpdateError(f"engine version verification failed for {version}", "verify_failed")

    def apply(
        self, engine: str, version: str, *, task_id: str | None = None,
        takeover: Callable[[str], dict[str, Any]] | None = None,
        activate: Callable[[str, Path], None] | None = None,
        progress: Callable[..., None] | None = None,
    ) -> dict[str, Any]:
        version = _version(version)
        if progress is not None:
            progress(stage="queued")
        with self._update_lock:
            if engine == ENGINE_CLAUDE and self.claude_installation == "native":
                self._on_progress = progress
                try:
                    return self._apply_native_claude(version, task_id=task_id, takeover=takeover, activate=activate)
                finally:
                    self._on_progress = None
            self._on_progress = progress
            self._report(stage="resolving", registry=None, downloaded_bytes=None, total_bytes=None)
            try:
                # 下载、校验放在排空之前：下载可能要好几分钟，这段时间新会话照常能开；
                # 只有停旧守护进程、切版本那一下才拒新会话。
                staged = None if self._up_to_date(engine, version) else self._stage(engine, version)
                self.begin_drain(engine)
                try:
                    return self._apply_drained(
                        engine, version, staged=staged, task_id=task_id, takeover=takeover, activate=activate
                    )
                finally:
                    self.end_drain(engine)
                    if staged is not None:
                        shutil.rmtree(staged[0], ignore_errors=True)
            finally:
                self._on_progress = None

    def _apply_native_claude(
        self, version: str, *, task_id: str | None = None,
        takeover: Callable[[str], dict[str, Any]] | None = None,
        activate: Callable[[str, Path], None] | None = None,
    ) -> dict[str, Any]:
        """Use Claude's supported updater for native installations.

        Native updater owns the binary and does not expose a safe Kwork-side
        atomic symlink rollback, so this path verifies the result in place.
        """
        version = _version(version)
        self._report(stage="native_updating", installation="native")
        self.begin_drain(ENGINE_CLAUDE)
        try:
            takeover_result = takeover(ENGINE_CLAUDE) if takeover is not None else {"stopped_daemons": 0}
            if not isinstance(takeover_result, dict) or takeover_result.get("ok", True) is False:
                raise EngineUpdateError("engine takeover failed", "takeover_failed")
            self._report(stage="native_updating")
            try:
                result = self._run(
                    [self.claude_binary, "--update"], check=False, capture_output=True,
                    text=True, timeout=600,
                )
            except subprocess.TimeoutExpired as error:
                raise EngineUpdateError("Claude native update timed out", "install_timeout") from error
            output = f"{getattr(result, 'stdout', '')}\n{getattr(result, 'stderr', '')}".strip()
            if getattr(result, "returncode", 1) != 0:
                raise EngineUpdateError(f"Claude native update failed: {output[-1000:]}", "install_failed")
            self._report(stage="verifying", output=output[-2000:])
            verify = self._run([self.claude_binary, "--version"], check=False, capture_output=True, text=True, timeout=30)
            version_output = f"{getattr(verify, 'stdout', '')} {getattr(verify, 'stderr', '')}"
            if getattr(verify, "returncode", 1) != 0 or version not in version_output:
                raise EngineUpdateError(f"engine version verification failed for {version}", "verify_failed")
            return {
                "ok": True, "engine": ENGINE_CLAUDE, "version": version,
                "state": "applied", "installation": "native",
                "stopped_daemons": int(takeover_result.get("stopped_daemons") or 0),
                "output": output[-2000:], "task_id": task_id,
            }
        finally:
            self.end_drain(ENGINE_CLAUDE)

    def _up_to_date(self, engine: str, version: str) -> bool:
        current = self.status()["engines"].get(engine, {}).get("current_version")
        return current == version and not self.incomplete(engine)

    def _stage(self, engine: str, version: str) -> tuple[Path, str]:
        """下载并校验到 staging，返回 (staging 目录, 包摘要)。"""
        staging_root = self.root / "staging"
        staging_root.mkdir(mode=0o700, exist_ok=True)
        staging = Path(tempfile.mkdtemp(prefix=f"{engine}-{version}-", dir=staging_root))
        try:
            digest = self._install_claude(version, staging) if engine == ENGINE_CLAUDE else self._install_codex(version, staging)
        except EngineUpdateError:
            shutil.rmtree(staging, ignore_errors=True)
            raise
        except Exception as error:  # noqa: BLE001
            shutil.rmtree(staging, ignore_errors=True)
            raise EngineUpdateError(str(error), "install_failed") from error
        return staging, digest

    def _apply_drained(
        self, engine: str, version: str, *, staged: tuple[Path, str] | None = None, task_id: str | None = None,
        takeover: Callable[[str], dict[str, Any]] | None = None,
        activate: Callable[[str, Path], None] | None = None,
    ) -> dict[str, Any]:
        with self._lock:
            current = self.status()["engines"].get(engine, {}).get("current_version")
            if current == version and not self.incomplete(engine):
                entry = self._state.setdefault("engines", {}).setdefault(engine, {})
                if not entry.get("takeover_complete"):
                    takeover_result = takeover(engine) if takeover is not None else {"stopped_daemons": 0}
                    if not isinstance(takeover_result, dict) or takeover_result.get("ok", True) is False:
                        raise EngineUpdateError("engine takeover failed", "takeover_failed")
                    binary = self.binary_path(engine)
                    if binary is None:
                        raise EngineUpdateError("managed engine binary missing", "activate_failed")
                    if activate is not None:
                        activate(engine, binary)
                    entry.update(state="applied", takeover_complete=True, stopped_daemons=int(takeover_result.get("stopped_daemons") or 0))
                    self._save_state()
                    return {"ok": True, "engine": engine, "version": version, "state": "applied", "stopped_daemons": entry["stopped_daemons"]}
                return {"ok": True, "engine": engine, "version": version, "state": "applied", "idempotent": True}
            staging, digest = staged if staged is not None else self._stage(engine, version)
            try:
                takeover_result = takeover(engine) if takeover is not None else {"stopped_daemons": 0}
                if not isinstance(takeover_result, dict) or takeover_result.get("ok", True) is False:
                    raise EngineUpdateError("engine takeover failed", "takeover_failed")
                version_dir = self._engine_dir(engine) / version
                if version_dir.exists():
                    shutil.rmtree(version_dir)
                os.replace(staging / "release", version_dir)
                current_link = self.root / engine / "current"
                previous_link = self.root / engine / "previous"
                old_target = current_link.resolve() if current_link.is_symlink() else None
                next_link = self.root / engine / f".current-{version}.tmp"
                next_link.unlink(missing_ok=True)
                next_link.symlink_to(version_dir, target_is_directory=True)
                os.replace(next_link, current_link)
                if activate is not None:
                    binary = self.binary_path(engine)
                    if binary is None:
                        raise EngineUpdateError("managed engine binary missing after switch", "activate_failed")
                    try:
                        activate(engine, binary)
                    except Exception:
                        if old_target and old_target.exists():
                            rollback_link = self.root / engine / ".activate-rollback.tmp"
                            rollback_link.unlink(missing_ok=True)
                            rollback_link.symlink_to(old_target, target_is_directory=True)
                            os.replace(rollback_link, current_link)
                        else:
                            current_link.unlink(missing_ok=True)
                        raise
                if old_target and old_target.exists():
                    previous_link.unlink(missing_ok=True)
                    previous_link.symlink_to(old_target, target_is_directory=True)
                self._state.setdefault("engines", {})[engine] = {
                    "current_version": version,
                    "previous_version": old_target.name if old_target else None,
                    "sha256": digest,
                    "task_id": task_id,
                    "state": "applied",
                    "takeover_complete": True,
                    "stopped_daemons": int(takeover_result.get("stopped_daemons") or 0),
                }
                self._save_state()
                return {"ok": True, "engine": engine, "version": version, "state": "applied", "sha256": digest, "stopped_daemons": int(takeover_result.get("stopped_daemons") or 0)}
            except EngineUpdateError:
                raise
            except Exception as error:  # noqa: BLE001
                raise EngineUpdateError(str(error), "activate_failed") from error
            finally:
                shutil.rmtree(staging, ignore_errors=True)

    def rollback(
        self, engine: str, *, takeover: Callable[[str], dict[str, Any]] | None = None,
        activate: Callable[[str, Path], None] | None = None,
    ) -> dict[str, Any]:
        if engine not in _VALID_ENGINES:
            raise EngineUpdateError(f"unsupported engine: {engine}", "unsupported_engine")
        with self._update_lock:
            self.begin_drain(engine)
            try:
                return self._rollback_drained(engine, takeover=takeover, activate=activate)
            finally:
                self.end_drain(engine)

    def _rollback_drained(
        self, engine: str, *, takeover: Callable[[str], dict[str, Any]] | None = None,
        activate: Callable[[str, Path], None] | None = None,
    ) -> dict[str, Any]:
        with self._lock:
            previous = self.root / engine / "previous"
            if not previous.is_symlink() or not previous.resolve().exists():
                raise EngineUpdateError("no previous engine version", "no_previous")
            current = self.root / engine / "current"
            old = current.resolve() if current.is_symlink() else None
            takeover_result = takeover(engine) if takeover is not None else {"stopped_daemons": 0}
            if not isinstance(takeover_result, dict) or takeover_result.get("ok", True) is False:
                raise EngineUpdateError("engine takeover failed", "takeover_failed")
            temp = self.root / engine / ".rollback.tmp"
            temp.unlink(missing_ok=True)
            temp.symlink_to(previous.resolve(), target_is_directory=True)
            os.replace(temp, current)
            if activate is not None:
                binary = self.binary_path(engine)
                if binary is None:
                    raise EngineUpdateError("previous engine binary missing", "activate_failed")
                try:
                    activate(engine, binary)
                except Exception:
                    if old and old.exists():
                        restore = self.root / engine / ".restore-current.tmp"
                        restore.unlink(missing_ok=True)
                        restore.symlink_to(old, target_is_directory=True)
                        os.replace(restore, current)
                    raise
            previous.unlink(missing_ok=True)
            if old and old.exists():
                previous.symlink_to(old, target_is_directory=True)
            version = current.resolve().name
            self._state.setdefault("engines", {}).setdefault(engine, {}).update({"current_version": version, "state": "rolled_back", "takeover_complete": True})
            self._save_state()
            return {"ok": True, "engine": engine, "version": version, "state": "rolled_back"}
