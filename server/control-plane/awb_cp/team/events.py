"""第 5 项：实时推送，照 Multica realtime hub：事件只在内存里推，不落库、不回放。

桌面主进程开一条 SSE：``GET /team/v1/events``（Bearer 节点票）。

- 首帧 ``{"type": "ready"}``；之后每帧 ``data: {type, space_id, user_id, payload, actor_type, actor_id, created_at}``；
  15 秒一次 ``: ping`` 保活
- 连接进自己的用户房间和所在团队空间的房间（见 ``core.EventHub``）：团队空间事件发给房间里的成员，
  个人事件（``user_id``）只发给本人；成员变动（加入 / 移出空间）实时更新房间
- 事务提交之后才推送；每条连接的待发队列有上限，读不过来就断开
- 没有序号和回放：断线重连后客户端全量刷新（主进程重连成功后向渲染进程发 ``reset``）
"""

from __future__ import annotations

import asyncio
import time
from typing import Any

from fastapi import APIRouter, Header, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import select

from awb_common import json_codec
from awb_cp.models import User, UserNodeAssignment
from awb_cp.team.core import (
    TeamContext, TeamError, authenticate_node, authenticate_user, error_response, iso, ok, user_space_ids,
)

KEEPALIVE_SEC = 15.0
#: 每隔这么久重验一次登录态（失效就断开），并按库重对一次空间房间，兜底没发定向事件的成员变动（如账号被删）
RECHECK_SEC = 60.0


def load_spaces(ctx: TeamContext, user_id: str) -> set[str]:
    with ctx.session() as session:
        return set(user_space_ids(session, user_id))


def _frame(data: dict[str, Any]) -> bytes:
    return b"data: " + json_codec.dump_bytes(data) + b"\n\n"


class MeteredUsers(BaseModel):
    user_ids: list[str] = Field(min_length=1, max_length=128)


def register(router: APIRouter, ctx: TeamContext) -> None:
    @router.post("/node/v1/usage-changed")
    def usage_changed(body: MeteredUsers, request: Request, authorization: str | None = Header(default=None)) -> dict:
        node_id = authenticate_node(ctx, request, authorization)
        if any(not user_id.strip() or len(user_id) > 64 for user_id in body.user_ids):
            raise TeamError("invalid user id", "invalid_request")
        with ctx.session() as session:
            users = session.scalars(
                select(User.id).join(UserNodeAssignment, UserNodeAssignment.user_id == User.id).where(
                    UserNodeAssignment.node_id == node_id, User.id.in_(body.user_ids), User.kind == "human", User.active.is_(True),
                )
            ).all()
        # The node has already committed the ledger. Only a private invalidation crosses the wire.
        from awb_cp.node_usage import access, leader_key

        stamp = iso()
        events = [{"type": "personal_usage:changed", "user_id": user_id, "created_at": stamp}
                  for user_id in users]
        leader = ctx.store.get_platform_setting(leader_key(node_id))
        permitted = access(ctx.service, {"id": leader})["node"] if users and isinstance(leader, str) else None
        if permitted and permitted["id"] == node_id:
            events.append({"type": "node_usage:changed", "user_id": leader, "created_at": stamp})
        ctx.hub.deliver(events)
        if users and (admin_events := getattr(request.app.state, "admin_events", None)) is not None:
            admin_events.publish(("quota", None), ("usage", None))
        return ok({})

    @router.get("/v1/events")
    async def stream_events(request: Request, authorization: str | None = Header(default=None)) -> Any:
        try:
            user = await asyncio.to_thread(authenticate_user, ctx, authorization)
        except TeamError as error:
            return error_response(error)
        uid = user["id"]
        # 先入用户房间再读空间，这之间的成员变动由下面的定期对齐补上
        sub = ctx.hub.subscribe(uid, asyncio.get_running_loop())
        try:
            ctx.hub.set_spaces(sub, await asyncio.to_thread(load_spaces, ctx, uid))
        except BaseException:
            ctx.hub.unsubscribe(sub)
            raise

        async def gen() -> Any:
            try:
                yield _frame({"type": "ready"})
                checked = time.monotonic()
                while not sub.dropped:
                    if await request.is_disconnected():
                        return
                    # 按时间复验，不按空闲：空间一直有事件时也照样到点就验
                    if time.monotonic() - checked >= RECHECK_SEC:
                        try:  # 建连之后账号停用 / 会话被撤销 / 票过期：断开，客户端重连时自然被拒
                            await asyncio.to_thread(authenticate_user, ctx, authorization)
                        except TeamError:
                            return
                        ctx.hub.set_spaces(sub, await asyncio.to_thread(load_spaces, ctx, uid))
                        checked = time.monotonic()
                    try:
                        event = await asyncio.wait_for(sub.queue.get(), KEEPALIVE_SEC)
                    except asyncio.TimeoutError:
                        yield b": ping\n\n"
                        continue
                    yield _frame(event)
            finally:
                ctx.hub.unsubscribe(sub)

        return StreamingResponse(
            gen(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )
