"""C2：下载端点的 ETag 必须来自发布元数据，绝不现场 hash 全文件。

审计问题 C2（perf-20260920）：每个下载请求把几百 MB 安装包全文件读一遍算 SHA-256
当 ETag，而上传时哈希已经算好存库；Range 分 N 段断点续传就是 N 倍放大。冻结决策：
已发布元数据是唯一 ETag 权威（固定 SHA-256 派生）；对象缺失或大小与元数据不符拒绝
发送，绝不现场 hash 兜底。

机械判据（mutation）：把存储的 ``get_bytes``（读旁路 sha256 / 整包）换成抛错的哨兵后，
下载端点仍可用——现场 hash 的实现直接炸。另钉住：ETag 与元数据哈希一致、304 命中、
Range 返回 206、未登记 404。
"""

from __future__ import annotations

import hashlib
from pathlib import Path

import pytest
from fastapi.testclient import TestClient


@pytest.fixture()
def release_app(tmp_path: Path):
    """真 CP app + SQLite store：发布一个带 win32-x64 资产的版本。"""
    from unittest.mock import patch

    from sqlalchemy import create_engine
    from sqlalchemy.pool import StaticPool

    from awb_common.config import Settings
    from awb_cp.app import create_control_plane_app
    from awb_cp.client_release import ClientReleaseService
    from awb_cp.control_store import ControlStore

    class MemoryStoreProxy:
        pass

    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
        future=True,
    )

    class _PayloadStore:
        """ControlStore 的平台设置走真库；upload 用的 MemoryStore 契约在这里不需要。"""

    settings = Settings(
        role="control-plane",
        data_dir=tmp_path,
        admin_token="admin-test",
        control_signing_key_path=tmp_path / "signing.key",
        node_admin_token_ttl_sec=3600,
    )
    store = ControlStore(engine=engine)
    with patch("awb_cp.control_store.ControlStore", return_value=store):
        app = create_control_plane_app(settings)
    app.state.control_store = store
    return app, store


def _publish_release(app, store, tmp_path: Path, content: bytes) -> dict:
    """直接用 service.upload + save + publish 走真实链路发布一个版本。"""
    import asyncio

    from awb_cp.client_release import ClientReleaseService

    service: ClientReleaseService = app.state.client_releases

    class AsyncFile:
        def __init__(self, payload: bytes) -> None:
            import io

            self.stream = io.BytesIO(payload)

        async def read(self, size: int) -> bytes:
            return self.stream.read(size)

    asset = asyncio.run(
        service.upload("1.0.0", "win32-x64", "Kwork.zip", AsyncFile(content))
    )
    release = {
        "version": "1.0.0",
        "date": "2026-09-20",
        "assets": {"win32-x64": asset},
        "contentByLocale": {
            "zh-CN": {"topics": [{"title": "发布", "category": "fix"}]},
            "en": {"topics": [{"title": "Release", "category": "fix"}]},
        },
    }
    service.save(release)
    service.publish("1.0.0")
    return asset


def _download(client: TestClient, path: str, headers: dict | None = None):
    return client.get(f"/client-updates/files/{path}", headers=headers or {})


