"""kwork_image：Claude 会话经节点用 Codex 订阅生图。

Codex 自带生图工具；Claude 没有。``awb-image-mcp.py`` 以 operator 身份跑在沙箱里，经回环
``/internal/image/generate`` 让节点代发请求，ChatGPT token 始终留在节点，operator 碰不到。
读参考图、写结果图都在 MCP 那一侧做，这里不替 operator 碰文件。

令牌绑定 operator（节点凭证派生的 HMAC），只能走回环、只能生图，所以不设过期也不用吊销；
节点凭证一换全部失效，下一次起会话重写。

端点与请求形状照 Codex 的独立出图接口，与桌面 ``codexImageClient.ts`` 同一份协议。
"""

from __future__ import annotations

import hashlib
import hmac
import logging
import os
import urllib.error
import urllib.request
import uuid
from pathlib import Path
from typing import Any

from awb_common import json_codec
from awb_common.engine import ENGINE_CODEX, codex_auth, engine_auth, subscription_pool
from awb_common.ownership import chown_fd_to_operator, open_operator_dir, write_operator_file
from awb_common.quota import token as token_quota
from awb_common.store.base import Store
from awb_common.store.types import Operator
from awb_node.node_credential import resolve_credential

log = logging.getLogger("awb.image_tool")

MCP_SERVER = "kwork_image"
MCP_SCRIPT = "/opt/awb/libexec/awb-image-mcp.py"

IMAGE_MODEL = "gpt-image-2"
CODEX_IMAGES_URL = codex_auth.OPENAI_BASE_URL + "/images"
USER_AGENT = "codex_cli_rs/kwork"
#: 实测单张十几秒；队列忙时会慢很多。MCP 那边的超时要比这个长。
TIMEOUT_SEC = 240.0
MAX_RESPONSE_BYTES = 64 * 1024 * 1024
MAX_PROMPT_CHARS = 32_000
#: 一张图折算进 5 小时额度的 token 数。出图接口不回 usage，只能按张折算。
QUOTA_TOKENS_PER_IMAGE = 20_000


class ImageToolError(Exception):
    def __init__(self, message: str, code: str, http_status: int) -> None:
        super().__init__(message)
        self.message = message
        self.code = code
        self.http_status = http_status


def available() -> bool:
    """只有 Codex 订阅模式能出图：网关没有这条路，平台 API key 也不走这里。"""
    return engine_auth.get_mode(ENGINE_CODEX) == engine_auth.MODE_SUBSCRIPTION


def _mac(settings: Any, operator_id: str) -> str:
    key = resolve_credential(settings, create=False)
    if not key:
        raise ImageToolError("node credential unavailable", "image_tool_unavailable", 503)
    return hmac.new(key.encode("utf-8"), f"{MCP_SERVER}\0{operator_id}".encode("utf-8"), hashlib.sha256).hexdigest()


def verify_token(store: Store, settings: Any, token: Any) -> Operator:
    operator_id, _, mac = str(token or "").rpartition(".")
    if not operator_id or not hmac.compare_digest(mac.encode("utf-8"), _mac(settings, operator_id).encode("utf-8")):
        raise ImageToolError("invalid image tool token", "unauthorized", 401)
    operator = store.get_operator(operator_id)
    if operator is None or not operator.active:
        raise ImageToolError("operator is not active", "unauthorized", 401)
    return operator


def write_access(settings: Any, operator: Operator) -> None:
    """写下 MCP 要读的回环地址和令牌：``state/image/access.json``，归 operator、0600。"""
    port = int(getattr(settings, "port", 8788) or 8788)
    data = json_codec.dump_bytes({"url": f"http://127.0.0.1:{port}/internal/image",
                       "token": f"{operator.id}.{_mac(settings, operator.id)}"})
    uid, gid = operator.unix_uid, operator.unix_gid
    # state/ 归 operator：逐级不跟软链打开，先写临时名再在同一目录 fd 上换名
    dir_fd = open_operator_dir(Path(operator.home_dir).parent, ("state", "image"), uid=uid, gid=gid, mode=0o700)
    try:
        os.fchmod(dir_fd, 0o700)
        chown_fd_to_operator(dir_fd, uid=uid, gid=gid)
        write_operator_file(dir_fd, "access.json.tmp", data, uid=uid, gid=gid, mode=0o600)
        os.replace("access.json.tmp", "access.json", src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
    finally:
        os.close(dir_fd)


def _post(url: str, login: dict[str, Any], body: bytes) -> tuple[int, bytes]:
    request = urllib.request.Request(url, data=body, method="POST", headers={
        "Authorization": f"Bearer {login['accessToken']}",
        "ChatGPT-Account-Id": login["accountId"],
        "Content-Type": "application/json",
        "Accept": "application/json",
        "x-codex-image-turn-id": str(uuid.uuid4()),
        "originator": "codex_cli_rs",
        "User-Agent": USER_AGENT,
    })
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT_SEC) as response:
            return int(response.status), response.read(MAX_RESPONSE_BYTES + 1)
    except urllib.error.HTTPError as exc:
        return int(exc.code), exc.read(4096)
    except (urllib.error.URLError, OSError) as exc:
        log.warning("codex image request failed: %s", type(exc).__name__)
        raise ImageToolError("cannot reach the image service", "upstream_unreachable", 502) from exc


