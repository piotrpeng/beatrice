from __future__ import annotations

import copy
import threading
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Protocol

from awb_common.engine import DEFAULT_ENGINE, VALID_ENGINES


MODEL_CATALOG_SNAPSHOT_KEY_PREFIX = "model.catalog.snapshot"
#: 两引擎的目录各存一个独立的 platform setting。共享一个 key 时，两个引擎的后台
#: 刷新线程会对同一份 JSON 各做一遍「读整份 → 改自己那桶 → 写回整份」：谁后写谁
#: 赢，并发时一方的目录会被另一方的回写抹回旧值。按引擎拆 key 后写路径互不相交。
#: 旧的单 key 数据在 _load_state 里兼容读一次（读不到引擎 key 时回落旧 key）。
MODEL_CATALOG_SNAPSHOT_KEY = MODEL_CATALOG_SNAPSHOT_KEY_PREFIX
#: 后台刷新的收敛预算。超时不算「还在刷新」：看门狗把这次刷新记成明确失败
#: （last_error + stale），last-good 目录原样保留——绝不因超时清空目录。
MODEL_CATALOG_REFRESH_TIMEOUT_SEC = 120.0
MODEL_CATALOG_SNAPSHOT_TTL_SECONDS = 300
MODE_GATEWAY = "gateway"
MODE_SUBSCRIPTION = "claude_subscription"
VALID_MODES = (MODE_GATEWAY, MODE_SUBSCRIPTION)

# engine 是与 mode 正交的另一个维度：mode 是平台级的单一运行时开关（同一时刻
# 全平台只处在一种模式），engine 不是——两个引擎同时跑，一个管理员可能同时想
# 看 Claude 和 Codex 各自的目录。因此 engine 不像 mode 那样走 current_mode()
# 运行时回调，而是构造时固定在实例上（见 ModelCatalogSnapshotManager.engine）：
# 每个引擎一份独立的 manager 实例，共享同一份 store，互不覆盖对方的桶。
# 取值本身在 awb_common.engine，两个角色共用。


class SnapshotStore(Protocol):
    def get_platform_setting(self, key: str) -> Any | None: ...
    def set_platform_setting(self, key: str, value: Any, *, updated_by: str | None = None) -> None: ...


class ModelCatalogSnapshotError(RuntimeError):
    pass


def infer_catalog_mode(catalog: Any) -> str | None:
    """Map a stored catalog payload to gateway | claude_subscription."""
    if not isinstance(catalog, dict):
        return None
    mode = str(catalog.get("auth_mode") or "").strip().lower()
    if mode in VALID_MODES:
        return mode
    source = str(catalog.get("source") or "").strip().lower()
    if source.startswith(("anthropic", "chatgpt", "subscription", "static")):
        return MODE_SUBSCRIPTION
    if source.startswith(("gateway", "fallback")):
        return MODE_GATEWAY
    return None


#: 「上游真的回答了」的目录 source。只有这类目录里没有某个模型，才能理解为上游
#: 把它下架了。其余 source 都是降级产物，目录内容不足以下结论：
#:
#: - ``unavailable``：网关不可达，目录为空
#: - ``gateway-stale`` / ``*-stale``：拿上一次缓存顶上来的
#: - ``static`` / ``static:<err>``：订阅模式官方目录拉不到，回落到内置静态列表
#: - ``subscription-unconfigured`` / ``subscription-unavailable``：订阅模式还没有目录
#:
#: 用白名单而不是「排除掉几个已知的坏 source」：以后新加一种降级说法，漏改这里
#: 只是让那个新值不被当权威；写成黑名单则会把它默认当权威。
_AUTHORITATIVE_CATALOG_SOURCES = frozenset({"gateway", "anthropic", "chatgpt"})


