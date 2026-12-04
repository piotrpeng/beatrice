from __future__ import annotations

import hmac
from dataclasses import dataclass

from typing import Callable

from fastapi import Header, HTTPException, Request

from awb_common.node_tokens import NodeTokenError, NodeTokenVerifier
from awb_common.store.base import Store
from awb_common.store.types import AuthContext


@dataclass
class RequestAuth:
    ctx: AuthContext


def extract_bearer(authorization: str | None) -> str | None:
    if not authorization:
        return None
    parts = authorization.split(None, 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        return None
    token = parts[1].strip()
    return token or None


def authenticate(
    store: Store,
    admin_token: str,
    authorization: str | None,
    *,
    allow_admin: bool = True,
    allow_workspace: bool = False,
    node_id: str | None = None,
    node_token_verifier: NodeTokenVerifier | None = None,
    projection_revision: Callable[[str], int | None] | None = None,
    projection_epoch: Callable[[str], int | None] | None = None,
) -> AuthContext:
    token = extract_bearer(authorization)
    if not token:
        raise HTTPException(status_code=401, detail={"error": "missing bearer token", "code": "auth_required"})

    if allow_admin and admin_token and secrets_equal(token, admin_token):
        return AuthContext(kind="admin")

    if node_id and node_token_verifier is not None:
        actor_id = ""
        try:
            claims = node_token_verifier.verify_access_token(token, node_id=node_id)
        except NodeTokenError:
            claims = None
        if claims is None and allow_workspace:
            try:
                claims = node_token_verifier.verify_workspace_token(token, node_id=node_id)
                actor_id = str(claims["actor"])
            except NodeTokenError:
                claims = None
        if claims is not None:
            user_id = str(claims["sub"])
            if projection_revision is not None:
                revision = projection_revision(user_id)
                if revision is None or revision != int(claims["assignment_revision"]):
                    raise HTTPException(
                        status_code=401,
                        detail={"error": "user assignment changed", "code": "auth_assignment_stale"},
                    )
            if projection_epoch is not None:
                epoch = projection_epoch(user_id)
                # 登出 / 改密码 / 停用会把这个人属下的票整体作废。节点票是签名票、
                # 没有吊销名单，只能拿这个计数对账：票的代数比本地投影旧 = 已撤销。
                # 票比投影新只说明投影还没同步到（控制面只按当前代数签票），照常放行，
                # 否则刚改完密码重新登录的人要被拒到下一次心跳。
                # None / 0 = 本节点还没有此人的投影、或是没有代数的旧格式投影，按撤销
                # 处理（fail-closed）：否则刚被摘掉投影的账号还能拿旧票接着用。
                if not epoch or int(claims["session_epoch"]) < int(epoch):
                    raise HTTPException(
                        status_code=401,
                        detail={"error": "session was revoked", "code": "auth_session_revoked"},
                    )
            operator = store.get_operator(user_id) or store.get_operator_by_name(user_id)
            if operator is None or not operator.active:
                raise HTTPException(
                    status_code=401,
                    detail={"error": "user projection unavailable", "code": "auth_user_unavailable"},
                )
            return AuthContext(kind="operator", operator=operator, actor_id=actor_id)

    raise HTTPException(
        status_code=401,
        detail={"error": "invalid node access token", "code": "auth_token_invalid"},
    )


def secrets_equal(a: str, b: str) -> bool:
    # 空串不算相等：两边都取不到凭证时不能因为 "" == "" 就放行。
    if not a or not b:
        return False
    return hmac.compare_digest(a.encode("utf-8"), b.encode("utf-8"))


def require_operator(ctx: AuthContext) -> AuthContext:
    if ctx.kind != "operator" or ctx.operator is None:
        raise HTTPException(
            status_code=403,
            detail={"error": "operator access token required", "code": "auth_operator_required"},
        )
    return ctx


def require_admin(ctx: AuthContext) -> AuthContext:
    if ctx.kind != "admin":
        raise HTTPException(
            status_code=403,
            detail={"error": "admin token required", "code": "auth_admin_required"},
        )
    return ctx


async def auth_dependency(request: Request, authorization: str | None = Header(default=None)) -> AuthContext:
    # 节点把投影存在 app.state.projections；控制面没有这个东西。取不到就不传，
    # 但绝不在这里「少校验一项」——认证口径只能有一份，见 authenticate。
    projections = getattr(request.app.state, "projections", None)
    return authenticate(
        request.app.state.store,
        request.app.state.admin_token,
        authorization,
        allow_admin=request.app.state.role != "execution-node",
        node_id=getattr(request.app.state, "node_id", None),
        node_token_verifier=getattr(request.app.state, "node_token_verifier", None),
        projection_revision=getattr(projections, "revision", None),
        projection_epoch=getattr(projections, "epoch", None),
    )
