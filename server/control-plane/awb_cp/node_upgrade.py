"""Node 镜像升级：管理端上传签名镜像、排升级任务，执行器（node-upgrader）领任务跑 Ansible。

CP 不持有任何能登录 Node 宿主的凭据，只存镜像和任务；SSH 私钥只在执行器容器里。
镜像必须带发版私钥的签名，CP 收包时验一次（早报错），执行器执行前再独立验一次（真正的闸）。
"""

from __future__ import annotations

import asyncio
import base64
import copy
import hashlib
import os
import re
import secrets
import threading
from pathlib import Path
from typing import Any, AsyncIterator

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from cryptography.hazmat.primitives.serialization import load_pem_public_key

from awb_common.objectstore import ObjectNotFound
from awb_cp.client_release import semver_key
from awb_cp.control_store import iso_utc

SETTINGS_KEY = "node.upgrade"
IMAGE_REPO = "kwork-execution-node"
DEFAULT_PUBLIC_KEY = "/opt/awb/release-signing.pub"
MAX_IMAGE_BYTES = 8 * 1024 * 1024 * 1024
KEEP_JOBS = 20
ACTIVE = ("queued", "running")
_NODE_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,64}$")


class NodeUpgradeError(Exception):
    def __init__(self, message: str, code: str = "node_upgrade_error", status: int = 400):
        super().__init__(message)
        self.message = message
        self.code = code
        self.status = status


def signed_message(version: str, sha256: str) -> bytes:
    """签名覆盖的内容：镜像名 + 版本 + 整个 tar 的 sha256。打包脚本按同一格式签。"""
    return f"{IMAGE_REPO}:{version}\n{sha256}\n".encode()


def load_public_key(path: str | Path | None = None) -> Ed25519PublicKey:
    path = Path(path or os.environ.get("AWB_RELEASE_SIGNING_PUBLIC_KEY") or DEFAULT_PUBLIC_KEY)
    key = load_pem_public_key(path.read_bytes())
    if not isinstance(key, Ed25519PublicKey):
        raise NodeUpgradeError("release signing key is not Ed25519", "signing_key_invalid", 500)
    return key


def verify_signature(key: Ed25519PublicKey, version: str, sha256: str, signature_b64: str) -> None:
    try:
        key.verify(base64.b64decode(signature_b64.strip(), validate=True), signed_message(version, sha256))
    except (InvalidSignature, ValueError) as exc:
        raise NodeUpgradeError("镜像签名校验失败：不是本平台发版私钥签出的包", "signature_invalid") from exc


def _version(value: Any) -> str:
    version = str(value or "").strip()
    try:
        semver_key(version)
    except Exception as exc:  # noqa: BLE001 — ClientReleaseError，这里统一成本模块的错误
        raise NodeUpgradeError("version must be strict SemVer", "invalid_version") from exc
    if "+" in version:  # docker tag 不允许 +
        raise NodeUpgradeError("version must not contain build metadata", "invalid_version")
    return version


class _ChunkReader:
    """把异步分块迭代喂给同步的 ``put_stream``：在 worker 线程里读，每块回事件循环取，边读边算 sha256。"""

    def __init__(self, chunks: AsyncIterator[bytes], loop: asyncio.AbstractEventLoop):
        self._iterator, self._loop = chunks.__aiter__(), loop
        self.digest, self.size = hashlib.sha256(), 0
        self._rest = b""

    async def _next(self) -> bytes | None:
        try:
            return await self._iterator.__anext__()
        except StopAsyncIteration:
            return None

    def read(self, n: int = -1) -> bytes:
        while not self._rest:
            chunk = asyncio.run_coroutine_threadsafe(self._next(), self._loop).result()
            if chunk is None:
                if not self.size:
                    raise NodeUpgradeError("empty image", "invalid_file")
                return b""
            self.size += len(chunk)
            if self.size > MAX_IMAGE_BYTES:
                raise NodeUpgradeError("file exceeds upload size limit", "file_too_large", 413)
            self.digest.update(chunk)
            self._rest = chunk
        take = len(self._rest) if n < 0 else n
        out, self._rest = self._rest[:take], self._rest[take:]
        return out


