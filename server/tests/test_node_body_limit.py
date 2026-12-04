"""执行节点请求体上限：超限请求在 FastAPI 读 body（也就是鉴权）之前就被 413 拒掉。"""

from __future__ import annotations

from unittest import mock

from fastapi import Depends, FastAPI, HTTPException
from fastapi.testclient import TestClient

from awb_node import app as appmod


def _client() -> tuple[TestClient, list[str]]:
    reached: list[str] = []

    def deny() -> None:
        raise HTTPException(status_code=401, detail="unauthorized")

    app = FastAPI()
    app.add_middleware(appmod._BodySizeLimit)

    @app.post("/rpc")
    def rpc(body: appmod.RpcBody, _auth: None = Depends(deny)) -> dict:
        reached.append(body.method)
        return {}

    @app.post("/fs/upload")
    async def upload() -> dict:
        reached.append("upload")
        return {}

    return TestClient(app), reached


def test_oversized_body_is_rejected_before_auth() -> None:
    client, reached = _client()
    with mock.patch.object(appmod, "MAX_REQUEST_BODY_BYTES", 1024):
        response = client.post("/rpc", content=b"x" * 2048, headers={"content-type": "application/json"})
    assert response.status_code == 413
    assert reached == []


def test_chunked_body_without_length_is_capped() -> None:
    client, reached = _client()

    def chunks():
        for _ in range(8):
            yield b"x" * 512

    with mock.patch.object(appmod, "MAX_REQUEST_BODY_BYTES", 1024):
        response = client.post("/rpc", content=chunks(), headers={"content-type": "application/json"})
    assert response.status_code == 413
    assert reached == []


def test_small_body_and_streaming_upload_pass_through() -> None:
    client, _reached = _client()
    with mock.patch.object(appmod, "MAX_REQUEST_BODY_BYTES", 1024):
        assert client.post("/rpc", json={"method": "ping"}).status_code == 401
        assert client.post("/fs/upload", content=b"x" * 4096).status_code == 200
