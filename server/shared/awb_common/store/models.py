"""执行节点库的表。

节点库和控制面库是两套东西——``schema_meta`` / ``platform_settings`` 在两边是名字
相同、结构不同的表，所以节点有自己的 :class:`NodeBase`，不和控制面共用模型类。
"""

from __future__ import annotations

from typing import Any

from sqlalchemy import (
    BigInteger,
    Boolean,
    Double,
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

_MYSQL_TABLE_ARGS = {"mysql_engine": "InnoDB", "mysql_charset": "utf8mb4"}


class NodeBase(DeclarativeBase):
    """执行节点库的 MetaData。控制面有自己的一份，两边不共用模型类。"""


class SchemaMetaRow(NodeBase):
    __tablename__ = "schema_meta"
    __table_args__ = _MYSQL_TABLE_ARGS

    component: Mapped[str] = mapped_column(String(64), primary_key=True)
    version: Mapped[int] = mapped_column(Integer, nullable=False)
    updated_at: Mapped[str] = mapped_column(String(32), nullable=False)


class OperatorRow(NodeBase):
    __tablename__ = "operators"
    __table_args__ = (UniqueConstraint("name", name="uq_operators_name"), _MYSQL_TABLE_ARGS)

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    display_name: Mapped[str] = mapped_column(String(256), nullable=False)
    personal_root: Mapped[str] = mapped_column(Text, nullable=False)
    created_at: Mapped[str] = mapped_column(String(32), nullable=False)
    active: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("1"))
    unix_user: Mapped[str | None] = mapped_column(String(128), nullable=True)
    unix_uid: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    unix_gid: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    home_dir: Mapped[str | None] = mapped_column(Text, nullable=True)
    credential_mode: Mapped[str] = mapped_column(
        String(32), nullable=False, server_default="inherit"
    )
    lifecycle: Mapped[str] = mapped_column(String(32), nullable=False, server_default="active")
    created_unix: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("0"))
    workspace_quota_bytes: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    token_quota_5h: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    # 建表里有、:class:`Operator` 里没有：只给运维看「这行什么时候被改过」。
    updated_at: Mapped[str | None] = mapped_column(String(32), nullable=True)
    model_group_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    # CP 投影下来的账号种类：human = 真人，ai = 数字员工（额度跟「数字员工默认额度」）。
    kind: Mapped[str] = mapped_column(String(16), nullable=False, server_default="human")
    # 每条消息的额度闸共用的记账桶（usage_send_bucket.id）。发送热路径只做
    # 一次整行读；扣减/归还走条件 UPDATE 增量，冷启动一次 SUM 摊在桶创建时。
    usage_send_bucket_id: Mapped[str | None] = mapped_column(String(64), nullable=True)


class UsageDailyRow(NodeBase):
    """按日×操作者×引擎×模型的用量汇总（A1）。

    封闭日（created_at 的上海日期 < compactor 高水位日）的报表只查这张表，
    明细 ``turns`` 行在同日封闭后清理；两边对同一日期段互斥，同一轮的
    token/费用/轮次/会话数口径与 raw 聚合逐字段一致。
    """

    __tablename__ = "usage_daily"
    __table_args__ = _MYSQL_TABLE_ARGS

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    # 上海时区日期 YYYY-MM-DD（turns.created_at 前缀；created_at 带显式 +08:00）
    day: Mapped[str] = mapped_column(String(10), nullable=False)
    operator_id: Mapped[str] = mapped_column(String(64), nullable=False)
    engine: Mapped[str] = mapped_column(String(64), nullable=False, server_default="claude")
    # 与 turns 读侧同口径的已归一模型 id（去网关路由后缀，unknown 兜底）
    model: Mapped[str] = mapped_column(String(128), nullable=False, server_default="unknown")
    input_tokens: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text("0"))
    output_tokens: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text("0"))
    cache_read_tokens: Mapped[int] = mapped_column(
        BigInteger, nullable=False, server_default=text("0")
    )
    cache_creation_tokens: Mapped[int] = mapped_column(
        BigInteger, nullable=False, server_default=text("0")
    )
    total_cost_usd: Mapped[float] = mapped_column(Double, nullable=False, server_default=text("0"))
    # 该 (day, operator, engine, model) 桶内的去重轮次数（按 COALESCE(turn_group, id)
    # 逐桶去重）；全窗口真实轮次由 usage_turn_group_days 补回（见其 docstring）
    turns: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    created_at: Mapped[str] = mapped_column(String(32), nullable=False)


