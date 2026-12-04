"""Native media extraction contracts; POSIX ownership is exercised only on POSIX."""
from __future__ import annotations

import copy
import json
import os
import stat
from pathlib import Path
from types import SimpleNamespace

import pytest

from awb_node.team import media

PNG = b"\x89PNG\r\n\x1a\n" + b"test-image"


def context(tmp_path):
    root = tmp_path / "op"
    cwd = root / "workspaces" / "work"
    cwd.mkdir(parents=True)
    op = SimpleNamespace(personal_root=str(root), unix_uid=os.getuid() if os.name == "posix" else 30003,
                         unix_gid=os.getgid() if os.name == "posix" else 30003)
    return dict(op=op, cwd=str(cwd), chat_id="chat-1", chat_temp_dir=str(root / "tmp/chats/chat-1"))


def claude_result(payload):
    return {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "tool-1",
        "content": [{"type": "text", "text": json.dumps(payload)},
                    {"type": "image", "data": "iVBOR-original", "mimeType": "image/png"}]}]}}


def test_existing_kwork_blob_reused_without_copy_or_upload(tmp_path, monkeypatch):
    ctx = context(tmp_path)
    path = str(Path(ctx["cwd"]) / "generated-images/picture.png")
    event = claude_result({"ok": True, "paths": [path], "attachments": [{"path": path, "blob_id": "blob-123"}]})
    original = copy.deepcopy(event)
    monkeypatch.setattr(media, "_copy", lambda *a: pytest.fail("existing attachment must not be copied"))
    assert media.publish_media(event, **ctx) == [
        {"type": "team_media", "source_path": path, "path": "", "mime": "image/png", "blob_id": "blob-123"}]
    assert event == original
    assert not Path(ctx["chat_temp_dir"]).exists()


@pytest.mark.parametrize("result", ["data:image/png;base64,iVBOR", "iVBORw0KGgo=", "/9j/aaaa", "https://example.com/picture.png"])
def test_native_inline_or_remote_image_is_preserved_without_disk(tmp_path, monkeypatch, result):
    ctx = context(tmp_path)
    event = {"method": "item/completed", "params": {"item": {"type": "imageGeneration", "result": result}}}
    original = copy.deepcopy(event)
    monkeypatch.setattr(media, "_copy", lambda *a: pytest.fail("inline/URL must not be copied"))
    assert media.publish_media(event, **ctx) == []
    assert event == original
    assert not Path(ctx["chat_temp_dir"]).exists()


def test_inline_tool_or_generation_with_saved_path_does_not_copy(tmp_path, monkeypatch):
    ctx = context(tmp_path)
    monkeypatch.setattr(media, "_copy", lambda *a: pytest.fail("SDK already carries image bytes"))
    events = [claude_result({"ok": True, "paths": ["draw.png"]}),
              {"type": "imageGeneration", "savedPath": "draw.png", "result": "iVBORw0KGgo="}]
    for event in events:
        original = copy.deepcopy(event)
        assert media.publish_media(event, **ctx) == []
        assert event == original


@pytest.mark.parametrize("field", ["savedPath", "result"])
def test_codex_generation_path_and_original_event(tmp_path, monkeypatch, field):
    ctx = context(tmp_path)
    event = {"method": "item/completed", "params": {"item": {"type": "imageGeneration", field: "draw.png"}}}
    original = copy.deepcopy(event)
    seen = []
    def fake_copy(source, root, target, uid, gid):
        seen.append((source, root, target, uid, gid))
        return str(target / "safe.png"), "image/png"
    monkeypatch.setattr(media, "_copy", fake_copy)
    result = media.publish_media(event, **ctx)
    assert result[0]["source_path"] == "draw.png"
    assert result[0]["path"] == str(Path(ctx["chat_temp_dir"]) / "safe.png")
    assert seen[0][0] == Path(ctx["cwd"]) / "draw.png"
    assert event == original


def test_per_run_dedupe_only_records_successful_publications(tmp_path, monkeypatch):
    ctx = context(tmp_path)
    calls = []
    def copy_once(*args):
        calls.append(args)
        if len(calls) == 1:
            raise FileNotFoundError("file not saved yet")
        return str(Path(ctx["chat_temp_dir"]) / "safe.png"), "image/png"
    monkeypatch.setattr(media, "_copy", copy_once)
    event = {"type": "imageGeneration", "savedPath": "draw.png"}
    published = set()
    assert media.publish_media(event, **ctx, published=published) == []
    assert not published
    assert len(media.publish_media(event, **ctx, published=published)) == 1
    assert media.publish_media(event, **ctx, published=published) == []
    assert len(calls) == 2
    assert len(media.publish_media(event, **ctx, published=set())) == 1


