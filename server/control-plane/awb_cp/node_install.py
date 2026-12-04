"""统一节点部署任务。业务状态存 platform_settings；凭据用执行器公钥封装。"""
from __future__ import annotations

import copy
import ipaddress
import os
from pathlib import Path
import re
import secrets
import threading
import time
from typing import Any, Callable
from urllib.parse import urlsplit

from awb_cp.control_store import iso_utc, hash_secret
from awb_cp.deployment_crypto import seal
from awb_cp.node_upgrade import NodeUpgradeError

KEY = "node.deployment"
BUSY = {"queued", "running", "waiting_fingerprint", "waiting_confirm", "authorizing", "awaiting_auth"}
STEPS = ("connect", "inspect", "runtime", "image", "database", "configure", "start", "register", "engines", "complete")
PUBLIC_JOB = {"id", "node_id", "name", "host", "port", "username", "public_url", "mode", "version", "status", "step", "fingerprint", "report", "error", "created_at", "updated_at", "engine", "engines", "subscription_engines", "login", "cancel_requested", "action", "events", "maintenance_ready"}


def text(value: Any, field: str, limit: int, required: bool = True) -> str:
    if not isinstance(value, str) or (required and not value.strip()) or len(value) > limit or "\x00" in value:
        raise NodeUpgradeError(f"{field} 必填且不能超过 {limit} 个字符", "invalid_parameter")
    return value.strip()


def host(value: Any) -> str:
    value = text(value, "主机地址", 253)
    try:
        ipaddress.ip_address(value)
    except ValueError:
        if not re.fullmatch(r"(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?", value):
            raise NodeUpgradeError("主机地址只能填写 IP 或域名", "invalid_host")
    return value


def port(value: Any, field: str = "端口") -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= 65535:
        raise NodeUpgradeError(f"{field} 必须是 1–65535 的整数", "invalid_port")
    return value


def https_address(target: str, https_port: int) -> str:
    authority = f"[{target}]" if ":" in target else target
    return f"https://{authority}" if https_port == 443 else f"https://{authority}:{https_port}"


def url(value: Any, field: str, *, https: bool = False) -> str:
    value = text(value, field, 2048)
    try:
        parsed = urlsplit(value)
        if parsed.scheme not in (("https",) if https else ("http", "https")) or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment or parsed.path not in ("", "/"):
            raise ValueError()
        host(parsed.hostname)
        if parsed.port:
            port(parsed.port)
    except ValueError as exc:
        raise NodeUpgradeError(f"{field} 必须是{' HTTPS' if https else ' HTTP(S)'} 根地址，不能带账号、路径或查询参数", "invalid_url") from exc
    return value.rstrip("/")


