from __future__ import annotations
import importlib.util
import io
import json
import os
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock
import pytest
import paramiko
from awb_cp.deployment_crypto import unseal
from awb_cp.node_installer import Installer, InstallFailure, PinnedHost, fingerprint, login_view, private_write

@pytest.fixture
def installer(tmp_path):
    return Installer(SimpleNamespace(work_dir=tmp_path, _request=Mock(return_value={}), _download=Mock()))


def test_shared_mysql_delegates_node_account_creation_and_cleanup(installer, monkeypatch):
    connection = MagicMock()
    cursor = connection.cursor.return_value.__enter__.return_value
    monkeypatch.setattr("awb_cp.node_installer.pymysql.connect", lambda **kwargs: connection)
    monkeypatch.setattr("awb_cp.node_installer.ASSETS", Path(__file__).resolve().parents[2] / "deploy/production/sql")
    owner = Mock()
    monkeypatch.setattr(installer, "_database_owner", owner)
    job = {"id": "1234567890abcdef"}
    config = {"mysql_host": "mysql", "mysql_port": 3306, "mysql_user": "deployer",
              "mysql_source": "192.0.2.%", "mysql_account_routines": True}
    secret = {"mysql_ca": "test CA", "mysql_password": "test login", "db_password": "test node password"}
    cursor.fetchone.return_value = ("bn_1234567890abcdef",)

    installer._database(job, secret, config)
    cursor.execute.assert_any_call(
        "CALL kwork_node_provision.ensure_node_account(%s, %s, %s)",
        (job["id"], config["mysql_source"], secret["db_password"]),
    )
    cursor.reset_mock()
    installer._drop_database(job, secret, config)
    statements = [call.args[0] for call in cursor.execute.call_args_list]
    assert statements[1:] == [
        "CALL kwork_node_provision.drop_node_account(%s, %s)",
        "DROP DATABASE `bn_1234567890abcdef`",
    ]
    assert owner.call_count == 2

@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_login_only_publishes_official_authorization_links(engine):
    source = "https://attacker.example/capture secret_token=do-not-publish\n"
    source += "https://auth.openai.com/codex/device ABCD-EFGH" if engine == "codex" else "https://claude.ai/oauth/authorize?state=once"
    result = login_view(source, engine)
    assert "attacker" not in json.dumps(result)
    assert "do-not-publish" not in json.dumps(result)
    assert result["url"].startswith("https://auth.openai.com" if engine == "codex" else "https://claude.ai")
    if engine == "codex":
        assert result["code"] == "ABCD-EFGH"


def test_changed_host_key_is_refused_before_authentication():
    key = paramiko.RSAKey.generate(1024)
    client = Mock()
    with pytest.raises(InstallFailure, match="指纹变化"):
        PinnedHost("SHA256:not-the-host").missing_host_key(client, "target", key)
    client.get_host_keys.assert_not_called()
    PinnedHost(fingerprint(key)).missing_host_key(client, "target", key)
    client.get_host_keys.return_value.add.assert_called_once()


def test_executor_key_survives_restart_and_files_have_private_permissions(installer):
    again = Installer(installer.upgrader)
    assert again.public == installer.public
    assert (installer.work / "encryption.key").stat().st_mode & 0o777 == 0o600
    assert installer.work.stat().st_mode & 0o777 == 0o700


def test_private_files_do_not_follow_symlinks(tmp_path):
    original = tmp_path / "original"
    original.write_text("keep")
    target = tmp_path / "link"
    target.symlink_to(original)
    with pytest.raises(OSError):
        private_write(target, "replace")
    assert original.read_text() == "keep"


