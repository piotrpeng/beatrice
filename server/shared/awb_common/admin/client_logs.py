"""客户端日志上报的落盘端。

桌面端把**已脱敏**的日志按上传编号分批送上来，经收到它的执行节点转给控制面，控制面写进对象存储
``client-logs/<YYYY-MM-DD>/<编号>/``（日期按北京时间）：一份 ``meta.json`` 记环境信息，每一批
一个 ``logs-<毫秒时间戳>-<随机>.jsonl``（按名字排序即到达顺序）。用户报障时口述编号，管理员在
管理端「日志」页按编号取，下载时各批拼成一份 ``logs.jsonl``。

不进 MySQL：这是排障物料——体量大、只按编号取一次、过期即删。塞进数据库只会让备份
和迁移跟着变重，而检索需求就只有「按编号找」这一种，目录名已经满足。每批单独成对象，
追加就不用把整份重写一遍。

信任边界：脱敏在**客户端**做（`main/log-upload/redact.ts` 的白名单），服务端不再解析
正文，只做体量与形状校验后原样落盘。所以这里的校验目标不是「内容安全」，而是
「一个跑飞的客户端不能把服务器磁盘写满、不能用编号跳出目录」。
"""

from __future__ import annotations

import json
import logging
import re
import time
import uuid
from dataclasses import dataclass
from typing import Any

from awb_common import json_codec
from awb_common.logging_setup import log_date, log_file_name
from awb_common.objectstore import ObjectNotFound, ObjectStore

log = logging.getLogger("awb.client-logs")

ROOT = "client-logs/"


# 与客户端 `shared/logUpload.ts` 的 UPLOAD_CODE_ALPHABET 逐字对应（去掉了 0/1/I/L/O/U）。
# 服务端独立校验一遍：编号直接进路径，客户端说什么就信什么等于把目录结构交给对端。
_UPLOAD_CODE_RE = re.compile(r"^[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}$")

#: 单次 RPC 的正文上限。客户端按 1MB 切批（`log-upload/limits.ts` 的 MAX_BATCH_BYTES），
#: 这里给 4MB 余量即可，超出说明对端不是我们的客户端。
MAX_BATCH_BYTES = 4 * 1024 * 1024

#: 单次 RPC 的条数上限。客户端一批最多 500 条。
MAX_LOGS_PER_BATCH = 2000

#: 单个上传编号累计可写入的字节。客户端一次上报最多采 24MB 原始日志，脱敏后更小；
#: 64MB 意味着同一个编号被重放多次也翻不出天。
MAX_BYTES_PER_UPLOAD = 64 * 1024 * 1024

#: 保留天数。到期整天删除，与客户端本机日志保留期同量级。
RETENTION_DAYS = 30

#: 单个字段值的长度上限（meta 里的环境串）。
MAX_META_VALUE_CHARS = 256

_LOG_FIELDS = ("ts", "level", "src", "scope", "msg")

_META_FIELDS = (
    "uploadCode",
    "userId",
    "deviceId",
    "appVersion",
    "region",
    "platform",
    "arch",
    "osVersion",
    "uiLanguage",
    "reason",
    "crashToken",
    "crashAtMs",
)


class ClientLogError(Exception):
    """形状 / 体量校验失败。调用方转成 RpcError。"""

    def __init__(self, message: str, code: str = "client_log_invalid") -> None:
        super().__init__(message)
        self.message = message
        self.code = code


#: 单个日志文件下载的字节上限：控制面要把它 base64 过 JSON，太大不划算，管理端也吃不消。
EXPORT_MAX_BYTES_PER_FILE = 64 * 1024 * 1024

_DAY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_PART_RE = re.compile(r"^logs-(\d+)-[0-9a-f]{8}\.jsonl$")


@dataclass
class StoredBatch:
    upload_code: str
    day: str
    records: int
    bytes_written: int
    path: str


def _prefix(day: str, code: str) -> str:
    return f"{ROOT}{day}/{code}/"


def _require_upload_code(raw: Any) -> str:
    code = str(raw or "").strip().upper()
    if not _UPLOAD_CODE_RE.match(code):
        raise ClientLogError("uploadCode must look like XXXX-XXXX")
    return code


def _clean_meta(raw: Any) -> dict[str, Any]:
    """按白名单投影 meta。未知字段直接丢——客户端将来多送什么都不落盘。"""
    if not isinstance(raw, dict):
        raise ClientLogError("meta must be an object")
    out: dict[str, Any] = {}
    for key in _META_FIELDS:
        if key not in raw or raw[key] is None:
            continue
        value = raw[key]
        if key == "crashAtMs":
            try:
                out[key] = int(value)
            except (TypeError, ValueError):
                continue
            continue
        text = str(value)
        if text:
            out[key] = text[:MAX_META_VALUE_CHARS]
    return out


