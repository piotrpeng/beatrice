"""节点升级：U-01 ~ U-04。

管理端上传签名镜像 → 发起升级 → 执行器（kwork-node-upgrader）经 SSH 跑 Ansible。
lab 的 inventory 把 node_a / node_b 指向靶机 kwork-node-upgrade-target，那上面的 docker
是只记账的假命令（真节点和生产 Node 02 同机，不能真换）；容器状态和调用顺序直接到靶机上核对。
"""

from __future__ import annotations

import base64
import hashlib
import json
import secrets
import subprocess
import tempfile
import time
import urllib.request
from pathlib import Path

import pytest

from lab import CP_URL, ADMIN_TOKEN, Cp, http

TARGET = "kwork-node-upgrade-target"
LAB_KEY = Path(__file__).with_name("release-signing-lab.key")
NODES = ["node_a", "node_b"]
CONTAINERS = {"node_a": "kwork-node-a", "node_b": "kwork-node-b"}


def acc_version(tag: str = "") -> str:
    """版本号必须是 SemVer，acc 标记放在预发布段里。"""
    return f"0.0.0-acc{tag}.{secrets.token_hex(3)}"


def image_bytes(version: str) -> bytes:
    # 假 docker 的 load 读第一行当镜像 tag。
    return f"kwork-execution-node:{version}\n".encode() + secrets.token_bytes(64)


def sign(version: str, content: bytes, key: Path = LAB_KEY) -> str:
    message = f"kwork-execution-node:{version}\n{hashlib.sha256(content).hexdigest()}\n".encode()
    with tempfile.NamedTemporaryFile() as handle:
        handle.write(message)
        handle.flush()
        raw = subprocess.run(
            ["openssl", "pkeyutl", "-sign", "-rawin", "-inkey", str(key), "-in", handle.name],
            check=True, capture_output=True, timeout=30,
        ).stdout
    return base64.b64encode(raw).decode()


def put_image(version: str, content: bytes, signature: str):
    return http(
        "PUT", f"{CP_URL}/admin/node-images/{version}", data=content, token=ADMIN_TOKEN,
        headers={"X-Release-Signature": signature, "Content-Type": "application/x-tar"},
    )


def target(*args: str) -> str:
    return subprocess.run(
        ["docker", "exec", TARGET, *args], check=True, capture_output=True, text=True, timeout=30
    ).stdout


def container_image(node_id: str) -> str:
    return target("cat", f"/var/lib/fake-docker/containers/{CONTAINERS[node_id]}").strip()


def calls_since(mark: int) -> list[str]:
    return target("cat", "/var/lib/fake-docker/calls.log").splitlines()[mark:]


def calls_mark() -> int:
    return len(calls_since(0))


def wait_job(cp: Cp, job_id: str, timeout: float = 150) -> dict:
    deadline = time.time() + timeout
    while time.time() < deadline:
        job = next(j for j in cp.must("admin_node_upgrade_overview")["jobs"] if j["id"] == job_id)
        if job["status"] in ("succeeded", "failed"):
            return job
        time.sleep(2)
    raise AssertionError(f"升级任务 {job_id} {timeout} 秒没结束（执行器 kwork-node-upgrader 在不在跑？）")


@pytest.fixture
def uploaded(cp: Cp):
    """上传带 lab 签名的镜像，用例结束删掉。"""
    versions: list[str] = []

    def upload(version: str) -> dict:
        content = image_bytes(version)
        response = put_image(version, content, sign(version, content))
        assert response.ok, f"上传失败: {response.status} {response.body!r:.300}"
        versions.append(version)
        return {"version": version, "sha256": hashlib.sha256(content).hexdigest()}

    yield upload
    for version in versions:
        cp.must("admin_node_image_delete", {"version": version})
    left = {image["version"] for image in cp.must("admin_node_upgrade_overview")["images"]}
    assert not left & set(versions), f"镜像没删掉: {left & set(versions)}"


