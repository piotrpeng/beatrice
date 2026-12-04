"""Route an employee's host MCP to the desktop that initiated this run."""

from __future__ import annotations

import asyncio
import re
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Any, Iterator

from fastapi import APIRouter, Body, Header, Request

from awb_cp.team import models as tm
from awb_cp.team.core import (
    TeamContext, TeamError, TeamForbidden, TeamNotFound, authenticate_node, authenticate_user,
    new_token, ok, sha256_hex,
)

_HEADER = "x-kwork-host-device"
_KEY = re.compile(r"[0-9a-f]{64}")
_BINDING = "desktop_host"
_request_device: ContextVar[tuple[str, str] | None] = ContextVar("team_host_device", default=None)
_LIST = "tools/list"
_CALL = "tools/call"
_FILE_TOOLS = {"host_upload": "read", "host_download": "write"}


async def bind_request(request: Request):
    """Only the authenticated desktop account can contribute a device to a new run."""
    raw = request.headers.get(_HEADER, "")
    if not _KEY.fullmatch(raw) or not request.url.path.startswith("/team/v1/"):
        yield
        return
    ctx = request.app.state.team
    user = await asyncio.to_thread(authenticate_user, ctx, request.headers.get("authorization"))
    with_device = _request_device.set((user["id"], sha256_hex(raw)))
    try:
        yield
    finally:
        _request_device.reset(with_device)


def device_for(user_id: str | None) -> str | None:
    if device := _request_device.get():
        if device[0] == user_id:
            return device[1]
    return None


def attach_to_context(context: dict, user_id: str | None) -> str | None:
    context.pop(_BINDING, None)
    if device := device_for(user_id):
        context[_BINDING] = device
    return device


def bound_device(run: tm.TeamRun) -> str | None:
    return (run.context_json or {}).get(_BINDING)


@contextmanager
def restore_device(user_id: str, device: str | None) -> Iterator[None]:
    """Restore an authenticated binding saved with a Solo token or deferred input."""
    state = _request_device.set((user_id, device) if device and _KEY.fullmatch(device) else None)
    try:
        yield
    finally:
        _request_device.reset(state)


@dataclass
class Call:
    run_id: str
    run_token: str
    node_id: str
    target: tuple[str, str]
    method: str
    params: dict
    result: asyncio.Future
    delivered: bool = False
    prepared: bool = False


@dataclass
class Device:
    waiting: asyncio.Event = field(default_factory=asyncio.Event)
    pending: set[str] = field(default_factory=set)
    poll: bool = False
    seen: float = 0


