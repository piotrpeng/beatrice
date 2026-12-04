"""团队空间分享链接（照 Multica share_link.go）：owner/admin 生成一条链接，有 Kwork 账号的人点开加入。

- ``POST   /team/v1/spaces/{id}/share-links``          ``{role: admin|member, expires_in: 小时数|null}``（owner/admin）；
  旧链接同时作废，一个空间只有一条有效链接
- ``GET    /team/v1/spaces/{id}/share-links``          有效且没过期的链接（owner/admin）
- ``DELETE /team/v1/spaces/{id}/share-links/{link_id}`` 撤销（owner/admin）
- ``GET    /team/v1/share-links/{code}``               加入前的预览：空间名、图标、谁发的、加入后的角色
- ``POST   /team/v1/share-links/join``                 ``{code}`` 加入；已是成员 409 ``team_already_member``
- ``GET    /team/join?code=``                          不带登录态的跳转页：聊天工具里点开后唤起桌面的
  ``kwork://team/join/<code>``

与 Multica 的差异（ADR-0024）：预览要登录（Kwork 只有桌面，打开链接的人已登录）；链接不能用来注册账号；
不搬 ``max_uses``（Multica 界面上也没有入口）；列表不给已过期的链接。
"""

from __future__ import annotations

import json
import re
import secrets
from datetime import timedelta
from typing import Any

from fastapi import APIRouter, Body, Depends, Query, Request
from fastapi.responses import HTMLResponse
from sqlalchemy import select, update
from sqlalchemy.orm import Session

from awb_cp import models as cm
from awb_cp.team import models as tm
from awb_cp.team.core import (
    ACTOR_MEMBER,
    ROLE_ADMIN,
    ROLE_MEMBER,
    USER_KIND_HUMAN,
    TeamConflict,
    TeamContext,
    TeamError,
    TeamNotFound,
    iso,
    new_id,
    now_dt,
    ok,
    parse_int,
    parse_iso,
    require_admin,
    user_dependency,
)
from awb_cp.team.spaces import insert_member, mark_onboarded, space_view

CODE_RE = re.compile(r"^[0-9a-f]{24}$")
#: 有效期上限 10 年；界面只给 24 小时 / 7 天 / 30 天 / 永不
MAX_EXPIRES_HOURS = 24 * 365 * 10


def _expired(link: tm.TeamShareLink) -> bool:
    expires = parse_iso(link.expires_at)
    return expires is not None and expires <= now_dt()


def join_url(ctx: TeamContext, code: str, request_base: str = "") -> str:
    """给人转发的链接：管理端「对外访问地址」优先，没填用这次请求进来的地址；都没有（工具调用）给桌面深链。"""
    base = ctx.service.public_base_url() or request_base.rstrip("/")
    return f"{base}/team/join?code={code}" if base else f"kwork://team/join/{code}"


def _link_view(link: tm.TeamShareLink, url: str) -> dict[str, Any]:
    return {"id": link.id, "space_id": link.space_id, "code": link.code, "url": url, "created_by": link.created_by,
            "role": link.role, "expires_at": link.expires_at, "use_count": link.use_count,
            "created_at": link.created_at}


def _usable(session: Session, code: str, *, lock: bool = False) -> tm.TeamShareLink:
    stmt = select(tm.TeamShareLink).where(tm.TeamShareLink.code == code.strip(),
                                          tm.TeamShareLink.is_active.is_(True))
    link = session.scalars(stmt.with_for_update() if lock else stmt).first() if code.strip() else None
    if link is None or _expired(link) or session.get(tm.TeamSpace, link.space_id) is None:
        raise TeamNotFound("share link not found or expired", "team_share_link_invalid")
    return link


def create_link(ctx: TeamContext, session: Session, space_id: str, actor_id: str, body: dict[str, Any],
                request_base: str = "") -> dict[str, Any]:
    require_admin(session, space_id, actor_id)
    role = str(body.get("role") or "")
    if role not in (ROLE_ADMIN, ROLE_MEMBER):
        raise TeamError("role must be admin or member", "team_role_invalid")
    raw = body.get("expires_in")
    hours = None if raw is None else parse_int(raw, "expires_in", lo=1, hi=MAX_EXPIRES_HOURS)
    # 同一事务里先作废旧链接再建新的（Multica 靠部分唯一索引兜底，MySQL 没有部分索引）
    session.execute(update(tm.TeamShareLink)
                    .where(tm.TeamShareLink.space_id == space_id, tm.TeamShareLink.is_active.is_(True))
                    .values(is_active=False))
    link = tm.TeamShareLink(id=new_id("tsl"), space_id=space_id, code=secrets.token_hex(12), created_by=actor_id,
                            role=role, expires_at=None if hours is None else iso(now_dt() + timedelta(hours=hours)),
                            use_count=0, is_active=True, created_at=iso())
    session.add(link)
    session.flush()
    return _link_view(link, join_url(ctx, link.code, request_base))


def list_links(ctx: TeamContext, session: Session, space_id: str, actor_id: str,
               request_base: str = "") -> list[dict[str, Any]]:
    require_admin(session, space_id, actor_id)
    rows = session.scalars(select(tm.TeamShareLink)
                           .where(tm.TeamShareLink.space_id == space_id, tm.TeamShareLink.is_active.is_(True))
                           .order_by(tm.TeamShareLink.created_at.desc())).all()
    return [_link_view(r, join_url(ctx, r.code, request_base)) for r in rows if not _expired(r)]