@pytest.mark.case("U-02")
def test_upgrade_stops_all_then_starts_new_version(cp, uploaded):
    version = uploaded(acc_version())["version"]
    mark = calls_mark()
    request = urllib.request.Request(f"{CP_URL}/admin/events", headers={
        "Authorization": f"Bearer {ADMIN_TOKEN}", "Accept": "text/event-stream",
    })
    with urllib.request.urlopen(request, timeout=30) as stream:
        assert json.loads(stream.readline()[6:]) == {"type": "ready"}
        job = cp.must("admin_node_upgrade_start", {"version": version, "node_ids": NODES})
        finished = None
        got_log = False
        deadline = time.monotonic() + 120
        for line in stream:
            if time.monotonic() >= deadline:
                break
            if not line.startswith(b"data: "):
                continue
            event = json.loads(line[6:])
            if event.get("topic") == "node-upgrade-log" and event.get("id") == job["id"]:
                got_log = True
            if event.get("topic") == "node-upgrades" and event.get("id") is None:
                snapshot = next(j for j in cp.must("admin_node_upgrade_overview")["jobs"] if j["id"] == job["id"])
                if snapshot["status"] in ("succeeded", "failed"):
                    finished = snapshot
            if finished is not None and got_log:
                break
    assert finished is not None and got_log, "管理端未收到升级终态或日志通知"
    log = cp.must("admin_node_upgrade_log", {"job_id": job["id"]})["text"]
    assert finished["status"] == "succeeded", f"{finished}\n{log[-3000:]}"
    assert finished["results"] == {node: "succeeded" for node in NODES}
    assert "镜像签名校验通过" in log and "PLAY RECAP" in log, log[-2000:]
    for node in NODES:
        assert container_image(node) == f"kwork-execution-node:{version}"

    calls = calls_since(mark)
    stops = [i for i, call in enumerate(calls) if call.startswith("stop ")]
    starts = [i for i, call in enumerate(calls) if call.startswith("run -d") and call.endswith(version)]
    assert len(stops) == 2 and len(starts) == 2, calls
    assert max(stops) < min(starts), f"应先把两台都停掉再起新版: {calls}"


@pytest.mark.case("U-03")
def test_broken_version_is_rolled_back(cp, uploaded):
    version = uploaded(acc_version("-broken"))["version"]
    before = {node: container_image(node) for node in NODES}
    job = cp.must("admin_node_upgrade_start", {"version": version, "node_ids": ["node_a"]})
    finished = wait_job(cp, job["id"])
    log = cp.must("admin_node_upgrade_log", {"job_id": job["id"]})["text"]
    assert finished["status"] == "failed" and finished["results"] == {"node_a": "failed"}, finished
    assert "已回滚到" in log, log[-2000:]
    assert {node: container_image(node) for node in NODES} == before


@pytest.mark.case("U-04")
def test_second_upgrade_is_refused_while_one_is_active(cp, uploaded):
    version = uploaded(acc_version())["version"]
    job = cp.must("admin_node_upgrade_start", {"version": version, "node_ids": ["node_b"]})
    try:
        again = cp.admin("admin_node_upgrade_start", {"version": version, "node_ids": ["node_a"]})
        assert again.status == 409 and again.code == "job_active", again.body
        busy = cp.admin("admin_node_image_delete", {"version": version})
        assert busy.status == 409 and busy.code == "image_in_use", busy.body
    finally:
        assert wait_job(cp, job["id"])["status"] == "succeeded"


@pytest.mark.case("U-05")
def test_nodes_report_their_image_version(cp):
    versions = {node["id"]: node.get("server_version") for node in cp.must("admin_node_list")["nodes"]}
    assert versions.get("node_a") == "lab" and versions.get("node_b") == "lab", versions


@pytest.mark.case("U-06")
def test_upgrade_adds_init_even_when_inventory_omits_it(cp, uploaded):
    # lab 靶机 inventory 里 node_b 故意没写 --init（生产漏写过，节点当 PID 1 积满僵尸进程挂掉）。
    version = uploaded(acc_version("-broken"))["version"]
    before = container_image("node_b")
    mark = calls_mark()
    job = cp.must("admin_node_upgrade_start", {"version": version, "node_ids": ["node_b"]})
    finished = wait_job(cp, job["id"])
    assert finished["results"] == {"node_b": "failed"}, finished
    runs = [call for call in calls_since(mark) if call.startswith("run -d")]
    assert [run.rsplit(" ", 1)[-1] for run in runs] == [f"kwork-execution-node:{version}", before], runs
    for run in runs:
        assert "--init" in run.split(), f"docker run 没带 --init: {run}"
