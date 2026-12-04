"""控制面请求体上限：JSON 接口超过上限就 413；自己按块读、自己限量的上传端点放行。"""

from __future__ import annotations

from unittest import mock

from fastapi import FastAPI, Request
from fastapi.testclient import TestClient

from awb_cp import app as appmod


def _client() -> TestClient:
    app = FastAPI()
    app.add_middleware(appmod._BodySizeLimit)

    async def echo(request: Request) -> dict:
        return {"size": len(await request.body())}

    for path in ("/rpc", "/team/v1/spaces/{sid}/blobs", "/team/v1/spaces/{sid}/blobs/x"):
        app.post(path)(echo)
    for path in ("/team/v1/project-resources/{rid}/files/content",
                 "/team/node/v1/project-resources/{rid}/files/content",
                 "/team/v1/project-resources/{rid}/files/content/x"):
        app.put(path)(echo)
    return TestClient(app)


def test_team_uploads_bypass_json_limit_but_rpc_does_not() -> None:
    client = _client()
    big = b"x" * 2048
    with mock.patch.object(appmod, "MAX_JSON_BODY_BYTES", 1024):
        assert client.post("/rpc", content=big).status_code == 413
        assert client.post("/team/v1/spaces/tsp_1/blobs", content=big).json() == {"size": 2048}
        assert client.put("/team/v1/project-resources/tpr_1/files/content?path=a.pptx", content=big).json() == {"size": 2048}
        assert client.put("/team/node/v1/project-resources/tpr_1/files/content", content=big).json() == {"size": 2048}
        assert client.post("/team/v1/spaces/tsp_1/blobs/x", content=big).status_code == 413
        assert client.put("/team/v1/project-resources/tpr_1/files/content/x", content=big).status_code == 413