def test_tool_images_and_json_paths_are_deduplicated(tmp_path, monkeypatch):
    ctx = context(tmp_path)
    event = claude_result({"ok": True, "paths": ["draw.png", "draw.png"]})
    event["message"]["content"][0]["content"].pop()  # path-only tool output, no SDK inline image
    monkeypatch.setattr(media, "_copy", lambda *a: (str(Path(ctx["chat_temp_dir"]) / "safe.png"), "image/png"))
    assert len(media.publish_media(event, **ctx)) == 1
    codex = {"method": "item/completed", "params": {"item": {"type": "mcpToolCall", "result": {
        "content": [{"type": "image", "path": "draw.png"}]}}}}
    assert media.publish_media(codex, **ctx)[0]["source_path"] == "draw.png"


@pytest.mark.parametrize("event", [
    {"type": "assistant", "content": [{"type": "text", "text": '{"paths":["draw.png"]}'}]},
    {"type": "tool_use", "input": {"path": "draw.png"}},
    {"type": "tool_result", "isError": True, "path": "draw.png"},
    {"type": "imageGeneration", "savedPath": "../secret.png"},
    {"type": "imageGeneration", "savedPath": "/other/operator/image.png"},
    {"type": "imageGeneration", "savedPath": "file:///etc/secret.png"},
])
def test_untrusted_paths_prose_and_inputs_do_not_publish(tmp_path, monkeypatch, event):
    ctx = context(tmp_path)
    monkeypatch.setattr(media, "_copy", lambda *a: pytest.fail("unsafe input reached copy"))
    assert media.publish_media(event, **ctx) == []


@pytest.mark.parametrize("field,value", [("chat_id", "../other"), ("chat_temp_dir", "/tmp/shared"), ("cwd", "/other/operator/workspaces/w")])
def test_scope_cannot_expand_to_workspace_or_other_chat(tmp_path, field, value):
    ctx = context(tmp_path)
    ctx[field] = value
    assert media.publish_media({"type": "image", "path": "draw.png"}, **ctx) == []


@pytest.mark.parametrize("data,expected", [(PNG, ("image/png", ".png")), (b"\xff\xd8\xffxx", ("image/jpeg", ".jpg")),
    (b"GIF89axx", ("image/gif", ".gif")), (b"RIFFxxxxWEBPxx", ("image/webp", ".webp")),
    (b"<svg><script/></svg>", None), (b"not-image", None)])
def test_mime_is_sniffed_from_allowed_image_signatures(data, expected):
    assert media._mime(data) == expected


@pytest.mark.skipif(os.name == "posix", reason="Windows-specific fail-closed contract")
def test_windows_does_not_claim_file_copy_success(tmp_path):
    ctx = context(tmp_path)
    (Path(ctx["cwd"]) / "draw.png").write_bytes(PNG)
    assert media.publish_media({"type": "image", "path": "draw.png"}, **ctx) == []
    assert not Path(ctx["chat_temp_dir"]).exists()


@pytest.mark.skipif(os.name != "posix", reason="L2: real POSIX dir_fd, no-follow and ownership required")
def test_posix_copy_has_operator_ownership_and_private_modes(tmp_path):
    ctx = context(tmp_path)
    source = Path(ctx["cwd"]) / "draw.png"
    source.write_bytes(PNG)
    result = media.publish_media({"type": "image", "path": "draw.png"}, **ctx)
    assert len(result) == 1
    copied = Path(result[0]["path"])
    assert copied.read_bytes() == PNG and source.read_bytes() == PNG
    info = copied.stat()
    assert (info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) == (ctx["op"].unix_uid, ctx["op"].unix_gid, 0o600)
    for directory in (copied.parent, copied.parent.parent, copied.parent.parent.parent):
        assert stat.S_IMODE(directory.stat().st_mode) == 0o700


