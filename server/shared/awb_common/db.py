"""MySQL 连接配置与 SQLAlchemy Engine 工厂。控制面和执行节点共用这一份。

这里是数据库层的最底层：**不得** import `awb_common.store.*` 或 `awb_cp.*`。

裸 pymysql 只剩 :func:`ensure_database` 一处——建库必须连到「没有默认 schema」的
服务器上，而 Engine 的 URL 里带着库名，库还不存在时连不上，鸡生蛋。除此之外全部
走 Engine / Session。
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import quote_plus, urlparse

import pymysql
from pymysql.cursors import DictCursor
from pymysql.err import OperationalError
from sqlalchemy import Engine, create_engine
from sqlalchemy.orm import Session, sessionmaker

from awb_common import json_codec



@dataclass
class MysqlConfig:
    host: str = "127.0.0.1"
    port: int = 3306
    user: str = "awb"
    password: str = "awbpass"
    database: str = "awb"
    charset: str = "utf8mb4"
    create_database: bool = False
    ssl_ca: str | None = None
    ssl_cert: str | None = None
    ssl_key: str | None = None
    ssl_verify_identity: bool = False

    @classmethod
    def from_parts(
        cls,
        *,
        host: str | None = None,
        port: int | None = None,
        user: str | None = None,
        password: str | None = None,
        database: str | None = None,
        dsn: str | None = None,
        create_database: bool = False,
        ssl_ca: str | None = None,
        ssl_cert: str | None = None,
        ssl_key: str | None = None,
        ssl_verify_identity: bool = False,
    ) -> "MysqlConfig":
        cfg = cls()
        if dsn:
            # mysql://user:pass@host:port/db  or mysql+pymysql://...
            raw = dsn
            if raw.startswith("mysql+pymysql://"):
                raw = "mysql://" + raw[len("mysql+pymysql://") :]
            elif raw.startswith("mysql://"):
                pass
            else:
                raw = "mysql://" + raw
            u = urlparse(raw)
            if u.hostname:
                cfg.host = u.hostname
            if u.port:
                cfg.port = int(u.port)
            if u.username:
                cfg.user = u.username
            if u.password is not None:
                cfg.password = u.password
            if u.path and u.path.strip("/"):
                cfg.database = u.path.strip("/").split("/")[0]
        if host:
            cfg.host = host
        if port is not None:
            cfg.port = int(port)
        if user:
            cfg.user = user
        if password is not None:
            cfg.password = password
        if database:
            cfg.database = database
        cfg.create_database = create_database
        cfg.ssl_ca = ssl_ca
        cfg.ssl_cert = ssl_cert
        cfg.ssl_key = ssl_key
        cfg.ssl_verify_identity = ssl_verify_identity
        cfg._validate_ssl()
        return cfg

    def _validate_ssl(self) -> None:
        if bool(self.ssl_cert) != bool(self.ssl_key):
            raise ValueError("AWB_MYSQL_SSL_CERT and AWB_MYSQL_SSL_KEY must be set together")
        if self.ssl_verify_identity and not self.ssl_ca:
            raise ValueError("AWB_MYSQL_SSL_VERIFY_IDENTITY requires AWB_MYSQL_SSL_CA")
        for name, value in (
            ("AWB_MYSQL_SSL_CA", self.ssl_ca),
            ("AWB_MYSQL_SSL_CERT", self.ssl_cert),
            ("AWB_MYSQL_SSL_KEY", self.ssl_key),
        ):
            if value and not Path(value).is_file():
                raise ValueError(f"{name} file does not exist: {value}")

    def connect_kwargs(self, *, database: str | None = None) -> dict[str, Any]:
        kwargs: dict[str, Any] = {
            "host": self.host,
            "port": self.port,
            "user": self.user,
            "password": self.password,
            "database": self.database if database is None else database,
            "charset": self.charset,
            "cursorclass": DictCursor,
            "autocommit": False,
        }
        if self.ssl_ca:
            kwargs["ssl_ca"] = self.ssl_ca
        if self.ssl_cert:
            kwargs["ssl_cert"] = self.ssl_cert
            kwargs["ssl_key"] = self.ssl_key
        if self.ssl_verify_identity:
            kwargs["ssl_verify_identity"] = True
        return kwargs

    def sqlalchemy_url(self) -> str:
        """`mysql+pymysql://` URL。口令里可能有 `@` `/` `:`，一律转义。"""
        auth = quote_plus(self.user)
        if self.password:
            auth += ":" + quote_plus(self.password)
        return (
            f"mysql+pymysql://{auth}@{self.host}:{self.port}"
            f"/{self.database}?charset={self.charset}"
        )

    def sqlalchemy_connect_args(self) -> dict[str, Any]:
        """URL 里塞不下的连接参数（SSL 文件路径)。"""
        args: dict[str, Any] = {}
        if self.ssl_ca:
            args["ssl_ca"] = self.ssl_ca
        if self.ssl_cert:
            args["ssl_cert"] = self.ssl_cert
            args["ssl_key"] = self.ssl_key
        if self.ssl_verify_identity:
            args["ssl_verify_identity"] = True
        return args


def ensure_database(cfg: MysqlConfig, *, retries: int = 1) -> None:
    """库不存在就建出来。连服务器时不带默认 schema。

    ``retries`` 是容器编排里的等待窗口：执行节点和 MySQL 同时起，节点得等对面
    listen 才连得上，所以那边传 30；控制面按原样快速失败。
    """
    kwargs = cfg.connect_kwargs(database="")
    kwargs.pop("database", None)
    for attempt in range(max(1, retries)):
        try:
            conn = pymysql.connect(**kwargs)
            try:
                with conn.cursor() as cur:
                    cur.execute(
                        f"CREATE DATABASE IF NOT EXISTS `{cfg.database}` "
                        "CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"
                    )
                conn.commit()
            finally:
                conn.close()
            return
        except OperationalError:
            if attempt >= max(1, retries) - 1:
                raise
            time.sleep(1.0)


def make_engine(cfg: MysqlConfig) -> Engine:
    """进程内单例 Engine。

    ``pool_pre_ping`` 挡的是 MySQL 侧 ``wait_timeout`` 掐掉的空闲连接：管理端半天
    没人点，下一次点开就吃一个 "MySQL server has gone away"。``pool_recycle`` 按
    默认 8 小时之前主动换连接。

    连接池 10+20：同步路由跑在 40 线程的 anyio 池里，默认 5+10 在并发高时会让
    线程在取连接上排队（最长 ``pool_timeout`` 30s）。每个进程最多 30 条，
    控制面 + 执行节点合计别超过 MySQL ``max_connections``（默认 151）。
    """
    return create_engine(
        cfg.sqlalchemy_url(),
        connect_args=cfg.sqlalchemy_connect_args(),
        json_serializer=json_codec.dump_text,
        json_deserializer=json_codec.loads,
        pool_pre_ping=True,
        pool_recycle=3600,
        pool_size=10,
        max_overflow=20,
        future=True,
    )


def make_sessionmaker(engine: Engine) -> sessionmaker[Session]:
    """Session 工厂。调用方每次调用现建一个 Session，不要挂到实例属性上——
    FastAPI 的同步路由跑在线程池里，一个 Session 被多线程共用会静默串数据。"""
    return sessionmaker(bind=engine, expire_on_commit=False, future=True)


def upsert(
    session: Session,
    table: Any,
    rows: list[dict[str, Any]],
    update_columns: tuple[str, ...],
) -> None:
    """一条语句完成「有则更新、无则插入」，冲突判定交给主键/唯一键。

    生产库是 MySQL，测试跑 SQLite，两边的 upsert 语法完全不同，而这件事必须是
    原子的——拆成 SELECT 再 INSERT/UPDATE 会在管理端并发保存时丢写。所以按方言
    分派，而不是退回读-改-写。
    """
    dialect = session.get_bind().dialect.name
    if dialect == "mysql":
        from sqlalchemy.dialects.mysql import insert as mysql_insert

        stmt = mysql_insert(table).values(rows)
        session.execute(
            stmt.on_duplicate_key_update(
                **{col: stmt.inserted[col] for col in update_columns}
            )
        )
        return
    if dialect == "sqlite":
        from sqlalchemy.dialects.sqlite import insert as sqlite_insert

        stmt = sqlite_insert(table).values(rows)
        session.execute(
            stmt.on_conflict_do_update(
                index_elements=[c.name for c in table.__table__.primary_key],
                set_={col: stmt.excluded[col] for col in update_columns},
            )
        )
        return
    raise NotImplementedError(f"upsert is not implemented for dialect {dialect!r}")
