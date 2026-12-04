"""节点安装状态机、接入和凭据边界。"""
import json
from types import SimpleNamespace
from unittest.mock import Mock
import pytest
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from awb_common.config import Settings
from awb_common.node_tokens import NodeTokenSigner
from awb_cp.deployment_crypto import public_key, unseal
from awb_cp.node_install import KEY, NodeInstallService
from awb_cp.node_upgrade import NodeUpgradeError
from awb_cp.service import ControlPlaneService
from test_control_plane import sqlite_control_store

@pytest.fixture
def env(monkeypatch):
    monkeypatch.setenv("AWB_SERVER_VERSION", "1.8.0")
    store = sqlite_control_store()
    core = ControlPlaneService(store, NodeTokenSigner(Ed25519PrivateKey.generate()), Settings(), node_access_ttl_seconds=600, node_admin_ttl_seconds=120)
    upgrades = SimpleNamespace(overview=lambda: {"images": [{"version": "1.8.0", "sha256": "a"*64, "signature": "signed", "size": 512}]})
    call = Mock(return_value={"mode": "subscription", "ready": True, "verify": {"ok": True}})
    api = NodeInstallService(store, upgrades, core, call)
    key = X25519PrivateKey.generate()
    api.claim(public_key(key))
    api.configure(dict(control_url="https://cp.example", mysql_host="mysql.example", mysql_port=3306, mysql_user="provisioner", mysql_source="10.%", mysql_password="db-secret", mysql_ca="CA"))
    params = dict(host="node.example", port=22, username="root", mode="install", password="ssh-secret", private_key="", sudo_password="sudo-secret")
    return SimpleNamespace(api=api, store=store, core=core, key=key, params=params, call=call)

def claim(e):
    return e.api.claim(public_key(e.key))

def progress(e, job, **values):
    return e.api.progress(job["id"], {"lease": job["lease"], **values})

def confirmed(e):
    e.api.start(e.params)
    job = claim(e)
    progress(e, job, status="waiting_fingerprint", fingerprint="SHA256:real")
    e.api.action(dict(job_id=job["id"], action="fingerprint", fingerprint="SHA256:real"))
    job = claim(e)
    if job["mode"] != "install":
        progress(e, job, status="waiting_confirm")
        e.api.action(dict(job_id=job["id"], action="install", confirm=True))
        job = claim(e)
    progress(e, job, step="runtime")
    return job

def test_no_plaintext_credentials_in_db_or_admin_responses(env):
    e = env
    created = e.api.start(e.params)
    for value in ("db-secret", "ssh-secret", "sudo-secret"):
        assert value not in json.dumps(e.api.overview())
        assert value not in json.dumps(e.store.get_platform_setting(KEY))
    job = claim(e)
    assert unseal(e.key, job["sealed"])["password"] == "ssh-secret"
    assert unseal(e.key, job["config"]["sealed"]) == {"mysql_password": "db-secret", "mysql_ca": "CA"}
    assert job["external_tls"] is True
    with pytest.raises(ValueError):
        unseal(X25519PrivateKey.generate(), job["sealed"])
    assert "lease" not in created and "credential_hash" not in created

def test_subscription_checks_both_engines_and_finishes_after_authorization(env):
    e = env
    job = confirmed(e)
    e.api.admit(job["id"], {"lease": job["lease"]})
    assert e.store.authenticate_node_credential(job["node_id"], unseal(e.key, job["sealed"])["node_credential"])
    assert e.api.blocks_assignment(job["node_id"])
    accounts = set()
    e.call.side_effect = lambda _node, method, _params: {
        "mode": "subscription",
        "verify": {"ok": method.split("_", 1)[0] in accounts},
    }
    progress(e, job, status="awaiting_auth", step="engines")
    assert e.api.action(dict(job_id=job["id"], action="check"))["status"] == "awaiting_auth"
    for engine in ("claude", "codex"):
        e.api.action(dict(job_id=job["id"], action="login", engine=engine))
        job = claim(e)
        accounts.add(engine)
        result = e.api.authorized(job["id"], {"lease": job["lease"]})
        if engine == "claude":
            assert result["status"] == "awaiting_auth"
            assert e.api.blocks_assignment(job["node_id"])
    assert result["status"] == "succeeded"
    assert not e.api.blocks_assignment(job["node_id"])
    assert e.store.get_platform_setting(KEY)["jobs"][-1]["sealed"] is None
    assert {c.args[1] for c in e.call.call_args_list} >= {"claude_credential_sync", "claude_credential_verify", "codex_credential_sync", "codex_credential_verify"}

