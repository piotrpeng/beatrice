"""真实 SSH 节点安装。靶机必须是独立、可清空的测试 VM，不能使用常驻 lab 宿主。"""
from __future__ import annotations
import json
import os
import time
import pytest
from bridge import ClaudeBridge, pick_cheap_model
from lab import Cp, TmpAccount, acc_name, fake

pytestmark = [pytest.mark.weekly, pytest.mark.slow(1200)]


def wait_job(cp, job_id, expected, timeout=900, *, forbidden=()):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = cp.must("admin_node_install_overview")
        job = next(j for j in result["jobs"] if j["id"] == job_id)
        if job["status"] in expected:
            return job
        assert job["status"] not in ("failed", "stopped", *forbidden), f"安装步骤 {job['step']} 未完成：{job.get('error')}"
        time.sleep(2)
    raise AssertionError(f"节点安装任务 {job_id} 未在 {timeout} 秒内完成")


@pytest.fixture
def installed_node(cp: Cp):
    raw = os.environ.get("ACC_NODE_INSTALL_SPEC")
    expected_fingerprint = os.environ.get("ACC_NODE_INSTALL_FINGERPRINT")
    if not raw or not expected_fingerprint:
        pytest.skip("缺少独立安装靶机：需要 ACC_NODE_INSTALL_SPEC 和 ACC_NODE_INSTALL_FINGERPRINT；本项未验收")
    spec = json.loads(raw)
    overview = cp.must("admin_node_install_overview")
    assert overview["configured"] and overview["executor_online"], "测试控制面尚未配置节点部署或执行器未连接"
    assert not any(j["status"] in ("queued", "running", "waiting_fingerprint", "waiting_confirm", "awaiting_auth") for j in overview["jobs"]), "另有未完成节点部署，不能占用执行器"
    fields = ("host", "port", "username", "password", "private_key", "passphrase", "sudo_password")
    job = cp.must("admin_node_install_start", {**{key: spec[key] for key in fields if key in spec}, "mode": "install"})
    try:
        current = wait_job(cp, job["id"], {"waiting_fingerprint"})
        assert current["fingerprint"] == expected_fingerprint, "靶机 SSH 主机指纹不匹配，禁止继续安装"
        cp.must("admin_node_install_action", {"job_id": job["id"], "action": "fingerprint", "fingerprint": expected_fingerprint})
        done = wait_job(cp, job["id"], {"succeeded"}, forbidden=("waiting_confirm", "awaiting_auth"))
        assert done["engines"] == {"claude": True, "codex": True}
        yield done
    finally:
        current = next(j for j in cp.must("admin_node_install_overview")["jobs"] if j["id"] == job["id"])
        if current["status"] in ("running", "queued", "waiting_fingerprint", "waiting_confirm", "awaiting_auth"):
            cp.must("admin_node_install_action", {"job_id": job["id"], "action": "stop"})
            current = wait_job(cp, job["id"], {"stopped"})
        if current["status"] != "cleaned":
            cp.must("admin_node_install_action", {"job_id": job["id"], "action": "cleanup", "confirm": True})
            wait_job(cp, job["id"], {"cleaned"})
        assert job["node_id"] not in {n["id"] for n in cp.must("admin_node_list")["nodes"]}


@pytest.mark.case("U-07")
def test_new_node_installs_and_reports_ready(cp: Cp, installed_node):
    node = next(n for n in cp.must("admin_node_list")["nodes"] if n["id"] == installed_node["node_id"])
    assert node["status"] == "online"
    assert node["public_url"] == installed_node["public_url"]
    assert node["server_version"] == installed_node["version"]
    account = TmpAccount(cp, node["id"])
    try:
        assigned = account.login()
        assert assigned.url == node["public_url"]
        name = acc_name("node-turn")
        assigned.must("workspace_create", {"name": name})
        try:
            cwd = assigned.must("whoami")["personal_root"] + "/workspaces/" + name
            bridge = ClaudeBridge(assigned.url, assigned.token)
            try:
                bridge.hello()
                bridge.start(session_id=acc_name("sess"), cwd=cwd, model=pick_cheap_model(assigned, "claude-code"),
                             permission_mode="default",
                             extra_options={"pathToClaudeCodeExecutable": "/usr/local/bin/claude"})
                bridge.send_text(fake({"text": "KWORK_NODE_READY"}))
                result = bridge.drain_turn(timeout=90)
                assert "KWORK_NODE_READY" in result["text"], result["text"]
                bridge.close_query()
            finally:
                bridge.close()
        finally:
            assigned.must("workspace_delete", {"name": name, "confirm_name": name})
    finally:
        account.delete()


@pytest.mark.case("C-15")
def test_installed_node_requires_disabled_before_delete(cp: Cp, installed_node):
    node_id = installed_node["node_id"]
    denied = cp.admin("admin_node_delete", {"node_id": node_id})
    assert not denied.ok and denied.code == "conflict", denied.body
    cp.must("admin_node_update", {"node_id": node_id, "status": "disabled"})
    cp.must("admin_node_delete", {"node_id": node_id})
    assert node_id not in {n["id"] for n in cp.must("admin_node_list")["nodes"]}
    denied = cp.admin("admin_node_delete", {"node_id": node_id})
    assert not denied.ok and denied.code == "not_found", denied.body