@pytest.mark.skipif(os.name != "posix", reason="L2: real POSIX filesystem restrictions required")
@pytest.mark.parametrize("case", ["leaf_link", "ancestor_link", "target_link", "hardlink", "directory", "fifo", "oversize", "not_image"])
def test_posix_rejects_links_special_files_and_invalid_images(tmp_path, case):
    ctx = context(tmp_path)
    cwd = Path(ctx["cwd"])
    source = cwd / "draw.png"
    if case == "leaf_link":
        real = cwd / "real.png"
        real.write_bytes(PNG)
        source.symlink_to(real)
    elif case == "ancestor_link":
        real = cwd / "real"
        real.mkdir()
        (real / "draw.png").write_bytes(PNG)
        (cwd / "linked").symlink_to(real, target_is_directory=True)
        source = cwd / "linked/draw.png"
    elif case == "directory":
        source.mkdir()
    elif case == "fifo":
        os.mkfifo(source)
    elif case == "hardlink":
        source.write_bytes(PNG)
        os.link(source, cwd / "other.png")
    elif case == "oversize":
        with source.open("wb") as stream:
            stream.truncate(media.MAX_IMAGE_BYTES + 1)
    elif case == "not_image":
        source.write_bytes(b"<svg>secret</svg>")
    else:
        source.write_bytes(PNG)
        outside = tmp_path / "outside"
        outside.mkdir()
        (Path(ctx["op"].personal_root) / "tmp").symlink_to(outside, target_is_directory=True)
    assert media.publish_media({"type": "image", "path": str(source)}, **ctx) == []
    assert not list(tmp_path.rglob("*.webp"))


@pytest.mark.parametrize("name,data", [
    ("code.ts", "const 中文 = 1;\r\n".encode()), ("page.html", b'<script>alert(1)</script>'),
    ("drawing.svg", b'<svg onload="attack()"/>'), ("empty.txt", b""),
    ("bom.py", b"\xef\xbb\xbfprint('ok')\n"), ("Dockerfile", b"FROM scratch\n"),
])
def test_source_type_and_utf8_validation(name, data):
    assert media._text_extension(Path(name))
    assert isinstance(media._text(data), str)


@pytest.mark.parametrize("data", [b"a\x00b", b"a\x1bb", b"\xc3\x28", b"\xff\xfeA\x00",
    "a\u0085b".encode(), b"x" * (media.MAX_TEXT_BYTES + 1)],
    ids=["nul", "escape", "invalid-utf8", "utf16", "c1-control", "oversize"])
def test_source_rejects_binary_invalid_encoding_and_oversize(data):
    with pytest.raises(ValueError):
        media._text(data)


@pytest.mark.parametrize("kind", ["claude-read", "claude-write", "codex-patch", "tool-output"])
def test_native_source_output_paths_publish_without_accepting_tool_input(tmp_path, monkeypatch, kind):
    ctx = context(tmp_path)
    if kind.startswith("claude"):
        result = {"file": {"filePath": "code.ts"}} if kind == "claude-read" else {"filePath": "code.ts"}
        event = {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "t"}]},
                 "tool_use_result": result}
    elif kind == "codex-patch":
        event = {"method": "item/completed", "params": {"item": {"type": "fileChange", "status": "completed",
                 "changes": [{"path": "code.ts", "kind": {"type": "update"}}]}}}
    else:
        event = claude_result({"paths": ["code.ts"]})  # Inline image must not suppress a separate text file.
    original = copy.deepcopy(event)
    monkeypatch.setattr(media, "_copy", lambda *a: (str(Path(ctx["chat_temp_dir"]) / "safe.ts"), "text/plain"))
    published = media.publish_media(event, **ctx)
    assert published == [{"type": "team_media", "source_path": "code.ts",
                          "path": str(Path(ctx["chat_temp_dir"]) / "safe.ts"), "mime": "text/plain"}]
    assert event == original
    for unsafe in [
        {"type": "tool_use", "name": "Read", "input": {"file_path": "code.ts"}},
        {"type": "user", "tool_use_result": {"filePath": "code.ts"},
         "message": {"content": [{"type": "tool_result", "is_error": True}]}},
        {"method": "item/started", "params": {"item": {"type": "fileChange", "status": "inProgress",
         "changes": [{"path": "code.ts"}]}}},
    ]:
        assert media.publish_media(unsafe, **ctx) == []