def register(router: APIRouter, ctx: TeamContext) -> None:
    calls: dict[str, Call] = {}
    devices: dict[tuple[str, str], Device] = {}

    def current_target() -> tuple[str, str]:
        if (target := _request_device.get()) is None:
            raise TeamForbidden("当前桌面没有有效的设备标识。请重新登录 Kwork。", "host_device_required")
        return target

    def validate(run_token: str, node_id: str) -> tuple[tm.TeamRun, tuple[str, str]]:
        from awb_cp.team.runs import ACTIVE

        with ctx.session() as session:
            ident = ctx.services["runs"].resolve_token(session, run_token)
            run = session.get(tm.TeamRun, ident.run_id)
            if run.node_id != node_id or run.status not in ACTIVE:
                raise TeamForbidden("本次运行已停止或执行节点已变更。", "host_run_unavailable")
            employee = session.get(tm.TeamEmployee, run.employee_id)
            if employee is None or not employee.host_enabled:
                raise TeamForbidden("数字员工的「本机命令执行」已关闭。请在员工能力中开启后重试。", "host_employee_disabled")
            device = bound_device(run)
            if not device or not run.originator_user_id:
                raise TeamForbidden("本次运行没有发起设备。请在 Kwork 桌面发起一次新运行。", "host_device_required")
            session.expunge(run)
            return run, (run.originator_user_id, device)

    def own_call(call_id: str) -> Call:
        call = calls.get(call_id)
        if call is None or call.target != current_target() or not call.delivered or call.result.done():
            raise TeamNotFound("本机工具请求已结束。请从当前运行重新发起调用。", "host_call_unavailable")
        return call

    @router.post("/v1/desktop-host/poll")
    async def poll() -> Any:
        target = current_target()
        now = asyncio.get_running_loop().time()
        for key, device in list(devices.items()):
            if not device.poll and not device.pending and now - device.seen > 60:
                del devices[key]
        device = devices.setdefault(target, Device())
        if device.poll:
            raise TeamError("这台电脑已有一个本机工具连接。", "host_device_busy", status=409)
        device.poll = True
        try:
            if not device.pending:
                device.waiting.clear()
                try:
                    await asyncio.wait_for(device.waiting.wait(), 20)
                except TimeoutError:
                    return ok(None)
            while device.pending:
                call_id = device.pending.pop()
                if call := calls.get(call_id):
                    call.delivered = True
                    return ok({"id": call_id, "runId": call.run_id, "method": call.method, "params": call.params})
            return ok(None)
        finally:
            device.poll = False
            device.seen = asyncio.get_running_loop().time()

    @router.post("/v1/desktop-host/{call_id}/prepare")
    async def prepare(call_id: str) -> Any:
        call = own_call(call_id)
        if call.method != _CALL or call.prepared:
            raise TeamForbidden("本机工具请求不能重复准备。", "host_call_unavailable")
        run, target = await asyncio.to_thread(validate, call.run_token, call.node_id)
        if target != call.target or calls.get(call_id) is not call or call.prepared:
            raise TeamForbidden("本机工具请求已失效。", "host_call_unavailable")
        call.prepared = True
        name = call.params.get("name")
        if name not in _FILE_TOOLS:
            return ok(None)
        args = call.params.get("arguments", {})
        path = args.get("serverPath")
        if not isinstance(path, str) or not path.strip() or "\x00" in path or len(path) > 4096:
            raise TeamError("需要有效的 Server 文件路径。", "host_path_invalid")
        node = await asyncio.to_thread(ctx.store.get_node, call.node_id)
        if not node:
            raise TeamError("本次运行的执行节点已不可用。", "host_node_unavailable", status=503)
        token, _ = ctx.signer.issue_desktop_host_file_token(
            user_id=run.employee_id, node_id=call.node_id, run_id=run.id, call_id=call_id,
            path=path, mode=_FILE_TOOLS[name], overwrite=args.get("overwrite") is True, ttl_seconds=540,
        )
        return ok({"url": node["public_url"], "token": token})

    @router.post("/v1/desktop-host/{call_id}/result")
    async def result(call_id: str, body: dict = Body()) -> Any:
        call = own_call(call_id)
        value = body.get("result")
        if not isinstance(value, dict):
            raise TeamError("本机工具返回的数据格式有误。", "host_result_invalid")
        if call.method == _CALL and not call.prepared and value.get("isError") is not True:
            raise TeamForbidden("本机工具请求尚未完成准备。", "host_call_not_prepared")
        call.result.set_result(value)
        return ok(None)

    @router.post("/node/v1/desktop-host")
    async def request_host(request: Request, body: dict = Body(),
                           authorization: str | None = Header(default=None)) -> Any:
        node_id = await asyncio.to_thread(authenticate_node, ctx, request, authorization)
        token = body.get("token")
        method = body.get("method")
        params = body.get("params", {})
        if not isinstance(token, str) or method not in (_LIST, _CALL) or not isinstance(params, dict):
            raise TeamError("本机工具请求参数有误。", "host_request_invalid")
        if method == _CALL and (not isinstance(params.get("name"), str)
                                or not isinstance(params.get("arguments", {}), dict)):
            raise TeamError("本机工具请求参数有误。", "host_request_invalid")
        run, target = await asyncio.to_thread(validate, token, node_id)
        loop = asyncio.get_running_loop()
        device = devices.get(target)
        if device is None or (not device.poll and loop.time() - device.seen > 30):
            raise TeamError("发起设备当前离线。请在那台电脑上打开 Kwork 后重试。", "host_device_offline", status=503)
        if any(call.target == target and call.method == method for call in calls.values()):
            raise TeamError("发起设备正在处理另一个本机工具请求。请稍后重试。", "host_device_busy", status=409)
        call_id = new_token("hcr")
        call = Call(run.id, token, node_id, target, method, params, loop.create_future())
        calls[call_id] = call
        device.pending.add(call_id)
        device.waiting.set()
        try:
            value = await asyncio.wait_for(call.result, 30 if method == _LIST else 575)
            if method == _LIST and value.get("isError") is True:
                content = value.get("content")
                message = content[0].get("text") if isinstance(content, list) and content and isinstance(content[0], dict) else None
                raise TeamError(message or "本机工具当前无法提供工具列表。", "host_tools_unavailable", status=503)
            return ok(value)
        except TimeoutError:
            raise TeamError("发起设备未在时限内返回本机工具结果。请检查电脑上的确认提示。", "host_timeout", status=504)
        finally:
            device.pending.discard(call_id)
            calls.pop(call_id, None)
