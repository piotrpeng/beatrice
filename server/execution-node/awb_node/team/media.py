"""Publish native tool images and UTF-8 source files within the chat file boundary.

Inline image data stays in the native event. Existing Team blobs are referenced,
never uploaded again. Local files are copied only on POSIX, using directory fds.
"""
from __future__ import annotations

import json
import logging
import os
import re
import stat
import uuid
from pathlib import Path
from typing import Any

from awb_common import json_codec


log = logging.getLogger("awb.team.media")
MAX_IMAGE_BYTES = 30 * 1024 * 1024
MAX_TEXT_BYTES = 1024 * 1024
MAX_EVENT_NODES = 4096
_PATH_KEYS = ("path", "savedPath", "image_path", "imagePath", "file_path", "filePath", "output_path")
_TEXT_EXTENSIONS = set((".txt .md .mdx .rst .log .csv .tsv .json .jsonl .jsonc .yaml .yml .toml .ini .conf .cfg "
    ".xml .html .htm .svg .css .scss .less .js .jsx .mjs .cjs .ts .tsx .py .pyi .sh .bash .zsh .fish "
    ".ps1 .bat .cmd .sql .go .rs .java .kt .kts .c .h .cc .cpp .hpp .cs .rb .php .swift .vue .svelte "
    ".lua .r .dart .ex .exs .erl .hrl .hs .scala .clj .cljs .dockerfile .makefile .gitignore .gitattributes .editorconfig").split())
_TEXT_NAMES = {"dockerfile", "makefile", "cmakelists.txt", "license", "readme"}


def _text_extension(source: Path) -> str | None:
    suffix = source.suffix.lower()
    if suffix in _TEXT_EXTENSIONS:
        return suffix
    if source.name.lower() in _TEXT_EXTENSIONS or source.name.lower() in _TEXT_NAMES:
        return ".txt"
    return None


def _text(data: bytes) -> str:
    if len(data) > MAX_TEXT_BYTES:
        raise ValueError("media exceeds text limit")
    text = data.decode("utf-8-sig", errors="strict")
    if any((ord(c) < 32 and c not in "\t\n\r") or 127 <= ord(c) <= 159 for c in text):
        raise ValueError("binary content is outside text preview scope")
    return text
_IMAGE_TYPES = {"image", "imageView", "imageGeneration", "image_generation_call", "image_generation_end", "media"}
_EXT_MIME = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
             ".gif": "image/gif", ".webp": "image/webp"}


def _inline(value: Any) -> bool:
    return isinstance(value, str) and (value.startswith("data:") or value.startswith(
        ("iVBOR", "/9j/", "UklGR", "R0lGOD")))


def _candidates(event: Any) -> list[tuple[str, str | None]]:
    """Only structured outputs, not prose, tool input, URLs or encoded images."""
    result: dict[str, str | None] = {}
    pending = [(event, False, False)]
    budget = MAX_EVENT_NODES
    while pending and budget:
        value, output, inline_tool = pending.pop()
        budget -= 1
        if isinstance(value, list):
            inline_tool = inline_tool or any(
                isinstance(v, dict) and v.get("type") == "image" and (
                    isinstance(v.get("data"), str) or isinstance(v.get("source"), dict)
                    and v["source"].get("type") == "base64") for v in value[:MAX_EVENT_NODES])
            pending.extend((v, output, inline_tool) for v in reversed(value[:MAX_EVENT_NODES]))
            continue
        if not isinstance(value, dict):
            continue
        kind = value.get("type")
        if not isinstance(kind, str):
            kind = None  # 历史转录里 type 可能是列表等非字符串，按无类型处理，不能拿去做 set 成员判断
        if kind in {"tool_use", "toolUse", "function_call"}:
            continue
        output = output or kind in _IMAGE_TYPES or kind == "tool_result"
        if value.get("isError") is True or value.get("is_error") is True or value.get("ok") is False:
            continue
        # SDK Read/Edit/Write results are server-origin completion metadata, not tool input.
        if kind == "user" and isinstance(value.get("tool_use_result"), dict):
            content = value.get("message", {}).get("content", []) if isinstance(value.get("message"), dict) else []
            if isinstance(content, list) and any(isinstance(block, dict) and block.get("type") == "tool_result" and block.get("is_error") is not True
                                                 for block in content):
                pending.append((value["tool_use_result"], True, False))
        if kind == "fileChange" and event.get("method") == "item/completed" and value.get("status") == "completed":
            pending.append((value.get("changes"), True, False))
        paths = []
        inline_generation = kind in {"imageGeneration", "image_generation_call", "image_generation_end"} and _inline(value.get("result"))
        if output and not inline_generation:
            paths.extend(value.get(k) for k in _PATH_KEYS)
            if kind in {"imageGeneration", "image_generation_call", "image_generation_end"}:
                paths.append(value.get("result"))
            if isinstance(value.get("paths"), list):
                paths.extend(value["paths"][:MAX_EVENT_NODES])
        for path in paths:
            if not isinstance(path, str) or not path or len(path) > 4096 or _inline(path):
                continue
            if "\x00" in path or (re.match(r"^[A-Za-z][A-Za-z0-9+.-]*:", path) and not Path(path).is_absolute()):
                continue
            blob = value.get("blob_id")
            blob = blob if isinstance(blob, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,128}", blob) else None
            if not inline_tool or blob or _text_extension(Path(path)):
                result[path] = blob or result.get(path)
        for key, child in value.items():
            if key in {"input", "arguments", "args", "source", "data", "env", "config", "headers"}:
                continue
            child_output = (output or key in {"tool_result", "toolResult", "output", "structuredContent", "attachments"}
                            or (key == "result" and kind in {"mcpToolCall", "dynamicToolCall"}))
            if key in {"text", "output", "result"} and child_output and isinstance(child, str) and len(child) <= 128 * 1024:
                try:
                    child = json_codec.loads(child)
                except ValueError:
                    continue
            if isinstance(child, (dict, list)):
                pending.append((child, child_output, inline_tool))
    return list(result.items())


