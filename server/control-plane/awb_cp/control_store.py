from __future__ import annotations

import hashlib
import hmac
import logging
import secrets
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any, Iterator

from sqlalchemy import Engine, bindparam, delete, func, inspect, select, text, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, defer

from awb_common import json_codec
from awb_common.credentials import hash_password, verify_password_hash
from awb_common.db import (
    MysqlConfig,
    ensure_database,
    make_engine,
    make_sessionmaker,
    upsert,
)
from awb_common.engine import DEFAULT_ENGINE, VALID_ENGINES
from awb_cp import models as m
from awb_cp.admin_events import track as track_admin_change
from awb_cp.team import models as _team_models  # noqa: F401 - 注册 Team 表，create_all 一并建出

log = logging.getLogger("awb.control.store")

SCHEMA_VERSION = 14

#: 迁移还没冻结账号的阶段：这时用户照常在源节点上用。
MIGRATION_UNFROZEN_PHASES = ("preflight", "provision", "precopy")

#: 批量 UPDATE / DELETE 不需要把结果同步回 Session —— 本模块的方法要么直接返回
#: rowcount，要么另开一个 Session 重新读，没有任何在途 ORM 实例需要保持一致。
_NO_SYNC = {"synchronize_session": False}

#: 已从 team_* ORM 删掉、启动时从旧库上删掉的列（表名, 列名, 一并删掉的改动记录字段；不是员工的列为 None）
_RETIRED_TEAM_COLUMNS = (
    ("team_employees", "custom_args_json", "custom_args"),
    # 数字员工不再有自己的额度（用量记在叫它干活的人头上），「员工额度用到 80% / 用完」的通知去重记录不要了
    ("team_employees", "quota_alert_window", None),
    # 目标没进展不再按档位退避（ADR-0047），空转退避档位不要了
    ("team_goals", "idle_level", None),
    # 模板安装改成每名数字员工各选引擎、模型，安装记录上的一套不再有意义
    ("team_template_installs", "engine", None),
    ("team_template_installs", "model", None),
    # 目标重做（ADR-0032）：复盘 / 停滞 / 计划确认 / 连续失败上限 / 合并审批开关 / 进展汇报换成闭环、阶梯、账本
    *(("team_goals", c, None) for c in (
        "review_interval_seconds", "require_plan_confirm", "plan", "plan_submitted_at", "plan_confirmed_at",
        "plan_confirmed_by", "unchanged_reviews", "stalled_at", "next_review_at", "last_review_at", "due_reminded_at",
        "fail_limit", "stop_when", "consecutive_failures", "require_merge_approval", "submitted_at")),
    # 换路阶梯不再请顾问（第 2 级改成新会话清空重来），1.7.0 开发期加过的顾问列删掉
    ("team_goals", "consultant_id", None),
    # 不再有子目标：存量子目标变成独立目标（_detach_sub_goals）
    ("team_goals", "parent_id", None),
    # 委托单并进目标（_fold_goal_contract）：范围、约束留在目标的五段里，不许改的文件并进约束
    *(("team_goals", c, None) for c in (
        "scope_project_ids_json", "protected_paths_json", "ssh_hosts_json", "contract_version", "merge_policy",
        "auto_achieve")),
    # 目标改由 AI 评估判达成（ADR-0036，_fold_goal_checks）：判据并进达成条件，没有确认判据、待验收这两步
    *(("team_goals", c, None) for c in (
        "verifier_confirmed_at", "verifier_confirmed_by", "verified_at", "checks_requested_at", "checks_purpose")),
    # 达成只由评估判（ADR-0042）：没有人手动标达成了，「谁标的」不再有
    ("team_goals", "achieved_by", None),
    ("team_goal_iterations", "regressed_json", None),
    ("team_merge_requests", "decided_by", None),
    # 去掉待定决策（ADR-0041，_fold_goal_decisions）：存量决策转成已知事实
    *(("team_goal_ledger", c, None) for c in ("options_json", "default_choice", "answer", "answered_by", "answered_at")),
    *(("team_goal_updates", c, None) for c in (
        "achievements", "next_steps", "risks", "decisions_json", "kr_changes_json", "abandoned")),
    # 渠道凭证不再加密（ADR-0043）：1.7.0 开发期按旧加密存的连接解不开了，断开后由人重新连
    ("team_channel_installations", "secrets_enc", None),
)
#: 已从 team_* ORM 删掉、启动时从旧库上删掉的整张表（实时事件改为只在内存里推送；关键结果、判据并进达成条件；
#: 委托单没有版本了）
_RETIRED_TEAM_TABLES = ("team_events", "team_goal_kr_changes", "team_goal_key_results", "team_goal_contract_versions",
                        "team_goal_check_results", "team_goal_checks")
_COMPARATOR_SIGN = {"gte": "≥", "lte": "≤", "eq": "="}


def _number(value: Any) -> str:
    return f"{float(value):g}"


def _done_line(kind: str, name: str, command: str, project: str | None, metric: Any = None) -> str:
    """一条旧判据 → 达成条件里的一行（启动迁移和模板快照迁移共用；alter SQL 同一口径）。"""
    if kind != "command":
        return name
    where = f"在项目「{project}」里" if project else ""
    line = f"{name}：{where}运行 `{command}`，退出码为 0"
    metric = json_codec.loads(metric) if isinstance(metric, (str, bytes)) else metric
    if isinstance(metric, dict) and metric.get("pattern"):
        line += (f"，且输出里 /{metric['pattern']}/ 取到的数 {_COMPARATOR_SIGN.get(metric.get('comparator'), '≥')} "
                 f"{_number(metric.get('target') or 0)}{metric.get('unit') or ''}")
    return line


def _protected_line(paths: list[str]) -> str:
    return "不许改这些文件：" + ", ".join(paths)


def _json_list(value: Any) -> list[str]:
    """原始 SQL 读出来的 JSON 数组列（SQLite / MySQL 都是字符串）。"""
    parsed = json_codec.loads(value) if isinstance(value, (str, bytes)) else value
    return [str(x) for x in parsed] if isinstance(parsed, list) else []


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def iso_utc(value: datetime | None = None) -> str:
    return (value or utc_now()).astimezone(timezone.utc).isoformat(timespec="seconds")


def new_id(prefix: str) -> str:
    return prefix + uuid.uuid4().hex


def new_opaque_token(prefix: str) -> str:
    return prefix + secrets.token_urlsafe(32)


