from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
from pathlib import Path

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from awb_cp.node_upgrade import NodeUpgradeError, NodeUpgradeService, signed_message
from awb_cp.node_upgrader import Upgrader


class MemoryStore:
    def __init__(self) -> None:
        self.values: dict[str, object] = {}

    def get_platform_setting(self, key: str):
        return self.values.get(key)

    def set_platform_setting(self, key: str, value: object, *, updated_by: str | None = None):
        self.values[key] = json.loads(json.dumps(value))


KEY = Ed25519PrivateKey.generate()
IMAGE = b"fake docker save output"


def sign(version: str, content: bytes = IMAGE, key: Ed25519PrivateKey = KEY) -> str:
    return base64.b64encode(key.sign(signed_message(version, hashlib.sha256(content).hexdigest()))).decode()


async def chunks(content: bytes):
    for start in range(0, len(content), 5):
        yield content[start:start + 5]


@pytest.fixture
def service(tmp_path: Path, object_store) -> NodeUpgradeService:
    pub = tmp_path / "release.pub"
    pub.write_bytes(KEY.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
    return NodeUpgradeService(MemoryStore(), object_store, pub)


def upload(service: NodeUpgradeService, version: str, signature: str | None = None, content: bytes = IMAGE) -> dict:
    return asyncio.run(service.upload(version, signature or sign(version, content), chunks(content)))


def test_signed_image_is_stored_and_listed(service, object_store):
    image = upload(service, "1.5.0")
    assert image["sha256"] == hashlib.sha256(IMAGE).hexdigest()
    key = service.image_object("1.5.0")
    assert key == image["object"] and key.startswith("node-images/kwork-execution-node-1.5.0-")
    assert object_store.get_bytes(key) == IMAGE
    assert service.image_object("9.9.9") is None
    assert [item["version"] for item in service.overview()["images"]] == ["1.5.0"]


@pytest.mark.parametrize("signature", [
    sign("1.4.0"),  # 签的是别的版本
    sign("1.5.0", b"other content"),  # 签的是别的包
    sign("1.5.0", key=Ed25519PrivateKey.generate()),  # 别的私钥
    "not base64!",
])
def test_unsigned_or_mis_signed_image_is_rejected_and_not_kept(service, object_store, signature):
    with pytest.raises(NodeUpgradeError) as error:
        upload(service, "1.5.0", signature)
    assert error.value.code == "signature_invalid"
    assert service.overview()["images"] == []
    assert list(object_store.list_keys("node-images/")) == []


def test_version_is_immutable_and_must_be_docker_tag_safe(service):
    upload(service, "1.5.0")
    with pytest.raises(NodeUpgradeError) as error:
        upload(service, "1.5.0")
    assert error.value.status == 409
    for bad in ("1.5", "1.5.0+build", "../x"):
        with pytest.raises(NodeUpgradeError):
            upload(service, bad)


def test_job_lifecycle_claim_log_finish(service):
    upload(service, "1.5.0")
    job = service.start("1.5.0", ["node-02", "node-01"])
    assert job["status"] == "queued" and job["node_ids"] == ["node-01", "node-02"]
    with pytest.raises(NodeUpgradeError) as error:
        service.start("1.5.0", ["node-01"])
    assert error.value.code == "job_active"
    with pytest.raises(NodeUpgradeError):
        service.delete_image("1.5.0")

    claimed = service.claim()
    assert claimed["id"] == job["id"] and claimed["status"] == "running"
    assert claimed["signature"] == sign("1.5.0") and claimed["sha256"] == hashlib.sha256(IMAGE).hexdigest()


def test_delete_image_removes_object(service, object_store):
    upload(service, "1.5.0")
    key = service.image_object("1.5.0")
    assert object_store.exists(key)
    service.delete_image("1.5.0")
    assert not object_store.exists(key)
    assert service.overview()["images"] == []


def test_empty_and_oversized_image_leave_no_object(service, object_store, monkeypatch):
    with pytest.raises(NodeUpgradeError) as error:
        upload(service, "1.5.0", content=b"")
    assert error.value.code == "invalid_file"
    monkeypatch.setattr("awb_cp.node_upgrade.MAX_IMAGE_BYTES", 8)
    with pytest.raises(NodeUpgradeError) as error:
        upload(service, "1.5.0", content=b"x" * 9)
    assert error.value.code == "file_too_large"
    assert list(object_store.list_keys("node-images/")) == []


def test_log_appends_and_reads_by_offset(service, object_store):
    upload(service, "1.5.0")
    job = service.start("1.5.0", ["node-01"])
    key = service.job_log_key(job["id"])
    assert object_store.get_bytes(key) == b""
    service.claim()
    service.append_log(job["id"], "第一段\n")
    service.append_log(job["id"], "second\n")
    first = service.log(job["id"])
    assert first["text"] == "第一段\nsecond\n"
    assert first["offset"] == len("第一段\nsecond\n".encode())
    service.append_log(job["id"], "third\n")
    assert service.log(job["id"], first["offset"])["text"] == "third\n"
    object_store.delete(key)
    assert service.log(job["id"])["text"] == ""


def test_old_jobs_drop_their_logs(service, object_store):
    from awb_cp.node_upgrade import KEEP_JOBS

    upload(service, "1.5.0")
    first = service.start("1.5.0", ["node-01"])
    for _ in range(KEEP_JOBS):
        service.claim()
        service.finish(service.overview()["jobs"][0]["id"], "succeeded", {}, None)
        service.start("1.5.0", ["node-01"])
    assert not object_store.exists(service.job_log_key(first["id"]))


def test_finished_job_keeps_log_and_results(service):
    upload(service, "1.5.0")
    job = service.start("1.5.0", ["node-01"])
    service.claim()
    service.append_log(job["id"], "PLAY RECAP\n")
    service.finish(job["id"], "succeeded", {"node-01": "succeeded"}, None)
    log = service.log(job["id"])
    assert log["text"] == "PLAY RECAP\n" and log["job"]["results"] == {"node-01": "succeeded"}
    assert service.log(job["id"], log["offset"])["text"] == ""
    with pytest.raises(NodeUpgradeError):
        service.append_log(job["id"], "late")


def test_claim_fails_job_left_running_by_a_restarted_upgrader(service):
    upload(service, "1.5.0")
    job = service.start("1.5.0", ["node-01"])
    service.claim()
    assert service.claim() is None  # 执行器重启后再来领：上一单它不可能还在跑
    stale = service.overview()["jobs"][0]
    assert stale["id"] == job["id"] and stale["status"] == "failed" and "执行器" in stale["error"]


def test_start_requires_uploaded_version_and_valid_nodes(service):
    with pytest.raises(NodeUpgradeError) as error:
        service.start("1.5.0", ["node-01"])
    assert error.value.status == 404
    upload(service, "1.5.0")
    for bad in ([], ["node 01"], "node-01"):
        with pytest.raises(NodeUpgradeError):
            service.start("1.5.0", bad)


# ---- 执行器 -------------------------------------------------------------------


def fake_tool(bin_dir: Path, name: str, body: str) -> None:
    path = bin_dir / name
    path.write_text("#!/bin/sh\n" + body)
    path.chmod(0o755)


@pytest.fixture
def upgrader(tmp_path: Path, monkeypatch):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    fake_tool(bin_dir, "ansible-inventory", 'echo \'{"_meta": {"hostvars": {"node-01": {}, "node-02": {}}}}\'\n')
    fake_tool(bin_dir, "ansible-playbook", '''echo "args: $*" > "$FAKE_ARGS"
echo "TASK [导入镜像]"
echo "node-01                    : ok=12   changed=5    unreachable=0    failed=0    skipped=1"
echo "node-02                    : ok=7    changed=3    unreachable=0    failed=1    skipped=0"
exit ${FAKE_RC:-2}
''')
    pub = tmp_path / "release.pub"
    pub.write_bytes(KEY.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
    monkeypatch.setenv("PATH", f"{bin_dir}{os.pathsep}{os.environ['PATH']}")
    monkeypatch.setenv("AWB_RELEASE_SIGNING_PUBLIC_KEY", str(pub))
    monkeypatch.setenv("FAKE_ARGS", str(tmp_path / "args"))
    work = tmp_path / "work"
    work.mkdir()
    runner = Upgrader("http://cp", "token", tmp_path / "ansible", work)
    runner.logs = []
    monkeypatch.setattr(runner, "_request", lambda method, path, body=None, timeout=30: runner.logs.append(body["text"]))
    monkeypatch.setattr(runner, "_download", lambda version, target: (target.write_bytes(IMAGE), hashlib.sha256(IMAGE).hexdigest())[1])
    return runner


def job(**overrides):
    base = {
        "id": "0123456789abcdef", "version": "1.5.0", "node_ids": ["node-01", "node-02"],
        "sha256": hashlib.sha256(IMAGE).hexdigest(), "size": len(IMAGE), "signature": sign("1.5.0"),
    }
    return {**base, **overrides}


def test_upgrader_runs_playbook_and_reports_each_node(upgrader, tmp_path):
    status, results, error = upgrader.run(job())
    assert status == "failed" and "退出码 2" in error
    assert results == {"node-01": "succeeded", "node-02": "failed"}
    args = (tmp_path / "args").read_text()
    assert "--limit node-01,node-02" in args and "upgrade-node.yml" in args
    text = "".join(upgrader.logs)
    assert "镜像签名校验通过" in text and "TASK [导入镜像]" in text
    assert list((tmp_path / "work").iterdir()) == []  # 镜像包用完即删


def test_upgrader_refuses_bad_signature_without_running_ansible(upgrader, tmp_path):
    status, _, error = upgrader.run(job(signature=sign("1.5.0", key=Ed25519PrivateKey.generate())))
    assert status == "failed" and "签名" in error
    assert not (tmp_path / "args").exists()


def test_upgrader_refuses_nodes_missing_from_its_inventory(upgrader, tmp_path):
    status, _, error = upgrader.run(job(node_ids=["node-01", "node-09"]))
    assert status == "failed" and "node-09" in error
    assert not (tmp_path / "args").exists()
