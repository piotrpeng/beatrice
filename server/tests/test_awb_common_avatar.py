"""头像图片的统一校验（awb_common.avatar）：个人资料、员工、小队、团队空间图标、MCP 工具共用这一份规则。"""

from __future__ import annotations

import base64

import pytest

from awb_common.avatar import (
    AVATAR_MAX_BYTES,
    AvatarInvalid,
    AvatarTooLarge,
    check_avatar_value,
    check_image_data_url,
    is_image_data_url,
)

PNG_URL = "data:image/png;base64," + base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"x" * 32).decode()
#: 1x1 透明 PNG 的真实文件，用来测能真解码的合法图片
REAL_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="


def _png_data_url_of_chars(chars: int) -> str:
    """真 PNG 文件头开头、后面补 A 的 data URL，base64 段正好 chars 个字符（chars 须为 4 的倍数，解码无填充）。"""
    return "data:image/png;base64," + "iVBORw0KGgoA" + "A" * (chars - 12)


#: 不带填充的 base64 段，解码后的字节数 = 字符数 * 3 / 4；这是不超过上限的最大字符数
_CHARS_AT_LIMIT = AVATAR_MAX_BYTES * 4 // 3 // 4 * 4


def test_valid_image_data_url_is_returned_unchanged() -> None:
    assert check_image_data_url(PNG_URL) == PNG_URL
    assert check_image_data_url("data:image/png;base64," + REAL_PNG_B64) == "data:image/png;base64," + REAL_PNG_B64
    webp = "data:image/webp;base64," + base64.b64encode(b"RIFF\x00\x00\x00\x00WEBPVP8 ").decode()
    assert check_image_data_url(webp) == webp


@pytest.mark.parametrize("bad", [
    "data:image/svg+xml;base64,PHN2Zz4=",   # 矢量图可以带脚本，不收
    "data:text/html;base64,PGI+",
    "data:image/png;base64,not base64!",
    "data:image/png,plain",                  # 没有 base64 标记
])
def test_non_image_or_malformed_data_url_is_invalid(bad: str) -> None:
    with pytest.raises(AvatarInvalid):
        check_image_data_url(bad)


@pytest.mark.parametrize("payload", [
    "iVBORw0KGgo",                  # 长度 11，不是 4 的倍数
    "iVBORw0KGgoAB",                # 长度 13，除以 4 余 1
    REAL_PNG_B64[:-1],              # 真图少一个 '='
])
def test_base64_that_does_not_decode_strictly_is_invalid(payload: str) -> None:
    with pytest.raises(AvatarInvalid):
        check_image_data_url("data:image/png;base64," + payload)


def test_valid_base64_that_is_not_an_image_is_invalid() -> None:
    with pytest.raises(AvatarInvalid):
        check_image_data_url("data:image/png;base64," + base64.b64encode(b"hello world").decode())


def test_declared_mime_must_match_the_file_header() -> None:
    with pytest.raises(AvatarInvalid):
        check_image_data_url("data:image/jpeg;base64," + REAL_PNG_B64)
    with pytest.raises(AvatarInvalid):
        check_image_data_url("data:image/webp;base64," + base64.b64encode(b"RIFF\x00\x00\x00\x00WAVEfmt ").decode())


def test_size_limit_is_on_decoded_bytes() -> None:
    check_image_data_url(_png_data_url_of_chars(_CHARS_AT_LIMIT))
    with pytest.raises(AvatarTooLarge):
        check_image_data_url(_png_data_url_of_chars(_CHARS_AT_LIMIT + 4))


def test_is_image_data_url_only_looks_at_the_prefix() -> None:
    assert is_image_data_url("data:anything")
    assert not is_image_data_url("🚀")
    assert not is_image_data_url("preset:steins-gate/08-moeka")


@pytest.mark.parametrize("value", ["🚀", "AB", "preset:steins-gate/08-moeka", "", PNG_URL])
def test_mixed_avatar_values_pass_through_when_harmless(value: str) -> None:
    """员工、小队的头像可以是表情、文字、预设，图片 data URL 也照常收。"""
    assert check_avatar_value(value) == value


@pytest.mark.parametrize("value", ["https://evil.example/a.png", "http://x", "javascript:alert(1)", "data:text/html;base64,PGI+"])
def test_links_and_scripts_are_refused_in_mixed_values(value: str) -> None:
    with pytest.raises(AvatarInvalid):
        check_avatar_value(value)
