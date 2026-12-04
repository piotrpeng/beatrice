"""对象存储（MinIO / S3 兼容）：控制面所有「整个文件存取」的唯一落点。

附件、客户端安装包、节点升级包、头像都存这里，控制面不再往本机磁盘落这类文件。
agent 工作区、凭证、socket 这类要 POSIX 语义的东西不属于这里。

只有控制面进程连对象存储。执行节点拿文件仍走控制面接口，所以节点和用户沙箱都拿不到
对象存储凭证（``AWB_`` 前缀的环境变量本来也进不了 operator 子进程）。

用 :func:`connect` 建连接：缺配置、连不上、桶不存在又建不了、账号没有读写删权限，都会
抛 :class:`ObjectStoreError`，消息直接写给运维看。
"""

from __future__ import annotations

import io
import logging
import threading
import uuid
from collections.abc import Iterator
from dataclasses import dataclass, field
from typing import Any, BinaryIO
from urllib.parse import urlparse

from urllib3.exceptions import ProtocolError, ReadTimeoutError

log = logging.getLogger("awb.objectstore")

#: 流式上传（长度未知）按这个大小切分段。S3 一个对象最多 1 万段，16MiB 可到 160GB。
PART_SIZE = 16 * 1024 * 1024
READ_CHUNK = 1024 * 1024


class ObjectStoreError(RuntimeError):
    """配置不全、连不上或权限不够。"""


class ObjectNotFound(ObjectStoreError):
    def __init__(self, key: str) -> None:
        super().__init__(f"object not found: {key}")
        self.key = key


@dataclass(frozen=True)
class ObjectInfo:
    key: str
    size: int
    content_type: str
    metadata: dict[str, str] = field(default_factory=dict)


class ObjectStore:
    """一个桶。方法都是同步阻塞的，异步路由里用 ``asyncio.to_thread`` 包。"""

    def __init__(self, client: Any, bucket: str) -> None:
        self._client = client
        self.bucket = bucket

    @staticmethod
    def _missing(error: Exception) -> bool:
        return getattr(error, "code", "") in {"NoSuchKey", "NoSuchObject", "NoSuchVersion"}

    def put_bytes(
        self,
        key: str,
        data: bytes,
        content_type: str = "application/octet-stream",
        metadata: dict[str, str] | None = None,
    ) -> None:
        self._client.put_object(
            self.bucket, key, io.BytesIO(data), len(data), content_type=content_type, metadata=metadata
        )

    def put_stream(
        self,
        key: str,
        reader: BinaryIO,
        content_type: str = "application/octet-stream",
        metadata: dict[str, str] | None = None,
    ) -> None:
        """``reader.read(n)`` 读到空为止；长度事先不知道。"""
        self._client.put_object(
            self.bucket, key, reader, -1, part_size=PART_SIZE, content_type=content_type, metadata=metadata
        )

    def stat(self, key: str) -> ObjectInfo:
        try:
            info = self._client.stat_object(self.bucket, key)
        except Exception as error:  # noqa: BLE001 - S3Error，按错误码区分
            if self._missing(error):
                raise ObjectNotFound(key) from error
            raise
        meta = {
            str(name).lower().removeprefix("x-amz-meta-"): str(value)
            for name, value in (info.metadata or {}).items()
            if str(name).lower().startswith("x-amz-meta-")
        }
        return ObjectInfo(key, int(info.size or 0), str(info.content_type or ""), meta)

    def exists(self, key: str) -> bool:
        try:
            self.stat(key)
        except ObjectNotFound:
            return False
        return True

    def iter_bytes(self, key: str, offset: int = 0, length: int | None = None) -> Iterator[bytes]:
        """读 ``[offset, offset+length)``；``length`` 为空读到末尾。迭代结束或中断都会释放连接。"""
        cursor = offset
        end = None if length is None else offset + length
        headers = {}
        stalls = 0
        while True:
            start = cursor
            if end is not None and cursor == end:
                return
            try:
                response = self._client.get_object(
                    self.bucket, key, offset=cursor, length=0 if end is None else end - cursor, **headers
                )
            except Exception as error:
                if self._missing(error):
                    raise ObjectNotFound(key) from error
                raise
            try:
                for chunk in response.stream(READ_CHUNK):
                    cursor += len(chunk)
                    yield chunk
                return
            except (ProtocolError, ReadTimeoutError):
                # Pin the revision before joining bytes from two HTTP responses.
                etag = response.headers.get("ETag")
                # Large downloads may span many connections. Bound attempts that make little progress.
                stalls = 0 if cursor - start >= READ_CHUNK else stalls + 1
                if not etag or stalls > 3:
                    raise
                headers = {"request_headers": {"If-Match": etag}}
            finally:
                response.close()
                response.release_conn()

    def get_bytes(self, key: str) -> bytes:
        return b"".join(self.iter_bytes(key))

    def delete(self, key: str) -> None:
        self._client.remove_object(self.bucket, key)

    def list_keys(self, prefix: str) -> Iterator[str]:
        for item in self._client.list_objects(self.bucket, prefix=prefix, recursive=True):
            yield item.object_name

    def list_objects(self, prefix: str) -> Iterator[ObjectInfo]:
        """``prefix`` 之下所有对象的键和大小（递归）。"""
        for item in self._client.list_objects(self.bucket, prefix=prefix, recursive=True):
            yield ObjectInfo(item.object_name, int(item.size or 0), "")

    def list_dirs(self, prefix: str) -> list[str]:
        """``prefix`` 之下一层的「目录」名（不含前后斜杠），升序。``prefix`` 以 ``/`` 结尾。"""
        names = [
            item.object_name[len(prefix):].strip("/")
            for item in self._client.list_objects(self.bucket, prefix=prefix, recursive=False)
            if item.is_dir
        ]
        return sorted(name for name in names if name)


