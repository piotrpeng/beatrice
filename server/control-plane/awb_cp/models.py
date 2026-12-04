"""控制面自己那些表（不含 Team 的 team_* 表）的 declarative 模型。

控制面自带一份 :class:`ControlBase` / ``MetaData``：``schema_meta`` 和
``platform_settings`` 在执行节点库里是**另外两张表**，共用模型类会让两边的建表和
查询互相串味。这里**不得** import ``awb_common.store`` 或 ``awb_node.*``。

列类型一律用通用类型，测试才能在 SQLite 内存库上把同一套表建出来。例外是
``platform_settings.value_json``（运行时配置整份 JSON 塞在这一列里），MySQL 上必须是
MEDIUMTEXT。``users.avatar`` 是 :class:`AvatarText`（对象存储引用 / 存量 data URL），
MySQL 上同样是 MEDIUMTEXT。
"""

from __future__ import annotations

from typing import Any

from sqlalchemy import (
    JSON,
    BigInteger,
    Boolean,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    text,
)
from sqlalchemy.dialects.mysql import MEDIUMTEXT
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

from awb_cp.avatar_store import AvatarText


class ControlBase(DeclarativeBase):
    pass


#: 每张表都要带上，否则 MySQL 会按服务端默认建成别的引擎/字符集。
_TABLE_ARGS = {"mysql_engine": "InnoDB", "mysql_charset": "utf8mb4"}


class SchemaMeta(ControlBase):
    __tablename__ = "schema_meta"
    __table_args__ = {**_TABLE_ARGS}

    component: Mapped[str] = mapped_column(String(64), primary_key=True)
    version: Mapped[int] = mapped_column(Integer, nullable=False)
    updated_at: Mapped[str] = mapped_column(String(40), nullable=False)


class Node(ControlBase):
    __tablename__ = "nodes"
    __table_args__ = (
        UniqueConstraint("name", name="uq_control_nodes_name"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    public_url: Mapped[str] = mapped_column(String(2048), nullable=False)
    status: Mapped[str] = mapped_column(String(32), nullable=False, server_default="offline")
    server_version: Mapped[str | None] = mapped_column(String(128), nullable=True)
    last_heartbeat_at: Mapped[str | None] = mapped_column(String(40), nullable=True)
    # 属性名不能叫 metadata —— declarative 用这个名字挂 MetaData。
    metadata_json: Mapped[Any | None] = mapped_column(JSON, nullable=True)
    desired_config_revision: Mapped[int] = mapped_column(
        BigInteger, nullable=False, server_default=text("0")
    )
    applied_config_revision: Mapped[int] = mapped_column(
        BigInteger, nullable=False, server_default=text("0")
    )
    config_sync_status: Mapped[str] = mapped_column(
        String(32), nullable=False, server_default="pending"
    )
    config_sync_error: Mapped[str | None] = mapped_column(Text, nullable=True)
    config_applied_at: Mapped[str | None] = mapped_column(String(40), nullable=True)
    created_at: Mapped[str] = mapped_column(String(40), nullable=False)
    updated_at: Mapped[str] = mapped_column(String(40), nullable=False)


class ModelOverride(ControlBase):
    """管理端对一个模型属性的覆盖，按 ``(engine, model_id)`` 一行。

    engine 是第二层主键：同一个 model id 在两个引擎下各存一份，互不覆盖。

    ``custom_efforts`` 是管理员自定义的档位列表，非空时盖过上报 / 探测 / 猜测。
    列名不叫 ``efforts``：v7 迁移会删掉叫 ``efforts`` 的旧列。

    ``is_manual`` 标记「管理员手工添加的模型」（上游目录没报、要显式放进来用）。
    这类条目由目录构建方单独注入，不来自上游。
    """

    __tablename__ = "model_overrides"
    __table_args__ = (
        Index("idx_control_model_overrides_oneshot", "engine", "is_oneshot"),
        {**_TABLE_ARGS},
    )

    engine: Mapped[str] = mapped_column(String(16), primary_key=True)
    model_id: Mapped[str] = mapped_column(String(190), primary_key=True)
    display_name_override: Mapped[str | None] = mapped_column(String(128), nullable=True)
    context_window: Mapped[int | None] = mapped_column(Integer, nullable=True)
    is_oneshot: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("0"))
    is_manual: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("0"))
    custom_efforts: Mapped[list[str] | None] = mapped_column(JSON, nullable=True)
    updated_at: Mapped[str] = mapped_column(String(40), nullable=False)


