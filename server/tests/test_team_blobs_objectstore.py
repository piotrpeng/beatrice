"""Team 附件内容存对象存储：上传、两条下载、删空间清对象、对象丢失返回 404。"""

from __future__ import annotations

import asyncio
import hashlib
from io import BytesIO
from urllib.parse import quote

from PIL import Image

from awb_cp.team import image_thumbnails, models as tm
from team_harness import TeamHarness


def _space(h: TeamHarness, owner: dict) -> str:
    with h.ctx.session() as session:
        session.add(tm.TeamSpace(id="tsp_1", name="S", slug="s", issue_prefix="S", settings_json={},
                                 created_by=owner["id"], created_at="t", updated_at="t"))
        session.add(tm.TeamMember(space_id="tsp_1", user_id=owner["id"], role="owner", created_at="t"))
    return "tsp_1"


def test_blob_content_lives_in_object_store(object_store) -> None:
    h = TeamHarness()
    alice = h.add_user("alice")
    space = _space(h, alice)
    name = "报告 1.txt"
    r = h.client.post(f"/team/v1/spaces/{space}/blobs", content="你好".encode(),
                      headers={**alice["headers"], "X-Filename": quote(name), "Content-Type": "text/plain"})
    blob = r.json()["result"]
    key = f"team-blobs/{blob['id']}"
    assert object_store.objects[key][0] == "你好".encode()

    got = h.client.get(f"/team/v1/blobs/{blob['id']}", headers=alice["headers"])
    assert got.content == "你好".encode()
    assert got.headers["content-length"] == str(len("你好".encode()))
    assert got.headers["content-disposition"] == f"attachment; filename*=utf-8''{quote(name)}"
    assert got.headers["content-type"].startswith("text/plain")

    node = h.client.get(f"/team/node/v1/blobs/{blob['id']}", headers=h.default_node["headers"])
    assert node.content == "你好".encode()

    ascii_blob = h.client.post(f"/team/v1/spaces/{space}/blobs", content=b"x",
                               headers={**alice["headers"], "X-Filename": "a.txt"}).json()["result"]
    ascii_got = h.client.get(f"/team/v1/blobs/{ascii_blob['id']}", headers=alice["headers"])
    assert ascii_got.headers["content-disposition"] == 'attachment; filename="a.txt"'

    object_store.delete(key)
    for url, headers in ((f"/team/v1/blobs/{blob['id']}", alice["headers"]),
                         (f"/team/node/v1/blobs/{blob['id']}", h.default_node["headers"])):
        missing = h.client.get(url, headers=headers)
        assert missing.status_code == 404
        assert "team_blob_not_found" in missing.text


def test_delete_space_removes_blob_objects(object_store) -> None:
    h = TeamHarness()
    alice = h.add_user("alice")
    space = _space(h, alice)
    blob = h.client.post(f"/team/v1/spaces/{space}/blobs", content=b"zip",
                         headers={**alice["headers"], "X-Filename": "p.zip"}).json()["result"]
    assert f"team-blobs/{blob['id']}" in object_store.objects
    assert h.client.delete(f"/team/v1/spaces/{space}", headers=alice["headers"]).status_code == 200
    assert f"team-blobs/{blob['id']}" not in object_store.objects