@pytest.mark.skipif(os.name != "posix", reason="L2: real POSIX dir_fd, no-follow and ownership required")
def test_source_publication_short_reference_download_and_fork_are_chat_scoped(tmp_path):
    from awb_node.team.chat_files import chat_files_root, open_chat_file
    ctx = context(tmp_path)
    source = Path(ctx["cwd"]) / "report.ts"
    data = "export const 中文 = '<script/>';\n".encode()
    source.write_bytes(data)
    publication = media.publish_media({"type": "tool_result", "path": "report.ts"}, **ctx)[0]
    root = chat_files_root(ctx["op"], {"scope": "chat_files", "chat_id": ctx["chat_id"], "root": ctx["chat_temp_dir"]})
    short_path = Path(publication["path"]).relative_to(root).as_posix()
    assert len(short_path) < 128 and short_path.endswith(".ts") and publication["mime"] == "text/plain"
    stream, size, name = open_chat_file(root, short_path, owner_uid=ctx["op"].unix_uid)
    with stream:
        assert stream.read() == data and size == len(data) and name == short_path
    assert stat.S_IMODE(Path(publication["path"]).stat().st_mode) == 0o600
    target_cwd = Path(ctx["cwd"]).parent / "fork"
    target_cwd.mkdir()
    copied = media.republish_chat_media(op=ctx["op"], source_cwd=ctx["cwd"], target_cwd=str(target_cwd),
        source_chat_id=ctx["chat_id"], target_chat_id="fork-chat", source_mappings=[publication])[0]
    assert copied["source"] == publication
    target_root = Path(ctx["op"].personal_root) / "tmp/chats/fork-chat"
    target = copied["event"]
    assert target["source_path"] == "report.ts" and target["path"] != publication["path"]
    stream, _, _ = open_chat_file(target_root, target["path"], owner_uid=ctx["op"].unix_uid)
    with stream:
        assert stream.read() == data
    with pytest.raises(ValueError):
        open_chat_file(target_root, publication["path"], owner_uid=ctx["op"].unix_uid)


@pytest.mark.parametrize("case", ["other-chat", "workspace-path", "lookup-url", "target-outside", "same-chat", "traversal", "backslash"])
def test_fork_republishing_rejects_foreign_chat_or_workspace(tmp_path, monkeypatch, case):
    from pathlib import PurePosixPath
    monkeypatch.setattr(media, "Path", PurePosixPath)
    op = SimpleNamespace(personal_root="/operators/employee", unix_uid=30003, unix_gid=30003)
    source = {"source_path": "/operators/employee/workspaces/work/code.ts",
              "path": "/operators/employee/tmp/chats/chat-1/safe.ts", "mime": "text/plain"}
    args = dict(op=op, source_cwd="/operators/employee/workspaces/work", target_cwd="/operators/employee/workspaces/fork",
                source_chat_id="chat-1", target_chat_id="fork-chat", source_mappings=[source])
    if case == "other-chat": source["path"] = "/operators/employee/tmp/chats/foreign/safe.ts"
    if case == "workspace-path": source["path"] = "/operators/employee/workspaces/work/safe.ts"
    if case == "lookup-url": source["source_path"] = "file:///other/secret.ts"
    if case == "target-outside": args["target_cwd"] = "/foreign/workspaces/w"
    if case == "same-chat": args["target_chat_id"] = "chat-1"
    if case == "traversal": source["path"] = "/operators/employee/tmp/chats/chat-1/../foreign/safe.ts"
    if case == "backslash": source["path"] = "/operators/employee/tmp/chats/chat-1/a\\b.ts"
    monkeypatch.setattr(media, "_copy", lambda *a: pytest.fail("invalid fork mapping reached copy"))
    with pytest.raises(ValueError):
        media.republish_chat_media(**args)


