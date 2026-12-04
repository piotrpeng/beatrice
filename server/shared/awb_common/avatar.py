"""头像图片的唯一校验入口：个人资料、团队员工、小队、团队空间图标、MCP 工具共用。

只校验 ``data:`` 开头的值（图片 data URL）。表情、短文字、``preset:`` 预设这类取值由各接口自己管，不经过这里。
"""

from __future__ import annotations

import base64
import binascii
import re

#: 解码后的图片字节上限（256 KiB）
AVATAR_MAX_BYTES = 256 * 1024
#: 表情 / 短文字 / ``preset:`` 预设这类非图片头像值的长度上限
AVATAR_TEXT_MAX = 64
AVATAR_DATA_URL_RE = re.compile(r"^data:image/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$")


class AvatarInvalid(ValueError):
    """不是认得的图片 data URL。"""


class AvatarTooLarge(ValueError):
    """图片 data URL 解码后超过 :data:`AVATAR_MAX_BYTES`。"""


_LINK_OR_SCRIPT_RE = re.compile(r"^(https?|javascript|data):", re.I)


def is_image_data_url(value: str) -> bool:
    return value.startswith("data:")


def check_avatar_value(value: str) -> str:
    """员工、小队这类「表情 / 文字 / 预设 / 图片」混用的头像值：图片 data URL 走统一校验；
    外链和脚本地址不收（客户端会当图片加载，进别人的 <img>）；其余原样返回。"""
    if is_image_data_url(value):
        return check_image_data_url(value)
    if _LINK_OR_SCRIPT_RE.match(value):
        raise AvatarInvalid("avatar must not be a link")
    if len(value) > AVATAR_TEXT_MAX:
        raise AvatarInvalid(f"avatar text must be {AVATAR_TEXT_MAX} characters or fewer")
    return value


def _sniff_image(raw: bytes) -> str | None:
    """按文件头魔数认图片种类，认不出返回 None。"""
    if raw.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if raw.startswith(b"\xff\xd8\xff"):
        return "jpeg"
    if raw.startswith((b"GIF87a", b"GIF89a")):
        return "gif"
    if raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "webp"
    return None


def check_image_data_url(value: str) -> str:
    """校验图片 data URL，原样返回。

    依次看：格式（只收 png/jpeg/webp/gif 的 base64 data URL）、解码后大小、base64 能否严格解码、
    解码后的文件头是不是声明的那种图片。不合格抛 :class:`AvatarInvalid` / :class:`AvatarTooLarge`。
    """
    match = AVATAR_DATA_URL_RE.match(value)
    if not match:
        raise AvatarInvalid("avatar must be a png / jpeg / webp / gif image data URL")
    if (len(value) - value.find(",") - 1) * 3 // 4 > AVATAR_MAX_BYTES:
        raise AvatarTooLarge(f"avatar exceeds {AVATAR_MAX_BYTES // 1024} KB")
    try:
        raw = base64.b64decode(match.group(2), validate=True)
    except binascii.Error as exc:
        raise AvatarInvalid("avatar is not valid base64") from exc
    if _sniff_image(raw) != match.group(1):
        raise AvatarInvalid("avatar content is not the image type it declares")
    return value
