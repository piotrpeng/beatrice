"""对象存储连接：自检要把运维填错的每一种情况说清楚，包装层要把 S3 的错误码翻成我们的异常。"""

from __future__ import annotations

import io
from types import SimpleNamespace

import pytest

from awb_common import objectstore
from awb_common.config import Settings
from awb_common.objectstore import ObjectNotFound, ObjectStore, ObjectStoreError


class S3Error(Exception):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


class FakeResponse:
    def __init__(self, data: bytes) -> None:
        self.data, self.closed, self.released = data, False, False

    def stream(self, amt: int):
        for i in range(0, len(self.data), amt):
            yield self.data[i : i + amt]

    def close(self) -> None:
        self.closed = True

    def release_conn(self) -> None:
        self.released = True


class FakeClient:
    def __init__(self, *, bucket_exists=True, make_bucket_error=None, reachable=True, deny_put=False):
        self.buckets = {"kwork"} if bucket_exists else set()
        self.objects: dict[str, bytes] = {}
        self.make_bucket_error, self.reachable, self.deny_put = make_bucket_error, reachable, deny_put
        self.calls: list[tuple] = []
        self.responses: list[FakeResponse] = []

    def bucket_exists(self, bucket):
        if not self.reachable:
            raise OSError("connection refused")
        return bucket in self.buckets

    def make_bucket(self, bucket):
        if self.make_bucket_error:
            raise self.make_bucket_error
        self.buckets.add(bucket)

    def put_object(self, bucket, key, data, length, **kwargs):
        if self.deny_put:
            raise S3Error("AccessDenied")
        self.calls.append(("put", key, length, kwargs))
        self.objects[key] = data.read()

    def get_object(self, bucket, key, offset=0, length=0):
        if key not in self.objects:
            raise S3Error("NoSuchKey")
        data = self.objects[key][offset : offset + length if length else None]
        self.responses.append(FakeResponse(data))
        return self.responses[-1]

    def stat_object(self, bucket, key):
        if key not in self.objects:
            raise S3Error("NoSuchKey")
        return SimpleNamespace(
            size=len(self.objects[key]), content_type="text/plain",
            metadata={"x-amz-meta-sha256": "abc", "Content-Type": "text/plain"},
        )

    def remove_object(self, bucket, key):
        self.objects.pop(key, None)

    def list_objects(self, bucket, prefix="", recursive=True):
        return [SimpleNamespace(object_name=k) for k in sorted(self.objects) if k.startswith(prefix)]


@pytest.fixture
def real_connect(monkeypatch):
    """conftest 把 connect 换成了内存实现；这里要验真函数，并把 Minio 换成假客户端。"""
    import minio

    monkeypatch.undo()  # 撤掉 conftest 的 connect 替身
    holder = {}

    def make(client: FakeClient, **settings):
        def factory(endpoint, **kwargs):
            holder["endpoint"], holder["kwargs"] = endpoint, kwargs
            return client

        monkeypatch.setattr(minio, "Minio", factory)
        base = dict(object_store_endpoint="minio:9000", object_store_access_key="ak",
                    object_store_secret_key="sk", object_store_bucket="kwork")
        return objectstore.connect(Settings(**{**base, **settings})), holder

    return make


def test_missing_settings_are_all_named(real_connect):
    with pytest.raises(ObjectStoreError) as error:
        real_connect(FakeClient(), object_store_endpoint=None, object_store_access_key=None, object_store_secret_key=None)
    for name in ("AWB_OBJECT_STORE_ENDPOINT", "AWB_OBJECT_STORE_ACCESS_KEY", "AWB_OBJECT_STORE_SECRET_KEY"):
        assert name in str(error.value)


def test_connect_ok_and_probe_is_cleaned(real_connect):
    client = FakeClient()
    store, holder = real_connect(client)
    assert store.bucket == "kwork" and holder["endpoint"] == "minio:9000" and holder["kwargs"]["secure"] is True
    assert not [k for k in client.objects if k.startswith(".probe/")]


@pytest.mark.parametrize(("endpoint", "secure", "expect"), [
    ("https://oss.corp:9000", False, ("oss.corp:9000", True)),
    ("http://oss.corp:9000/", True, ("oss.corp:9000", False)),
    ("oss.corp:9000", False, ("oss.corp:9000", False)),
])
def test_endpoint_scheme_wins_over_secure_flag(real_connect, endpoint, secure, expect):
    _, holder = real_connect(FakeClient(), object_store_endpoint=endpoint, object_store_secure=secure)
    assert (holder["endpoint"], holder["kwargs"]["secure"]) == expect


def test_bad_endpoint_is_rejected(real_connect):
    with pytest.raises(ObjectStoreError, match="格式不对"):
        real_connect(FakeClient(), object_store_endpoint="ftp://x/y")


