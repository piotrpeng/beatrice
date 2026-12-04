"""JSON for service payloads. Callers needing canonical bytes keep their own format."""
import json
import math
from typing import Any

import orjson


# orjson parses integers outside its 64-bit range as floats. Keep exact integer
# values in user data and historical database rows.
_DIGITS = bytes(1 if 48 <= i <= 57 else 0 for i in range(256))
_LONG_INTEGER = b"\x01" * 19


def loads(data: str | bytes | bytearray) -> Any:
    if isinstance(data, str):
        try:
            raw = data.encode("utf-8")
        except UnicodeEncodeError:
            return json.loads(data)
    elif isinstance(data, (bytes, bytearray)):
        raw = data
    else:
        return json.loads(data)
    if len(raw) < 19 or _LONG_INTEGER not in raw.translate(_DIGITS):
        try:
            return orjson.loads(raw)
        except orjson.JSONDecodeError:
            pass
    # Preserve stdlib errors and supported legacy encodings / numeric literals.
    return json.loads(data)


def _has_nonfinite(value: Any) -> bool:
    pending = [value]
    while pending:
        item = pending.pop()
        kind = type(item)
        if kind is dict:
            pending.extend(item.values())
        elif kind is list or kind is tuple:
            pending.extend(item)
        elif kind is float and not math.isfinite(item):
            return True
    return False


_PASSTHROUGH = (
    orjson.OPT_PASSTHROUGH_DATACLASS | orjson.OPT_PASSTHROUGH_DATETIME | orjson.OPT_PASSTHROUGH_SUBCLASS
)


def dump_bytes(value: Any, *, allow_nan: bool = True) -> bytes:
    try:
        raw = orjson.dumps(value, option=_PASSTHROUGH)
    except orjson.JSONEncodeError:
        pass
    else:
        # orjson encodes NaN and infinities as null, which loses information.
        if b"null" not in raw or not _has_nonfinite(value):
            return raw
    return json.dumps(value, separators=(",", ":"), allow_nan=allow_nan).encode("ascii")


def dump_text(value: Any) -> str:
    return dump_bytes(value).decode("utf-8")
