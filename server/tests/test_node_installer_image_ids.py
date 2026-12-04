"""Docker classic 配置 ID 与 containerd OCI 清单 ID 的真实差异。"""
import base64
import hashlib
import io
import json
import tarfile
from unittest.mock import MagicMock, Mock
import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from awb_cp.node_installer import InstallFailure
from awb_cp.node_upgrade import signed_message
from test_node_installer import installer

@pytest.fixture
def signed_archive(installer, tmp_path, monkeypatch):
    key = Ed25519PrivateKey.generate()
    monkeypatch.setattr("awb_cp.node_installer.load_public_key", lambda: key.public_key())
    def build(tag="kwork-execution-node:1.8.0", oci=True, corrupt=False):
        config = json.dumps({"os": "linux", "architecture": "amd64"}).encode()
        config_id = "sha256:" + hashlib.sha256(config).hexdigest()
        image_manifest = json.dumps({"config": {"digest": config_id}, "layers": []}).encode()
        manifest_id = "sha256:" + hashlib.sha256(image_manifest).hexdigest()
        entries = {"config.json": config, "manifest.json": json.dumps([{"Config":"config.json", "RepoTags":[tag], "Layers":[]}]).encode()}
        if oci:
            entries["index.json"] = json.dumps({"manifests":[{"digest":manifest_id}]}).encode()
            entries["blobs/sha256/" + manifest_id.split(":")[1]] = b"wrong bytes" if corrupt else image_manifest
        target = tmp_path / "image.tar"
        with tarfile.open(target, "w") as archive:
            for name, body in entries.items():
                info = tarfile.TarInfo(name); info.size = len(body)
                archive.addfile(info, io.BytesIO(body))
        content = target.read_bytes()
        digest = hashlib.sha256(content).hexdigest()
        def download(version, target):
            target.write_bytes(content)
            return digest
        installer.upgrader._download.side_effect = download
        signature = base64.b64encode(key.sign(signed_message("1.8.0", digest))).decode()
        job = {"id":"a"*16, "node_id":"node-test", "version":"1.8.0", "username":"root", "image":{"sha256":digest,"signature":signature}}
        return job, config_id, manifest_id
    return build

@pytest.mark.parametrize("backend", ["classic", "containerd"])
def test_load_returns_target_backend_immutable_id(installer, signed_archive, backend):
    job, config_id, manifest_id = signed_archive(oci=backend == "containerd")
    actual = manifest_id if backend == "containerd" else config_id
    probes = []
    loaded = False
    def execute(client, command, data="", timeout=1800):
        nonlocal loaded
        if "docker load" in command:
            loaded = True
        if "docker image inspect" in command:
            probes.append(command)
            if not loaded:
                return ""
            return actual + " linux amd64" if "{{.Os}}" in command else actual
        return "/tmp/kwork-install-abcdefgh" if command.startswith("mktemp") else ""
    installer._exec = Mock(side_effect=execute)
    client = MagicMock()
    assert installer._image(client, job, {}) == actual
    assert len(probes) == 2 and actual in probes[1]
    client.open_sftp.return_value.__enter__.return_value.put.assert_called_once()

def test_verified_cached_image_needs_no_transfer(installer, signed_archive):
    job, _, manifest_id = signed_archive()
    installer._exec = Mock(return_value=manifest_id + " linux amd64")
    client = Mock()
    assert installer._image(client, job, {}) == manifest_id
    client.open_sftp.assert_not_called()
    assert not any("docker load" in call.args[1] for call in installer._exec.call_args_list)

@pytest.mark.parametrize("kind", ["unknown", "invalid", "wrong-platform"])
def test_untrusted_target_identity_is_refused(installer, signed_archive, kind):
    job, _, manifest_id = signed_archive()
    result = {"unknown":"sha256:"+"0"*64+" linux amd64", "invalid":"sha256:bad linux amd64", "wrong-platform":manifest_id+" linux arm64"}[kind]
    installer._exec = Mock(return_value=result)
    with pytest.raises(InstallFailure, match="身份或平台"):
        installer._image(Mock(), job, {})

@pytest.mark.parametrize("change", [{"tag":"other:1.8.0"}, {"corrupt":True}])
def test_bad_signed_metadata_is_refused_before_ssh(installer, signed_archive, change):
    job, *_ = signed_archive(**change)
    installer._exec = Mock()
    with pytest.raises(InstallFailure):
        installer._image(Mock(), job, {})
    installer._exec.assert_not_called()