def test_missing_bucket_is_created_when_allowed(real_connect):
    client = FakeClient(bucket_exists=False)
    real_connect(client)
    assert "kwork" in client.buckets


def test_missing_bucket_that_cannot_be_created_says_so(real_connect):
    with pytest.raises(ObjectStoreError, match="建不了它"):
        real_connect(FakeClient(bucket_exists=False, make_bucket_error=S3Error("AccessDenied")))


def test_unreachable_server_says_so(real_connect):
    with pytest.raises(ObjectStoreError, match="连不上对象存储 minio:9000"):
        real_connect(FakeClient(reachable=False))


def test_account_without_write_permission_says_so(real_connect):
    with pytest.raises(ObjectStoreError, match="缺少读写删权限"):
        real_connect(FakeClient(deny_put=True))


def test_wrapper_maps_errors_and_releases_connections():
    client = FakeClient()
    store = ObjectStore(client, "kwork")
    store.put_bytes("a", b"0123456789", metadata={"sha256": "abc"})
    store.put_stream("b", io.BytesIO(b"xyz"), content_type="application/zip")
    assert client.calls[1][2] == -1 and client.calls[1][3]["part_size"] == objectstore.PART_SIZE

    info = store.stat("a")
    assert (info.size, info.metadata) == (10, {"sha256": "abc"})
    with pytest.raises(ObjectNotFound):
        store.stat("missing")
    assert store.exists("a") and not store.exists("missing")

    assert b"".join(store.iter_bytes("a", offset=2, length=3)) == b"234"
    assert client.responses[-1].closed and client.responses[-1].released
    with pytest.raises(ObjectNotFound):
        store.get_bytes("missing")

    assert list(store.list_keys("")) == ["a", "b"]
    store.delete("a")
    assert not store.exists("a")


def test_default_connection_must_be_initialised(monkeypatch):
    objectstore.set_default(None)
    with pytest.raises(ObjectStoreError, match="尚未初始化"):
        objectstore.default()


def test_readiness_reports_object_store_outage(tmp_path, object_store, monkeypatch):
    from awb_cp.app import _control_plane_readiness

    key = tmp_path / "k"
    key.write_text("k")
    service = SimpleNamespace(ping=lambda: True)

    ready, deps = _control_plane_readiness(service, key, None, object_store)
    assert ready and deps["object_store"] is True

    monkeypatch.setattr(object_store, "exists", lambda _key: (_ for _ in ()).throw(OSError("down")))
    ready, deps = _control_plane_readiness(service, key, None, object_store)
    assert not ready and deps["object_store"] is False


def test_control_plane_refuses_to_start_without_object_store(tmp_path, monkeypatch):
    from awb_cp.app import create_control_plane_app

    monkeypatch.undo()
    with pytest.raises(ObjectStoreError, match="AWB_OBJECT_STORE_ENDPOINT"):
        create_control_plane_app(Settings(role="control-plane", data_dir=tmp_path,
                                          control_signing_key_path=tmp_path / "signing.key"))


def test_interrupted_range_resumes_same_object(monkeypatch):
    from urllib3.exceptions import ProtocolError

    requests = []

    def get_object(bucket, key, offset, length, **kwargs):
        requests.append((offset, length, kwargs))
        response = FakeResponse(b"de")
        response.headers = {"ETag": '"revision"'}
        if len(requests) == 1:
            def interrupted(amt):
                yield b"bc"
                raise ProtocolError("incomplete read")
            response.stream = interrupted
        return response

    client = FakeClient()
    monkeypatch.setattr(client, "get_object", get_object)
    assert b"".join(ObjectStore(client, "bucket").iter_bytes("key", 1, 4)) == b"bcde"
    assert requests == [(1, 4, {}), (3, 2, {"request_headers": {"If-Match": '"revision"'}})]


@pytest.mark.parametrize("replaced", [False, True])
def test_broken_stream_stops_on_stall_or_changed_object(replaced):
    from urllib3.exceptions import ProtocolError

    attempts = []

    def get_object(bucket, key, offset, length, **kwargs):
        attempts.append(offset)
        if replaced and len(attempts) > 1:
            assert kwargs["request_headers"] == {"If-Match": '"first"'}
            raise S3Error("PreconditionFailed")
        response = FakeResponse(b"")
        response.headers = {"ETag": '"first"'}

        def interrupted(amt):
            raise ProtocolError("no progress")

        response.stream = interrupted
        return response

    store = ObjectStore(SimpleNamespace(get_object=get_object), "bucket")
    with pytest.raises(S3Error if replaced else ProtocolError):
        list(store.iter_bytes("key"))
    assert attempts == [0] * (2 if replaced else 4)