def test_maintenance_record_drops_original_login_password_and_pins_inventory(installer):
    job = dict(node_id="old_node", host="node.example", port=2222, username="devops", fingerprint="SHA256:pin")
    installer._maintenance(job, {})
    installer._persist_maintenance(job, {"password": "temporary-ssh-secret", "sudo_password": "sudo-secret"}, {"container": "kwork-old", "args": ["--memory", "4g", "--env-file", "/etc/kwork/node.env"]})
    path = installer.work / "old_node.json"
    saved = json.loads(path.read_text())
    assert "temporary-ssh-secret" not in path.read_text()
    credentials = unseal(installer.private, saved["credentials"])
    assert credentials["password"] == "" and credentials["sudo_password"] == "sudo-secret"
    inventory = json.loads((installer.work / "inventory.json").read_text())
    node = inventory["all"]["children"]["nodes"]["hosts"]["old_node"]
    assert "old_node.known_hosts" in node["ansible_ssh_args"]
    assert "StrictHostKeyChecking=yes" in node["ansible_ssh_args"]
    assert node["ansible_port"] == 2222
    assert path.stat().st_mode & 0o777 == 0o600
    assert (installer.work / "inventory.json").stat().st_mode & 0o777 == 0o600


def test_corrupt_image_is_never_transferred_or_imported(installer, tmp_path):
    installer.upgrader._download.return_value = "incorrect"
    client = Mock()
    with pytest.raises(InstallFailure, match="哈希"):
        installer._image(client, dict(version="1.8.0", image={"sha256":"expected"}), {})
    client.open_sftp.assert_not_called()
    client.exec_command.assert_not_called()


def test_remote_writer_rejects_symlink_and_sets_owner_mode(tmp_path):
    source = Path(__file__).resolve().parents[2] / "deploy/ansible/install-host.py"
    spec = importlib.util.spec_from_file_location("installation_host_test", source)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    target = tmp_path / "credentials"
    module.write(target, "private", uid=os.getuid(), gid=os.getgid())
    assert target.stat().st_mode & 0o777 == 0o600
    assert target.stat().st_uid == os.getuid()
    link = tmp_path / "link"
    link.symlink_to(target)
    with pytest.raises(ValueError, match="符号链接"):
        module.write(link, "changed")
    assert target.read_text() == "private"


@pytest.mark.parametrize("needs_password", [False, True])
def test_sudo_sends_json_only_after_ready_marker(monkeypatch, needs_password):
    monkeypatch.setattr("awb_cp.node_installer.time.sleep", lambda _: None)
    class Channel:
        def __init__(self):
            self.pending = ([b"kwork-sudo-password:"] if needs_password else []) + [b"kwork-sudo-ready:"]
            self.closed = False
            self.output = b'{"ok":true}'
        def exit_status_ready(self): return not self.pending and self.closed and not self.output
        def recv_stderr_ready(self): return bool(self.pending)
        def recv_stderr(self, n): return self.pending.pop(0)
        def recv_ready(self): return self.closed and bool(self.output)
        def recv(self, n): value, self.output = self.output, b""; return value
        def recv_exit_status(self): return 0
        def shutdown_write(self): self.closed = True
    channel = Channel()
    stdin = Mock(channel=channel)
    client = Mock()
    client.exec_command.return_value = (stdin, SimpleNamespace(channel=channel), Mock())
    result = Installer._exec(client, "sudo -k -S -p prompt sh -c fixed", 'sudo-secret\n{"value":1}')
    sent = [c.args[0] for c in stdin.write.call_args_list]
    assert sent == (["sudo-secret\n"] if needs_password else []) + ['{"value":1}']
    assert json.loads(result) == {"ok": True}

def test_generated_inventory_is_read_by_real_ansible(installer, tmp_path):
    import subprocess
    from awb_cp.node_upgrader import Upgrader
    job = dict(node_id="old_node", host="node.example", port=2222, username="devops", fingerprint="SHA256:pin")
    installer._maintenance(job, {})
    installer._persist_maintenance(job, {}, {"container": "kwork-old", "args": ["--env-file", "/etc/kwork/node.env"]})
    upgrader = Upgrader("https://cp.example", "test-token", tmp_path / "legacy", tmp_path)
    parsed = subprocess.run(["ansible-inventory", "--list"], env=upgrader.ansible_env(), capture_output=True, text=True, timeout=30)
    assert parsed.returncode == 0, parsed.stderr
    hostvars = json.loads(parsed.stdout)["_meta"]["hostvars"]["old_node"]
    assert hostvars["node_container"] == "kwork-old"
    assert hostvars["ansible_port"] == 2222
    assert "old_node.known_hosts" in hostvars["ansible_ssh_args"]


