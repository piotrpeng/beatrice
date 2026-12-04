"""旧版本落在控制面磁盘上的文件，启动时搬进对象存储。"""

from __future__ import annotations

import hashlib
import logging
import secrets

import pytest

from awb_cp import legacy_migration
from awb_cp.client_release import ClientReleaseService
from awb_cp.node_upgrade import NodeUpgradeService
from team_harness import TeamHarness


class MemoryStore:
    def __init__(self) -> None:
        self.values: dict[str, object] = {}

    def get_platform_setting(self, key: str):
        return self.values.get(key)

    def set_platform_setting(self, key: str, value: object, *, updated_by: str | None = None):
        self.values[key] = value


@pytest.fixture
def env(object_store):
    h = TeamHarness()
    alice = h.add_user("alice")
    space = h.client.post("/team/v1/spaces", json={"name": "acc", "slug": "acc-legacy"}, headers=alice["headers"]).json()
    h.space_id = space["result"]["id"]
    h.headers = alice["headers"]
    h.releases = ClientReleaseService(MemoryStore(), object_store, 1024)
    h.upgrades = NodeUpgradeService(MemoryStore(), object_store)
    yield h
    h.tmp.cleanup()


def run(h, object_store):
    return legacy_migration.run(h.data_dir, h.store, object_store, h.releases, h.upgrades)


def legacy_blob(h, object_store, content: bytes) -> str:
    """造一个旧版本的附件：库里有记录、内容在磁盘上、对象存储里没有。"""
    r = h.client.post(
        f"/team/v1/spaces/{h.space_id}/blobs", content=content, headers={**h.headers, "X-Filename": "a.bin"}
    )
    blob_id = r.json()["result"]["id"]
    object_store.delete(f"team-blobs/{blob_id}")
    (h.data_dir / "team-blobs").mkdir(exist_ok=True)
    (h.data_dir / "team-blobs" / blob_id).write_bytes(content)
    return blob_id


def test_blobs_move_and_marker_skips_rescan(env, object_store):
    content = secrets.token_bytes(3000)
    blob_id = legacy_blob(env, object_store, content)

    assert run(env, object_store)["blobs"] == 1
    assert object_store.get_bytes(f"team-blobs/{blob_id}") == content
    assert env.client.get(f"/team/v1/blobs/{blob_id}", headers=env.headers).content == content
    assert (env.data_dir / "team-blobs" / blob_id).exists(), "本地原文件不自动删"

    object_store.delete(f"team-blobs/{blob_id}")
    again = run(env, object_store)
    assert "blobs" not in again, "搬完后留了标记，之后启动不再扫磁盘"


def test_blob_without_file_is_skipped_with_warning(env, object_store, caplog):
    blob_id = legacy_blob(env, object_store, b"x")
    (env.data_dir / "team-blobs" / blob_id).unlink()
    with caplog.at_level(logging.WARNING, logger="awb.cp.legacy-migration"):
        assert run(env, object_store)["blobs"] == 0
    assert blob_id in caplog.text


def test_release_assets_move_with_digest_so_they_can_be_registered(env, object_store):
    content = b"installer-zip"
    path = env.data_dir / "client-releases" / "files" / "win32-x64" / "1.0.0"
    path.mkdir(parents=True)
    (path / "Kwork.zip").write_bytes(content)
    (path / ".Kwork.zip.1.tmp").write_bytes(b"half")

    assert run(env, object_store)["releases"] == 1
    relative = "files/win32-x64/1.0.0/Kwork.zip"
    assert object_store.get_bytes(env.releases.asset_key(relative)) == content
    assert object_store.stat(env.releases.asset_key(relative)).content_type == "application/zip"
    assert not any(".tmp" in key for key in object_store.objects)
    sha = hashlib.sha256(content).hexdigest()
    saved = env.releases.save({
        "version": "1.0.0", "contentByLocale": {},
        "assets": {"win32-x64": {"file": relative, "sha256": sha, "size": len(content)}},
    })
    assert saved["assets"]["win32-x64"]["sha256"] == sha


def test_node_images_and_job_logs_move(env, object_store):
    root = env.data_dir / "node-images"
    (root / "jobs").mkdir(parents=True)
    (root / "kwork-execution-node-1.4.0.tar").write_bytes(b"image-bytes")
    (root / "kwork-execution-node-not-a-version.tar").write_bytes(b"junk")
    (root / "jobs" / "0123456789abcdef.log").write_text("ansible output\n")

    assert run(env, object_store)["node_images"] == 2
    assert object_store.get_bytes(env.upgrades.image_key("1.4.0")) == b"image-bytes"
    assert object_store.get_bytes(env.upgrades.job_log_key("0123456789abcdef")) == b"ansible output\n"
    assert not any("not-a-version" in key for key in object_store.objects)


def test_size_mismatch_aborts_startup(env, object_store, monkeypatch):
    blob_id = legacy_blob(env, object_store, b"0123456789")
    monkeypatch.setattr(object_store, "put_stream", lambda key, reader, **kw: object_store.put_bytes(key, b"01"))
    with pytest.raises(legacy_migration.MigrationError, match="大小对不上"):
        run(env, object_store)
    assert not object_store.exists(legacy_migration.MARKER_KEY), "没搬完不能留标记"
    assert blob_id

