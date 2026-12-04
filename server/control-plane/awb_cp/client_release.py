"""Kwork desktop release storage and public update feed helpers."""

from __future__ import annotations

import asyncio
import copy
import hashlib
import json
import mimetypes
import re
import threading
from datetime import date as calendar_date
from ipaddress import IPv6Address, ip_address, ip_network
from pathlib import Path, PurePosixPath
from typing import Any

from awb_common.objectstore import ObjectNotFound

SETTINGS_KEY = "client.releases"
SHARED_INSTALL_PATH = "公共软件\\AI\\Kwork\\"
SHARED_INSTALL_NETWORKS_MAX = 4096
SUPPORTED_PLATFORMS = frozenset(
    {"win32-x64", "win32-arm64", "darwin-x64", "darwin-arm64"}
)
SEMVER_RE = re.compile(
    r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)"
    r"(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)"
    r"(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?"
    r"(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$"
)
CHUNK_SIZE = 1024 * 1024
REQUIRED_NOTICE_LOCALES = ("zh-CN", "en")


class ClientReleaseError(Exception):
    def __init__(self, message: str, code: str = "client_release_error", status: int = 400):
        super().__init__(message)
        self.message = message
        self.code = code
        self.status = status


TOPIC_CATEGORIES = ("feature", "improvement", "fix")


def _valid_topic(topic: Any) -> bool:
    """Title is the only required field.

    New notices also carry a `category`; `text` / `emoji` are tolerated here
    purely so already-published legacy notices stay re-publishable. A
    present-but-unknown category is rejected.
    """
    if not isinstance(topic, dict):
        return False
    if not isinstance(topic.get("title"), str) or not topic["title"].strip():
        return False
    if "text" in topic and topic["text"] is not None and not isinstance(topic["text"], str):
        return False
    category = topic.get("category")
    return category is None or category in TOPIC_CATEGORIES


#: 公告各字段上限，和管理端 frontend/src/fieldLimits.ts 一致。所有版本的公告存在同一行里，不设上限会越攒越大；
#: 取值按已发公告（docs/release/发版公告-*.json：标题最长 352、导语 326、正文 404）留足余量
NOTICE_TITLE_MAX = 1000
NOTICE_TEXT_MAX = 4000
NOTICE_INTRO_MAX = 2000
NOTICE_CONTRIBUTOR_MAX = 64


def _check_notice_limits(localized: dict[str, Any]) -> None:
    def too_long(value: Any, limit: int) -> bool:
        return isinstance(value, str) and len(value) > limit

    for locale, content in localized.items():
        if not isinstance(content, dict):
            continue
        if too_long(content.get("intro"), NOTICE_INTRO_MAX):
            raise ClientReleaseError(f"contentByLocale.{locale}.intro must be {NOTICE_INTRO_MAX} characters or fewer",
                                     "invalid_notice")
        for topic in content.get("topics") or []:
            if not isinstance(topic, dict):
                continue
            contributors = topic.get("contributors") if isinstance(topic.get("contributors"), list) else []
            if too_long(topic.get("title"), NOTICE_TITLE_MAX) or too_long(topic.get("text"), NOTICE_TEXT_MAX) \
                    or any(too_long(name, NOTICE_CONTRIBUTOR_MAX) for name in contributors):
                raise ClientReleaseError(
                    f"contentByLocale.{locale}: topic title / text / contributor is too long "
                    f"(max {NOTICE_TITLE_MAX} / {NOTICE_TEXT_MAX} / {NOTICE_CONTRIBUTOR_MAX} characters)",
                    "invalid_notice")


def _validate_publish_notice(localized: Any) -> None:
    if not isinstance(localized, dict):
        raise ClientReleaseError("contentByLocale must be an object", "invalid_notice")
    for locale in REQUIRED_NOTICE_LOCALES:
        content = localized.get(locale)
        topics = content.get("topics") if isinstance(content, dict) else None
        if not isinstance(topics, list) or not topics or not all(
            _valid_topic(topic) for topic in topics
        ):
            raise ClientReleaseError(
                f"contentByLocale.{locale} must contain valid topics", "invalid_notice"
            )