def test_download_etag_comes_from_metadata_not_ondisk_hash(
    release_app, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, object_store
) -> None:
    app, _store = release_app
    content = b"installer-payload-" * 1024  # ~17KB，够单请求也够 Range
    _publish_release(app, app.state.control_store, tmp_path, content)
    client = TestClient(app)

    # 哨兵：get_bytes 一旦被调用（现场读全文 / 校验摘要）就炸。元数据实现不该碰它。
    def _sentinel(key: str) -> bytes:
        raise AssertionError("下载端点不得现场 hash 文件（get_bytes 被调用）")

    monkeypatch.setattr(object_store, "get_bytes", _sentinel)

    first = _download(client, "win32-x64/1.0.0/Kwork.zip")
    assert first.status_code == 200, first.text
    assert first.content == content
    etag = first.headers["etag"]
    assert etag == f'"{hashlib.sha256(content).hexdigest()}"', (
        "ETag 必须与发布元数据里的 sha256 一致"
    )

    # 304 命中：If-None-Match 用元数据 ETag。
    cached = _download(client, "win32-x64/1.0.0/Kwork.zip", {"If-None-Match": etag})
    assert cached.status_code == 304
    assert cached.headers["etag"] == etag

    # Range → 206，If-Range 命中元数据 ETag。
    ranged = _download(
        client,
        "win32-x64/1.0.0/Kwork.zip",
        {"Range": f"bytes=0-{len(content)//2 - 1}"},
    )
    assert ranged.status_code == 206
    assert ranged.headers["content-range"].startswith(f"bytes 0-{len(content)//2 - 1}/{len(content)}")

    if_ranged = _download(
        client,
        "win32-x64/1.0.0/Kwork.zip",
        {"Range": "bytes=0-1", "If-Range": etag},
    )
    assert if_ranged.status_code == 206
    assert if_ranged.content == content[:2]

    # 后缀范围 bytes=-N 取末尾 N 字节；Accept-Ranges 声明可分段。
    assert first.headers["accept-ranges"] == "bytes"
    tail = _download(client, "win32-x64/1.0.0/Kwork.zip", {"Range": "bytes=-100"})
    assert tail.status_code == 206
    assert tail.content == content[-100:]
    assert tail.headers["content-range"] == f"bytes {len(content) - 100}-{len(content) - 1}/{len(content)}"


def test_download_rejects_when_file_size_mismatches_metadata(
    release_app, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, object_store
) -> None:
    """文件被外部改坏（大小与元数据不符）→ 拒绝发送，绝不现场 hash 兜底。"""
    app, _store = release_app
    content = b"payload-" * 1024
    _publish_release(app, app.state.control_store, tmp_path, content)
    client = TestClient(app)

    key = app.state.client_releases.asset_key("files/win32-x64/1.0.0/Kwork.zip")
    # 外部篡改：换内容、变大小。
    object_store.put_bytes(key, b"tampered")

    def _sentinel(name: str) -> bytes:
        raise AssertionError("尺寸不符也不得现场 hash 兜底（get_bytes 被调用）")

    monkeypatch.setattr(object_store, "get_bytes", _sentinel)

    response = _download(client, "win32-x64/1.0.0/Kwork.zip")
    assert response.status_code in (404, 410), response.text
    assert response.json()["code"] in ("not_found", "gone")


def test_download_unregistered_file_is_404(release_app, tmp_path: Path, object_store) -> None:
    """没登记的文件（哪怕物理存在）明确 404，不猜 ETag 也不发送。"""
    app, _store = release_app
    content = b"payload-" * 1024
    _publish_release(app, app.state.control_store, tmp_path, content)
    client = TestClient(app)

    # 存储里有对象但未登记：直接按键发对象会发 200，
    # 元数据实现必须 404——这是 mutation 能变红的关键。
    object_store.put_bytes("client-releases/files/darwin-arm64/1.0.0/Kwork.zip", content)

    # 未登记路径：版本存在但 platform 资产不存在。
    missing = _download(client, "darwin-arm64/1.0.0/Kwork.zip")
    assert missing.status_code == 404

    # 完全不存在的版本。
    missing_version = _download(client, "win32-x64/9.9.9/Kwork.zip")
    assert missing_version.status_code == 404


def test_download_withdrawn_release_is_404(release_app, tmp_path: Path) -> None:
    """已撤回的版本即使文件还在盘上、元数据还登记着，也明确 404（C2 冻结决策）。"""
    app, _store = release_app
    content = b"withdrawn-" * 512
    _publish_release(app, app.state.control_store, tmp_path, content)
    app.state.client_releases.withdraw("1.0.0")
    client = TestClient(app)

    response = _download(client, "win32-x64/1.0.0/Kwork.zip")
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


def test_download_draft_release_is_404(release_app, tmp_path: Path) -> None:
    """只 upload + save、没点发布的草稿版本不能被未鉴权下载端点直接拿到（S01/BF-002）。"""
    import asyncio

    app, _store = release_app
    content = b"draft-payload-" * 512
    service = app.state.client_releases

    class AsyncFile:
        def __init__(self, payload: bytes) -> None:
            import io

            self.stream = io.BytesIO(payload)

        async def read(self, size: int) -> bytes:
            return self.stream.read(size)

    asset = asyncio.run(
        service.upload("2.0.0", "win32-x64", "Kwork.zip", AsyncFile(content))
    )
    service.save({"version": "2.0.0", "date": "2026-09-24", "assets": {"win32-x64": asset}})
    client = TestClient(app)

    response = _download(client, "win32-x64/2.0.0/Kwork.zip")
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