class UsageTurnGroupDayRow(NodeBase):
    """封闭日内轮次去重的辅助行（A1）。

    同一轮可跨模型拆多行：按 (日, 人) 去重的真实轮次不能从 ``usage_daily`` 相加
    得到。每个封闭日每个出现过的 COALESCE(turn_group, id) 在这张表占一行，
    读侧按 (operator_id, day) 去重计数，与 raw 聚合逐字段一致。
    """

    __tablename__ = "usage_turn_group_days"
    __table_args__ = _MYSQL_TABLE_ARGS

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    day: Mapped[str] = mapped_column(String(10), nullable=False)
    operator_id: Mapped[str] = mapped_column(String(64), nullable=False)
    turn_group: Mapped[str] = mapped_column(String(64), nullable=False)
    # 该轮是否有用量（input/output/cost 任一非空）；totals 的 turns_with_usage 用
    with_usage: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("1"))
    created_at: Mapped[str] = mapped_column(String(32), nullable=False)


class UsageSessionDayRow(NodeBase):
    """封闭日出现过的 (日, 操作者, 会话)（A1）。

    报表的会话数是跨模型、跨日的 ``COUNT(DISTINCT session_id)``；按模型桶或
    按日求和都会重复计数。每个封闭日每个出现过的会话在这张表占一行，读侧
    对窗口直接去重计数，与 raw 聚合逐字段一致。
    """

    __tablename__ = "usage_session_days"
    __table_args__ = (
        UniqueConstraint("day", "operator_id", "session_id", name="uq_usage_sess_day"),
        _MYSQL_TABLE_ARGS,
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    day: Mapped[str] = mapped_column(String(10), nullable=False)
    operator_id: Mapped[str] = mapped_column(String(64), nullable=False)
    session_id: Mapped[str] = mapped_column(String(64), nullable=False)
    created_at: Mapped[str] = mapped_column(String(32), nullable=False)


class ComplianceDailyRow(NodeBase):
    """按日×操作者×引擎×类别的合规命中汇总（A4a）。

    封闭日明细从 ``compliance_hits`` 清理前先把计数落进这张表；累计口径
    （total_hits、last_hit_at）由汇总 + 未封闭 raw 共同给出，不丢历史。
    """

    __tablename__ = "compliance_daily"
    __table_args__ = _MYSQL_TABLE_ARGS

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    day: Mapped[str] = mapped_column(String(10), nullable=False)
    operator_id: Mapped[str] = mapped_column(String(64), nullable=False)
    engine: Mapped[str] = mapped_column(String(64), nullable=False, server_default="claude")
    category: Mapped[str] = mapped_column(String(64), nullable=False)
    hits: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    # 该日最后一次命中的时间（明细的 MAX(created_at)）
    last_hit_at: Mapped[str] = mapped_column(String(32), nullable=False)
    created_at: Mapped[str] = mapped_column(String(32), nullable=False)


class WorkspaceRow(NodeBase):
    __tablename__ = "workspaces"
    __table_args__ = (
        UniqueConstraint("operator_id", "name", name="uq_ws_op_name"),
        _MYSQL_TABLE_ARGS,
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    operator_id: Mapped[str] = mapped_column(
        String(64), ForeignKey("operators.id", name="fk_ws_op"), nullable=False
    )
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    path: Mapped[str] = mapped_column(Text, nullable=False)
    created_at: Mapped[str] = mapped_column(String(32), nullable=False)


class SessionRow(NodeBase):
    __tablename__ = "sessions"
    __table_args__ = _MYSQL_TABLE_ARGS

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    operator_id: Mapped[str] = mapped_column(
        String(64), ForeignKey("operators.id", name="fk_sess_op"), nullable=False
    )
    workspace_id: Mapped[str] = mapped_column(
        String(64), ForeignKey("workspaces.id", name="fk_sess_ws"), nullable=False
    )
    title: Mapped[str] = mapped_column(String(512), nullable=False, server_default="")
    engine: Mapped[str] = mapped_column(String(64), nullable=False, server_default="claude")
    resume_id: Mapped[str | None] = mapped_column(String(256), nullable=True)
    status: Mapped[str] = mapped_column(String(32), nullable=False, server_default="idle")
    created_at: Mapped[str] = mapped_column(String(32), nullable=False)
    updated_at: Mapped[str] = mapped_column(String(32), nullable=False)


class TurnRow(NodeBase):
    __tablename__ = "turns"
    __table_args__ = _MYSQL_TABLE_ARGS

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    # 不设外键：账号迁走后源节点删掉会话和账号，明细作为本节点的历史用量留着。
    session_id: Mapped[str] = mapped_column(String(64), nullable=False)
    operator_id: Mapped[str] = mapped_column(String(64), nullable=False)
    status: Mapped[str] = mapped_column(String(32), nullable=False)
    note: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[str] = mapped_column(String(32), nullable=False)
    finished_at: Mapped[str | None] = mapped_column(String(32), nullable=True)
    input_tokens: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    output_tokens: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    cache_read_tokens: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    cache_creation_tokens: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    # DOUBLE 不能写成 Float——MySQL 上 Float 渲染成 FLOAT，单精度存不下分币级的成本。
    total_cost_usd: Mapped[float | None] = mapped_column(Double, nullable=True)
    model: Mapped[str | None] = mapped_column(String(128), nullable=True)
    # 一轮里每个模型一行，同轮共用这个值；NULL 的老行按行本身算一轮。
    turn_group: Mapped[str | None] = mapped_column(String(64), nullable=True)
    engine: Mapped[str] = mapped_column(String(64), nullable=False, server_default="claude")
    # 这一轮记账时该引擎的认证模式（gateway / claude_subscription）。服务端按平台设置
    # 派生，不听客户端；加列之前的老行为 NULL（不知道当时走的哪条通道）。
    auth_mode: Mapped[str | None] = mapped_column(String(32), nullable=True)


class ComplianceHitRow(NodeBase):
    __tablename__ = "compliance_hits"
    __table_args__ = _MYSQL_TABLE_ARGS

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    operator_id: Mapped[str] = mapped_column(String(64), nullable=False)
    session_id: Mapped[str] = mapped_column(String(64), nullable=False)
    engine: Mapped[str] = mapped_column(String(64), nullable=False, server_default="claude")
    category: Mapped[str] = mapped_column(String(64), nullable=False)
    explanation: Mapped[str | None] = mapped_column(Text, nullable=True)
    model: Mapped[str | None] = mapped_column(String(128), nullable=True)
    created_at: Mapped[str] = mapped_column(String(32), nullable=False)


class UsageBindingRow(NodeBase):
    """引擎会话 → Server 会话的记账绑定：有绑定的会话由 Server 自己记账。

    引擎会话号是 Claude CLI 的 session uuid、Codex 的根 threadId，由执行节点登记；节点从引擎自己的调用记录入账时按它找会话行。
    """

    __tablename__ = "usage_bindings"
    __table_args__ = _MYSQL_TABLE_ARGS

    operator_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    engine: Mapped[str] = mapped_column(String(64), primary_key=True)
    engine_session_id: Mapped[str] = mapped_column(String(256), primary_key=True)
    session_id: Mapped[str] = mapped_column(String(64), nullable=False)
    created_at: Mapped[str] = mapped_column(String(32), nullable=False)


class UsageTurnBindingRow(NodeBase):
    """Codex turn → Server 会话：同一个线程被多次运行续接时，按 turn 认出每笔调用属于哪次运行。

    ``usage_bindings`` 一个线程只记最后一个会话，前一次运行还没入账的用量会被后一次拿走；
    rollout 里每笔调用带 ``turn_id`` / ``root_turn_id``，发起 turn 的入口在这里登记，节点入账先按它找会话。
    """

    __tablename__ = "usage_turn_bindings"
    __table_args__ = _MYSQL_TABLE_ARGS

    operator_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    engine: Mapped[str] = mapped_column(String(64), primary_key=True)
    turn_id: Mapped[str] = mapped_column(String(256), primary_key=True)
    session_id: Mapped[str] = mapped_column(String(64), nullable=False)
    created_at: Mapped[str] = mapped_column(String(32), nullable=False)


class UsageMeterAppliedRow(NodeBase):
    """节点已经入账过的引擎调用记录（去重用）。

    节点按 10 分钟把调用用量累加进 turns 的同一行，累加本身不幂等；导入前先按这里的
    键跳过已经入过账的记录，节点重启重读、记账文件重导都不会重复记。
    """

    __tablename__ = "usage_meter_applied"
    __table_args__ = _MYSQL_TABLE_ARGS

    record_key: Mapped[str] = mapped_column(String(64), primary_key=True)
    created_at: Mapped[str] = mapped_column(String(32), nullable=False)


class PlatformSettingRow(NodeBase):
    __tablename__ = "platform_settings"
    __table_args__ = _MYSQL_TABLE_ARGS

    setting_key: Mapped[str] = mapped_column(String(128), primary_key=True)
    value_json: Mapped[str] = mapped_column(
        Text().with_variant(MEDIUMTEXT, "mysql"), nullable=False
    )
    updated_at: Mapped[str] = mapped_column(String(32), nullable=False)
    updated_by: Mapped[str | None] = mapped_column(String(128), nullable=True)


#: 索引按这个顺序建，别改顺序。MySQL 把索引顺序写进表定义，DDL 比对逐字节；而
#: ``create_all`` 迭代的 ``Table.indexes`` 是 set，同一份模型两次运行给出的
#: ``CREATE INDEX`` 顺序都可能不一样。
NODE_INDEXES = (
    Index("idx_ws_op", WorkspaceRow.operator_id),
    Index("idx_sess_op", SessionRow.operator_id),
    Index("idx_sess_ws", SessionRow.workspace_id),
    Index("idx_turn_sess", TurnRow.session_id),
    Index("idx_turn_op", TurnRow.operator_id),
    Index("idx_turn_op_created", TurnRow.operator_id, TurnRow.created_at),
    # 全局按时间窗口的报表（usage_overview / admin_stats）用不上上面那个复合索引 ——
    # 它的前导列是 operator_id，不带账号条件就走不进去。窗口越窄这条越值钱：36 万条
    # turns 上，一天的窗口 275ms → 10.7ms、七天 306ms → 75ms。窗口宽到占全表两成
    # 以上时优化器会自己放弃它改回扫描，那是对的，不用管。
    Index("idx_turn_created", TurnRow.created_at),
    Index("idx_ch_op_created", ComplianceHitRow.operator_id, ComplianceHitRow.created_at),
    Index("idx_usage_daily_day_op", UsageDailyRow.day, UsageDailyRow.operator_id),
    Index("idx_usage_tgd_day_op", UsageTurnGroupDayRow.day, UsageTurnGroupDayRow.operator_id),
    Index("idx_usage_sess_day_op", UsageSessionDayRow.day, UsageSessionDayRow.operator_id),
    Index("idx_compliance_daily_day_op", ComplianceDailyRow.day, ComplianceDailyRow.operator_id),
    Index("idx_usage_binding_sess", UsageBindingRow.session_id),
    Index("idx_usage_meter_applied_created", UsageMeterAppliedRow.created_at),
    Index("idx_usage_turn_binding_created", UsageTurnBindingRow.created_at),
)

# 建表不走 create_all，所以漏进这个元组的索引根本不会被建出来，而且不会报错——
# 只会在某天有人抱怨查询变慢时才被发现。开进程时就当场炸掉。
assert {i.name for t in NodeBase.metadata.tables.values() for i in t.indexes} == {
    i.name for i in NODE_INDEXES
}, "NODE_INDEXES 和模型上声明的索引对不上"


def _row_dict(row: Any) -> dict[str, Any]:
    """ORM 行 → 普通 dict。模型实例不出方法边界，返回值一律是 dict/dataclass。"""
    return {c.name: getattr(row, c.name) for c in row.__table__.columns}