def semver_key(value: Any) -> tuple[int, int, int, tuple[tuple[int, Any], ...]]:
    match = SEMVER_RE.fullmatch(str(value or "").strip())
    if not match:
        raise ClientReleaseError("version must be strict SemVer", "invalid_version")
    if match.group(4) is None:
        prerelease: list[tuple[int, Any]] = [(1, "")]
    else:
        prerelease = [(0, "")]
        for part in match.group(4).split("."):
            prerelease.append((0, int(part)) if part.isdigit() else (1, part))
    return int(match.group(1)), int(match.group(2)), int(match.group(3)), tuple(prerelease)


def compare_semver(left: str, right: str) -> int:
    left_key, right_key = semver_key(left), semver_key(right)
    if left_key[:3] != right_key[:3]:
        return 1 if left_key[:3] > right_key[:3] else -1
    left_pre, right_pre = left_key[3], right_key[3]
    if left_pre[0][0] != right_pre[0][0]:
        return 1 if left_pre[0][0] > right_pre[0][0] else -1
    for left_part, right_part in zip(left_pre[1:], right_pre[1:]):
        if left_part == right_part:
            continue
        if left_part[0] != right_part[0]:
            return -1 if left_part[0] == 0 else 1
        return 1 if left_part[1] > right_part[1] else -1
    return (len(left_pre) > len(right_pre)) - (len(left_pre) < len(right_pre))


def validate_platform(value: Any) -> str:
    platform = str(value or "").strip()
    if platform not in SUPPORTED_PLATFORMS:
        raise ClientReleaseError("unsupported platform", "invalid_platform")
    return platform


class _UploadReader:
    """把异步上传流喂给同步的 ``put_stream``：在 worker 线程里读，每块回事件循环 await。"""

    def __init__(self, stream: Any, loop: asyncio.AbstractEventLoop, max_bytes: int,
                 *, allow_empty: bool = False):
        self._stream, self._loop, self._max = stream, loop, max_bytes
        self._allow_empty = allow_empty
        self.digest, self.size = hashlib.sha256(), 0
        self._rest = b""

    def read(self, n: int = -1) -> bytes:
        if not self._rest:
            chunk = ClientReleaseService._read_stream_chunk(
                self._stream, self._loop, CHUNK_SIZE if n < 0 else min(n, CHUNK_SIZE)
            )
            if not chunk:
                if not self.size and not self._allow_empty:
                    raise ClientReleaseError("empty asset", "invalid_file")
                return b""
            self.size += len(chunk)
            if self.size > self._max:
                raise ClientReleaseError("file exceeds upload size limit", "file_too_large", 413)
            self.digest.update(chunk)
            self._rest = chunk
        take = len(self._rest) if n < 0 else n
        out, self._rest = self._rest[:take], self._rest[take:]
        return out