class NodeInstallService:
    def __init__(self, store: Any, upgrades: Any, service: Any, node_call: Any,
                 *, on_changed: Callable[[], None] | None = None,
                 on_heartbeat: Callable[[str, float], Any] | None = None):
        self.store, self.upgrades, self.service, self.node_call = store, upgrades, service, node_call
        self.lock = threading.RLock()
        self.executor_seen = 0.0
        self._on_changed = on_changed
        self._on_heartbeat = on_heartbeat

    def _touch_executor(self, job: dict[str, Any] | None = None) -> None:
        was_online = time.monotonic() - self.executor_seen < 30
        self.executor_seen = time.monotonic()
        if self._on_heartbeat:
            self._on_heartbeat("executor", 30)
            if job is not None:
                self._on_heartbeat(job["id"], 45.1)
        if not was_online and self._on_changed:
            self._on_changed()

    def _load(self) -> dict[str, Any]:
        value = self.store.get_platform_setting(KEY)
        return copy.deepcopy(value) if isinstance(value, dict) else {"jobs": [], "config": {}}

    def _save(self, state: dict[str, Any], *, notify: bool = True) -> None:
        self.store.set_platform_setting(KEY, state, updated_by="admin")
        if notify and self._on_changed:
            self._on_changed()

    @staticmethod
    def _job(state: dict[str, Any], job_id: Any) -> dict[str, Any]:
        job = next((j for j in state["jobs"] if j["id"] == job_id), None)
        if not job:
            raise NodeUpgradeError("安装任务不存在", "not_found", 404)
        return job

    @staticmethod
    def _public(job: dict[str, Any]) -> dict[str, Any]:
        return {k: copy.deepcopy(v) for k, v in job.items() if k in PUBLIC_JOB}

    def overview(self) -> dict[str, Any]:
        with self.lock:
            state = self._load()
            interrupted = False
            for job in state["jobs"]:
                if job["status"] == "running" and time.time() - job.get("heartbeat", 0) > 45:
                    job.update(status="failed", login=None, error="执行器连接中断，请恢复连接后重试")
                    interrupted = True
            if interrupted:
                self._save(state)
        public_config = state["config"].get("public", {"control_url": self.service.public_base_url()})
        public_config.pop("node_memory_gb", None)
        return {"jobs": [self._public(j) for j in reversed(state["jobs"])],
                "config": public_config,
                "configured": bool(state["config"]),
                "executor_online": time.monotonic() - self.executor_seen < 30,
                "executor_registered": bool(state.get("executor_key")),
                "image_ready": self._current_image(self.upgrades.overview()) is not None,
                "version": self._release_version()}

    def configure(self, params: dict[str, Any]) -> dict[str, Any]:
        mysql_account_routines = params.get("mysql_account_routines", False)
        if not isinstance(mysql_account_routines, bool):
            raise NodeUpgradeError("mysql_account_routines 必须为布尔值", "invalid_parameter")
        public = {"control_url": url(params.get("control_url", self.service.public_base_url()), "控制面对外地址"),
                  "mysql_host": host(params.get("mysql_host", self.service.settings.mysql_host)),
                  "mysql_port": port(params.get("mysql_port", self.service.settings.mysql_port), "MySQL 端口"),
                  "mysql_user": text(params.get("mysql_user"), "建库账号", 128),
                  "mysql_source": text(params.get("mysql_source"), "节点数据库账号允许来源", 253),
                  "mysql_account_routines": mysql_account_routines,
                  "node_https_port": port(params.get("node_https_port", 443), "节点 HTTPS 端口")}
        if not re.fullmatch(r"[A-Za-z0-9.%_:-]+", public["mysql_source"]):
            raise NodeUpgradeError("数据库来源只能填 IP、网段匹配或 %", "invalid_parameter")
        mysql_ca = params.get("mysql_ca")
        if mysql_ca is None:
            ca_path = self.service.settings.mysql_ssl_ca
            try:
                mysql_ca = Path(ca_path).read_text() if ca_path else None
            except (OSError, UnicodeError) as error:
                raise NodeUpgradeError("无法读取控制面的 MySQL CA", "mysql_ca_unavailable") from error
        private = {"mysql_ca": text(mysql_ca, "MySQL CA", 32768),
                   "mysql_password": params.get("mysql_password")}
        text(private["mysql_password"], "建库账号密码", 4096)
        with self.lock:
            state = self._load()
            if any(j["status"] in BUSY for j in state["jobs"]):
                raise NodeUpgradeError("请先完成或停止当前安装任务，再修改部署配置", "job_active", 409)
            if not state.get("executor_key"):
                raise NodeUpgradeError("安装执行器尚未连接，请先启动执行器", "executor_offline", 409)
            for job in state["jobs"]:
                if job["status"] in ("failed", "stopped") and job["action"] != "inspect":
                    old = job["config"].get("public", {})
                    if not job.get("external_tls"):
                        raise NodeUpgradeError("请先完成或清理使用旧证书配置的部署任务", "deployment_config_in_use", 409)
                    if (any(old.get(k) != public[k] for k in ("mysql_host", "mysql_port", "mysql_source"))
                            or old.get("mysql_account_routines", False) != mysql_account_routines):
                        raise NodeUpgradeError("未完成安装可能已创建数据库，请先清理，或保持数据库主机、端口与账号来源不变", "deployment_config_in_use", 409)
            state["config"] = {"public": public, "sealed": seal(state["executor_key"], private)}
            for job in state["jobs"]:
                if job["status"] in ("failed", "stopped") and job["mode"] != "adopt":
                    job["config"] = copy.deepcopy(state["config"])
            self._save(state)
        return self.overview()

    @staticmethod
    def _release_version() -> str:
        return os.environ.get("AWB_SERVER_VERSION", "dev")

    def _current_image(self, upgrades: dict[str, Any]) -> dict[str, Any] | None:
        return next((image for image in upgrades["images"] if image["version"] == self._release_version()), None)

    def start(self, params: dict[str, Any]) -> dict[str, Any]:
        mode = params.get("mode")
        if mode not in ("install", "adopt", "reinstall"):
            raise NodeUpgradeError("请选择新增、接管或重装", "invalid_mode")
        target = host(params.get("host"))
        username = text(params.get("username"), "SSH 账号", 64)
        if not re.fullmatch(r"[a-z_][a-z0-9_-]*\$?", username):
            raise NodeUpgradeError("SSH 账号格式不正确", "invalid_username")
        ssh_port = port(params.get("port"), "SSH 端口")
        password = params.get("password", "")
        private_key = params.get("private_key", "")
        for key, val, limit in (("SSH 密码", password, 4096), ("SSH 私钥", private_key, 32768),
                                ("私钥口令", params.get("passphrase", ""), 4096), ("sudo 密码", params.get("sudo_password", ""), 4096)):
            text(val, key, limit, required=False)
        if bool(password) == bool(private_key):
            raise NodeUpgradeError("密码和私钥请选择一种", "invalid_credentials")
        with self.lock:
            state = self._load()
            if time.monotonic() - self.executor_seen >= 30:
                raise NodeUpgradeError("安装执行器未连接，请联系平台运维检查执行器", "executor_offline", 409)
            if mode != "adopt" and not state["config"]:
                raise NodeUpgradeError("请联系平台运维准备节点建库配置", "deployment_unconfigured", 409)
            if any(j["status"] in BUSY for j in state["jobs"]):
                raise NodeUpgradeError("请先完成或停止当前安装任务", "job_active", 409)
            public_config = state["config"].get("public", {})
            upgrade_overview = self.upgrades.overview()
            if any(j["status"] in ("queued", "running") for j in upgrade_overview.get("jobs", [])):
                raise NodeUpgradeError("有节点镜像升级正在执行，请先等它完成", "job_active", 409)
            image = self._current_image(upgrade_overview)
            if mode != "adopt" and not image:
                raise NodeUpgradeError(f"缺少与控制面同版本的签名镜像（{self._release_version()}）", "image_not_found", 409)
            node_id = f"node-{secrets.token_hex(8)}" if mode == "install" else text(params.get("node_id"), "节点 ID", 64)
            if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", node_id):
                raise NodeUpgradeError("节点 ID 格式不正确", "invalid_parameter")
            if any(j["node_id"] == node_id and j["status"] not in ("succeeded", "cleaned") for j in state["jobs"]):
                raise NodeUpgradeError("这个节点已有未完成部署，请打开原任务重试或清理", "node_job_exists", 409)
            existing = self.store.get_node(node_id)
            if mode != "install" and not existing:
                raise NodeUpgradeError("只能接管或重装已登记的节点", "node_not_found", 404)
            if mode == "reinstall" and self.store.list_user_projections(node_id):
                raise NodeUpgradeError("重装前请先迁走这个节点的全部用户", "node_has_users", 409)
            if mode == "install":
                name = target if len(target) <= 128 else node_id
                public_url = https_address(target, public_config.get("node_https_port", 443))
                if any(n["name"] == name or n["public_url"] == public_url for n in self.store.list_nodes()):
                    raise NodeUpgradeError("该主机已登记，请在已有节点中接管或重装", "name_exists", 409)
            else:
                name = existing["name"]
                public_url = url(existing["public_url"], "节点对外地址", https=mode == "reinstall")
                if mode == "adopt":
                    image = {"version": existing.get("server_version") or self._release_version(), "sha256": "", "signature": "", "size": 0}
            job_id = secrets.token_hex(8)
            credential = secrets.token_urlsafe(48)
            job = {"id": job_id, "node_id": node_id, "name": name, "host": target, "port": ssh_port,
                   "username": username, "public_url": public_url, "mode": mode, "external_tls": True,
                   "version": image["version"], "image": {k: image[k] for k in ("sha256", "signature", "size")},
                   "status": "queued", "step": "connect", "action": "inspect", "engines": {},
                   "created_at": iso_utc(), "updated_at": iso_utc(), "credential_hash": hash_secret(credential),
                   "config": copy.deepcopy(state["config"]),
                   "sealed": seal(state["executor_key"], {"password": password, "private_key": private_key,
                       "passphrase": params.get("passphrase", ""), "sudo_password": params.get("sudo_password", ""),
                       "binding": {"id": job_id, "node_id": node_id, "host": target, "port": ssh_port, "username": username, "public_url": public_url, "mode": mode, "external_tls": True, "version": image["version"]},
                       "node_credential": credential, "db_password": secrets.token_urlsafe(40), "admin_token": secrets.token_urlsafe(40)}),
                   "cancel_requested": False, "lease": None, "events": []}
            # 未完成任务不能被历史截断丢掉，否则未就绪节点会失去分配闸。
            if len(state["jobs"]) >= 50:
                state["jobs"] = [j for j in state["jobs"] if j["status"] not in ("succeeded", "cleaned")]
            if len(state["jobs"]) >= 50:
                raise NodeUpgradeError("未完成部署任务过多，请先清理或完成历史任务", "too_many_jobs", 409)
            state["jobs"].append(job)
            self._save(state)
            return self._public(job)

    def action(self, params: dict[str, Any]) -> dict[str, Any]:
        action = params.get("action")
        with self.lock:
            state = self._load()
            job = self._job(state, params.get("job_id"))
            if action == "stop" and job["status"] in BUSY:
                job["cancel_requested"] = True
                if job["status"] != "running":
                    job.update(status="stopped", reply=None, login=None)
            elif action == "fingerprint" and job["status"] == "waiting_fingerprint":
                if params.get("fingerprint") != job.get("fingerprint"):
                    raise NodeUpgradeError("主机指纹已变化，请重新检查", "fingerprint_mismatch", 409)
                job.update(status="queued", fingerprint_approved=True)
                if job["mode"] == "install":
                    job.update(action="install")
            elif action == "install" and job["status"] == "waiting_confirm":
                if params.get("confirm") is not True:
                    raise NodeUpgradeError("请先确认安装影响", "confirmation_required")
                job.update(status="queued", action="install")
            elif action == "reconnect" and job["status"] in ("failed", "stopped"):
                password = params.get("password", "")
                private_key = params.get("private_key", "")
                for field, value, limit in (("password", password, 4096), ("private_key", private_key, 32768),
                    ("passphrase", params.get("passphrase", ""), 4096), ("sudo_password", params.get("sudo_password", ""), 4096)):
                    text(value, field, limit, required=False)
                if bool(password) == bool(private_key):
                    raise NodeUpgradeError("密码和私钥请选择一种", "invalid_credentials")
                job["connection"] = seal(state["executor_key"], {"password": password, "private_key": private_key,
                    "passphrase": params.get("passphrase", ""), "sudo_password": params.get("sudo_password", "")})
                job.update(status="queued", error=None, login=None, cancel_requested=False)
            elif action == "retry" and job["status"] in ("failed", "stopped"):
                job.update(status="queued", error=None, login=None, cancel_requested=False)
            elif action == "check" and job["status"] == "awaiting_auth":
                self._check_engines(job)
            elif action == "login" and job["status"] == "awaiting_auth":
                engine = params.get("engine")
                if engine not in job.get("subscription_engines", ("claude", "codex")):
                    raise NodeUpgradeError("请选择需要订阅授权的引擎", "invalid_engine")
                job.update(status="queued", action="login", engine=engine, login=None, error=None)
            elif action == "input" and job["status"] == "running" and job.get("action") == "login":
                code = text(params.get("value"), "授权码", 4096)
                if "\n" in code or "\r" in code:
                    raise NodeUpgradeError("授权码不能包含换行", "invalid_parameter")
                job["reply"] = seal(state["executor_key"], code)
            elif action == "cleanup" and job["status"] in ("stopped", "failed", "succeeded"):
                if params.get("confirm") is not True or job["mode"] != "install":
                    raise NodeUpgradeError("仅能确认清理本次新增节点的资源", "cleanup_refused")
                if self.store.list_user_projections(job["node_id"]):
                    raise NodeUpgradeError("节点上还有用户，不能清理", "node_has_users", 409)
                if not job.get("install_started") and not any(event["step"] in STEPS[2:] for event in job.get("events", [])):
                    job.update(status="cleaned", sealed=None, connection=None, reply=None, login=None)
                else:
                    job.update(status="queued", action="cleanup", cancel_requested=False)
            else:
                raise NodeUpgradeError("任务状态已变化，请刷新后操作", "invalid_state", 409)
            job["updated_at"] = iso_utc()
            self._save(state)
            return self._public(job)

    def claim(self, executor_key: str) -> dict[str, Any] | None:
        # 空平台没有绑定到旧密钥的配置或任务。已有部署仍要求原执行器数据卷。
        try:
            seal(executor_key, None)
        except (ValueError, TypeError) as exc:
            raise NodeUpgradeError("执行器公钥格式不正确", "invalid_executor_key") from exc
        with self.lock:
            state = self._load()
            if (state.get("executor_key") not in (None, executor_key)
                    and (state["config"] or state["jobs"] or time.monotonic() - self.executor_seen < 30)):
                raise NodeUpgradeError("执行器密钥变化，请恢复原执行器数据卷", "executor_key_changed", 409)
            changed = state.get("executor_key") != executor_key
            state["executor_key"] = executor_key
            now = time.time()
            for job in state["jobs"]:
                if job["status"] == "running" and now - job.get("heartbeat", 0) > 45:
                    job.update(status="failed", error="执行器连接中断，请点击重试；重试会先核对机器状态", login=None)
                    changed = True
            job = next((j for j in state["jobs"] if j["status"] == "queued"), None)
            if job:
                job.update(status="running", heartbeat=now, lease=secrets.token_hex(16))
                changed = True
            if changed:
                self._save(state)
            self._touch_executor(job)
            return copy.deepcopy(job) if job else None

    def take_command(self, job_id: str, params: dict[str, Any]) -> dict[str, Any]:
        """Read a pending authorization reply or cancellation under the active lease."""
        lease = params.get("lease")
        if not isinstance(lease, str) or not re.fullmatch(r"[a-f0-9]{32}", lease):
            raise NodeUpgradeError("执行租约已失效", "lease_expired", 409)
        with self.lock:
            state = self._load()
            job = self._job(state, job_id)
            if job["status"] != "running" or not secrets.compare_digest(str(job.get("lease")), lease):
                raise NodeUpgradeError("执行租约已失效", "lease_expired", 409)
            reply = job.pop("reply", None)
            if reply is not None:
                self._save(state, notify=False)
            return {"cancel_requested": job["cancel_requested"], "reply": reply}

    def progress(self, job_id: str, params: dict[str, Any]) -> dict[str, Any]:
        with self.lock:
            state = self._load()
            job = self._job(state, job_id)
            if job["status"] != "running" or not secrets.compare_digest(str(job.get("lease")), str(params.get("lease"))):
                raise NodeUpgradeError("执行租约已失效", "lease_expired", 409)
            job["heartbeat"] = time.time()
            if params.get("step") and params["step"] != job.get("step"):
                if params["step"] == "runtime" and job["action"] == "install":
                    job["install_started"] = True
                job.setdefault("events", []).append({"step": params["step"], "at": iso_utc()})
                job["events"] = job["events"][-100:]
            for field in ("step", "status"):
                if field in params:
                    allowed = STEPS if field == "step" else ("running", "waiting_fingerprint", "waiting_confirm", "awaiting_auth", "failed", "stopped", "cleaned")
                    if params[field] not in allowed:
                        raise NodeUpgradeError("任务状态不正确", "invalid_state")
                    job[field] = params[field]
            for field in ("fingerprint", "report", "error", "login"):
                if field in params:
                    if len(str(params[field])) > 8192:
                        raise NodeUpgradeError("步骤结果超长", "invalid_parameter")
                    job[field] = params[field]
            reply = None
            if job["status"] in ("stopped", "cleaned"):
                job.update(login=None)
            if job["status"] == "cleaned":
                job.update(sealed=None, connection=None)
                if self.store.get_node(job["node_id"]):
                    if self.store.list_user_projections(job["node_id"]):
                        raise NodeUpgradeError("节点上还有用户，不能清理", "node_has_users", 409)
                    self.store.update_node(job["node_id"], status="disabled")
                    self.store.delete_node(job["node_id"])
            job["updated_at"] = iso_utc()
            self._save(state, notify=not bool(params.get("heartbeat_only")))
            self._touch_executor(job if job["status"] == "running" else None)
            return {"cancel_requested": job["cancel_requested"], "reply": reply}

    def admit(self, job_id: str, params: dict[str, Any]) -> dict[str, Any]:
        with self.lock:
            state = self._load()
            job = self._job(state, job_id)
            if job["status"] != "running" or job.get("action") != "install" or job["lease"] != params.get("lease") or job["cancel_requested"]:
                raise NodeUpgradeError("安装任务没有接入权限", "admission_refused", 409)
            existing = self.store.get_node(job["node_id"])
            if job["mode"] == "adopt":
                if not existing or existing["id"] != params.get("observed_node_id"):
                    raise NodeUpgradeError("机器上的节点身份与接管目标不一致", "node_mismatch", 409)
            elif existing is None:
                self.store.create_node(node_id=job["node_id"], name=job["name"], public_url=job["public_url"], credential_hash=job["credential_hash"])
            elif job["mode"] == "reinstall":
                if self.store.list_user_projections(job["node_id"]):
                    raise NodeUpgradeError("节点上还有用户，不能重装", "node_has_users", 409)
                self.store.replace_node_credential_hash(job["node_id"], job["credential_hash"])
            elif not self.store.authenticate_node_credential(job["node_id"], str(params.get("node_credential") or "")):
                raise NodeUpgradeError("节点身份冲突", "node_mismatch", 409)
            return {"public_key": self.service.signer.public_key_pem}

    def _check_engines(self, job: dict[str, Any]) -> None:
        # 通过 CP 的正式管理链路读取节点实际能提供的模型。
        settings = self.node_call(job["node_id"], "settings_get", {})
        subscriptions = []
        for engine, catalog in (("claude", "catalog"), ("codex", "codex_catalog")):
            status = self.node_call(job["node_id"], f"{engine}_credential_status", {})
            if status.get("mode") == "gateway":
                job["engines"][engine] = bool(status.get("ready") and settings.get(catalog, {}).get("models"))
            else:
                subscriptions.append(engine)
                result = self.node_call(job["node_id"], f"{engine}_credential_verify", {})
                job["engines"][engine] = bool(result.get("verify", {}).get("ok"))
        job["subscription_engines"] = subscriptions
        if all(job["engines"].values()):
            job.setdefault("events", []).append({"step": "complete", "at": iso_utc()})
            job.update(status="succeeded", step="complete", sealed=None, connection=None, reply=None, login=None, error=None)
        else:
            job.update(status="awaiting_auth", step="engines", login=None, error=None)
            if any(not ready and engine not in subscriptions for engine, ready in job["engines"].items()):
                job["error"] = "有引擎的网关尚未就绪，请检查平台认证配置和模型目录后重试"
        job["updated_at"] = iso_utc()

    def authorized(self, job_id: str, params: dict[str, Any]) -> dict[str, Any]:
        with self.lock:
            job = self._job(self._load(), job_id)
            if job["status"] != "running" or job["action"] != "login" or job["lease"] != params.get("lease"):
                raise NodeUpgradeError("授权任务已失效", "invalid_state", 409)
            engine, node_id = job["engine"], job["node_id"]
        self.node_call(node_id, f"{engine}_credential_sync", {})
        with self.lock:
            state = self._load()
            job = self._job(state, job_id)
            if job["status"] != "running" or job["lease"] != params.get("lease") or job["cancel_requested"]:
                raise NodeUpgradeError("授权任务已停止", "invalid_state", 409)
            self._check_engines(job)
            if not job["engines"][engine]:
                job["error"] = "引擎登录检查未通过，请重试授权"
            self._save(state)
            return self._public(job)

    def ready(self, job_id: str, params: dict[str, Any]) -> dict[str, Any]:
        with self.lock:
            state = self._load()
            job = self._job(state, job_id)
            if job["status"] != "running" or job["lease"] != params.get("lease"):
                raise NodeUpgradeError("安装任务已停止", "invalid_state", 409)
            if job["cancel_requested"]:
                raise NodeUpgradeError("安装任务已停止", "install_cancelled", 409)
            node = self.store.get_node(job["node_id"])
            desired = self.service.runtime_config()["revision"]
            if (not node or node["status"] != "online"
                    or node.get("config_sync_status") != "applied"
                    or node.get("applied_config_revision") != desired
                    or (node.get("metadata") or {}).get("deployment_ready") is not True):
                raise NodeUpgradeError("等待节点完成注册并应用平台配置", "node_not_ready", 409)
            self._check_engines(job)
            self._save(state)
            return {"ready": True}

    def blocks_assignment(self, node_id: str) -> bool:
        with self.lock:
            state = self._load()
            return any(j["node_id"] == node_id and j["mode"] != "adopt" and j["status"] not in ("succeeded", "cleaned") for j in state["jobs"])