def test_fingerprint_is_the_only_confirmation_for_new_install(env):
    e = env
    e.api.start(e.params)
    job = claim(e)
    with pytest.raises(NodeUpgradeError):
        e.api.action(dict(job_id=job["id"], action="install", confirm=True))
    progress(e, job, status="waiting_fingerprint", fingerprint="SHA256:real")
    with pytest.raises(NodeUpgradeError):
        e.api.action(dict(job_id=job["id"], action="fingerprint", fingerprint="SHA256:wrong"))
    e.api.action(dict(job_id=job["id"], action="fingerprint", fingerprint="SHA256:real"))
    job = claim(e)
    assert job["action"] == "install"
    assert job["fingerprint_approved"]
    assert job["name"] == "node.example"
    assert job["public_url"] == "https://node.example"
    assert job["version"] == "1.8.0"
    with pytest.raises(NodeUpgradeError):
        e.api.action(dict(job_id=job["id"], action="install", confirm=True))

def test_executor_key_pin_and_lease_recovery(env):
    e = env
    with pytest.raises(NodeUpgradeError, match="密钥变化"):
        e.api.claim(public_key(X25519PrivateKey.generate()))
    job = confirmed(e)
    state = e.store.get_platform_setting(KEY)
    state["jobs"][-1]["heartbeat"] = 0
    e.store.set_platform_setting(KEY, state)
    assert claim(e) is None
    e.api.action(dict(job_id=job["id"], action="retry"))
    recovered = claim(e)
    assert recovered["lease"] != job["lease"]
    with pytest.raises(NodeUpgradeError, match="租约"):
        progress(e, job, step="complete")

def test_stop_prevents_admission_and_cleanup_needs_confirmation(env):
    e = env
    job = confirmed(e)
    with pytest.raises(NodeUpgradeError):
        e.api.start(e.params)
    e.api.action(dict(job_id=job["id"], action="stop"))
    assert progress(e, job)["cancel_requested"]
    with pytest.raises(NodeUpgradeError):
        e.api.admit(job["id"], {"lease": job["lease"]})
    progress(e, job, status="stopped")
    with pytest.raises(NodeUpgradeError):
        e.api.action(dict(job_id=job["id"], action="cleanup", confirm=False))
    e.api.action(dict(job_id=job["id"], action="cleanup", confirm=True))
    job = claim(e)
    progress(e, job, status="cleaned")
    assert not e.api.blocks_assignment(job["node_id"])

def test_heartbeat_does_not_consume_auth_code(env):
    e = env
    job = confirmed(e)
    progress(e, job, status="awaiting_auth")
    e.api.action(dict(job_id=job["id"], action="login", engine="claude"))
    job = claim(e)
    e.api.action(dict(job_id=job["id"], action="input", value="one-time-code"))
    assert "one-time-code" not in json.dumps(e.api.overview())
    assert progress(e, job, heartbeat_only=True)["reply"] is None
    assert progress(e, job)["reply"] is None
    params = {"lease": job["lease"]}
    assert unseal(e.key, e.api.take_command(job["id"], params)["reply"]) == "one-time-code"
    assert e.api.take_command(job["id"], params)["reply"] is None

