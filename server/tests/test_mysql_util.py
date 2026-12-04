"""Helpers for MySQL-backed unit/smoke tests."""

from __future__ import annotations

import os
import re
import threading
import time
import uuid
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from awb_common.config import Settings
from awb_common.node_tokens import NodeTokenSigner
from awb_common.db import MysqlConfig
from awb_common.store.base import Store

_lock = threading.Lock()


def _is_test_database(name: str) -> bool:
    return name == "awb_smoke" or name.startswith("awb_test_")


def mysql_from_env(*, database: str | None = None) -> MysqlConfig:
    # 用例会清空这个库的所有表。``awb`` 账号对 lab 的 kwork_control / kwork_node_*
    # 也有全权，``AWB_MYSQL_DATABASE`` 在 lab 容器里正指向它们，所以只认测试库名。
    base = MysqlConfig.from_parts(
        host=os.environ.get("AWB_MYSQL_HOST", "127.0.0.1"),
        port=int(os.environ.get("AWB_MYSQL_PORT", "3306")),
        user=os.environ.get("AWB_MYSQL_USER", "awb"),
        password=os.environ.get("AWB_MYSQL_PASSWORD", "awbpass"),
        database=os.environ.get("AWB_MYSQL_TEST_DATABASE")
        or os.environ.get("AWB_MYSQL_DATABASE")
        or "awb_smoke",
        dsn=os.environ.get("AWB_MYSQL_DSN"),
    )
    if database:
        base.database = database
    elif not _is_test_database(base.database):
        raise RuntimeError(
            f"拒绝在非测试库 {base.database!r} 上跑用例（会清表）；"
            "设 AWB_MYSQL_TEST_DATABASE=awb_test_<名字>"
        )
    return base


def ensure_test_database(*, exclusive: bool = False) -> MysqlConfig:
    """建好 ``mysql_from_env()`` 指向的测试库（``awb`` 对 ``awb_test_%`` 有建库权限）。"""
    import pymysql

    cfg = mysql_from_env()
    kwargs = cfg.connect_kwargs(database="")
    kwargs.pop("database", None)
    connection = pymysql.connect(**kwargs)
    try:
        with connection.cursor() as cursor:
            condition = "" if exclusive else "IF NOT EXISTS "
            cursor.execute(
                f"CREATE DATABASE {condition}`{cfg.database}` "
                "CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"
            )
    finally:
        connection.close()
    return cfg


def drop_ephemeral_test_database(cfg: MysqlConfig) -> None:
    import pymysql

    if not re.fullmatch(r"awb_test_[a-z0-9_]+_run_[0-9a-f]{12}", cfg.database):
        raise ValueError("测试进程只能删除本轮生成的测试库")
    kwargs = cfg.connect_kwargs(database="")
    kwargs.pop("database", None)
    with pymysql.connect(**kwargs) as connection, connection.cursor() as cursor:
        cursor.execute(f"DROP DATABASE IF EXISTS `{cfg.database}`")


def wait_mysql(cfg: MysqlConfig, timeout: float = 60.0) -> None:
    import pymysql

    deadline = time.monotonic() + timeout
    last: Exception | None = None
    while time.monotonic() < deadline:
        try:
            with pymysql.connect(**cfg.connect_kwargs()) as connection:
                connection.ping(reconnect=False)
            return
        except pymysql.MySQLError as error:
            last = error
            time.sleep(1.0)
    raise RuntimeError(f"MySQL not ready: {last}")


def unique_db_name(prefix: str = "awb_test") -> str:
    # Kept for callers; tests now share configured DB and wipe tables.
    return f"{prefix}_{uuid.uuid4().hex[:10]}"


def settings_for_test(data_dir: Path, *, admin_token: str = "admin-test-token") -> Settings:
    """Use the configured MySQL database; wipe tables under a process lock."""
    settings, _signer = settings_and_signer_for_test(data_dir, admin_token=admin_token)
    return settings


def settings_and_signer_for_test(
    data_dir: Path, *, admin_token: str = "admin-test-token"
) -> tuple[Settings, NodeTokenSigner]:
    """Execution-node settings plus the matching signer for node-access tokens."""
    cfg = mysql_from_env()
    wait_mysql(cfg, timeout=90.0)
    with _lock:
        store = Store(cfg, data_dir / "operators")
        try:
            store.wipe_all_tables()
        finally:
            store.engine.dispose()
    signer = NodeTokenSigner(Ed25519PrivateKey.generate())
    settings = Settings(
        host="127.0.0.1",
        port=0,
        data_dir=data_dir,
        admin_token=admin_token,
        role="execution-node",
        node_id="node-test",
        node_name="test-node",
        node_public_url="http://127.0.0.1:8789",
        node_management_url="http://127.0.0.1:8789",
        node_credential="node-test-credential",
        control_signing_public_key=signer.public_key_pem,
        mysql_host=cfg.host,
        mysql_port=cfg.port,
        mysql_user=cfg.user,
        mysql_password=cfg.password,
        mysql_database=cfg.database,
    )
    return settings, signer


def store_for_test(operators_root: Path) -> Store:
    cfg = mysql_from_env()
    wait_mysql(cfg, timeout=90.0)
    with _lock:
        store = Store(cfg, operators_root)
        store.wipe_all_tables()
    return store
