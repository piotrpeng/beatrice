"""交付物网格的大图副本。按原附件权限读取，在对象存储内复用生成结果。"""

from __future__ import annotations

import logging
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from threading import Lock

from PIL import Image, ImageOps

from awb_common.objectstore import ObjectNotFound, ObjectStore

log = logging.getLogger(__name__)

THUMBNAIL_TYPE = "image/webp"
MAX_SOURCE_BYTES = 64 * 1024 * 1024
MAX_SOURCE_PIXELS = 40_000_000
MAX_THUMBNAIL_BYTES = 8 * 1024 * 1024
WORKERS = ThreadPoolExecutor(max_workers=2, thread_name_prefix="team-thumbnail")
_LOCKS = tuple(Lock() for _ in range(32))
_RASTER_TYPES = {"image/jpeg", "image/png", "image/webp"}
_RASTER_SUFFIXES = (".jpg", ".jpeg", ".png", ".webp")


def candidate(filename: str, content_type: str, size_bytes: int,
              image_width: int | None, image_height: int | None) -> bool:
    mime = content_type.split(";", 1)[0].strip().lower()
    raster = mime in _RASTER_TYPES or (
        mime == "application/octet-stream" and filename.lower().endswith(_RASTER_SUFFIXES)
    )
    pixels = (image_width or 0) * (image_height or 0)
    return raster and 0 < size_bytes <= MAX_SOURCE_BYTES and pixels <= MAX_SOURCE_PIXELS and (
        size_bytes >= 512 * 1024 or pixels >= 4_000_000
    )


def thumbnail_key(blob_id: str) -> str:
    return f"team-blob-thumbnails/v1/{blob_id}.webp"


def thumbnail_lock(blob_id: str):
    return _LOCKS[hash(blob_id) % len(_LOCKS)]


def _resize(data: bytes) -> bytes | None:
    try:
        with Image.open(BytesIO(data), formats=("JPEG", "PNG", "WEBP")) as image:
            width, height = image.size
            if width * height > MAX_SOURCE_PIXELS or getattr(image, "is_animated", False):
                return None
            scale = min(1, 480 / min(width, height), 1280 / max(width, height))
            image.thumbnail((max(1, round(width * scale)), max(1, round(height * scale))), Image.Resampling.LANCZOS)
            ImageOps.exif_transpose(image, in_place=True)
            output = BytesIO()
            image.save(output, format="WEBP", quality=82)
            return output.getvalue()
    except (Image.DecompressionBombError, OSError, SyntaxError, ValueError):
        return None


def read_thumbnail(store: ObjectStore, blob_id: str, source_key: str) -> bytes | None:
    key = thumbnail_key(blob_id)
    with thumbnail_lock(blob_id):
        try:
            saved = b"".join(store.iter_bytes(key, length=MAX_THUMBNAIL_BYTES + 1))
        except ObjectNotFound:
            saved = b""
        if len(saved) <= MAX_THUMBNAIL_BYTES and saved[:4] == b"RIFF" and saved[8:12] == b"WEBP":
            return saved

        source = b"".join(store.iter_bytes(source_key, length=MAX_SOURCE_BYTES + 1))
        if len(source) > MAX_SOURCE_BYTES:
            return None
        thumbnail = _resize(source)
        if not thumbnail or len(thumbnail) >= len(source) or len(thumbnail) > MAX_THUMBNAIL_BYTES:
            return None
        try:
            store.put_bytes(key, thumbnail, content_type=THUMBNAIL_TYPE)
            # 空间删除可能在另一进程执行，确认原件还在再保留副本。
            if not store.exists(source_key):
                store.delete(key)
                raise ObjectNotFound(source_key)
        except ObjectNotFound:
            raise
        except Exception:  # noqa: BLE001 - 副本缓存写入出错时仍可返回已生成的小图
            log.warning("could not cache team image thumbnail for %s", blob_id, exc_info=True)
        return thumbnail
