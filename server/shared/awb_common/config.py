from __future__ import annotations

import logging
import os
from dataclasses import dataclass, field
from pathlib import Path

from awb_common.db import MysqlConfig

try:
    import tomllib  # py311+
except ModuleNotFoundError:  # pragma: no cover
    import tomli as tomllib  # type: ignore

# 不管谁配置 isolation_env_allowlist（默认值、env、TOML），这些名字都不许出现：
# 控制面自己的密钥/DSN 一旦经它拷进 operator 子进程 env，就是隔离穿透。
# isolation.py 的 build_child_env 用同一份常量做硬禁过滤。
ISOLATION_ENV_FORBIDDEN_PREFIXES = ("AWB_", "MYSQL_", "ANTHROPIC_AUTH_TOKEN_CACHE_")
ISOLATION_ENV_FORBIDDEN_KEYS = {"MYSQL_DSN", "AWB_ADMIN_TOKEN", "AWB_CONFIG"}


@dataclass
class Settings:
    host: str = "127.0.0.1"
    port: int = 8788
    data_dir: Path = Path("./data")
    admin_token: str = "admin-dev-token-change-me"
    # 服务端进程日志级别。排障时用 AWB_LOG_LEVEL=debug 现场提级，不必改代码重发。
    log_level: str = "info"
    # 日志保留天数（按天归档，到期删整天）。<=0 表示不限（见 AWB_LOG_RETENTION_DAYS）。
    log_retention_days: int = 30
    # MySQL
    mysql_host: str = "127.0.0.1"
    mysql_port: int = 3306
    mysql_user: str = "awb"
    mysql_password: str = "awbpass"
    mysql_database: str = "awb"
    mysql_dsn: str | None = None
    mysql_create_database: bool = False
    mysql_ssl_ca: str | None = None
    mysql_ssl_cert: str | None = None
    mysql_ssl_key: str | None = None
    mysql_ssl_verify_identity: bool = False
    # 对象存储（MinIO / S3 兼容）。只有控制面用：附件、客户端安装包、节点升级包、头像都存这里。
    object_store_endpoint: str | None = None
    object_store_access_key: str | None = None
    object_store_secret_key: str | None = None
    object_store_bucket: str = "kwork"
    object_store_secure: bool = True
    object_store_region: str | None = None
    # Multi-node Control Plane
    role: str = "control-plane"  # control-plane | execution-node
    control_mysql_database: str = "awb_control"
    control_mysql_dsn: str | None = None
    control_signing_key_path: Path | None = None
    # 客户端只持有一枚节点票，过期就用旧票换新票（不必重新登录）。默认 7 天：
    # 够长到「平时完全不用换」，又短到一张泄露的票不会永久有效。撤销（登出 /
    # 改密码 / 停用）走 users.session_epoch，不依赖这个时长。
    node_access_token_ttl_sec: int = 7 * 24 * 60 * 60
    node_admin_token_ttl_sec: int = 5 * 60
    #: 节点票过期后仍允许换票的宽限（秒）。只用来兜「票刚过期就撞上请求」这一下，
    #: 不是第二个有效期：超过宽限必须重新登录。
    node_access_refresh_grace_sec: int = 24 * 60 * 60
    # Execution Node identity and Control Plane trust root.
    node_id: str | None = None
    node_name: str | None = None
    node_public_url: str | None = None
    node_management_url: str | None = None
    control_plane_url: str | None = None
    node_credential: str | None = None
    control_signing_public_key_path: Path | None = None
    control_signing_public_key: str | None = None
    node_heartbeat_interval_sec: float = 15.0
    node_offline_after_sec: float = 60.0
    # cc-mgr (Node Claude SDK) hosting — original remote Claude path.
    cc_mgr_bundle: Path | None = None
    cc_mgr_node: str = "node"
    cc_mgr_enabled: bool = True
    # 节点内存保护：关掉后只记录不杀进程（见 awb_node/memory_guard.py）。
    node_memory_guard: bool = True
    # public URL for connection packs / claim links (optional)
    public_base_url: str | None = None
    # OS isolation (per-operator Linux users + filesystem sandbox).
    isolation_user_prefix: str = "awb_"
    isolation_spawn_backend: str = "auto"  # auto (needs root) | none (kill switch)
    isolation_sandbox_backend: str = "auto"  # auto | none | bwrap | systemd-run
    isolation_uid_min: int | None = 30003
    isolation_uid_max: int | None = 39999
    credential_default_mode: str = "inherit"  # inherit | operator_file | operator_env
    # Env allowlist for cc-mgr/Claude children. AWB control-plane secrets
    # (MYSQL/ADMIN/AWB_*) must never leak into operator processes.
    isolation_env_allowlist: tuple[str, ...] = (
        "PATH",
        "HOME",
        "USER",
        "LOGNAME",
        "SHELL",
        "TERM",
        "LANG",
        "LC_ALL",
        "TZ",
        "TMPDIR",
        "NODE_OPTIONS",
        "CLAUDE_CODE_ENTRYPOINT",
        "CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL",
        # Codex — build_child_env stamps both explicitly for engine="codex"
        # children; listed here for the allowlist's own bookkeeping (Codex
        # 接入跨组契约 §2). Do NOT add an "OPENAI_*" prefix pass-through: only
        # these two exact names are permitted.
        "CODEX_HOME",
        "XDT_CODEX_API_KEY",
    )
    isolation_env_anthropic_prefix: bool = True  # allow ANTHROPIC_* gateway creds
    # When True (default), operator children do NOT receive the real gateway key.
    # A local proxy injects the real key on the way out. Children only see a
    # dummy token + proxy URL: the real gateway credential must never be
    # readable or exportable from an operator's sandbox.
    isolation_gateway_proxy: bool = True
    isolation_gateway_proxy_host: str = "127.0.0.1"
    isolation_gateway_proxy_port: int = 0  # 0 = ephemeral
    # Personal workspace disk quota (per-operator sandbox). Bootstrap only:
    # the MySQL platform_settings keys workspace.quota_enabled / workspace.quota_bytes
    # take precedence when configured (admin UI). Default disabled = unlimited.
    workspace_quota_enabled: bool = False
    workspace_quota_bytes: int | None = None

    @property
    def operators_root(self) -> Path:
        return self.data_dir / "operators"

    @property
    def cc_mgr_dir(self) -> Path:
        return self.data_dir / "ccmgr"

    @property
    def cc_mgr_log_dir(self) -> Path:
        return self.data_dir / "ccmgr-logs"

    def mysql_config(self) -> MysqlConfig:
        return MysqlConfig.from_parts(
            host=self.mysql_host,
            port=self.mysql_port,
            user=self.mysql_user,
            password=self.mysql_password,
            database=self.mysql_database,
            dsn=self.mysql_dsn,
            create_database=self.mysql_create_database,
            ssl_ca=self.mysql_ssl_ca,
            ssl_cert=self.mysql_ssl_cert,
            ssl_key=self.mysql_ssl_key,
            ssl_verify_identity=self.mysql_ssl_verify_identity,
        )

    def control_mysql_config(self) -> MysqlConfig:
        return MysqlConfig.from_parts(
            host=self.mysql_host,
            port=self.mysql_port,
            user=self.mysql_user,
            password=self.mysql_password,
            database=self.control_mysql_database,
            dsn=self.control_mysql_dsn,
            create_database=self.mysql_create_database,
            ssl_ca=self.mysql_ssl_ca,
            ssl_cert=self.mysql_ssl_cert,
            ssl_key=self.mysql_ssl_key,
            ssl_verify_identity=self.mysql_ssl_verify_identity,
        )


