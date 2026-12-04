from __future__ import annotations

import asyncio
import hashlib
from io import BytesIO

import pytest

from awb_cp.client_release import (
    ClientReleaseError,
    ClientReleaseService,
    compare_semver,
    parse_single_range,
    semver_key,
)


class MemoryStore:
    def __init__(self) -> None:
        self.values: dict[str, object] = {}

    def get_platform_setting(self, key: str):
        return self.values.get(key)

    def set_platform_setting(self, key: str, value: object, *, updated_by: str | None = None):
        self.values[key] = value


class AsyncFile:
    def __init__(self, content: bytes) -> None:
        self.stream = BytesIO(content)

    async def read(self, size: int) -> bytes:
        return self.stream.read(size)


def release_service(object_store, *, limit: int = 1024) -> ClientReleaseService:
    return ClientReleaseService(MemoryStore(), object_store, limit)


def upload(service: ClientReleaseService, version: str, content: bytes = b"zip-data") -> dict:
    return asyncio.run(
        service.upload(version, "win32-x64", "Kwork.zip", AsyncFile(content))
    )


def release_payload(version: str, asset: dict, *, valid_notice: bool = True) -> dict:
    zh_topics = (
        [
            {"id": "workspace", "title": "工作区体验", "category": "feature"},
            {"id": "polish", "title": "交互更顺手", "category": "improvement", "text": "列表分栏更清楚"},
            {"id": "fixes", "title": "修复公告加载问题", "category": "fix"},
        ]
        if valid_notice
        else [{"title": "   ", "text": "正文"}]
    )
    return {
        "version": version,
        "date": "2026-08-18",
        "assets": {"win32-x64": asset},
        "contentByLocale": {
            "zh-CN": {"intro": "本次更新", "topics": zh_topics},
            "en": {
                "intro": "This release",
                "topics": [{"id": "workspace", "title": "Workspace", "category": "feature"}],
            },
        },
    }


def test_strict_semver_and_precedence() -> None:
    assert compare_semver("1.2.3", "1.2.3-rc.1") > 0
    assert compare_semver("1.2.3-rc.2", "1.2.3-rc.1") > 0
    for invalid in ("v1.2.3", "1.2", "01.2.3", "1.2.3-01"):
        with pytest.raises(ClientReleaseError, match="strict SemVer"):
            semver_key(invalid)


def test_release_contract_publish_notice_and_withdraw(object_store) -> None:
    service = release_service(object_store)
    asset = upload(service, "1.0.0")
    saved = service.save(release_payload("1.0.0", asset))
    assert saved["version"] == "1.0.0"
    assert saved["date"] == "2026-08-18"
    assert saved["assets"]["win32-x64"]["sha256"] == hashlib.sha256(b"zip-data").hexdigest()
    assert saved["contentByLocale"]["zh-CN"]["intro"] == "本次更新"
    assert [topic["title"] for topic in saved["contentByLocale"]["zh-CN"]["topics"]] == [
        "工作区体验",
        "交互更顺手",
        "修复公告加载问题",
    ]

    published = service.publish("1.0.0")
    assert published["status"] == "published"
    assert service.list()["current_version"] == "1.0.0"
    assert service.manifest("win32-x64")["app"]["hotfix"] == {
        key: asset[key] for key in ("file", "sha256", "size")
    }
    assert service.notice("win32-x64", "1.0.0")["contentByLocale"] == saved["contentByLocale"]
    assert service.notice_index("win32-x64") == ["1.0.0"]

    withdrawn = service.withdraw("1.0.0")
    assert withdrawn["status"] == "withdrawn"
    assert service.list()["current_version"] is None


def test_publish_rejects_empty_localized_topics(object_store) -> None:
    service = release_service(object_store)
    asset = upload(service, "1.0.0")
    service.save(release_payload("1.0.0", asset, valid_notice=False))
    with pytest.raises(ClientReleaseError) as error:
        service.publish("1.0.0")
    assert error.value.code == "invalid_notice"


def test_publish_requires_both_notice_locales(object_store) -> None:
    service = release_service(object_store)
    asset = upload(service, "1.0.0")
    payload = release_payload("1.0.0", asset)
    del payload["contentByLocale"]["en"]
    service.save(payload)
    with pytest.raises(ClientReleaseError) as error:
        service.publish("1.0.0")
    assert error.value.code == "invalid_notice"
    assert "contentByLocale.en" in error.value.message


