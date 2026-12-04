"""执行节点的元数据库入口：把各聚合的 mixin 组合成一个 :class:`Store`。"""

from __future__ import annotations

from contextlib import contextmanager
from pathlib import Path
from typing import Iterator

from sqlalchemy import inspect
from sqlalchemy.orm import Session as SASession

from awb_common.db import MysqlConfig, ensure_database, make_engine, make_sessionmaker
from awb_common.store.compliance import ComplianceMixin
from awb_common.store.operators import OperatorMixin
from awb_common.store.schema import SchemaMixin
from awb_common.store.sessions import SessionMixin
from awb_common.store.settings import PlatformSettingMixin
from awb_common.store.transfer import TransferMixin
from awb_common.store.usage import UsageMixin
from awb_common.store.usage_compaction import UsageCompactionMixin
from awb_common.store.usage_metering import UsageMeteringMixin
from awb_common.store.workspaces import WorkspaceMixin


class Store(
    SchemaMixin,
    OperatorMixin,
    WorkspaceMixin,
    SessionMixin,
    UsageMixin,
    UsageMeteringMixin,
    ComplianceMixin,
    UsageCompactionMixin,
    PlatformSettingMixin,
    TransferMixin,
):
    """MySQL-backed metadata store. File trees live under operators_root.

    各 mixin 之间只通过 ``self.`` 互调，运行时由这个组合类兜住——它们互相 import
    会成环，也会把「一个聚合一个文件」的边界重新糊掉。
    """

    def __init__(self, mysql: MysqlConfig, operators_root: Path) -> None:
        self.mysql = mysql
        self.operators_root = Path(operators_root)
        self.operators_root.mkdir(parents=True, exist_ok=True)
        if self.mysql.create_database:
            self._ensure_database()
        self.engine = make_engine(self.mysql)
        self._sessionmaker = make_sessionmaker(self.engine)
        self._init_schema()

    def _ensure_database(self) -> None:
        """Create database if missing (connect without default schema)."""
        ensure_database(self.mysql, retries=30)

    @contextmanager
    def _session(self) -> Iterator[SASession]:
        """每次调用现建一个 Session，绝不挂到实例上。

        Store 是进程内单例，同步路由跑在线程池里，一个 Session 被多个线程共用会
        静默串数据。
        """
        with self._sessionmaker() as s:
            try:
                yield s
                s.commit()
            except Exception:
                s.rollback()
                raise

    def _columns(self, table: str) -> set[str]:
        return {c["name"] for c in inspect(self.engine).get_columns(table)}

    def _indexes(self, table: str) -> set[str]:
        return {str(i.get("name") or "") for i in inspect(self.engine).get_indexes(table)}
