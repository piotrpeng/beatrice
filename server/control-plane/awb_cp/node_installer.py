"""SSH 安装执行器。只有本进程持有 X25519/SSH 私钥，控制面只领取结构化结果。"""
from __future__ import annotations

import base64
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shlex
import socket
import ssl
from datetime import datetime, timezone
from cryptography import x509
from cryptography.hazmat.primitives.serialization import load_pem_private_key, PublicFormat
import tarfile
import tempfile
import threading
import time
from typing import Any
from urllib.error import HTTPError
from urllib.parse import urlsplit

import paramiko
import pymysql
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat

from awb_common import json_codec
from awb_cp.deployment_crypto import public_key, seal, unseal
from awb_cp.node_install import host, port, url
from awb_cp.node_upgrade import IMAGE_REPO, load_public_key, verify_signature

ASSETS = Path("/opt/awb/ansible")


class InstallFailure(Exception):
    pass


class Stopped(Exception):
    pass


def private_write(path: Path, content: str | bytes) -> None:
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(path.parent, 0o700)
    fd = os.open(path, os.O_CREAT | os.O_WRONLY | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as stream:
        os.fchmod(stream.fileno(), 0o600)
        stream.write(content.encode() if isinstance(content, str) else content)


def fingerprint(key: paramiko.PKey) -> str:
    return "SHA256:" + base64.b64encode(hashlib.sha256(key.asbytes()).digest()).decode().rstrip("=")


class PinnedHost(paramiko.MissingHostKeyPolicy):
    def __init__(self, expected: str):
        self.expected = expected

    def missing_host_key(self, client, hostname, key):
        if fingerprint(key) != self.expected:
            raise InstallFailure("SSH 主机指纹变化，连接已停止，请核对目标机器")
        client.get_host_keys().add(hostname, key.get_name(), key)


def login_view(output: str, engine: str) -> dict[str, str]:
    # 只发布授权链接、一次性 device code；CLI 的原始终端流永远不进入日志。
    cleaned = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", output)
    domains = {"claude": {"claude.ai", "claude.com", "console.anthropic.com", "platform.claude.com"}, "codex": {"auth.openai.com", "chatgpt.com"}}
    result = {}
    for candidate in re.findall(r"https://[^\s\x00-\x20\x7f-\x9f<>]+", cleaned):
        candidate = candidate.rstrip(').,\"\'')
        parsed = urlsplit(candidate)
        if parsed.hostname in domains[engine] and not parsed.username:
            result["url"] = candidate
            break
    if engine == "codex":
        code = re.search(r"\b[A-Z0-9]{4}-[A-Z0-9]{4,5}\b", cleaned)
        if code:
            result["code"] = code.group(0)
    result["instruction"] = "在浏览器完成授权；页面要求粘贴授权码时，在下方提交。" if engine == "claude" else "打开授权页面，输入一次性验证码，完成后本页会自动更新。"
    return result


def archive_image_ids(path: Path, version: str) -> tuple[str, ...]:
    """只信已验签包里的内容摘要；配置摘要与 OCI 清单摘要是不同的标识。"""
    def small_bytes(archive, name):
        member = archive.getmember(name)
        if not member.isfile() or member.size > 1024 * 1024:
            raise InstallFailure("镜像包元数据格式不正确")
        return archive.extractfile(member).read()

    try:
        with tarfile.open(path) as archive:
            manifest = json_codec.loads(small_bytes(archive, "manifest.json"))
            if not isinstance(manifest, list) or len(manifest) != 1:
                raise InstallFailure("节点镜像包必须只包含一个镜像")
            if manifest[0].get("RepoTags") != [f"{IMAGE_REPO}:{version}"]:
                raise InstallFailure("镜像包内的标签与已签名版本不一致")
            config_bytes = small_bytes(archive, manifest[0]["Config"])
            config = json_codec.loads(config_bytes)
            if (config.get("os"), config.get("architecture")) != ("linux", "amd64"):
                raise InstallFailure("节点镜像必须是 Linux amd64 平台")
            config_id = "sha256:" + hashlib.sha256(config_bytes).hexdigest()
            identities = [config_id]
            if "index.json" in archive.getnames():
                index = json_codec.loads(small_bytes(archive, "index.json"))
                for descriptor in index.get("manifests", []):
                    digest = descriptor.get("digest", "")
                    if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
                        raise InstallFailure("镜像包 OCI 清单摘要格式不正确")
                    blob = small_bytes(archive, "blobs/sha256/" + digest.split(":")[1])
                    if "sha256:" + hashlib.sha256(blob).hexdigest() != digest:
                        raise InstallFailure("镜像包 OCI 清单摘要不一致")
                    if json_codec.loads(blob).get("config", {}).get("digest") == config_id:
                        identities.append(digest)
            return tuple(dict.fromkeys(identities))
    except (KeyError, TypeError, ValueError, AttributeError, tarfile.TarError) as error:
        raise InstallFailure("镜像包缺少有效的镜像配置或清单") from error


class Installer:
    def __init__(self, upgrader: Any):
        self.upgrader = upgrader
        self.request = upgrader._request
        self.work = upgrader.work_dir / "deployment"
        self.work.mkdir(parents=True, mode=0o700, exist_ok=True)
        os.chmod(self.work, 0o700)
        path = self.work / "encryption.key"
        if not path.exists():
            private_write(path, X25519PrivateKey.generate().private_bytes(Encoding.Raw, PrivateFormat.Raw, NoEncryption()))
        self.private = X25519PrivateKey.from_private_bytes(path.read_bytes())
        self.public = public_key(self.private)
        self.thread: threading.Thread | None = None

    def busy(self) -> bool:
        return self.thread is not None and self.thread.is_alive()

    def start(self, job: dict[str, Any]) -> None:
        self.thread = threading.Thread(target=self.run, args=(job,), daemon=True)
        self.thread.start()

    def _progress(self, job, **fields):
        return self.request("POST", f"/upgrader/install/{job['id']}/progress", {"lease": job["lease"], **fields})

    def _credentials(self, job):
        if job.get("sealed"):
            credentials = unseal(self.private, job["sealed"])
            if any(job.get(k) != v for k, v in credentials.pop("binding").items()):
                raise InstallFailure("任务参数与已授权的安装目标不一致，已停止连接")
        else:
            saved = self.work / f"{job['node_id']}.json"
            if not saved.exists():
                raise InstallFailure("执行器缺少此机器的维护记录，请重新填写连接信息")
            record = json_codec.loads(saved.read_text())
            if any(record[k] != job[k] for k in ("host", "port", "username", "fingerprint")):
                raise InstallFailure("维护记录与目标机器不一致")
            credentials = unseal(self.private, record["credentials"])
        if job.get("connection"):
            credentials.update(unseal(self.private, job["connection"]))
        return credentials

    def _connect(self, job, credentials):
        host(job["host"]); port(job["port"]); url(job["public_url"], "节点地址", https=job["mode"] != "adopt")
        client = paramiko.SSHClient()
        client.set_missing_host_key_policy(PinnedHost(job["fingerprint"]))
        options = {}
        if credentials.get("private_key"):
            for cls in (paramiko.Ed25519Key, paramiko.RSAKey, paramiko.ECDSAKey):
                try:
                    options["pkey"] = cls.from_private_key(io.StringIO(credentials["private_key"]), password=credentials.get("passphrase") or None)
                    break
                except paramiko.SSHException:
                    continue
            if not options:
                raise InstallFailure("SSH 私钥或私钥口令不正确")
        else:
            options["password"] = credentials.get("password")
        try:
            client.connect(job["host"], port=job["port"], username=job["username"], look_for_keys=False, allow_agent=False,
                           timeout=15, auth_timeout=20, banner_timeout=20, **options)
        except paramiko.AuthenticationException as exc:
            raise InstallFailure("SSH 登录失败，请核对账号和凭据") from exc
        return client

    @staticmethod
    def _exec(client, command, data: str | bytes = b"", timeout=1800):
        stdin, stdout, stderr = client.exec_command(command, timeout=timeout)
        # sudo 可能免密，也可能要求密码。看到真实 prompt 才发送密码，看到
        # root 包装器的 ready 标记才发送 JSON，避免密码被 python 当成 JSON。
        if command.startswith("sudo -k -S"):
            password, _, payload = str(data).partition("\n")
            pending = bytearray()
            deadline = time.monotonic() + 30
            while b"kwork-sudo-ready:" not in pending:
                if time.monotonic() > deadline:
                    raise InstallFailure("sudo 提权失败，请核对权限与 sudo 密码")
                if stdout.channel.recv_stderr_ready():
                    pending.extend(stdout.channel.recv_stderr(4096))
                    if b"kwork-sudo-password:" in pending:
                        stdin.write(password + "\n")
                        stdin.flush()
                        pending.clear()
                if b"kwork-sudo-ready:" not in pending and stdout.channel.exit_status_ready():
                    raise InstallFailure("sudo 提权失败，请核对权限与 sudo 密码")
                time.sleep(0.02)
            data = payload
        if data:
            stdin.write(data)
            stdin.flush()
        stdin.channel.shutdown_write()
        # 两条流并行消耗，避免 apt/docker 输出填满管道后互相等待。
        channel = stdout.channel
        output = bytearray()
        deadline = time.monotonic() + timeout
        while not channel.exit_status_ready() or channel.recv_ready() or channel.recv_stderr_ready():
            if time.monotonic() > deadline:
                channel.close()
                raise InstallFailure("远程步骤超时，请重试")
            if channel.recv_ready():
                output.extend(channel.recv(65536))
                if len(output) > 2 * 1024 * 1024:
                    del output[:-2 * 1024 * 1024]
            if channel.recv_stderr_ready():
                channel.recv_stderr(65536)  # 不保存可能带凭据的 stderr。
            time.sleep(0.02)
        if channel.recv_exit_status() != 0:
            raise InstallFailure("远程步骤执行失败，请检查当前步骤后重试")
        return output.decode("utf-8", "replace")

    def _sudo(self, job, credentials, command):
        return command if job["username"] == "root" else "sudo -k -S -p 'kwork-sudo-password:' sh -c " + shlex.quote("printf 'kwork-sudo-ready:' >&2; exec " + command)

    def _data(self, job, credentials, data=""):
        return (credentials.get("sudo_password", "") + "\n" if job["username"] != "root" else "") + data

    def _remote(self, client, job, credentials, step, **values):
        script = (ASSETS / "install-host.py").read_text()
        command = self._sudo(job, credentials, "python3 -c " + shlex.quote(script))
        result = self._exec(client, command, self._data(job, credentials, json.dumps({"job": job, "step": step, **values})))
        payload = json_codec.loads(result)
        if payload.get("error"):
            raise InstallFailure(str(payload["error"]))
        return payload

    def _inspect(self, client, job, credentials):
        script = "set -eu; . /etc/os-release; printf '%s\\n' \"$ID\"; uname -m; awk '/MemTotal/ {print int($2/1048576)}' /proc/meminfo; df -Pk / | awk 'NR==2 {print int($4/1048576)}'; id -u"
        parts = self._exec(client, self._sudo(job, credentials, "sh -c " + shlex.quote(script)), self._data(job, credentials)).splitlines()
        if len(parts) != 5 or parts[0] not in ("ubuntu", "debian") or parts[1] != "x86_64" or parts[4] != "0":
            raise InstallFailure("首期仅支持具备 root/sudo 权限的 Ubuntu / Debian x86_64 专用机器")
        if int(parts[2]) < 2 or int(parts[3]) < 12:
            raise InstallFailure("资源不足：宿主总内存至少 2 GB，磁盘至少空余 12 GB")
        sockets = self._exec(client, "awk 'NR>1 && $4==\"0A\" {print $2}' /proc/net/tcp /proc/net/tcp6").splitlines()
        occupied = {int(line.rsplit(":", 1)[1], 16) for line in sockets if ":" in line}
        listen_port = urlsplit(job["public_url"]).port or 443
        reserved_ports = {8788} if job.get("external_tls") else {8788, listen_port}
        if job["mode"] == "install" and occupied.intersection(reserved_ports):
            marker = shlex.quote(f"/etc/kwork/nodes/{job['node_id']}/installation.json")
            command = "sh -c " + shlex.quote(f"if test -f {marker}; then cat {marker}; else echo '{{}}'; fi")
            owner = self._exec(client, self._sudo(job, credentials, command), self._data(job, credentials))
            if json_codec.loads(owner) != {"job_id": job["id"], "node_id": job["node_id"]}:
                raise InstallFailure("节点服务端口或 HTTPS 端口已占用，请换一台专用机器")
        if job["mode"] == "reinstall" and job.get("external_tls"):
            vhost = shlex.quote(f"/etc/nginx/conf.d/kwork-{job['node_id']}.conf")
            active = self._exec(client, self._sudo(job, credentials, f"sh -c 'if test -f {vhost}; then echo managed; fi'"), self._data(job, credentials))
            if active.strip() == "managed":
                raise InstallFailure("该节点仍由旧部署管理 HTTPS，请先迁移到现有 HTTPS 入口再重装")
        config = job["config"].get("public", {})
        for hostname, target_port in (() if job["mode"] == "adopt" else ((config["mysql_host"], config["mysql_port"]), (urlsplit(config["control_url"]).hostname, urlsplit(config["control_url"]).port or (443 if config["control_url"].startswith("https") else 80)))):
            # 宿主到 CP/MySQL 的 TCP 连通性，通过 shell 的 bash TCP 内建检测，不依赖 nc/python。
            command = "timeout 10 bash -c " + shlex.quote(f"exec 3<>/dev/tcp/{hostname}/{target_port}")
            self._exec(client, command, timeout=15)
        return {"system": parts[0], "architecture": parts[1], "memory_gb": int(parts[2]), "disk_free_gb": int(parts[3]),
                "changes": "核验已有节点并加入统一维护，保留容器、数据库和登录。" if job["mode"] == "adopt" else "安装 Docker，配置 AppArmor/userns、独立数据库和节点容器。"}

    def _maintenance(self, job, credentials):
        path = self.work / f"{job['node_id']}.key"
        if not path.exists():
            buffer = io.StringIO()
            paramiko.RSAKey.generate(3072).write_private_key(buffer)
            private_write(path, buffer.getvalue())
        key = paramiko.RSAKey.from_private_key_file(str(path))
        return "ssh-rsa " + key.get_base64() + " kwork-node-maintenance"

    def _persist_maintenance(self, job, credentials, run):
        original = {"sudo_password": credentials.get("sudo_password", "")}
        original.update(private_key=(self.work / f"{job['node_id']}.key").read_text(), password="", passphrase="")
        private_write(self.work / f"{job['node_id']}.json", json.dumps({"host": job["host"], "port": job["port"], "username": job["username"],
            "fingerprint": job["fingerprint"], "credentials": seal(self.public, original), "run": run}))
        self._sync_inventory()

    def _sync_inventory(self):
        # 动态清单由执行器写入，不允许 CP 提交原始 Docker 参数。
        hosts = {}
        for file in self.work.glob("*.json"):
            if file.name == "inventory.json":
                continue
            item = json_codec.loads(file.read_text())
            node_id = file.stem
            creds = unseal(self.private, item["credentials"])
            hostname = item["host"] if item["port"] == 22 else f"[{item['host']}]:{item['port']}"
            hosts[node_id] = {"ansible_host": item["host"], "ansible_port": item["port"], "ansible_user": item["username"],
                 "ansible_private_key_file": str(self.work / f"{node_id}.key"), "ansible_become": item["username"] != "root",
                 "ansible_become_password": creds.get("sudo_password", ""),
                 "ansible_ssh_args": "-o StrictHostKeyChecking=yes -o UserKnownHostsFile=" + shlex.quote(str(self.work / f"{node_id}.known_hosts")),
                 "node_container": item["run"]["container"], "node_run_args": shlex.join(item["run"]["args"])}
        private_write(self.work / "inventory.json", json.dumps({"all": {"children": {"nodes": {"hosts": hosts}}}}))

    def _validate_tls(self, job, secret):
        certificate = x509.load_pem_x509_certificate(secret["tls_cert"].encode())
        private = load_pem_private_key(secret["tls_key"].encode(), password=None)
        cert_pub = certificate.public_key().public_bytes(Encoding.DER, PublicFormat.SubjectPublicKeyInfo)
        if private.public_key().public_bytes(Encoding.DER, PublicFormat.SubjectPublicKeyInfo) != cert_pub:
            raise InstallFailure("TLS 证书和私钥不匹配")
        now = datetime.now(timezone.utc)
        if not certificate.not_valid_before_utc <= now <= certificate.not_valid_after_utc:
            raise InstallFailure("TLS 证书尚未生效或已过期")
        extension = certificate.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
        names = [("DNS", value) for value in extension.get_values_for_type(x509.DNSName)]
        names += [("IP Address", str(value)) for value in extension.get_values_for_type(x509.IPAddress)]
        try:
            ssl.match_hostname({"subjectAltName": names}, urlsplit(job["public_url"]).hostname)
        except ssl.CertificateError as error:
            raise InstallFailure("平台证书未覆盖节点地址，请使用受信任的主机名连接") from error

    def _database_owner(self, cursor, job, database, *, creating=False):
        # MySQL DDL 不能事务回滚。执行器先持久记下创建意图；在进程恰好死在
        # CREATE DATABASE / 写入归属标记之间时，只接续一个空库或空标记表。
        ledger = self.work / f"database-{job['id']}.owner"
        expected = {"job_id": job["id"], "database": database,
                    "host": job["config"]["public"]["mysql_host"], "port": job["config"]["public"]["mysql_port"]}
        if creating:
            private_write(ledger, json.dumps(expected))
            return
        cursor.execute(f"SHOW TABLES FROM `{database}`")
        tables = {row[0] for row in cursor.fetchall()}
        if tables <= {"kwork_installation"} and ledger.exists() and json_codec.loads(ledger.read_text()) == expected:
            cursor.execute(f"CREATE TABLE IF NOT EXISTS `{database}`.kwork_installation (id VARCHAR(32) PRIMARY KEY)")
            cursor.execute(f"INSERT IGNORE INTO `{database}`.kwork_installation VALUES (%s)", (job["id"],))
        if "kwork_installation" not in tables and not ledger.exists():
            raise InstallFailure("数据库不属于本次安装，已停止")
        cursor.execute(f"SELECT id FROM `{database}`.kwork_installation")
        if cursor.fetchall() != ((job["id"],),):
            raise InstallFailure("数据库不属于本次安装，已停止")

    def _drop_database(self, job, secret, config):
        database = "bn_" + job["id"]
        ca = self.work / f"{job['id']}.mysql-ca.pem"
        private_write(ca, secret["mysql_ca"])
        connection = pymysql.connect(host=config["mysql_host"], port=config["mysql_port"], user=config["mysql_user"],
            password=secret["mysql_password"], ssl_ca=str(ca), ssl_verify_cert=True, connect_timeout=15, read_timeout=60, write_timeout=60, autocommit=True)
        try:
            with connection.cursor() as cursor:
                cursor.execute("SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME=%s", (database,))
                if cursor.fetchone():
                    self._database_owner(cursor, job, database)
                    if config.get("mysql_account_routines"):
                        cursor.execute("CALL kwork_node_provision.drop_node_account(%s, %s)", (job["id"], config["mysql_source"]))
                    cursor.execute(f"DROP DATABASE `{database}`")
                    if not config.get("mysql_account_routines"):
                        cursor.execute("DROP USER IF EXISTS %s@%s", (database, config["mysql_source"]))
        finally:
            connection.close()
            ca.unlink(missing_ok=True)

    def _database(self, job, secret, config):
        database = "bn_" + job["id"]
        user = "bn_" + job["id"]
        ca = self.work / f"{job['id']}.mysql-ca.pem"
        private_write(ca, secret["mysql_ca"])
        connection = pymysql.connect(host=config["mysql_host"], port=config["mysql_port"], user=config["mysql_user"],
            password=secret["mysql_password"], ssl_ca=str(ca), ssl_verify_cert=True, connect_timeout=15, read_timeout=60, write_timeout=60, autocommit=True)
        try:
            with connection.cursor() as cursor:
                cursor.execute("SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME=%s", (database,))
                exists = cursor.fetchone()
                if not exists:
                    self._database_owner(cursor, job, database, creating=True)
                    cursor.execute(f"CREATE DATABASE `{database}` CHARACTER SET utf8mb4")
                    cursor.execute(f"CREATE TABLE `{database}`.kwork_installation (id VARCHAR(32) PRIMARY KEY)")
                    cursor.execute(f"INSERT INTO `{database}`.kwork_installation VALUES (%s)", (job["id"],))
                else:
                    self._database_owner(cursor, job, database)
                if config.get("mysql_account_routines"):
                    cursor.execute("CALL kwork_node_provision.ensure_node_account(%s, %s, %s)",
                                   (job["id"], config["mysql_source"], secret["db_password"]))
                else:
                    cursor.execute("SELECT User FROM mysql.user WHERE User=%s AND Host=%s", (user, config["mysql_source"]))
                    if not cursor.fetchone():
                        cursor.execute("CREATE USER %s@%s IDENTIFIED BY %s REQUIRE SSL", (user, config["mysql_source"], secret["db_password"]))
                    cursor.execute(f"GRANT ALL PRIVILEGES ON `{database}`.* TO %s@%s", (user, config["mysql_source"]))
                cursor.execute(f"USE `{database}`")
                sql = (ASSETS / "init-schema-node.sql").read_text()
                sql = "\n".join(line for line in sql.splitlines() if not line.lstrip().startswith("--"))
                for statement in sql.split(";"):
                    if statement.strip():
                        cursor.execute(statement)
            return database, user
        finally:
            connection.close()
            ca.unlink(missing_ok=True)

    def _image(self, client, job, credentials):
        with tempfile.TemporaryDirectory(dir=self.work) as folder:
            image = Path(folder) / "node.tar"
            digest = self.upgrader._download(job["version"], image)
            if digest != job["image"]["sha256"]:
                raise InstallFailure("节点镜像哈希不匹配")
            verify_signature(load_public_key(), job["version"], digest, job["image"]["signature"])
            identities = archive_image_ids(image, job["version"])

            def resolve_installed():
                # Docker 使用的实际不可变 ID 由存储后端决定，必须属于已验签包。
                probe = ("for image in " + shlex.join(identities) + "; do "
                    "docker image inspect --format '{{.Id}} {{.Os}} {{.Architecture}}' \"$image\" 2>/dev/null && exit 0; done; exit 0")
                result = self._exec(client, self._sudo(job, credentials, "sh -c " + shlex.quote(probe)), self._data(job, credentials)).strip()
                if not result:
                    return None
                fields = result.split()
                if len(fields) != 3 or fields[0] not in identities or fields[1:] != ["linux", "amd64"]:
                    raise InstallFailure("镜像导入后身份或平台不一致")
                return fields[0]

            installed = resolve_installed()
            if installed:
                return installed
            remote_dir = self._exec(client, "mktemp -d /tmp/kwork-install-XXXXXXXX").strip()
            if not re.fullmatch(r"/tmp/kwork-install-[A-Za-z0-9]+", remote_dir):
                raise InstallFailure("不能准备镜像传输目录")
            remote = remote_dir + "/node.tar"
            try:
                with client.open_sftp() as sftp:
                    sftp.put(str(image), remote)
                command = f"test \"$(sha256sum {shlex.quote(remote)} | cut -d ' ' -f 1)\" = {shlex.quote(digest)} && docker load -i {shlex.quote(remote)} >/dev/null"
                self._exec(client, self._sudo(job, credentials, "sh -c " + shlex.quote(command)), self._data(job, credentials))
                installed = resolve_installed()
                if not installed:
                    raise InstallFailure("镜像导入后找不到包内对应的 Linux amd64 镜像")
                return installed
            finally:
                self._exec(client, "rm -f " + shlex.quote(remote) + "; rmdir " + shlex.quote(remote_dir))

    def _login(self, client, job, credentials):
        engine = job["engine"]
        record = self.work / f"{job['node_id']}.json"
        container = json_codec.loads(record.read_text())["run"]["container"]
        # Codex 认证目录必须与节点刷新凭据时读的 /codex-login 一致。
        directory = "/codex-login"
        if engine == "codex":
            probe = "from awb_common.engine.codex_auth import auth_json_path; print(auth_json_path().parent)"
            directory = self._exec(client, self._sudo(job, credentials, shlex.join(["docker", "exec", container, "python", "-c", probe])), self._data(job, credentials)).strip()
            if not directory.startswith("/") or "\n" in directory:
                raise InstallFailure("节点认证目录不正确")
        command = ["docker", "exec", "-i", "-e", "BROWSER=false", "-e", f"CODEX_HOME={directory}", container]
        command += ["claude", "auth", "login"] if engine == "claude" else ["/opt/awb/codex/packages/standalone/current/codex", "login", "--device-auth"]
        channel = client.get_transport().open_session()
        channel.get_pty(width=8192)
        channel.exec_command(self._sudo(job, credentials, shlex.join(command)))
        output, last = "", None
        cancelled = threading.Event()
        stop = threading.Event()
        command_errors = []

        def commands() -> None:
            try:
                while not stop.is_set():
                    command = self.request("POST", f"/upgrader/install/{job['id']}/command",
                                           {"lease": job["lease"]}, timeout=25)
                    if stop.is_set():
                        return
                    if command.get("cancel_requested"):
                        cancelled.set()
                        channel.send("\x03")
                        channel.close()
                        return
                    if reply := command.get("reply"):
                        channel.send(unseal(self.private, reply) + "\n")
            except Exception as error:
                if not stop.is_set():
                    command_errors.append(error)
                    channel.close()

        thread = threading.Thread(target=commands, daemon=True)
        thread.start()
        deadline = time.monotonic() + 900
        try:
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise InstallFailure("授权超过 15 分钟，请重新发起授权")
                channel.settimeout(remaining)
                try:
                    incoming = channel.recv(65536)
                except TimeoutError:
                    raise InstallFailure("授权超过 15 分钟，请重新发起授权") from None
                if cancelled.is_set():
                    raise Stopped()
                if command_errors:
                    raise InstallFailure("控制面连接中断，请恢复网络后重试") from command_errors[0]
                if not incoming:
                    break
                output = (output + incoming.decode("utf-8", "replace"))[-65536:]
                if "kwork-sudo-password:" in output:
                    channel.send(credentials.get("sudo_password", "") + "\n")
                    output = output.split("kwork-sudo-password:", 1)[-1]
                view = login_view(output, engine)
                if view != last:
                    self._progress(job, step="engines", login=view)
                    last = view
            if channel.recv_exit_status() != 0:
                raise InstallFailure("引擎授权未完成，请确认账号授权和节点出网后重试")
        finally:
            stop.set()
            channel.close()
        self.request("POST", f"/upgrader/install/{job['id']}/authorized", {"lease": job["lease"]}, timeout=120)

    def run(self, job):
        if not re.fullmatch(r"[a-f0-9]{16}", job.get("id", "")) or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", job.get("node_id", "")):
            return
        stop = threading.Event()
        cancelled = threading.Event()
        heartbeat_error = []
        def heartbeat():
            while not stop.wait(5):
                try:
                    if self._progress(job, heartbeat_only=True).get("cancel_requested"):
                        cancelled.set()
                except Exception as exc:
                    heartbeat_error.append(type(exc).__name__)
        thread = threading.Thread(target=heartbeat, daemon=True)
        thread.start()
        client = None
        try:
            def stage(step):
                if cancelled.is_set():
                    raise Stopped()
                if heartbeat_error:
                    raise InstallFailure("控制面连接中断，请恢复网络后重试")
                self._progress(job, step=step)
            stage("connect")
            if not job.get("fingerprint_approved"):
                with socket.create_connection((host(job["host"]), port(job["port"])), timeout=15) as sock:
                    transport = paramiko.Transport(sock)
                    try:
                        transport.start_client(timeout=15)
                        found = fingerprint(transport.get_remote_server_key())
                    finally:
                        transport.close()
                self._progress(job, status="waiting_fingerprint", fingerprint=found)
                return
            credentials = self._credentials(job)
            client = self._connect(job, credentials)
            if job["action"] == "inspect":
                stage("inspect")
                if job["mode"] != "adopt" and not job.get("external_tls"):
                    self._validate_tls(job, unseal(self.private, job["config"]["sealed"]))
                report = self._inspect(client, job, credentials)
                self._progress(job, status="waiting_confirm", report=report)
                return
            if job["action"] == "login":
                self._login(client, job, credentials)
                return
            if job["action"] == "cleanup":
                secret = unseal(self.private, job["config"]["sealed"])
                self._remote(client, job, credentials, "cleanup")
                self._drop_database(job, secret, job["config"]["public"])
                self._progress(job, status="cleaned")
                for suffix in (".json", ".key", ".known_hosts"):
                    (self.work / f"{job['node_id']}{suffix}").unlink(missing_ok=True)
                (self.work / f"database-{job['id']}.owner").unlink(missing_ok=True)
                self._sync_inventory()
                return
            if job["mode"] == "adopt":
                stage("configure")
                run = self._remote(client, job, credentials, "adopt")
                self.request("POST", f"/upgrader/install/{job['id']}/admit", {"lease": job["lease"], "observed_node_id": run["observed_node_id"]})
                maintenance = self._maintenance(job, credentials)
                self._remote(client, job, credentials, "maintenance", maintenance_key=maintenance)
                peer = client.get_transport().get_remote_server_key()
                hostname = job["host"] if job["port"] == 22 else f"[{job['host']}]:{job['port']}"
                private_write(self.work / f"{job['node_id']}.known_hosts", f"{hostname} {peer.get_name()} {peer.get_base64()}\n")
                self._persist_maintenance(job, credentials, run)
                self.request("POST", f"/upgrader/install/{job['id']}/ready", {"lease": job["lease"]}, timeout=140)
                return
            stage("inspect")
            if not job.get("external_tls"):
                self._validate_tls(job, unseal(self.private, job["config"]["sealed"]))
            self._inspect(client, job, credentials)
            stage("runtime")
            self._exec(client, self._sudo(job, credentials, "sh -c 'command -v python3 >/dev/null || (apt-get update && apt-get install -y python3)'"), self._data(job, credentials))
            self._remote(client, job, credentials, "claim")
            maintenance = self._maintenance(job, credentials)
            self._remote(client, job, credentials, "runtime", guard=(ASSETS / "kwork-apparmor-guard").read_text(),
                         guard_unit=(ASSETS / "kwork-apparmor-guard.service").read_text())
            self._remote(client, job, credentials, "maintenance", maintenance_key=maintenance)
            peer = client.get_transport().get_remote_server_key()
            hostname = job["host"] if job["port"] == 22 else f"[{job['host']}]:{job['port']}"
            private_write(self.work / f"{job['node_id']}.known_hosts", f"{hostname} {peer.get_name()} {peer.get_base64()}\n")
            stage("image")
            image_id = self._image(client, job, credentials)
            secret = {**unseal(self.private, job["config"]["sealed"]), **credentials}
            config = job["config"]["public"]
            stage("database")
            database, db_user = self._database(job, secret, config)
            stage("configure")
            admitted = self.request("POST", f"/upgrader/install/{job['id']}/admit", {"lease": job["lease"], "node_credential": credentials["node_credential"]})
            fields = ("db_password", "mysql_ca", "node_credential", "admin_token")
            if not job.get("external_tls"):
                fields += ("tls_cert", "tls_key")
            self._remote(client, job, credentials, "configure", config=config, secrets={key: secret[key] for key in fields},
                         database=database, db_user=db_user, public_key=admitted["public_key"])
            stage("start")
            run = self._remote(client, job, credentials, "start", image_id=image_id)
            # 重试 start 已有容器时也读取 run.json；文件在容器启动前写，防止中断丢失维护信息。
            if "args" not in run:
                raw = self._exec(client, self._sudo(job, credentials, "cat " + shlex.quote(f"/etc/kwork/nodes/{job['node_id']}/run.json")), self._data(job, credentials))
                run = json_codec.loads(raw)
            self._persist_maintenance(job, credentials, run)
            deadline = time.monotonic() + 300
            while time.monotonic() < deadline:
                stage("register")
                try:
                    self.request("POST", f"/upgrader/install/{job['id']}/ready", {"lease": job["lease"]}, timeout=140)
                    return
                except HTTPError as error:
                    if error.code != 409:
                        raise
                    code = json_codec.loads(error.read()).get("code")
                    if code == "install_cancelled":
                        raise Stopped() from None
                    if code != "node_not_ready":
                        raise
            raise InstallFailure("节点五分钟内未就绪，请检查对外地址、证书、网络和数据库连接后重试")
        except Stopped:
            self._progress(job, status="stopped", error="任务已停止；已创建的资源保留，可确认后清理")
        except Exception as exc:
            message = str(exc) if isinstance(exc, InstallFailure) else f"当前步骤未完成（{type(exc).__name__}），请核对连接或部署配置后重试"
            try:
                self._progress(job, status="failed", error=message)
            except Exception:
                pass  # 网络恢复后租约超时由控制面标为中断。
        finally:
            stop.set()
            thread.join(timeout=6)
            if client:
                client.close()