def test_publish_rejects_blank_title_topic(object_store) -> None:
    service = release_service(object_store)
    asset = upload(service, "1.0.0")
    payload = release_payload("1.0.0", asset)
    payload["contentByLocale"]["en"]["topics"].append({"title": " ", "category": "fix"})
    service.save(payload)
    with pytest.raises(ClientReleaseError) as error:
        service.publish("1.0.0")
    assert error.value.code == "invalid_notice"


def test_publish_accepts_title_only_topic(object_store) -> None:
    """The categorized-list style carries the whole message in the title; an
    absent body must not block a publish."""
    service = release_service(object_store)
    asset = upload(service, "1.0.0")
    service.save(release_payload("1.0.0", asset))
    published = service.publish("1.0.0")
    assert published["status"] == "published"


def test_publish_rejects_unknown_topic_category(object_store) -> None:
    service = release_service(object_store)
    asset = upload(service, "1.0.0")
    payload = release_payload("1.0.0", asset)
    payload["contentByLocale"]["en"]["topics"][0]["category"] = "chore"
    service.save(payload)
    with pytest.raises(ClientReleaseError) as error:
        service.publish("1.0.0")
    assert error.value.code == "invalid_notice"


def test_publish_rejects_stable_downgrade(object_store) -> None:
    service = release_service(object_store)
    high_asset = upload(service, "2.0.0")
    service.save(release_payload("2.0.0", high_asset))
    service.publish("2.0.0")

    low_asset = upload(service, "1.9.9")
    service.save(release_payload("1.9.9", low_asset))
    with pytest.raises(ClientReleaseError) as error:
        service.publish("1.9.9")
    assert error.value.code == "release_downgrade"


def test_upload_limit_digest_and_path_safety(object_store) -> None:
    service = release_service(object_store, limit=8)
    asset = upload(service, "1.0.0", b"12345678")
    key = service.asset_key(asset["file"])
    assert key == "client-releases/files/win32-x64/1.0.0/Kwork.zip"
    assert object_store.get_bytes(key) == b"12345678"
    assert object_store.get_bytes(service.digest_key(asset["file"])).decode() == asset["sha256"]

    with pytest.raises(ClientReleaseError) as error:
        upload(service, "1.0.1", b"123456789")
    assert error.value.code == "file_too_large"
    assert list(object_store.list_keys("client-releases/files/win32-x64/1.0.1")) == []

    for bad in ("files/../secret.zip", "files/win32-x64//a.zip", "files/./a.zip", "../files/a.zip", ""):
        with pytest.raises(ClientReleaseError) as error:
            service.asset_key(bad)
        assert error.value.code == "not_found"


def test_single_range_parsing() -> None:
    assert parse_single_range("bytes=2-5", 10) == (2, 5)
    assert parse_single_range("bytes=7-", 10) == (7, 9)
    assert parse_single_range("bytes=-3", 10) == (7, 9)
    for invalid in ("bytes=20-30", "bytes=1-2,4-5", "items=1-2"):
        with pytest.raises(ClientReleaseError) as error:
            parse_single_range(invalid, 10)
        assert error.value.status == 416


def test_save_rejects_asset_whose_digest_or_size_differs_from_upload(object_store) -> None:
    service = release_service(object_store)
    asset = upload(service, "1.0.0")
    for field, value in (("sha256", "0" * 64), ("size", asset["size"] + 1)):
        payload = release_payload("1.0.0", {**asset, field: value})
        with pytest.raises(ClientReleaseError) as error:
            service.save(payload)
        assert error.value.code == "invalid_asset"


def test_save_rejects_asset_without_uploaded_object(object_store) -> None:
    service = release_service(object_store)
    asset = upload(service, "1.0.0")
    object_store.delete(service.asset_key(asset["file"]))
    with pytest.raises(ClientReleaseError) as error:
        service.save(release_payload("1.0.0", asset))
    assert error.value.code == "not_found"


def test_save_does_not_reread_the_package(object_store, monkeypatch) -> None:
    service = release_service(object_store)
    asset = upload(service, "1.0.0")
    key = service.asset_key(asset["file"])
    real = object_store.iter_bytes

    def guarded(name, *args, **kwargs):
        assert name != key, "保存/发布不得重读整包算哈希"
        return real(name, *args, **kwargs)

    monkeypatch.setattr(object_store, "iter_bytes", guarded)
    service.save(release_payload("1.0.0", asset))
    service.publish("1.0.0")


def test_empty_upload_is_rejected_and_stores_nothing(object_store) -> None:
    service = release_service(object_store)
    with pytest.raises(ClientReleaseError) as error:
        upload(service, "1.0.0", b"")
    assert error.value.code == "invalid_file"
    assert list(object_store.list_keys("client-releases/")) == []