def revoke_link(session: Session, space_id: str, actor_id: str, link_id: str) -> dict[str, Any]:
    require_admin(session, space_id, actor_id)
    link = session.get(tm.TeamShareLink, link_id)
    if link is None or link.space_id != space_id:
        raise TeamNotFound("share link not found", "team_share_link_not_found")
    link.is_active = False
    return {"revoked": link_id}


def preview(session: Session, user_id: str, code: str) -> dict[str, Any]:
    link = _usable(session, code)
    space = session.get(tm.TeamSpace, link.space_id)
    creator = session.get(cm.User, link.created_by)
    member = session.get(tm.TeamMember, (link.space_id, user_id))
    view = {"space_name": space.name, "space_icon": space.icon, "role": link.role,
            "creator_name": (creator.display_name or creator.username) if creator else "",
            "already_member": member is not None}
    # 已是成员才给 id，让客户端直接进去；不是成员的人看不到内部 id（Multica 预览同样不带 workspace_id）
    if member is not None:
        view["space_id"] = link.space_id
    return view


def join(session: Session, user_id: str, code: str) -> dict[str, Any]:
    link = _usable(session, code, lock=True)
    user = session.get(cm.User, user_id)
    if user is None or user.kind != USER_KIND_HUMAN or not user.active:
        raise TeamNotFound("user not found", "team_user_not_found")
    if session.get(tm.TeamMember, (link.space_id, user_id)) is not None:
        raise TeamConflict("user is already a member", "team_already_member")
    link.use_count += 1
    member = insert_member(session, link.space_id, user, link.role, actor_type=ACTOR_MEMBER, actor_id=user_id)
    # 被拉进别人的空间就算进过 Team，照 Multica 加入时 MarkUserOnboarded
    mark_onboarded(session, user_id, iso())
    return {"member": member, "space": space_view(session.get(tm.TeamSpace, link.space_id), link.role)}


_JOIN_PAGE = """<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>加入 Kwork 团队空间</title>
<link rel="icon" href="/admin/favicon.svg" type="image/svg+xml">
<style>
body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;padding:48px 20px;color:#222;background:#f6f6f7}
main{max-width:380px;margin:0 auto;background:#fff;border-radius:12px;padding:28px;box-shadow:0 1px 3px rgba(0,0,0,.08)}
h1{font-size:20px;margin:0 0 8px}p{color:#666;font-size:14px;line-height:1.6;margin:0 0 16px}
a.btn{display:block;text-align:center;padding:10px;border-radius:8px;background:#1b63d9;color:#fff;font-size:15px;
text-decoration:none}
.brand{display:flex;align-items:center;gap:8px;margin-bottom:20px;font-weight:700}.brand img{display:block}
</style></head><body><main>
<div class="brand"><img src="/admin/favicon.svg" alt="" width="32" height="32">Kwork</div>
<h1>加入团队空间</h1>
__BODY__
</main>__SCRIPT__</body></html>"""


def join_page(code: str) -> str:
    if not CODE_RE.match(code):
        body = "<p>链接不完整。请回到聊天里重新复制完整的邀请链接。</p>"
        return _JOIN_PAGE.replace("__BODY__", body).replace("__SCRIPT__", "")
    deep = f"kwork://team/join/{code}"
    body = (f'<p>有人邀请你加入 Kwork 的团队空间。点下面的按钮在 Kwork 里打开，确认后加入。</p>'
            f'<a class="btn" href="{deep}">在 Kwork 中打开</a>'
            f'<p style="margin-top:16px">点了没反应？在聊天工具里选「用默认浏览器打开」这条链接，浏览器问要不要打开 '
            f'Kwork 时选允许。还没装 Kwork 的先装好再点。</p>')
    script = f"<script>location.href = {json.dumps(deep)};</script>"
    return _JOIN_PAGE.replace("__BODY__", body).replace("__SCRIPT__", script)


def register(router: APIRouter, ctx: TeamContext) -> None:
    current_user = user_dependency(ctx)

    @router.post("/v1/spaces/{space_id}/share-links")
    def create_share_link(space_id: str, request: Request, body: dict[str, Any] = Body(default_factory=dict),
                          user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(create_link(ctx, session, space_id, user["id"], body, str(request.base_url)))

    @router.get("/v1/spaces/{space_id}/share-links")
    def list_share_links(space_id: str, request: Request, user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(list_links(ctx, session, space_id, user["id"], str(request.base_url)))

    @router.delete("/v1/spaces/{space_id}/share-links/{link_id}")
    def revoke_share_link(space_id: str, link_id: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(revoke_link(session, space_id, user["id"], link_id))

    @router.get("/v1/share-links/{code}")
    def share_link_preview(code: str, user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(preview(session, user["id"], code))

    @router.post("/v1/share-links/join")
    def join_by_share_link(body: dict[str, Any] = Body(default_factory=dict), user: dict = Depends(current_user)):
        with ctx.session() as session:
            return ok(join(session, user["id"], str(body.get("code") or "")))

    @router.get("/join", response_class=HTMLResponse)
    def share_link_page(code: str = Query(default="")) -> Any:
        return HTMLResponse(join_page(code.strip()))
