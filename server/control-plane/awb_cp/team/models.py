"""Team 模式（团队空间、数字员工、任务、运行……）的全部表。

行为照 Multica（CONTEXT.md），表结构对照
`.multica-upstream/server/migrations` 的最终形态，差异：

- 主键是 ``new_id(<前缀>)`` 字符串，时间是 ISO 字符串（与控制面其它表一致）
- Multica 的 agent 在这里叫 employee，且就是 ``users`` 里 ``kind='ai'`` 的一行（ADR-0006），
  ``team_employees.user_id`` 即它的身份；所有 actor 三元组里的取值是
  ``member`` / ``employee`` / ``squad`` / ``system``
- Multica 的 runtime 不存在：运行固定落在数字员工的归属节点
- 实时事件只在内存里推，不落库（见 ``events.py``）

共用控制面的 :class:`ControlBase`，新表由 ``create_all`` 自动建出；MySQL 生产库的
DDL 由 ``deploy/production/sql`` 里的脚本同步（``tests/test_team_schema_sql.py`` 校验）。
"""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import (
    JSON,
    BigInteger,
    Boolean,
    Double,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    text,
)
from sqlalchemy.dialects.mysql import MEDIUMTEXT
from sqlalchemy.orm import Mapped, mapped_column

from awb_cp.avatar_store import AvatarText
from awb_cp.models import _TABLE_ARGS, ControlBase

ID = String(64)
TS = String(40)
#: 超过 64KB 的正文（MySQL TEXT 只有 64KB）
_LONG_TEXT = Text().with_variant(MEDIUMTEXT(), "mysql")


def _id(primary: bool = False, nullable: bool = False) -> Any:
    return mapped_column(ID, primary_key=primary, nullable=nullable)


# ---------------------------------------------------------------------------
# 1. 团队空间、成员
# ---------------------------------------------------------------------------


class TeamSpace(ControlBase):
    __tablename__ = "team_spaces"
    __table_args__ = (UniqueConstraint("slug", name="uq_team_spaces_slug"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    slug: Mapped[str] = mapped_column(String(64), nullable=False)
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    #: 每次执行都带给数字员工的团队空间上下文（Multica workspace.context）
    context: Mapped[str] = mapped_column(Text, nullable=False, default="")
    #: 表情 / 1～2 个字，或上传的图片（存对象存储，列里只留 ``avatar:<sha256>`` 引用）
    icon: Mapped[str] = mapped_column(AvatarText(length=256), nullable=False, default="")
    issue_prefix: Mapped[str] = mapped_column(String(16), nullable=False)
    issue_counter: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    #: 已发出的最大工号（员工删掉后号不回收）
    employee_counter: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    #: system_wakeup_child_done(bool) / system_wakeup_child_done_instruction /
    #: pr_merge_status("done"|状态 key|"none") / vcs_auto_link(bool) / vcs_pr_sidebar(bool) / vcs_co_author(bool) / notification 默认等
    #: / auto_archive_days(1-365，结束满这么多天的任务自动归档；没有 = 关)
    settings_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    created_by: Mapped[str] = _id()
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamMember(ControlBase):
    __tablename__ = "team_members"
    __table_args__ = (Index("idx_team_members_user", "user_id"), {**_TABLE_ARGS})

    space_id: Mapped[str] = _id(primary=True)
    user_id: Mapped[str] = _id(primary=True)
    #: owner / admin / member
    role: Mapped[str] = mapped_column(String(16), nullable=False)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    guest_project_ids: Mapped[Any | None] = mapped_column(JSON, nullable=True)
    pinned_at: Mapped[str | None] = mapped_column(TS, nullable=True)


class TeamShareLink(ControlBase):
    """分享链接（Multica workspace_share_link）：拿到链接、有 Kwork 账号的人以 ``role`` 加入。
    一个团队空间同时只有一条 ``is_active``；新建时旧的置为失效，作废的行留着查账。"""

    __tablename__ = "team_share_links"
    __table_args__ = (
        UniqueConstraint("code", name="uq_team_share_links_code"),
        Index("idx_team_share_links_space", "space_id"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    code: Mapped[str] = mapped_column(String(64), nullable=False)
    created_by: Mapped[str] = _id()
    #: admin / member
    role: Mapped[str] = mapped_column(String(16), nullable=False)
    #: 空 = 永不过期
    expires_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    use_count: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("1"))
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


# ---------------------------------------------------------------------------
# 2. 数字员工（users.kind='ai' 的档案）
# ---------------------------------------------------------------------------


class TeamEmployee(ControlBase):
    __tablename__ = "team_employees"
    __table_args__ = (
        Index("idx_team_employees_space", "space_id"),
        Index("idx_team_employees_owner", "owner_id"),
        {**_TABLE_ARGS},
    )

    #: = users.id（kind='ai'）
    user_id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    owner_id: Mapped[str] = _id()
    #: 工号：空间内从 1 顺序发、不回收，改名不变；Git 分支名用它（ADR-0034）
    number: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    avatar: Mapped[str] = mapped_column(AvatarText(), nullable=False, default="")
    #: 只展示，不进提示词
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    #: 每次执行都带上。32,000 个字符的 UTF-8 正文可能超过 MySQL TEXT 的 65535 字节。
    instructions: Mapped[str] = mapped_column(_LONG_TEXT, nullable=False, default="")
    #: 最多 3 条字符串
    starters_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=list)
    #: claude / codex
    engine: Mapped[str] = mapped_column(String(16), nullable=False)
    model: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    effort: Mapped[str] = mapped_column(String(32), nullable=False, default="")
    #: private（仅自己）/ members（指定成员）/ space（整个团队空间）
    access: Mapped[str] = mapped_column(String(16), nullable=False, default="private")
    access_members_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=list)
    memory_enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("1"))
    #: 团队运行里能不能用 kwork_ssh / kwork_docs；所有者或空间 owner/admin 在员工设置里改，数字员工自己改不了
    ssh_enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("1"))
    docs_enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("1"))
    host_enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("1"))
    max_concurrent: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("6"))
    #: 允许它经工具新建、复制数字员工（占节点磁盘和额度）；默认关，只有团队空间 owner/admin 能改
    allow_manage_employees: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("0"))
    #: 环境变量（如 GITLAB_TOKEN）；只有所有者和团队空间 owner/admin 能读写
    custom_env_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    #: 额外 MCP（{name: {command,args,env}}），非所有者读到的是脱敏版
    mcp_config_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    #: 在它工位里自带、但本员工停用的 skill 目录名（Multica disabled_runtime_skills）
    disabled_runtime_skills_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=list)
    #: 内置员工的固定标识（目前只有 kwork，见 team/kwork.py）；普通员工为空
    system_key: Mapped[str | None] = mapped_column(String(32), nullable=True)
    archived_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    archived_by: Mapped[str | None] = _id(nullable=True)
    #: 删除 = 不可恢复，所有列表都不再出现（同时打上 archived_at，归档的拦截照样生效）；行留着给历史记录取名字
    deleted_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


# ---------------------------------------------------------------------------
# 3. 项目与项目资源
# ---------------------------------------------------------------------------


class TeamProject(ControlBase):
    __tablename__ = "team_projects"
    __table_args__ = (Index("idx_team_projects_space", "space_id"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    title: Mapped[str] = mapped_column(String(256), nullable=False)
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    icon: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    #: planned / in_progress / paused / completed / cancelled
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="planned")
    priority: Mapped[str] = mapped_column(String(16), nullable=False, default="none")
    #: member / employee
    lead_type: Mapped[str | None] = mapped_column(String(16), nullable=True)
    lead_id: Mapped[str | None] = _id(nullable=True)
    start_date: Mapped[str | None] = mapped_column(String(10), nullable=True)
    due_date: Mapped[str | None] = mapped_column(String(10), nullable=True)
    workflow_id: Mapped[str | None] = _id(nullable=True)
    visibility: Mapped[str] = mapped_column(String(16), nullable=False, server_default=text("'workspace'"))
    archived_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    created_by: Mapped[str] = _id()
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamProjectMember(ControlBase):
    __tablename__ = "team_project_members"
    __table_args__ = (Index("idx_team_project_members_user", "space_id", "user_id"), {**_TABLE_ARGS})

    project_id: Mapped[str] = _id(primary=True)
    user_id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    added_by: Mapped[str] = _id()
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamProjectPreference(ControlBase):
    __tablename__ = "team_project_preferences"
    __table_args__ = ({**_TABLE_ARGS},)

    space_id: Mapped[str] = _id(primary=True)
    user_id: Mapped[str] = _id(primary=True)
    config_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)


