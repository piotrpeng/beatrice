"""Team 模式（团队空间 + 数字员工协作）。挂载入口见 :func:`mount_team`。

路由前缀：
- ``/team/v1/...``       桌面用户（Bearer 节点票）
- ``/team/node/v1/...``  执行节点（Bearer 节点凭证 + X-Node-Id）
- ``/team/hooks/...``    外部回调（自动化 Webhook、GitLab），各自 token 鉴权
"""

from __future__ import annotations

import importlib
import os
from contextlib import asynccontextmanager
from typing import Any

from fastapi import APIRouter, Depends, FastAPI, Request

from awb_cp.team.core import TeamContext, TeamError, error_response

#: 每个领域一个模块，各自 ``register(router, ctx)``。顺序无关。
MODULES = (
    "blobs",
    "spaces",
    "guests",
    "share_links",
    "employees",
    "projects",
    "project_files",
    "issues",
    "issue_views",
    "comments",
    "source_context",
    "issue_extras",
    "events",
    "desktop_host",
    "runs",
    "prompts",
    "tools",
    "solo_tokens",
    "triggers",
    "skills",
    "mcp",
    "squads",
    "workflows",
    "quick_actions",
    "chat",
    "chat_native",
    "chat_wakeups",
    "autopilots",
    "wakeups",
    "inbox",
    "issue_unread",
    "usage",
    "vcs",
    # 追加建设项 24–32（ADR-0026）
    "handoff",
    "delegation",
    "node_gc",
    "revisions",
    "goals",
    "goal_engine",
    "merge_requests",
    "templates",
    "quota",
    # 聊天工具渠道（ADR-0043）
    "channels",
)


def mount_team(app: FastAPI, ctx: TeamContext, *, start_jobs: bool | None = None) -> TeamContext:
    from awb_cp.team.desktop_host import bind_request

    router = APIRouter(prefix="/team", dependencies=[Depends(bind_request)])
    for name in MODULES:
        importlib.import_module(f"awb_cp.team.{name}").register(router, ctx)
    from awb_cp import feedback_updates

    feedback_updates.register(router, ctx)
    app.include_router(router)

    async def _team_error(_request: Request, error: Exception) -> Any:
        assert isinstance(error, TeamError)
        return error_response(error)

    app.add_exception_handler(TeamError, _team_error)
    app.state.team = ctx
    if start_jobs is None:
        start_jobs = os.environ.get("AWB_TEAM_JOBS", "1") != "0"
    if start_jobs:
        previous_lifespan = app.router.lifespan_context

        @asynccontextmanager
        async def lifespan(application: FastAPI):
            async with previous_lifespan(application) as state:
                ctx.jobs.start()
                try:
                    yield state
                finally:
                    ctx.jobs.stop()

        app.router.lifespan_context = lifespan
    return ctx
