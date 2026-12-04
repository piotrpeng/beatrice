"""节点侧跨引擎会话回收:Claude 与 Codex 共用一个空闲时长,闲置超时就收掉。

为什么裁决放在节点:两个引擎的会话内存都在节点上的 daemon 里——Claude 在
cc-mgr、Codex 在 codex app-server——只有节点能同时看到两边,也只有节点在桌面
崩溃/离线后仍然活着。

**判据只有时间,没有条数。** 节点按最近截止时间检查 (:meth:`scan_once`)，把距上次活动超过
``sessions_idle_ms`` 的会话收掉;被收掉的会话下次发消息时靠 ``resume`` 接上。不设
活跃条数上限:用户手头几条会话怎么切都不会互相挤掉。

**内存紧时收得更早。** 可用内存低于总量的 :data:`PRESSURE_AVAILABLE_RATIO` 时，本轮的空闲
时长临时压到 :data:`PRESSURE_IDLE_MS`（管理员设得更短就按设置）。闲着的会话占着引擎内存却
没人在用，收掉只是下次发消息多一次 resume；采样来自内存守卫（``memory_guard.latest``）。

活动时间只记在两个 daemon 里(Claude 的 ``lastActivityAtMs``、Codex thread 的
``updatedAt``),所以这里是定时去读,而不是在节点另记一份 TTL。

回收手段按引擎不同——协议本就不同,不做 if-engine 挤进公共层:
- Claude: cc-mgr ``session/kill``(强杀,会 interrupt 当前轮)
- Codex:  app-server ``thread/archive``(把 rollout 移走并释放内存;``thread/unsubscribe``
           与断连都**不**释放)。对没跑过轮、磁盘无 rollout 的空 thread,archive 会
           报 ``no rollout found``,这时回退 ``thread/delete``(实测能删掉)。

**绝不动正在跑一轮的会话**:Claude 的 kill 会打断用户, Codex 的 archive 会把
mid-turn 线程摘走。两边「是否在轮内」都取各自 daemon 的状态, 而不是猜。

**这一轮收尾了、后台还有活的会话也先不收**:后台命令 / 后台子 agent 跑着时不产生
消息，按活动时间看是「空闲」，收掉就连后台任务一起杀了——Claude CLI 本来会在任务
结束时自己把 agent 叫起来接着干。这类会话按 :data:`BACKGROUND_IDLE_CAP_MS` 回收，
防止挂着永远不结束的进程（dev server）一直占内存。认定「后台有活」：
- Claude: cc-mgr 按 SDK task_* 消息记的 ``backgroundTasks`` 大于 0
- Codex: 名下还有子 agent thread 在跑；或最后一轮 yield 出去的 exec cell 还没被
  接着处理（续跑由桌面发起，桌面不在时 thread 停在空闲，见 :func:`rollout_has_pending_yield`）
"""

from __future__ import annotations

import logging
import re
import time
from pathlib import Path
from typing import TYPE_CHECKING, Any, Callable

from awb_common.admin import platform_settings as platset

if TYPE_CHECKING:
    from awb_node.session.ccmgr import CcMgrHost
    from awb_node.session.codex_host import CodexHost

log = logging.getLogger("awb.session_reclaim")

#: 回收失败或会话仍忙时，对账间隔的上限。
SCAN_INTERVAL_MAX_S = 60.0

#: 可用内存低于总量这个比例时算「内存紧」，空闲会话提前回收。
PRESSURE_AVAILABLE_RATIO = 0.25
#: 内存紧时的空闲时长。不再往下压：刚 resume 回来的会话不能转眼又被收掉。
PRESSURE_IDLE_MS = 5 * 60 * 1000
#: 后台还有活的会话多久没动静才回收（与空闲时长设置的上限同值，24 小时）。
BACKGROUND_IDLE_CAP_MS = platset.SESSIONS_IDLE_MS_MAX

#: Codex 执行器把 exec cell 挂到后台时的状态头，与桌面
#: ``maker-core/src/agents/codex/yielded-exec-cell.ts`` 的 ``YIELDED_EXEC_CELL_RE`` 同一份口径。
_YIELDED_EXEC_RE = re.compile(r"(?:^|\r?\n)Script running with cell ID[ \t]+\d+(?:[ \t]+|\r?\n)Wall time[ \t]", re.I)
#: 只看 rollout 末尾这么多字节：判断的是最后一轮。
_ROLLOUT_TAIL_BYTES = 512 * 1024