def _upstream_error(status: int, raw: bytes) -> ImageToolError:
    detail = raw[:500].decode("utf-8", errors="replace")
    try:
        message = json_codec.loads(raw).get("error", {}).get("message")
        if isinstance(message, str):
            detail = message[:500]
    except (ValueError, AttributeError):
        pass
    log.warning("codex image request rejected: status=%s", status)
    if status in (401, 403):
        return ImageToolError(f"image service rejected the login: {detail}", "auth_invalid", 502)
    return ImageToolError(f"image request failed (HTTP {status}): {detail}", "upstream_failed", 502)


def _images(raw: bytes) -> list[str]:
    if len(raw) > MAX_RESPONSE_BYTES:
        raise ImageToolError("image response too large", "upstream_failed", 502)
    try:
        data = json_codec.loads(raw).get("data")
    except (ValueError, AttributeError):
        data = None
    images = [item.get("b64_json") for item in data if isinstance(item, dict)] if isinstance(data, list) else []
    if not images or len(images) != len(data) or not all(isinstance(i, str) and i.strip() for i in images):
        raise ImageToolError("the image service returned no image", "upstream_failed", 502)
    return images


def _dispatch(operator: Operator, operation: str, body: bytes) -> list[str]:
    account = subscription_pool.account_for(ENGINE_CODEX, operator.id)
    try:
        login = codex_auth.current_login(account)
    except Exception as exc:  # noqa: BLE001 —— 凭证读取失败一律当作不可用
        raise ImageToolError(f"codex subscription auth unavailable: {exc}", "auth_invalid", 503) from exc
    url = f"{CODEX_IMAGES_URL}/{operation}"
    status, raw = _post(url, login, body)
    if status == 401:
        fresh = codex_auth.refresh(stale_access_token=login["accessToken"], account=account)
        if fresh:
            status, raw = _post(url, fresh, body)
    if status != 200:
        raise _upstream_error(status, raw)
    return _images(raw)


def generate(
    store: Store,
    settings: Any,
    *,
    token: Any,
    session_id: Any,
    prompt: Any,
    images: Any = None,
    size: Any = None,
    quality: Any = None,
) -> dict[str, Any]:
    """文生图（无 ``images``）或改图。返回 ``{"images": [base64, ...]}``。"""
    return generate_for_operator(store, verify_token(store, settings, token), session_id=session_id, prompt=prompt,
                                 images=images, size=size, quality=quality)


def generate_for_operator(store: Store, operator: Operator, *, session_id: str, prompt: Any,
                          images: Any = None, size: Any = None, quality: Any = None) -> dict[str, Any]:
    if not available():
        raise ImageToolError("image generation needs Codex subscription mode on this node",
                             "image_tool_unavailable", 409)
    if not isinstance(prompt, str) or not prompt.strip():
        raise ImageToolError("prompt required", "bad_params", 400)
    if len(prompt) > MAX_PROMPT_CHARS:
        raise ImageToolError(f"prompt longer than {MAX_PROMPT_CHARS} characters", "bad_params", 400)
    if images is not None and (
        not isinstance(images, list) or not images
        or not all(isinstance(i, str) and i.startswith("data:image/") for i in images)
    ):
        raise ImageToolError("images must be a non-empty list of image data URLs", "bad_params", 400)
    # 额度只数绑得上会话的用量，绑不上就不能白出图。
    sess_id = str(session_id or "").strip()
    if not sess_id or store.get_session(operator, sess_id) is None:
        raise ImageToolError(f"unknown session: {sess_id!r}", "bad_params", 400)
    current = store.get_operator(operator.id) or operator  # 改额度立即生效，每次重新取
    try:
        token_quota.ensure_can_send(current, store)
    except token_quota.TokenQuotaError as err:
        raise ImageToolError(err.message, err.code, 429) from err

    body = {
        "model": IMAGE_MODEL,
        "prompt": prompt,
        "background": "opaque",
        **({"size": str(size)} if size else {}),
        **({"quality": str(quality)} if quality else {}),
        **({"images": [{"image_url": url} for url in images]} if images else {}),
    }
    results = _dispatch(current, "edits" if images else "generations", json_codec.dump_bytes(body))

    tokens = QUOTA_TOKENS_PER_IMAGE * len(results)
    try:
        store.record_usage(current, output_tokens=tokens, model=IMAGE_MODEL, session_id=sess_id)
        token_quota.record(current, tokens=tokens)
    except Exception:  # noqa: BLE001 —— 图已经出了，记账失败不让这次调用失败
        log.exception("image usage record failed: operator=%s session=%s", current.id, sess_id)
    return {"images": results}