class ClientReleaseService:
    def __init__(self, store: Any, objects: Any, max_upload_bytes: int):
        self.store = store
        self.objects = objects
        self.max_upload_bytes = int(max_upload_bytes)
        self._lock = threading.RLock()

    def _load(self) -> dict[str, Any]:
        raw = self.store.get_platform_setting(SETTINGS_KEY)
        if isinstance(raw, dict) and isinstance(raw.get("value"), dict):
            raw = raw["value"]
        if not isinstance(raw, dict):
            return {"releases": [], "current": None, "shared_install_networks": []}
        return {
            "releases": copy.deepcopy(raw.get("releases"))
            if isinstance(raw.get("releases"), list)
            else [],
            "current": str(raw.get("current") or "").strip() or None,
            "shared_install_networks": raw.get("shared_install_networks", []),
        }

    def _persist(self, state: dict[str, Any]) -> None:
        self.store.set_platform_setting(SETTINGS_KEY, state, updated_by="admin")

    @staticmethod
    def _find(state: dict[str, Any], version: str) -> dict[str, Any] | None:
        return next((item for item in state["releases"] if item.get("version") == version), None)

    def list(self) -> dict[str, Any]:
        with self._lock:
            state = self._load()
        return {
            "items": sorted(state["releases"], key=lambda item: semver_key(item["version"]), reverse=True),
            "current_version": state["current"],
        }

    def shared_install_networks(self) -> list[str]:
        with self._lock:
            return self._load()["shared_install_networks"]

    def set_shared_install_networks(self, value: Any) -> list[str]:
        if not isinstance(value, str) or len(value) > SHARED_INSTALL_NETWORKS_MAX:
            raise ClientReleaseError("网段配置必须是最多 4096 个字符的文本", "invalid_shared_install_networks")
        networks: dict[str, None] = {}
        for line_number, line in enumerate(value.split("\n"), start=1):
            line = line.strip()
            if not line:
                continue
            try:
                _, prefix = line.split("/")
                if not prefix.isascii() or not prefix.isdecimal() or "%" in line:
                    raise ValueError("expected a numeric CIDR prefix")
                network = str(ip_network(line))
            except ValueError as exc:
                raise ClientReleaseError(
                    f"第 {line_number} 行不是有效的 CIDR 网段", "invalid_shared_install_networks"
                ) from exc
            networks[network] = None
        result = list(networks)
        with self._lock:
            state = self._load()
            state["shared_install_networks"] = result
            self._persist(state)
        return result

    @staticmethod
    def _uses_shared_install(source_ip: str | None, networks: list[str]) -> bool:
        if not source_ip or not networks:
            return False
        try:
            address = ip_address(source_ip)
        except ValueError:
            return False
        addresses = (address, address.ipv4_mapped) if isinstance(address, IPv6Address) else (address,)
        for cidr in networks:
            network = ip_network(cidr)
            if any(candidate is not None and candidate in network for candidate in addresses):
                return True
        return False

    def get(self, version: Any) -> dict[str, Any]:
        version = str(version or "").strip()
        semver_key(version)
        with self._lock:
            release = self._find(self._load(), version)
        if release is None:
            raise ClientReleaseError("release not found", "not_found", 404)
        return copy.deepcopy(release)

    def save(self, payload: dict[str, Any]) -> dict[str, Any]:
        version = str(payload.get("version") or "").strip()
        semver_key(version)
        release_date = str(payload.get("date") or calendar_date.today().isoformat()).strip()
        try:
            calendar_date.fromisoformat(release_date)
        except ValueError as exc:
            raise ClientReleaseError("date must be YYYY-MM-DD", "invalid_date") from exc
        localized = payload.get("contentByLocale", {})
        if not isinstance(localized, dict):
            raise ClientReleaseError("contentByLocale must be an object", "invalid_notice")
        _check_notice_limits(localized)
        with self._lock:
            state = self._load()
            release = self._find(state, version)
            if release is not None and release.get("status") == "published":
                raise ClientReleaseError("published release cannot be edited", "release_published", 409)
            if release is None:
                release = {"version": version, "status": "draft", "assets": {}}
                state["releases"].append(release)
            release.update(
                date=release_date,
                contentByLocale=copy.deepcopy(localized),
                status="draft",
            )
            if "topics" in payload:
                if not isinstance(payload["topics"], list):
                    raise ClientReleaseError("topics must be an array", "invalid_notice")
                release["topics"] = copy.deepcopy(payload["topics"])
            if "assets" in payload:
                if not isinstance(payload["assets"], dict):
                    raise ClientReleaseError("assets must be an object", "invalid_asset")
                release["assets"] = {
                    validate_platform(platform): self._validate_asset(asset, version, platform)
                    for platform, asset in payload["assets"].items()
                }
            self._persist(state)
            return copy.deepcopy(release)

    def _validate_asset(self, raw: Any, version: str, platform: Any) -> dict[str, Any]:
        platform = validate_platform(platform)
        if not isinstance(raw, dict):
            raise ClientReleaseError("asset must be an object", "invalid_asset")
        relative = str(raw.get("file") or "").replace("\\", "/").lstrip("/")
        if not relative.startswith(f"files/{platform}/{version}/") or ".." in PurePosixPath(relative).parts:
            raise ClientReleaseError("asset path does not match release", "invalid_asset")
        key = self.asset_key(relative)
        sha256 = str(raw.get("sha256") or "").lower()
        try:
            size = self.objects.stat(key).size
            stored_sha256 = self.objects.get_bytes(self.digest_key(relative)).decode().strip()
        except ObjectNotFound as exc:
            raise ClientReleaseError("file not found", "not_found", 404) from exc
        if (
            not re.fullmatch(r"[0-9a-f]{64}", sha256)
            or int(raw.get("size") or -1) != size
            or stored_sha256 != sha256
        ):
            raise ClientReleaseError("asset digest or size mismatch", "invalid_asset")
        return {"file": relative, "sha256": sha256, "size": size}

    def publish(self, version: Any) -> dict[str, Any]:
        version = str(version or "").strip()
        semver_key(version)
        with self._lock:
            state = self._load()
            release = self._find(state, version)
            if release is None:
                raise ClientReleaseError("release not found", "not_found", 404)
            assets = release.get("assets")
            if not isinstance(assets, dict) or not assets:
                raise ClientReleaseError("at least one asset is required", "asset_required")
            localized = release.get("contentByLocale")
            _validate_publish_notice(localized)
            for platform, asset in assets.items():
                self._validate_asset(asset, version, platform)
            current = state["current"]
            if current and current != version and compare_semver(version, current) <= 0:
                raise ClientReleaseError(
                    f"publish would downgrade stable from {current}", "release_downgrade", 409
                )
            release["status"] = "published"
            state["current"] = version
            self._persist(state)
            return copy.deepcopy(release)

    def withdraw(self, version: Any) -> dict[str, Any]:
        version = str(version or "").strip()
        semver_key(version)
        with self._lock:
            state = self._load()
            release = self._find(state, version)
            if release is None:
                raise ClientReleaseError("release not found", "not_found", 404)
            release["status"] = "withdrawn"
            if state["current"] == version:
                candidates = [
                    item["version"]
                    for item in state["releases"]
                    if item.get("status") == "published" and item.get("version") != version
                ]
                state["current"] = max(candidates, key=semver_key) if candidates else None
            self._persist(state)
            return copy.deepcopy(release)

    async def upload(self, version: Any, platform: Any, filename: Any, stream: Any) -> dict[str, Any]:
        version = str(version or "").strip()
        semver_key(version)
        platform = validate_platform(platform)
        filename = Path(str(filename or "")).name
        if not filename.lower().endswith(".zip") or not re.fullmatch(
            r"[A-Za-z0-9][A-Za-z0-9._-]{0,199}", filename
        ):
            raise ClientReleaseError("release asset must be a ZIP", "invalid_file")
        relative = f"files/{platform}/{version}/{filename}"
        asset = await asyncio.to_thread(
            self._store_upload, relative, stream, asyncio.get_running_loop()
        )
        return {"platform": platform, "file": relative, **asset}

    def _store_upload(
        self, relative: str, stream: Any, upload_loop: asyncio.AbstractEventLoop
    ) -> dict[str, Any]:
        """在 worker 线程里把上传流写进对象存储。

        ``stream.read`` 必须在事件循环里 await（multipart backpressure 不能丢），
        所以 worker 每要一块就通过 ``_read_stream_chunk`` 向事件循环取。sha256 要读完
        才知道，存成旁路对象 ``<key>.sha256``，登记资产时据此校验，不必再读整包。
        """
        key = self.asset_key(relative)
        reader = _UploadReader(stream, upload_loop, self.max_upload_bytes)
        self.objects.put_stream(key, reader, content_type="application/zip")
        sha256 = reader.digest.hexdigest()
        try:
            self.objects.put_bytes(self.digest_key(relative), sha256.encode(), "text/plain")
        except Exception:
            self.objects.delete(key)
            raise
        return {"sha256": sha256, "size": reader.size}

    @staticmethod
    def _read_stream_chunk(
        stream: Any, upload_loop: asyncio.AbstractEventLoop, size: int
    ) -> bytes:
        """跨线程要下一块：事件循环 await ``stream.read``，worker 同步等结果。

        ``stream.read`` 是 async 的，只能在事件循环里跑；事件循环在此期间是
        空闲的（ticker 能持续推进），backpressure 语义保持：worker 写完一块
        才会要下一块。
        """
        read_future = asyncio.run_coroutine_threadsafe(
            stream.read(size), upload_loop
        )
        return read_future.result()

    def manifest(self, platform: Any, source_ip: str | None = None) -> dict[str, Any]:
        platform = validate_platform(platform)
        with self._lock:
            state = self._load()
            release = self._find(state, state["current"]) if state["current"] else None
        asset = (release or {}).get("assets", {}).get(platform)
        if not release or release.get("status") != "published" or not asset:
            raise ClientReleaseError("release manifest not found", "not_found", 404)
        app: dict[str, Any] = {
            "version": release["version"],
            "releaseNotes": f"notice/{platform}/{release['version']}.json",
        }
        if self._uses_shared_install(source_ip, state["shared_install_networks"]):
            app["sharedInstallPath"] = SHARED_INSTALL_PATH
        else:
            app.update(hotfix=copy.deepcopy(asset), installer=copy.deepcopy(asset))
        return {"app": app}

    def notice(self, platform: Any, version: Any) -> dict[str, Any]:
        platform = validate_platform(platform)
        release = self.get(version)
        if release.get("status") != "published" or platform not in release.get("assets", {}):
            raise ClientReleaseError("release notice not found", "not_found", 404)
        result = {
            "version": release["version"],
            "date": release["date"],
            "contentByLocale": copy.deepcopy(release.get("contentByLocale", {})),
        }
        if "topics" in release:
            result["topics"] = copy.deepcopy(release["topics"])
        return result

    def notice_index(self, platform: Any) -> list[str]:
        platform = validate_platform(platform)
        with self._lock:
            releases = self._load()["releases"]
        return sorted(
            {
                item["version"]
                for item in releases
                if item.get("status") == "published" and platform in item.get("assets", {})
            },
            key=semver_key,
        )

    @staticmethod
    def asset_key(relative_file: str) -> str:
        parts = str(relative_file or "").replace("\\", "/").split("/")
        if len(parts) < 2 or parts[0] != "files" or any(part in {"", ".", ".."} for part in parts):
            raise ClientReleaseError("file not found", "not_found", 404)
        return "client-releases/" + "/".join(parts)

    def digest_key(self, relative_file: str) -> str:
        return self.asset_key(relative_file) + ".sha256"

    def asset_for_download(self, relative: str, source_ip: str | None = None) -> tuple[dict[str, Any], str]:
        """下载端点专用：返回「注册资产元数据 + 对象键」（C2）。

        发布元数据是唯一 ETag 权威：sha256 与 size 在上传/登记时已算好入库，
        下载路径零读盘算哈希。未登记（路径不对应任何 release 资产）、未发布
        或已撤回的资源一律 404；文件缺失或大小与元数据不符同样 404 拒绝发送，
        绝不现场 hash 兜底。
        """
        parts = PurePosixPath(str(relative or "").replace("\\", "/")).parts
        if len(parts) != 3:
            raise ClientReleaseError("file not found", "not_found", 404)
        platform, version, filename = parts
        expected_file = f"files/{platform}/{version}/{filename}"
        with self._lock:
            state = self._load()
            release = self._find(state, version)
        if self._uses_shared_install(source_ip, state["shared_install_networks"]):
            raise ClientReleaseError("请通过云桌面共享盘安装客户端", "shared_install_required", 403)
        if release is None or release.get("status") != "published":
            raise ClientReleaseError("file not found", "not_found", 404)
        asset = (release.get("assets") or {}).get(platform)
        if not isinstance(asset, dict) or asset.get("file") != expected_file:
            raise ClientReleaseError("file not found", "not_found", 404)
        key = self.asset_key(expected_file)
        try:
            size = self.objects.stat(key).size
        except ObjectNotFound as exc:
            raise ClientReleaseError("file not found", "not_found", 404) from exc
        if size != int(asset.get("size") or -1):
            raise ClientReleaseError("file not found", "not_found", 404)
        return asset, key


def parse_single_range(value: str, size: int) -> tuple[int, int]:
    if not value.startswith("bytes=") or "," in value or "-" not in value[6:]:
        raise ClientReleaseError("range not satisfiable", "range_not_satisfiable", 416)
    start_text, end_text = value[6:].strip().split("-", 1)
    try:
        if not start_text:
            suffix = int(end_text)
            if suffix <= 0:
                raise ValueError
            start, end = max(0, size - suffix), size - 1
        else:
            start = int(start_text)
            end = int(end_text) if end_text else size - 1
            if start < 0 or start >= size or end < start:
                raise ValueError
            end = min(end, size - 1)
    except ValueError as exc:
        raise ClientReleaseError("range not satisfiable", "range_not_satisfiable", 416) from exc
    return start, end


def content_type(filename: str) -> str:
    return mimetypes.guess_type(filename)[0] or "application/octet-stream"


def json_etag(payload: Any) -> str:
    data = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
    return f'"{hashlib.sha256(data).hexdigest()}"'