def _endpoint(raw: str, secure: bool) -> tuple[str, bool]:
    """运维可能填 ``host:9000``，也可能填带协议的 ``https://host``；带了协议以协议为准。"""
    if "://" not in raw:
        return raw, secure
    parsed = urlparse(raw)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc or parsed.path not in {"", "/"}:
        raise ObjectStoreError(f"AWB_OBJECT_STORE_ENDPOINT 格式不对：{raw}（应为 host:port，或 http(s)://host:port）")
    return parsed.netloc, parsed.scheme == "https"


def connect(settings: Any) -> ObjectStore:
    """按 ``Settings`` 建连接并自检。任何一项不对都抛 :class:`ObjectStoreError`，调用方让进程退出。"""
    missing = [
        name
        for name, value in (
            ("AWB_OBJECT_STORE_ENDPOINT", settings.object_store_endpoint),
            ("AWB_OBJECT_STORE_ACCESS_KEY", settings.object_store_access_key),
            ("AWB_OBJECT_STORE_SECRET_KEY", settings.object_store_secret_key),
            ("AWB_OBJECT_STORE_BUCKET", settings.object_store_bucket),
        )
        if not value
    ]
    if missing:
        raise ObjectStoreError("控制面需要对象存储（MinIO），缺少配置：" + ", ".join(missing))
    endpoint, secure = _endpoint(settings.object_store_endpoint, settings.object_store_secure)

    from minio import Minio

    client = Minio(
        endpoint,
        access_key=settings.object_store_access_key,
        secret_key=settings.object_store_secret_key,
        secure=secure,
        region=settings.object_store_region,
    )
    store = ObjectStore(client, settings.object_store_bucket)
    _selfcheck(store, endpoint)
    return store


def _selfcheck(store: ObjectStore, endpoint: str) -> None:
    try:
        if not store._client.bucket_exists(store.bucket):  # noqa: SLF001
            try:
                store._client.make_bucket(store.bucket)  # noqa: SLF001
            except Exception as error:  # noqa: BLE001
                raise ObjectStoreError(
                    f"对象存储桶 {store.bucket} 不存在，且当前账号建不了它：请运维先建好桶（{error}）"
                ) from error
    except ObjectStoreError:
        raise
    except Exception as error:  # noqa: BLE001
        raise ObjectStoreError(f"连不上对象存储 {endpoint}，或账号密钥不对：{error}") from error
    probe = f".probe/{uuid.uuid4().hex}"
    try:
        store.put_bytes(probe, b"ok")
        if store.get_bytes(probe) != b"ok":
            raise ObjectStoreError("对象存储读回的内容与写入不一致")
        store.delete(probe)
    except ObjectStoreError:
        raise
    except Exception as error:  # noqa: BLE001
        raise ObjectStoreError(f"账号对桶 {store.bucket} 缺少读写删权限：{error}") from error


_default: ObjectStore | None = None
_default_lock = threading.Lock()


def set_default(store: ObjectStore | None) -> None:
    """进程级默认连接，给没有地方注入连接的代码（数据库列类型转换）用。"""
    global _default
    with _default_lock:
        _default = store


def default() -> ObjectStore:
    if _default is None:
        raise ObjectStoreError("对象存储尚未初始化")
    return _default