def rollout_has_pending_yield(path: Path) -> bool:
    """rollout 最后一轮里有 exec cell 被挂到后台、之后没有新的一轮接手。

    桌面在场时它会马上发一轮续跑（thread 变回 active，轮不到这里）；桌面不在时 thread
    停在空闲，cell 还在跑。收掉 thread 就把 cell 一起丢了，用户回来再问也接不上。
    """
    from awb_common import json_codec
    import os

    from awb_node.usage_meter import _complete_lines, _read_regular

    try:
        size = os.lstat(path).st_size
    except OSError:
        return False
    start = max(0, size - _ROLLOUT_TAIL_BYTES)
    got = _read_regular(path, start, _ROLLOUT_TAIL_BYTES)
    if got is None:
        return False
    lines, _ = _complete_lines(got[0])
    if start:
        lines = lines[1:]  # 第一行可能从半截开始
    pending = False
    for raw in lines:
        try:
            obj = json_codec.loads(raw)
        except ValueError:
            continue
        payload = obj.get("payload") if isinstance(obj, dict) and isinstance(obj.get("payload"), dict) else {}
        if obj.get("type") == "event_msg" and payload.get("type") == "task_started":
            pending = False  # 新的一轮接手了
        elif obj.get("type") == "response_item" and isinstance(payload.get("output"), str):
            if _YIELDED_EXEC_RE.search(payload["output"]):
                pending = True
    return pending


def memory_tight(sample: dict[str, Any] | None) -> bool:
    """守卫最近一次采样里可用内存低于总量的 :data:`PRESSURE_AVAILABLE_RATIO`；没有采样不算。"""
    if not sample or not sample.get("mem_total"):
        return False
    return sample["mem_available"] < sample["mem_total"] * PRESSURE_AVAILABLE_RATIO


def scan_interval_s(idle_ms: int) -> float:
    return min(SCAN_INTERVAL_MAX_S, idle_ms / 3000.0)


def live_operator_ids(*hosts: Any) -> list[str]:
    """几个引擎 host 里当前有活 daemon 的 operator id 并集（回收、记账扫描共用）。"""
    ids: set[str] = set()
    for host in hosts:
        try:
            for row in host.status().get("daemons", []):
                if row.get("alive") and row.get("operator"):
                    ids.add(str(row["operator"]))
        except Exception:  # noqa: BLE001 — 单 host 状态读不到不该让整轮失败
            log.warning("engine host status failed", exc_info=True)
    return sorted(ids)