class NodeUpgradeService:
    def __init__(self, store: Any, objects: Any, public_key_path: str | Path | None = None):
        self.store = store
        self.objects = objects
        self.public_key_path = public_key_path
        self._lock = threading.RLock()
        self.upgrader_seen_at: str | None = None

    # ---- 状态 ----------------------------------------------------------------

    def _load(self) -> dict[str, Any]:
        raw = self.store.get_platform_setting(SETTINGS_KEY)
        if isinstance(raw, dict) and isinstance(raw.get("value"), dict):
            raw = raw["value"]
        raw = raw if isinstance(raw, dict) else {}
        return {
            "images": copy.deepcopy(raw.get("images") or []),
            "jobs": copy.deepcopy(raw.get("jobs") or []),
        }

    def _persist(self, state: dict[str, Any]) -> None:
        self.store.set_platform_setting(SETTINGS_KEY, state, updated_by="admin")

    @staticmethod
    def image_key(version: str) -> str:
        return f"node-images/{IMAGE_REPO}-{_version(version)}.tar"

    def image_object(self, version: Any) -> str | None:
        version = _version(version)
        with self._lock:
            image = next((item for item in self._load()["images"] if item["version"] == version), None)
        return None if image is None else image.get("object") or self.image_key(version)

    @staticmethod
    def job_log_key(job_id: str) -> str:
        if not re.fullmatch(r"[0-9a-f]{16}", job_id):
            raise NodeUpgradeError("job not found", "not_found", 404)
        return f"node-images/jobs/{job_id}.log"

    @staticmethod
    def _job(state: dict[str, Any], job_id: str) -> dict[str, Any]:
        job = next((item for item in state["jobs"] if item.get("id") == job_id), None)
        if job is None:
            raise NodeUpgradeError("job not found", "not_found", 404)
        return job

    def overview(self) -> dict[str, Any]:
        with self._lock:
            state = self._load()
        return {
            "images": sorted(state["images"], key=lambda item: semver_key(item["version"]), reverse=True),
            "jobs": list(reversed(state["jobs"])),
            "upgrader": {
                "configured": bool(os.environ.get("AWB_UPGRADER_TOKEN")),
                "last_seen_at": self.upgrader_seen_at,
            },
        }

    # ---- 镜像 ----------------------------------------------------------------

    async def upload(self, version: Any, signature: str, chunks: AsyncIterator[bytes]) -> dict[str, Any]:
        version = _version(version)
        key = load_public_key(self.public_key_path)
        with self._lock:
            if any(item["version"] == version for item in self._load()["images"]):
                raise NodeUpgradeError("该版本已上传；要重传请先删除", "image_exists", 409)
        object_key = f"{self.image_key(version).removesuffix('.tar')}-{secrets.token_hex(4)}.tar"
        reader = _ChunkReader(chunks, asyncio.get_running_loop())
        committed = False
        try:
            await asyncio.to_thread(
                self.objects.put_stream, object_key, reader, content_type="application/x-tar"
            )
            sha256 = reader.digest.hexdigest()
            verify_signature(key, version, sha256, signature)
            image = {
                "version": version,
                "sha256": sha256,
                "size": reader.size,
                "signature": signature.strip(),
                "uploaded_at": iso_utc(),
                "object": object_key,
            }
            with self._lock:
                state = self._load()
                if any(item["version"] == version for item in state["images"]):
                    raise NodeUpgradeError("该版本已上传；要重传请先删除", "image_exists", 409)
                state["images"].append(image)
                self._persist(state)
                committed = True
            return image
        finally:
            if not committed:
                await asyncio.to_thread(self.objects.delete, object_key)

    def delete_image(self, version: Any) -> dict[str, Any]:
        version = _version(version)
        with self._lock:
            state = self._load()
            deployment = self.store.get_platform_setting("node.deployment") or {}
            if any(job["version"] == version and job["status"] not in ("succeeded", "cleaned") for job in deployment.get("jobs", [])):
                raise NodeUpgradeError("有安装任务仍需要这个镜像，请先完成或清理安装", "image_in_use", 409)
            if any(job["version"] == version and job["status"] in ACTIVE for job in state["jobs"]):
                raise NodeUpgradeError("有升级任务正在使用这个版本", "image_in_use", 409)
            image = next((item for item in state["images"] if item["version"] == version), None)
            state["images"] = [item for item in state["images"] if item["version"] != version]
            self._persist(state)
            self.objects.delete((image or {}).get("object") or self.image_key(version))
        return self.overview()

    # ---- 任务 ----------------------------------------------------------------

    def start(self, version: Any, node_ids: Any) -> dict[str, Any]:
        version = _version(version)
        if not isinstance(node_ids, list) or not node_ids:
            raise NodeUpgradeError("至少选一个节点", "node_ids_required")
        ids = sorted({str(item) for item in node_ids})
        if not all(_NODE_ID_RE.fullmatch(item) for item in ids):
            raise NodeUpgradeError("invalid node id", "invalid_node_id")
        with self._lock:
            state = self._load()
            if not any(item["version"] == version for item in state["images"]):
                raise NodeUpgradeError("这个版本还没上传", "image_not_found", 404)
            deployment = self.store.get_platform_setting("node.deployment") or {}
            if any(job["status"] in ("queued", "running") for job in deployment.get("jobs", [])):
                raise NodeUpgradeError("有节点安装正在执行，请先完成当前步骤", "job_active", 409)
            if any(job["status"] in ACTIVE for job in state["jobs"]):
                raise NodeUpgradeError("已有升级任务在排队或执行，等它结束再发起", "job_active", 409)
            job = {
                "id": secrets.token_hex(8),
                "version": version,
                "node_ids": ids,
                "status": "queued",
                "created_at": iso_utc(),
                "started_at": None,
                "finished_at": None,
                "error": None,
                "results": {},
            }
            state["jobs"].append(job)
            for old in state["jobs"][:-KEEP_JOBS]:
                self.objects.delete(self.job_log_key(old["id"]))
            state["jobs"] = state["jobs"][-KEEP_JOBS:]
            self._persist(state)
            self.objects.put_bytes(self.job_log_key(job["id"]), b"", "text/plain")
        return job

    def log(self, job_id: Any, offset: Any = 0) -> dict[str, Any]:
        job_id = str(job_id or "")
        with self._lock:
            job = self._job(self._load(), job_id)
        key = self.job_log_key(job_id)
        start = max(0, int(offset or 0))
        try:
            data = (
                b"".join(self.objects.iter_bytes(key, offset=start, length=512 * 1024))
                if start < self.objects.stat(key).size
                else b""
            )
        except ObjectNotFound:
            data = b""
        return {"job": job, "text": data.decode("utf-8", "replace"), "offset": start + len(data)}

    # ---- 执行器侧 ------------------------------------------------------------

    def claim(self) -> dict[str, Any] | None:
        """执行器一次只跑一个任务：它来领，说明手上没有任务，残留的 running 是它上次崩掉留下的。"""
        self.upgrader_seen_at = iso_utc()
        with self._lock:
            state = self._load()
            changed = False
            for job in state["jobs"]:
                if job["status"] == "running":
                    job.update(status="failed", finished_at=iso_utc(), error="执行器中途重启，任务没有跑完，请到节点上核对状态")
                    changed = True
            job = next((item for item in state["jobs"] if item["status"] == "queued"), None)
            if job is not None:
                job.update(status="running", started_at=iso_utc())
                changed = True
            if changed:
                self._persist(state)
            if job is None:
                return None
            image = next(item for item in state["images"] if item["version"] == job["version"])
            return {**job, "sha256": image["sha256"], "size": image["size"], "signature": image["signature"]}

    def append_log(self, job_id: str, text: str) -> None:
        with self._lock:
            if self._job(self._load(), job_id)["status"] != "running":
                raise NodeUpgradeError("job is not running", "job_not_running", 409)
            key = self.job_log_key(job_id)
            try:
                old = self.objects.get_bytes(key)
            except ObjectNotFound:
                old = b""
            # ponytail: 对象不能追加，整段读出再写回；日志按任务算，几百 KB 内无感，真大了改成分段对象
            self.objects.put_bytes(key, old + text.encode("utf-8"), "text/plain")
            self.upgrader_seen_at = iso_utc()

    def finish(self, job_id: str, status: Any, results: Any, error: Any) -> dict[str, Any]:
        if status not in ("succeeded", "failed"):
            raise NodeUpgradeError("invalid status", "invalid_status")
        with self._lock:
            state = self._load()
            job = self._job(state, job_id)
            if job["status"] != "running":
                raise NodeUpgradeError("job is not running", "job_not_running", 409)
            job.update(
                status=status,
                finished_at=iso_utc(),
                error=str(error)[:2000] if error else None,
                results={str(k): str(v) for k, v in (results or {}).items()} if isinstance(results, dict) else {},
            )
            self._persist(state)
            return job