def test_release_package_full_chain_over_http(release_app, tmp_path: Path, object_store) -> None:
    """上传 → 登记 → 发布 → manifest → 整包 / Range / 304 下载；摘要不一致的登记被拒。"""
    import asyncio
    import io

    app, _store = release_app
    service = app.state.client_releases
    content = bytes(range(256)) * 400
    sha256 = hashlib.sha256(content).hexdigest()

    class AsyncFile:
        def __init__(self, payload: bytes) -> None:
            self.stream = io.BytesIO(payload)

        async def read(self, size: int) -> bytes:
            return self.stream.read(size)

    asset = asyncio.run(service.upload("1.0.0", "win32-x64", "Kwork.zip", AsyncFile(content)))
    key = "client-releases/files/win32-x64/1.0.0/Kwork.zip"
    assert asset == {"platform": "win32-x64", "file": "files/win32-x64/1.0.0/Kwork.zip", "sha256": sha256, "size": len(content)}
    assert object_store.get_bytes(key) == content

    notice = {
        "zh-CN": {"topics": [{"title": "发布", "category": "fix"}]},
        "en": {"topics": [{"title": "Release", "category": "fix"}]},
    }
    from awb_cp.client_release import ClientReleaseError

    with pytest.raises(ClientReleaseError) as error:
        service.save({"version": "1.0.0", "assets": {"win32-x64": {**asset, "sha256": "f" * 64}}, "contentByLocale": notice})
    assert error.value.code == "invalid_asset"

    service.save({"version": "1.0.0", "assets": {"win32-x64": asset}, "contentByLocale": notice})
    service.publish("1.0.0")
    client = TestClient(app)

    manifest = client.get("/client-updates/manifest-win32-x64.json")
    assert manifest.status_code == 200, manifest.text
    assert manifest.json()["app"]["installer"]["sha256"] == sha256

    full = _download(client, "win32-x64/1.0.0/Kwork.zip")
    assert full.status_code == 200 and full.content == content
    assert full.headers["content-length"] == str(len(content))
    assert full.headers["content-type"] == "application/zip"
    assert "Kwork.zip" in full.headers["content-disposition"]

    ranged = _download(client, "win32-x64/1.0.0/Kwork.zip", {"Range": "bytes=100-299"})
    assert ranged.status_code == 206 and ranged.content == content[100:300]
    assert ranged.headers["content-range"] == f"bytes 100-299/{len(content)}"
    tail = _download(client, "win32-x64/1.0.0/Kwork.zip", {"Range": "bytes=-10"})
    assert tail.status_code == 206 and tail.content == content[-10:]

    cached = _download(client, "win32-x64/1.0.0/Kwork.zip", {"If-None-Match": f'"{sha256}"'})
    assert cached.status_code == 304