def _clean_logs(raw: Any) -> list[dict[str, str]]:
    """按白名单投影每条记录。字段集与客户端 `UploadRecord` 一致。"""
    if not isinstance(raw, list):
        raise ClientLogError("logs must be an array")
    if len(raw) > MAX_LOGS_PER_BATCH:
        raise ClientLogError(f"too many logs in one batch (max {MAX_LOGS_PER_BATCH})", "client_log_too_large")
    out: list[dict[str, str]] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        record = {field: str(item.get(field) or "") for field in _LOG_FIELDS}
        if record["msg"] or record["scope"]:
            out.append(record)
    return out


def prune(objects: ObjectStore, *, now: float | None = None, retention_days: int = RETENTION_DAYS) -> int:
    """删掉超过保留期的整天。返回删除的天数。

    按目录名（``YYYY-MM-DD``）判断，不看对象时间：与「这一天的日志」的口径一致。
    """
    cutoff = log_date((now or time.time()) - retention_days * 86400)
    removed = 0
    for day in objects.list_dirs(ROOT):
        if not _DAY_RE.match(day) or day >= cutoff:
            continue
        for key in list(objects.list_keys(f"{ROOT}{day}/")):
            objects.delete(key)
        removed += 1
    return removed


def _parts(objects: ObjectStore, day: str, code: str) -> tuple[list[tuple[str, int]], bool]:
    """``(按到达顺序排好的 (键, 大小), meta.json 是否已存在)``。"""
    parts: list[tuple[str, int]] = []
    has_meta = False
    for info in objects.list_objects(_prefix(day, code)):
        name = info.key.rsplit("/", 1)[-1]
        if name == "meta.json":
            has_meta = True
        elif _PART_RE.match(name):
            parts.append((info.key, info.size))
    parts.sort()
    return parts, has_meta


def store_batch(
    objects: ObjectStore,
    operator: str,
    params: dict[str, Any],
    *,
    now: float | None = None,
) -> StoredBatch:
    """存一批客户端日志。同一个上传编号的多批按到达顺序拼成一份正文。"""
    meta = _clean_meta(params.get("meta"))
    upload_code = _require_upload_code(meta.get("uploadCode") or params.get("uploadCode"))
    logs = _clean_logs(params.get("logs"))
    if not logs:
        raise ClientLogError("logs is empty", "client_log_empty")

    encoded = b"".join(json_codec.dump_bytes(record) + b"\n" for record in logs)
    if len(encoded) > MAX_BATCH_BYTES:
        raise ClientLogError(f"batch exceeds {MAX_BATCH_BYTES} bytes", "client_log_too_large")

    stamp = now or time.time()
    day = log_date(stamp)
    prefix = _prefix(day, upload_code)
    parts, has_meta = _parts(objects, day, upload_code)
    if not parts and not has_meta:
        # 新编号才做一次清理：追加批次时再扫一遍纯属浪费；清理失败不拦上报。
        try:
            prune(objects, now=stamp)
        except Exception:  # noqa: BLE001
            log.warning("client log prune failed", exc_info=True)

    if sum(size for _, size in parts) + len(encoded) > MAX_BYTES_PER_UPLOAD:
        raise ClientLogError(f"upload {upload_code} exceeds {MAX_BYTES_PER_UPLOAD} bytes", "client_log_too_large")

    if not has_meta:
        record = {
            **meta,
            "uploadCode": upload_code,
            "operator": operator,
            "receivedAt": int(stamp * 1000),
        }
        objects.put_bytes(
            prefix + "meta.json",
            (json.dumps(record, ensure_ascii=False, indent=2) + "\n").encode("utf-8"),
            "application/json",
        )

    part = f"{prefix}logs-{int(stamp * 1000):013d}-{uuid.uuid4().hex[:8]}.jsonl"
    objects.put_bytes(part, encoded, "application/x-ndjson")

    return StoredBatch(
        upload_code=upload_code,
        day=day,
        records=len(logs),
        bytes_written=len(encoded),
        path=prefix,
    )


#: 一次 list 最多扫多少个上传。管理端按时间倒序看最近的，扫全量没有意义。
MAX_LIST_SCAN = 2000


def _normalize_code_query(code: str | None) -> str | None:
    raw = (code or "").strip().upper().replace("-", "")
    return raw or None


def _read_meta(objects: ObjectStore, day: str, code: str) -> dict[str, Any]:
    try:
        meta = json_codec.loads(objects.get_bytes(_prefix(day, code) + "meta.json").decode("utf-8"))
    except (ObjectNotFound, ValueError):
        # meta 坏了不该让整条记录消失 —— 正文才是排障要的东西。
        return {}
    return meta if isinstance(meta, dict) else {}