class SessionReclaimer:
    """按引擎中立策略回收两个引擎的空闲会话。纯逻辑, 无自有线程;节点启动时挂一个
    收到活动通知或截止时间到了后调用 :meth:`scan_once`。引擎查询会阻塞，在线程中运行。
    """

    def __init__(
        self,
        ccmgr: "CcMgrHost",
        codex: "CodexHost",
        *,
        resources: Callable[[], dict[str, Any] | None] = lambda: None,
    ) -> None:
        self._ccmgr = ccmgr
        self._codex = codex
        self._resources = resources
        self.next_check_s = SCAN_INTERVAL_MAX_S

    # ------------------------------------------------------------------ #
    # 候选收集
    # ------------------------------------------------------------------ #

    def _live_operator_ids(self) -> list[str]:
        return live_operator_ids(self._ccmgr, self._codex)

    def _claude_candidates(self, operator_id: str) -> list[dict[str, Any]]:
        try:
            payload = self._ccmgr.request(operator_id, "session/list", {}, timeout=3.0)
        except Exception:  # noqa: BLE001 — daemon 没起/掉线都当没有候选
            return []
        sessions = payload.get("sessions") if isinstance(payload, dict) else None
        out: list[dict[str, Any]] = []
        for row in sessions or []:
            if not isinstance(row, dict) or not row.get("alive", True):
                continue
            out.append(
                {
                    "engine": "claude",
                    "id": str(row.get("sessionId") or ""),
                    "lastActivityMs": int(row.get("lastActivityAtMs") or 0),
                    # turnActive: 正在跑一轮 / kill 窗口内, 都不回收。
                    "turnActive": bool(row.get("turnActive")) or bool(row.get("killing")),
                    "background": int(row.get("backgroundTasks") or 0) > 0,
                }
            )
        return [c for c in out if c["id"]]

    def _codex_candidates(self, operator_id: str) -> list[dict[str, Any]]:
        try:
            rows = self._codex.loaded_thread_states(operator_id)
        except Exception:  # noqa: BLE001
            return []
        out = [
            {
                "engine": "codex",
                "id": str(row.get("threadId") or ""),
                "lastActivityMs": int(row.get("lastActivityMs") or 0),
                "turnActive": bool(row.get("turnActive")),
                "parent": str(row.get("parentThreadId") or ""),
                "background": False,
            }
            for row in rows
            if row.get("threadId")
        ]
        # 子 agent thread 在跑：它往上的每一级父 thread 都算后台有活。
        by_id = {c["id"]: c for c in out}
        for c in out:
            if not c["turnActive"]:
                continue
            seen: set[str] = set()
            parent = by_id.get(c["parent"])
            while parent is not None and parent["id"] not in seen:
                seen.add(parent["id"])
                parent["background"] = True
                parent = by_id.get(parent["parent"])
        return out

    def _codex_yield_pending(self, operator_id: str, thread_id: str) -> bool:
        try:
            path = self._codex.rollout_path(operator_id, thread_id)
            return bool(path) and rollout_has_pending_yield(path)
        except Exception:  # noqa: BLE001 — 判断不了就当没有，按普通空闲处理
            log.warning("session reclaim: yield probe failed threadId=%s", thread_id, exc_info=True)
            return False
    # ------------------------------------------------------------------ #
    # 回收动作
    # ------------------------------------------------------------------ #

    def _evict_codex(self, operator_id: str, thread_id: str) -> None:
        """淘汰一条 Codex thread:archive 优先,空 thread 回退 delete。

        ``thread/archive`` 对「没跑过轮、磁盘上没有 rollout」的 thread 会报
        ``no rollout found`` 直接失败(2026-09 实测)。这种 thread 常见于建了却
        没发消息就被丢弃的会话(草稿预热、额度拦下之前的旧版行为),它既占着内存
        又回收不掉。实测 ``thread/delete`` 能删掉它(0.145 协议里有,loaded
        列表立刻清空),所以撞到 no rollout 就改用它。非空 thread 不走 delete ——
        archive 只把 rollout 移走、保留历史,delete 是彻底删除,不该拿它动真会话。
        """
        try:
            self._codex.request(
                operator_id, "thread/archive", {"threadId": thread_id}, timeout=5.0
            )
            return
        except Exception as e:  # noqa: BLE001 — 只在空 thread 这一种情况下回退
            if "no rollout found" not in str(e):
                raise
            log.info(
                "session reclaim: empty codex thread has no rollout; deleting threadId=%s",
                thread_id,
            )
        self._codex.request(operator_id, "thread/delete", {"threadId": thread_id}, timeout=5.0)

    def _evict(self, candidate: dict[str, Any]) -> bool:
        engine = candidate["engine"]
        session_id = candidate["id"]
        try:
            if engine == "claude":
                self._ccmgr.request(
                    candidate["operator"], "session/kill", {"sessionId": session_id}, timeout=5.0
                )
            else:
                self._evict_codex(candidate["operator"], session_id)
        except Exception as e:  # noqa: BLE001 — 单条回收失败不阻断整轮
            log.warning(
                "session reclaim: evict failed engine=%s id=%s error=%s",
                engine, session_id, e,
            )
            return False
        log.info(
            "session reclaim: evicted idle engine=%s id=%s",
            engine, session_id,
        )
        return True


    # ------------------------------------------------------------------ #
    # 一轮扫描
    # ------------------------------------------------------------------ #

    def scan_once(self, *, now_ms: int | None = None, operator_ids: set[str] | None = None) -> dict[str, int]:
        """跑一轮:收掉所有 operator 里闲置超过 ``sessions_idle_ms``、且不在轮内的会话。

        不抛异常——单个 operator 或单条会话失败都只记日志, 下一轮重试。
        返回 ``{"evicted": n}`` 供日志/测试断言。
        """
        self.next_check_s = SCAN_INTERVAL_MAX_S
        try:
            idle_ms = platset.sessions_idle_ms()
        except Exception:  # noqa: BLE001 — 策略读不到就本轮不动
            log.warning("session reclaim: policy read failed", exc_info=True)
            return {"evicted": 0}

        if memory_tight(self._resources()):
            idle_ms = min(idle_ms, PRESSURE_IDLE_MS)
        now = now_ms if now_ms is not None else int(time.time() * 1000)
        evicted = 0
        next_deadline = float("inf")
        needs_reconcile = False
        for operator_id in self._live_operator_ids() if operator_ids is None else operator_ids:
            for c in self._claude_candidates(operator_id) + self._codex_candidates(operator_id):
                idle_for = now - c["lastActivityMs"]
                if c["turnActive"]:
                    needs_reconcile = True
                    continue
                deadline = c["lastActivityMs"] + idle_ms
                if now < deadline:
                    next_deadline = min(next_deadline, deadline)
                    continue
                if idle_for < BACKGROUND_IDLE_CAP_MS and (
                    c["background"]
                    or (c["engine"] == "codex" and self._codex_yield_pending(operator_id, c["id"]))
                ):
                    next_deadline = min(next_deadline, c["lastActivityMs"] + BACKGROUND_IDLE_CAP_MS)
                    needs_reconcile = True
                    continue
                c["operator"] = operator_id
                if self._evict(c):
                    evicted += 1
                else:
                    needs_reconcile = True

        # Recover from activity paths that cannot signal (for example daemon
        # restarts or a disconnected client). Due sessions still use deadlines.
        recovery = scan_interval_s(idle_ms) if needs_reconcile else 300.0
        self.next_check_s = max(0.1, min(recovery, (next_deadline - now) / 1000))
        if evicted:
            log.info("session reclaim: pass done evicted=%d idle_ms=%d", evicted, idle_ms)
        return {"evicted": evicted}