def test_interrupted_empty_database_creation_requires_local_ownership_receipt(installer):
    job = {"id": "a" * 16, "config": {"public": {"mysql_host": "mysql.example", "mysql_port": 3306}}}
    cursor = Mock()
    cursor.fetchall.return_value = ()
    with pytest.raises(InstallFailure, match="不属于本次安装"):
        installer._database_owner(cursor, job, "bn_" + job["id"])
    installer._database_owner(cursor, job, "bn_" + job["id"], creating=True)
    cursor.fetchall.side_effect = [(), ((job["id"],),)]
    installer._database_owner(cursor, job, "bn_" + job["id"])
    assert any("INSERT IGNORE" in call.args[0] for call in cursor.execute.call_args_list)


@pytest.mark.parametrize("domain", ["claude.ai", "claude.com", "console.anthropic.com", "platform.claude.com"])
def test_claude_authorization_url_domains(domain):
    target = f"https://{domain}/cai/oauth/authorize?state=public-state&code=true"
    assert login_view("If the browser did not open, visit: " + target + "\r\nPaste code here", "claude")["url"] == target


def test_osc8_hyperlink_does_not_append_terminal_control_characters():
    target = "https://claude.com/cai/oauth/authorize?state=public-state"
    assert login_view("\x1b]8;;" + target + "\x07Sign in\x1b]8;;\x07", "claude")["url"] == target


@pytest.mark.parametrize("target", ["https://claude.com.attacker.example/authorize", "https://evil-claude.com/authorize", "https://user:password@claude.com/authorize", "http://claude.com/authorize"])
def test_claude_authorization_does_not_publish_untrusted_links(target):
    assert "url" not in login_view(target, "claude")


def test_database_retry_reuses_the_same_database_and_account(installer, monkeypatch):
    created = {"database": False, "account": False}
    cursor = Mock()
    cursor.__enter__ = Mock(return_value=cursor)
    cursor.__exit__ = Mock(return_value=False)
    connection = Mock()
    connection.cursor.return_value = cursor
    job = {"id": "test-install", "config": {"public": {"mysql_host": "mysql.example", "mysql_port": 3306}}}
    config = {**job["config"]["public"], "mysql_user": "provisioner", "mysql_source": "192.0.2.%"}
    secret = {"mysql_ca": "test-ca", "mysql_password": "test-password", "db_password": "node-password"}
    interrupted = False

    def execute(statement, params=None):
        nonlocal interrupted
        statement = statement.lstrip()
        if statement.startswith("SELECT SCHEMA_NAME"):
            cursor.fetchone.return_value = ("bn_test-install",) if created["database"] else None
        elif statement.startswith("SELECT User FROM"):
            cursor.fetchone.return_value = ("bn_test-install",) if created["account"] else None
        elif statement.startswith("CREATE DATABASE"):
            assert not created["database"]
            created["database"] = True
        elif statement.startswith("CREATE USER"):
            assert not created["account"]
            created["account"] = True
        elif statement.startswith("SHOW TABLES"):
            cursor.fetchall.return_value = (("kwork_installation",), ("schema_meta",))
        elif statement.startswith("SELECT id FROM"):
            cursor.fetchall.return_value = ((job["id"],),)
        elif statement.startswith("CREATE TABLE IF NOT EXISTS operators") and not interrupted:
            interrupted = True
            raise OSError("connection lost during schema initialization")

    cursor.execute.side_effect = execute
    monkeypatch.setattr("awb_cp.node_installer.pymysql.connect", lambda **_options: connection)
    monkeypatch.setattr("awb_cp.node_installer.ASSETS", Path(__file__).resolve().parents[2] / "deploy/production/sql")

    with pytest.raises(OSError, match="connection lost"):
        installer._database(job, secret, config)
    db, account = installer._database(job, secret, config)
    assert db == account == "bn_test-install"
    assert created == {"database": True, "account": True}
    assert connection.close.call_count == 2
