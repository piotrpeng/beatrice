"""建表、就地迁移、schema 版本戳。"""

from __future__ import annotations

from sqlalchemy import func, inspect, select, text
from sqlalchemy.schema import AddConstraint, CreateIndex, CreateTable

from awb_common.db import upsert
from awb_common.store.models import NODE_INDEXES, NodeBase, OperatorRow, SchemaMetaRow
from awb_common.store.types import _now

# Execution Node 表结构版本，写进 schema_meta，供 DBA 判断某个库到第几版。
SCHEMA_VERSION = 9


class SchemaMixin:
    def _init_schema(self) -> None:
        self._reject_future_schema()
        self._drop_legacy_auth_tables()
        self._create_tables()
        self._drop_approvals_table()
        self._migrate_turns_usage_columns()
        self._migrate_turns_text_columns()
        self._migrate_operator_isolation_columns()
        self._migrate_workspace_quota_column()
        self._migrate_compliance_engine_column()
        self._migrate_turns_created_index()
        self._drop_turns_foreign_keys()
        self._migrate_usage_lifecycle_tables()
        self._restore_missing_indexes()
        self._drop_operator_control_plane_columns()
        self._stamp_schema_version()

    def _reject_future_schema(self) -> None:
        """拒绝用旧代码打开更新版本的 Node 库，避免启动迁移把版本戳降写。"""
        if "schema_meta" not in set(inspect(self.engine).get_table_names()):
            return
        with self.engine.connect() as conn:
            version = conn.scalar(
                text(
                    "SELECT version FROM schema_meta "
                    "WHERE component = 'execution-node'"
                )
            )
        if version is not None and int(version) > SCHEMA_VERSION:
            raise RuntimeError(f"unsupported execution-node schema version: {version}")

    def _create_tables(self) -> None:
        """建表。索引在建表之后、外键之前发，顺序按 :data:`NODE_INDEXES`。

        外键必须挂在索引之后：InnoDB 在 ADD CONSTRAINT 时找不到可用索引，会自己补一个
        以约束名命名的冗余索引，表定义就和现有库对不上了。
        """
        existing = set(inspect(self.engine).get_table_names())
        with self.engine.begin() as conn:
            for table in NodeBase.metadata.sorted_tables:
                if table.name in existing:
                    continue
                conn.execute(CreateTable(table, include_foreign_key_constraints=[]))
                for index in NODE_INDEXES:
                    if index.table is table:
                        conn.execute(CreateIndex(index))
                for fkc in sorted(table.foreign_key_constraints, key=lambda c: c.name or ""):
                    conn.execute(AddConstraint(fkc))

    def _restore_missing_indexes(self) -> None:
        """给已存在的表补回模型声明的索引。

        ``_create_tables`` 只处理整张缺失的表；现场若表还在但某条索引被误删，过去会
        永久缺失且启动照常成功。逐表按名字补齐，DDL 失败则拒绝启动，避免静默带病运行。
        """
        tables = set(inspect(self.engine).get_table_names())
        with self.engine.begin() as conn:
            for index in NODE_INDEXES:
                table = index.table
                if table is None or table.name not in tables:
                    continue
                if index.name not in self._indexes(table.name):
                    conn.execute(CreateIndex(index))

    def _stamp_schema_version(self) -> None:
        with self._session() as s:
            upsert(
                s,
                SchemaMetaRow,
                [
                    {
                        "component": "execution-node",
                        "version": SCHEMA_VERSION,
                        "updated_at": _now(),
                    }
                ],
                ("version", "updated_at"),
            )

    def ping(self) -> bool:
        with self._session() as s:
            row = s.execute(text("SELECT 1")).scalar()
        return bool(row)

    def _drop_approvals_table(self) -> None:
        with self._session() as s:
            s.execute(text("DROP TABLE IF EXISTS approvals"))

    def _migrate_turns_text_columns(self) -> None:
        """turns 只记用量，不落对话正文。

        老库里 input_text 存的是 `[usage_report source=…]` 备注、output_text 恒为
        空串、error 恒 NULL，改名并删掉后两列。
        """
        existing = self._columns("turns")
        with self._session() as s:
            if "input_text" in existing and "note" not in existing:
                s.execute(text("ALTER TABLE turns CHANGE COLUMN input_text note TEXT NULL"))
            elif "input_text" in existing:
                s.execute(text("ALTER TABLE turns DROP COLUMN input_text"))
            for column in ("output_text", "error"):
                if column in existing:
                    s.execute(text(f"ALTER TABLE turns DROP COLUMN {column}"))

    def _drop_turns_foreign_keys(self) -> None:
        """turns 不再外键到 sessions / operators。

        账号迁走后源节点删掉会话和账号，明细作为本节点的历史用量留着，外键会挡住这一步。
        索引不动。SQLite 只在测试里用，建表时已经没有外键。
        """
        if self.engine.dialect.name != "mysql":
            return
        names = {fk["name"] for fk in inspect(self.engine).get_foreign_keys("turns")}
        stale = [name for name in ("fk_turn_sess", "fk_turn_op") if name in names]
        if not stale:
            return
        drops = ", ".join(f"DROP FOREIGN KEY {name}" for name in stale)
        with self._session() as s:
            s.execute(text(f"ALTER TABLE turns {drops}"))

    def _migrate_workspace_quota_column(self) -> None:
        """Add per-operator quota override columns on DBs created before quotas."""
        existing = self._columns("operators")
        with self._session() as s:
            for column in ("workspace_quota_bytes", "token_quota_5h"):
                if column not in existing:
                    s.execute(text(f"ALTER TABLE operators ADD COLUMN {column} BIGINT NULL"))

    def _migrate_compliance_engine_column(self) -> None:
        """给 compliance_hits 补 engine 列。

        两个引擎的拒答语义完全不同：Claude 那侧 ``category`` 是 Anthropic 官方
        安全分类器的原始值（cyber / bio / …），codex 那侧是 app-server 回的
        结构化错误标识，而且协议里根本不带模型名。混在一张表里而不标引擎的话，
        管理端既解释不了空白的模型列，也说不清一条命中该按谁的口径追。

        1.1.0 的合规命中只来自 Claude；Codex 合规采集随 1.2.0 才接入。因此老行
        统一迁为 ``claude``，不能留空导致历史报表出现未知引擎桶。
        """
        existing = self._columns("compliance_hits")
        with self._session() as s:
            if "engine" not in existing:
                s.execute(
                    text(
                        "ALTER TABLE compliance_hits "
                        "ADD COLUMN engine VARCHAR(64) NOT NULL DEFAULT 'claude' AFTER session_id"
                    )
                )
            # 幂等空跑：稳定状态下没有空字符串可改，代价可以忽略，所以不加门槛。
            s.execute(
                text("UPDATE compliance_hits SET engine = 'claude' WHERE engine = ''")
            )
        # MODIFY COLUMN 不一样：InnoDB 上即便列定义没变也可能触发表重建或元数据
        # 锁，且会把没重述的列属性（比如 COMMENT）一并抹掉，列已经是这个状态就跳过。
        if self.engine.dialect.name != "mysql":
            return
        col = next(
            (c for c in inspect(self.engine).get_columns("compliance_hits") if c["name"] == "engine"),
            None,
        )
        default = str(col.get("default") or "").strip("'\"") if col else ""
        if col is not None and not col.get("nullable", True) and default == "claude":
            return
        with self._session() as s:
            s.execute(
                text(
                    "ALTER TABLE compliance_hits MODIFY COLUMN engine "
                    "VARCHAR(64) NOT NULL DEFAULT 'claude' "
                    "COMMENT '拒答来自哪个引擎：claude / codex；1.1.0 历史行统一为 claude'"
                )
            )

    def _drop_operator_control_plane_columns(self) -> None:
        """Remove account and mode fields that belong to the Control Plane."""
        existing = self._columns("operators")
        with self._session() as s:
            for column in ("password_hash", "isolation_mode"):
                if column in existing:
                    s.execute(text(f"ALTER TABLE operators DROP COLUMN {column}"))

    def _drop_legacy_auth_tables(self) -> None:
        """Physically remove legacy connection-pack secrets before schema migration."""
        with self._session() as s:
            s.execute(text("SET FOREIGN_KEY_CHECKS=0"))
            try:
                s.execute(text("DROP TABLE IF EXISTS claims"))
                s.execute(text("DROP TABLE IF EXISTS tokens"))
            finally:
                s.execute(text("SET FOREIGN_KEY_CHECKS=1"))

    def _migrate_turns_usage_columns(self) -> None:
        """Add usage columns on existing DBs created before usage tracking."""
        cols = {
            "input_tokens": "BIGINT NULL",
            "output_tokens": "BIGINT NULL",
            "cache_read_tokens": "BIGINT NULL",
            "cache_creation_tokens": "BIGINT NULL",
            "total_cost_usd": "DOUBLE NULL",
            "model": "VARCHAR(128) NULL",
            # 一轮里每个模型一行，同轮共用这个值；NULL 的老行按行本身算一轮。
            "turn_group": "VARCHAR(64) NULL",
            # 这一轮烧在哪个引擎上。没有这列的话管理端拆不出 token 归属，只能 join
            # sessions 或去解析 note 文本。老行没有引擎信息，按 claude 记。
            "engine": "VARCHAR(64) NOT NULL DEFAULT 'claude'",
            # 记账时这个引擎走订阅还是网关（v6 → v7）。老行不知道当时的通道，留 NULL。
            "auth_mode": "VARCHAR(32) NULL",
        }
        existing = self._columns("turns")
        with self._session() as s:
            for name, decl in cols.items():
                if name not in existing:
                    s.execute(text(f"ALTER TABLE turns ADD COLUMN {name} {decl}"))
        # index for per-operator day aggregates (ignore if exists)
        if "idx_turn_op_created" not in self._indexes("turns"):
            try:
                with self._session() as s:
                    s.execute(
                        text("CREATE INDEX idx_turn_op_created ON turns (operator_id, created_at)")
                    )
            except Exception:
                pass

    def _migrate_usage_lifecycle_tables(self) -> None:
        """用量生命周期（v5 → v6）。

        A3：operators 补 ``usage_send_bucket_id``（额度记账桶指针）。

        A1/A4a：四张日汇总表 + compactor 高水位由 :meth:`_create_tables` 建，
        此处不需要 ALTER。
        """
        if "usage_send_bucket_id" not in self._columns("operators"):
            with self._session() as s:
                s.execute(
                    text(
                        "ALTER TABLE operators "
                        "ADD COLUMN usage_send_bucket_id VARCHAR(64) NULL "
                        "COMMENT '当前额度记账桶（usage_send_bucket.id）' "
                        "AFTER token_quota_5h"
                    )
                )

    def _migrate_turns_created_index(self) -> None:
        """给 turns 补 created_at 单列索引（v4 → v5）。

        全局按时间窗口的报表走不进 ``idx_turn_op_created`` —— 那条的前导列是
        operator_id。补这一条之后，窄窗口从「扫全表」变成「扫窗口」。

        建索引会锁住写入一小会儿（36 万行实测 4.8 秒），所以放在启动路径里一次性
        做掉，而不是等第一次查报表时才建。老库行数多的话这一下会比较久，DBA 想自己
        控制时机就先跑 ``deploy/production/sql/alter-node-1.1.0-to-1.2.0.sql``，
        这里检测到已存在会直接跳过。
        """
        if "idx_turn_created" in self._indexes("turns"):
            return
        with self._session() as s:
            s.execute(text("CREATE INDEX idx_turn_created ON turns (created_at)"))

    def _migrate_operator_isolation_columns(self) -> None:
        """Add isolation/lifecycle columns on DBs created before OS isolation."""
        cols = {
            "unix_user": "VARCHAR(128) NULL",
            "unix_uid": "BIGINT NULL",
            "unix_gid": "BIGINT NULL",
            "home_dir": "TEXT NULL",
            "credential_mode": "VARCHAR(32) NOT NULL DEFAULT 'inherit'",
            "lifecycle": "VARCHAR(32) NOT NULL DEFAULT 'active'",
            "created_unix": "TINYINT(1) NOT NULL DEFAULT 0",
            "updated_at": "VARCHAR(32) NULL",
            "model_group_id": "VARCHAR(64) NULL",
            "kind": "VARCHAR(16) NOT NULL DEFAULT 'human'",
        }
        existing = self._columns("operators")
        with self._session() as s:
            for name, decl in cols.items():
                if name not in existing:
                    s.execute(text(f"ALTER TABLE operators ADD COLUMN {name} {decl}"))
        self._migrate_operator_unix_uid_unique()

    def _migrate_operator_unix_uid_unique(self) -> None:
        """Unique unix_uid among rows that still have a binding.

        MySQL unique indexes allow multiple NULLs, so isolation-off / archived
        rows that cleared the binding do not collide. Duplicate non-NULL values
        (legacy collisions) skip the index until repaired.
        """
        if "uq_operators_unix_uid" in self._indexes("operators"):
            return
        with self._session() as s:
            dupes = s.execute(
                select(OperatorRow.unix_uid)
                .where(OperatorRow.unix_uid.is_not(None))
                .group_by(OperatorRow.unix_uid)
                .having(func.count() > 1)
            ).first()
        if dupes:
            return
        try:
            with self._session() as s:
                s.execute(
                    text("CREATE UNIQUE INDEX uq_operators_unix_uid ON operators (unix_uid)")
                )
        except Exception:
            pass

    def ensure_unix_uid_unique_index(self) -> None:
        """Retry unique-index creation after collisions have been repaired."""
        self._migrate_operator_unix_uid_unique()

    def drop_unix_uid_unique_index(self) -> None:
        """Test helper: allow inserting a legacy colliding unix_uid."""
        try:
            with self._session() as s:
                s.execute(text("DROP INDEX uq_operators_unix_uid ON operators"))
        except Exception:
            pass

    def wipe_all_tables(self) -> None:
        """Test helper: truncate all app tables."""
        tables = [
            "turns",
            "sessions",
            "workspaces",
            "operators",
            "platform_settings",
        ]
        with self._session() as s:
            s.execute(text("SET FOREIGN_KEY_CHECKS=0"))
            for t in tables:
                s.execute(text(f"TRUNCATE TABLE `{t}`"))
            s.execute(text("SET FOREIGN_KEY_CHECKS=1"))