def _mime(data: bytes) -> tuple[str, str] | None:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png", ".png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg", ".jpg"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif", ".gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp", ".webp"
    return None


def _scope(op: Any, cwd: str, chat_id: str, chat_temp_dir: str) -> tuple[Path, Path, Path]:
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", chat_id):
        raise ValueError("invalid chat id")
    root, work = Path(op.personal_root), Path(cwd)
    target = root / "tmp" / "chats" / chat_id
    if not root.is_absolute() or not work.is_absolute() or Path(chat_temp_dir) != target:
        raise ValueError("invalid chat media scope")
    if any(".." in p.parts for p in (root, work, target)):
        raise ValueError("parent traversal in media scope")
    work.relative_to(root / "workspaces")
    return root, work, target


def _open_directory(path: Path) -> int:
    """Anchor at filesystem root so even ancestors of personal_root cannot link."""
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open(path.anchor, flags)
    try:
        for part in path.parts[1:]:
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


def _ownership(fd: int, uid: int, gid: int, mode: int) -> None:
    # The common chown helpers deliberately swallow failures; publishing must fail closed.
    os.fchown(fd, uid, gid)
    os.fchmod(fd, mode)
    info = os.fstat(fd)
    if (info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) != (uid, gid, mode):
        raise ValueError("chat media ownership mismatch")