def test_node_image_upload_and_upgrader_download_over_http(
    release_app, tmp_path: Path, object_store, monkeypatch: pytest.MonkeyPatch
) -> None:
    import base64

    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

    from awb_cp.node_upgrade import signed_message

    app, _store = release_app
    private = Ed25519PrivateKey.generate()
    pub = tmp_path / "release.pub"
    pub.write_bytes(private.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
    monkeypatch.setenv("AWB_RELEASE_SIGNING_PUBLIC_KEY", str(pub))
    monkeypatch.setenv("AWB_UPGRADER_TOKEN", "upgrader-test")
    image = b"docker-save-output-" * 5000
    signature = base64.b64encode(
        private.sign(signed_message("1.5.0", hashlib.sha256(image).hexdigest()))
    ).decode()
    client = TestClient(app)
    admin = {"Authorization": "Bearer admin-test"}
    upgrader = {"Authorization": "Bearer upgrader-test"}

    bad = client.put("/admin/node-images/1.5.0", content=image, headers={**admin, "X-Release-Signature": signature[::-1]})
    assert bad.status_code == 400 and bad.json()["code"] == "signature_invalid"
    assert list(object_store.list_keys("node-images/")) == []

    ok = client.put("/admin/node-images/1.5.0", content=image, headers={**admin, "X-Release-Signature": signature})
    assert ok.status_code == 200, ok.text
    key = ok.json()["result"]["object"]
    assert object_store.get_bytes(key) == image

    assert client.get("/upgrader/node-images/1.5.0").status_code == 401
    downloaded = client.get("/upgrader/node-images/1.5.0", headers=upgrader)
    assert downloaded.status_code == 200 and downloaded.content == image
    assert downloaded.headers["content-length"] == str(len(image))
    assert client.get("/upgrader/node-images/1.6.0", headers=upgrader).status_code == 404


def test_manifest_etag_changes_on_publish_and_withdraw_drops_release(
    release_app, tmp_path: Path
) -> None:
    """HTTP manifest：发布后 ETag 随内容变；撤回后不再下发该版本。"""
    app, _store = release_app
    client = TestClient(app)
    before = client.get("/client-updates/manifest-win32-x64.json")
    _publish_release(app, app.state.control_store, tmp_path, b"manifest-" * 64)

    after = client.get("/client-updates/manifest-win32-x64.json")
    assert after.status_code == 200, after.text
    assert after.json()["app"]["version"] == "1.0.0"
    assert after.headers["etag"] != before.headers.get("etag")

    app.state.client_releases.withdraw("1.0.0")
    withdrawn = client.get("/client-updates/manifest-win32-x64.json")
    assert withdrawn.status_code == 404, withdrawn.text
    assert withdrawn.json()["code"] == "not_found"

def test_shared_install_subnets_preserve_notices_and_block_package_transfers(release_app, tmp_path):
    from uvicorn.middleware.proxy_headers import ProxyHeadersMiddleware

    app, store = release_app
    _publish_release(app, store, tmp_path, b"installer")
    # Use the same trusted-proxy middleware as the deployment.
    wrapped = ProxyHeadersMiddleware(app, trusted_hosts=["172.19.0.1"])
    client = TestClient(wrapped, client=("172.19.0.1", 12345))
    headers = {"Authorization": "Bearer admin-test"}
    set_subnets = "admin_client_release_set_shared_install_networks"
    get_subnets = "admin_client_release_get_shared_install_networks"
    manifest_path = "/client-updates/manifest-win32-x64.json"
    package = "win32-x64/1.0.0/Kwork.zip"

    def save(networks):
        return client.post("/rpc", headers=headers, json={"method": set_subnets, "params": {"networks": networks}})

    assert client.post("/rpc", headers=headers, json={"method": get_subnets}).json()["result"] == []
    assert client.post("/rpc", json={"method": set_subnets, "params": {"networks": ""}}).status_code == 401
    assert save("10.20.30.0/24\n2001:db8:7::/64").json()["result"] == ["10.20.30.0/24", "2001:db8:7::/64"]
    for value in (None, "10.20.30.1/24", "10.20.30.0", "a" * 4097):
        assert save(value).status_code == 400

    regular = client.get(manifest_path, headers={"X-Forwarded-For": "10.20.31.8"})
    assert regular.json()["app"]["hotfix"]["file"] == f"files/{package}"

    for ip in ("10.20.30.8", "::ffff:10.20.30.8", "2001:db8:7::8"):
        matched = {"X-Forwarded-For": ip}
        response = client.get(manifest_path, headers={**matched, "If-None-Match": regular.headers["etag"]})
        assert response.status_code == 200
        assert response.headers["cache-control"] == "private, no-store"
        assert response.json()["app"] == {
            "version": "1.0.0",
            "releaseNotes": "notice/win32-x64/1.0.0.json",
            "sharedInstallPath": "公共软件\\AI\\Kwork\\",
        }
        assert client.get(f"/client-updates/{response.json()['app']['releaseNotes']}", headers=matched).status_code == 200
        for extra in ({}, {"Range": "bytes=0-1"}):
            blocked = _download(client, package, {**matched, **extra})
            assert blocked.status_code == 403
            assert blocked.json()["code"] == "shared_install_required"

    direct = TestClient(wrapped, client=("10.20.30.8", 12345))
    assert "hotfix" not in direct.get(manifest_path, headers={"X-Forwarded-For": "10.20.31.8"}).json()["app"]
    assert save("").json()["result"] == []
    assert _download(client, package, {"X-Forwarded-For": "10.20.30.8"}).status_code == 200
