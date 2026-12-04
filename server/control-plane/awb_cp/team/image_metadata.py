"""Read bounded image headers for layout without decoding pixel data."""

from __future__ import annotations

IMAGE_HEADER_LIMIT = 256 * 1024
_PNG = b"\x89PNG\r\n\x1a\n"
_JPEG_FRAME_MARKERS = frozenset({0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7,
                                0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF})


def may_have_image_header(filename: str, content_type: str) -> bool:
    return content_type.lower().startswith("image/") or filename.lower().endswith((".png", ".jpg", ".jpeg", ".gif"))


def _orientation(exif: bytes) -> int:
    if len(exif) < 14 or not exif.startswith(b"Exif\x00\x00"):
        return 1
    tiff = exif[6:]
    byte_order = {b"II": "little", b"MM": "big"}.get(tiff[:2])
    if byte_order is None or int.from_bytes(tiff[2:4], byte_order) != 42:
        return 1
    offset = int.from_bytes(tiff[4:8], byte_order)
    if offset < 8 or offset + 2 > len(tiff):
        return 1
    count = int.from_bytes(tiff[offset:offset + 2], byte_order)
    for position in range(offset + 2, min(offset + 2 + 12 * count, len(tiff) - 11), 12):
        tag, kind, elements, value = (tiff[position:position + 2], tiff[position + 2:position + 4],
                                      tiff[position + 4:position + 8], tiff[position + 8:position + 10])
        if int.from_bytes(tag, byte_order) == 0x112 and int.from_bytes(kind, byte_order) == 3 \
                and int.from_bytes(elements, byte_order) == 1:
            return int.from_bytes(value, byte_order)
    return 1


def _jpeg_dimensions(data: bytes) -> tuple[int, int]:
    i = 2
    orientation = 1
    width = height = 0
    while i + 4 <= len(data) and data[i] == 0xFF:
        marker = data[i + 1]
        if marker == 0xFF:
            i += 1
            continue
        if marker in (0xDA, 0xD9):
            break
        length = int.from_bytes(data[i + 2:i + 4], "big")
        end = i + 2 + length
        if length < 2 or end > len(data):
            break
        if marker == 0xE1 and data.startswith(b"Exif\x00\x00", i + 4, end):
            orientation = _orientation(data[i + 4:end])
        elif marker in _JPEG_FRAME_MARKERS and length >= 7:
            height = int.from_bytes(data[i + 5:i + 7], "big")
            width = int.from_bytes(data[i + 7:i + 9], "big")
        i = end
    return (height, width) if 5 <= orientation <= 8 else (width, height)


def image_size(data: bytes) -> tuple[int | None, int | None]:
    data = data[:IMAGE_HEADER_LIMIT]
    if len(data) >= 33 and data.startswith(_PNG + b"\x00\x00\x00\x0dIHDR"):
        width, height = int.from_bytes(data[16:20], "big"), int.from_bytes(data[20:24], "big")
    elif len(data) >= 13 and data.startswith((b"GIF87a", b"GIF89a")):
        width, height = int.from_bytes(data[6:8], "little"), int.from_bytes(data[8:10], "little")
    elif data.startswith(b"\xff\xd8"):
        width, height = _jpeg_dimensions(data)
    else:
        return None, None
    return (width, height) if 0 < width < 2**31 and 0 < height < 2**31 else (None, None)