def _drop_forbidden_allowlist_names(names: tuple[str, ...]) -> tuple[str, ...]:
    """AWB_ISOLATION_ENV_ALLOWLIST / TOML 自定义 allowlist 里混进禁用名时剔除并告警。

    build_child_env 本身也会挡，这里提前剔除是为了在启动日志里就能看到配置错了，
    而不是等到有人翻子进程 env 才发现。
    """
    kept = []
    dropped = []
    for name in names:
        if name in ISOLATION_ENV_FORBIDDEN_KEYS or name.startswith(ISOLATION_ENV_FORBIDDEN_PREFIXES):
            dropped.append(name)
        else:
            kept.append(name)
    if dropped:
        logging.getLogger("awb.config").warning(
            "isolation_env_allowlist 剔除禁用名（永不进 operator 子进程）：%s", dropped
        )
    return tuple(kept)


def load_settings(
    config_path: str | Path | None = None,
    *,
    data_dir: str | Path | None = None,
    admin_token: str | None = None,
    host: str | None = None,
    port: int | None = None,
) -> Settings:
    cfg: dict = {}
    path = config_path or os.environ.get("AWB_CONFIG")
    if path:
        p = Path(path)
        if p.is_file():
            with p.open("rb") as f:
                raw = tomllib.load(f)
            server = raw.get("server", raw)
            cfg.update(server)

    def parse_bool(value: object, *, name: str) -> bool:
        if isinstance(value, bool):
            return value
        if isinstance(value, int) and value in (0, 1):
            return bool(value)
        if isinstance(value, str):
            normalized = value.strip().lower()
            if normalized in {"1", "true", "yes", "on"}:
                return True
            if normalized in {"0", "false", "no", "off"}:
                return False
        raise ValueError(f"{name} must be a boolean (true/false, yes/no, on/off, or 1/0)")

    s = Settings(
        host=str(host or os.environ.get("AWB_HOST") or cfg.get("host") or Settings.host),
        port=int(port or os.environ.get("AWB_PORT") or cfg.get("port") or Settings.port),
        data_dir=Path(
            data_dir
            or os.environ.get("AWB_DATA_DIR")
            or cfg.get("data_dir")
            or Settings.data_dir
        ),
        admin_token=str(
            admin_token
            or os.environ.get("AWB_ADMIN_TOKEN")
            or cfg.get("admin_token")
            or Settings.admin_token
        ),
    )

    # MySQL
    s.mysql_host = str(
        os.environ.get("AWB_MYSQL_HOST") or cfg.get("mysql_host") or s.mysql_host
    )
    s.mysql_port = int(
        os.environ.get("AWB_MYSQL_PORT") or cfg.get("mysql_port") or s.mysql_port
    )
    s.mysql_user = str(
        os.environ.get("AWB_MYSQL_USER") or cfg.get("mysql_user") or s.mysql_user
    )
    s.mysql_password = str(
        os.environ.get("AWB_MYSQL_PASSWORD")
        if os.environ.get("AWB_MYSQL_PASSWORD") is not None
        else cfg.get("mysql_password", s.mysql_password)
    )
    s.mysql_database = str(
        os.environ.get("AWB_MYSQL_DATABASE") or cfg.get("mysql_database") or s.mysql_database
    )
    dsn = os.environ.get("AWB_MYSQL_DSN") or cfg.get("mysql_dsn")
    if dsn:
        s.mysql_dsn = str(dsn)
    s.mysql_create_database = parse_bool(
        os.environ.get("AWB_MYSQL_CREATE_DATABASE", cfg.get("mysql_create_database", False)),
        name="AWB_MYSQL_CREATE_DATABASE/mysql_create_database",
    )
    s.mysql_ssl_ca = os.environ.get("AWB_MYSQL_SSL_CA") or cfg.get("mysql_ssl_ca")
    s.mysql_ssl_cert = os.environ.get("AWB_MYSQL_SSL_CERT") or cfg.get("mysql_ssl_cert")
    s.mysql_ssl_key = os.environ.get("AWB_MYSQL_SSL_KEY") or cfg.get("mysql_ssl_key")
    s.mysql_ssl_verify_identity = parse_bool(
        os.environ.get(
            "AWB_MYSQL_SSL_VERIFY_IDENTITY",
            cfg.get("mysql_ssl_verify_identity", False),
        ),
        name="AWB_MYSQL_SSL_VERIFY_IDENTITY/mysql_ssl_verify_identity",
    )

    s.log_level = str(
        os.environ.get("AWB_LOG_LEVEL") or cfg.get("log_level") or s.log_level
    ).strip().lower()
    retention_raw = os.environ.get("AWB_LOG_RETENTION_DAYS") or cfg.get("log_retention_days")
    if retention_raw is not None:
        try:
            s.log_retention_days = int(retention_raw)
        except (TypeError, ValueError):
            pass

    s.role = str(os.environ.get("AWB_ROLE") or cfg.get("role") or s.role).strip().lower()
    if s.role not in {"control-plane", "execution-node"}:
        raise ValueError("AWB_ROLE/role must be control-plane or execution-node")
    s.control_mysql_database = str(
        os.environ.get("AWB_CONTROL_MYSQL_DATABASE")
        or cfg.get("control_mysql_database")
        or s.control_mysql_database
    )
    control_dsn = os.environ.get("AWB_CONTROL_MYSQL_DSN") or cfg.get("control_mysql_dsn")
    if control_dsn:
        s.control_mysql_dsn = str(control_dsn)
    signing_key = (
        os.environ.get("AWB_CONTROL_SIGNING_KEY_PATH")
        or os.environ.get("AWB_TOKEN_SIGNING_PRIVATE_KEY")
        or cfg.get("control_signing_key_path")
    )
    if signing_key:
        s.control_signing_key_path = Path(str(signing_key))
    s.node_access_token_ttl_sec = int(
        os.environ.get("AWB_NODE_ACCESS_TOKEN_TTL_SEC")
        or cfg.get("node_access_token_ttl_sec")
        or s.node_access_token_ttl_sec
    )
    s.node_admin_token_ttl_sec = int(
        os.environ.get("AWB_NODE_ADMIN_TOKEN_TTL_SEC")
        or cfg.get("node_admin_token_ttl_sec")
        or s.node_admin_token_ttl_sec
    )
    s.node_access_refresh_grace_sec = int(
        os.environ.get("AWB_NODE_ACCESS_REFRESH_GRACE_SEC")
        or cfg.get("node_access_refresh_grace_sec")
        or s.node_access_refresh_grace_sec
    )
    if min(
        s.node_access_token_ttl_sec,
        s.node_admin_token_ttl_sec,
    ) <= 0:
        raise ValueError("Control Plane token TTL values must be positive")
    if s.node_access_refresh_grace_sec < 0:
        raise ValueError("AWB_NODE_ACCESS_REFRESH_GRACE_SEC must not be negative")

    s.node_memory_guard = parse_bool(
        os.environ.get("AWB_NODE_MEMORY_GUARD", cfg.get("node_memory_guard", True)),
        name="AWB_NODE_MEMORY_GUARD",
    )
    s.node_id = str(os.environ.get("AWB_NODE_ID") or cfg.get("node_id") or "").strip() or None
    s.node_name = str(os.environ.get("AWB_NODE_NAME") or cfg.get("node_name") or "").strip() or None
    s.node_public_url = str(
        os.environ.get("AWB_NODE_PUBLIC_URL") or cfg.get("node_public_url") or ""
    ).strip().rstrip("/") or None
    s.node_management_url = str(
        os.environ.get("AWB_NODE_MANAGEMENT_URL")
        or cfg.get("node_management_url")
        or s.node_public_url
        or ""
    ).strip().rstrip("/") or None
    s.control_plane_url = str(
        os.environ.get("AWB_CONTROL_PLANE_URL") or cfg.get("control_plane_url") or ""
    ).strip().rstrip("/") or None
    s.node_credential = str(
        os.environ.get("AWB_NODE_CREDENTIAL") or cfg.get("node_credential") or ""
    ).strip() or None
    public_key_path = os.environ.get("AWB_TOKEN_SIGNING_PUBLIC_KEY") or cfg.get(
        "control_signing_public_key_path"
    )
    if public_key_path:
        s.control_signing_public_key_path = Path(str(public_key_path))
    s.control_signing_public_key = str(
        os.environ.get("AWB_TOKEN_SIGNING_PUBLIC_KEY_PEM")
        or cfg.get("control_signing_public_key")
        or ""
    ).strip() or None
    s.node_heartbeat_interval_sec = float(
        os.environ.get("AWB_HEARTBEAT_INTERVAL_SEC")
        or cfg.get("node_heartbeat_interval_sec")
        or s.node_heartbeat_interval_sec
    )
    s.node_offline_after_sec = float(
        os.environ.get("AWB_NODE_OFFLINE_AFTER_SEC")
        or cfg.get("node_offline_after_sec")
        or s.node_offline_after_sec
    )
    if s.node_heartbeat_interval_sec <= 0 or s.node_offline_after_sec <= 0:
        raise ValueError("heartbeat interval and offline timeout must be positive")

    def parse_bool_opt(value: object, *, name: str, default: bool) -> bool:
        if value is None:
            return default
        if isinstance(value, bool):
            return value
        if isinstance(value, int) and value in (0, 1):
            return bool(value)
        if isinstance(value, str):
            normalized = value.strip().lower()
            if normalized in {"1", "true", "yes", "on"}:
                return True
            if normalized in {"0", "false", "no", "off"}:
                return False
        raise ValueError(f"{name} must be a boolean (true/false, yes/no, on/off, or 1/0)")

    cc_mgr_bundle_raw = os.environ.get("AWB_CC_MGR_BUNDLE") or cfg.get("cc_mgr_bundle")
    if cc_mgr_bundle_raw:
        s.cc_mgr_bundle = Path(str(cc_mgr_bundle_raw))
    s.cc_mgr_node = str(
        os.environ.get("AWB_CC_MGR_NODE") or cfg.get("cc_mgr_node") or s.cc_mgr_node
    )
    s.cc_mgr_enabled = parse_bool_opt(
        os.environ.get("AWB_CC_MGR_ENABLED") or cfg.get("cc_mgr_enabled"),
        name="AWB_CC_MGR_ENABLED/cc_mgr_enabled",
        default=s.cc_mgr_enabled,
    )
    pub = os.environ.get("AWB_PUBLIC_BASE_URL") or cfg.get("public_base_url")
    if pub:
        s.public_base_url = str(pub).rstrip("/")

    s.isolation_user_prefix = str(
        os.environ.get("AWB_ISOLATION_USER_PREFIX")
        or cfg.get("isolation_user_prefix")
        or s.isolation_user_prefix
    ).strip() or "awb_"
    s.isolation_spawn_backend = str(
        os.environ.get("AWB_ISOLATION_SPAWN")
        or cfg.get("isolation_spawn_backend")
        or s.isolation_spawn_backend
    ).strip().lower()
    if s.isolation_spawn_backend not in ("auto", "setuid", "runuser", "sudo", "none"):
        s.isolation_spawn_backend = "auto"
    s.isolation_sandbox_backend = str(
        os.environ.get("AWB_ISOLATION_SANDBOX")
        or cfg.get("isolation_sandbox_backend")
        or s.isolation_sandbox_backend
    ).strip().lower()
    if s.isolation_sandbox_backend not in ("auto", "none", "bwrap", "systemd-run"):
        s.isolation_sandbox_backend = "auto"
    for env_name, attr, cast in (
        ("AWB_ISOLATION_UID_MIN", "isolation_uid_min", int),
        ("AWB_ISOLATION_UID_MAX", "isolation_uid_max", int),
    ):
        raw = os.environ.get(env_name) or cfg.get(attr)
        if raw is not None:
            try:
                setattr(s, attr, cast(raw))
            except (TypeError, ValueError):
                pass
    s.credential_default_mode = str(
        os.environ.get("AWB_CREDENTIAL_MODE")
        or cfg.get("credential_default_mode")
        or s.credential_default_mode
    ).strip().lower()
    if s.credential_default_mode not in ("inherit", "operator_file", "operator_env"):
        s.credential_default_mode = "inherit"
    allowlist = os.environ.get("AWB_ISOLATION_ENV_ALLOWLIST") or cfg.get(
        "isolation_env_allowlist"
    )
    if isinstance(allowlist, list):
        parsed_allowlist: tuple[str, ...] | None = tuple(str(x) for x in allowlist if str(x).strip())
    elif isinstance(allowlist, str):
        parsed_allowlist = tuple(x.strip() for x in allowlist.split(",") if x.strip())
    else:
        parsed_allowlist = None
    if parsed_allowlist is not None:
        s.isolation_env_allowlist = _drop_forbidden_allowlist_names(parsed_allowlist)
    s.isolation_env_anthropic_prefix = parse_bool_opt(
        os.environ.get("AWB_ISOLATION_ENV_ANTHROPIC") or cfg.get("isolation_env_anthropic_prefix"),
        name="AWB_ISOLATION_ENV_ANTHROPIC/isolation_env_anthropic_prefix",
        default=s.isolation_env_anthropic_prefix,
    )
    s.isolation_gateway_proxy = parse_bool_opt(
        os.environ.get("AWB_ISOLATION_GATEWAY_PROXY") or cfg.get("isolation_gateway_proxy"),
        name="AWB_ISOLATION_GATEWAY_PROXY/isolation_gateway_proxy",
        default=s.isolation_gateway_proxy,
    )
    s.isolation_gateway_proxy_host = str(
        os.environ.get("AWB_ISOLATION_GATEWAY_PROXY_HOST")
        or cfg.get("isolation_gateway_proxy_host")
        or s.isolation_gateway_proxy_host
    ).strip() or "127.0.0.1"
    raw_port = os.environ.get("AWB_ISOLATION_GATEWAY_PROXY_PORT") or cfg.get(
        "isolation_gateway_proxy_port"
    )
    if raw_port is not None:
        try:
            s.isolation_gateway_proxy_port = int(raw_port)
        except (TypeError, ValueError):
            pass

    s.object_store_endpoint = (
        os.environ.get("AWB_OBJECT_STORE_ENDPOINT") or cfg.get("object_store_endpoint") or ""
    ).strip() or None
    s.object_store_access_key = (
        os.environ.get("AWB_OBJECT_STORE_ACCESS_KEY") or cfg.get("object_store_access_key") or ""
    ).strip() or None
    s.object_store_secret_key = (
        os.environ.get("AWB_OBJECT_STORE_SECRET_KEY") or cfg.get("object_store_secret_key") or ""
    ).strip() or None
    s.object_store_bucket = str(
        os.environ.get("AWB_OBJECT_STORE_BUCKET") or cfg.get("object_store_bucket") or s.object_store_bucket
    ).strip()
    s.object_store_secure = parse_bool_opt(
        os.environ.get("AWB_OBJECT_STORE_SECURE") or cfg.get("object_store_secure"),
        name="AWB_OBJECT_STORE_SECURE/object_store_secure",
        default=s.object_store_secure,
    )
    s.object_store_region = (
        os.environ.get("AWB_OBJECT_STORE_REGION") or cfg.get("object_store_region") or ""
    ).strip() or None

    # Personal workspace quota bootstrap (MySQL platform settings override this).
    s.workspace_quota_enabled = parse_bool_opt(
        os.environ.get("AWB_WORKSPACE_QUOTA_ENABLED") or cfg.get("workspace_quota_enabled"),
        name="AWB_WORKSPACE_QUOTA_ENABLED/workspace_quota_enabled",
        default=s.workspace_quota_enabled,
    )
    quota_bytes_raw = os.environ.get("AWB_WORKSPACE_QUOTA_BYTES") or cfg.get(
        "workspace_quota_bytes"
    )
    if quota_bytes_raw is not None:
        try:
            s.workspace_quota_bytes = int(quota_bytes_raw)
        except (TypeError, ValueError):
            pass

    s.data_dir = s.data_dir.expanduser().resolve()
    if s.control_signing_key_path is None:
        s.control_signing_key_path = s.data_dir / "control-plane" / "ed25519-private.pem"
    else:
        s.control_signing_key_path = s.control_signing_key_path.expanduser().resolve()
    if s.control_signing_public_key_path is not None:
        s.control_signing_public_key_path = s.control_signing_public_key_path.expanduser().resolve()

    if s.role == "execution-node":
        required = {
            "AWB_NODE_ID": s.node_id,
            "AWB_NODE_NAME": s.node_name,
            "AWB_NODE_PUBLIC_URL": s.node_public_url,
            "AWB_CONTROL_PLANE_URL": s.control_plane_url,
            "AWB_NODE_CREDENTIAL": s.node_credential,
        }
        missing = [name for name, value in required.items() if not value]
        if not s.control_signing_public_key and not s.control_signing_public_key_path:
            missing.append("AWB_TOKEN_SIGNING_PUBLIC_KEY")
        if missing:
            raise ValueError("execution-node missing required settings: " + ", ".join(missing))
        if s.control_signing_public_key_path and not s.control_signing_public_key_path.is_file():
            raise ValueError(
                f"execution-node signing public key not found: {s.control_signing_public_key_path}"
            )
    return s
