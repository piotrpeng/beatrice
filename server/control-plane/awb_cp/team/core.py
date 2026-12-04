"""Team 模式的公共地基：上下文、会话、鉴权、错误、事件发布、后台任务。

每个领域模块（spaces / employees / issues / runs ……）只依赖这里和 models，
通过 ``register(router, ctx)`` 挂路由、``ctx.jobs.add`` 挂后台任务、
``ctx.tools.register`` 挂数字员工可用的 MCP 工具。
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import math
import secrets
import threading
import time
import uuid
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Iterator

from fastapi import Header, Request
from sqlalchemy import Select, event, inspect, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from awb_common.json_response import JSONResponse
from awb_cp import models as cm
from awb_cp.team import models as tm

log = logging.getLogger("awb.cp.team")

ACTOR_MEMBER = "member"
ACTOR_EMPLOYEE = "employee"
ACTOR_SQUAD = "squad"
ACTOR_SYSTEM = "system"

ROLE_OWNER = "owner"
ROLE_ADMIN = "admin"
ROLE_MEMBER = "member"
ROLE_GUEST = "guest"
ROLES = (ROLE_OWNER, ROLE_ADMIN, ROLE_MEMBER)

USER_KIND_HUMAN = "human"
USER_KIND_AI = "ai"


# ---------------------------------------------------------------------------
# 时间、id
# ---------------------------------------------------------------------------


def unblock_issue_ids(value: dict[str, Any] | None) -> list[str]:
    if not value:
        return []
    # 单任务依赖已存在于旧数据库的 JSON 记录和历史快照。
    if value.get("issue_id"):
        return [value["issue_id"]]
    return value.get("issue_ids") or [issue["issue_id"] for issue in value.get("issues", [])]


def now_dt() -> datetime:
    return datetime.now(timezone.utc)


def iso(value: datetime | None = None) -> str:
    return (value or now_dt()).astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def parse_iso(value: str | None) -> datetime | None:
    if not value:
        return None
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def iso_after(seconds: float) -> str:
    return iso(now_dt() + timedelta(seconds=seconds))


def new_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex}"


def new_token(prefix: str) -> str:
    return f"{prefix}_{secrets.token_urlsafe(32)}"


def sha256_hex(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


# ---------------------------------------------------------------------------
# 错误：路由统一转成 {"error", "code"} + HTTP 状态
# ---------------------------------------------------------------------------


class TeamError(Exception):
    status = 400

    def __init__(self, message: str, code: str = "team_invalid", *, status: int | None = None, data: Any = None):
        super().__init__(message)
        self.message = message
        self.code = code
        if status is not None:
            self.status = status
        self.data = data


class TeamAuthError(TeamError):
    status = 401


class TeamForbidden(TeamError):
    status = 403


class TeamNotFound(TeamError):
    status = 404


class TeamConflict(TeamError):
    status = 409


#: 长文本（描述、提示词、聊天正文……）的统一上限，按字符计。存它们的列是 MySQL TEXT（65535 字节），
#: 每字最多 4 字节也装得下；请求体允许 8 MB，不设这个上限就会写库失败。
LONG_TEXT_MAX = 16000


def check_len(value: str, field: str, limit: int, code: str = "team_invalid") -> str:
    """超过 ``limit`` 个字符就报 400，不截断：存进去的必须是用户输入的原样。"""
    if len(value) > limit:
        raise TeamError(f"{field} must be {limit} characters or fewer", code)
    return value


def error_response(error: TeamError) -> JSONResponse:
    body: dict[str, Any] = {"error": error.message, "code": error.code}
    if error.data is not None:
        body["data"] = error.data
    return JSONResponse(status_code=error.status, content=body)


def ok(value: Any) -> dict[str, Any]:
    return {"result": value}


# ---------------------------------------------------------------------------
# 请求体取值：类型不对一律 400，不让 float() / int() / set() 抛成 500
# ---------------------------------------------------------------------------

#: MySQL INT 列的范围；排序位置、计数这类整数超出就拒
INT32_MAX = 2**31 - 1


def parse_position(value: Any, field: str = "position", code: str = "team_invalid") -> float:
    """排序位置：有限数字（数字或数字字符串）。nan / inf 写不进 MySQL，也一并拒。"""
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        raise TeamError(f"{field} must be a number", code)
    try:
        number = float(value)
    except OverflowError:
        raise TeamError(f"{field} must be a finite number", code) from None
    except ValueError:
        raise TeamError(f"{field} must be a number", code) from None
    if not math.isfinite(number):
        raise TeamError(f"{field} must be a finite number", code)
    return number


def parse_bool(value: Any, field: str, code: str = "team_invalid") -> bool:
    """只认 JSON 布尔；字符串 "false" 不能被当成 True。"""
    if not isinstance(value, bool):
        raise TeamError(f"{field} must be a boolean", code)
    return value


def parse_int(value: Any, field: str, *, lo: int, hi: int = INT32_MAX, code: str = "team_invalid") -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not lo <= value <= hi:
        raise TeamError(f"{field} must be an integer between {lo} and {hi}", code)
    return value


def str_id(value: Any, field: str, code: str = "team_invalid") -> str | None:
    """可选的 id 参数：空当没给；不是字符串（list / dict 会让 session.get 抛 500）就拒。"""
    if value in (None, ""):
        return None
    if not isinstance(value, str):
        raise TeamError(f"{field} must be a string", code)
    return value


def check_revision(expected: Any, actual: int, message: str, code: str, data: Callable[[], Any]) -> None:
    """乐观锁：调用方要先对行加锁读（``with_for_update``）再比，否则 MySQL 可重复读下两个并发写都会通过。"""
    if expected is None:
        return
    if isinstance(expected, bool) or not isinstance(expected, int):
        raise TeamError("expected_revision must be an integer", "team_invalid")
    if expected != int(actual):
        raise TeamConflict(message, code, data=data())


def after_commit(session: Session, fn: Callable[[], Any]) -> None:
    """这笔事务真正提交之后跑一次 ``fn``（起后台线程、发外部消息、删对象存储里的文件）。

    保存点释放（``begin_nested`` 正常退出）也会发 ``after_commit``，那时外层还没提交、别的连接读不到这笔写入，
    外层还可能回滚；所以只认根事务提交的那一次。根事务回滚就不跑。"""
    done = False

    def fire(s: Session) -> None:
        nonlocal done
        if done or s.get_nested_transaction() is not None:
            return
        done = True
        fn()

    event.listen(session, "after_commit", fire)


def insert_if_absent(session: Session, row: Any) -> bool:
    """「先查后插」的并发兜底：撞唯一键说明别人刚插过，当作已存在（返回 False），不让 IntegrityError 冒成 500。"""
    try:
        with session.begin_nested():
            session.add(row)
            session.flush()
    except IntegrityError:
        return False
    return True


# ---------------------------------------------------------------------------
# 实时事件中枢（单进程 uvicorn：只在内存里推，不落库；照 Multica realtime hub）
# ---------------------------------------------------------------------------

#: 每个 SSE 连接的待发队列容量；满了说明这条连接读不过来，直接踢掉，客户端重连后全量刷新
SUBSCRIBER_QUEUE = 256
#: 发给本人、会改变「我属于哪些团队空间」的事件：加入 / 离开对应的空间房间
_JOIN_EVENTS = frozenset({"space:created", "member:added"})
_LEAVE_EVENTS = frozenset({"space:deleted", "member:removed"})
_GUEST_EVENTS = frozenset({"guest:granted", "guest:updated", "guest:scope_changed", "guest:promoted", "guest:notice"})
_MEMBERSHIP_EVENTS = _JOIN_EVENTS | _LEAVE_EVENTS | _GUEST_EVENTS


class Subscriber:
    """一条 SSE 连接：有界队列 + 所在房间。``push`` 只在连接自己的事件循环线程里跑。"""

    def __init__(self, hub: "EventHub", user_id: str, loop: Any) -> None:
        self.hub = hub
        self.user_id = user_id
        self.loop = loop
        self.queue: Any = asyncio.Queue(SUBSCRIBER_QUEUE)
        self.dropped = False
        self.rooms: set[tuple[str, str]] = set()

    def push(self, events: list[dict[str, Any]]) -> None:
        for event in events:
            if self.dropped:
                return
            try:
                self.queue.put_nowait(event)
            except asyncio.QueueFull:
                self.dropped = True
                self.hub.unsubscribe(self)
                return


class EventHub:
    """房间：团队空间房间 ``("space", id)``、用户房间 ``("user", id)``。连接建立时进自己的用户房间和所在空间的房间，
    :meth:`deliver` 按事件的落点投给房间里的连接，不查库；队列满了踢掉该连接。

    另给节点长轮询一个 :meth:`wait`：事务里发过事件、提交后 :meth:`notify` 唤醒它们重查命令。
    """

    def __init__(self) -> None:
        self._cond = threading.Condition()
        self._version = 0
        self._lock = threading.Lock()
        self._rooms: dict[tuple[str, str], set[Subscriber]] = {}

    # -- 连接与房间 --

    def subscribe(self, user_id: str, loop: Any, space_ids: Any = ()) -> Subscriber:
        sub = Subscriber(self, user_id, loop)
        with self._lock:
            self._join(sub, ("user", user_id))
            for space_id in space_ids:
                self._join(sub, ("space", space_id))
        return sub

    def unsubscribe(self, sub: Subscriber) -> None:
        with self._lock:
            for room in list(sub.rooms):
                self._leave(sub, room)

    def set_spaces(self, sub: Subscriber, space_ids: Any) -> None:
        """按库里的成员关系对齐这条连接的空间房间（兜底没发定向事件的成员变动）。"""
        want = {("space", sid) for sid in space_ids}
        with self._lock:
            if sub.dropped:
                return
            for room in {r for r in sub.rooms if r[0] == "space"} - want:
                self._leave(sub, room)
            for room in want:
                self._join(sub, room)

    def _join(self, sub: Subscriber, room: tuple[str, str]) -> None:
        self._rooms.setdefault(room, set()).add(sub)
        sub.rooms.add(room)

    def _leave(self, sub: Subscriber, room: tuple[str, str]) -> None:
        members = self._rooms.get(room)
        if members is not None:
            members.discard(sub)
            if not members:
                del self._rooms[room]
        sub.rooms.discard(room)

    # -- 投递 --

    def deliver(self, events: list[dict[str, Any]]) -> None:
        """事务提交之后调用，一条一条按序投递；``user_id`` 有值只给那个人，否则给空间全体。
        既带 ``user_id`` 又带 ``space_id`` 的私人事件（如对话）只给仍在那个空间房间里的人：被移出的人已离开房间，收不到。
        成员变动事件照常按人投递，它们本身就是改房间的。"""
        targets: dict[Subscriber, list[dict[str, Any]]] = {}
        with self._lock:
            for event in events:
                user_id, space_id = event.get("user_id"), event.get("space_id")
                if user_id and space_id and event["type"] not in _MEMBERSHIP_EVENTS:
                    subs = [s for s in self._rooms.get(("user", user_id), ()) if ("space", space_id) in s.rooms]
                else:
                    subs = list(self._rooms.get(("user", user_id) if user_id else ("space", space_id), ()))
                for sub in subs:
                    targets.setdefault(sub, []).append(event)
                if user_id and space_id:
                    for sub in subs:
                        if event["type"] in _JOIN_EVENTS or event["type"] == "guest:promoted":
                            self._join(sub, ("space", space_id))
                        elif event["type"] in _LEAVE_EVENTS or event["type"] == "guest:granted":
                            self._leave(sub, ("space", space_id))
        for sub, batch in targets.items():
            try:
                sub.loop.call_soon_threadsafe(sub.push, batch)
            except RuntimeError:  # 连接所在的 loop 已关
                self.unsubscribe(sub)

    def notify_client_release(self) -> None:
        """发版通知只作废快照，安装包和资格仍由发布接口裁决。"""
        with self._lock:
            user_ids = [key for kind, key in self._rooms if kind == "user"]
        self.deliver([{"type": "client_release:changed", "user_id": user_id} for user_id in user_ids])

    # -- 节点长轮询 --

    def notify(self) -> None:
        with self._cond:
            self._version += 1
            self._cond.notify_all()

    @property
    def version(self) -> int:
        return self._version

    def wait(self, seen_version: int, timeout: float) -> int:
        with self._cond:
            if self._version == seen_version:
                self._cond.wait(timeout)
            return self._version


# ---------------------------------------------------------------------------
# 后台任务（扫超时、自动化排程、唤醒、事件清理……）
# ---------------------------------------------------------------------------


@dataclass
class _Job:
    name: str
    interval: float | None
    fn: Callable[[], Any]
    threaded: bool
    next_at: float
    running: bool = False
    keys: set[str] = field(default_factory=set)
    processing_keys: set[str] = field(default_factory=set)


class JobRunner:
    def __init__(self) -> None:
        self._jobs: dict[str, _Job] = {}
        self._condition = threading.Condition()
        self._stopped = False
        self._thread: threading.Thread | None = None

    def add(self, name: str, interval: float, fn: Callable[[], Any], *, threaded: bool = False) -> None:
        """定期维护。业务作业可改用 add_deadline，空闲时不执行查询。"""
        self._add(_Job(name, interval, fn, threaded, time.monotonic() + min(interval, 5.0)))

    def add_deadline(self, name: str, fn: Callable[[], float | None], *, threaded: bool = False) -> None:
        """启动时恢复一次。回调返回距下次到期的秒数，None 表示等待下一次写入唤醒。"""
        self._add(_Job(name, None, fn, threaded, time.monotonic()))

    def _add(self, job: _Job) -> None:
        with self._condition:
            self._jobs[job.name] = job
            self._condition.notify()

    def wake(self, name: str, delay: float = 0.0, *, key: str | None = None) -> None:
        with self._condition:
            job = self._jobs.get(name)
            if job is None:
                return
            if key is not None:
                job.keys.add(key)
            due = time.monotonic() + max(0.0, delay)
            if due < job.next_at:
                job.next_at = due
                self._condition.notify()

    def take_keys(self, name: str) -> set[str]:
        with self._condition:
            job = self._jobs.get(name)
            if job is None:
                return set()
            pending, job.keys = job.keys, set()
            if job.running:
                job.processing_keys.update(pending)
            return pending

    def _run_job(self, job: _Job) -> None:
        delay = None
        try:
            result = job.fn()
            if job.interval is None:
                delay = result
        except Exception:  # noqa: BLE001 - 一个任务出错不能拖垮其它任务
            log.exception("team job %s failed", job.name)
            if job.interval is None:
                with self._condition:
                    job.keys.update(job.processing_keys)
                delay = 5.0
        finally:
            with self._condition:
                if delay is not None:
                    job.next_at = min(job.next_at, time.monotonic() + max(0.0, delay))
                job.processing_keys.clear()
                job.running = False
                self._condition.notify()

    def run_due(self, force: bool = False) -> None:
        """测试里 force=True 同步跑一轮，避免后台执行和断言竞态。"""
        with self._condition:
            now = time.monotonic()
            due = [job for job in self._jobs.values() if not job.running and (force or job.next_at <= now)]
            for job in due:
                job.next_at = math.inf if job.interval is None else now + job.interval
                job.running = True
        for job in due:
            if job.threaded and not force:
                threading.Thread(target=self._run_job, args=(job,), name=f"team-job-{job.name}", daemon=True).start()
            else:
                self._run_job(job)

    def start(self) -> None:
        with self._condition:
            if self._thread is not None and self._thread.is_alive():
                return
            self._stopped = False
            self._thread = threading.Thread(target=self._loop, name="team-jobs", daemon=True)
            self._thread.start()

    def _loop(self) -> None:
        while True:
            with self._condition:
                if self._stopped:
                    return
                next_at = min((job.next_at for job in self._jobs.values() if not job.running), default=math.inf)
                delay = next_at - time.monotonic()
                if delay > 0:
                    self._condition.wait(None if math.isinf(delay) else min(delay, threading.TIMEOUT_MAX))
                    continue
            self.run_due()

    def stop(self) -> None:
        with self._condition:
            self._stopped = True
            self._condition.notify()
            thread = self._thread
        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout=1.0)


def deadline_delay(when: str | datetime | None) -> float | None:
    due = parse_iso(when) if isinstance(when, str) else when
    return max(0.0, (due - now_dt()).total_seconds()) if due is not None else None


# ---------------------------------------------------------------------------
# 数字员工 MCP 工具注册表（第 7 项；各领域往里挂自己的工具）
# ---------------------------------------------------------------------------


#: Solo 会话里用户本人能用的工具（白名单，新工具默认不开放）。权限 = 用户在 Team 界面上的权限：
#: 每个工具都按这个用户在该空间的角色判，和 Team HTTP 对同一用户的检查一致。范围对齐 Multica CLI；
#: 不开放的：Multica CLI 没有的（删空间、移除成员、改成员角色、离开空间），以及只有运行中的员工才用得上的
#: （唤醒的 checkin、聊天、squad_activity、目标负责人那一侧的账本 / 提问 / 上报 / 提交 / 停下、评估交结论）
GUEST_TOOLS = frozenset({
    "guest_project_list", "guest_project_progress", "guest_project_activity",
    "guest_issue_list", "guest_issue_get", "guest_issue_comment",
    "guest_comment_edit", "guest_comment_delete", "guest_comment_react", "guest_issue_subscription",
})
USER_TOOLS = GUEST_TOOLS | frozenset({
    "quick_action_list", "quick_action_create", "quick_action_update", "quick_action_delete", "quick_action_run",
    "project_activity", "project_progress", "project_member_list", "project_member_add", "project_member_remove",
    "issue_batch_update", "issue_delete", "view_create", "view_update", "view_duplicate", "view_delete",
    "issue_pull_request_link", "issue_pull_request_unlink", "issue_set_pr_auto_complete",
    "project_set_archived", "autopilot_run_stop",
    "node_usage_get",
    "workflow_list", "workflow_get", "workflow_create", "workflow_update", "workflow_delete", "workflow_handoff_set",
    "issue_status_list", "issue_status_get", "issue_status_create", "issue_status_update", "issue_status_archive",
    "workflow_status_set_icon", "project_workflow_get", "project_workflow_set",
    "project_file_list", "project_file_download", "project_file_upload", "project_file_delete",
    "view_list", "view_get", "view_issues",
    "issue_wakeup_create", "issue_wakeup_update", "issue_wakeup_list", "issue_wakeup_get", "issue_wakeup_disable",
    "issue_wakeup_trigger", "issue_wakeup_delete", "issue_wakeup_runs", "issue_wakeup_events",
    "goal_list", "goal_get", "goal_runs", "goal_create", "goal_pause", "goal_reopen", "goal_cancel",
    "goal_resume", "goal_comment", "goal_update",
    "issue_rerun_task",
    "space_list", "space_get", "space_member_list", "space_create", "space_update", "space_member_invite",
    "space_share_link_list", "space_share_link_create", "space_share_link_revoke",
    "user_profile_get", "user_profile_update",
    "repo_list", "repo_add", "repo_remove", "repo_checkout",
    "space_mcp_add", "space_mcp_list", "space_mcp_remove", "space_mcp_update",
    "employee_mcp_add", "employee_mcp_disable", "employee_mcp_enable", "employee_mcp_list", "employee_mcp_remove",
    "issue_archive", "issue_assign", "issue_cancel_task", "issue_children", "issue_create", "issue_get", "issue_list",
    "issue_metadata_delete", "issue_metadata_get", "issue_metadata_list", "issue_metadata_set",
    "issue_pull_request_diff", "issue_pull_requests", "issue_reorder", "issue_rerun", "issue_run_messages", "issue_runs", "issue_search",
    "issue_status", "issue_subscriber_add", "issue_subscriber_list", "issue_subscriber_remove", "issue_timeline", "issue_update", "issue_usage",
    "inbox_list", "inbox_update", "issue_inbox_snooze",
    "issue_comment_add", "issue_comment_delete", "issue_comment_list", "issue_comment_resolve",
    "issue_comment_unresolve", "issue_comment_update",
    "issue_label_add", "issue_label_list", "issue_label_remove", "label_create", "label_delete", "label_get",
    "label_list", "label_update",
    "issue_property_list", "issue_property_set", "issue_property_unset", "property_archive", "property_create",
    "property_get", "property_list", "property_unarchive", "property_update",
    "project_create", "project_delete", "project_get", "project_list", "project_resource_add",
    "project_resource_list", "project_resource_remove", "project_resource_update", "project_status",
    "project_update",
    "attachment_download", "attachment_upload",
    "employee_archive", "employee_assistant_enable", "employee_avatar", "employee_copy", "employee_create", "employee_env_get",
    "employee_env_set", "employee_get", "employee_list", "employee_restore", "employee_runs",
    "employee_skills_add", "employee_skills_list", "employee_skills_set", "employee_update",
    "employee_ssh_host_add", "employee_ssh_host_list", "employee_ssh_host_remove", "employee_ssh_host_test",
    "employee_ssh_host_update", "employee_transfer", "employee_delete", "employee_disk_usage", "employee_cancel_runs",
    "employee_usage", "employee_revisions", "employee_skill_enable", "employee_skill_disable",
    "employee_local_skill_list", "employee_local_skill_enable", "employee_local_skill_disable",
    "employee_channel_list", "employee_channel_connect", "employee_channel_disconnect",
    "employee_own_mcp_list", "employee_own_mcp_set", "employee_own_mcp_remove", "employee_local_mcp_list",
    "squad_copy", "squad_create", "squad_delete", "squad_get", "squad_list", "squad_member_add", "squad_member_list",
    "squad_member_remove", "squad_member_set_role", "squad_member_brief", "squad_update",
    "skill_create", "skill_delete", "skill_files_delete", "skill_files_list", "skill_files_upsert", "skill_get",
    "skill_import", "skill_label_add", "skill_label_list", "skill_label_remove", "skill_list", "skill_refresh",
    "skill_search", "skill_update",
    "autopilot_create", "autopilot_delete", "autopilot_get", "autopilot_list", "autopilot_runs",
    "autopilot_trigger", "autopilot_trigger_add", "autopilot_trigger_delete", "autopilot_trigger_rotate_url",
    "autopilot_trigger_update", "autopilot_update",
    "template_list", "template_get", "template_preview", "template_install", "template_installs_list",
    "template_install_undo",
})


@dataclass
class RunIdentity:
    """一次工具调用的身份，由 Server 依运行令牌认定，不由调用方声明。"""

    #: Solo 会话里用户本人没有运行，为 None
    run_id: str | None
    #: 写入动态的行为人 id：actor_type=employee 是数字员工 id，member 是用户 id
    employee_id: str
    space_id: str
    issue_id: str | None
    chat_id: str | None
    originator_user_id: str | None
    #: kind=goal 的运行是目标闭环的一轮（ADR-0032）；任务运行是任务所属目标
    goal_id: str | None = None
    #: employee = 数字员工的一次运行；member = Solo 会话里的用户本人（令牌见 solo_tokens.py）
    actor_type: str = ACTOR_EMPLOYEE


@dataclass
class ToolSpec:
    name: str
    category: str
    description: str
    #: JSON Schema（object）
    input_schema: dict[str, Any]
    handler: Callable[[Session, "TeamContext", RunIdentity, dict[str, Any]], Any]
    #: 给了就按这次运行判断工具对它出不出现（不出现的不进 tools/list，直接调也当不存在）；不给 = 一直出现
    visible: Callable[[Session, RunIdentity], bool] | None = None


class ToolRegistry:
    def __init__(self) -> None:
        self._tools: dict[str, ToolSpec] = {}

    def register(
        self,
        name: str,
        *,
        category: str,
        description: str,
        input_schema: dict[str, Any] | None = None,
        visible: Callable[[Session, RunIdentity], bool] | None = None,
    ) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
        def deco(fn: Callable[..., Any]) -> Callable[..., Any]:
            if name in self._tools:
                raise RuntimeError(f"duplicate team tool: {name}")
            self._tools[name] = ToolSpec(
                name, category, description, input_schema or {"type": "object", "properties": {}}, fn, visible
            )
            return fn

        return deco

    def get(self, name: str) -> ToolSpec | None:
        return self._tools.get(name)

    def all(self) -> list[ToolSpec]:
        return sorted(self._tools.values(), key=lambda t: (t.category, t.name))

    def is_visible(self, spec: ToolSpec, session: Session, ident: RunIdentity) -> bool:
        if ident.actor_type == ACTOR_MEMBER:
            if spec.name not in USER_TOOLS:
                return False
            membership = session.get(tm.TeamMember, (ident.space_id, ident.employee_id)) if ident.space_id else None
            if membership and membership.role == ROLE_GUEST and spec.name not in GUEST_TOOLS:
                return False
        return spec.visible is None or spec.visible(session, ident)

    def visible_to(self, session: Session, ident: RunIdentity) -> list[ToolSpec]:
        return [t for t in self.all() if self.is_visible(t, session, ident)]


# ---------------------------------------------------------------------------
# 领域事件总线（同步、同一事务内）：各项之间靠它解耦
# ---------------------------------------------------------------------------


class DomainBus:
    """``ctx.bus.on("issue.updated", fn)`` 订阅；``ctx.bus.emit(session, "issue.updated", **kw)`` 发出。

    订阅者在发出方的事务里同步执行（抛错即整笔回滚），所以只做落库类的事；
    要调节点、发外部请求的放后台任务。事件名与参数见 docs/plans/数字员工协作-契约.md「领域事件」。
    """

    def __init__(self) -> None:
        self._subs: dict[str, list[Callable[..., Any]]] = {}

    def on(self, name: str, fn: Callable[..., Any]) -> None:
        self._subs.setdefault(name, []).append(fn)

    def emit(self, session: Session, name: str, **payload: Any) -> None:
        for fn in list(self._subs.get(name, ())):
            fn(session, **payload)


# ---------------------------------------------------------------------------
# 上下文
# ---------------------------------------------------------------------------


@dataclass
class TeamContext:
    store: Any  # awb_cp.control_store.ControlStore
    settings: Any
    signer: Any  # awb_common.node_tokens.NodeTokenSigner
    service: Any  # awb_cp.service.ControlPlaneService
    #: (node_id, method, params, timeout) -> result；CP 调节点 /internal/admin
    node_call: Callable[..., Any]
    #: (user dict) -> None；把用户投影推给归属节点
    push_projection: Callable[[dict[str, Any]], Any] | None = None
    hub: EventHub = field(default_factory=EventHub)
    jobs: JobRunner = field(default_factory=JobRunner)
    tools: ToolRegistry = field(default_factory=ToolRegistry)
    bus: DomainBus = field(default_factory=DomainBus)
    #: 各模块互相调用的服务对象（如 ctx.services["runs"].enqueue_issue_run）
    services: dict[str, Any] = field(default_factory=dict)

    @property
    def data_dir(self) -> Any:
        return self.settings.data_dir

    @property
    def objects(self) -> Any:
        """对象存储连接（附件、上传的项目 zip、Skill 导入包的内容都在这里）。"""
        from awb_common import objectstore

        return objectstore.default()

    @contextmanager
    def session(self) -> Iterator[Session]:
        """开一个事务；期间 publish 的事件攒在会话里，提交成功之后才投给在线连接（回滚的不推）。"""
        from awb_cp.team.project_access import events_for_delivery

        with self.store._session() as session:  # noqa: SLF001 - 同包内共用会话工厂
            session.info[_PENDING] = []
            session.info[_JOB_WAKEUPS] = []
            yield session
            session.flush()
            pending = [event for event, _ in session.info[_PENDING]]
            delivery = events_for_delivery(session, pending) if pending else []
            wakeups = {signal for signal, _ in session.info[_JOB_WAKEUPS]}
        if delivery:
            self.hub.deliver(delivery)
        if any(event["type"] not in DISPLAY_ONLY_EVENTS for event in pending):
            self.hub.notify()
        for name, key in wakeups:
            self.jobs.wake(name, key=key)


#: 只给界面看的流式事件：它们所在的事务不会产生节点要领的命令（排队、停止、插话、原生命令、释放资源），
#: 不唤醒节点长轮询；同一事务里只要还有别的事件照常唤醒
DISPLAY_ONLY_EVENTS = frozenset({
    "run:message", "run:usage", "chat:engine_event", "chat:projection_changed", "personal_quota:changed",
})


#: 会话里攒着、等提交后才推送的事件：[(事件, 发出时所处的事务链)]
_PENDING = "team_pending_events"
_JOB_WAKEUPS = "team_job_wakeups"


def wake_job(session: Session, name: str, *, key: str | None = None) -> None:
    """事务提交后唤醒从持久化状态读取的作业。保存点回滚时一同撤掉。"""
    session.info.setdefault(_JOB_WAKEUPS, []).append(((name, key), _transaction_chain(session)))


def _transaction_chain(session: Session) -> list[Any]:
    chain = []
    tx = session.get_nested_transaction() or session.get_transaction()
    while tx is not None:
        chain.append(tx)
        tx = tx.parent
    return chain


@event.listens_for(Session, "after_soft_rollback")
def _drop_rolled_back(session: Session, previous_transaction: Any) -> None:
    """保存点（或整个事务）回滚后，撤掉在里面发出的事件：它们对应的改动已经没了。"""
    root = previous_transaction.parent is None
    for key in (_PENDING, _JOB_WAKEUPS):
        if pending := session.info.get(key):
            session.info[key] = [(value, chain) for value, chain in pending
                                 if not (previous_transaction in chain or (root and not chain))]

#: 会被别的接口当快照带出去的显示列（``employee_name``、``issue_title``、``leader_name``……都取自它们）
DISPLAY_COLUMNS = ("name", "title", "avatar", "icon", "display_name")
DISPLAY_CHANGED = "display:changed"


def _display_spaces(session: Session, obj: Any) -> list[str]:
    if isinstance(obj, tm.TeamSpace):
        return [obj.id]
    if isinstance(obj, cm.User):
        with session.no_autoflush:
            return user_space_ids(session, obj.id)
    space_id = getattr(obj, "space_id", None)
    return [space_id] if isinstance(space_id, str) and space_id else []


@event.listens_for(Session, "before_flush")
def _publish_display_changes(session: Session, flush_context: Any, instances: Any) -> None:
    """任何对象的名字 / 标题 / 头像 / 图标真的改了，就给它所在的团队空间发 ``display:changed``。

    接口里到处带着别的对象的显示快照，逐个接口配失效规则迟早有漏的；在写库这一层统一发一条，前端收到后把
    在看的数据全部重取（``query/realtime.ts``），新加的快照字段不用再登记。只管团队会话（``ctx.session()``）。
    """
    if _PENDING not in session.info:
        return
    for obj in list(session.dirty):
        attrs = inspect(obj).attrs
        if not any(col in attrs and attrs[col].history.has_changes() for col in DISPLAY_COLUMNS):
            continue
        payload = {"kind": inspect(obj).mapper.local_table.name, "id": str(inspect(obj).identity[0]) if inspect(obj).identity else ""}
        for space_id in _display_spaces(session, obj):
            publish(session, DISPLAY_CHANGED, payload, space_id=space_id)


#: 广播前从 ``payload["prev"]`` 剔除的大字段（Multica internalOnlyPayloadKeys：prev_title / prev_description）；
#: 客户端只读 prev 里的状态、负责人、父任务、重复标记，进程内的 ``ctx.bus`` 事件不受影响
INTERNAL_ONLY_PREV_KEYS = ("title", "description")


def publish(
    session: Session,
    event_type: str,
    payload: dict[str, Any],
    *,
    space_id: str | None,
    user_id: str | None = None,
    actor_type: str = ACTOR_SYSTEM,
    actor_id: str = "",
    project_ids: tuple[str, ...] = (),
    deleted_projects: dict[str, list[str]] | None = None,
) -> None:
    """记一条实时事件，事务提交后才推到内存里的在线连接。``space_id`` 给团队空间全体成员；``user_id`` 只给那一个人。"""
    prev = payload.get("prev")
    if isinstance(prev, dict) and any(k in prev for k in INTERNAL_ONLY_PREV_KEYS):
        payload = {**payload, "prev": {k: v for k, v in prev.items() if k not in INTERNAL_ONLY_PREV_KEYS}}
    event = {"type": event_type, "space_id": space_id, "user_id": user_id, "payload": payload,
             "actor_type": actor_type, "actor_id": actor_id or "", "created_at": iso()}
    if project_ids:
        event["_project_ids"] = project_ids
    if deleted_projects:
        event["_deleted_projects"] = deleted_projects
    # 记下发出时所处的保存点链：保存点回滚时（见 _drop_rolled_back）连带撤掉这里发的事件
    session.info.setdefault(_PENDING, []).append((event, _transaction_chain(session)))


def record_activity(
    session: Session,
    *,
    space_id: str,
    issue_id: str | None,
    actor_type: str,
    actor_id: str,
    action: str,
    details: dict[str, Any] | None = None,
) -> dict[str, Any]:
    row = tm.TeamActivity(
        id=new_id("tact"),
        space_id=space_id,
        issue_id=issue_id,
        actor_type=actor_type,
        actor_id=actor_id,
        action=action,
        details_json=details or {},
        created_at=iso(),
    )
    session.add(row)
    entry = {
        "type": "activity",
        "id": row.id,
        "issue_id": issue_id,
        "actor_type": actor_type,
        "actor_id": actor_id,
        "action": action,
        "details": row.details_json,
        "created_at": row.created_at,
    }
    publish(session, "activity:created", {"issue_id": issue_id, "entry": entry}, space_id=space_id,
            actor_type=actor_type, actor_id=actor_id)
    return entry


# ---------------------------------------------------------------------------
# 鉴权：桌面用户（节点票 Bearer）
# ---------------------------------------------------------------------------


def _bearer(authorization: str | None) -> str:
    if not authorization:
        return ""
    parts = authorization.split(None, 1)
    return parts[1].strip() if len(parts) == 2 and parts[0].lower() == "bearer" else ""


def authenticate_user(ctx: TeamContext, authorization: str | None) -> dict[str, Any]:
    """桌面带节点票来访：验签名、有效期、会话代数、启用状态；数字员工不能登录。"""
    from awb_common.node_tokens import NodeTokenError

    token = _bearer(authorization)
    if not token:
        raise TeamAuthError("authorization required", "auth_required")
    try:
        claims = ctx.signer.verifier.verify_user_token(token)
    except NodeTokenError as error:
        raise TeamAuthError(str(error), "auth_invalid") from error
    user = ctx.store.get_user(str(claims["sub"]))
    if user is None or not user.get("active"):
        raise TeamAuthError("session user is inactive", "auth_user_disabled")
    if int(user.get("session_epoch") or 1) != int(claims["session_epoch"]):
        raise TeamAuthError("session was revoked", "auth_session_revoked")
    if user.get("kind") == USER_KIND_AI:
        raise TeamAuthError("digital employees cannot sign in", "auth_invalid")
    return user


def user_dependency(ctx: TeamContext) -> Callable[..., dict[str, Any]]:
    """FastAPI 依赖：``user = Depends(ctx_user)``。"""

    def dep(authorization: str | None = Header(default=None)) -> dict[str, Any]:
        return authenticate_user(ctx, authorization)

    return dep


def authenticate_node(ctx: TeamContext, request: Request, authorization: str | None) -> str:
    """节点来访：``Authorization: Bearer <节点凭证>`` + ``X-Node-Id``。返回 node_id。"""
    node_id = (request.headers.get("x-node-id") or "").strip()
    credential = _bearer(authorization)
    if not node_id or not credential or not ctx.store.authenticate_node_credential(node_id, credential):
        raise TeamAuthError("invalid node credential", "auth_node_invalid")
    return node_id


# ---------------------------------------------------------------------------
# 成员资格与角色
# ---------------------------------------------------------------------------


def ordered_runs(session: Session, ids_query: Select[tuple[str]]) -> Iterator[tm.TeamRun]:
    """先排 ID，再按主键取详情。MySQL 排序缓冲容不下含会话上下文的整行。"""
    ids = session.scalars(ids_query).all()
    for offset in range(0, len(ids), 64):
        batch = ids[offset:offset + 64]
        rows = session.scalars(select(tm.TeamRun).where(tm.TeamRun.id.in_(batch)))
        by_id = {row.id: row for row in rows}
        for run_id in batch:
            if run_id in by_id:
                yield by_id[run_id]


def get_kept(session: Session, model: Any, key: Any) -> Any:
    """``session.get``，取到的行在本会话里一直留着。

    会话的 identity map 是弱引用：没人持有的行用完就被回收，下次 ``get`` 同一行又查一次库，
    循环里逐个取员工、取成员角色就成了 N+1。留住之后同一行只查一次；行被改、被删照旧由会话跟踪。
    """
    row = session.get(model, key)
    if row is not None:
        session.info.setdefault("team_kept_rows", {})[(model, key)] = row
    return row


def preload_kept(session: Session, model: Any, keys: Any) -> None:
    """一条查询把这些主键的行取进会话并留住，之后逐个 ``get_kept`` 不再查库（单列主键）。"""
    keys = set(keys) - {None}
    if keys:
        pk = model.__mapper__.primary_key[0]
        kept = session.info.setdefault("team_kept_rows", {})
        for row in session.scalars(select(model).where(pk.in_(keys))):
            kept[(model, getattr(row, pk.key))] = row


def member_role(session: Session, space_id: str, user_id: str) -> str | None:
    row = get_kept(session, tm.TeamMember, (space_id, user_id))
    return row.role if row and row.role != ROLE_GUEST else None


def require_member(session: Session, space_id: str, user_id: str) -> str:
    """不是成员一律 404：团队空间外的人什么都看不到，也看不出它存在。"""
    role = member_role(session, space_id, user_id)
    if role is None or session.get(tm.TeamSpace, space_id) is None:
        raise TeamNotFound("team space not found", "team_space_not_found")
    return role


def require_admin(session: Session, space_id: str, user_id: str) -> str:
    role = require_member(session, space_id, user_id)
    if role not in (ROLE_OWNER, ROLE_ADMIN):
        raise TeamForbidden("owner or admin required", "team_admin_required")
    return role


def space_member_ids(session: Session, space_id: str) -> list[str]:
    return list(session.scalars(select(tm.TeamMember.user_id).where(tm.TeamMember.space_id == space_id)))


def user_space_ids(session: Session, user_id: str) -> list[str]:
    return list(session.scalars(select(tm.TeamMember.space_id).where(tm.TeamMember.user_id == user_id, tm.TeamMember.role != ROLE_GUEST)))


def display_name(session: Session, user_id: str | None) -> str:
    if not user_id:
        return ""
    row = session.get(cm.User, user_id)
    return (row.display_name or row.username) if row else ""


# ---------------------------------------------------------------------------
# 数字员工 Access
# ---------------------------------------------------------------------------


def can_invoke_employee(
    session: Session,
    employee: tm.TeamEmployee,
    *,
    actor_type: str,
    actor_id: str,
    originator_user_id: str | None = None,
    allow_archived: bool = False,
) -> bool:
    """谁能让它干活（分配、@、对话、放进小队、插话、重跑）。照 Multica invokeAgentDecision：

    - 人来调用就按这个人；数字员工 / 系统来调用，只认整条链最上游的那个人
    - 所有者永远可以；``private`` 只有所有者，团队空间 owner/admin 也不能绕过
    - ``space``：团队空间成员；没有上游人的系统 / 数字员工调用也放行（Multica workspaceBroad）
    - ``members``：所有者 + 名单
    - 所有者账号停用（未转交）的数字员工不接受唤醒（ADR-0006 不变量）
    """
    # 重放历史接受回执只检查当前权限，不启动归档员工。
    if employee.archived_at and not allow_archived:
        return False
    owner = session.get(cm.User, employee.owner_id)
    if owner is None or not owner.active:
        return False
    effective = actor_id if actor_type == ACTOR_MEMBER else (originator_user_id or "")
    if effective and effective == employee.owner_id:
        return True
    if employee.access == "space":
        if actor_type in (ACTOR_EMPLOYEE, ACTOR_SYSTEM) and not effective:
            return True
        return bool(effective) and member_role(session, employee.space_id, effective) is not None
    if employee.access == "members":
        return bool(effective) and effective in (employee.access_members_json or [])
    return False


def can_view_employee(session: Session, employee: tm.TeamEmployee, user_id: str) -> bool:
    role = member_role(session, employee.space_id, user_id)
    if role is None:
        return False
    if role in (ROLE_OWNER, ROLE_ADMIN) or employee.owner_id == user_id:
        return True
    if employee.access == "space":
        return True
    return employee.access == "members" and user_id in (employee.access_members_json or [])


def can_manage_employee(session: Session, employee: tm.TeamEmployee, user_id: str) -> bool:
    if employee.owner_id == user_id:
        return True
    return member_role(session, employee.space_id, user_id) in (ROLE_OWNER, ROLE_ADMIN)
