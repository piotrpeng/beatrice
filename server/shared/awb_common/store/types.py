"""执行节点 Store 的值对象与共享工具。

这一层不碰数据库、也不 import 包内其它模块——各 mixin 都要用它，反过来 import
就成环了。
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

# Product timezone for admin/ops display (China).
_TZ = ZoneInfo("Asia/Shanghai")


def _now() -> str:
    """Local wall clock in Asia/Shanghai with explicit offset (+08:00)."""
    return datetime.now(_TZ).isoformat(timespec="seconds")


def _days_ago_iso(days: int) -> str:
    return (datetime.now(_TZ) - timedelta(days=max(0, days))).isoformat(timespec="seconds")


def _as_int(v: Any) -> int:
    try:
        return int(v or 0)
    except (TypeError, ValueError):
        return 0


def new_id(prefix: str = "") -> str:
    body = uuid.uuid4().hex[:16]
    return f"{prefix}{body}" if prefix else body


@dataclass
class Operator:
    id: str
    name: str
    display_name: str
    personal_root: str
    created_at: str
    active: bool = True
    unix_user: str | None = None
    unix_uid: int | None = None
    unix_gid: int | None = None
    home_dir: str | None = None
    credential_mode: str = "inherit"  # inherit | operator_file | operator_env
    lifecycle: str = "active"  # provisioning | active | suspended | isolation_degraded | archived
    created_unix: bool = False
    # 个人工作区配额覆盖（字节）：None=跟随全局, 0=不限, >0=自定义。
    workspace_quota_bytes: int | None = None
    # 每档 5 小时的 token 上限覆盖：None=跟随全局, 0=不限, >0=自定义。
    token_quota_5h: int | None = None
    # 模型分组 id（CP 投影下来）：None=没挂组=目录全放行。
    model_group_id: str | None = None
    # CP 投影下来的账号种类：human = 真人，ai = 数字员工。
    kind: str = "human"
    # 当前额度记账桶（usage_send_bucket.id）：发送热路径一次整行读 + 增量 UPDATE，
    # 桶翻转/重置/额度调整由写侧管理；None=尚未开桶（下次判定时冷加载创建）。
    usage_send_bucket_id: str | None = None

    @property
    def username(self) -> str:
        """登录用户名（人认的那个）。

        节点侧这张表**没有用户名列**，容易踩：
        - ``name`` 存的其实是 user_id（投影时 ``create_operator(user_id, ...)``）；
        - ``display_name`` 是可变的展示名（可能是 "Marcus" 这种，不等于用户名）。

        唯一可靠来源是 ``personal_root`` 的末段——投影时它就是 ``operators/<username>``。
        日志、目录、按账号查日志都用这个，别用 ``name``。
        """
        tail = str(self.personal_root or "").rstrip("/\\").rsplit("/", 1)[-1].rsplit("\\", 1)[-1]
        return tail or self.name


# 更新操作符：表示「未提供该字段」，区别于显式 None（清空为跟随全局）。
UNCHANGED: Any = object()


@dataclass
class Workspace:
    id: str
    operator_id: str
    name: str
    path: str
    created_at: str


@dataclass
class AuthContext:
    kind: str  # "admin" | "operator"
    operator: Operator | None = None
    #: 拿工位票代数字员工操作的人；空 = operator 本人的票
    actor_id: str = ""
    workspace_denied: frozenset[str] = frozenset()
    workspace_ssh_denied: bool = False
    transfer_root: str | None = None


def is_team_chat_workspace(name: str) -> bool:
    return name.startswith("team-chat-")
