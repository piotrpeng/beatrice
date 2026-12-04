"""控制面响应压缩（awb_cp.app._GzipJson）：大 JSON 按客户端要求压，文件下载、小响应、不要压缩的客户端原样放行。"""

from __future__ import annotations


from fastapi import FastAPI
from fastapi.responses import Response
from fastapi.testclient import TestClient

from awb_cp.app import _GzipJson

ROWS = [{"id": i, "description": "任务描述 " * 40} for i in range(200)]


def client() -> TestClient:
    app = FastAPI()
    app.add_middleware(_GzipJson)

    @app.get("/list")
    def listing() -> list[dict]:
        return ROWS

    @app.get("/tiny")
    def tiny() -> dict:
        return {"ok": True}

    @app.get("/file")
    def file() -> Response:
        return Response(b"x" * 200_000, media_type="application/octet-stream")

    return TestClient(app)


def test_large_json_is_gzipped_and_decodes_to_the_same_payload() -> None:
    r = client().get("/list", headers={"Accept-Encoding": "gzip"})
    assert r.headers["content-encoding"] == "gzip" and "Accept-Encoding" in r.headers["vary"]
    assert r.json() == ROWS
    raw = client().get("/list", headers={"Accept-Encoding": "identity"})
    assert int(r.headers["content-length"]) * 5 < len(raw.content)


def test_downloads_small_json_and_clients_without_gzip_are_untouched() -> None:
    c = client()
    f = c.get("/file", headers={"Accept-Encoding": "gzip"})
    assert "content-encoding" not in f.headers and f.headers["content-length"] == "200000"
    assert "content-encoding" not in c.get("/tiny", headers={"Accept-Encoding": "gzip"}).headers
    plain = c.get("/list", headers={"Accept-Encoding": "identity"})
    assert "content-encoding" not in plain.headers and plain.json() == ROWS