def _copy(source: Path, root: Path, target: Path, uid: int, gid: int) -> tuple[str, str]:
    if os.name != "posix":
        raise ValueError("chat media copying requires POSIX no-follow support")
    parent = _open_directory(source.parent)
    try:
        fd = os.open(source.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    finally:
        os.close(parent)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError("media must be a regular, non-linked file")
        limit = MAX_TEXT_BYTES if _text_extension(source) else MAX_IMAGE_BYTES
        if info.st_uid != uid or info.st_size > limit:
            raise ValueError("media owner or size rejected")
        with os.fdopen(os.dup(fd), "rb") as stream:
            data = stream.read(limit + 1)
        if len(data) > limit:
            raise ValueError("media exceeds preview limit")
        kind = _mime(data)
        if kind is None:
            extension = _text_extension(source)
            if extension is None:
                raise ValueError("media is not an allowed image or source file")
            _text(data)
            kind = ("text/plain", extension)
    finally:
        os.close(fd)
    directory = _open_directory(root)
    name = uuid.uuid4().hex + kind[1]
    created = False
    try:
        for part in target.relative_to(root).parts:
            try:
                os.mkdir(part, 0o700, dir_fd=directory)
            except FileExistsError:
                pass
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
            os.close(directory)
            directory = child
            _ownership(directory, uid, gid, 0o700)
        out = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
        created = True
        try:
            _ownership(out, uid, gid, 0o600)
            with os.fdopen(os.dup(out), "wb") as stream:
                stream.write(data)
        finally:
            os.close(out)
    except BaseException:
        if created:
            os.unlink(name, dir_fd=directory)
        raise
    finally:
        os.close(directory)
    return str(target / name), kind[0]


def publish_media(event: dict[str, Any], *, op: Any, cwd: str, chat_id: str,
                  chat_temp_dir: str, published: set[str] | None = None) -> list[dict[str, Any]]:
    """Return separate control events; the caller sends them to its injected sink.

    ``path == ''`` with ``blob_id`` means reuse the existing Team attachment and
    do not perform a node file read. No uploader credentials or sink are retained.
    Rejected/unavailable files yield no success event and a reason-only warning.
    ``published`` is an optional caller-owned set scoped to one run; only successful
    source/blob references enter it, avoiding repeated reads on SDK item updates.
    """
    candidates = _candidates(event)
    if not candidates:
        return []
    try:
        root, work, target = _scope(op, cwd, chat_id, chat_temp_dir)
        uid, gid = int(op.unix_uid), int(op.unix_gid)
        if uid < 0 or gid < 0:
            raise ValueError("invalid operator identity")
    except (AttributeError, TypeError, ValueError):
        log.warning("team media rejected: invalid operator/chat scope")
        return []
    published_events = []
    for raw, blob in candidates:
        try:
            source = Path(raw)
            if ".." in source.parts:
                raise ValueError("parent traversal in media path")
            source = source if source.is_absolute() else work / source
            source.relative_to(work)
            key = json.dumps((chat_id, str(source), blob), ensure_ascii=True)
            if published is not None and key in published:
                continue
            if blob:
                mime = _EXT_MIME.get(source.suffix.lower())
                if not mime:
                    raise ValueError("unsupported blob image type")
                path = ""
            else:
                path, mime = _copy(source, root, target, uid, gid)
            published_event = {"type": "team_media", "source_path": raw, "path": path, "mime": mime,
                               **({"blob_id": blob} if blob else {})}
            published_events.append(published_event)
            if published is not None:
                published.add(key)
        except (OSError, ValueError) as error:
            log.warning("team media not published: %s", type(error).__name__)
    return published_events


def republish_chat_media(*, op: Any, source_cwd: str, target_cwd: str, source_chat_id: str,
                         target_chat_id: str, source_mappings: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Fork historical publications into the target chat without granting source-chat reads.

    Each result pairs the exact original mapping with its replacement control event.
    Only an existing source-chat publication can be copied; source_path is metadata,
    never the path opened here. Failure aborts instead of leaving a foreign-chat ref.
    """
    if source_chat_id == target_chat_id:
        raise ValueError("fork media requires a distinct target chat")
    root = Path(op.personal_root)
    _, _, source_temp = _scope(op, source_cwd, source_chat_id, str(root / "tmp/chats" / source_chat_id))
    _, _, target_temp = _scope(op, target_cwd, target_chat_id, str(root / "tmp/chats" / target_chat_id))
    uid, gid = int(op.unix_uid), int(op.unix_gid)
    if uid < 0 or gid < 0:
        raise ValueError("invalid operator identity")
    results = []
    for mapping in source_mappings:
        raw, published_path = mapping.get("source_path"), mapping.get("path")
        if not isinstance(raw, str) or not raw or len(raw) > 4096 or re.search(r"[\x00-\x1f\\]", raw):
            raise ValueError("invalid fork media source")
        original = Path(raw)
        if ".." in original.parts or re.match(r"^[A-Za-z][A-Za-z0-9+.-]*:", raw):
            raise ValueError("invalid fork media lookup path")
        # source_path is the original SDK lookup key, including across repeated
        # forks. Only the published path below grants a source-chat file read.
        lookup = raw
        blob = mapping.get("blob_id")
        if blob is not None:
            if not isinstance(blob, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", blob) or published_path != "":
                raise ValueError("invalid fork blob mapping")
            mime = _EXT_MIME.get(original.suffix.lower())
            if mime is None:
                raise ValueError("unsupported fork blob type")
            event = {"type": "team_media", "source_path": lookup, "path": "", "mime": mime, "blob_id": blob}
        else:
            if not isinstance(published_path, str) or not published_path or re.search(r"[\x00-\x1f\\]", published_path):
                raise ValueError("invalid fork media publication")
            source = Path(published_path)
            if not source.is_absolute() or ".." in source.parts:
                raise ValueError("invalid fork media path")
            source.relative_to(source_temp)
            copied, mime = _copy(source, root, target_temp, uid, gid)
            event = {"type": "team_media", "source_path": lookup, "path": copied, "mime": mime}
        results.append({"source": mapping, "event": event})
    return results
