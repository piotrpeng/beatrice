"""账号额度用完时，停掉这个账号还在跑的 agent。

发送闸（``quota.token.ensure_can_send``）只拦新的一轮；goal、后台子 agent、一跑几小时的
长轮不经过发送，用完了也拦不住。节点自己记账（``usage_meter``）每轮入账后，这里对这一轮
新入账了用量的账号看一眼额度（还在烧额度的才可能有东西要停），用完了就叫停：

* **Claude**：对每个活着的 cc-mgr 会话发 ``session/quotaStop``。cc-mgr 停掉正在跑的一轮
  和后台任务，这一轮以一条额度错误收尾；空闲会话它自己跳过。
* **Codex**：``CodexHost.quota_stop`` 先往桌面那条桥推一条额度错误，再 ``turn/interrupt``
  掉每个在跑的 thread（含子 agent）。

错误里带这一档的重置时刻，桌面据此显示提示、额度恢复后自动续跑。Team 数字员工的专用 daemon 按员工账号一并停，由任务执行器按额度用完处理（见 ``team/runner.py``）。

额度没设上限的账号、没超额的账号零开销：判定只读内存里的记账桶。叫停之后被停的轮次
不再产生用量，下一轮也就不再看这个账号。

额度窗口跟订阅的 5 小时档对齐，边界来自订阅余量缓存（拿不到订阅档时是各人自己的
活动窗口，见 ``awb_common.quota.token``）。``WindowRefresher`` 让节点自己刷新这份
缓存，不靠桌面开着去拉：重置点一过就去拿下一档，有带上限的账号在烧额度时按缓存的
有效期续着。
"""

from __future__ import annotations

import logging
import time
from typing import TYPE_CHECKING, Any, Iterable

if TYPE_CHECKING:
    from awb_common.store.types import Operator

log = logging.getLogger("awb.quota_stop")


def exceeded(op: "Operator", store: Any) -> tuple[str, int | None] | None:
    """超额就返回 ``(给用户看的说明, 重置时刻 unix ms)``；没超额 / 不限额返回 None。

    只读：叫停不替账号开窗口，没有活动窗口就当没超额。
    """
    from awb_common.quota import token as token_quota

    hit = token_quota.check_exceeded(op, store)
    if hit is None:
        return None
    message, resets_at = hit
    return message, (resets_at * 1000 if resets_at else None)


class QuotaEnforcer:
    def __init__(self, store: Any, ccmgr: Any, codex: Any) -> None:
        self._store = store
        self._ccmgr = ccmgr
        self._codex = codex

    def enforce(self, operators: Iterable["Operator"]) -> int:
        """对超额的账号叫停，返回停掉的会话 / thread 数。"""
        stopped = 0
        for op in operators:
            try:
                hit = exceeded(op, self._store)
            except Exception:  # noqa: BLE001 — 闸自己坏了（库连不上）不叫停，下一轮再看
                log.warning("quota stop: check failed operator=%s", op.id, exc_info=True)
                continue
            if hit is None:
                continue
            message, reset_at = hit
            for key in self._ccmgr.daemon_keys_for(op.id):
                stopped += self._stop_claude(key, message, reset_at)
            stopped += self._stop_codex(op.id, message, reset_at)
        return stopped

    def _stop_claude(self, operator_id: str, message: str, reset_at: int | None) -> int:
        try:
            payload = self._ccmgr.request(operator_id, "session/list", {}, timeout=3.0)
        except Exception:  # noqa: BLE001 — daemon 没在跑就没东西可停
            return 0
        stopped = 0
        for row in (payload or {}).get("sessions") or []:
            if not row.get("alive") or row.get("killing"):
                continue
            session_id = str(row.get("sessionId") or "")
            try:
                result = self._ccmgr.request(
                    operator_id,
                    "session/quotaStop",
                    {"sessionId": session_id, "message": message, "resetAt": reset_at},
                    timeout=5.0,
                )
            except Exception as e:  # noqa: BLE001 — 单条失败不拦别的，下一轮还会再试
                log.warning("quota stop: claude session=%s failed: %s", session_id, e)
                continue
            if (result or {}).get("stopped"):
                stopped += 1
                log.info("quota stop: claude operator=%s session=%s", operator_id, session_id)
        return stopped

    def _stop_codex(self, operator_id: str, message: str, reset_at: int | None) -> int:
        try:
            return int(self._codex.quota_stop(operator_id, message, reset_at))
        except Exception as e:  # noqa: BLE001 — daemon 没在跑 / 读不到状态，下一轮再试
            log.debug("quota stop: codex operator=%s skipped: %s", operator_id, e)
            return 0


class WindowRefresher:
    #: 重置点过去后强制刷新的最小间隔：订阅那边还没翻档时不至于每 10 秒打一次。
    FORCE_GAP_SEC = 60.0
    #: 平时续缓存的间隔，与订阅余量缓存的有效期（180 秒）一致；读模式、读凭证都要查库，
    #: 不必每轮都问。
    REFRESH_GAP_SEC = 180.0

    def __init__(self) -> None:
        self._last_force = float("-inf")
        self._last_refresh = float("-inf")

    def tick(self, operators: Iterable["Operator"]) -> None:
        """每轮记账后调；``operators`` 是这一轮新入账了用量的账号。"""
        from awb_common.quota import token as token_quota

        now = time.monotonic()
        if token_quota.reset_passed():
            if now - self._last_force < self.FORCE_GAP_SEC:
                return
            self._last_force = self._last_refresh = now
            self._refresh(force=True)
        elif now - self._last_refresh >= self.REFRESH_GAP_SEC and any(
            token_quota.resolved_limit(op) for op in operators
        ):
            self._last_refresh = now
            self._refresh(force=False)
        else:
            return

    @staticmethod
    def _refresh(*, force: bool) -> None:
        from awb_common.engine import ENGINE_CODEX, codex_auth, engine_auth

        try:
            if engine_auth.get_mode() == engine_auth.MODE_SUBSCRIPTION:
                engine_auth.subscription_usage_snapshot(force=force)
        except Exception:  # noqa: BLE001 — 拉不到就沿用「从上个重置点起算」
            log.warning("quota window: claude usage refresh failed", exc_info=True)
        try:
            if engine_auth.get_mode(ENGINE_CODEX) == engine_auth.MODE_SUBSCRIPTION:
                # 自带缓存有效期，重置点过了会自己重读。
                codex_auth.usage_snapshot()
        except Exception:  # noqa: BLE001
            log.warning("quota window: codex usage refresh failed", exc_info=True)