class TeamProjectResource(ControlBase):
    """项目资源。kind:

    - ``awb`` + ``{"source": "shared", "converted_from"?}``：共享文件夹，内容在 :class:`TeamProjectFile`（见 project_files）。
      老的 ``upload`` / ``empty`` 资源由后台转成它，``converted_from`` 记原来的来源
    - ``awb`` + ``{"source": "git", "git_url", "ref"?, "default_branch_hint"?}``：一个 Git 仓库，按任务开 worktree
      （可并发）。「在 GitLab 上新建」建好后也存成这样
    - ``ssh``：一台远程机器 ``{"host_id", "host", "port", "user", "auth", "dir"?}``，登录凭证在 ``secret``（不回给接口），
      项目里的数字员工跑任务时都能用 kwork_ssh 连，不当工作目录（ADR-0045）。``host_id`` 是 ``user@host[:port]``；
      没有 ``secret`` 的老资源只有 ``{"host_id", "host_label"?, "dir"}``，员工各自登记同 id 的主机去连
    """

    __tablename__ = "team_project_resources"
    __table_args__ = (Index("idx_team_project_resources_project", "project_id"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    project_id: Mapped[str] = _id()
    space_id: Mapped[str] = _id()
    kind: Mapped[str] = mapped_column(String(16), nullable=False)
    ref_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    secret: Mapped[str | None] = mapped_column(Text, nullable=True)
    label: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    position: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    created_by: Mapped[str] = _id()
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


#: 共享文件夹里的路径区分大小写（和 Linux 工位一致）：MySQL 默认排序规则不分大小写，Foo.txt / foo.txt 会撞成同一行
PATH_TYPE = String(512).with_variant(String(512, collation="utf8mb4_bin"), "mysql")


class TeamProjectFile(ControlBase):
    """共享文件夹里的一个文件或空文件夹（``kind`` = file / dir）。内容在对象存储 ``object_key``，
    每次改动在 :class:`TeamProjectFileVersion` 记一版，当前内容和最新一版共用同一个对象。"""

    __tablename__ = "team_project_files"
    __table_args__ = (
        UniqueConstraint("resource_id", "path", name="uq_team_project_files_path"),
        Index("idx_team_project_files_space", "space_id"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = _id(primary=True)
    resource_id: Mapped[str] = _id()
    space_id: Mapped[str] = _id()
    path: Mapped[str] = mapped_column(PATH_TYPE, nullable=False)
    kind: Mapped[str] = mapped_column(String(8), nullable=False, default="file")
    sha256: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    size_bytes: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text("0"))
    object_key: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    #: 冲突时另存的副本：原文件的路径；不是副本为空
    conflict_of: Mapped[str] = mapped_column(String(512), nullable=False, default="")
    updated_by_type: Mapped[str] = mapped_column(String(16), nullable=False)
    updated_by_id: Mapped[str] = _id()
    run_id: Mapped[str | None] = _id(nullable=True)
    issue_id: Mapped[str | None] = _id(nullable=True)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamProjectFileVersion(ControlBase):
    """共享文件夹的一次改动（action：create / update / delete / restore；改名在旧路径记 moved、新路径记 move）。
    删掉的文件靠它找回。"""

    __tablename__ = "team_project_file_versions"
    __table_args__ = (
        Index("idx_team_project_file_versions_path", "resource_id", "path"),
        Index("idx_team_project_file_versions_created", "created_at"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = _id(primary=True)
    resource_id: Mapped[str] = _id()
    space_id: Mapped[str] = _id()
    path: Mapped[str] = mapped_column(PATH_TYPE, nullable=False)
    action: Mapped[str] = mapped_column(String(16), nullable=False)
    sha256: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    size_bytes: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text("0"))
    object_key: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    actor_type: Mapped[str] = mapped_column(String(16), nullable=False)
    actor_id: Mapped[str] = _id()
    run_id: Mapped[str | None] = _id(nullable=True)
    issue_id: Mapped[str | None] = _id(nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamBlob(ControlBase):
    """附件、上传的项目 zip 的元数据。内容在对象存储 ``team-blobs/<id>``。"""

    __tablename__ = "team_blobs"
    __table_args__ = (Index("idx_team_blobs_space", "space_id"), Index("idx_team_blobs_run", "run_id"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    project_id: Mapped[str | None] = _id(nullable=True)
    filename: Mapped[str] = mapped_column(String(512), nullable=False)
    content_type: Mapped[str] = mapped_column(String(256), nullable=False, default="application/octet-stream")
    size_bytes: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text("0"))
    image_width: Mapped[int | None] = mapped_column(Integer, nullable=True)
    image_height: Mapped[int | None] = mapped_column(Integer, nullable=True)
    sha256: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    created_by_type: Mapped[str] = mapped_column(String(16), nullable=False)
    created_by_id: Mapped[str] = _id()
    #: 数字员工在哪次运行里传的（attachment_upload 按运行令牌记）：回复只认领自己这次运行的；人传的为空
    run_id: Mapped[str | None] = _id(nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


# ---------------------------------------------------------------------------
# 4. 任务、状态、标签、属性、评论、附件、动态
# ---------------------------------------------------------------------------


class TeamStatus(ControlBase):
    """状态库。每个团队空间建好时种下 7 个内置状态（is_system）。"""

    __tablename__ = "team_statuses"
    __table_args__ = (UniqueConstraint("space_id", "key", name="uq_team_statuses_key"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    key: Mapped[str] = mapped_column(String(32), nullable=False)
    name: Mapped[str] = mapped_column(String(64), nullable=False)
    description: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    #: unstarted / started / done / closed
    category: Mapped[str] = mapped_column(String(16), nullable=False)
    color: Mapped[str] = mapped_column(String(16), nullable=False)
    icon: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    is_system: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("0"))
    position: Mapped[float] = mapped_column(Double, nullable=False, server_default=text("0"))
    archived_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamIssue(ControlBase):
    __tablename__ = "team_issues"
    __table_args__ = (
        UniqueConstraint("space_id", "number", name="uq_team_issues_number"),
        Index("idx_team_issues_assignee", "assignee_type", "assignee_id"),
        Index("idx_team_issues_member_creator", "space_id", "creator_type", "creator_id"),
        Index("idx_team_issues_requester", "space_id", "requester_user_id"),
        Index("idx_team_issues_parent", "parent_id"),
        Index("idx_team_issues_project", "project_id"),
        Index("idx_team_issues_goal", "goal_id"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    number: Mapped[int] = mapped_column(Integer, nullable=False)
    title: Mapped[str] = mapped_column(String(512), nullable=False)
    #: Markdown，提及是 [@名字](mention://<type>/<id>)
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    status: Mapped[str] = mapped_column(String(32), nullable=False, default="todo")
    #: urgent / high / medium / low / none
    priority: Mapped[str] = mapped_column(String(16), nullable=False, default="none")
    #: member / employee / squad
    assignee_type: Mapped[str | None] = mapped_column(String(16), nullable=True)
    assignee_id: Mapped[str | None] = _id(nullable=True)
    #: member / employee / system
    creator_type: Mapped[str] = mapped_column(String(16), nullable=False)
    creator_id: Mapped[str] = _id()
    #: 数字员工应真人请求代建时写一次，与发起的运行独立保留。
    requester_user_id: Mapped[str | None] = _id(nullable=True)
    parent_id: Mapped[str | None] = _id(nullable=True)
    #: 子任务阶段（>=1），同一父任务下按阶段分批
    stage: Mapped[int | None] = mapped_column(Integer, nullable=True)
    project_id: Mapped[str | None] = _id(nullable=True)
    position: Mapped[float] = mapped_column(Double, nullable=False, server_default=text("0"))
    start_date: Mapped[str | None] = mapped_column(String(10), nullable=True)
    due_date: Mapped[str | None] = mapped_column(String(10), nullable=True)
    #: {property_id: value}
    properties_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    #: 数字员工记流水线状态的扁平键值（Multica issue.metadata）；只能按单个键改，见 issues.set_metadata
    metadata_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    #: autopilot / quick_create
    origin_type: Mapped[str | None] = mapped_column(String(16), nullable=True)
    origin_id: Mapped[str | None] = _id(nullable=True)
    #: 每次写入 +1，事件里带 issue_revision 让客户端丢弃旧更新
    revision: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text("1"))
    #: 标为重复（状态同时改为 cancelled）时指向原任务
    duplicate_of_issue_id: Mapped[str | None] = _id(nullable=True)
    #: 第 32 项：所属目标（负责人在目标运行里建的、及其子任务自动挂上；人可手动挂）
    goal_id: Mapped[str | None] = _id(nullable=True)
    #: 第 30 项：blocked 时等谁、等什么。{"owner_type": member|employee, "owner_id", "ask"} 或
    #: {"issue_id"}（在等另一个任务）；离开 blocked 时清空
    unblock_json: Mapped[Any] = mapped_column(JSON, nullable=True)
    #: 合并 PR 后不改状态
    pr_auto_complete_disabled: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("0"))
    #: 归档时间（ADR-0026 第 9 条）：只有已结束的任务能归档，列表 / 搜索默认不出现；重新打开时清空
    archived_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    first_executed_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    last_activity_at: Mapped[str] = mapped_column(TS, nullable=False)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamLabel(ControlBase):
    __tablename__ = "team_labels"
    __table_args__ = (Index("idx_team_labels_space", "space_id"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    #: issue / skill（Multica label.resource_type）
    resource_type: Mapped[str] = mapped_column(String(16), nullable=False, default="issue", server_default="issue")
    name: Mapped[str] = mapped_column(String(64), nullable=False)
    color: Mapped[str] = mapped_column(String(16), nullable=False)
    description: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamIssueLabel(ControlBase):
    __tablename__ = "team_issue_labels"
    __table_args__ = (Index("idx_team_issue_labels_label", "label_id"), {**_TABLE_ARGS})

    issue_id: Mapped[str] = _id(primary=True)
    label_id: Mapped[str] = _id(primary=True)


class TeamIssueView(ControlBase):
    """保存的任务视图（筛选、排序、分组、视图模式、显示属性），个人或团队共享。"""

    __tablename__ = "team_issue_views"
    __table_args__ = (Index("idx_team_issue_views_space", "space_id", "user_id"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    #: 创建者；shared=False 时只有他看得见
    user_id: Mapped[str] = _id()
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    shared: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("0"))
    #: {mode, filters, sort, direction, group_by, card_props, show_sub_issues, hidden_columns, project_id?}
    config_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    position: Mapped[float] = mapped_column(Double, nullable=False, server_default=text("0"))
    #: 每改一次 +1；改视图要带上读到的版本，对不上 409（照 Multica issue_view.revision）
    revision: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("1"))
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamProperty(ControlBase):
    """自定义属性定义；值在 team_issues.properties_json。"""

    __tablename__ = "team_properties"
    __table_args__ = (Index("idx_team_properties_space", "space_id"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    name: Mapped[str] = mapped_column(String(64), nullable=False)
    #: text / number / select / multi_select / date / checkbox / url / actor / multi_actor / multi_text / multi_url
    type: Mapped[str] = mapped_column(String(16), nullable=False)
    description: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    #: select 的选项 {"options": [{"id","name","color"}]}
    config_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    position: Mapped[float] = mapped_column(Double, nullable=False, server_default=text("0"))
    archived_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    #: 删除 = 不可恢复，所有列表都不再出现（同时打上 archived_at，归档的拦截照样生效）；行留着给历史记录取名字
    deleted_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamComment(ControlBase):
    __tablename__ = "team_comments"
    __table_args__ = (
        Index("idx_team_comments_issue", "issue_id", "created_at"),
        Index("idx_team_comments_space", "space_id", "created_at"),
        Index("idx_team_comments_parent", "parent_id"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = _id(primary=True)
    issue_id: Mapped[str] = _id()
    space_id: Mapped[str] = _id()
    #: member / employee / system
    author_type: Mapped[str] = mapped_column(String(16), nullable=False)
    author_id: Mapped[str] = _id()
    #: 上限 64 KiB（comments.MAX_CONTENT_BYTES），MySQL 的 TEXT 只到 65535 字节，所以用 MEDIUMTEXT
    content: Mapped[str] = mapped_column(_LONG_TEXT, nullable=False)
    #: comment / status_change / progress_update / system
    type: Mapped[str] = mapped_column(String(32), nullable=False, default="comment")
    #: 直接回复的那条评论（线程根递归求得）
    parent_id: Mapped[str | None] = _id(nullable=True)
    #: 线程根（parent 为空时等于自身 id），写入时算好，查询不用递归
    thread_root_id: Mapped[str] = _id()
    resolved_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    resolved_by_type: Mapped[str | None] = mapped_column(String(16), nullable=True)
    resolved_by_id: Mapped[str | None] = _id(nullable=True)
    #: 线程结论（一条讨论同时只保留一个结论）
    conclusion_comment_id: Mapped[str | None] = _id(nullable=True)
    #: 由哪次运行发出
    source_run_id: Mapped[str | None] = _id(nullable=True)
    quick_action_id: Mapped[str | None] = _id(nullable=True)
    #: 作者「这次不触发」的数字员工
    suppressed_employee_ids_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=list)
    #: 平台写的句子的文案 key + 参数（界面按语言渲染）；content 照旧是英文原文；人写的为空
    details_json: Mapped[Any] = mapped_column(JSON, nullable=True)
    revision: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text("1"))
    deleted_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamReaction(ControlBase):
    __tablename__ = "team_reactions"
    __table_args__ = (
        UniqueConstraint("target_type", "target_id", "actor_type", "actor_id", "emoji", name="uq_team_reactions"),
        Index("idx_team_reactions_target", "target_type", "target_id"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    #: comment / issue
    target_type: Mapped[str] = mapped_column(String(16), nullable=False)
    target_id: Mapped[str] = _id()
    actor_type: Mapped[str] = mapped_column(String(16), nullable=False)
    actor_id: Mapped[str] = _id()
    emoji: Mapped[str] = mapped_column(String(64), nullable=False)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamAttachment(ControlBase):
    __tablename__ = "team_attachments"
    __table_args__ = (
        Index("idx_team_attachments_issue", "issue_id"),
        Index("idx_team_attachments_comment", "comment_id"),
        Index("idx_team_attachments_chat_message", "chat_message_id"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    blob_id: Mapped[str] = _id()
    issue_id: Mapped[str | None] = _id(nullable=True)
    comment_id: Mapped[str | None] = _id(nullable=True)
    chat_message_id: Mapped[str | None] = _id(nullable=True)
    run_id: Mapped[str | None] = _id(nullable=True)
    uploader_type: Mapped[str] = mapped_column(String(16), nullable=False)
    uploader_id: Mapped[str] = _id()
    filename: Mapped[str] = mapped_column(String(512), nullable=False)
    content_type: Mapped[str] = mapped_column(String(256), nullable=False)
    size_bytes: Mapped[int] = mapped_column(BigInteger, nullable=False)
    image_width: Mapped[int | None] = mapped_column(Integer, nullable=True)
    image_height: Mapped[int | None] = mapped_column(Integer, nullable=True)
    #: 从正文里粘贴 / 拖入嵌进去的（正文引用 ``attachment://``）：附件列表不单列，删掉正文里的引用它也不冒出来
    embedded: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("0"))
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamActivity(ControlBase):
    """任务动态：created / status_changed / assignee_changed / run_cancelled（停止留痕，ADR-0007）/
    squad_leader_evaluated / wakeup_* / pr_auto_completed ……"""

    __tablename__ = "team_activity"
    __table_args__ = (Index("idx_team_activity_issue", "issue_id", "created_at"),
                      Index("idx_team_activity_actor", "space_id", "actor_id", "action"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    issue_id: Mapped[str | None] = _id(nullable=True)
    actor_type: Mapped[str] = mapped_column(String(16), nullable=False)
    actor_id: Mapped[str] = _id()
    action: Mapped[str] = mapped_column(String(64), nullable=False)
    details_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamIssueSourceContext(ControlBase):
    """从评论创建子任务时捕获的来源上下文（Multica issue_source_context）：来源任务 + 锚点评论所在讨论到它为止的
    只读快照。手动创建直接 attached；用数字员工创建先 pending（挂在 quick_create 运行上），它建出任务时 attached。"""

    __tablename__ = "team_issue_source_contexts"
    __table_args__ = (
        Index("idx_team_isc_issue", "issue_id"),
        Index("idx_team_isc_origin_run", "origin_run_id"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    issue_id: Mapped[str | None] = _id(nullable=True)
    #: 用数字员工创建时的那次 quick_create 运行（自动 / 手动重试沿用同一条上下文）
    origin_run_id: Mapped[str | None] = _id(nullable=True)
    source_issue_id: Mapped[str] = _id()
    anchor_comment_id: Mapped[str] = _id()
    captured_by_user_id: Mapped[str] = _id()
    snapshot_version: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("1"))
    #: {source_issue, comment_thread, anchor_comment_id, version, captured_by_user_id, captured_at}
    snapshot_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    capture_digest: Mapped[str] = mapped_column(String(64), nullable=False)
    #: pending / attached
    state: Mapped[str] = mapped_column(String(16), nullable=False)
    captured_at: Mapped[str] = mapped_column(TS, nullable=False)
    attached_at: Mapped[str | None] = mapped_column(TS, nullable=True)


class TeamSubscriber(ControlBase):
    __tablename__ = "team_subscribers"
    __table_args__ = (Index("idx_team_subscribers_user", "user_id"), {**_TABLE_ARGS})

    issue_id: Mapped[str] = _id(primary=True)
    user_id: Mapped[str] = _id(primary=True)
    #: creator / assignee / commenter / mentioned / manual / autopilot / delegated
    reason: Mapped[str] = mapped_column(String(16), nullable=False)
    #: 退订墓碑；scope issue / subtree
    unsubscribed_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    opt_out_scope: Mapped[str | None] = mapped_column(String(16), nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamIssueUnread(ControlBase):
    """任务对某个真人成员未读（照 Multica issue_unread，#9759）：有行即未读。数字员工跑完任务时给订阅者写，打开任务时删。"""

    __tablename__ = "team_issue_unread"
    __table_args__ = (Index("idx_team_issue_unread_issue", "issue_id"), {**_TABLE_ARGS})

    user_id: Mapped[str] = _id(primary=True)
    issue_id: Mapped[str] = _id(primary=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    #: 最近一轮未读运行。升级前的未读没有记录对应运行，保留圆点。
    run_id: Mapped[str | None] = _id(nullable=True)


class TeamPin(ControlBase):
    __tablename__ = "team_pins"
    __table_args__ = (
        UniqueConstraint("space_id", "user_id", "item_type", "item_id", name="uq_team_pins"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    user_id: Mapped[str] = _id()
    #: issue / project / view（保存的任务视图）
    item_type: Mapped[str] = mapped_column(String(16), nullable=False)
    item_id: Mapped[str] = _id()
    position: Mapped[float] = mapped_column(Double, nullable=False, server_default=text("0"))
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


# ---------------------------------------------------------------------------
# 6. 运行队列
# ---------------------------------------------------------------------------


class TeamRun(ControlBase):
    """数字员工的一次执行。状态机照 Multica agent_task_queue：
    deferred → queued → dispatched → (waiting_local_directory) → running →
    completed / failed / cancelled。"""

    __tablename__ = "team_runs"
    __table_args__ = (
        Index("idx_team_runs_employee_status", "employee_id", "status"),
        #: 用量统计按结束时间 / 创建时间取已结束运行，两段 UNION ALL 各走一条索引
        Index("idx_team_runs_space_completed", "space_id", "completed_at"),
        Index("idx_team_runs_space_created", "space_id", "created_at"),
        Index("idx_team_runs_issue", "issue_id", "created_at"),
        Index("idx_team_runs_status", "status", "node_id"),
        Index("idx_team_runs_chat", "chat_id"),
        Index("idx_team_runs_thread", "comment_thread_id", "created_at"),
        Index("idx_team_runs_goal", "goal_id"),
        Index("idx_team_runs_handoff", "handoff_source_run_id"),
        Index("idx_team_runs_delegated", "delegated_from_run_id"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    employee_id: Mapped[str] = _id()
    #: issue / chat / autopilot（仅运行） / quick_create / goal（目标闭环的一轮：起草判据、推进、清空重来、收尾）
    kind: Mapped[str] = mapped_column(String(16), nullable=False, default="issue")
    issue_id: Mapped[str | None] = _id(nullable=True)
    chat_id: Mapped[str | None] = _id(nullable=True)
    autopilot_run_id: Mapped[str | None] = _id(nullable=True)
    status: Mapped[str] = mapped_column(String(32), nullable=False)
    #: kind=goal 时是这一轮所属的目标；任务运行入队时取任务的 goal_id（目标上下文与已花额度）
    goal_id: Mapped[str | None] = _id(nullable=True)
    #: 第 24 项：纠偏运行指向它纠的那次运行（幂等键 = (issue_id, handoff_source_run_id)）
    handoff_source_run_id: Mapped[str | None] = _id(nullable=True)
    #: 第 27 项：数字员工在运行 X 里分配 / @ 出来的运行指向 X（Multica delegated_from_task_id）
    delegated_from_run_id: Mapped[str | None] = _id(nullable=True)
    #: 第 29 项：领取时下发的 Skill 版本 {skill_id: version}
    skill_versions_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    priority: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    #: assign / status / mention / thread_parent / conversation_continuation / issue_assignee /
    #: mention_squad_leader / wakeup / chat / autopilot / rerun / retry / quick_action / child_done / quick_create
    trigger_source: Mapped[str] = mapped_column(String(32), nullable=False, default="assign")
    trigger_comment_id: Mapped[str | None] = _id(nullable=True)
    coalesced_comment_ids_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=list)
    delivered_comment_ids_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=list)

    def covers_comment(self, comment_id: str) -> bool:
        """这次运行是否以该评论为触发，或把它合并进来了（Multica taskCoversReplyParent）。"""
        return self.trigger_comment_id == comment_id or comment_id in (self.coalesced_comment_ids_json or [])
    #: 线程根（同一任务同一数字员工同一线程只允许一个 queued/dispatched）；赋值类为 ''
    comment_thread_id: Mapped[str] = mapped_column(ID, nullable=False, default="")
    trigger_summary: Mapped[str] = mapped_column(String(512), nullable=False, default="")
    handoff_note: Mapped[str] = mapped_column(Text, nullable=False, default="")
    #: {wakeup_id, wakeup_revision, wakeup_evidence, ...} 等变体
    context_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    is_leader: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("0"))
    squad_id: Mapped[str | None] = _id(nullable=True)
    #: 整条链最上游的人（Access 校验用）
    originator_user_id: Mapped[str | None] = _id(nullable=True)
    attempt: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("1"))
    max_attempts: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("2"))
    parent_run_id: Mapped[str | None] = _id(nullable=True)
    retry_of_run_id: Mapped[str | None] = _id(nullable=True)
    rerun_of_run_id: Mapped[str | None] = _id(nullable=True)
    force_fresh_session: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("0"))
    #: 执行时的引擎 / 模型（入队时取员工配置）
    engine: Mapped[str] = mapped_column(String(16), nullable=False)
    model: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    node_id: Mapped[str | None] = _id(nullable=True)
    #: 节点上的 sess_* 会话行
    node_session_id: Mapped[str | None] = _id(nullable=True)
    #: 引擎原生会话 id（Claude SDK session / Codex thread），续接用
    session_id: Mapped[str | None] = mapped_column(String(256), nullable=True)
    retired_session_id: Mapped[str | None] = mapped_column(String(256), nullable=True)
    work_dir: Mapped[str | None] = mapped_column(String(1024), nullable=True)
    branch_name: Mapped[str | None] = mapped_column(String(256), nullable=True)
    #: 节点上报的任务分支相对基点改了哪些文件（核对目标的不许改的文件）
    changed_files_json: Mapped[Any] = mapped_column(JSON, nullable=True)
    #: 运行结束节点推任务分支的结果 ``{"ok": true, "sha"}`` / ``{"ok": false, "error"}``；空 = 没推
    push_json: Mapped[Any] = mapped_column(JSON, nullable=True)
    #: 运行结束节点把共享文件夹改动传回的结果（见 project_files）：``{"ok", "applied", "merged", "copies", "skipped",
    #: "error"?}``；空 = 这次运行不在共享文件夹上
    sync_json: Mapped[Any] = mapped_column(JSON, nullable=True)
    #: in_place 资源的串行锁 key（同 key 同时只有一个 dispatched/running）
    lock_key: Mapped[str | None] = mapped_column(String(256), nullable=True)
    wait_reason: Mapped[str | None] = mapped_column(String(256), nullable=True)
    workflow_step: Mapped[str | None] = mapped_column(String(32), nullable=True)
    #: 开跑时任务快照，用于告诉数字员工「任务变了什么」
    issue_snapshot_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    result_output: Mapped[str] = mapped_column(Text, nullable=False, default="")
    failure_reason: Mapped[str | None] = mapped_column(String(64), nullable=True)
    error: Mapped[str | None] = mapped_column(Text, nullable=True)
    cancelled_by_type: Mapped[str | None] = mapped_column(String(16), nullable=True)
    cancelled_by_id: Mapped[str | None] = _id(nullable=True)
    input_tokens: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text("0"))
    output_tokens: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text("0"))
    cache_read_tokens: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text("0"))
    cache_creation_tokens: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text("0"))
    fire_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    dispatched_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    started_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    completed_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    last_seen_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamRunMessage(ControlBase):
    """执行日志：每条工具调用、文字、报错，带序号可回放。"""

    __tablename__ = "team_run_messages"
    __table_args__ = {**_TABLE_ARGS}

    run_id: Mapped[str] = _id(primary=True)
    seq: Mapped[int] = mapped_column(Integer, primary_key=True)
    #: text / thinking / tool_use / tool_result / error / status
    type: Mapped[str] = mapped_column(String(32), nullable=False)
    tool: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    call_id: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    content: Mapped[str] = mapped_column(Text, nullable=False, default="")
    input_json: Mapped[Any] = mapped_column(JSON, nullable=True)
    output: Mapped[str] = mapped_column(Text, nullable=False, default="")
    #: output 只是节点回报的前 8192 字节预览，后面的没有上传（Multica output_truncated）
    output_truncated: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, server_default=text("0"))
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamRunSupplement(ControlBase):
    """插话：运行中人发的评论织进当前这一轮（Multica task_supplement）。"""

    __tablename__ = "team_run_supplements"
    __table_args__ = (Index("idx_team_run_supplements_run", "run_id", "status"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    run_id: Mapped[str] = _id()
    comment_id: Mapped[str] = _id()
    author_id: Mapped[str] = _id()
    author_name: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    content: Mapped[str] = mapped_column(Text, nullable=False)
    #: pending / delivering / delivered / failed
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="pending")
    failure_reason: Mapped[str | None] = mapped_column(String(64), nullable=True)
    attempt_count: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    delivered_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamRunToken(ControlBase):
    """一次运行的短期令牌，绑定（数字员工, 运行, 团队空间）。只存哈希。"""

    __tablename__ = "team_run_tokens"
    __table_args__ = (Index("idx_team_run_tokens_run", "run_id"), {**_TABLE_ARGS})

    token_hash: Mapped[str] = mapped_column(String(64), primary_key=True)
    run_id: Mapped[str] = _id()
    employee_id: Mapped[str] = _id()
    space_id: Mapped[str] = _id()
    expires_at: Mapped[str] = mapped_column(TS, nullable=False)
    revoked_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamSoloToken(ControlBase):
    """Solo 会话的短期令牌，绑定（用户, Solo 会话 id）：让会话里的 AI 以用户本人身份调 Team 工具。只存哈希；
    同一会话重签、会话关闭 / 删除、用户关掉开关都是直接删行。"""

    __tablename__ = "team_solo_tokens"
    __table_args__ = (UniqueConstraint("user_id", "session_id", name="uq_team_solo_tokens_session"), {**_TABLE_ARGS})

    token_hash: Mapped[str] = mapped_column(String(64), primary_key=True)
    user_id: Mapped[str] = _id()
    session_id: Mapped[str] = mapped_column(String(128), nullable=False)
    expires_at: Mapped[str] = mapped_column(TS, nullable=False)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


# ---------------------------------------------------------------------------
# 12. Skills
# ---------------------------------------------------------------------------


class TeamSkill(ControlBase):
    __tablename__ = "team_skills"
    __table_args__ = (UniqueConstraint("space_id", "name", name="uq_team_skills_name"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    #: SKILL.md 正文（常见 50–200KB，MySQL 用 MEDIUMTEXT）
    content: Mapped[str] = mapped_column(_LONG_TEXT, nullable=False, default="")
    #: {"origin": {type, source_url, ...}}
    config_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    #: 第 29 项：当前版本号，每次保存 +1，与 team_skill_versions 最新一行一致
    version: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("1"))
    created_by: Mapped[str] = _id()
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamSkillFile(ControlBase):
    __tablename__ = "team_skill_files"
    __table_args__ = (UniqueConstraint("skill_id", "path", name="uq_team_skill_files"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    skill_id: Mapped[str] = _id()
    path: Mapped[str] = mapped_column(String(512), nullable=False)
    content: Mapped[str] = mapped_column(_LONG_TEXT, nullable=False)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamSkillLabel(ControlBase):
    __tablename__ = "team_skill_labels"
    __table_args__ = (Index("idx_team_skill_labels_label", "label_id"), {**_TABLE_ARGS})

    skill_id: Mapped[str] = _id(primary=True)
    label_id: Mapped[str] = _id(primary=True)


class TeamEmployeeDraftSession(ControlBase):
    """AI 起草数字员工的一段对话和草稿（照 Multica agent_builder_draft）：发起人自己的，建好或丢弃就删。"""

    __tablename__ = "team_employee_draft_sessions"
    __table_args__ = (Index("idx_team_employee_draft_sessions_user", "space_id", "user_id"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    user_id: Mapped[str] = _id()
    engine: Mapped[str] = mapped_column(String(16), nullable=False)
    #: ``[{role: user|assistant, text, at}]``
    messages_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=list)
    #: 表单里的整份草稿，服务端不认字段（桌面自动保存，AI 回复时合并它改的那几项）
    draft_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamEmployeeSkill(ControlBase):
    __tablename__ = "team_employee_skills"
    __table_args__ = (Index("idx_team_employee_skills_skill", "skill_id"), {**_TABLE_ARGS})

    employee_id: Mapped[str] = _id(primary=True)
    skill_id: Mapped[str] = _id(primary=True)
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("1"))
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamMcpServer(ControlBase):
    """空间级 MCP 库（Multica workspace_mcp_server）：建了不给任何数字员工，要逐个分配。"""

    __tablename__ = "team_mcp_servers"
    __table_args__ = (UniqueConstraint("space_id", "name", name="uq_team_mcp_servers_name"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    #: 一条 MCP server 配置（{command,args,env} / {type,url,headers}），带令牌，接口只写不回读
    config_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    created_by: Mapped[str] = _id()
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamEmployeeMcpServer(ControlBase):
    """库条目分配给数字员工（Multica agent_mcp_server）；停用保留分配。"""

    __tablename__ = "team_employee_mcp_servers"
    __table_args__ = (Index("idx_team_employee_mcp_servers_server", "server_id"), {**_TABLE_ARGS})

    employee_id: Mapped[str] = _id(primary=True)
    server_id: Mapped[str] = _id(primary=True)
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("1"))
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


# ---------------------------------------------------------------------------
# 14. 小队
# ---------------------------------------------------------------------------


class TeamSquad(ControlBase):
    __tablename__ = "team_squads"
    __table_args__ = (Index("idx_team_squads_space", "space_id"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    #: leader 必须是数字员工
    leader_id: Mapped[str] = _id()
    collaboration_mode: Mapped[str] = mapped_column(String(16), nullable=False, server_default=text("'leader'"))
    instructions: Mapped[str] = mapped_column(Text, nullable=False, default="")
    avatar: Mapped[str] = mapped_column(AvatarText(), nullable=False, default="")
    creator_id: Mapped[str] = _id()
    archived_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    archived_by: Mapped[str | None] = _id(nullable=True)
    #: 删除 = 不可恢复，所有列表都不再出现（同时打上 archived_at，归档的拦截照样生效）；行留着给历史记录取名字
    deleted_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamSquadMember(ControlBase):
    __tablename__ = "team_squad_members"
    __table_args__ = {**_TABLE_ARGS}

    squad_id: Mapped[str] = _id(primary=True)
    #: employee / member
    member_type: Mapped[str] = mapped_column(String(16), primary_key=True)
    member_id: Mapped[str] = _id(primary=True)
    role: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


# ---------------------------------------------------------------------------
# 15. 工作流
# ---------------------------------------------------------------------------


class TeamWorkflow(ControlBase):
    __tablename__ = "team_workflows"
    __table_args__ = (Index("idx_team_workflows_space", "space_id"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    name: Mapped[str] = mapped_column(String(64), nullable=False)
    description: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    initial_status_key: Mapped[str] = mapped_column(String(32), nullable=False, default="todo")
    #: [{status_key, handler:{type: none|employee|member|project_lead, id?}, instructions?,
    #:   next_status_key?, back_status_key?}]
    steps_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=list)
    is_default: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("0"))
    #: 建它的成员：编辑、删除、改交接限它和空间 owner / admin；Default 没有 owner（为空）
    owner_id: Mapped[str | None] = _id(nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


# ---------------------------------------------------------------------------
# 16. 快捷操作
# ---------------------------------------------------------------------------


class TeamQuickAction(ControlBase):
    __tablename__ = "team_quick_actions"
    __table_args__ = (Index("idx_team_quick_actions_space", "space_id"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    name: Mapped[str] = mapped_column(String(32), nullable=False)
    description: Mapped[str] = mapped_column(String(200), nullable=False, default="")
    #: '' / employee / squad
    target_type: Mapped[str] = mapped_column(String(16), nullable=False, default="")
    target_id: Mapped[str | None] = _id(nullable=True)
    prompt: Mapped[str] = mapped_column(Text, nullable=False)
    #: private / public
    visibility: Mapped[str] = mapped_column(String(16), nullable=False, default="public")
    #: active / archived
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="active")
    use_count: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text("0"))
    last_used_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    created_by: Mapped[str] = _id()
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


# ---------------------------------------------------------------------------
# 17. 对话
# ---------------------------------------------------------------------------


class TeamChat(ControlBase):
    __tablename__ = "team_chats"
    __table_args__ = (Index("idx_team_chats_user", "space_id", "user_id"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    employee_id: Mapped[str] = _id()
    #: 发起人，对话只有他看得见
    user_id: Mapped[str] = _id()
    title: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    project_id: Mapped[str | None] = _id(nullable=True)
    session_id: Mapped[str | None] = mapped_column(String(256), nullable=True)
    generation: Mapped[str] = mapped_column(String(64), nullable=False, default=lambda: uuid.uuid4().hex, server_default=text("''"))
    revision: Mapped[int] = mapped_column(Integer, nullable=False, default=1, server_default=text("1"))
    high_watermark: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0, server_default=text("0"))
    raw_migrated: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, server_default=text("0"))
    chat_temp_dir: Mapped[str | None] = mapped_column(String(1024), nullable=True)
    resume_anchor_json: Mapped[Any] = mapped_column(JSON, nullable=True)
    work_dir: Mapped[str | None] = mapped_column(String(1024), nullable=True)
    #: active / archived
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="active")
    pinned_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    last_read_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamChatEventBatch(ControlBase):
    """不可变对象批次；数据库只保留游标与可见产出索引。"""
    __tablename__ = "team_chat_event_batches"
    __table_args__ = (Index("idx_team_chat_batches_run", "run_id", "last_run_seq"), {**_TABLE_ARGS})
    chat_id: Mapped[str] = _id(primary=True)
    first_seq: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    last_seq: Mapped[int] = mapped_column(BigInteger, nullable=False)
    run_id: Mapped[str] = _id()
    first_run_seq: Mapped[int] = mapped_column(Integer, nullable=False)
    last_run_seq: Mapped[int] = mapped_column(Integer, nullable=False)
    object_key: Mapped[str] = mapped_column(String(512), nullable=False)
    visible_output: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    #: 后台已把这一轮结束后的批次合并过（见 chat_native.compact_chat）；存量为 0，由后台任务逐个合并
    compacted: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("0"), default=False)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamChatEventTrash(ControlBase):
    """合并掉的旧批次对象：留一段宽限期再删，合并那一刻正在读旧批次的请求照样读得到。"""
    __tablename__ = "team_chat_event_trash"
    __table_args__ = (Index("idx_team_chat_event_trash_due", "delete_after"), {**_TABLE_ARGS})
    id: Mapped[str] = _id(primary=True)
    object_key: Mapped[str] = mapped_column(String(512), nullable=False)
    delete_after: Mapped[str] = mapped_column(TS, nullable=False)


class TeamChatInteraction(ControlBase):
    __tablename__ = "team_chat_interactions"
    __table_args__ = (UniqueConstraint("run_id", "request_key", name="uq_team_chat_interaction_request"), {**_TABLE_ARGS})
    id: Mapped[str] = _id(primary=True)
    chat_id: Mapped[str] = _id()
    run_id: Mapped[str] = _id()
    generation: Mapped[str] = mapped_column(String(64), nullable=False)
    request_key: Mapped[str] = mapped_column(String(512), nullable=False)
    request_id_json: Mapped[Any] = mapped_column(JSON, nullable=False)
    kind: Mapped[str] = mapped_column(String(64), nullable=False)
    request_json: Mapped[Any] = mapped_column(JSON, nullable=False)
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="pending")
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamChatCommand(ControlBase):
    __tablename__ = "team_chat_commands"
    __table_args__ = (UniqueConstraint("chat_id", "request_id", name="uq_team_chat_command_request"),
                      Index("idx_team_chat_commands_node", "node_id", "status"), {**_TABLE_ARGS})
    id: Mapped[str] = _id(primary=True)
    chat_id: Mapped[str] = _id()
    run_id: Mapped[str] = _id()
    node_id: Mapped[str] = _id()
    request_id: Mapped[str] = mapped_column(String(256), nullable=False)
    generation: Mapped[str] = mapped_column(String(64), nullable=False)
    revision: Mapped[int] = mapped_column(Integer, nullable=False)
    type: Mapped[str] = mapped_column(String(32), nullable=False)
    body_json: Mapped[Any] = mapped_column(JSON, nullable=False)
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="pending")
    result_json: Mapped[Any] = mapped_column(JSON, nullable=True)
    error: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    completed_at: Mapped[str | None] = mapped_column(TS, nullable=True)


class TeamChatMessage(ControlBase):
    __tablename__ = "team_chat_messages"
    __table_args__ = (Index("idx_team_chat_messages_chat", "chat_id", "created_at"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    chat_id: Mapped[str] = _id()
    #: user / assistant
    role: Mapped[str] = mapped_column(String(16), nullable=False)
    content: Mapped[str] = mapped_column(Text, nullable=False)
    run_id: Mapped[str | None] = _id(nullable=True)
    failure_reason: Mapped[str | None] = mapped_column(String(64), nullable=True)
    #: 用户在对话里忽略了这条失败回复的时间：列表红点与失败卡片都不再显示，消息本身保留
    failure_dismissed_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    elapsed_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    #: 回复下面的追问建议 ``[{label, prompt, primary}]``（照 Multica chat_message.quick_actions）；没有为空
    quick_actions_json: Mapped[Any] = mapped_column(JSON, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamChatWakeup(ControlBase):
    __tablename__ = "team_chat_wakeups"
    __table_args__ = (
        Index("idx_team_chat_wakeups_due", "status", "next_eval_at"),
        Index("idx_team_chat_wakeups_chat", "chat_id", "status"),
        Index("idx_team_chat_wakeups_requester", "space_id", "requester_id", "status"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    chat_id: Mapped[str] = _id()
    requester_id: Mapped[str] = _id()
    employee_id: Mapped[str] = _id()
    source_run_id: Mapped[str] = _id()
    source_message_id: Mapped[str | None] = _id(nullable=True)
    last_run_id: Mapped[str | None] = _id(nullable=True)
    generation: Mapped[str] = mapped_column(String(64), nullable=False)
    kind: Mapped[str] = mapped_column(String(16), nullable=False)
    status: Mapped[str] = mapped_column(String(16), nullable=False)
    title: Mapped[str] = mapped_column(String(120), nullable=False)
    instruction: Mapped[str] = mapped_column(Text, nullable=False)
    condition_json: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    expires_at: Mapped[str] = mapped_column(TS, nullable=False)
    next_eval_at: Mapped[str] = mapped_column(TS, nullable=False)
    interval_seconds: Mapped[int | None] = mapped_column(Integer, nullable=True)
    check_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default=text("0"))
    end_reason: Mapped[str | None] = mapped_column(String(48), nullable=True)
    last_note: Mapped[str | None] = mapped_column(String(500), nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamChatGuidance(ControlBase):
    """Delivery of a member's message into the current chat run."""

    __tablename__ = "team_chat_guidance"
    __table_args__ = (
        Index("idx_team_chat_guidance_run", "run_id", "status"),
        Index("idx_team_chat_guidance_due", "status", "updated_at"),
        Index("idx_team_chat_guidance_chat", "chat_id", "status"),
        {**_TABLE_ARGS},
    )

    message_id: Mapped[str] = _id(primary=True)
    chat_id: Mapped[str] = _id()
    run_id: Mapped[str] = _id()
    author_id: Mapped[str] = _id()
    status: Mapped[str] = mapped_column(String(16), nullable=False)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamChatDraftRestore(ControlBase):
    """被取消的那轮还没产出内容时，退回输入框的那条输入（照 Multica 的 chat draft restore）：
    桌面应用到输入框后删除；离线 / 切走对话时先留在这，下次打开对话再还。"""

    __tablename__ = "team_chat_draft_restores"
    __table_args__ = (Index("idx_team_chat_draft_restores_chat", "chat_id", "created_at"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    chat_id: Mapped[str] = _id()
    run_id: Mapped[str] = _id()
    content: Mapped[str] = mapped_column(Text, nullable=False)
    #: 这条消息原来的附件 ``[{blob_id, filename, content_type, size_bytes}]``，退回时和正文一起放回输入框
    attachments_json: Mapped[Any] = mapped_column(JSON, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamChatSubmission(ControlBase):
    """对话发送回执。消息退回草稿或被回退后仍识别原请求，直到对话被删除。"""

    __tablename__ = "team_chat_submissions"
    __table_args__ = {**_TABLE_ARGS}

    chat_id: Mapped[str] = _id(primary=True)
    request_id: Mapped[str] = _id(primary=True)
    request_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    message_id: Mapped[str] = _id()
    run_id: Mapped[str] = _id()
    queued: Mapped[bool] = mapped_column(Boolean, nullable=False)
    #: 首发的消息和实际附件。升级时用仍可恢复的消息补写，并保留旧哈希的标识。
    message_json: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)


class TeamChatPinnedEmployee(ControlBase):
    """对话页顶部的「常用员工」（照 Multica chat_pinned_agent）：每人每个团队空间一组，最多 5 个，点一下开新对话。"""

    __tablename__ = "team_chat_pinned_employees"
    __table_args__ = {**_TABLE_ARGS}

    space_id: Mapped[str] = _id(primary=True)
    user_id: Mapped[str] = _id(primary=True)
    employee_id: Mapped[str] = _id(primary=True)
    position: Mapped[float] = mapped_column(Double, nullable=False, server_default=text("0"))
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


# ---------------------------------------------------------------------------
# 18. 自动化
# ---------------------------------------------------------------------------


class TeamAutopilot(ControlBase):
    __tablename__ = "team_autopilots"
    __table_args__ = (Index("idx_team_autopilots_space", "space_id"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    title: Mapped[str] = mapped_column(String(256), nullable=False)
    #: Runbook
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    #: employee / squad
    assignee_type: Mapped[str] = mapped_column(String(16), nullable=False, default="employee")
    assignee_id: Mapped[str] = _id()
    #: active / paused / archived
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="active")
    #: create_issue / run_only
    execution_mode: Mapped[str] = mapped_column(String(16), nullable=False, default="create_issue")
    issue_title_template: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    project_id: Mapped[str | None] = _id(nullable=True)
    pause_reason: Mapped[str | None] = mapped_column(String(64), nullable=True)
    subscriber_ids_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=list)
    collaborator_ids_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=list)
    created_by: Mapped[str] = _id()
    last_run_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamAutopilotTrigger(ControlBase):
    __tablename__ = "team_autopilot_triggers"
    __table_args__ = (
        Index("idx_team_autopilot_triggers_ap", "autopilot_id"),
        Index("idx_team_autopilot_triggers_token", "webhook_token_hash"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = _id(primary=True)
    autopilot_id: Mapped[str] = _id()
    #: schedule / webhook
    kind: Mapped[str] = mapped_column(String(16), nullable=False)
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("1"))
    label: Mapped[str] = mapped_column(String(128), nullable=False, default="")
    cron_expression: Mapped[str] = mapped_column(String(128), nullable=False, default="")
    timezone: Mapped[str] = mapped_column(String(64), nullable=False, default="Asia/Shanghai")
    next_run_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    last_planned_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    #: webhook token 只存哈希；明文只在创建 / 轮换时返回一次
    webhook_token_hash: Mapped[str | None] = mapped_column(String(64), nullable=True)
    webhook_token_hint: Mapped[str] = mapped_column(String(16), nullable=False, default="")
    signing_secret: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    #: [{"event": "...", "actions": [...]}]
    event_filters_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=list)
    #: 以谁的身份触发（Access 校验用）
    created_by: Mapped[str] = _id()
    last_fired_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamAutopilotRun(ControlBase):
    __tablename__ = "team_autopilot_runs"
    __table_args__ = (Index("idx_team_autopilot_runs_ap", "autopilot_id", "created_at"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    autopilot_id: Mapped[str] = _id()
    #: 运行创建时的项目范围。旧行没有可靠来源，保留 NULL。
    project_scope_json: Mapped[Any] = mapped_column(JSON, nullable=True)
    trigger_id: Mapped[str | None] = _id(nullable=True)
    #: schedule / manual / webhook
    source: Mapped[str] = mapped_column(String(16), nullable=False)
    #: issue_created / running / completed / failed / skipped
    status: Mapped[str] = mapped_column(String(16), nullable=False)
    issue_id: Mapped[str | None] = _id(nullable=True)
    run_id: Mapped[str | None] = _id(nullable=True)
    planned_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    dedupe_key: Mapped[str | None] = mapped_column(String(256), nullable=True)
    event: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    trigger_payload_json: Mapped[Any] = mapped_column(JSON, nullable=True)
    failure_reason: Mapped[str | None] = mapped_column(String(256), nullable=True)
    #: 重放出来的投递指向原投递（Multica webhook_delivery.replayed_from_delivery_id）
    replayed_from_id: Mapped[str | None] = _id(nullable=True)
    #: 以下是 Webhook 投递详情（照 Multica webhook_delivery），只有 source='webhook' 的行有：
    #: 签名结果 not_required / valid / invalid / missing（重放的记 not_required）
    signature_status: Mapped[str | None] = mapped_column(String(16), nullable=True)
    #: 挑出来的几个请求头；签名头只记有没有、不记值（Multica selectedHeadersJSON）
    selected_headers_json: Mapped[Any] = mapped_column(JSON, nullable=True)
    #: 原始请求体（上限 256 KiB）
    raw_body: Mapped[str | None] = mapped_column(_LONG_TEXT, nullable=True)
    #: 回给发送方的响应码和响应体；重放的没有
    response_status: Mapped[int | None] = mapped_column(Integer, nullable=True)
    response_body: Mapped[str | None] = mapped_column(Text, nullable=True)
    #: 收到几次：同一去重键再来一次 +1，同时刷新最近一次收到的时间
    attempt_count: Mapped[int | None] = mapped_column(Integer, nullable=True)
    last_received_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    triggered_at: Mapped[str] = mapped_column(TS, nullable=False)
    completed_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


# ---------------------------------------------------------------------------
# 19. 事件唤醒
# ---------------------------------------------------------------------------


class TeamWakeup(ControlBase):
    __tablename__ = "team_wakeups"
    __table_args__ = (
        Index("idx_team_wakeups_issue", "issue_id"),
        Index("idx_team_wakeups_space", "space_id"),
        Index("idx_team_wakeups_due", "enabled", "next_fire_at"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    issue_id: Mapped[str] = _id()
    #: 目标数字员工（系统规则 child_done 为空，触发时按父任务负责人定）
    employee_id: Mapped[str | None] = _id(nullable=True)
    #: 登记的人（系统规则为空）
    created_by: Mapped[str | None] = _id(nullable=True)
    source_run_id: Mapped[str | None] = _id(nullable=True)
    parent_comment_id: Mapped[str | None] = _id(nullable=True)
    instruction: Mapped[str] = mapped_column(Text, nullable=False)
    #: event / at / every / cron
    kind: Mapped[str] = mapped_column(String(16), nullable=False)
    #: once / continuous
    mode: Mapped[str] = mapped_column(String(16), nullable=False)
    event_types_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=list)
    filter_actor_type: Mapped[str | None] = mapped_column(String(16), nullable=True)
    filter_actor_id: Mapped[str | None] = _id(nullable=True)
    filter_employee_id: Mapped[str | None] = _id(nullable=True)
    filter_run_id: Mapped[str | None] = _id(nullable=True)
    interval_seconds: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    cron_expression: Mapped[str | None] = mapped_column(String(128), nullable=True)
    timezone: Mapped[str] = mapped_column(String(64), nullable=False, default="UTC")
    next_fire_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    #: 条件：{type: issue_field|children_done|pull_request|other_issue, ...}
    condition_json: Mapped[Any] = mapped_column(JSON, nullable=True)
    condition_state: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("1"))
    disabled_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    expires_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    expiry_seconds: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    #: wake / end
    on_timeout: Mapped[str | None] = mapped_column(String(8), nullable=True)
    timed_out_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    #: child_done
    system_rule: Mapped[str | None] = mapped_column(String(32), nullable=True)
    max_fires: Mapped[int | None] = mapped_column(Integer, nullable=True)
    fire_count: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    #: max_fires / loop / rate
    paused_reason: Mapped[str | None] = mapped_column(String(16), nullable=True)
    revision: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text("1"))
    last_run_id: Mapped[str | None] = _id(nullable=True)
    last_error: Mapped[str | None] = mapped_column(Text, nullable=True)
    last_checkin_note: Mapped[str | None] = mapped_column(String(512), nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamWakeupReceipt(ControlBase):
    __tablename__ = "team_wakeup_receipts"
    __table_args__ = (Index("idx_team_wakeup_receipts_pending", "wakeup_id", "processed_at"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    wakeup_id: Mapped[str] = _id()
    revision: Mapped[int] = mapped_column(BigInteger, nullable=False)
    event_type: Mapped[str] = mapped_column(String(64), nullable=False)
    coalesced_count: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("1"))
    payload_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    run_id: Mapped[str | None] = _id(nullable=True)
    processed_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


# ---------------------------------------------------------------------------
# 20. 收件箱与通知偏好
# ---------------------------------------------------------------------------


class TeamInboxItem(ControlBase):
    __tablename__ = "team_inbox"
    __table_args__ = (Index("idx_team_inbox_recipient", "recipient_id", "archived", "created_at"),
                      # 未读汇总找「同组更新的一条」、按任务归档 / 删除通知
                      Index("idx_team_inbox_group", "recipient_id", "space_id", "issue_id", "created_at"),
                      Index("idx_team_inbox_issue", "issue_id"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    recipient_id: Mapped[str] = _id()
    type: Mapped[str] = mapped_column(String(32), nullable=False)
    #: action_required / attention / info
    severity: Mapped[str] = mapped_column(String(16), nullable=False, default="info")
    issue_id: Mapped[str | None] = _id(nullable=True)
    title: Mapped[str] = mapped_column(String(512), nullable=False)
    body: Mapped[str] = mapped_column(Text, nullable=False, default="")
    actor_type: Mapped[str | None] = mapped_column(String(16), nullable=True)
    actor_id: Mapped[str | None] = _id(nullable=True)
    details_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    read: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("0"))
    archived: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("0"))
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamInboxSnooze(ControlBase):
    __tablename__ = "team_inbox_snoozes"
    __table_args__ = (Index("idx_team_inbox_snoozes_until", "until"), {**_TABLE_ARGS})

    issue_id: Mapped[str] = _id(primary=True)
    recipient_id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    until: Mapped[str] = mapped_column(TS, nullable=False)
    snoozed_at: Mapped[str | None] = mapped_column(TS, nullable=True)


class TeamProjectSubscriber(ControlBase):
    __tablename__ = "team_project_subscribers"
    __table_args__ = (Index("idx_team_project_subscribers_member", "space_id", "user_id"), {**_TABLE_ARGS})

    project_id: Mapped[str] = _id(primary=True)
    user_id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamNotificationPreference(ControlBase):
    __tablename__ = "team_notification_prefs"
    __table_args__ = {**_TABLE_ARGS}

    space_id: Mapped[str] = _id(primary=True)
    user_id: Mapped[str] = _id(primary=True)
    #: 通知组与角落提醒偏好，各项为 all / muted（分组见 inbox.PREF_KEYS）
    prefs_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamUserProfile(ControlBase):
    """个人资料（照 Multica user.profile_description / timezone / onboarded_at）：按人存，所有团队空间共用。"""

    __tablename__ = "team_user_profiles"
    __table_args__ = {**_TABLE_ARGS}

    user_id: Mapped[str] = _id(primary=True)
    #: 「关于你」，每次为他工作的数字员工运行时带上（prompts ``## Requesting User``）
    profile_description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    #: IANA 时区；空 = 跟随系统
    timezone: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    #: 第一次走完（或跳过、取消）新建团队空间流程、或建团队空间的时间（照 Multica user.onboarded_at）；空 = 还没走过
    onboarded_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    #: Solo 会话里的 AI 可以以本人身份操作团队空间（默认开）；关了就不签 Solo 令牌
    solo_team_tools: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True, server_default=text("1"))
    solo_quota_auto_resume: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True, server_default=text("1"))
    team_quota_auto_retry: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True, server_default=text("1"))
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


# ---------------------------------------------------------------------------
# 22. Git 代码托管（GitLab）
# ---------------------------------------------------------------------------


class TeamVcsConnection(ControlBase):
    __tablename__ = "team_vcs_connections"
    __table_args__ = (Index("idx_team_vcs_connections_space", "space_id"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    #: gitlab
    provider: Mapped[str] = mapped_column(String(16), nullable=False, default="gitlab")
    instance_url: Mapped[str] = mapped_column(String(1024), nullable=False)
    account_login: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    access_token: Mapped[str] = mapped_column(Text, nullable=False, default="")
    webhook_secret_hash: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    #: 「在 GitLab 上新建」的仓库建在哪个组（GitLab 的 full_path）；空 = 这个连接不用来建仓库
    repo_namespace: Mapped[str] = mapped_column(String(512), nullable=False, default="")
    connected_by: Mapped[str] = _id()
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamPullRequest(ControlBase):
    __tablename__ = "team_pull_requests"
    __table_args__ = (
        UniqueConstraint("connection_id", "repo", "number", name="uq_team_pull_requests"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    connection_id: Mapped[str] = _id()
    #: path_with_namespace
    repo: Mapped[str] = mapped_column(String(512), nullable=False)
    number: Mapped[int] = mapped_column(Integer, nullable=False)
    title: Mapped[str] = mapped_column(String(1024), nullable=False, default="")
    body: Mapped[str] = mapped_column(Text, nullable=False, default="")
    #: open / draft / merged / closed
    state: Mapped[str] = mapped_column(String(16), nullable=False, default="open")
    html_url: Mapped[str] = mapped_column(String(2048), nullable=False, default="")
    branch: Mapped[str] = mapped_column(String(512), nullable=False, default="")
    head_sha: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    author_login: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    #: passed / failed / pending / ''
    ci_state: Mapped[str] = mapped_column(String(16), nullable=False, default="")
    ci_url: Mapped[str] = mapped_column(String(2048), nullable=False, default="")
    #: ci_state 属于哪个 commit（只在等于 head_sha 时展示）与流水线时间（乱序保护）
    ci_sha: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    ci_updated_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    #: 合并冲突结论（GitLab MR 详情的 has_conflicts，定时 / webhook 后去查）：查的是 conflict_sha 这个提交，
    #: 只在它等于 head_sha 时作数；conflict_checked_at 是上次去查的时间（不管有没有出结论）
    conflicted: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, server_default=text("0"))
    conflict_sha: Mapped[str | None] = mapped_column(String(64), nullable=True)
    conflict_checked_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    #: 同一次查询带回的 GitLab ``changes_count``（改动文件数，可能是 "1000+"）与 ``detailed_merge_status``
    #: （合并状态只和 conflict_sha 一起写，同样只在等于 head_sha 时作数）
    changes_count: Mapped[str] = mapped_column(String(16), nullable=False, default="", server_default=text("''"))
    diff_line_stats: Mapped[Any | None] = mapped_column(JSON, nullable=True)
    merge_status: Mapped[str] = mapped_column(String(32), nullable=False, default="", server_default=text("''"))
    merged_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    pr_updated_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamIssuePullRequest(ControlBase):
    __tablename__ = "team_issue_pull_requests"
    __table_args__ = (Index("idx_team_issue_prs_pr", "pull_request_id"), {**_TABLE_ARGS})

    issue_id: Mapped[str] = _id(primary=True)
    pull_request_id: Mapped[str] = _id(primary=True)
    #: system（自动关联）/ member（手动）
    linked_by_type: Mapped[str] = mapped_column(String(16), nullable=False, default="system")
    linked_by_id: Mapped[str] = mapped_column(ID, nullable=False, default="")
    close_intent: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("0"))
    #: 移除关联后不再自动关联
    excluded: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("0"))
    linked_at: Mapped[str] = mapped_column(TS, nullable=False)


# ---------------------------------------------------------------------------
# 26. 数字员工配置改动记录（ADR-0026，Paperclip agent_config_revisions）
# ---------------------------------------------------------------------------


class TeamEmployeeRevision(ControlBase):
    __tablename__ = "team_employee_revisions"
    __table_args__ = (Index("idx_team_employee_revisions_emp", "employee_id", "created_at"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    employee_id: Mapped[str] = _id()
    #: member / employee（数字员工经 employee_update 改的）/ system
    actor_type: Mapped[str] = mapped_column(String(16), nullable=False)
    actor_id: Mapped[str] = mapped_column(ID, nullable=False, default="")
    #: actor 是数字员工时它当时那次运行
    run_id: Mapped[str | None] = _id(nullable=True)
    #: update（改配置）/ env_read（读环境变量的值）
    action: Mapped[str] = mapped_column(String(32), nullable=False, default="update")
    #: instructions / model / effort / max_concurrent / access / access_members / skills / mcp_config /
    #: owner / custom_env（env_read 时为 custom_env）……
    field: Mapped[str] = mapped_column(String(64), nullable=False)
    #: 旧值、新值；环境变量与 MCP 只记脱敏后的形态（键名 + 值是否变了），不记明文
    old_json: Mapped[Any] = mapped_column(JSON, nullable=True)
    new_json: Mapped[Any] = mapped_column(JSON, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


# ---------------------------------------------------------------------------
# 29. Skill 版本史（ADR-0026，Paperclip company_skill_versions）
# ---------------------------------------------------------------------------


class TeamSkillVersion(ControlBase):
    """每次保存一份完整快照；恢复 = 把某个旧版本的内容存成新版本。"""

    __tablename__ = "team_skill_versions"
    __table_args__ = (UniqueConstraint("skill_id", "version", name="uq_team_skill_versions"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    skill_id: Mapped[str] = _id()
    space_id: Mapped[str] = _id()
    version: Mapped[int] = mapped_column(Integer, nullable=False)
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    content: Mapped[str] = mapped_column(_LONG_TEXT, nullable=False, default="")
    #: [{"path", "content"}]
    files_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=list)
    config_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    #: member / employee / system
    created_by_type: Mapped[str] = mapped_column(String(16), nullable=False)
    created_by_id: Mapped[str] = mapped_column(ID, nullable=False, default="")
    run_id: Mapped[str | None] = _id(nullable=True)
    #: 由「恢复」产生时，恢复的是哪个版本
    restored_from_version: Mapped[int | None] = mapped_column(Integer, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


# ---------------------------------------------------------------------------
# 31. 团队模板（ADR-0026，参照 Paperclip Ready-Made Teams）
# ---------------------------------------------------------------------------


class TeamTemplate(ControlBase):
    """全公司模板库。``content_json`` 是发布时的快照，凭据、SSH 主机、项目资源、记忆一律不进。"""

    __tablename__ = "team_templates"
    __table_args__ = (Index("idx_team_templates_status", "status", "updated_at"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    source_space_id: Mapped[str] = _id()
    published_by: Mapped[str] = _id()
    #: published / withdrawn
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="published")
    #: 发布时勾选的模板项和项之间的引用，按种类分组。
    content_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    #: {"employees": n, ...} 列表卡片用
    summary_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    install_count: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    #: 每次「发布新版本」加 1
    version: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("1"))
    #: 发布时在来源团队空间里选的对象 {"employee_ids": [...], ...}，发布新版本时预先勾上；存量模板为空
    source_ids_json: Mapped[Any] = mapped_column(JSON, nullable=True)
    withdrawn_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    withdrawn_by: Mapped[str | None] = _id(nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamTemplateInstall(ControlBase):
    __tablename__ = "team_template_installs"
    __table_args__ = (Index("idx_team_template_installs_tpl", "template_id"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    template_id: Mapped[str] = _id()
    space_id: Mapped[str] = _id()
    installed_by: Mapped[str] = _id()
    #: 装的是模板的第几版
    template_version: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("1"))
    #: {"employees": {模板内 key: 新 id}, "skills": {...}, "workflows": {...}}：只有这次新建的，「用已有的」不在里面
    created_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    #: installed / undone
    status: Mapped[str] = mapped_column(String(16), nullable=False, server_default=text("'installed'"))
    undone_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    undone_by: Mapped[str | None] = _id(nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


# ---------------------------------------------------------------------------
# 32. 目标（ADR-0026，CONTEXT「目标」）
# ---------------------------------------------------------------------------


class TeamGoal(ControlBase):
    """running → achieved 只由评估判（ADR-0042），人可以重开回 running；running 时人可以暂停、取消。五段（最终目标、改动范围、约束、达成条件、停止条件）只给 AI 读，
    达成由独立评估判（ADR-0036）。

    平台驱动的闭环（goal_engine.py）：一轮 = 负责人一次运行 + 等它派出的运行跑完 + 它交了就开评估。"""

    __tablename__ = "team_goals"
    __table_args__ = (
        Index("idx_team_goals_space", "space_id", "status"),
        Index("idx_team_goals_loop", "status", "next_iteration_at"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    title: Mapped[str] = mapped_column(String(512), nullable=False)
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    #: 改动范围：能改哪些文件 / 模块
    scope: Mapped[str] = mapped_column(Text, nullable=False, default="")
    #: 约束：不许做的事
    constraints: Mapped[str] = mapped_column(Text, nullable=False, default="")
    #: 达成条件：评估逐条核对（必填；迁移来的空行在暂停里等人补）
    done_when: Mapped[str] = mapped_column(Text, nullable=False, default="")
    #: 停止条件：碰到就停下来找人
    stop_if: Mapped[str] = mapped_column(Text, nullable=False, default="")
    #: running / achieved / cancelled
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="running")
    #: employee / squad
    owner_type: Mapped[str] = mapped_column(String(16), nullable=False)
    owner_id: Mapped[str] = _id()
    #: 提出人（真人，users.id）
    proposer_id: Mapped[str] = _id()
    #: 谁建的这一行（人建、模板安装都是 member）
    created_by_type: Mapped[str] = mapped_column(String(16), nullable=False, default="member")
    created_by_id: Mapped[str] = _id()
    due_date: Mapped[str | None] = mapped_column(String(10), nullable=True)
    #: 换路阶梯每级几轮：连续这么多轮无进展就升一级
    stall_threshold: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("3"))
    # ---- 闭环状态 ----
    #: 换路阶梯 0 正常 / 1 清空重来（不接旧会话）/ 2 收窄找人
    ladder_level: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    #: 当前这一级里连续无进展的轮数
    no_progress: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    #: 历次评估里最多满足了几条达成条件
    best_passed: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    #: 连续几次评估没通过（到 3 暂停）；通过或人介入清零
    evaluation_streak: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    #: 下一轮最早什么时候开；NULL = 立即
    next_iteration_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    #: 上一轮开始以来来过的事件原因（issue_done、comment、merged……），下一轮开头带上、立即开轮
    pending_reasons_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=list)
    #: 负责人交代「在等」：``{issues: [任务 id], until, reason, since, woke}``；等的任务变了 / 有人回话 / 交付 /
    #: 人留言 / 到点 → ``woke``，引擎下一次 tick 开轮并清空。NULL = 不在等
    wait_json: Mapped[Any] = mapped_column(JSON, nullable=True)
    last_digest_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    budget_warned_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    achieved_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    cancelled_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    cancelled_by: Mapped[str | None] = _id(nullable=True)
    revision: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text("1"))
    #: 平台强制：目标累计 token 上限；空 = 不限（ADR-0040）
    token_budget: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    #: 暂停原因：budget / deadline / question / escalated / stop_condition / evaluation_capped / done_when_missing /
    #: installed（模板装的，等人看过再恢复）/ manual（人手动暂停）
    paused_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    pause_reason: Mapped[str | None] = mapped_column(String(32), nullable=True)
    pause_detail_json: Mapped[Any] = mapped_column(JSON, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)




class TeamMergeRequest(ControlBase):
    """数字员工申请把任务分支合进主分支：平台在 GitLab 开 MR，目标下的先由独立评估审分支，通过了平台合并。"""

    __tablename__ = "team_merge_requests"
    __table_args__ = (
        Index("idx_team_merge_requests_goal", "goal_id"),
        Index("idx_team_merge_requests_issue", "issue_id"),
        {**_TABLE_ARGS},
    )

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    goal_id: Mapped[str | None] = _id(nullable=True)
    issue_id: Mapped[str | None] = _id(nullable=True)
    project_id: Mapped[str] = _id()
    employee_id: Mapped[str] = _id()
    run_id: Mapped[str | None] = _id(nullable=True)
    connection_id: Mapped[str] = _id()
    #: path_with_namespace
    repo: Mapped[str] = mapped_column(String(512), nullable=False)
    source_branch: Mapped[str] = mapped_column(String(256), nullable=False)
    target_branch: Mapped[str] = mapped_column(String(256), nullable=False)
    title: Mapped[str] = mapped_column(String(512), nullable=False, default="")
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    mr_iid: Mapped[int | None] = mapped_column(Integer, nullable=True)
    mr_url: Mapped[str] = mapped_column(String(2048), nullable=False, default="")
    #: verifying（评估在审）/ merging / merged / rejected / failed / open（不在目标下，交给 GitLab 上的人）
    state: Mapped[str] = mapped_column(String(16), nullable=False)
    #: 审这个分支的评估运行
    review_run_id: Mapped[str | None] = _id(nullable=True)
    #: 审查开始时源分支的 head：审查只看这个提交，合并时带给 GitLab 核对，审完后分支又推了新提交就合不进去、重审
    reviewed_sha: Mapped[str] = mapped_column(String(64), nullable=False, default="", server_default=text("''"))
    error: Mapped[str] = mapped_column(Text, nullable=False, default="")
    reason: Mapped[str] = mapped_column(Text, nullable=False, default="")
    decided_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamGoalIteration(ControlBase):
    """闭环的一轮：负责人一次运行 → 等目标下其它运行跑完 → 负责人交了就开评估 → 结算。"""

    __tablename__ = "team_goal_iterations"
    __table_args__ = (Index("idx_team_goal_iterations_goal", "goal_id", "seq"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    goal_id: Mapped[str] = _id()
    space_id: Mapped[str] = _id()
    seq: Mapped[int] = mapped_column(Integer, nullable=False)
    #: work（负责人推进）/ restart（阶梯第 1 级：新会话清空重来）/ escalate（阶梯第 2 级的收尾）
    role: Mapped[str] = mapped_column(String(16), nullable=False, default="work")
    run_id: Mapped[str | None] = _id(nullable=True)
    #: 开这一轮的原因（started / retry / 事件……）
    reasons_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=list)
    #: running（负责人运行在跑）/ work（等别的运行）/ evaluating（评估在跑）/ done / abandoned（运行没跑成，环境问题）
    phase: Mapped[str] = mapped_column(String(16), nullable=False, default="running")
    #: 负责人 goal_submit 交上来的完成审计；空 = 本轮没交
    submission: Mapped[str] = mapped_column(Text, nullable=False, default="")
    evaluation_run_id: Mapped[str | None] = _id(nullable=True)
    #: 评估结论 ``{verdict: met|not_met|stop, items: [{condition, met, evidence}], summary}``
    verdict_json: Mapped[Any] = mapped_column(JSON, nullable=True)
    #: 评估满足的条数 / 总条数
    passed: Mapped[int | None] = mapped_column(Integer, nullable=True)
    total: Mapped[int | None] = mapped_column(Integer, nullable=True)
    progress: Mapped[bool | None] = mapped_column(Boolean, nullable=True)
    ladder_level: Mapped[int] = mapped_column(Integer, nullable=False, server_default=text("0"))
    #: 本轮负责人没写账本、用最终输出补的
    ledger_missing: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("0"))
    #: 负责人这一轮收尾交代的下一步：``{action: continue|wait, issues, until, reason}``；NULL = 没交代（算接着干）
    next_json: Mapped[Any] = mapped_column(JSON, nullable=True)
    tokens: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default=text("0"))
    started_at: Mapped[str] = mapped_column(TS, nullable=False)
    finished_at: Mapped[str | None] = mapped_column(TS, nullable=True)




class TeamGoalLedgerEntry(ControlBase):
    """工作账本：跨轮记忆。milestone（计划树）/ attempt（试过什么）/ fact（事实与坑，也记员工自己拿的主意和理由）。"""

    __tablename__ = "team_goal_ledger"
    __table_args__ = (Index("idx_team_goal_ledger_goal", "goal_id", "kind", "created_at"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    goal_id: Mapped[str] = _id()
    space_id: Mapped[str] = _id()
    kind: Mapped[str] = mapped_column(String(16), nullable=False)
    title: Mapped[str] = mapped_column(String(512), nullable=False, default="")
    detail: Mapped[str] = mapped_column(Text, nullable=False, default="")
    #: milestone：todo / doing / done / dropped；attempt：worked / failed / partial / regressed
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="")
    #: milestone 的上级里程碑
    parent_id: Mapped[str | None] = _id(nullable=True)
    position: Mapped[float] = mapped_column(Double, nullable=False, server_default=text("0"))
    iteration_id: Mapped[str | None] = _id(nullable=True)
    author_type: Mapped[str] = mapped_column(String(16), nullable=False)
    author_id: Mapped[str] = mapped_column(ID, nullable=False, default="")
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamGoalUpdate(ControlBase):
    """目标时间线：人的留言（comment）、系统记录（system：确认判据、暂停、待验收、达成、合并……）。"""

    __tablename__ = "team_goal_updates"
    __table_args__ = (Index("idx_team_goal_updates_goal", "goal_id", "created_at"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    goal_id: Mapped[str] = _id()
    space_id: Mapped[str] = _id()
    #: comment / system
    kind: Mapped[str] = mapped_column(String(16), nullable=False)
    author_type: Mapped[str] = mapped_column(String(16), nullable=False)
    author_id: Mapped[str] = mapped_column(ID, nullable=False, default="")
    run_id: Mapped[str | None] = _id(nullable=True)
    content: Mapped[str] = mapped_column(Text, nullable=False, default="")
    #: system：submitted / evaluation_failed / achieved / reopened / cancelled / goal_changed / paused / resumed /
    #: question / escalated / ladder / merge_requested / merge_review_failed / merged / merge_failed
    event: Mapped[str] = mapped_column(String(32), nullable=False, default="")
    #: 系统记录的文案 key + 参数（界面按语言渲染）；content 照旧是英文原文，老记录由启动回填
    details_json: Mapped[Any] = mapped_column(JSON, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


# ---------------------------------------------------------------------------
# 24. 聊天工具渠道（照 Multica channel_*；ADR-0043）
# ---------------------------------------------------------------------------


class TeamChannelInstallation(ControlBase):
    """一个数字员工连上的一个聊天工具机器人（Multica channel_installation）。断开只改 status，行留着审计。"""

    __tablename__ = "team_channel_installations"
    __table_args__ = (Index("idx_team_channel_inst_employee", "employee_id", "channel_type"),
                      Index("idx_team_channel_inst_app", "channel_type", "app_id"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    space_id: Mapped[str] = _id()
    employee_id: Mapped[str] = _id()
    #: dingtalk / weaver / test
    channel_type: Mapped[str] = mapped_column(String(16), nullable=False)
    #: 平台上认这个机器人的键（钉钉 AppKey；泛微是回调密钥的 sha256），同类型启用中的不能重复
    app_id: Mapped[str] = mapped_column(String(128), nullable=False)
    #: 不保密的配置（如钉钉 AppKey）
    config_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    #: 保密的配置（钉钉 AppSecret、泛微机器人 Token / 回调密钥）：照 GitLab 令牌的口径存库，接口不回原文
    secrets_json: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    #: 机器人在平台上的名字（钉钉从群里的机器人列表查到，泛微从回调里记下）
    bot_name: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    #: 查不到机器人名字的原因（钉钉缺 qyapi_chat_manage 权限时是 missing_qyapi_chat_manage），界面据此提示怎么开
    bot_identity_issue: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    installer_id: Mapped[str] = _id()
    #: active / revoked
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="active")
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)
    revoked_at: Mapped[str | None] = mapped_column(TS, nullable=True)


class TeamChannelUserBinding(ControlBase):
    """平台账号 → Kwork 账号（Multica channel_user_binding）。平台用户 id 只在同一个机器人里稳定。"""

    __tablename__ = "team_channel_user_bindings"
    __table_args__ = {**_TABLE_ARGS}

    installation_id: Mapped[str] = _id(primary=True)
    external_user_id: Mapped[str] = mapped_column(String(128), primary_key=True)
    space_id: Mapped[str] = _id()
    user_id: Mapped[str] = _id()
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamChannelBindingToken(ControlBase):
    """绑定链接里的一次性 token（只存哈希；Multica channel_binding_token）。"""

    __tablename__ = "team_channel_binding_tokens"
    __table_args__ = {**_TABLE_ARGS}

    token_hash: Mapped[str] = mapped_column(String(64), primary_key=True)
    installation_id: Mapped[str] = _id()
    external_user_id: Mapped[str] = mapped_column(String(128), nullable=False)
    space_id: Mapped[str] = _id()
    expires_at: Mapped[str] = mapped_column(TS, nullable=False)
    used_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamChannelChatBinding(ControlBase):
    """平台上的一个会话（单聊 / 群 / 话题）→ 当前接着的 Team 对话（Multica channel_chat_session_binding）。"""

    __tablename__ = "team_channel_chat_bindings"
    __table_args__ = (UniqueConstraint("installation_id", "external_chat_id", "thread_id",
                                       name="uq_team_channel_chat_binding"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    installation_id: Mapped[str] = _id()
    space_id: Mapped[str] = _id()
    external_chat_id: Mapped[str] = mapped_column(String(128), nullable=False)
    thread_id: Mapped[str] = mapped_column(String(128), nullable=False, default="")
    #: p2p / group
    chat_type: Mapped[str] = mapped_column(String(8), nullable=False)
    chat_id: Mapped[str] = _id()
    #: 发过不带正文的 /clear：下一条消息从新会话开始
    pending_fresh: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, server_default=text("0"))
    #: 现在这段上下文从哪开始（上一次 /new、/clear 的时间和那条平台消息的 id）：数字员工翻聊天记录只看这之后的
    #: （Multica channel context revision）。没 /new、/clear 过为空
    context_since: Mapped[str | None] = mapped_column(TS, nullable=True)
    context_start_message_id: Mapped[str] = mapped_column(String(128), nullable=False, default="")
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamChannelInboundDedup(ControlBase):
    """入站消息两段式去重（Multica channel_inbound_message_dedup）：先占位（claimed），处理落库时标 done。"""

    __tablename__ = "team_channel_inbound_dedup"
    __table_args__ = {**_TABLE_ARGS}

    installation_id: Mapped[str] = _id(primary=True)
    message_id: Mapped[str] = mapped_column(String(128), primary_key=True)
    space_id: Mapped[str] = _id()
    #: claimed / done
    status: Mapped[str] = mapped_column(String(16), nullable=False)
    claim_token: Mapped[str] = mapped_column(String(64), nullable=False)
    claimed_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamChannelInboundAudit(ControlBase):
    """没处理的入站消息为什么被丢（Multica channel_inbound_audit）。"""

    __tablename__ = "team_channel_inbound_audit"
    __table_args__ = (Index("idx_team_channel_audit_inst", "installation_id", "created_at"), {**_TABLE_ARGS})

    id: Mapped[str] = _id(primary=True)
    installation_id: Mapped[str] = _id()
    space_id: Mapped[str] = _id()
    message_id: Mapped[str] = mapped_column(String(128), nullable=False, default="")
    external_user_id: Mapped[str] = mapped_column(String(128), nullable=False, default="")
    reason: Mapped[str] = mapped_column(String(32), nullable=False)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamChannelGroupPresence(ControlBase):
    """钉钉机器人所在、有成员 @ 过它的群（Multica dingtalk_group_presence）。只是给界面看的元数据，不参与路由；
    「忘记」就删掉这行，下次再被 @ 又会出现。"""

    __tablename__ = "team_channel_group_presence"
    __table_args__ = (Index("idx_team_channel_group_activity", "installation_id", "last_active_at"), {**_TABLE_ARGS})

    installation_id: Mapped[str] = _id(primary=True)
    conversation_id: Mapped[str] = mapped_column(String(128), primary_key=True)
    space_id: Mapped[str] = _id()
    title: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    #: 最近一条 @ 它的消息写进对话的时间；刚记下、还没写进过对话时为空
    last_active_at: Mapped[str | None] = mapped_column(TS, nullable=True)
    mention_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    updated_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamChannelIssueOrigin(ControlBase):
    """渠道里 ``/issue`` 建的任务来自哪个平台会话：适配器支持时，这个任务每跑完一次都把结果发回去
    （multica fork 泛微 issue_result.go，它记在 issue.origin_id 指向的会话绑定上）。"""

    __tablename__ = "team_channel_issue_origins"
    __table_args__ = {**_TABLE_ARGS}

    issue_id: Mapped[str] = _id(primary=True)
    installation_id: Mapped[str] = _id()
    space_id: Mapped[str] = _id()
    external_chat_id: Mapped[str] = mapped_column(String(128), nullable=False)
    thread_id: Mapped[str] = mapped_column(String(128), nullable=False, default="")
    #: p2p / group
    chat_type: Mapped[str] = mapped_column(String(16), nullable=False)
    #: 发 /issue 的人：群里 @ 他，发文件时以他的身份上传
    sender_id: Mapped[str] = mapped_column(String(128), nullable=False, default="")
    sender_name: Mapped[str] = mapped_column(String(128), nullable=False, default="")
    created_at: Mapped[str] = mapped_column(TS, nullable=False)


class TeamChannelRunDelivery(ControlBase):
    """这一轮对话运行的结果要发回哪个平台会话（Multica channel_reply_delivery）。"""

    __tablename__ = "team_channel_run_deliveries"
    __table_args__ = {**_TABLE_ARGS}

    run_id: Mapped[str] = _id(primary=True)
    installation_id: Mapped[str] = _id()
    space_id: Mapped[str] = _id()
    external_chat_id: Mapped[str] = mapped_column(String(128), nullable=False)
    thread_id: Mapped[str] = mapped_column(String(128), nullable=False, default="")
    #: 引用回复的平台消息 id
    reply_to: Mapped[str] = mapped_column(String(128), nullable=False, default="")
    #: p2p / group：单聊发给 sender_id，群里发进 external_chat_id 并 @ 提问的人
    chat_type: Mapped[str] = mapped_column(String(16), nullable=False, default="p2p")
    sender_id: Mapped[str] = mapped_column(String(128), nullable=False, default="")
    sender_name: Mapped[str] = mapped_column(String(128), nullable=False, default="")
    #: 提问原文的开头（钉钉群里回复时做引用块）
    quote: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    #: pending / sent / failed / skipped
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="pending")
    error: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[str] = mapped_column(TS, nullable=False)
    sent_at: Mapped[str | None] = mapped_column(TS, nullable=True)