class ModelGroup(ControlBase):
    __tablename__ = "model_groups"
    __table_args__ = (
        UniqueConstraint("name", name="uq_control_model_groups_name"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    description: Mapped[str | None] = mapped_column(String(512), nullable=True)
    created_at: Mapped[str] = mapped_column(String(40), nullable=False)
    updated_at: Mapped[str] = mapped_column(String(40), nullable=False)


class ModelGroupModel(ControlBase):
    """分组 ↔ 模型的绑定，按 ``(group_id, engine, model_id)``。

    绑定时必须带上 engine：网关模式下两个引擎共享同一份 model id 清单，只绑裸 id
    等于「勾一个模型就对两个引擎同时放行」，管理员想只给一边根本做不到。

    ``model_id`` **不指向任何表**：它是一份「选择」，有没有这个模型由当期上游目录
    决定。绑定不再挂 ``models`` 外键，正是为了让「目录刷新后自动剪掉下架模型」可以
    安全执行 —— 旧设计里绑定指着一张只增不删的登记表，删登记行会级联清空分组。
    """

    __tablename__ = "model_group_models"
    __table_args__ = (
        Index("idx_control_model_group_models_model", "model_id"),
        {**_TABLE_ARGS},
    )

    group_id: Mapped[str] = mapped_column(
        String(64),
        ForeignKey(
            "model_groups.id", name="fk_control_group_models_group", ondelete="CASCADE"
        ),
        primary_key=True,
    )
    engine: Mapped[str] = mapped_column(String(16), primary_key=True)
    model_id: Mapped[str] = mapped_column(String(190), primary_key=True)
    created_at: Mapped[str] = mapped_column(String(40), nullable=False)


class User(ControlBase):
    __tablename__ = "users"
    __table_args__ = (
        UniqueConstraint("username", name="uq_control_users_username"),
        UniqueConstraint("ldap_username", name="uq_control_users_ldap_username"),
        Index("idx_control_users_model_group", "model_group_id"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    username: Mapped[str] = mapped_column(String(128), nullable=False)
    display_name: Mapped[str] = mapped_column(String(256), nullable=False)
    password_hash: Mapped[str] = mapped_column(String(256), nullable=False)
    active: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("1"))
    lifecycle: Mapped[str] = mapped_column(
        String(32), nullable=False, server_default="active"
    )
    # human = 真人；ai = 数字员工（ADR-0006：不可登录的 User，档案在 team_employees）
    kind: Mapped[str] = mapped_column(String(16), nullable=False, server_default="human")
    #: 头像 data URL（本人在「个人资料」里改；库里存对象存储引用）；NULL = 没设，显示首字母
    avatar: Mapped[str | None] = mapped_column(AvatarText(medium=True), nullable=True)
    model_group_id: Mapped[str | None] = mapped_column(
        String(64),
        ForeignKey(
            "model_groups.id", name="fk_control_users_model_group", ondelete="SET NULL"
        ),
        nullable=True,
    )
    # 会话代数。登出 / 改密码 / 停用把它 +1，让该用户此前签发的节点票整体作废。
    # 节点票是签名票、没有吊销名单，这是「登出立刻生效」唯一的落点。
    session_epoch: Mapped[int] = mapped_column(
        BigInteger, nullable=False, server_default=text("1")
    )
    last_login_at: Mapped[str | None] = mapped_column(String(40), nullable=True)
    #: 绑定的域账号（LDAP 用户名属性，小写）。NULL = 没绑，用本地密码登录
    ldap_username: Mapped[str | None] = mapped_column(String(128), nullable=True)
    created_at: Mapped[str] = mapped_column(String(40), nullable=False)
    updated_at: Mapped[str] = mapped_column(String(40), nullable=False)


class UserNodeAssignment(ControlBase):
    __tablename__ = "user_node_assignments"
    __table_args__ = (
        Index("idx_control_assignments_node", "node_id"),
        {**_TABLE_ARGS},
    )

    user_id: Mapped[str] = mapped_column(
        String(64),
        ForeignKey("users.id", name="fk_control_assignment_user"),
        primary_key=True,
    )
    node_id: Mapped[str] = mapped_column(
        String(64),
        ForeignKey("nodes.id", name="fk_control_assignment_node"),
        nullable=False,
    )
    revision: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text("1"))
    assigned_at: Mapped[str] = mapped_column(String(40), nullable=False)
    updated_at: Mapped[str] = mapped_column(String(40), nullable=False)


class OperatorMigration(ControlBase):
    """一次用户跨节点迁移的作业记录。

    迁移是个长过程（预拷贝 → 冻结补增量 → 落位 → 翻归属），走后台线程 + 这张表记进度，
    管理端按 id 轮询。``state`` 里 ``running`` 之外的 ``succeeded`` / ``failed`` /
    ``cancelled`` 是终态；``failed`` 后目标节点的暂存保留，再发起一次迁移就接着传。
    ``source_node_id`` / ``target_node_id``
    是「这次要往哪搬」，不必等于作业创建那一刻的归属——编排自己会在 finalize 阶段
    用目标节点覆盖归属。

    数据行**不随作业删除而删**：``succeeded`` 的作业要留作审计，也让「源数据保留窗口」
    有据可查。清理源节点数据是独立动作，见 ``admin_operator_migrate_cleanup_source``。
    """

    __tablename__ = "operator_migrations"
    __table_args__ = (
        Index("idx_control_migrations_user", "user_id"),
        Index("idx_control_migrations_state", "state"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    user_id: Mapped[str] = mapped_column(String(64), nullable=False)
    source_node_id: Mapped[str] = mapped_column(String(64), nullable=False)
    target_node_id: Mapped[str] = mapped_column(String(64), nullable=False)
    # running | succeeded | failed | cancelled
    state: Mapped[str] = mapped_column(String(32), nullable=False, server_default="running")
    # 阶段机当前步：preflight/provision/precopy/freeze/final/commit/verify/flip/evict/done
    phase: Mapped[str] = mapped_column(String(32), nullable=False, server_default="preflight")
    # 已翻归属（flip 那步过了）——决定失败时是「清目标」还是「反向 flip 回源」。
    flipped: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("0"))
    error_text: Mapped[str | None] = mapped_column(Text, nullable=True)
    # 当前这一轮同步的进度：要传的字节（含帧头）、已传字节、账号总文件数。每轮重置。
    bytes_total: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    bytes_done: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    files_total: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    # 管理员点了取消；编排在冻结之前看到就停，冻结之后不再理会。
    cancel_requested: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("0"))
    created_at: Mapped[str] = mapped_column(String(40), nullable=False)
    updated_at: Mapped[str] = mapped_column(String(40), nullable=False)
    finished_at: Mapped[str | None] = mapped_column(String(40), nullable=True)


class NodeCredential(ControlBase):
    __tablename__ = "node_credentials"
    __table_args__ = (
        UniqueConstraint("credential_hash", name="uq_control_node_credential_hash"),
        Index("idx_control_node_credentials_node", "node_id"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    node_id: Mapped[str] = mapped_column(
        String(64),
        ForeignKey("nodes.id", name="fk_control_credential_node"),
        nullable=False,
    )
    credential_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    created_at: Mapped[str] = mapped_column(String(40), nullable=False)
    last_used_at: Mapped[str | None] = mapped_column(String(40), nullable=True)
    revoked_at: Mapped[str | None] = mapped_column(String(40), nullable=True)


class NodeRegistration(ControlBase):
    """节点自注册的待审批登记，**不是** nodes 表的草稿行。

    节点起来自己往控制面报到，控制面看它是不是见过的节点：

    * 没见过（或者已知节点的凭证对不上）——只在这里记一条，**不建 nodes 行、不碰
      线上那台**。管理员看过来源地址后批准，才开始有节点记录、才发节点管理票。
    * 凭证对得上——直通，根本不经过这张表。

    单独一张表而不是给 nodes 加「待审批」状态，是为了让「未批准的节点」在库里不是
    一个近似节点的东西：归属、登录、用户投影都按 nodes 行取，nodes 里没有它就天然
    够不到任何真实数据。节点的名字还占着 nodes.name 的唯一约束，混在一起还会跟真
    节点抢名字。
    """

    __tablename__ = "node_registrations"
    __table_args__ = {**_TABLE_ARGS}

    node_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    #: new = 没见过这个 node_id；credential_mismatch = 见过，但报上来的凭证对不上
    #: （重装丢了本地凭证，或者有人在冒充这台节点）。
    reason: Mapped[str] = mapped_column(String(32), nullable=False)
    #: pending 会出现在管理端待审批列表；refused 不再打扰，除非报上来的凭证变了。
    status: Mapped[str] = mapped_column(String(32), nullable=False, server_default="pending")
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    public_url: Mapped[str] = mapped_column(String(2048), nullable=False)
    management_url: Mapped[str | None] = mapped_column(String(2048), nullable=True)
    server_version: Mapped[str | None] = mapped_column(String(128), nullable=True)
    #: 最近一次报到提上来的那份凭证的哈希。批准时装的就是管理员点下去那一刻正在申请
    #: 的这一份——**明文从不经过控制面**，节点自己生成并保管。
    credential_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    source_ip: Mapped[str | None] = mapped_column(String(64), nullable=True)
    attempts: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("1"))
    first_seen_at: Mapped[str] = mapped_column(String(40), nullable=False)
    last_seen_at: Mapped[str] = mapped_column(String(40), nullable=False)


class PlatformSetting(ControlBase):
    __tablename__ = "platform_settings"
    __table_args__ = {**_TABLE_ARGS}

    setting_key: Mapped[str] = mapped_column(String(128), primary_key=True)
    value_json: Mapped[str] = mapped_column(
        Text().with_variant(MEDIUMTEXT(), "mysql"), nullable=False
    )
    updated_at: Mapped[str] = mapped_column(String(40), nullable=False)
    updated_by: Mapped[str | None] = mapped_column(String(128), nullable=True)


class TokenQuotaReset(ControlBase):
    """管理员「重置本档用量」的记录：一次重置一行，只增不改。

    重置只清节点上额度闸的已用量（窗口、重置时间、用量明细都不动），这里留下谁被重置、
    清掉多少、当时的上限和窗口，供管理端额度页「重置记录」查看。
    """

    __tablename__ = "token_quota_resets"
    __table_args__ = (
        Index("idx_token_quota_resets_created", "created_at"),
        Index("idx_token_quota_resets_user", "user_id", "created_at"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    user_id: Mapped[str] = mapped_column(String(64), nullable=False)
    #: 重置当时的用户名（账号删了记录还看得懂）
    username: Mapped[str] = mapped_column(String(128), nullable=False)
    node_id: Mapped[str] = mapped_column(String(64), nullable=False)
    used_before: Mapped[int] = mapped_column(BigInteger, nullable=False)
    #: 当时生效的 5 小时上限；NULL = 不限
    limit_tokens: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    #: 被重置的那一档的起点；NULL = 当时没有窗口，重置没改任何东西
    window_start: Mapped[str | None] = mapped_column(String(40), nullable=True)
    #: 那一档的重置时刻（epoch 秒）
    resets_at: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    client_ip: Mapped[str | None] = mapped_column(String(64), nullable=True)
    created_at: Mapped[str] = mapped_column(String(40), nullable=False)


class SpaceCleanupOrder(ControlBase):
    """一张空间清理单：管理端手动发起、文件浏览勾选或清理规则触发。

    按目标（账号或节点数据目录）逐个转给节点执行，``results_json`` 随每个目标做完更新（管理端据此显示进度）。
    ``status``：running → done / partial（有目标失败或有条目删不掉）/ failed（全部目标失败）/ cancelled。
    """

    __tablename__ = "space_cleanup_orders"
    __table_args__ = (Index("idx_space_orders_created", "created_at"), {**_TABLE_ARGS})

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    # manual（按清理项目）| browse（按路径）| rule
    source: Mapped[str] = mapped_column(String(16), nullable=False)
    rule_id: Mapped[str | None] = mapped_column(String(128), nullable=True)
    status: Mapped[str] = mapped_column(String(16), nullable=False, server_default="running")
    #: [{user_id, items | paths} | {node_id, paths}]
    targets_json: Mapped[Any] = mapped_column(JSON, nullable=False)
    #: [{user_id | None, username, node_id, status, cleaned, skipped, failed, freed_bytes, error?}]
    results_json: Mapped[Any] = mapped_column(JSON, nullable=True)
    freed_bytes: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text("0"))
    cancel_requested: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("0"))
    error_text: Mapped[str | None] = mapped_column(Text, nullable=True)
    client_ip: Mapped[str | None] = mapped_column(String(64), nullable=True)
    created_at: Mapped[str] = mapped_column(String(40), nullable=False)
    finished_at: Mapped[str | None] = mapped_column(String(40), nullable=True)


class SoloWebhook(ControlBase):
    __tablename__ = "solo_webhooks"
    __table_args__ = (
        UniqueConstraint("owner_id", "device_id", "schedule_id", name="uq_solo_webhook_schedule"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    address: Mapped[str] = mapped_column(String(36), nullable=False, unique=True)
    owner_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    device_id: Mapped[str] = mapped_column(String(64), nullable=False)
    schedule_id: Mapped[str] = mapped_column(String(36), nullable=False)
    connection_id: Mapped[str] = mapped_column(String(36), nullable=False)
    revision: Mapped[int] = mapped_column(BigInteger, nullable=False)
    source: Mapped[str] = mapped_column(String(16), nullable=False)
    events: Mapped[list[str]] = mapped_column(JSON, nullable=False)
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False)
    last_dispatch_at: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)


class SoloWebhookDelivery(ControlBase):
    __tablename__ = "solo_webhook_deliveries"
    __table_args__ = (
        Index("ix_solo_webhook_delivery_history", "webhook_id", "received_at"),
        Index("ix_solo_webhook_delivery_queue", "webhook_id", "state", "received_at"),
        {**_TABLE_ARGS},
    )

    webhook_id: Mapped[str] = mapped_column(ForeignKey("solo_webhooks.id", ondelete="CASCADE"), primary_key=True)
    delivery_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    event: Mapped[str] = mapped_column(String(129), nullable=False)
    received_at: Mapped[int] = mapped_column(BigInteger, nullable=False)
    state: Mapped[str] = mapped_column(String(16), nullable=False)
    run_id: Mapped[str | None] = mapped_column(String(36))


class FeedbackUpdate(ControlBase):
    __tablename__ = "feedback_updates"
    __table_args__ = (
        Index("idx_feedback_updates_unread", "user_id", "project_key", "read_at", "occurred_at"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    project_key: Mapped[str] = mapped_column(String(64), nullable=False)
    issue_number: Mapped[int] = mapped_column(BigInteger, nullable=False)
    kind: Mapped[str] = mapped_column(String(16), nullable=False)
    note_id: Mapped[int | None] = mapped_column(BigInteger)
    occurred_at: Mapped[str] = mapped_column(String(40), nullable=False)
    read_at: Mapped[str | None] = mapped_column(String(40))