def catalog_read_is_authoritative(catalog: Any) -> bool:
    """这份目录是不是「真读到上游」的结果（决定它能否代表上游现状）。"""
    if not isinstance(catalog, dict):
        return False
    source = str(catalog.get("source") or "").strip().lower()
    return source in _AUTHORITATIVE_CATALOG_SOURCES


def infer_catalog_engine(catalog: Any) -> str | None:
    """Map a stored catalog payload to claude | codex.

    ``None`` when the payload does not self-describe a valid engine — legacy
    data written before this dimension existed, or a malformed fetch. Callers
    treat ``None`` as "assume it belongs to whichever engine this manager
    instance serves" (see ``ModelCatalogSnapshotManager._refresh_once``), not
    as "silently show it as claude" — the two are different call sites with
    different correctness requirements.
    """
    if not isinstance(catalog, dict):
        return None
    engine = str(catalog.get("engine") or "").strip().lower()
    return engine if engine in VALID_ENGINES else None


class ModelCatalogSnapshotManager:
    """Persist last-success catalogs per auth mode; never serve the other mode."""

    def __init__(
        self,
        store: SnapshotStore,
        fetch_catalog: Callable[[], tuple[Any, str]],
        *,
        ttl_seconds: int = MODEL_CATALOG_SNAPSHOT_TTL_SECONDS,
        now: Callable[[], datetime] | None = None,
        current_mode: Callable[[], str] | None = None,
        engine: str = DEFAULT_ENGINE,
        refresh_timeout_seconds: float = MODEL_CATALOG_REFRESH_TIMEOUT_SEC,
        on_changed: Callable[[], None] | None = None,
    ) -> None:
        self.store = store
        self.fetch_catalog = fetch_catalog
        self._on_changed = on_changed
        self.ttl_seconds = ttl_seconds
        # 后台收敛的看门狗预算：超过它还没落地，就记明确失败，而不是永远 loading。
        self.refresh_timeout_seconds = refresh_timeout_seconds
        self._now = now or (lambda: datetime.now(timezone.utc))
        self._current_mode = current_mode or (lambda: MODE_GATEWAY)
        # 固定在实例上,不是每次调用传参——见上面 ENGINE_* 常量旁的说明。
        self.engine = engine if engine in VALID_ENGINES else DEFAULT_ENGINE
        # 每个引擎写自己的 setting key：写路径互不相交，两边的后台线程不会再对
        # 同一份 JSON 做 read-modify-write。
        self.storage_key = f"{MODEL_CATALOG_SNAPSHOT_KEY_PREFIX}.{self.engine}"
        self._lock = threading.Lock()
        self._loading = False
        self._started_at: float | None = None
        self._idle = threading.Event()

    def get(self, *, refresh: bool = True) -> dict[str, Any]:
        mode = self._mode()
        state = self._load_state()
        snapshot = self._bucket(state, mode, self.engine)
        if refresh and (self._is_stale(snapshot) or not self._matches_mode(snapshot, mode)):
            self.refresh_background()
            state = self._load_state()
            snapshot = self._bucket(state, mode, self.engine)
        return self._response(snapshot, mode)

    def refresh(self) -> dict[str, Any]:
        """后台起一轮刷新并**立即返回当前快照**（pending 语义）。

        C1（冻结决策）：刷新 RPC 不等收敛。等待中的表现为 ``loading=True``、
        ``pending=True``，管理端按这个标志轮询终态。singleflight 与
        ``refresh_background`` 共用同一把 ``_loading`` 闸——同一引擎并发刷新去重。
        """
        self.refresh_background()
        mode = self._mode()
        snapshot = self._bucket(self._load_state(), mode, self.engine)
        return self._response(snapshot, mode)

    def refresh_background(self) -> bool:
        with self._lock:
            if self._loading:
                return False
            self._loading = True
            self._started_at = time.monotonic()
            self._idle.clear()
            thread = threading.Thread(
                target=self._background_refresh,
                name=f"model-catalog-refresh-{self.engine}",
                daemon=True,
            )
            if self._on_changed is not None:
                self._on_changed()
            thread.start()
            return True

    def mark_stale(self) -> None:
        mode = self._mode()
        state = self._load_state()
        snapshot = self._bucket(state, mode, self.engine)
        snapshot["stale"] = True
        self._put_bucket(state, mode, self.engine, snapshot)
        self._save_state(state, updated_by="runtime-config")
        self.refresh_background()

    def wait_for_idle(self, timeout: float | None = None) -> None:
        self._idle.wait(timeout)

    def _background_refresh(self) -> None:
        started = time.monotonic()
        try:
            self._refresh_once()
        except Exception:
            pass
        finally:
            elapsed = time.monotonic() - started
            if elapsed >= self.refresh_timeout_seconds:
                # 120 秒没收敛：明确报失败（冻结决策），last-good 目录原样保留。
                # `_finish_refresh` 已把 loading 撤掉，这里只负责把原因写进快照。
                self._watchdog_record_failure(
                    f"model catalog refresh did not settle within "
                    f"{int(self.refresh_timeout_seconds)}s"
                )
            self._finish_refresh()

    def _finish_refresh(self) -> None:
        with self._lock:
            self._loading = False
            self._started_at = None
            self._idle.set()
        if self._on_changed is not None:
            self._on_changed()

    def _watchdog_record_failure(self, error: str) -> None:
        """超时看门狗：把这次刷新记成明确失败，last-good 目录原样保留。

        只在还有一轮刷新挂着、且确实超了预算时才落笔；正常完成（哪怕结果带
        last_error）走的不是这条路。
        """
        mode = self._mode()
        try:
            state = self._load_state()
        except Exception:  # noqa: BLE001 —— 看门狗失败也不能拖住后台线程
            return
        snapshot = self._bucket(state, mode, self.engine)
        snapshot.update(
            stale=True,
            last_error=error,
            last_error_at=self._utc_now().isoformat(timespec="seconds"),
        )
        self._put_bucket(state, mode, self.engine, snapshot)
        self._save_state(state, updated_by="model-catalog-refresh-timeout")

    def _refresh_once(self) -> None:
        mode = self._mode()
        try:
            catalog, node_id = self.fetch_catalog()
            catalog = self._without_secrets(catalog)
            fetched_mode = infer_catalog_mode(catalog)
            # 缺失 engine 标注按"这就是我这个实例要的引擎"解释(与历史数据 /
            # 手工构造 payload 的向后兼容——engine 维度上线前平台只跑 Claude)。
            # 但显式标了别的引擎就必须当真:那不是缺失,是接错了源。
            fetched_engine = infer_catalog_engine(catalog) or self.engine
            now = self._utc_now()
            state = self._load_state()
            if fetched_mode is None:
                current = self._bucket(state, mode, self.engine)
                current.update(
                    stale=True,
                    last_error="refreshed catalog has no auth_mode or source",
                    last_error_at=now.isoformat(timespec="seconds"),
                )
                self._put_bucket(state, mode, self.engine, current)
                self._save_state(state, updated_by="model-catalog-refresh")
                return
            if fetched_engine != self.engine:
                # fetch_catalog() 返回了别的引擎的数据——这不是"取不到就退回自己"
                # 的运行时兜底,是调用方接错了源;如实记错误,绝不把它当成本实例
                # 的目录存下去(否则就是 claude/codex 目录串味)。
                current = self._bucket(state, mode, self.engine)
                current.update(
                    stale=True,
                    last_error=(
                        f"refreshed catalog is engine={fetched_engine}, "
                        f"this manager serves engine={self.engine}"
                    ),
                    last_error_at=now.isoformat(timespec="seconds"),
                )
                self._put_bucket(state, mode, self.engine, current)
                self._save_state(state, updated_by="model-catalog-refresh")
                return
            if not catalog_read_is_authoritative(catalog):
                # 降级产物（网关不可达 / 陈旧缓存 / 订阅静态回落）不是一份新目录：
                # 它只说明这次没读到上游。当成刷新失败处理 —— 保留上次成功目录、标
                # stale、记原因，**绝不覆盖**。覆盖了就会把「读不到」记成「上游把模型
                # 下架了」：空目录与上次目录的差集是全集，分组绑定会被一次网关抖动
                # 清空，而且下游没有任何回补依据。
                # 保留**当前模式**那个桶（我们对外服务的就是它）；只有在它还是空的时候
                # 才退回 fetched_mode 桶。反过来会让降级 payload 自报的模式把另一个
                # 模式的成功目录当成自己的存下来。
                current = self._bucket(state, mode, self.engine)
                if not current.get("catalog"):
                    current = self._bucket(state, fetched_mode, self.engine)
                reason = str(catalog.get("error") or "").strip() or str(
                    catalog.get("source") or "unknown"
                )
                current.update(
                    stale=True,
                    last_error=f"degraded catalog ({catalog.get('source')}): {reason}",
                    last_error_at=now.isoformat(timespec="seconds"),
                )
                self._put_bucket(state, mode, self.engine, current)
                self._save_state(state, updated_by="model-catalog-refresh")
                return
            # 刷新只落目录，不碰分组绑定 —— 绑定是管理员勾出来的意图，不是目录的
            # 投影，不能跟着一次目录刷新消失（New API 的 abilities 敢整表重建，是因为
            # 它的输入是 channel 配置而不是一次 live 拉取）。绑定里不在当期目录的 id
            # 由管理端在分组页现场比对出来、标成「已下架」，移除交给管理员取消勾选。
            self._put_bucket(
                state,
                fetched_mode,
                self.engine,
                {
                    "catalog": catalog,
                    "auth_mode": fetched_mode,
                    "fetched_at": now.isoformat(timespec="seconds"),
                    "expires_at": (now + timedelta(seconds=self.ttl_seconds)).isoformat(timespec="seconds"),
                    "node_id": node_id,
                    "stale": False,
                    "last_error": None,
                    "last_error_at": None,
                },
            )
            if fetched_mode != mode:
                current = self._bucket(state, mode, self.engine)
                current.update(
                    stale=True,
                    last_error=f"refreshed catalog is {fetched_mode}, current mode is {mode}",
                    last_error_at=now.isoformat(timespec="seconds"),
                )
                self._put_bucket(state, mode, self.engine, current)
            self._save_state(state, updated_by="model-catalog-refresh")
        except Exception as exc:
            state = self._load_state()
            snapshot = self._bucket(state, mode, self.engine)
            snapshot.update(
                stale=True,
                last_error=str(exc),
                last_error_at=self._utc_now().isoformat(timespec="seconds"),
            )
            self._put_bucket(state, mode, self.engine, snapshot)
            self._save_state(state, updated_by="model-catalog-refresh")
            raise

    def _response(self, snapshot: dict[str, Any], mode: str) -> dict[str, Any]:
        catalog = copy.deepcopy(snapshot.get("catalog"))
        mismatch = bool(catalog) and infer_catalog_mode(catalog) != mode
        if mismatch:
            catalog = {}
        stale = mismatch or self._is_stale(snapshot) or not catalog
        with self._lock:
            loading = self._loading
            started_at = self._started_at
        # pending 的语义是「刷新还没收敛」：正在跑（loading），或者已经明确超时
        # 但还没被下一次刷新覆盖。管理端轮询终态就看这两个标志。
        pending = loading or (
            started_at is None and bool(snapshot.get("stale")) and not bool(catalog)
        )
        return {
            "catalog": catalog if catalog else {},
            "catalog_meta": {
                "ready": bool(catalog) and not mismatch,
                "stale": stale,
                "loading": loading,
                "pending": pending,
                "auth_mode": mode,
                "engine": self.engine,
                "fetched_at": None if mismatch else snapshot.get("fetched_at"),
                "expires_at": None if mismatch else snapshot.get("expires_at"),
                "node_id": None if mismatch else snapshot.get("node_id"),
                "last_error": snapshot.get("last_error"),
                "last_error_at": snapshot.get("last_error_at"),
            },
        }

    def _mode(self) -> str:
        mode = str(self._current_mode() or MODE_GATEWAY).strip().lower()
        return mode if mode in VALID_MODES else MODE_GATEWAY

    def _load_state(self) -> dict[str, Any]:
        # 每引擎一个 key。key 下只放「by_mode 分桶」这一层——mode × engine 的二维
        # 定位中，engine 这维已经由 key 表达，桶内不再嵌 by_engine。
        value = self.store.get_platform_setting(self.storage_key)
        if isinstance(value, dict) and isinstance(value.get("by_mode"), dict):
            return copy.deepcopy(value)
        # 旧单 key 数据（by_mode → by_engine 双层嵌套）迁移读：只认自己引擎的桶。
        legacy = self.store.get_platform_setting(MODEL_CATALOG_SNAPSHOT_KEY)
        if isinstance(legacy, dict) and isinstance(legacy.get("by_mode"), dict):
            migrated: dict[str, Any] = {"by_mode": {}}
            for mode, per_engine in legacy["by_mode"].items():
                if not isinstance(per_engine, dict):
                    continue
                bucket = per_engine.get(self.engine)
                if isinstance(bucket, dict):
                    migrated["by_mode"][mode] = copy.deepcopy(bucket)
            return migrated
        return {"by_mode": {}}

    def _save_state(self, state: dict[str, Any], *, updated_by: str) -> None:
        self.store.set_platform_setting(
            self.storage_key,
            state,
            updated_by=updated_by,
        )

    @staticmethod
    def _bucket(state: dict[str, Any], mode: str, engine: str) -> dict[str, Any]:
        # engine 这维由 storage key 表达（每引擎一个 key），state 里只有 by_mode
        # 一层；engine 参数保留是为了让调用点不必改判据。
        by_mode = state.get("by_mode")
        if not isinstance(by_mode, dict):
            return {}
        bucket = by_mode.get(mode)
        return copy.deepcopy(bucket) if isinstance(bucket, dict) else {}

    @staticmethod
    def _put_bucket(state: dict[str, Any], mode: str, engine: str, snapshot: dict[str, Any]) -> None:
        by_mode = state.setdefault("by_mode", {})
        if not isinstance(by_mode, dict):
            by_mode = {}
            state["by_mode"] = by_mode
        snapshot["auth_mode"] = mode
        by_mode[mode] = snapshot

    @staticmethod
    def _matches_mode(snapshot: dict[str, Any], mode: str) -> bool:
        return infer_catalog_mode(snapshot.get("catalog")) == mode

    def _is_stale(self, snapshot: dict[str, Any]) -> bool:
        if snapshot.get("catalog") is None or bool(snapshot.get("stale")):
            return True
        expires_at = self._parse_time(snapshot.get("expires_at"))
        return expires_at is None or expires_at <= self._utc_now()

    def _utc_now(self) -> datetime:
        return self._now().astimezone(timezone.utc)

    @staticmethod
    def _parse_time(value: Any) -> datetime | None:
        try:
            parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
            return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
        except (TypeError, ValueError):
            return None

    @classmethod
    def _without_secrets(cls, value: Any) -> Any:
        secret_keys = {
            "api_key",
            "gateway_api_key",
            "codex_gateway_api_key",
            "token",
            "access_token",
            "auth_token",
            "secret",
            "credential",
            "password",
        }
        if isinstance(value, dict):
            return {
                key: cls._without_secrets(item)
                for key, item in value.items()
                if str(key).lower() not in secret_keys
            }
        if isinstance(value, list):
            return [cls._without_secrets(item) for item in value]
        return copy.deepcopy(value)