def test_deliverable_thumbnail_reuses_storage_and_blob_permissions(object_store, monkeypatch) -> None:
    h = TeamHarness()
    alice, bob = h.add_user("alice"), h.add_user("bob")
    space = _space(h, alice)
    # 项目成员也得是空间成员。
    assert h.client.post(f"/team/v1/spaces/{space}/members", headers=alice["headers"], json={
        "user_id": bob["id"], "role": "member",
    }).status_code == 200
    project = h.client.post(f"/team/v1/spaces/{space}/projects", headers=alice["headers"], json={
        "title": "Screenshots", "visibility": "private", "member_ids": [bob["id"]],
    })
    assert project.status_code == 200, project.text
    project_id = project.json()["result"]["id"]
    issue = h.client.post(f"/team/v1/spaces/{space}/issues", headers=alice["headers"], json={
        "title": "Report", "project_id": project_id,
    }).json()["result"]

    source = BytesIO()
    with Image.new("RGB", (2500, 1600), "navy") as image:
        exif = image.getexif()
        exif[0x112] = 6
        image.save(source, "JPEG", exif=exif)
    original = source.getvalue()
    uploaded = h.client.post(f"/team/v1/spaces/{space}/blobs", content=original,
                             headers={**alice["headers"], "X-Filename": "report.jpg", "Content-Type": "image/jpeg"})
    assert uploaded.status_code == 200, uploaded.text
    blob_id = uploaded.json()["result"]["id"]
    comment = h.client.post(f"/team/v1/issues/{issue['id']}/comments", headers=alice["headers"], json={
        "content": "Screenshot", "attachment_ids": [blob_id],
    })
    assert comment.status_code == 200, comment.text
    files = h.client.get(f"/team/v1/issues/{issue['id']}/deliverables", headers=bob["headers"]).json()["result"]["files"]
    assert files[0]["has_thumbnail"] is True

    opened = []
    read = object_store.iter_bytes

    def record(key, *args, **kwargs):
        opened.append(key)
        return read(key, *args, **kwargs)

    monkeypatch.setattr(object_store, "iter_bytes", record)
    url = f"/team/v1/blobs/{blob_id}"
    thumbnail = h.client.get(f"{url}/thumbnail", headers=bob["headers"])
    assert thumbnail.status_code == 200, thumbnail.text
    assert thumbnail.headers["Content-Type"] == "image/webp"
    assert len(thumbnail.content) < len(original)
    with Image.open(BytesIO(thumbnail.content)) as preview:
        assert preview.size == (480, 750)
    assert h.client.get(f"{url}/thumbnail", headers=alice["headers"]).content == thumbnail.content
    assert opened.count(f"team-blobs/{blob_id}") == 1
    assert h.client.get(url, headers=alice["headers"]).content == original

    removed = h.client.delete(f"/team/v1/projects/{project_id}/members/{bob['id']}", headers=alice["headers"])
    assert removed.status_code == 200, removed.text
    assert h.client.get(f"{url}/thumbnail", headers=bob["headers"]).status_code == 404
    assert h.client.delete(f"/team/v1/spaces/{space}", headers=alice["headers"]).status_code == 200
    assert image_thumbnails.thumbnail_key(blob_id) not in object_store.objects


def test_disconnected_upload_returns_cancellation_and_keeps_existing_blob(object_store) -> None:
    h = TeamHarness()
    owner = h.add_user("owner")
    space = _space(h, owner)
    path = f"/team/v1/spaces/{space}/blobs"
    headers = {**owner["headers"], "X-Filename": "existing.txt"}
    uploaded = h.client.post(path, content=b"existing", headers=headers).json()["result"]

    async def request():
        chunks = iter([
            {"type": "http.request", "body": b"partial", "more_body": True},
            {"type": "http.disconnect"},
        ])
        messages = []

        async def receive():
            return next(chunks, {"type": "http.disconnect"})

        async def send(message):
            messages.append(message)

        await h.app({
            "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1",
            "method": "POST", "scheme": "http", "path": path, "root_path": "", "query_string": b"",
            "headers": [(key.lower().encode(), value.encode()) for key, value in headers.items()],
        }, receive, send)
        return messages

    responses = asyncio.run(request())
    assert responses[0]["status"] == 499
    assert b"team_upload_cancelled" in responses[1]["body"]
    assert list(object_store.objects) == [f"team-blobs/{uploaded['id']}"]
    assert h.client.get(f"/team/v1/blobs/{uploaded['id']}", headers=headers).content == b"existing"


