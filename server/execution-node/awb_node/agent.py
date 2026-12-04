from __future__ import annotations

import asyncio
import logging
import os
import urllib.error
import urllib.request
import uuid
from typing import Any, Callable

from awb_common import json_codec
from awb_common import node_ops
from awb_node.node_credential import resolve_credential

log = logging.getLogger("awb.node-agent")


class NodeAgentError(RuntimeError):
    """``status`` / ``code`` / ``detail`` 在控制面回了 HTTP 错误时才有，调用方据此转述原因。"""

    status: int | None = None
    code: str = ""
    detail: str = ""


def post_json(url: str, payload: dict[str, Any], credential: str, *, timeout: float = 10.0) -> dict[str, Any]:
    body = json_codec.dump_bytes(payload)
    request = urllib.request.Request(
        url,
        data=body,
        headers={
            "Authorization": f"Bearer {credential}",
            "Content-Type": "application/json",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read()
    except urllib.error.HTTPError as e:
        error = NodeAgentError(f"control plane returned HTTP {e.code}")
        error.status = e.code
        try:
            detail = json_codec.loads(e.read())
            error.code = str(detail.get("code") or "")
            error.detail = str(detail.get("error") or "")
        except (ValueError, AttributeError, OSError):
            pass
        raise error from e
    except urllib.error.URLError as e:
        raise NodeAgentError(f"control plane unavailable: {e.reason}") from e
    if not raw:
        return {}
    result = json_codec.loads(raw)
    if not isinstance(result, dict):
        raise NodeAgentError("control plane returned invalid JSON")
    return result


class NodeAgent:
    def __init__(
        self,
        settings: Any,
        *,
        snapshot: Callable[[], dict[str, Any]],
        usage_overview: Callable[..., dict[str, Any]] | None = None,
        usage_compaction: Callable[[], dict[str, Any]] | None = None,
        apply_runtime_config: Callable[[dict[str, Any]], dict[str, Any]] | None = None,
        projection_upsert: Callable[[dict[str, Any]], Any] | None = None,
        projection_reconcile: Callable[[set[str]], Any] | None = None,
        projection_batch: Callable[[list[dict[str, Any]]], Any] | None = None,
        apply_engine_update: Callable[[dict[str, Any]], Any] | None = None,
        engine_update_progress: Callable[[], dict[str, Any]] | None = None,
        transport: Callable[[str, dict[str, Any], str], dict[str, Any]] = post_json,
        heartbeat_interval: float | None = None,
    ) -> None:
        self.settings = settings
        self.snapshot = snapshot
        self.usage_overview = usage_overview
        self.usage_compaction = usage_compaction
        self.apply_runtime_config = apply_runtime_config
        self.projection_upsert = projection_upsert
        self.projection_reconcile = projection_reconcile
        self.projection_batch = projection_batch
        self._response_lock = asyncio.Lock()
        self.apply_engine_update = apply_engine_update
        self.engine_update_progress = engine_update_progress
        self.readiness: Callable[[], bool] | None = None
        self._boot_id = uuid.uuid4().hex
        self.transport = transport
        self.heartbeat_interval = float(
            heartbeat_interval
            if heartbeat_interval is not None
            else getattr(settings, "node_heartbeat_interval_sec", 15.0)
        )
        self.last_response: dict[str, Any] | None = None
        self.config_revision = 0
        self.config_sync_status = "pending"
        self.config_sync_error: str | None = None
        self._task: asyncio.Task[None] | None = None
        self._compliance_task: asyncio.Task[None] | None = None
        self._compliance_revision: str | None = None
        self._engine_reconcile_keys: set[str] = set()
        self._stop = asyncio.Event()

    def _identity(self) -> dict[str, Any]:
        return {
            "node_id": str(getattr(self.settings, "node_id", "") or ""),
            "name": str(getattr(self.settings, "node_name", "") or ""),
            "public_url": str(getattr(self.settings, "node_public_url", "") or ""),
            "management_url": str(getattr(self.settings, "node_management_url", "") or ""),
            # 镜像构建时写入（export-release.sh 传发行版号，lab 为 lab）；源码直跑没有就报 dev。
            "server_version": os.environ.get("AWB_SERVER_VERSION") or "dev",
        }

    def _url(self, path: str) -> str:
        base = str(getattr(self.settings, "control_plane_url", "") or "").rstrip("/")
        if not base:
            raise NodeAgentError("control_plane_url is not configured")
        return f"{base}{path}"

    def _credential(self) -> str:
        """本机凭证。env 优先，没有就用（或生成）数据目录里那份。"""
        return resolve_credential(self.settings, log=log)

    def _apply_projections(self, response: dict[str, Any]) -> None:
        if self.projection_upsert is None and self.projection_batch is None:
            return
        payload = response.get("result") if isinstance(response.get("result"), dict) else response
        projections = payload.get("user_projections") if isinstance(payload, dict) else None
        if not isinstance(projections, list):
            return
        if self.projection_batch is not None:
            self.projection_batch(projections)
            return
        active_user_ids: set[str] = set()
        for projection in projections:
            if not isinstance(projection, dict):
                continue
            user_id = str(projection.get("user_id") or "")
            if user_id:
                active_user_ids.add(user_id)
            try:
                self.projection_upsert(projection)
            except Exception as error:  # noqa: BLE001
                log.warning("user projection upsert failed for %s: %s", user_id or "unknown", error)
        if self.projection_reconcile is not None:
            self.projection_reconcile(active_user_ids)

    async def _apply_response(self, response: dict[str, Any]) -> None:
        # Shield the entire serialized application: cancellation cannot release
        # the lock while a synchronous worker is still mutating local state.
        application = asyncio.create_task(self._apply_response_serialized(response))
        try:
            await asyncio.shield(application)
        except asyncio.CancelledError:
            while not application.done():
                try:
                    await asyncio.shield(application)
                except asyncio.CancelledError:
                    continue
            application.result()
            raise

    async def _apply_response_serialized(self, response: dict[str, Any]) -> None:
        async with self._response_lock:
            await self._apply_response_locked(response)

    async def _apply_response_locked(self, response: dict[str, Any]) -> None:
        await asyncio.to_thread(self._apply_projections, response)
        payload = response.get("result") if isinstance(response.get("result"), dict) else response
        desired_engine = payload.get("engine_update") if isinstance(payload, dict) else None
        if self.apply_engine_update is not None and isinstance(desired_engine, dict):
            generation = int(desired_engine.get("generation") or 0)
            targets = desired_engine.get("targets") if isinstance(desired_engine.get("targets"), dict) else {}
            if generation and targets:
                for engine, version in targets.items():
                    if engine in {"claude", "codex"} and version:
                        key = f"{generation}:{engine}:{version}"
                        if key in self._engine_reconcile_keys:
                            continue
                        self._engine_reconcile_keys.add(key)
                        asyncio.create_task(
                            self._run_engine_update(
                                {"engine": engine, "version": str(version), "task_id": f"{generation}:{engine}"}, key,
                            ),
                            name=f"engine-update-{engine}-{generation}",
                        )
        desired = payload.get("runtime_config") if isinstance(payload, dict) else None
        revision = int((desired or {}).get("revision") or 0) if isinstance(desired, dict) else 0
        if revision <= self.config_revision or self.apply_runtime_config is None:
            return
        try:
            await asyncio.to_thread(self.apply_runtime_config, dict(desired.get("settings") or {}))
        except Exception as error:
            self.config_sync_status = "failed"
            self.config_sync_error = str(error)[:2000]
            return
        self.config_revision = revision
        self.config_sync_status = "applied"
        self.config_sync_error = None

    @staticmethod
    def _payload(response: dict[str, Any]) -> dict[str, Any]:
        payload = response.get("result") if isinstance(response.get("result"), dict) else response
        return payload if isinstance(payload, dict) else {}

    async def _run_engine_update(self, payload: dict[str, Any], key: str) -> None:
        if self.apply_engine_update is None:
            return
        try:
            await asyncio.to_thread(self.apply_engine_update, payload)
        except Exception as error:  # noqa: BLE001
            code = getattr(error, "code", None)
            retry = code in node_ops.ENGINE_UPDATE_RETRYABLE
            log.warning(
                "engine update reconcile failed engine=%s code=%s: %s%s", payload.get("engine"), code, error,
                f" (retry in {node_ops.ENGINE_UPDATE_RETRY_SEC // 60} min)" if retry else "",
            )
            if retry:
                # 网络类失败过一会儿自动再试同一轮目标；其余（手工指定二进制、版本非法等）重试也不会好。
                asyncio.get_running_loop().call_later(node_ops.ENGINE_UPDATE_RETRY_SEC, self._engine_reconcile_keys.discard, key)

    async def register_once(self) -> dict[str, Any]:
        response = await asyncio.to_thread(
            self.transport,
            self._url("/node/register"),
            self._identity(),
            self._credential(),
        )
        await self._apply_response(response)
        self.last_response = response
        return response

    def notify_compliance_changed(self) -> None:
        if not getattr(self.settings, "control_plane_url", ""):
            return
        self._compliance_revision = uuid.uuid4().hex
        if self._compliance_task is None or self._compliance_task.done():
            self._compliance_task = asyncio.create_task(self._send_compliance_notice())

    async def _send_compliance_notice(self) -> None:
        sent = None
        while sent != self._compliance_revision:
            sent = self._compliance_revision
            try:
                await asyncio.to_thread(
                    self.transport, self._url("/node/compliance-changed"),
                    {"node_id": self._identity()["node_id"], "revision": sent},
                    self._credential(),
                )
            except Exception:  # noqa: BLE001 — 下次心跳带最新版本，控制面按版本去重
                log.warning("could not notify control plane of new compliance records", exc_info=True)
                return

    def _build_heartbeat_payload(self) -> dict[str, Any]:
        """采集一次心跳负载。**同步函数，只能在线程里调**，见 heartbeat_once。

        用量生命周期顺路推进（A1/A4a）：封闭日的 turns / compliance_hits 在这里
        分批汇总并清理。调用廉价（两次索引查 + 最多一批天），失败只记日志——
        明细晚点再收不丢数据，心跳不能因为它断。
        """
        if self.usage_compaction is not None:
            try:
                self.usage_compaction()
            except Exception:  # noqa: BLE001 —— 生命周期推进失败不影响心跳
                log.warning("usage compaction failed", exc_info=True)
        metadata: dict[str, Any] = {"engine_update": self.engine_update_progress() if self.engine_update_progress else {}}
        if self.readiness is not None:
            metadata["deployment_ready"] = self.readiness()
            metadata["deployment_boot_id"] = self._boot_id
        if self._compliance_revision:
            metadata["compliance_revision"] = self._compliance_revision
        return {
            **self._identity(),
            "resources": self.snapshot(),
            "config_revision": self.config_revision,
            "config_sync_status": self.config_sync_status,
            "config_sync_error": self.config_sync_error,
            # 引擎更新由节点按心跳里的目标版本自己执行，进度也只从这里回到控制面。
            "metadata": metadata,
        }

    async def heartbeat_once(self) -> dict[str, Any]:
        # 采集必须离开事件循环。资源快照是同步重活——按 operator 逐个扫 /proc 求
        # 进程树、每分钟还要 walk 一遍各人的工作区算磁盘用量。心跳跑在事件循环的
        # 一个 task 上，而本节点所有 WebSocket（cc-mgr / codex / 终端 / 文件监视）
        # 都在同一个循环里，直接调就是每 15 秒把所有流式输出卡住一次。
        payload = await asyncio.to_thread(self._build_heartbeat_payload)
        response = await asyncio.to_thread(
            self.transport,
            self._url("/node/heartbeat"),
            payload,
            self._credential(),
        )
        await self._apply_response(response)
        self.last_response = response
        return response

    async def start(self) -> None:
        if self._task is not None and not self._task.done():
            return
        self._stop.clear()
        self._task = asyncio.create_task(self._run(), name="awb-node-heartbeat")

    async def stop(self) -> None:
        self._stop.set()
        tasks = [task for task in (self._task, self._compliance_task) if task is not None]
        self._task = self._compliance_task = None
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    async def _run(self) -> None:
        registered = False
        while not self._stop.is_set():
            try:
                if not registered:
                    await self.register_once()
                    registered = True
                await self.heartbeat_once()
            except Exception as e:
                registered = False
                log.warning("node registration or heartbeat failed: %s", e)
            try:
                await asyncio.wait_for(self._stop.wait(), timeout=max(1.0, self.heartbeat_interval))
            except asyncio.TimeoutError:
                pass