def list_uploads(
    objects: ObjectStore,
    *,
    limit: int = 200,
    operator: str | None = None,
    code: str | None = None,
) -> list[dict[str, Any]]:
    """按接收时间倒序列出上传记录（只读 meta.json，不碰正文）。

    `code` 支持大小写与缺失连字符的输入：用户是**口述**编号给管理员的，
    要求管理员一字不差地敲回来没有道理。
    """
    wanted_operator = (operator or "").strip().lower() or None
    wanted_code = _normalize_code_query(code)

    rows: list[dict[str, Any]] = []
    scanned = 0
    # 目录名是 YYYY-MM-DD,倒序遍历即时间倒序,不用先全量读再排。
    for day in sorted((d for d in objects.list_dirs(ROOT) if _DAY_RE.match(d)), reverse=True):
        for upload_code in sorted(objects.list_dirs(f"{ROOT}{day}/"), reverse=True):
            if scanned >= MAX_LIST_SCAN or len(rows) >= limit:
                return rows
            scanned += 1
            if wanted_code and wanted_code not in upload_code.replace("-", ""):
                continue
            parts, _ = _parts(objects, day, upload_code)
            if not parts:
                # 没有正文的目录不是一条可用记录(半截写入 / 被手工删过)。
                continue
            meta = _read_meta(objects, day, upload_code)
            row = {
                **{k: v for k, v in meta.items() if k in (*_META_FIELDS, "operator", "receivedAt")},
                "uploadCode": meta.get("uploadCode") or upload_code,
                "day": day,
                "bytes": sum(size for _, size in parts),
            }
            if wanted_operator and wanted_operator not in str(row.get("operator", "")).lower():
                continue
            rows.append(row)
    return rows


def day_files(
    objects: ObjectStore,
    *,
    date: str,
    operator_ids: frozenset[str] | None = None,
    user_names: dict[str, str] | None = None,
) -> list[dict[str, Any]]:
    """这一天的客户端上报，按「日志」页的文件清单口径给出（不含正文）。

    ``operator_ids``：``None`` = 全收；集合 = 只收这些 **user_id** 的上报（空集 = 不收）。
    ``rel`` 是 ``client/<编号>/logs.jsonl``，``name`` 是规范下载名；``user_names`` 把 user_id
    换成用户名，查不到（账号已删）就退回 user_id，文件仍要能下载。
    """
    if not _DAY_RE.match(date or "") or operator_ids is not None and not operator_ids:
        return []
    names = user_names or {}
    out: list[dict[str, Any]] = []
    for code in sorted(objects.list_dirs(f"{ROOT}{date}/")):
        if not _UPLOAD_CODE_RE.match(code):
            continue
        parts, _ = _parts(objects, date, code)
        size = sum(size for _, size in parts)
        if size <= 0:
            continue
        uploader = str(_read_meta(objects, date, code).get("operator") or "")
        if operator_ids is not None and uploader not in operator_ids:
            continue
        owner = names.get(uploader) or uploader or "client"
        last = _PART_RE.match(parts[-1][0].rsplit("/", 1)[-1])
        out.append(
            {
                "rel": f"client/{code}/logs.jsonl",
                "name": log_file_name(owner, date, subsystem=f"client-{code}", ext="jsonl"),
                "group": "client",
                "owner": owner,
                "kind": "client",
                "bytes": size,
                "mtimeMs": int(last.group(1)) if last else 0,
                "_code": code,
            }
        )
    return out


def read_body(objects: ObjectStore, date: str, item: dict[str, Any]) -> bytes | None:
    """:func:`day_files` 里某一项的正文（各批拼成一份）。超 ``EXPORT_MAX_BYTES_PER_FILE`` 或读不到返回 None。"""
    if item["bytes"] > EXPORT_MAX_BYTES_PER_FILE:
        return None
    parts, _ = _parts(objects, date, item["_code"])
    try:
        return b"".join(objects.get_bytes(key) for key, _ in parts)
    except ObjectNotFound:
        return None


def read_day_file(
    objects: ObjectStore,
    *,
    date: str,
    rel: str,
    operator_ids: frozenset[str] | None = None,
    user_names: dict[str, str] | None = None,
) -> dict[str, Any] | None:
    """取 :func:`day_files` 清单里某个文件的**原始字节**（base64）。

    ``rel`` 只当查表的键：不在清单里（越界 / 猜的编号 / 超上限）返回 None。
    """
    import base64

    for item in day_files(objects, date=date, operator_ids=operator_ids, user_names=user_names):
        if item["rel"] != rel:
            continue
        data = read_body(objects, date, item)
        if data is None:
            return None
        public = {k: v for k, v in item.items() if k not in ("_code", "mtimeMs")}
        return {**public, "bytes": len(data), "b64": base64.b64encode(data).decode("ascii")}
    return None