@pytest.mark.parametrize("change", [{"host":"-oProxyCommand=evil"}, {"host":"node;id"}, {"username":"root;id"}, {"port":True}, {"port":65536}, {"host":"https://node.example"}, {"host":"x"*254}, {"password":"x"*4097}, {"password":""}, {"private_key":"key"}, {"mode":"custom"}])
def test_server_field_boundaries(env, change):
    with pytest.raises(NodeUpgradeError):
        env.api.start({**env.params, **change})
    assert env.api.overview()["jobs"] == []

def test_install_version_matches_control_plane(env, monkeypatch):
    monkeypatch.setenv("AWB_SERVER_VERSION", "1.9.0")
    with pytest.raises(NodeUpgradeError, match="同版本"):
        env.api.start(env.params)

def test_adopt_keeps_existing_credential_and_does_not_require_image(env):
    e = env
    node, credential = e.store.create_node(node_id="old_node", name="原有节点", public_url="https://old.example")
    e.api.upgrades = SimpleNamespace(overview=lambda: {"images": []})
    e.params.update(mode="adopt", node_id=node["id"])
    job = confirmed(e)
    with pytest.raises(NodeUpgradeError, match="身份"):
        e.api.admit(job["id"], {"lease": job["lease"], "observed_node_id": "other-node"})
    e.api.admit(job["id"], {"lease": job["lease"], "observed_node_id": "old_node"})
    assert e.store.authenticate_node_credential("old_node", credential)
    assert not e.api.blocks_assignment("old_node")
    assert e.store.get_node("old_node")["public_url"] == "https://old.example"


def test_reconnect_does_not_replace_node_identity(env):
    e = env
    job = confirmed(e)
    before = unseal(e.key, job["sealed"])
    progress(e, job, status="failed", error="SSH auth failed")
    e.api.action(dict(job_id=job["id"], action="reconnect", password="correct-secret", sudo_password="sudo"))
    changed = claim(e)
    assert unseal(e.key, changed["sealed"])["node_credential"] == before["node_credential"]
    assert unseal(e.key, changed["connection"])["password"] == "correct-secret"
    assert "correct-secret" not in json.dumps(e.api.overview())


def test_same_installation_admission_retry_cannot_take_over_another_credential(env):
    e = env
    job = confirmed(e)
    e.api.admit(job["id"], {"lease": job["lease"]})
    with pytest.raises(NodeUpgradeError, match="身份冲突"):
        e.api.admit(job["id"], {"lease": job["lease"], "node_credential": "not-its-credential"})
    credential = unseal(e.key, job["sealed"])["node_credential"]
    e.api.admit(job["id"], {"lease": job["lease"], "node_credential": credential})
    progress(e, job, status="failed")
    e.api.action(dict(job_id=job["id"], action="cleanup", confirm=True))
    job = claim(e)
    progress(e, job, status="cleaned")
    assert e.store.get_node(job["node_id"]) is None


def test_terminal_task_cannot_be_stopped_and_reopened(env):
    e = env
    job = confirmed(e)
    progress(e, job, status="failed")
    e.api.action(dict(job_id=job["id"], action="cleanup", confirm=True))
    job = claim(e)
    progress(e, job, status="cleaned")
    with pytest.raises(NodeUpgradeError):
        e.api.action(dict(job_id=job["id"], action="stop"))

def test_store_assignment_gate_also_blocks_migrations(env):
    from awb_cp.control_store import ConflictError
    e = env
    job = confirmed(e)
    e.api.admit(job["id"], {"lease": job["lease"]})
    user = e.store.create_user(username="alice", password="password-123")
    with pytest.raises(ConflictError, match="部署或引擎"):
        e.store.assign_user(user["id"], job["node_id"])


def test_encrypted_credentials_are_bound_to_installation_target(env, tmp_path):
    from awb_cp.node_installer import Installer, InstallFailure
    e = env
    job = confirmed(e)
    installer = Installer(SimpleNamespace(work_dir=tmp_path, _request=Mock()))
    # 使用本测试的执行器私钥读取服务端封装，不跨密钥解密。
    installer.private = e.key
    assert installer._credentials(job)["password"] == "ssh-secret"
    for key, value in (("host", "other.example"), ("mode", "reinstall"), ("node_id", "other-node")):
        with pytest.raises(InstallFailure, match="目标不一致"):
            installer._credentials({**job, key: value})