def hash_secret(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


class ControlStoreError(RuntimeError):
    code = "control_store_error"


class ConflictError(ControlStoreError):
    code = "conflict"


class NotFoundError(ControlStoreError):
    code = "not_found"


class AuthenticationError(ControlStoreError):
    code = "authentication_failed"


class SessionRevokedError(AuthenticationError):
    """票被登出 / 改密码作废（会话代数已推进）。客户端据此提示「已在别处退出」。"""

    code = "auth_session_revoked"


class UserDisabledError(AuthenticationError):
    """账号已被停用或删除。客户端据此提示「账号已被停用」。"""

    code = "auth_user_disabled"


#: 管理端可覆盖的模型属性列（都在 model_overrides 表上）。
MODEL_ATTRIBUTE_COLUMNS = (
    "display_name_override",
    "context_window",
    "is_oneshot",
    "is_manual",
    "custom_efforts",
)


def _normalize_engine(engine: Any) -> str:
    value = str(engine or "").strip().lower()
    return value if value in VALID_ENGINES else DEFAULT_ENGINE


def _group_models_references_models(engine: Engine) -> bool:
    """SQLite：model_group_models 是否还有指向 models 的外键。"""
    with engine.connect() as conn:
        sql = conn.execute(
            text("SELECT sql FROM sqlite_master WHERE type='table' AND name='model_group_models'")
        ).scalar()
    return bool(sql) and "REFERENCES models" in str(sql)


def _mysql_fk_to_models(engine: Engine) -> str | None:
    """MySQL：model_group_models 上指向 models 的外键约束名，没有则 None。"""
    with engine.connect() as conn:
        name = conn.execute(
            text(
                "SELECT CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE "
                "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='model_group_models' "
                "AND REFERENCED_TABLE_NAME='models' AND REFERENCED_COLUMN_NAME='id' "
                "LIMIT 1"
            )
        ).scalar()
    return str(name) if name else None


def _override_row(row: m.ModelOverride) -> dict[str, Any]:
    """model_overrides 的一行 → 稳定 dict。"""
    return {
        "engine": row.engine,
        "model_id": row.model_id,
        "display_name_override": row.display_name_override,
        "context_window": int(row.context_window) if row.context_window is not None else None,
        "is_oneshot": bool(row.is_oneshot),
        "is_manual": bool(row.is_manual),
        "custom_efforts": list(row.custom_efforts) if row.custom_efforts else None,
        "updated_at": row.updated_at,
    }


def _override_entry(row: dict[str, Any]) -> dict[str, Any]:
    """一行覆盖 → 推给节点的 override 条目；没有任何覆盖时返回空 dict。"""
    entry: dict[str, Any] = {}
    if row.get("display_name_override"):
        entry["display_name"] = str(row["display_name_override"])
    if row.get("context_window"):
        entry["context_window"] = int(row["context_window"])
    if row.get("is_oneshot"):
        entry["oneshot"] = True
    if row.get("is_manual"):
        entry["manual"] = True
    if row.get("custom_efforts"):
        entry["efforts"] = list(row["custom_efforts"])
    return entry


class ControlStore:
    """Control Plane fact store（SQLAlchemy ORM），schema 版本见 SCHEMA_VERSION。"""

    def __init__(self, mysql: MysqlConfig | None = None, *, engine: Engine | None = None) -> None:
        """生产传 ``mysql``；测试传一个现成的 ``engine``（SQLite 内存库）。

        两个都给或都不给一律报错——「都不给」会静默连到默认的本机 MySQL，
        「都给」则说不清到底连的是哪一个。
        """
        if (mysql is None) == (engine is None):
            raise ValueError("ControlStore takes exactly one of mysql= or engine=")
        self.mysql = mysql
        if mysql is not None:
            if mysql.create_database:
                self._ensure_database()
            engine = make_engine(mysql)
        assert engine is not None
        self.engine = engine
        self._sessionmaker = make_sessionmaker(engine)
        self._init_schema()

    def bind_admin_events(self, events: Any) -> None:
        events.bind(self._sessionmaker)

    def _ensure_database(self) -> None:
        ensure_database(self.mysql)

    @contextmanager
    def _session(self) -> Iterator[Session]:
        """每次调用现开一个 Session。

        ControlStore 是进程内单例，而 FastAPI 的同步路由跑在线程池里；Session 一旦
        挂到实例属性上就会被多个线程共用，静默串数据。
        """
        session = self._sessionmaker()
        try:
            yield session
            session.commit()
        except Exception:
            session.rollback()
            raise
        finally:
            session.close()

    def _init_schema(self) -> None:
        # 先拒绝未来版本，再让当前 ORM 补建表。否则旧镜像连到未来 schema 时，哪怕随后
        # 报 unsupported，也已经被 create_all 写入了旧版表结构。
        existing_tables = set(inspect(self.engine).get_table_names())
        version: int | None = None
        if "schema_meta" in existing_tables:
            with self.engine.connect() as conn:
                version = conn.scalar(
                    text("SELECT version FROM schema_meta WHERE component='control-plane'")
                )
        if version is not None and version > SCHEMA_VERSION:
            raise ControlStoreError(f"unsupported control schema version: {version}")

        m.ControlBase.metadata.create_all(self.engine)
        needs_override_import = False
        needs_engine_upgrade = False
        needs_drop_effort_columns = False
        needs_drop_model_registry = False
        needs_drop_control_sessions = False
        with self._session() as session:
            if version is not None and version < 2:
                for statement in (
                    "ALTER TABLE users ADD COLUMN lifecycle VARCHAR(32) NOT NULL DEFAULT 'active' AFTER active",
                    "ALTER TABLE nodes ADD COLUMN desired_config_revision BIGINT NOT NULL DEFAULT 0 AFTER metadata_json",
                    "ALTER TABLE nodes ADD COLUMN applied_config_revision BIGINT NOT NULL DEFAULT 0 AFTER desired_config_revision",
                    "ALTER TABLE nodes ADD COLUMN config_sync_status VARCHAR(32) NOT NULL DEFAULT 'pending' AFTER applied_config_revision",
                    "ALTER TABLE nodes ADD COLUMN config_sync_error TEXT NULL AFTER config_sync_status",
                    "ALTER TABLE nodes ADD COLUMN config_applied_at VARCHAR(40) NULL AFTER config_sync_error",
                ):
                    session.execute(text(statement))
            if version is not None and version < 3:
                # nodes.maintenance 从来没有写入方，读出来第一件事就是丢掉。
                session.execute(text("ALTER TABLE nodes DROP COLUMN maintenance"))
            if version is not None and version < 4:
                # 模型分组：users 加一列指向分组。三张新表由 create_all 建好，
                # 只有已存在的 users 需要补列和外键。
                have = {col["name"] for col in inspect(self.engine).get_columns("users")}
                if "model_group_id" not in have:
                    for statement in (
                        "ALTER TABLE users ADD COLUMN model_group_id VARCHAR(64) NULL AFTER lifecycle",
                        "ALTER TABLE users ADD KEY idx_control_users_model_group (model_group_id)",
                        "ALTER TABLE users ADD CONSTRAINT fk_control_users_model_group "
                        "FOREIGN KEY (model_group_id) REFERENCES model_groups(id) ON DELETE SET NULL",
                    ):
                        session.execute(text(statement))
            if version is not None and version < 5:
                # v4 的模型属性只存在 runtime.config 的 JSON 里。v5 之后属性行落到
                # model_overrides（见下面的 v6），所以这里只标记「要从 JSON 补一次」，
                # 不再往 models 表加早已废弃的列。
                needs_override_import = True
            if version is not None and version < 6:
                # 属性覆盖从 models 拆到 model_overrides（主键带 engine），分组绑定
                # 也补 engine 列。两件事都必须按旧数据回填，否则升级后管理端会看到
                # 「覆盖全没了」。
                needs_engine_upgrade = True
            if version is not None and version < 7:
                # v7 删掉 model_overrides 上的旧档位列 efforts / default_effort，
                # 存量值不迁移。管理员自定义档位从 v12 起存在 custom_efforts 列。
                needs_drop_effort_columns = True
            if version is not None and version < 8:
                # 目录不再有登记表：模型「存不存在」由当期上游目录回答，不再物化成
                # 一张只增不删的 models 表。分组绑定随之去掉指向 models 的外键，
                # 让「刷新后自动剪掉下架模型」可以安全执行。model_overrides 加
                # is_manual 列，保留「管理员手工添加」这个显式行为。
                needs_drop_model_registry = True
            if version is not None and version < 10:
                # 登录凭证收成一枚：回填最近登录后删掉 control_sessions。字段和表的
                # 实际状态会在下面再次检查，以续跑旧实现留下的半迁移库。
                needs_drop_control_sessions = True

        # schema_meta 只表示完整迁移已完成。旧实现可能先 stamp 11、再逐步做 DDL，
        # 所以还要按实际结构检测半迁移状态；这些步骤全部可重入，成功后才写版本号。
        tables = set(inspect(self.engine).get_table_names())
        if "models" in tables:
            needs_engine_upgrade = True
            needs_drop_model_registry = True
        group_columns = {
            col["name"] for col in inspect(self.engine).get_columns("model_group_models")
        }
        group_pk = inspect(self.engine).get_pk_constraint("model_group_models").get(
            "constrained_columns"
        ) or []
        if "engine" not in group_columns or group_pk != ["group_id", "engine", "model_id"]:
            needs_engine_upgrade = True
        override_columns = {
            col["name"] for col in inspect(self.engine).get_columns("model_overrides")
        }
        if {"efforts", "default_effort"} & override_columns:
            needs_drop_effort_columns = True
        # v12：管理员自定义档位列。按实际结构判断，老库和半迁移库都能补上。
        needs_custom_efforts_column = "custom_efforts" not in override_columns
        # v13：迁移进度列（按轮的字节进度 + 取消标记），去掉整包归档时代的 payload_bytes / sha256。
        migration_columns = {
            col["name"] for col in inspect(self.engine).get_columns("operator_migrations")
        }
        user_columns = {col["name"] for col in inspect(self.engine).get_columns("users")}
        if "control_sessions" in tables or not {"session_epoch", "last_login_at"} <= user_columns:
            needs_drop_control_sessions = True
        # v14：users.kind（human / ai，数字员工）。按实际列判断，可重入。
        needs_user_kind_column = "kind" not in user_columns
        # 同版本追加：users.avatar（本人改的头像 data URL），存量行为 NULL
        needs_user_avatar_column = "avatar" not in user_columns
        # 同版本追加：users.ldap_username（绑定的域账号），存量行为 NULL = 照旧用本地密码
        needs_user_ldap_column = "ldap_username" not in user_columns

        if needs_override_import:
            self._import_legacy_model_overrides()
        if needs_engine_upgrade:
            self._upgrade_model_overrides_to_engine()
            self._upgrade_group_models_to_engine()
        if needs_drop_effort_columns:
            self._drop_override_effort_columns()
        if needs_custom_efforts_column:
            with self._session() as session:
                session.execute(text("ALTER TABLE model_overrides ADD COLUMN custom_efforts JSON NULL"))
        if needs_drop_model_registry:
            self._drop_model_registry()
        if needs_drop_control_sessions:
            self._drop_control_sessions()
        self._upgrade_migration_progress(migration_columns)
        # 工作流 owner（team_workflows.owner_id）：列是新加的才回填一次，之后不再碰
        workflow_owner_missing = "team_workflows" in tables and "owner_id" not in {
            col["name"] for col in inspect(self.engine).get_columns("team_workflows")
        }
        employee_number_missing = "team_employees" in tables and "number" not in {
            col["name"] for col in inspect(self.engine).get_columns("team_employees")
        }
        self._add_missing_team_columns()
        self._add_missing_team_indexes()
        self._recolor_builtin_statuses()
        self._backfill_platform_details()
        if "team_issues" in existing_tables:
            from awb_cp.team.issue_attachment_refs import repair_description_attachment_ids
            from awb_cp.team.schema_sql import issue_requester_backfill

            with self._session() as session:
                session.execute(text(issue_requester_backfill()))
                repair_description_attachment_ids(session)
        if "team_project_preferences" in existing_tables:
            from awb_cp.team.schema_sql import project_group_backfill

            with self._session() as session:
                session.execute(text(project_group_backfill()))
        if "team_autopilot_runs" in existing_tables:
            from awb_cp.team.autopilots import backfill_project_scope

            with self._session() as session:
                backfill_project_scope(session)
        if "team_chat_submissions" in existing_tables:
            from awb_cp.team.chat import backfill_chat_submissions

            with self._session() as session:
                backfill_chat_submissions(session)
        if workflow_owner_missing:
            self._backfill_workflow_owners()
        if employee_number_missing:
            self._backfill_employee_numbers()
        if needs_user_kind_column:
            after = " AFTER lifecycle" if self.engine.dialect.name == "mysql" else ""
            with self._session() as session:
                session.execute(
                    text(f"ALTER TABLE users ADD COLUMN kind VARCHAR(16) NOT NULL DEFAULT 'human'{after}")
                )
        if needs_user_avatar_column:
            mysql = self.engine.dialect.name == "mysql"
            with self._session() as session:
                session.execute(
                    text("ALTER TABLE users ADD COLUMN avatar " + ("MEDIUMTEXT NULL AFTER kind" if mysql else "TEXT NULL"))
                )
        if needs_user_ldap_column:
            mysql = self.engine.dialect.name == "mysql"
            with self._session() as session:
                session.execute(
                    text("ALTER TABLE users ADD COLUMN ldap_username VARCHAR(128) NULL"
                         + (" AFTER last_login_at" if mysql else ""))
                )
                session.execute(
                    text("CREATE UNIQUE INDEX uq_control_users_ldap_username ON users (ldap_username)")
                )
        self._capitalize_default_display_names()
        with self._session() as session:
            upsert(
                session,
                m.SchemaMeta,
                [{"component": "control-plane", "version": SCHEMA_VERSION, "updated_at": iso_utc()}],
                ("version", "updated_at"),
            )

    def _backfill_workflow_owners(self) -> None:
        """存量的命名工作流归到它所在空间最早的 owner / admin 名下（加入时间 team_members.created_at 最早）。Default 不归任何人。"""
        with self._session() as session:
            session.execute(text(
                "UPDATE team_workflows SET owner_id = ("
                " SELECT m.user_id FROM team_members m"
                " WHERE m.space_id = team_workflows.space_id AND m.role IN ('owner', 'admin')"
                " ORDER BY m.created_at, m.user_id LIMIT 1)"
                " WHERE is_default = 0 AND owner_id IS NULL"
            ))

    def _backfill_employee_numbers(self) -> None:
        """存量数字员工按建档时间在各自空间里从 1 发工号（删掉的也占号），空间的工号计数器停在最大号。"""
        with self._session() as session:
            rows = session.execute(text(
                "SELECT user_id, space_id FROM team_employees ORDER BY space_id, created_at, user_id")).all()
            counters: dict[str, int] = {}
            for user_id, space_id in rows:
                counters[space_id] = counters.get(space_id, 0) + 1
                session.execute(text("UPDATE team_employees SET number = :n WHERE user_id = :u"),
                                {"n": counters[space_id], "u": user_id})
            for space_id, top in counters.items():
                session.execute(text("UPDATE team_spaces SET employee_counter = :n WHERE id = :s"),
                                {"n": top, "s": space_id})

    def _capitalize_default_display_names(self) -> None:
        """显示名还是建号时默认填的用户名（逐字相同）的真人账号，改成首字母大写；管理员改过的、数字员工不动。可重入。"""
        with self._session() as session:
            rows = session.execute(text(
                "SELECT id, username, display_name FROM users WHERE kind = 'human'")).all()
            for user_id, username, display_name in rows:
                fixed = username[:1].upper() + username[1:]
                if display_name == username and fixed != username:
                    session.execute(text("UPDATE users SET display_name = :d WHERE id = :id"), {"d": fixed, "id": user_id})

    def _backfill_platform_details(self) -> None:
        """2.0.0 之前平台写的时间线 / 评论（details_json 为空）按英文模板解析出文案 key + 参数补上；不是平台模板的
        记成 ``{}``，下次启动不再重扫，界面照旧显示 content。可重入。一行解析出错只记日志、记成 ``{}``，不挡启动。"""
        from awb_cp.team.platform_text import GOAL_EVENTS, legacy_comment_details, legacy_goal_details

        def parse(table: str, row_id: str, fn: Any, *args: Any) -> dict[str, Any]:
            try:
                return fn(*args) or {}
            except Exception:  # noqa: BLE001 - 历史数据千奇百怪，解析不了就不本地化，CP 照常起
                log.warning("platform text backfill: cannot parse %s %s", table, row_id, exc_info=True)
                return {}

        events = ", ".join(f"'{e}'" for e in GOAL_EVENTS)
        with self._session() as session:
            goal_rows = session.execute(text(
                "SELECT id, event, content FROM team_goal_updates "
                f"WHERE kind = 'system' AND event IN ({events}) AND details_json IS NULL")).all()
            comment_rows = session.execute(text(
                "SELECT id, content FROM team_comments WHERE author_type = 'system' AND details_json IS NULL")).all()
            for row_id, event, content in goal_rows:
                details = parse("team_goal_updates", row_id, legacy_goal_details, event, content or "")
                session.execute(text("UPDATE team_goal_updates SET details_json = :d WHERE id = :id"),
                                {"d": json_codec.dump_text(details), "id": row_id})
            for row_id, content in comment_rows:
                details = parse("team_comments", row_id, legacy_comment_details, content or "")
                session.execute(text("UPDATE team_comments SET details_json = :d WHERE id = :id"),
                                {"d": json_codec.dump_text(details), "id": row_id})
            if goal_rows or comment_rows:
                log.info("platform text backfill: %d goal updates, %d comments", len(goal_rows), len(comment_rows))

    def _recolor_builtin_statuses(self) -> None:
        """内置状态还是旧默认色的改成现在的默认色（状态六色表，ADR-0037）；用户改过颜色的不动。可重入。"""
        from awb_cp.team.statuses import RECOLORED_BUILTINS

        with self._session() as session:
            for key, (old, new) in RECOLORED_BUILTINS.items():
                session.execute(
                    text("UPDATE team_statuses SET color = :new WHERE is_system = 1 AND `key` = :key AND color = :old"),
                    {"new": new, "key": key, "old": old},
                )

    def _add_missing_team_columns(self) -> None:
        """team_* 表在同一个 schema 版本里新增的列补到已建的库上（create_all 只建缺的表、不补列）。

        只加可空或带默认值的列，按 ORM 生成 DDL；MySQL 上还把旧库里单精度 FLOAT 的列改成 ORM 的 DOUBLE、
        ORM 已改成 MEDIUMTEXT 的 TEXT 列加宽。可重入。
        """
        from sqlalchemy import Double
        from sqlalchemy.schema import CreateColumn

        inspector = inspect(self.engine)
        tables = set(inspector.get_table_names())
        mysql = self.engine.dialect.name == "mysql"
        with self._session() as session:
            # ORM 里 NOT NULL 的列在库里却可空（下面按可空补上的，或旧版本这样补过的）：存量的 NULL 回填成 ORM 默认值，
            # 否则接口会把 null 吐给只认字符串 / 数字的客户端
            backfill: list[tuple[str, Any]] = []
            for table in m.ControlBase.metadata.sorted_tables:
                if not table.name.startswith("team_") or table.name not in tables:
                    continue
                existing = {col["name"]: col for col in inspector.get_columns(table.name)}
                have = set(existing)
                for column in table.columns:
                    if column.name in have:
                        if existing[column.name]["nullable"] and not column.nullable:
                            backfill.append((table.name, column))
                        widen = type(column.type.dialect_impl(self.engine.dialect)).__name__ == "MEDIUMTEXT" and \
                            type(existing[column.name]["type"]).__name__ == "TEXT"
                        if mysql and (widen or isinstance(column.type, Double) and
                                      type(existing[column.name]["type"]).__name__ == "FLOAT"):
                            ddl = str(CreateColumn(column).compile(dialect=self.engine.dialect)).strip()
                            session.execute(text(f"ALTER TABLE {table.name} MODIFY COLUMN {ddl}"))
                        # ORM 指定了排序规则（如共享文件夹路径的 utf8mb4_bin）而旧库建表时没有：改过来
                        want = getattr(column.type.dialect_impl(self.engine.dialect), "collation", None)
                        if mysql and want and getattr(existing[column.name]["type"], "collation", None) != want:
                            ddl = str(CreateColumn(column).compile(dialect=self.engine.dialect)).strip()
                            session.execute(text(f"ALTER TABLE {table.name} MODIFY COLUMN {ddl}"))
                        continue
                    ddl = str(CreateColumn(column).compile(dialect=self.engine.dialect)).strip()
                    if not column.nullable and column.server_default is None:
                        # JSON 列在 MySQL 上不能带默认值：先按可空加，存量行回填 ORM 的标量默认值，没有标量默认值的由应用层兜底读
                        ddl = ddl.replace(" NOT NULL", "")
                        backfill.append((table.name, column))
                    session.execute(text(f"ALTER TABLE {table.name} ADD COLUMN {ddl}"))
            # 已从 ORM 删掉的列：留着的 NOT NULL JSON 列会让 MySQL 插入失败
            # 先把要删的列都查出来再动手：SQLite 上 inspector 和 session 共用连接，中途再查会回滚前面的写入
            retired_cols = {t: {c["name"] for c in inspector.get_columns(t)}
                            for t in {t for t, _c, _f in _RETIRED_TEAM_COLUMNS} if t in tables}
            goal_indexes = {i["name"] for i in inspector.get_indexes("team_goals")} if "team_goals" in tables else set()
            check_cols = {c["name"] for c in inspector.get_columns("team_goal_checks")} \
                if "team_goal_checks" in tables else set()
            for table_name, column in backfill:
                if column.default is not None and column.default.is_scalar:
                    session.execute(text(f"UPDATE {table_name} SET {column.name} = :d WHERE {column.name} IS NULL")
                                    .bindparams(bindparam("d", column.default.arg, type_=column.type)))
            if "require_plan_confirm" in retired_cols.get("team_goals", set()):
                self._migrate_goal_redesign(session, tables, goal_indexes)
            if "parent_id" in retired_cols.get("team_goals", set()):
                self._detach_sub_goals(session, goal_indexes)
            if "protected_paths_json" in retired_cols.get("team_goals", set()):
                self._fold_goal_contract(session)
            if "team_goal_checks" in tables:
                self._fold_goal_checks(session, check_cols)
            if "team_goals" in tables:
                self._settle_goal_states(session, retired_cols.get("team_goals", set()))
            if "team_templates" in tables:
                self._fold_template_goals(session)
            if "default_choice" in retired_cols.get("team_goal_ledger", set()):
                self._fold_goal_decisions(session)
            if "secrets_enc" in retired_cols.get("team_channel_installations", set()):
                session.execute(text("UPDATE team_channel_installations SET status = 'revoked', secrets_json = '{}' "
                                     "WHERE secrets_json IS NULL"))
            for table_name, column_name, revision_field in _RETIRED_TEAM_COLUMNS:
                if column_name in retired_cols.get(table_name, set()):
                    session.execute(text(f"ALTER TABLE {table_name} DROP COLUMN {column_name}"))
                    if revision_field:
                        session.execute(text("DELETE FROM team_employee_revisions WHERE field = :f"),
                                        {"f": revision_field})
            for table_name in _RETIRED_TEAM_TABLES:
                if table_name in tables:
                    session.execute(text(f"DROP TABLE {table_name}"))

    def _migrate_goal_redesign(self, session: Any, tables: set[str], goal_indexes: set[str]) -> None:
        """目标重做（ADR-0032）的存量数据：在删旧列、旧表之前跑，只跑一次（看 ``require_plan_confirm`` 还在不在）。

        状态改名（待验收的算已达成）；``stop_when`` 成为停止条件；每条关键结果转成达成条件里的一行；计划文本转成
        一条里程碑；进展汇报转成账本里的尝试记录。"""
        now = iso_utc()
        session.execute(text(
            "UPDATE team_goals SET achieved_at = COALESCE(achieved_at, submitted_at, updated_at) "
            "WHERE status = 'in_review'"))
        session.execute(text(
            "UPDATE team_goals SET status = CASE status WHEN 'planning' THEN 'running' WHEN 'active' THEN 'running' "
            "WHEN 'in_review' THEN 'achieved' ELSE status END, next_iteration_at = NULL, ladder_level = 0, "
            "no_progress = 0, best_passed = 0, evaluation_streak = 0, pending_reasons_json = '[]'"))
        for gid, space_id, plan, stop_when in session.execute(text(
                "SELECT id, space_id, plan, stop_when FROM team_goals")).all():
            if (stop_when or "").strip():
                session.execute(text("UPDATE team_goals SET stop_if = :c WHERE id = :id"),
                                {"c": stop_when.strip(), "id": gid})
            if (plan or "").strip():
                session.execute(text(
                    "INSERT INTO team_goal_ledger (id, goal_id, space_id, kind, title, detail, status, position, "
                    "author_type, author_id, created_at, updated_at) VALUES "
                    "(:id, :g, :s, 'milestone', 'Plan', :d, 'doing', 0, 'system', '', :t, :t)"),
                    {"id": new_id("tgl"), "g": gid, "s": space_id, "d": plan, "t": now})
        if "team_goal_key_results" in tables:
            lines: dict[str, list[str]] = {}
            for gid, name, comp, target, unit in session.execute(text(
                    "SELECT goal_id, name, comparator, target_value, unit FROM team_goal_key_results "
                    "ORDER BY goal_id, position, id")).all():
                lines.setdefault(gid, []).append(f"{name} {_COMPARATOR_SIGN.get(comp, '≥')} {_number(target)}{unit or ''}")
            self._append_done_when(session, lines)
        for uid, gid, space_id, content, achievements, next_steps, abandoned, created in session.execute(text(
                "SELECT id, goal_id, space_id, content, achievements, next_steps, abandoned, created_at "
                "FROM team_goal_updates WHERE kind = 'report'")).all():
            detail = "\n".join(f"{k}: {v.strip()}" for k, v in (("Done", achievements), ("Next", next_steps),
                                                               ("Dropped", abandoned)) if (v or "").strip())
            session.execute(text(
                "INSERT INTO team_goal_ledger (id, goal_id, space_id, kind, title, detail, status, position, "
                "author_type, author_id, created_at, updated_at) VALUES "
                "(:id, :g, :s, 'attempt', :title, :d, 'partial', 0, 'system', '', :t, :t)"),
                {"id": new_id("tgl"), "g": gid, "s": space_id, "title": (content or achievements or "Report")[:512],
                 "d": detail, "t": created or now})
        session.execute(text("DELETE FROM team_goal_updates WHERE kind = 'report'"))
        # SQLite 删不了带索引的列；MySQL 上这条索引也只剩 status 一列，一并删掉
        if "idx_team_goals_review" in goal_indexes:
            session.execute(text("DROP INDEX idx_team_goals_review" +
                                 (" ON team_goals" if self.engine.dialect.name == "mysql" else "")))

    def _detach_sub_goals(self, session: Any, goal_indexes: set[str]) -> None:
        """子目标变成独立目标：没设额度的沿用最近一级上级的额度上限。删 ``parent_id`` 之前跑。"""
        rows = {gid: (parent, budget) for gid, parent, budget in session.execute(text(
            "SELECT id, parent_id, token_budget FROM team_goals")).all()}
        for gid, (parent, budget) in rows.items():
            seen = {gid}
            while budget is None and parent in rows and parent not in seen:
                seen.add(parent)
                parent, budget = rows[parent]
            if rows[gid][0] and rows[gid][1] is None and budget is not None:
                session.execute(text("UPDATE team_goals SET token_budget = :b WHERE id = :id"), {"b": budget, "id": gid})
        if "idx_team_goals_parent" in goal_indexes:
            session.execute(text("DROP INDEX idx_team_goals_parent" +
                                 (" ON team_goals" if self.engine.dialect.name == "mysql" else "")))

    def _append_done_when(self, session: Any, lines: dict[str, list[str]]) -> None:
        for gid, items in lines.items():
            current = session.scalar(text("SELECT done_when FROM team_goals WHERE id = :id"), {"id": gid})
            merged = "\n".join(x for x in ((current or "").strip(), *items) if x)
            session.execute(text("UPDATE team_goals SET done_when = :d WHERE id = :id"), {"d": merged, "id": gid})

    def _append_constraints(self, session: Any, lines: dict[str, list[str]]) -> None:
        for gid, items in lines.items():
            current = session.scalar(text("SELECT constraints FROM team_goals WHERE id = :id"), {"id": gid})
            merged = "\n".join(x for x in ((current or "").strip(), *items) if x)
            session.execute(text("UPDATE team_goals SET constraints = :c WHERE id = :id"), {"c": merged, "id": gid})

    def _fold_goal_contract(self, session: Any) -> None:
        """委托单并进目标：范围、约束本来就是目标的列；目标上的不许改的文件并进约束；「委托单已修改」时间线改成
        「目标已修改」。删委托单各列之前跑（看 ``protected_paths_json`` 还在不在）。"""
        lines = {gid: [_protected_line(paths)] for gid, raw in session.execute(text(
            "SELECT id, protected_paths_json FROM team_goals")).all() if (paths := _json_list(raw))}
        self._append_constraints(session, lines)
        for uid, content in session.execute(text(
                "SELECT id, content FROM team_goal_updates WHERE event = 'contract_updated'")).all():
            session.execute(text("UPDATE team_goal_updates SET event = 'goal_changed', content = :c WHERE id = :id"),
                            {"c": (content or "").split(": ", 1)[-1], "id": uid})

    def _fold_goal_checks(self, session: Any, cols: set[str]) -> None:
        """判据并进达成条件（ADR-0036）：每条检查一行（命令检查写明在哪个项目里跑什么、要什么结果），检查读的文件并进
        约束。删 ``team_goal_checks`` 之前跑，表一删就不会再跑。"""
        extra = ", ".join(c if c in cols else f"NULL AS {c}" for c in ("metric_json", "protects_json"))
        done: dict[str, list[str]] = {}
        protects: dict[str, list[str]] = {}
        for gid, kind, name, command, project, metric, paths in session.execute(text(
                f"SELECT c.goal_id, c.kind, c.name, c.command, p.title, {extra} FROM team_goal_checks c "
                "LEFT JOIN team_projects p ON p.id = c.project_id ORDER BY c.goal_id, c.position, c.id")).all():
            done.setdefault(gid, []).append(_done_line(kind, name, command or "", project, metric))
            protects.setdefault(gid, []).extend(_json_list(paths))
        self._append_done_when(session, done)
        self._append_constraints(session, {gid: [_protected_line(list(dict.fromkeys(p)))]
                                           for gid, p in protects.items() if p})

    def _settle_goal_states(self, session: Any, goal_cols: set[str]) -> None:
        """只剩 running / achieved / cancelled：起草中的开始跑，待验收的算已达成；没有达成条件的在跑目标暂停等人补；
        等人批的合并请求改由评估审，等人确认判据 / 验收 / 批合并的通知删掉。旧列还在时跑（迁移的同一个事务里删掉）。"""
        if not goal_cols & {"verified_at", "require_plan_confirm"}:
            return
        if "verified_at" in goal_cols:
            session.execute(text("UPDATE team_goals SET achieved_at = COALESCE(achieved_at, verified_at, updated_at) "
                                 "WHERE status = 'verified'"))
        session.execute(text("UPDATE team_goals SET status = CASE status WHEN 'drafting' THEN 'running' "
                             "WHEN 'verified' THEN 'achieved' ELSE status END WHERE status IN ('drafting', 'verified')"))
        session.execute(text(
            "UPDATE team_goals SET paused_at = :t, pause_reason = 'done_when_missing', pause_detail_json = '{}' "
            "WHERE status = 'running' AND paused_at IS NULL AND TRIM(COALESCE(done_when, '')) = ''"), {"t": iso_utc()})
        session.execute(text("UPDATE team_merge_requests SET state = 'verifying' WHERE state = 'pending'"))
        # 等人确认判据 / 验收 / 批合并的通知没有对应的动作了
        session.execute(text("DELETE FROM team_inbox WHERE type IN ('goal_verifier_proposed', 'goal_verified', "
                             "'merge_approval')"))

    def _fold_goal_decisions(self, session: Any) -> None:
        """待定决策去掉了（ADR-0041）：存量决策转成已知事实，写明当时的默认或人的回答，员工下一轮照样读得到。
        删决策那几列之前跑；看 ``default_choice`` 还在不在，只跑一次。"""
        for eid, title, default, answer in session.execute(text(
                "SELECT id, title, default_choice, answer FROM team_goal_ledger WHERE kind = 'decision'")).all():
            tail = f"已回答：{answer.strip()}" if (answer or "").strip() else f"按默认：{(default or '').strip()}"
            session.execute(text("UPDATE team_goal_ledger SET kind = 'fact', status = '', title = :t WHERE id = :id"),
                            {"t": f"（原待定决策）{title} → {tail}"[:512], "id": eid})
        # 「有待定决策」的通知只是告知，决策没了就一并清掉
        session.execute(text("DELETE FROM team_inbox WHERE type = 'goal_decision'"))

    def _fold_template_goals(self, session: Any) -> None:
        """模板快照里的目标按目标表的口径摊开：委托单的额度提到目标上、范围和约束成为目标的两段；判据并进达成条件，
        检查读的文件和不许改的文件并进约束。只改还带 ``contract`` / ``checks`` 的模板，可重入。"""
        for tid, raw in session.execute(text(
                "SELECT id, content_json FROM team_templates WHERE content_json LIKE '%\"contract\"%' "
                "OR content_json LIKE '%\"checks\"%'")).all():
            content = json_codec.loads(raw) if isinstance(raw, (str, bytes)) else raw
            goals = content.get("goals") if isinstance(content, dict) else None
            if not isinstance(goals, list) or not any(isinstance(g, dict) and ("contract" in g or "checks" in g)
                                                      for g in goals):
                continue
            projects = {p.get("key"): p.get("title") for p in content.get("projects") or [] if isinstance(p, dict)}
            for g in goals:
                if not isinstance(g, dict) or not ("contract" in g or "checks" in g):
                    continue
                contract = g.pop("contract", None) or {}
                checks = g.pop("checks", None) or []
                g.pop("auto_achieve", None)
                if contract:
                    g["token_budget"] = contract.get("token_budget")
                paths = [str(p) for p in contract.get("protected_paths") or []]
                paths += [str(p) for c in checks for p in c.get("protects") or []]
                constraints = [str(x).strip() for x in (g.get("constraints"), contract.get("constraints")) if x]
                if paths:
                    constraints.append(_protected_line(list(dict.fromkeys(paths))))
                done = [str(g.get("done_when") or "").strip()] + [
                    _done_line(c.get("kind") or "manual", str(c.get("name") or ""), str(c.get("command") or ""),
                               projects.get(c.get("project_key")), c.get("metric")) for c in checks]
                g["scope"] = "\n".join(x for x in (str(g.get("scope") or "").strip(),
                                                    str(contract.get("scope") or "").strip()) if x)
                g["constraints"] = "\n".join(constraints)
                g["done_when"] = "\n".join(x for x in done if x)
                g.setdefault("stop_if", "")
            session.execute(text("UPDATE team_templates SET content_json = :c WHERE id = :id"),
                            {"c": json_codec.dump_text(content), "id": tid})

    def _add_missing_team_indexes(self) -> None:
        """给已建的 team_* 表补 ORM 上新加的索引（``create_all`` 不会给已有表加索引）。

        只在 MySQL 上做；SQLite 测试库每次按 ORM 建表，索引本来就在。可重入。
        """
        if self.engine.dialect.name != "mysql":
            return
        inspector = inspect(self.engine)
        tables = set(inspector.get_table_names())
        with self._session() as session:
            # ORM 里 NOT NULL 的列在库里却可空（下面按可空补上的，或旧版本这样补过的）：存量的 NULL 回填成 ORM 默认值，
            # 否则接口会把 null 吐给只认字符串 / 数字的客户端
            backfill: list[tuple[str, Any]] = []
            for table in m.ControlBase.metadata.sorted_tables:
                if not table.name.startswith("team_") or table.name not in tables:
                    continue
                have = {row["name"] for row in inspector.get_indexes(table.name)}
                for index in table.indexes:
                    if index.name in have:
                        continue
                    kind = "UNIQUE KEY" if index.unique else "KEY"
                    columns = ", ".join(column.name for column in index.columns)
                    session.execute(text(f"ALTER TABLE {table.name} ADD {kind} {index.name} ({columns})"))

    def _upgrade_migration_progress(self, columns: set[str]) -> None:
        """v12→v13：迁移作业表换成按轮进度。只按实际列判断，可重入。

        老作业行的新列留空、取消标记为 0；整包归档的大小与摘要不再有意义，直接删列。
        """
        mysql = self.engine.dialect.name == "mysql"
        added = (
            ("bytes_total", "BIGINT NULL", " AFTER error_text"),
            ("bytes_done", "BIGINT NULL", " AFTER bytes_total"),
            ("files_total", "BIGINT NULL", " AFTER bytes_done"),
            ("cancel_requested", "BOOLEAN NOT NULL DEFAULT 0", " AFTER files_total"),
        )
        with self._session() as session:
            for name, ddl, after in added:
                if name not in columns:
                    session.execute(
                        text(f"ALTER TABLE operator_migrations ADD COLUMN {name} {ddl}" + (after if mysql else ""))
                    )
            for name in ("payload_bytes", "sha256"):
                if name in columns:
                    session.execute(text(f"ALTER TABLE operator_migrations DROP COLUMN {name}"))

    def _drop_control_sessions(self) -> None:
        """v9→v10：回填最近登录时间，再删掉 ``control_sessions``。"""
        user_columns = {col["name"] for col in inspect(self.engine).get_columns("users")}
        after_epoch = " AFTER model_group_id" if self.engine.dialect.name == "mysql" else ""
        after_login = " AFTER session_epoch" if self.engine.dialect.name == "mysql" else ""
        with self._session() as session:
            if "session_epoch" not in user_columns:
                session.execute(
                    text(
                        "ALTER TABLE users ADD COLUMN session_epoch BIGINT NOT NULL DEFAULT 1"
                        + after_epoch
                    )
                )
            if "last_login_at" not in user_columns:
                session.execute(
                    text("ALTER TABLE users ADD COLUMN last_login_at VARCHAR(40) NULL" + after_login)
                )

        if "control_sessions" not in set(inspect(self.engine).get_table_names()):
            return
        if self.engine.dialect.name == "mysql":
            backfill = (
                "UPDATE users AS u JOIN ("
                "SELECT user_id, MAX(COALESCE(refreshed_at, created_at)) AS session_at "
                "FROM control_sessions GROUP BY user_id"
                ") AS s ON s.user_id = u.id "
                "SET u.last_login_at = CASE "
                "WHEN u.last_login_at IS NULL OR u.last_login_at < s.session_at "
                "THEN s.session_at ELSE u.last_login_at END"
            )
        elif self.engine.dialect.name == "sqlite":
            session_at = (
                "(SELECT MAX(COALESCE(s.refreshed_at, s.created_at)) "
                "FROM control_sessions AS s WHERE s.user_id = users.id)"
            )
            backfill = (
                "UPDATE users SET last_login_at = CASE "
                f"WHEN last_login_at IS NULL OR last_login_at < {session_at} "
                f"THEN {session_at} ELSE last_login_at END "
                "WHERE EXISTS (SELECT 1 FROM control_sessions AS s WHERE s.user_id = users.id)"
            )
        else:
            raise ControlStoreError(
                f"v10 control session upgrade not implemented for dialect {self.engine.dialect.name!r}"
            )
        with self._session() as session:
            session.execute(text(backfill))
            session.execute(text("DROP TABLE IF EXISTS control_sessions"))

    def ping(self) -> bool:
        with self._session() as session:
            return bool(session.scalar(text("SELECT 1")))

    @staticmethod
    def _public_user(row: m.User, **extra: Any) -> dict[str, Any]:
        return {
            "id": row.id,
            "username": row.username,
            "display_name": row.display_name,
            "active": bool(row.active),
            "lifecycle": str(row.lifecycle or "active"),
            "kind": str(row.kind or "human"),
            "model_group_id": row.model_group_id,
            "session_epoch": int(row.session_epoch or 1),
            "last_login_at": row.last_login_at,
            "ldap_username": row.ldap_username,
            "created_at": row.created_at,
            "updated_at": row.updated_at,
            **extra,
        }

    @staticmethod
    def _public_node(row: m.Node) -> dict[str, Any]:
        return {
            "id": row.id,
            "name": row.name,
            "public_url": row.public_url,
            "status": row.status,
            "server_version": row.server_version,
            "last_heartbeat_at": row.last_heartbeat_at,
            "desired_config_revision": int(row.desired_config_revision),
            "applied_config_revision": int(row.applied_config_revision),
            "config_sync_status": row.config_sync_status,
            "config_sync_error": row.config_sync_error,
            "config_applied_at": row.config_applied_at,
            "created_at": row.created_at,
            "updated_at": row.updated_at,
            "metadata": row.metadata_json or {},
        }

    def create_node(
        self,
        *,
        name: str,
        public_url: str,
        credential: str | None = None,
        credential_hash: str | None = None,
        node_id: str | None = None,
    ) -> tuple[dict[str, Any], str | None]:
        """建一台节点并登记一枚凭证。

        安装任务提供 credential_hash；开发环境 bootstrap 提供明确凭证。
        明文与哈希不能同时传入。
        """
        if credential is not None and credential_hash is not None:
            raise ValueError("create_node takes credential or credential_hash, not both")
        now = iso_utc()
        node_id = node_id or new_id("node_")
        if credential_hash is None:
            credential = credential or new_opaque_token("ncred_")
            credential_hash = hash_secret(credential)
        try:
            with self._session() as session:
                session.add(
                    m.Node(
                        id=node_id, name=name, public_url=public_url, status="offline",
                        created_at=now, updated_at=now,
                    )
                )
                session.flush()
                session.add(
                    m.NodeCredential(
                        id=new_id("ncred_"), node_id=node_id,
                        credential_hash=credential_hash, created_at=now,
                    )
                )
        except IntegrityError as exc:
            raise ConflictError(f"node id or name already exists: {node_id}/{name}") from exc
        node = self.get_node(node_id)
        assert node is not None
        return node, credential

    def list_nodes(self) -> list[dict[str, Any]]:
        with self._session() as session:
            # 在 Python 里排序：metadata_json 里的资源快照可能有几百 KB，SQL 带 ORDER BY 时整行
            # 进 MySQL 排序缓冲（默认 256KB），超了直接报 Out of sort memory。
            rows = sorted(session.scalars(select(m.Node)), key=lambda row: (row.created_at, row.id))
            return [self._public_node(row) for row in rows]

    def get_node(self, node_id: str) -> dict[str, Any] | None:
        with self._session() as session:
            row = session.get(m.Node, node_id)
            return self._public_node(row) if row else None

    def update_node(self, node_id: str, **changes: Any) -> dict[str, Any]:
        allowed = {
            "name", "public_url", "status", "desired_config_revision",
            "applied_config_revision", "config_sync_status", "config_sync_error",
            "config_applied_at",
        }
        values = {key: value for key, value in changes.items() if key in allowed}
        if not values:
            node = self.get_node(node_id)
            if node is None:
                raise NotFoundError(f"node not found: {node_id}")
            return node
        values["updated_at"] = iso_utc()
        try:
            with self._session() as session:
                row = session.get(m.Node, node_id, with_for_update=True)
                if row is None:
                    raise NotFoundError(f"node not found: {node_id}")
                if any(getattr(row, key) != value for key, value in values.items()
                       if key not in {"updated_at", "config_applied_at"}):
                    track_admin_change(session, "nodes", node_id)
                session.execute(
                    update(m.Node).where(m.Node.id == node_id).values(**values),
                    execution_options=_NO_SYNC,
                )
        except IntegrityError as exc:
            raise ConflictError("node name already exists") from exc
        node = self.get_node(node_id)
        assert node is not None
        return node

    def authenticate_node_credential(self, node_id: str, credential: str) -> bool:
        digest = hash_secret(credential)
        with self._session() as session:
            row = session.scalars(
                select(m.NodeCredential).where(
                    m.NodeCredential.node_id == node_id,
                    m.NodeCredential.credential_hash == digest,
                    m.NodeCredential.revoked_at.is_(None),
                )
            ).first()
            valid = bool(row and hmac.compare_digest(row.credential_hash, digest))
            if valid and row is not None:
                row.last_used_at = iso_utc()
            return valid

    def replace_node_credential_hash(self, node_id: str, credential_hash: str) -> None:
        """把节点凭证整份换掉：旧的全作废，给的哈希生效。

        重装节点使用安装任务的凭证哈希，旧节点身份不能继续接入。
        旧凭证留 ``revoked_at`` 而不是删行，是为了让「这台节点什么时候换过凭证」在
        库里查得到。
        """
        now = iso_utc()
        with self._session() as session:
            node = session.get(m.Node, node_id, with_for_update=True)
            if node is None:
                raise NotFoundError(f"node not found: {node_id}")
            node.metadata_json = {**(node.metadata_json or {}), "deployment_ready": False}
            for row in session.scalars(
                select(m.NodeCredential).where(
                    m.NodeCredential.node_id == node_id,
                    m.NodeCredential.revoked_at.is_(None),
                )
            ):
                row.revoked_at = now
            session.add(
                m.NodeCredential(
                    id=new_id("ncred_"),
                    node_id=node_id,
                    credential_hash=credential_hash,
                    created_at=now,
                )
            )

    def upsert_node_registration(self, node_id: str, **changes: Any) -> dict[str, Any]:
        """记一条待审批登记。同一个 node_id 反复报到只更新观察到的信息。

        ``credential_hash`` 跟着**最近一次**报到走：批准时装的就是管理员点下去那一刻
        正在申请的这份凭证。留着第一次的会让「真节点重装后换的新凭证」永远批不进来，
        而管理员在界面上看到的又始终是另一个人。
        """
        now = iso_utc()
        with self._session() as session:
            row = session.get(m.NodeRegistration, node_id)
            if row is None:
                row = m.NodeRegistration(
                    node_id=node_id,
                    first_seen_at=now,
                    last_seen_at=now,
                    attempts=1,
                    status="pending",
                    **changes,
                )
                session.add(row)
            else:
                row.reason = str(changes.get("reason") or row.reason)
                row.name = str(changes.get("name") or row.name)
                row.public_url = str(changes.get("public_url") or row.public_url)
                row.management_url = changes.get("management_url") or row.management_url
                row.server_version = changes.get("server_version") or row.server_version
                row.source_ip = changes.get("source_ip") or row.source_ip
                row.last_seen_at = now
                row.attempts = int(row.attempts) + 1
                # 换了凭证是实质性变化：同一个人一直拿同一份重试就一直是 refused，
                # 不再反复打扰管理员。
                if row.credential_hash != str(changes["credential_hash"]):
                    row.status = "pending"
                row.credential_hash = str(changes["credential_hash"])
            session.flush()
            return self._public_registration(row)

    @staticmethod
    def _public_registration(row: m.NodeRegistration) -> dict[str, Any]:
        return {
            "node_id": row.node_id,
            "reason": row.reason,
            "status": row.status,
            "name": row.name,
            "public_url": row.public_url,
            "management_url": row.management_url,
            "server_version": row.server_version,
            "source_ip": row.source_ip,
            "attempts": int(row.attempts),
            "first_seen_at": row.first_seen_at,
            "last_seen_at": row.last_seen_at,
        }

    def get_node_registration(self, node_id: str) -> dict[str, Any] | None:
        with self._session() as session:
            row = session.get(m.NodeRegistration, node_id)
            return self._public_registration(row) if row else None

    def node_registration_credential_hash(self, node_id: str) -> str | None:
        """登记里那份待批准的凭证哈希。

        单独一个取值口而不是塞进 ``_public_registration``：哈希不该跟着列表接口发到
        管理端前端，批准时在服务端内部取一次就够了。
        """
        with self._session() as session:
            row = session.get(m.NodeRegistration, node_id)
            return row.credential_hash if row else None

    def delete_node(self, node_id: str) -> None:
        """删掉停用且无人归属的节点及其凭证。迁移历史按 id 留着，不阻挡删除。"""
        with self._session() as session:
            row = session.get(m.Node, node_id)
            if row is None:
                raise NotFoundError(f"node not found: {node_id}")
            if row.status != "disabled":
                raise ConflictError("节点要先停用才能删除")
            if session.scalar(
                select(func.count()).select_from(m.UserNodeAssignment)
                .where(m.UserNodeAssignment.node_id == node_id)
            ):
                raise ConflictError("节点上还有归属账号，先把账号迁走")
            if session.scalar(
                select(func.count()).select_from(m.OperatorMigration).where(
                    m.OperatorMigration.state == "running",
                    (m.OperatorMigration.source_node_id == node_id)
                    | (m.OperatorMigration.target_node_id == node_id),
                )
            ):
                raise ConflictError("节点上有进行中的账号迁移")
            session.execute(delete(m.NodeCredential).where(m.NodeCredential.node_id == node_id))
            session.delete(row)

    def list_node_registrations(self) -> list[dict[str, Any]]:
        with self._session() as session:
            rows = session.scalars(
                select(m.NodeRegistration).order_by(
                    m.NodeRegistration.first_seen_at, m.NodeRegistration.node_id
                )
            )
            return [self._public_registration(row) for row in rows]

    def delete_node_registration(self, node_id: str) -> None:
        with self._session() as session:
            row = session.get(m.NodeRegistration, node_id)
            if row is not None:
                session.delete(row)

    def set_node_registration_status(self, node_id: str, status: str) -> dict[str, Any]:
        with self._session() as session:
            row = session.get(m.NodeRegistration, node_id)
            if row is None:
                raise NotFoundError(f"node registration not found: {node_id}")
            row.status = status
            row.last_seen_at = iso_utc()
            session.flush()
            return self._public_registration(row)

    def _node_runtime_update(self, node_id: str, *, heartbeat: bool, **changes: Any) -> dict[str, Any]:
        allowed = {
            "public_url", "server_version", "metadata", "desired_config_revision",
            "applied_config_revision", "config_sync_status", "config_sync_error",
            "config_applied_at",
        }
        values = {key: value for key, value in changes.items() if key in allowed}
        if "metadata" in values:
            values["metadata_json"] = values.pop("metadata")
        now = iso_utc()
        values.update(status="online", updated_at=now)
        if heartbeat:
            values["last_heartbeat_at"] = now
        with self._session() as session:
            row = session.get(m.Node, node_id, with_for_update=True)
            if row is None:
                raise NotFoundError(f"node not found: {node_id}")
            if any(getattr(row, key) != value for key, value in values.items()
                   if key not in {"updated_at", "last_heartbeat_at", "metadata_json", "config_applied_at"}):
                track_admin_change(session, "nodes", node_id)
            metadata = values.get("metadata_json")
            prior = row.metadata_json if isinstance(row.metadata_json, dict) else {}
            if isinstance(metadata, dict) and metadata.get("engine_update") != prior.get("engine_update"):
                track_admin_change(session, "engine-updates", node_id)
            session.execute(
                update(m.Node).where(m.Node.id == node_id).values(**values),
                execution_options=_NO_SYNC,
            )
        node = self.get_node(node_id)
        assert node is not None
        return node

    def register_node(self, node_id: str, **changes: Any) -> dict[str, Any]:
        return self._node_runtime_update(node_id, heartbeat=True, **changes)

    def heartbeat_node(self, node_id: str, **changes: Any) -> dict[str, Any]:
        return self._node_runtime_update(node_id, heartbeat=True, **changes)

    def create_user(
        self,
        *,
        username: str,
        password: str,
        display_name: str | None = None,
        active: bool = True,
        kind: str = "human",
        ldap_username: str | None = None,
    ) -> dict[str, Any]:
        now = iso_utc()
        user_id = new_id("user_")
        try:
            with self._session() as session:
                session.add(
                    m.User(
                        id=user_id, username=username, display_name=display_name or username[:1].upper() + username[1:],
                        password_hash=hash_password(password), active=bool(active),
                        lifecycle="active" if active else "suspended",
                        kind=kind, ldap_username=ldap_username,
                        created_at=now, updated_at=now,
                    )
                )
        except IntegrityError as exc:
            raise ConflictError(f"username or domain account already in use: {username}") from exc
        user = self.get_user(user_id)
        assert user is not None
        return user

    def update_user(self, user_id: str, **changes: Any) -> dict[str, Any]:
        if "username" in changes:
            current = self.get_user(user_id)
            if current is None:
                raise NotFoundError(f"user not found: {user_id}")
            if str(changes["username"]) != current["username"]:
                raise ValueError("username cannot be changed")
            changes.pop("username")
        allowed = {"username", "display_name", "active", "lifecycle"}
        values = {key: value for key, value in changes.items() if key in allowed}
        if "password" in changes:
            values["password_hash"] = hash_password(str(changes["password"]))
        if not values:
            user = self.get_user(user_id)
            if user is None:
                raise NotFoundError(f"user not found: {user_id}")
            return user
        if "active" in values:
            values["active"] = bool(values["active"])
            if "lifecycle" not in values:
                values["lifecycle"] = "active" if values["active"] else "suspended"
        if "lifecycle" in values:
            lifecycle = str(values["lifecycle"])
            if lifecycle not in {"active", "suspended", "archived"}:
                raise ValueError(f"invalid lifecycle: {lifecycle}")
            values["active"] = lifecycle == "active"
        values["updated_at"] = iso_utc()
        # 改密码、停用：旧票必须立刻作废，否则登出/改密后退出的凭证还能用到票过期。
        if "password_hash" in values or values.get("active") is False:
            values["session_epoch"] = m.User.session_epoch + 1
        try:
            with self._session() as session:
                result = session.execute(
                    update(m.User).where(m.User.id == user_id).values(**values),
                    execution_options=_NO_SYNC,
                )
                if result.rowcount == 0:
                    raise NotFoundError(f"user not found: {user_id}")
        except IntegrityError as exc:
            raise ConflictError("username already exists") from exc
        user = self.get_user(user_id)
        assert user is not None
        return user

    def bump_user_session_epoch(self, user_id: str) -> int:
        """把该用户的会话代数 +1，返回新值；用户不存在返回 0。

        登出走这条。节点票没有吊销名单，这个计数是节点唯一能拿来对账的依据。
        """
        with self._session() as session:
            row = session.scalars(
                select(m.User).where(m.User.id == user_id).with_for_update()
            ).first()
            if row is None:
                return 0
            row.session_epoch = int(row.session_epoch or 0) + 1
            row.updated_at = iso_utc()
            return int(row.session_epoch)

    def mark_user_login(self, user_id: str) -> None:
        """记一次成功登录的时间。管理端的「最近登录」不再依赖会话表。"""
        with self._session() as session:
            session.execute(
                update(m.User)
                .where(m.User.id == user_id)
                .values(last_login_at=iso_utc()),
                execution_options=_NO_SYNC,
            )

    def get_user(self, user_id: str) -> dict[str, Any] | None:
        with self._session() as session:
            row = session.get(m.User, user_id)
            return self._public_user(row) if row else None

    def get_user_by_ldap_username(self, ldap_username: str) -> dict[str, Any] | None:
        with self._session() as session:
            row = session.scalars(select(m.User).where(m.User.ldap_username == ldap_username)).first()
            return self._public_user(row) if row else None

    def set_user_ldap_usernames(self, bindings: dict[str, str | None]) -> None:
        """一次改多个账号的域账号绑定（user_id → 域账号 / None 解绑），同一事务。

        先全部清空再写入，A、B 互换绑定时不会撞唯一键。
        """
        now = iso_utc()
        try:
            with self._session() as session:
                ids = list(bindings)
                found = set(session.scalars(select(m.User.id).where(m.User.id.in_(ids))).all())
                missing = [i for i in ids if i not in found]
                if missing:
                    raise NotFoundError(f"user not found: {missing[0]}")
                session.execute(update(m.User).where(m.User.id.in_(ids)).values(ldap_username=None))
                session.flush()
                for user_id, ldap_username in bindings.items():
                    if ldap_username:
                        session.execute(
                            update(m.User).where(m.User.id == user_id)
                            .values(ldap_username=ldap_username, updated_at=now)
                        )
        except IntegrityError as exc:
            raise ConflictError("domain account is already bound to another user") from exc

    def get_user_by_username(self, username: str) -> dict[str, Any] | None:
        with self._session() as session:
            row = session.scalars(select(m.User).where(m.User.username == username)).first()
            return self._public_user(row) if row else None

    def list_users(self) -> list[dict[str, Any]]:
        with self._session() as session:
            rows = session.execute(
                select(m.User, m.UserNodeAssignment.node_id, m.UserNodeAssignment.revision)
                .options(defer(m.User.avatar))
                .outerjoin(m.UserNodeAssignment, m.UserNodeAssignment.user_id == m.User.id)
                .order_by(m.User.username)
            ).all()
            return [
                self._public_user(user, home_node_id=node_id, assignment_revision=revision)
                for user, node_id, revision in rows
            ]

    def get_user_avatars(self, user_ids: set[str]) -> dict[str, str]:
        if not user_ids:
            return {}
        with self._session() as session:
            rows = session.execute(select(m.User.id, m.User.avatar).where(m.User.id.in_(user_ids)))
            return {user_id: avatar for user_id, avatar in rows if avatar}

    def list_user_projections(self, node_id: str) -> list[dict[str, Any]]:
        # 正从这个节点迁走、还没翻归属的账号不下发：迁移冻结阶段已把它从源节点
        # 摘掉，心跳对账若再下发回去，客户端会重连回源节点接着写，导出之后写的
        # 东西翻完归属就丢了。
        migrating = self.users_migrating_off(node_id)
        # 每台节点每次心跳都调：只取要下发的列、只取归属这台节点的（不读头像列，那要逐个去对象存储取）
        u, a = m.User, m.UserNodeAssignment
        with self._session() as session:
            rows = session.execute(
                select(u.id, u.username, u.display_name, u.active, u.lifecycle, u.model_group_id, u.kind,
                       a.revision, u.session_epoch)
                .join(a, a.user_id == u.id)
                .where(a.node_id == node_id)
                .order_by(u.username)
            ).all()
        return [
            {
                "user_id": user_id,
                "username": username,
                "display_name": display_name,
                "active": bool(active),
                "lifecycle": str(lifecycle or "active"),
                "model_group_id": model_group_id or None,
                "kind": str(kind or "human"),
                "assignment_revision": int(revision),
                "session_epoch": int(session_epoch or 1),
            }
            for user_id, username, display_name, active, lifecycle, model_group_id, kind, revision, session_epoch in rows
            if user_id not in migrating
        ]

    def delete_user(self, user_id: str) -> bool:
        with self._session() as session:
            session.execute(
                delete(m.UserNodeAssignment).where(m.UserNodeAssignment.user_id == user_id),
                execution_options=_NO_SYNC,
            )
            result = session.execute(
                delete(m.User).where(m.User.id == user_id), execution_options=_NO_SYNC
            )
            return result.rowcount > 0

    def authenticate_user(self, username: str, password: str) -> dict[str, Any] | None:
        with self._session() as session:
            row = session.scalars(select(m.User).where(m.User.username == username)).first()
            if not row or not bool(row.active) or not verify_password_hash(row.password_hash, password):
                return None
            # 数字员工不得走账号密码登录（ADR-0006 不变量）
            if (row.kind or "human") != "human":
                return None
            return self._public_user(row)

    def assign_user(self, user_id: str, node_id: str) -> dict[str, Any]:
        now = iso_utc()
        try:
            with self._session() as session:
                deployment = session.scalar(select(m.PlatformSetting.value_json).where(
                    m.PlatformSetting.setting_key == "node.deployment").with_for_update())
                jobs = (json_codec.loads(deployment).get("jobs", []) if deployment else [])
                if any(job["node_id"] == node_id and job["mode"] != "adopt" and job["status"] not in ("succeeded", "cleaned") for job in jobs):
                    raise ConflictError("节点部署或引擎配置尚未完成，不能分配用户")
                current = session.scalars(
                    select(m.UserNodeAssignment)
                    .where(m.UserNodeAssignment.user_id == user_id)
                    .with_for_update()
                ).first()
                if current is None:
                    session.add(
                        m.UserNodeAssignment(
                            user_id=user_id, node_id=node_id, revision=1,
                            assigned_at=now, updated_at=now,
                        )
                    )
                elif current.node_id != node_id:
                    # 组长调离后撤销任命；将来迁回也不自动恢复旧权限。
                    leader = session.get(m.PlatformSetting, f"node.usage_leader.{current.node_id}")
                    if leader is not None and json_codec.loads(leader.value_json) == user_id:
                        session.delete(leader)
                    current.node_id = node_id
                    current.revision += 1
                    current.updated_at = now
        except IntegrityError as exc:
            raise NotFoundError("user or node not found") from exc
        assignment = self.get_user_assignment(user_id)
        assert assignment is not None
        return assignment

    def get_user_assignment(self, user_id: str) -> dict[str, Any] | None:
        with self._session() as session:
            row = session.get(m.UserNodeAssignment, user_id)
            if row is None:
                return None
            return {
                "user_id": row.user_id,
                "node_id": row.node_id,
                "revision": int(row.revision),
                "assigned_at": row.assigned_at,
                "updated_at": row.updated_at,
            }

    def assignments_for_users(self, user_ids: list[str]) -> dict[str, dict[str, Any]]:
        """一次拉回一批账号的归属，按 user_id 索引；没分配的不在结果里。"""
        if not user_ids:
            return {}
        with self._session() as session:
            rows = session.scalars(
                select(m.UserNodeAssignment).where(
                    m.UserNodeAssignment.user_id.in_(user_ids)
                )
            ).all()
            return {
                row.user_id: {
                    "user_id": row.user_id,
                    "node_id": row.node_id,
                    "revision": int(row.revision),
                    "assigned_at": row.assigned_at,
                    "updated_at": row.updated_at,
                }
                for row in rows
            }

    # ---- 额度重置记录 ----------------------------------------------------

    def add_token_quota_reset(self, **fields: Any) -> dict[str, Any]:
        with self._session() as session:
            row = m.TokenQuotaReset(id=new_id("qr"), created_at=iso_utc(), **fields)
            session.add(row)
            session.flush()
            return self._public_token_quota_reset(row)

    def list_token_quota_resets(self, limit: int, *, user_id: str | None = None) -> list[dict[str, Any]]:
        query = select(m.TokenQuotaReset)
        if user_id:
            query = query.where(m.TokenQuotaReset.user_id == user_id)
        with self._session() as session:
            rows = session.scalars(
                query.order_by(m.TokenQuotaReset.created_at.desc(), m.TokenQuotaReset.id).limit(limit)
            )
            return [self._public_token_quota_reset(row) for row in rows]

    @staticmethod
    def _public_token_quota_reset(row: m.TokenQuotaReset) -> dict[str, Any]:
        return {
            "id": row.id, "user_id": row.user_id, "username": row.username, "node_id": row.node_id,
            "used_before": int(row.used_before), "limit": row.limit_tokens, "window_start": row.window_start,
            "resets_at": row.resets_at, "client_ip": row.client_ip, "created_at": row.created_at,
        }

    # ---- 空间清理单 ------------------------------------------------------

    def create_space_order(
        self, *, id: str, source: str, rule_id: str | None, targets: list[dict[str, Any]], client_ip: str | None
    ) -> dict[str, Any]:
        with self._session() as session:
            row = m.SpaceCleanupOrder(
                id=id, source=source, rule_id=rule_id, status="running", targets_json=targets,
                results_json=[], freed_bytes=0, cancel_requested=False, client_ip=client_ip, created_at=iso_utc(),
            )
            session.add(row)
            session.flush()
            return self._public_space_order(row)

    def update_space_order(self, order_id: str, **changes: Any) -> None:
        columns = {"results": "results_json"}
        values = {columns.get(key, key): value for key, value in changes.items()}
        with self._session() as session:
            result = session.execute(update(m.SpaceCleanupOrder).where(m.SpaceCleanupOrder.id == order_id).values(**values).execution_options(**_NO_SYNC))
            if result.rowcount:
                track_admin_change(session, "space-orders", order_id)

    def get_space_order(self, order_id: str) -> dict[str, Any] | None:
        with self._session() as session:
            row = session.get(m.SpaceCleanupOrder, order_id)
            return self._public_space_order(row) if row else None

    def list_space_orders(self, limit: int) -> list[dict[str, Any]]:
        with self._session() as session:
            order = m.SpaceCleanupOrder
            ids = session.scalars(select(order.id).order_by(order.created_at.desc(), order.id).limit(limit)).all()
            rows = {row.id: row for row in session.scalars(select(order).where(order.id.in_(ids)))} if ids else {}
            return [self._public_space_order(rows[key]) for key in ids if key in rows]

    def fail_running_space_orders(self, reason: str) -> int:
        with self._session() as session:
            return int(session.execute(
                update(m.SpaceCleanupOrder).where(m.SpaceCleanupOrder.status == "running")
                .values(status="failed", error_text=reason, finished_at=iso_utc()).execution_options(**_NO_SYNC)
            ).rowcount or 0)

    @staticmethod
    def _public_space_order(row: m.SpaceCleanupOrder) -> dict[str, Any]:
        def loaded(value: Any) -> Any:
            return json_codec.loads(value) if isinstance(value, (str, bytes)) else value

        return {
            "id": row.id, "source": row.source, "rule_id": row.rule_id, "status": row.status,
            "targets": loaded(row.targets_json) or [], "results": loaded(row.results_json) or [],
            "freed_bytes": int(row.freed_bytes or 0), "cancel_requested": bool(row.cancel_requested),
            "error": row.error_text, "client_ip": row.client_ip, "created_at": row.created_at, "finished_at": row.finished_at,
        }

    def get_platform_setting(self, key: str) -> Any | None:
        with self._session() as session:
            raw = session.scalar(
                select(m.PlatformSetting.value_json).where(m.PlatformSetting.setting_key == key)
            )
        return json_codec.loads(raw) if raw is not None else None

    def set_platform_setting(
        self,
        key: str,
        value: Any,
        *,
        updated_by: str | None = None,
    ) -> None:
        payload = json_codec.dump_text(value)
        with self._session() as session:
            upsert(
                session,
                m.PlatformSetting,
                [{
                    "setting_key": key, "value_json": payload,
                    "updated_at": iso_utc(), "updated_by": updated_by,
                }],
                ("value_json", "updated_at", "updated_by"),
            )
            topics = {
                "node.upgrade": "node-upgrades",
                "client.releases": "releases",
                "auth.ldap": "ldap",
                "auth.ldap.sync": "ldap",
                "engine.update": "engine-updates",
                "space.cleanup.rules": "space-rules",
                "runtime.config": "settings",
            }
            if topic := topics.get(key):
                track_admin_change(session, topic)
                if topic == "node-upgrades":
                    track_admin_change(session, "upgrader-work")

    # --- 分组与模型覆盖 ---

    #: 管理端可覆盖的模型属性列（都在 model_overrides 上）。display_name_override
    #: 与探测上报的 display_name 分开存：前者是管理员写的，后者是上游说的。
    MODEL_ATTRIBUTE_COLUMNS = MODEL_ATTRIBUTE_COLUMNS

    def list_model_overrides(self, *, engine: str = DEFAULT_ENGINE) -> list[dict[str, Any]]:
        """一个引擎下的全部覆盖行，按 model_id 排序。"""
        eng = _normalize_engine(engine)
        with self._session() as session:
            return [
                _override_row(row)
                for row in session.scalars(
                    select(m.ModelOverride)
                    .where(m.ModelOverride.engine == eng)
                    .order_by(m.ModelOverride.model_id)
                )
            ]

    def set_model_attributes(
        self, model_id: str, *, engine: str = DEFAULT_ENGINE, **fields: Any
    ) -> dict[str, Any]:
        """写模型属性；覆盖行不存在就建一行。

        只写传进来的字段，没传的不动 —— 「设为辅助模型」这种单字段调用不该顺手把
        显示名和窗口覆盖清掉。显式传 None 仍然是「清掉这一项」。

        ``engine`` 是覆盖的第二层主键：同一个 model id 在两个引擎下各存一份。目录
        没有登记表了，所以「手工添加模型」直接由 ``is_manual=True`` 表达 —— 它让该
        条目计入目录，管理端据此把它标成手工项、并列进分组勾选候选。
        """
        mid = str(model_id or "").strip()
        if not mid or len(mid) > 190:
            raise ValueError("model_id is required")
        eng = _normalize_engine(engine)
        unknown = set(fields) - set(self.MODEL_ATTRIBUTE_COLUMNS)
        if unknown:
            raise ValueError("unsupported model attributes: " + ", ".join(sorted(unknown)))
        now = iso_utc()
        values = dict(fields)
        if "is_oneshot" in values:
            values["is_oneshot"] = bool(values["is_oneshot"])
        if "is_manual" in values:
            values["is_manual"] = bool(values["is_manual"])
        with self._session() as session:
            upsert(
                session,
                m.ModelOverride,
                [{
                    "engine": eng, "model_id": mid, "updated_at": now,
                }],
                ("updated_at",),
            )
            if values:
                session.execute(
                    update(m.ModelOverride)
                    .where(m.ModelOverride.engine == eng, m.ModelOverride.model_id == mid)
                    .values(**values, updated_at=now),
                    execution_options=_NO_SYNC,
                )
            if values.get("is_oneshot"):
                # 辅助模型同一时刻只有一个：标别的就把同引擎下旧的摘掉。两个引擎
                # 各自一个，Claude 换辅助模型不该把 Codex 的顶掉。
                session.execute(
                    update(m.ModelOverride)
                    .where(
                        m.ModelOverride.engine == eng,
                        m.ModelOverride.model_id != mid,
                        m.ModelOverride.is_oneshot == True,  # noqa: E712
                    )
                    .values(is_oneshot=False, updated_at=now),
                    execution_options=_NO_SYNC,
                )
        return self.get_model_override(mid, engine=eng) or {}

    def get_model_override(
        self, model_id: str, *, engine: str = DEFAULT_ENGINE
    ) -> dict[str, Any] | None:
        with self._session() as session:
            row = session.get(m.ModelOverride, (_normalize_engine(engine), str(model_id or "").strip()))
            return _override_row(row) if row else None

    def clear_model_attributes(self, model_id: str, *, engine: str = DEFAULT_ENGINE) -> bool:
        """清掉一个引擎下这份覆盖。

        没有登记表了，所以删掉这行就是删掉这个模型在该引擎下的全部管理配置
        （显示名 / 窗口 / 辅助模型 / 手工标记 / 自定义档位）。
        """
        mid = str(model_id or "").strip()
        eng = _normalize_engine(engine)
        with self._session() as session:
            row = session.get(m.ModelOverride, (eng, mid))
            if row is not None:
                session.delete(row)
            return row is not None

    def model_override_map(self, *, engine: str = DEFAULT_ENGINE) -> dict[str, dict[str, Any]]:
        """推给节点的 model_overrides 线格式 —— 只含这一个引擎的覆盖。

        表是事实，配置里那份只是副本。
        """
        eng = _normalize_engine(engine)
        with self._session() as session:
            rows = [
                _override_row(row)
                for row in session.scalars(
                    select(m.ModelOverride)
                    .where(m.ModelOverride.engine == eng)
                    .order_by(m.ModelOverride.model_id)
                )
            ]
        out: dict[str, dict[str, Any]] = {}
        for row in rows:
            entry = _override_entry(row)
            if entry:
                out[str(row["model_id"])] = entry
        return out

    def _import_legacy_model_overrides(self) -> None:
        """v4→v5：把 runtime.config 里的 model_overrides 一次性搬进 models 表。

        只补空缺，不覆盖已有值，所以重复执行是安全的。
        """
        saved = self.get_platform_setting("runtime.config")
        settings = saved.get("settings") if isinstance(saved, dict) else None
        overrides = settings.get("model_overrides") if isinstance(settings, dict) else None
        if not isinstance(overrides, dict) or not overrides:
            return
        for mid, entry in overrides.items():
            mid = str(mid or "").strip()
            if not mid or len(mid) > 190 or not isinstance(entry, dict):
                continue
            if _override_entry(self.get_model_override(mid) or {}):
                continue  # 已经搬过了
            fields: dict[str, Any] = {}
            if entry.get("display_name"):
                fields["display_name_override"] = str(entry["display_name"])[:128]
            if entry.get("context_window"):
                try:
                    fields["context_window"] = int(entry["context_window"])
                except (TypeError, ValueError):
                    pass
            if entry.get("oneshot"):
                fields["is_oneshot"] = True
            if fields:
                self.set_model_attributes(mid, **fields)

    def _upgrade_model_overrides_to_engine(self) -> None:
        """v5→v6：把旧 ``models`` 属性搬到 Claude 覆盖，并保留手工模型。

        旧表只有一个全局字典，无从判断每行属于哪个引擎；历史数据全是 Claude 侧
        管理员配置，一律归 ``claude``。每个字段只补空缺，使故障后重启可以续迁，
        已经写入的新值不会被旧表覆盖。任何读取或写入失败都必须阻止后续删表。
        """
        if "models" not in set(inspect(self.engine).get_table_names()):
            return
        override_columns = {
            col["name"] for col in inspect(self.engine).get_columns("model_overrides")
        }
        if "is_manual" not in override_columns:
            with self._session() as session:
                session.execute(
                    text(
                        "ALTER TABLE model_overrides "
                        "ADD COLUMN is_manual BOOLEAN NOT NULL DEFAULT 0"
                    )
                )
        columns = {col["name"] for col in inspect(self.engine).get_columns("models")}
        legacy = [c for c in MODEL_ATTRIBUTE_COLUMNS if c in columns]
        select_columns = [*legacy]
        if "origin" in columns:
            select_columns.append("origin")
        if not select_columns:
            raise ControlStoreError(
                "cannot migrate models: expected origin or legacy override columns are missing"
            )
        select_cols = ", ".join(f"`{c}`" for c in select_columns)
        with self._session() as session:
            rows = list(session.execute(text(f"SELECT id, {select_cols} FROM models")))
        for row in rows:
            mid = str(row[0] or "").strip()
            if not mid:
                continue
            values = dict(zip(select_columns, row[1:]))
            current = self.get_model_override(mid)
            current_values = current or {}
            fields: dict[str, Any] = {}
            if (
                values.get("display_name_override") is not None
                and current_values.get("display_name_override") is None
            ):
                fields["display_name_override"] = str(values["display_name_override"])[:128]
            if values.get("context_window") is not None and current_values.get("context_window") is None:
                try:
                    fields["context_window"] = int(values["context_window"])
                except (TypeError, ValueError):
                    pass
            if values.get("is_oneshot") and current is None:
                fields["is_oneshot"] = True
            if values.get("is_manual") and not current_values.get("is_manual"):
                fields["is_manual"] = True
            if str(values.get("origin") or "").lower() == "manual" and not current_values.get("is_manual"):
                fields["is_manual"] = True
            if fields:
                self.set_model_attributes(mid, **fields)
        # 搬完就把旧属性列删掉：留着会有第二个事实源。origin 留到 models 整表删除，
        # 供故障后续迁时再次确认 manual 标记。
        with self._session() as session:
            for name in legacy:
                session.execute(text(f"ALTER TABLE models DROP COLUMN {name}"))

    def _upgrade_group_models_to_engine(self) -> None:
        """v5→v6：给已有的分组绑定补 engine=claude。

        旧绑定是裸 model id，同样无从判断引擎；历史分组是给 Claude 配的，归 claude。
        复合主键要加一列，SQLite 只支持重建表，所以这里按方言分派。
        """
        columns = {
            col["name"] for col in inspect(self.engine).get_columns("model_group_models")
        }
        primary_key = inspect(self.engine).get_pk_constraint("model_group_models").get(
            "constrained_columns"
        ) or []
        expected_primary_key = ["group_id", "engine", "model_id"]
        dialect = self.engine.dialect.name
        if "engine" in columns and primary_key == expected_primary_key:
            return
        if dialect == "sqlite":
            self._rebuild_group_models_sqlite(
                include_model_fk=True,
                source_has_engine="engine" in columns,
            )
            return
        if dialect != "mysql":
            raise ControlStoreError(f"v6 upgrade not implemented for dialect {dialect!r}")
        with self._session() as session:
            if "engine" not in columns:
                session.execute(
                    text(
                        "ALTER TABLE model_group_models "
                        "ADD COLUMN engine VARCHAR(16) NOT NULL DEFAULT 'claude' AFTER group_id"
                    )
                )
            if primary_key != expected_primary_key:
                session.execute(
                    text(
                        "ALTER TABLE model_group_models DROP PRIMARY KEY, "
                        "ADD PRIMARY KEY (group_id, engine, model_id)"
                    )
                )

    def _drop_override_effort_columns(self) -> None:
        """v6→v7：从 model_overrides 删掉旧档位列 efforts / default_effort。

        旧值不做数据迁移，直接丢弃。SQLite / MySQL 都支持 DROP COLUMN（SQLite ≥ 3.35）。
        """
        columns = {col["name"] for col in inspect(self.engine).get_columns("model_overrides")}
        with self._session() as session:
            for name in ("efforts", "default_effort"):
                if name in columns:
                    session.execute(text(f"ALTER TABLE model_overrides DROP COLUMN {name}"))

    def _drop_model_registry(self) -> None:
        """v7→v8：删掉 models 登记表，分组绑定去掉指向它的外键，加 is_manual 列。

        目录不再是「我们维护的一张表」：模型在不在，由当期上游目录回答。绑定退化成
        一份纯选择，因此刷新时按模式剪掉下架模型是安全的（不再级联损毁分组）。

        三件事都要按方言分派：
        - ``model_overrides`` 补 ``is_manual`` 列（老库没有，``create_all`` 不会加列）；
        - ``model_group_models`` 去掉指向 ``models`` 的外键（SQLite 只能重建表）；
        - ``DROP TABLE models``。

        ``origin='manual'`` 已由 v6 搬迁写成 ``model_overrides.is_manual=1``；这里必须在
        该步骤成功后才会执行，不能再丢弃手工模型。
        """
        dialect = self.engine.dialect.name
        # 1) model_overrides.is_manual
        cols = {col["name"] for col in inspect(self.engine).get_columns("model_overrides")}
        if "is_manual" not in cols:
            with self._session() as session:
                session.execute(
                    text(
                        "ALTER TABLE model_overrides "
                        "ADD COLUMN is_manual BOOLEAN NOT NULL DEFAULT 0"
                    )
                )
        # 2) 去掉绑定表到 models 的外键
        if dialect == "sqlite":
            within = _group_models_references_models(self.engine)
            if within:
                self._rebuild_group_models_sqlite(include_model_fk=False)
        elif dialect == "mysql":
            fk = _mysql_fk_to_models(self.engine)
            if fk:
                with self._session() as session:
                    session.execute(
                        text(f"ALTER TABLE model_group_models DROP FOREIGN KEY `{fk}`")
                    )
        # 3) 删登记表（要放在去外键之后，否则 MySQL 会因被引用而拒绝）
        with self._session() as session:
            session.execute(text("DROP TABLE IF EXISTS models"))

    def _rebuild_group_models_sqlite(
        self, *, include_model_fk: bool = True, source_has_engine: bool = True
    ) -> None:
        """SQLite：重建 model_group_models。

        - v6 升级用它把 engine 加进主键（源表**没有** engine 列 → ``source_has_engine=
          False``，补字面量 ``claude``；``include_model_fk=True``，保持当时仍存在的
          models 外键）；
        - v8 升级用它去掉 models 外键（源表已有 engine → 原样搬；``include_model_fk=
          False``）。

        外键在 SQLite 上要临时关掉，否则重建期间删旧表会因引用而失败。数据原样保留。
        """
        model_fk = (
            ", FOREIGN KEY (model_id) REFERENCES models(id) ON DELETE CASCADE"
            if include_model_fk
            else ""
        )
        engine_expr = "engine" if source_has_engine else f"'{DEFAULT_ENGINE}'"
        with self._session() as session:
            session.execute(text("PRAGMA foreign_keys=OFF"))
            session.execute(
                text(
                    "CREATE TABLE model_group_models_new ("
                    "group_id VARCHAR(64) NOT NULL, "
                    "engine VARCHAR(16) NOT NULL DEFAULT 'claude', "
                    "model_id VARCHAR(190) NOT NULL, "
                    "created_at VARCHAR(40) NOT NULL, "
                    "PRIMARY KEY (group_id, engine, model_id), "
                    "FOREIGN KEY (group_id) REFERENCES model_groups(id) ON DELETE CASCADE"
                    + model_fk
                    + ")"
                )
            )
            session.execute(
                text(
                    "INSERT INTO model_group_models_new (group_id, engine, model_id, created_at) "
                    f"SELECT group_id, {engine_expr}, model_id, created_at FROM model_group_models"
                )
            )
            session.execute(text("DROP TABLE model_group_models"))
            session.execute(text("ALTER TABLE model_group_models_new RENAME TO model_group_models"))
            session.execute(
                text(
                    "CREATE INDEX IF NOT EXISTS idx_control_model_group_models_model "
                    "ON model_group_models (model_id)"
                )
            )
            session.execute(text("PRAGMA foreign_keys=ON"))

    @staticmethod
    def _group_row(row: m.ModelGroup) -> dict[str, Any]:
        return {
            "id": row.id,
            "name": row.name,
            "description": row.description,
            "created_at": row.created_at,
            "updated_at": row.updated_at,
        }

    @staticmethod
    def _group_model_ids(session: Session, group_id: str) -> dict[str, list[str]]:
        """分组的绑定，按引擎分：``{engine: [model_id]}``。"""
        out: dict[str, list[str]] = {}
        for engine, model_id in session.execute(
            select(m.ModelGroupModel.engine, m.ModelGroupModel.model_id)
            .where(m.ModelGroupModel.group_id == group_id)
            .order_by(m.ModelGroupModel.engine, m.ModelGroupModel.model_id)
        ):
            out.setdefault(_normalize_engine(engine), []).append(str(model_id))
        return out

    def list_model_groups(self) -> list[dict[str, Any]]:
        with self._session() as session:
            groups = [
                self._group_row(row)
                for row in session.scalars(select(m.ModelGroup).order_by(m.ModelGroup.name))
            ]
            bound: dict[str, dict[str, list[str]]] = {}
            for group_id, engine, model_id in session.execute(
                select(
                    m.ModelGroupModel.group_id,
                    m.ModelGroupModel.engine,
                    m.ModelGroupModel.model_id,
                ).order_by(
                    m.ModelGroupModel.group_id,
                    m.ModelGroupModel.engine,
                    m.ModelGroupModel.model_id,
                )
            ):
                bound.setdefault(str(group_id), {}).setdefault(
                    _normalize_engine(engine), []
                ).append(str(model_id))
            counts = {
                str(group_id): int(n)
                for group_id, n in session.execute(
                    select(m.User.model_group_id, func.count())
                    .where(m.User.model_group_id.is_not(None))
                    .group_by(m.User.model_group_id)
                )
            }
        for group in groups:
            group["model_ids"] = bound.get(group["id"], {})
            group["user_count"] = counts.get(group["id"], 0)
        return groups

    def get_model_group(self, group_id: str) -> dict[str, Any] | None:
        with self._session() as session:
            row = session.get(m.ModelGroup, group_id)
            if not row:
                return None
            group = self._group_row(row)
            group["model_ids"] = self._group_model_ids(session, group_id)
            return group

    def create_model_group(self, *, name: str, description: str | None = None) -> dict[str, Any]:
        group_id = new_id("mgrp_")
        now = iso_utc()
        try:
            with self._session() as session:
                session.add(
                    m.ModelGroup(
                        id=group_id, name=name, description=description,
                        created_at=now, updated_at=now,
                    )
                )
        except IntegrityError as exc:
            raise ConflictError(f"model group name already exists: {name}") from exc
        group = self.get_model_group(group_id)
        assert group is not None
        return group

    def update_model_group(self, group_id: str, **changes: Any) -> dict[str, Any]:
        values = {key: changes[key] for key in ("name", "description") if key in changes}
        if not values:
            group = self.get_model_group(group_id)
            if group is None:
                raise NotFoundError(f"model group not found: {group_id}")
            return group
        values["updated_at"] = iso_utc()
        try:
            with self._session() as session:
                result = session.execute(
                    update(m.ModelGroup).where(m.ModelGroup.id == group_id).values(**values),
                    execution_options=_NO_SYNC,
                )
                if result.rowcount == 0 and session.get(m.ModelGroup, group_id) is None:
                    raise NotFoundError(f"model group not found: {group_id}")
        except IntegrityError as exc:
            raise ConflictError("model group name already exists") from exc
        group = self.get_model_group(group_id)
        assert group is not None
        return group

    def delete_model_group(self, group_id: str) -> bool:
        with self._session() as session:
            # 绑定行靠 CASCADE 清掉；users.model_group_id 靠 SET NULL 落回全放行。
            result = session.execute(
                delete(m.ModelGroup).where(m.ModelGroup.id == group_id),
                execution_options=_NO_SYNC,
            )
            return result.rowcount > 0

    def set_model_group_models(
        self, group_id: str, models: dict[str, list[str]]
    ) -> dict[str, Any]:
        """整体替换一个分组的绑定。

        ``models`` 按引擎分：``{engine: [model_id]}``。传进来的引擎键必须是合法
        引擎，未知键直接报错而不是静默丢掉——否则管理端拼错一个引擎名，看到的是
        「保存成功但分组是空的」。

        ``model_id`` 不再要求「已登记」：绑定是一份纯选择，模型此刻在不在由当期
        上游目录决定。管理端只从当期目录里勾选，所以正常路径下勾不到不存在的 id；
        这里不校验存在性，是为了让「模型临时下架期间保留的旧选择」也能原样存回。
        """
        if not isinstance(models, dict):
            raise ValueError("models must be an object of {engine: [model_id]}")
        normalized: dict[str, list[str]] = {}
        for engine, model_ids in models.items():
            eng = _normalize_engine(engine)
            if eng != str(engine or "").strip().lower():
                raise ValueError(f"unknown engine: {engine}")
            ids = [mid for mid in dict.fromkeys(str(x).strip() for x in (model_ids or [])) if mid]
            if ids:
                normalized[eng] = ids
        now = iso_utc()
        with self._session() as session:
            if session.get(m.ModelGroup, group_id) is None:
                raise NotFoundError(f"model group not found: {group_id}")
            session.execute(
                delete(m.ModelGroupModel).where(m.ModelGroupModel.group_id == group_id),
                execution_options=_NO_SYNC,
            )
            for eng, ids in normalized.items():
                for mid in ids:
                    session.add(
                        m.ModelGroupModel(
                            group_id=group_id, engine=eng, model_id=mid, created_at=now
                        )
                    )
            session.execute(
                update(m.ModelGroup).where(m.ModelGroup.id == group_id).values(updated_at=now),
                execution_options=_NO_SYNC,
            )
        group = self.get_model_group(group_id)
        assert group is not None
        return group

    def set_user_model_group(self, user_id: str, group_id: str | None) -> dict[str, Any]:
        with self._session() as session:
            if group_id and session.get(m.ModelGroup, group_id) is None:
                raise NotFoundError(f"model group not found: {group_id}")
            result = session.execute(
                update(m.User)
                .where(m.User.id == user_id)
                .values(model_group_id=group_id or None, updated_at=iso_utc()),
                execution_options=_NO_SYNC,
            )
            if result.rowcount == 0 and session.get(m.User, user_id) is None:
                raise NotFoundError(f"user not found: {user_id}")
        user = self.get_user(user_id)
        assert user is not None
        return user

    # ---- operator migrations -------------------------------------------

    @staticmethod
    def _public_migration(row: m.OperatorMigration) -> dict[str, Any]:
        return {
            "id": row.id,
            "user_id": row.user_id,
            "source_node_id": row.source_node_id,
            "target_node_id": row.target_node_id,
            "state": str(row.state or "running"),
            "phase": str(row.phase or "preflight"),
            "flipped": bool(row.flipped),
            "error": row.error_text,
            "bytes_total": int(row.bytes_total) if row.bytes_total is not None else None,
            "bytes_done": int(row.bytes_done) if row.bytes_done is not None else None,
            "files_total": int(row.files_total) if row.files_total is not None else None,
            "cancel_requested": bool(row.cancel_requested),
            "created_at": row.created_at,
            "updated_at": row.updated_at,
            "finished_at": row.finished_at,
        }

    def create_migration(
        self, user_id: str, source_node_id: str, target_node_id: str
    ) -> dict[str, Any]:
        migration_id = new_id("mig_")
        now = iso_utc()
        with self._session() as session:
            session.add(
                m.OperatorMigration(
                    id=migration_id,
                    user_id=user_id,
                    source_node_id=source_node_id,
                    target_node_id=target_node_id,
                    state="running",
                    phase="preflight",
                    flipped=False,
                    created_at=now,
                    updated_at=now,
                )
            )
        migration = self.get_migration(migration_id)
        assert migration is not None
        return migration

    def get_migration(self, migration_id: str) -> dict[str, Any] | None:
        with self._session() as session:
            row = session.get(m.OperatorMigration, migration_id)
            return self._public_migration(row) if row else None

    def update_migration(self, migration_id: str, **changes: Any) -> dict[str, Any] | None:
        allowed = {
            "state",
            "phase",
            "flipped",
            "error_text",
            "bytes_total",
            "bytes_done",
            "files_total",
            "cancel_requested",
            "finished_at",
        }
        values = {key: value for key, value in changes.items() if key in allowed}
        values["updated_at"] = iso_utc()
        with self._session() as session:
            user_id = session.scalar(select(m.OperatorMigration.user_id).where(m.OperatorMigration.id == migration_id))
            result = session.execute(
                update(m.OperatorMigration)
                .where(m.OperatorMigration.id == migration_id)
                .values(**values),
                execution_options=_NO_SYNC,
            )
            if result.rowcount == 0 and user_id is None:
                return None
            track_admin_change(session, "migration", user_id)
        return self.get_migration(migration_id)

    def active_migration_for_user(self, user_id: str) -> dict[str, Any] | None:
        """该用户是否还有一个跑着的迁移（挡重复提交）。"""
        with self._session() as session:
            row = session.scalars(
                select(m.OperatorMigration)
                .where(
                    m.OperatorMigration.user_id == user_id,
                    m.OperatorMigration.state == "running",
                )
                .order_by(m.OperatorMigration.created_at.desc())
            ).first()
            return self._public_migration(row) if row else None

    def users_migrating_off(self, node_id: str) -> set[str]:
        """以 ``node_id`` 为源、已冻结且还没翻归属的迁移涉及的用户。

        预拷贝阶段用户照常在源节点上用，不算在内。
        """
        with self._session() as session:
            return set(
                session.scalars(
                    select(m.OperatorMigration.user_id).where(
                        m.OperatorMigration.source_node_id == node_id,
                        m.OperatorMigration.state == "running",
                        m.OperatorMigration.flipped.is_(False),
                        m.OperatorMigration.phase.notin_(MIGRATION_UNFROZEN_PHASES),
                    )
                ).all()
            )

    def recover_interrupted_migrations(self) -> int:
        """控制面重启时收尾上次没跑完的迁移（编排线程随进程一起没了）。

        没翻归属的记为失败：源数据没动过，账号重新下发回源节点即可用。已翻归属的
        记为成功：翻归属前数据已全部落地并校验过，只差驱逐源节点，那步由心跳对账
        补上。不收尾的话账号永远停在「迁移中」，既回不到源节点也不能再迁。
        """
        now = iso_utc()
        with self._session() as session:
            rows = session.scalars(
                select(m.OperatorMigration).where(m.OperatorMigration.state == "running")
            ).all()
            for row in rows:
                row.state = "succeeded" if row.flipped else "failed"
                if not row.flipped:
                    row.error_text = "控制面重启，迁移中断（源节点数据未改动）"
                row.finished_at = now
                row.updated_at = now
            return len(rows)

    def latest_migration_for_user(self, user_id: str) -> dict[str, Any] | None:
        with self._session() as session:
            row = session.scalars(
                select(m.OperatorMigration)
                .where(m.OperatorMigration.user_id == user_id)
                .order_by(m.OperatorMigration.created_at.desc())
            ).first()
            return self._public_migration(row) if row else None