def test_download_cancellation_before_and_after_headers() -> None:
    from awb_cp.team.blobs import FileDownload

    async def check(before_headers: bool) -> list[int]:
        statuses = []

        async def receive():
            return {"type": "http.disconnect"} if before_headers else {"type": "http.request", "body": b""}

        async def send(message):
            if message["type"] == "http.response.start":
                statuses.append(message["status"])
            elif not before_headers:
                raise BrokenPipeError()

        scope = {"type": "http", "asgi": {"version": "3.0", "spec_version": "2.4"}}
        await FileDownload(iter([b"attachment bytes"]))(scope, receive, send)
        return statuses

    assert asyncio.run(check(True)) == [499]
    assert asyncio.run(check(False)) == [200]


def test_image_upload_records_dimensions_with_a_bounded_stream_prefix(object_store, monkeypatch) -> None:
    from awb_cp.team import blobs
    from awb_cp.team.image_metadata import IMAGE_HEADER_LIMIT, image_size

    h = TeamHarness()
    alice = h.add_user("alice")
    space = _space(h, alice)
    png_header = bytes.fromhex("89504e470d0a1a0a0000000d494844520000028000000140080200000000000000")
    image = png_header + b"x" * (IMAGE_HEADER_LIMIT + 1)
    captured_lengths = []

    def measure(prefix: bytes) -> tuple[int | None, int | None]:
        captured_lengths.append(len(prefix))
        return image_size(prefix)

    monkeypatch.setattr(blobs, "image_size", measure)
    url = f"/team/v1/spaces/{space}/blobs"
    headers = {**alice["headers"], "X-Filename": "wide.png", "Content-Type": "application/octet-stream"}
    response = h.client.post(url, content=image, headers=headers)
    assert response.status_code == 200, response.text
    result = response.json()["result"]
    assert (result["image_width"], result["image_height"]) == (640, 320)
    assert captured_lengths == [IMAGE_HEADER_LIMIT]
    assert (result["size_bytes"], result["sha256"]) == (len(image), hashlib.sha256(image).hexdigest())
    assert object_store.objects[f"team-blobs/{result['id']}"][0] == image

    malformed = h.client.post(url, content=png_header[:24], headers=headers).json()["result"]
    assert (malformed["image_width"], malformed["image_height"]) == (None, None)


def test_jpeg_metadata_respects_browser_orientation() -> None:
    from awb_cp.team.image_metadata import image_size

    exif = bytes.fromhex("ffe1001e45786966000049492a00080000000100120103000100000006000000")
    frame = bytes.fromhex("ffc0000b080140028001011100")
    jpeg = b"\xff\xd8" + exif + frame + b"\xff\xda"
    assert image_size(jpeg) == (320, 640)


def test_upload_checks_membership_and_declared_size_before_reading_and_truncates_content_type(
        object_store, monkeypatch) -> None:
    from awb_cp.team import blobs

    h = TeamHarness()
    alice, bob = h.add_user("alice"), h.add_user("bob")
    space = _space(h, alice)
    url = f"/team/v1/spaces/{space}/blobs"
    assert h.client.post(url, content=b"x", headers=bob["headers"]).status_code == 404
    monkeypatch.setattr(blobs, "MAX_BLOB_BYTES", 3)
    big = h.client.post(url, content=b"abcd", headers=alice["headers"])
    assert (big.status_code, big.json()["code"]) == (413, "team_blob_too_large")
    assert not object_store.objects
    # 声明的 Content-Length 超上限直接 413，不读请求体（空体也 413，说明走的是声明长度而不是读完再判）
    monkeypatch.setattr(blobs, "MAX_BLOB_BYTES", 512 * 1024 * 1024)
    declared = h.client.post(url, content=b"", headers={**alice["headers"], "Content-Length": str(600 * 1024 * 1024)})
    assert (declared.status_code, declared.json()["code"]) == (413, "team_blob_too_large")
    assert not object_store.objects
    monkeypatch.setattr(blobs, "MAX_BLOB_BYTES", 1024)
    long_type = "application/" + "x" * 300
    ok = h.client.post(url, content=b"abc", headers={**alice["headers"], "Content-Type": long_type})
    assert ok.status_code == 200, ok.text
    assert ok.json()["result"]["content_type"] == long_type[:256]