@pytest.mark.skipif(os.name != "posix", reason="L2: real POSIX dir_fd, no-follow and ownership required")
def test_fork_preserves_tmp_source_lookup_but_downloads_only_target_chat_copy(tmp_path):
    from awb_node.team.chat_files import chat_files_root, open_chat_file
    ctx = context(tmp_path)
    source_root = Path(ctx["chat_temp_dir"])
    source_root.mkdir(parents=True)
    lookup = source_root / "original.png"
    published = source_root / "published.png"
    lookup.write_bytes(b"not the approved snapshot")
    published.write_bytes(PNG)
    mapping = {"type": "team_media", "source_path": str(lookup), "path": str(published), "mime": "image/png"}
    original = copy.deepcopy(mapping)
    target_cwd = Path(ctx["cwd"]).parent / "fork"
    target_cwd.mkdir()
    result = media.republish_chat_media(op=ctx["op"], source_cwd=ctx["cwd"], target_cwd=str(target_cwd),
        source_chat_id=ctx["chat_id"], target_chat_id="fork-chat", source_mappings=[mapping])[0]
    assert result["source"] == original and mapping == original
    event = result["event"]
    assert event["source_path"] == str(lookup)
    target_root = Path(ctx["op"].personal_root) / "tmp/chats/fork-chat"
    claims = {"scope": "chat_files", "chat_id": "fork-chat", "root": str(target_root)}
    authorized_root = chat_files_root(ctx["op"], claims)
    short_path = Path(event["path"]).relative_to(authorized_root).as_posix()
    stream, size, _ = open_chat_file(authorized_root, short_path, owner_uid=ctx["op"].unix_uid)
    with stream:
        assert stream.read() == PNG and size == len(PNG)
    for foreign_path in (str(lookup), str(published)):
        with pytest.raises(ValueError):
            open_chat_file(authorized_root, foreign_path, owner_uid=ctx["op"].unix_uid)
    with pytest.raises(ValueError):
        chat_files_root(ctx["op"], {**claims, "root": str(source_root)})
    # A second fork still resolves the untouched native lookup from the first chat.
    second_cwd = Path(ctx["cwd"]).parent / "second-fork"
    second_cwd.mkdir()
    second = media.republish_chat_media(op=ctx["op"], source_cwd=str(target_cwd), target_cwd=str(second_cwd),
        source_chat_id="fork-chat", target_chat_id="second-chat", source_mappings=[event])[0]["event"]
    assert second["source_path"] == str(lookup)
    second_root = Path(ctx["op"].personal_root) / "tmp/chats/second-chat"
    stream, _, _ = open_chat_file(second_root, second["path"], owner_uid=ctx["op"].unix_uid)
    with stream:
        assert stream.read() == PNG
    for prior_path in (str(lookup), str(published), event["path"]):
        with pytest.raises(ValueError):
            open_chat_file(second_root, prior_path, owner_uid=ctx["op"].unix_uid)


@pytest.mark.parametrize("source_path", ["/operators/employee/workspaces/work/src/code.ts", "/operators/employee/tmp/chats/chat-1/original.ts", "/operators/employee/tmp/chats/ancestor-chat/original.ts"])
def test_fork_republishes_snapshot_not_mutated_lookup_and_preserves_original_source(tmp_path, monkeypatch, source_path):
    from pathlib import PurePosixPath
    # Node paths are POSIX wire paths, independently of this test's Windows host.
    monkeypatch.setattr(media, "Path", PurePosixPath)
    op = SimpleNamespace(personal_root="/operators/employee", unix_uid=30003, unix_gid=30003)
    ctx = dict(op=op, cwd="/operators/employee/workspaces/work", chat_id="chat-1",
               chat_temp_dir="/operators/employee/tmp/chats/chat-1")
    target_cwd = PurePosixPath("/operators/employee/workspaces/fork")
    old = {"type": "team_media", "source_path": source_path,
           "path": str(PurePosixPath(ctx["chat_temp_dir"]) / "safe.ts"), "mime": "text/plain"}
    opened = []
    def copy_snapshot(source, root, target, uid, gid):
        opened.append(source)
        return str(target / "new.ts"), "text/plain"
    monkeypatch.setattr(media, "_copy", copy_snapshot)
    result = media.republish_chat_media(op=ctx["op"], source_cwd=ctx["cwd"], target_cwd=str(target_cwd),
        source_chat_id=ctx["chat_id"], target_chat_id="fork-chat", source_mappings=[old])
    assert opened == [PurePosixPath(old["path"])]
    assert result[0]["source"] == old
    assert result[0]["event"]["source_path"] == old["source_path"]
    assert result[0]["event"]["path"] == "/operators/employee/tmp/chats/fork-chat/new.ts"
    blob = {"source_path": "draw.png", "path": "", "mime": "image/png", "blob_id": "blob-123"}
    result = media.republish_chat_media(op=ctx["op"], source_cwd=ctx["cwd"], target_cwd=str(target_cwd),
        source_chat_id=ctx["chat_id"], target_chat_id="fork-chat", source_mappings=[blob])
    assert result[0]["event"] == {"type": "team_media", **blob}
    assert len(opened) == 1


def test_non_string_type_field_does_not_crash_media_scan(tmp_path):
    """历史转录里 ``type`` 可能是列表：媒体扫描当普通值跳过，不能因为 set 成员判断抛 unhashable。"""
    ctx = context(tmp_path)
    assert media.publish_media({"type": ["text", "image"], "path": "draw.png"}, **ctx) == []
    assert media.publish_media({"type": {"x": 1}, "item": {"type": ["tool_use"]}}, **ctx) == []