def test_installer_http_routes_require_executor_token(env, tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from unittest.mock import patch
    from awb_cp.app import create_control_plane_app
    monkeypatch.setenv("AWB_UPGRADER_TOKEN", "installer-test-token")
    with patch("awb_cp.control_store.ControlStore", return_value=env.store):
        client = TestClient(create_control_plane_app(Settings(role="control-plane", data_dir=tmp_path,
            admin_token="admin-test", control_signing_key_path=tmp_path / "signing.key")))
        for token in ("wrong", "admin-test", ""):
            response = client.post("/upgrader/claim", headers={"Authorization": f"Bearer {token}"}, json={"public_key": public_key(env.key), "wait_sec": 0})
            assert response.status_code == 401
        accepted = client.post("/upgrader/claim", headers={"Authorization": "Bearer installer-test-token"}, json={"public_key": public_key(env.key), "wait_sec": 0})
        assert accepted.status_code == 200 and accepted.json()["result"] is None
        bad_key = client.post("/upgrader/claim", headers={"Authorization": "Bearer installer-test-token"}, json={"public_key": "invalid", "wait_sec": 0})
        assert bad_key.status_code == 400


def test_installer_claim_wakes_when_admin_enqueues(env, tmp_path, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event
    from fastapi.testclient import TestClient
    from awb_cp.app import create_control_plane_app

    monkeypatch.setenv("AWB_UPGRADER_TOKEN", "installer-test-token")
    monkeypatch.setattr("awb_cp.control_store.ControlStore", lambda _: env.store)
    client = TestClient(create_control_plane_app(Settings(
        role="control-plane", data_dir=tmp_path, admin_token="admin-test",
        control_signing_key_path=tmp_path / "signing.key",
    )))
    installs = client.app.state.node_installs
    installs.upgrades = env.api.upgrades
    waiting = Event()
    wait = client.app.state.admin_events.wait

    def notify_wait(topic, version, timeout):
        if topic == "upgrader-work":
            waiting.set()
        return wait(topic, version, timeout)

    monkeypatch.setattr(client.app.state.admin_events, "wait", notify_wait)
    with ThreadPoolExecutor() as pool:
        future = pool.submit(
            client.post, "/upgrader/claim",
            headers={"Authorization": "Bearer installer-test-token"},
            json={"public_key": public_key(env.key), "wait_sec": 5},
        )
        assert waiting.wait(2)
        job = installs.start(env.params)
        response = future.result(timeout=3)
    assert response.json()["result"]["kind"] == "install"
    assert response.json()["result"]["job"]["id"] == job["id"]

def test_gateway_readiness_does_not_require_subscription_login(env):
    e = env
    job = confirmed(e)
    e.api.admit(job["id"], {"lease": job["lease"]})
    desired = e.core.runtime_config()["revision"]
    e.store.heartbeat_node(job["node_id"], config_sync_status="applied",
                           applied_config_revision=desired, metadata={"deployment_ready": True})
    e.call.return_value = {"mode": "gateway", "ready": True, "verify": {"ok": False},
                           "catalog": {"models": [{"id": "test-claude"}]}, "codex_catalog": {"models": []}}
    assert e.api.ready(job["id"], {"lease": job["lease"]})["ready"]
    waiting = e.api.overview()["jobs"][0]
    assert waiting["status"] == "awaiting_auth"
    assert waiting["engines"] == {"claude": True, "codex": False}
    assert waiting["subscription_engines"] == []
    assert e.api.blocks_assignment(job["node_id"])
    e.call.return_value["codex_catalog"]["models"] = [{"id": "test-codex"}]
    finished = e.api.action({"job_id": job["id"], "action": "check"})
    assert finished["engines"] == {"claude": True, "codex": True}
    assert finished["status"] == "succeeded"
    assert not e.api.blocks_assignment(job["node_id"])
    assert not any(c.args[1].endswith("_verify") for c in e.call.call_args_list)


def test_unconfigured_platform_can_recover_after_executor_recreation(env):
    e = env
    state = e.store.get_platform_setting(KEY)
    state["config"] = {}
    e.store.set_platform_setting(KEY, state)
    key = public_key(X25519PrivateKey.generate())
    with pytest.raises(NodeUpgradeError, match="密钥变化"):
        e.api.claim(key)
    e.api.executor_seen = 0
    assert e.api.claim(key) is None
    assert e.store.get_platform_setting(KEY)["executor_key"] == key


def test_platform_https_port_is_applied_and_retired_memory_limit_is_ignored(env):
    e = env
    state = e.store.get_platform_setting(KEY)
    state["config"]["public"].update(node_https_port=8443, node_memory_gb=2)
    e.store.set_platform_setting(KEY, state)
    job = e.api.start({**e.params, "host": "2001:db8::1"})
    assert job["public_url"] == "https://[2001:db8::1]:8443"
    assert "memory_gb" not in claim(e)
    assert "node_memory_gb" not in e.api.overview()["config"]


def test_installation_stopped_before_runtime_cleans_without_host_changes(env):
    e = env
    job = e.api.start(e.params)
    e.api.action(dict(job_id=job["id"], action="stop"))
    cleaned = e.api.action(dict(job_id=job["id"], action="cleanup", confirm=True))
    assert cleaned["status"] == "cleaned"
    assert claim(e) is None


def test_deployment_config_reuses_control_plane_database_and_ca(env, tmp_path):
    ca = tmp_path / "mysql-ca.pem"
    ca.write_text("test CA")
    env.core.settings.mysql_ssl_ca = str(ca)
    env.core.settings.mysql_host = "db.internal"
    env.core.settings.mysql_port = 3307
    configured = env.api.configure({"control_url": "https://cp.example", "mysql_source": "10.%",
                                    "mysql_user": "provisioner", "mysql_password": "test-password"})
    assert configured["config"]["mysql_host"] == "db.internal"
    assert configured["config"]["mysql_port"] == 3307
    env.api.start(env.params)
    assert unseal(env.key, claim(env)["config"]["sealed"])["mysql_ca"] == "test CA"


def test_login_command_wakes_on_admin_reply_under_current_lease(env, tmp_path, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event

    from fastapi.testclient import TestClient
    from awb_cp.app import create_control_plane_app

    job = confirmed(env)
    progress(env, job, status="awaiting_auth")
    env.api.action({"job_id": job["id"], "action": "login", "engine": "claude"})
    job = claim(env)
    monkeypatch.setenv("AWB_UPGRADER_TOKEN", "installer-test-token")
    monkeypatch.setattr("awb_cp.control_store.ControlStore", lambda _: env.store)
    client = TestClient(create_control_plane_app(Settings(
        role="control-plane", data_dir=tmp_path, admin_token="admin-test",
        control_signing_key_path=tmp_path / "signing.key",
    )))
    installs = client.app.state.node_installs
    events = client.app.state.admin_events
    started = Event()
    wait = events.wait

    def observe_wait(topic, version, timeout):
        if topic == "node-deployments":
            started.set()
        return wait(topic, version, timeout)

    monkeypatch.setattr(events, "wait", observe_wait)
    url = f"/upgrader/install/{job['id']}/command"
    headers = {"Authorization": "Bearer installer-test-token"}
    assert client.post(url, headers=headers, json={"lease": "invalid"}).status_code == 409
    with ThreadPoolExecutor() as pool:
        future = pool.submit(client.post, url, headers=headers, json={"lease": job["lease"]})
        assert started.wait(2)
        installs.action({"job_id": job["id"], "action": "input", "value": "authorization-reply"})
        reply = future.result(timeout=3).json()["result"]["reply"]
    assert unseal(env.key, reply) == "authorization-reply"
