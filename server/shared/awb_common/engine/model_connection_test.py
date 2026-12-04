from __future__ import annotations

import json
import re
import socket
import time
import urllib.error
import urllib.request
from typing import Any

from awb_common import json_codec
from awb_common.engine import ENGINE_CLAUDE, ENGINE_CODEX, engine_auth, subscription_pool
from awb_common.admin import platform_settings as platset
from awb_common.engine.gateway_url import gateway_endpoint

TIMEOUT_SEC = 10.0
MAX_RESPONSE_BYTES = 1_048_576
MAX_DETAIL_CHARS = 512

#: Responses 探测的输出预算。
#:
#: 实测踩到的坑：推理模型在小预算（如 16）下会把预算全烧在思考上、一个字不吐，
#: 客户端等到超时 —— 看起来像「这个模型不支持 Responses」，其实给足预算 2-3 秒就
#: 出字。所以探测必须给一个够推理模型跑完的预算，否则会把可用模型误判成不可用。
CODEX_PROBE_MAX_OUTPUT_TOKENS = 512
#: 探测超时。给足预算的正常模型实测 1-4 秒返回，所以 8 秒足够；定太大（曾用 30s）
#: 会让一个真供不出来的模型把整次目录刷新拖满超时 —— 刷一次目录卡半分钟太久了。
CODEX_PROBE_TIMEOUT_SEC = 8.0

_SECRET_PATTERNS = (
    re.compile(r"(?i)(authorization\s*[:=]\s*bearer\s+)[^\s,;\"']+"),
    re.compile(
        r"(?i)((?:x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token)"
        r"\s*[:=]\s*)[^\s,;\"']+"
    ),
    re.compile(r"\bsk-[A-Za-z0-9_-]{8,}\b"),
)


def _sanitize_detail(value: Any, secrets: tuple[str, ...]) -> str:
    if isinstance(value, (dict, list)):
        text = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    else:
        text = str(value or "")
    for secret in secrets:
        if secret:
            text = text.replace(secret, "[REDACTED]")
    for pattern in _SECRET_PATTERNS:
        text = pattern.sub(
            lambda match: (match.group(1) if match.lastindex else "") + "[REDACTED]",
            text,
        )
    text = " ".join(text.split())
    if len(text) > MAX_DETAIL_CHARS:
        return text[: MAX_DETAIL_CHARS - 3] + "..."
    return text


def _error_detail(payload: Any, raw: str) -> str:
    if isinstance(payload, dict):
        error = payload.get("error")
        if isinstance(error, dict):
            return str(error.get("message") or error.get("detail") or error)
        if error is not None:
            return str(error)
        return str(payload.get("message") or payload.get("detail") or payload)
    return raw


def _classify_http_error(status: int, detail: str) -> str:
    lowered = detail.lower()
    if status == 401:
        return "AUTH_INVALID"
    if status == 403:
        return "AUTH_FORBIDDEN"
    if status == 404:
        return "MODEL_NOT_FOUND" if "model" in lowered else "ENDPOINT_NOT_FOUND"
    if status == 429:
        quota_terms = ("quota", "credit balance", "credits", "billing", "usage limit")
        return "QUOTA_EXCEEDED" if any(term in lowered for term in quota_terms) else "RATE_LIMITED"
    if status in (400, 405, 415, 422):
        return "WIRE_INCOMPATIBLE"
    # New API 系的网关对「模型没挂在任何渠道上」回 503 + 固定文案，而不是 404。
    # 这是确定性结论（这个模型网关供不出来），不是上游抖动，单独归类。
    if "no available channel for model" in lowered or "model_not_found" in lowered:
        return "MODEL_NOT_FOUND"
    return "UPSTREAM_ERROR"


def _result(
    *,
    ok: bool,
    mode: str,
    model_id: str,
    request_model: str,
    started: float,
    status: int | None,
    code: str | None,
    detail: str,
    usage: dict[str, Any] | None = None,
) -> dict[str, Any]:
    out: dict[str, Any] = {
        "ok": ok,
        "mode": mode,
        "model_id": model_id,
        "request_model": request_model,
        "latency_ms": max(0, round((time.monotonic() - started) * 1000)),
        "status": status,
        "code": code,
        "detail": detail,
    }
    if usage is not None:
        out["usage"] = usage
    return out


def _read_response(response: Any) -> bytes:
    body = response.read(MAX_RESPONSE_BYTES + 1)
    if len(body) > MAX_RESPONSE_BYTES:
        raise ValueError("response body exceeds 1 MiB")
    return body


def _valid_message(payload: Any) -> bool:
    return bool(
        isinstance(payload, dict)
        and payload.get("type") == "message"
        and isinstance(payload.get("id"), str)
        and payload.get("id")
        and payload.get("role") == "assistant"
        and isinstance(payload.get("model"), str)
        and isinstance(payload.get("content"), list)
        and isinstance(payload.get("usage"), dict)
    )


def _catalog_model_ids() -> set[str]:
    from awb_common.engine import models as modelsmod

    catalog = modelsmod.list_models()
    ids: set[str] = set()
    for entry in catalog.get("models") or []:
        if not isinstance(entry, dict):
            continue
        model_id = str(entry.get("id") or "").strip()
        if model_id:
            ids.add(model_id)
    return ids


def test_model_connection(model_id: str) -> dict[str, Any]:
    mode = engine_auth.get_mode(ENGINE_CLAUDE)
    request_model = model_id
    secrets: tuple[str, ...] = ()
    started = time.monotonic()
    catalog_ids = _catalog_model_ids()
    if model_id not in catalog_ids:
        return _result(
            ok=False,
            mode=mode,
            model_id=model_id,
            request_model=request_model,
            started=started,
            status=None,
            code="MODEL_NOT_FOUND",
            detail=f"model {model_id} is not in the current {mode} catalog",
        )

    if mode == engine_auth.MODE_SUBSCRIPTION:
        try:
            oauth = engine_auth.load_oauth(
                refresh_if_needed=True, account=subscription_pool.first_usable(ENGINE_CLAUDE)
            )
        except Exception as exc:  # noqa: BLE001
            return _result(
                ok=False,
                mode=mode,
                model_id=model_id,
                request_model=request_model,
                started=started,
                status=None,
                code="AUTH_INVALID",
                detail=_sanitize_detail(exc, secrets),
            )
        token = str((oauth or {}).get("accessToken") or "").strip()
        secrets = (token, str((oauth or {}).get("refreshToken") or ""))
        if not token:
            return _result(
                ok=False,
                mode=mode,
                model_id=model_id,
                request_model=request_model,
                started=started,
                status=None,
                code="AUTH_INVALID",
                detail="subscription OAuth access token unavailable",
            )
        url = f"{engine_auth.ANTHROPIC_API_BASE}/v1/messages"
        headers = {
            "Accept": "application/json",
            "Content-Type": "application/json",
            "Authorization": f"Bearer {token}",
            "anthropic-version": engine_auth.ANTHROPIC_VERSION,
            "anthropic-beta": engine_auth.ANTHROPIC_OAUTH_BETA,
            "User-Agent": engine_auth.claude_code_user_agent(),
        }
    else:
        base = platset.gateway_base(ENGINE_CLAUDE)
        key = platset.gateway_api_key(ENGINE_CLAUDE)
        secrets = (key,)
        if not base:
            return _result(
                ok=False,
                mode=mode,
                model_id=model_id,
                request_model=request_model,
                started=started,
                status=None,
                code="UPSTREAM_UNREACHABLE",
                detail="gateway base URL unavailable",
            )
        if not key:
            return _result(
                ok=False,
                mode=mode,
                model_id=model_id,
                request_model=request_model,
                started=started,
                status=None,
                code="AUTH_INVALID",
                detail="gateway API key unavailable",
            )
        url = gateway_endpoint(base, "/v1/messages")
        headers = {
            "Accept": "application/json",
            "Content-Type": "application/json",
            "Authorization": f"Bearer {key}",
            "x-api-key": key,
            "anthropic-version": engine_auth.ANTHROPIC_VERSION,
        }

    body = json.dumps(
        {
            "model": request_model,
            "max_tokens": 1,
            "messages": [{"role": "user", "content": "ping"}],
        },
        separators=(",", ":"),
    ).encode("utf-8")
    request = urllib.request.Request(url, data=body, headers=headers, method="POST")
    if "User-Agent" in headers:
        request.add_unredirected_header("User-Agent", headers["User-Agent"])
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT_SEC) as response:
            status = int(response.getcode())
            raw_body = _read_response(response).decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        status = int(exc.code)
        try:
            raw_body = _read_response(exc).decode("utf-8", errors="replace")
        except Exception:  # noqa: BLE001
            raw_body = str(exc.reason or exc)
        try:
            payload = json_codec.loads(raw_body)
        except json.JSONDecodeError:
            payload = None
        raw_detail = _error_detail(payload, raw_body)
        return _result(
            ok=False,
            mode=mode,
            model_id=model_id,
            request_model=request_model,
            started=started,
            status=status,
            code=_classify_http_error(status, raw_detail),
            detail=_sanitize_detail(raw_detail, secrets),
        )
    except ValueError as exc:
        return _result(
            ok=False,
            mode=mode,
            model_id=model_id,
            request_model=request_model,
            started=started,
            status=status,
            code="INVALID_RESPONSE",
            detail=_sanitize_detail(exc, secrets),
        )
    except (TimeoutError, socket.timeout):
        return _result(
            ok=False,
            mode=mode,
            model_id=model_id,
            request_model=request_model,
            started=started,
            status=None,
            code="TIMEOUT",
            detail="upstream request timed out",
        )
    except urllib.error.URLError as exc:
        reason = exc.reason
        if isinstance(reason, (TimeoutError, socket.timeout)):
            code, detail = "TIMEOUT", "upstream request timed out"
        else:
            code, detail = "UPSTREAM_UNREACHABLE", _sanitize_detail(reason, secrets)
        return _result(
            ok=False,
            mode=mode,
            model_id=model_id,
            request_model=request_model,
            started=started,
            status=None,
            code=code,
            detail=detail,
        )
    except Exception as exc:  # noqa: BLE001
        return _result(
            ok=False,
            mode=mode,
            model_id=model_id,
            request_model=request_model,
            started=started,
            status=None,
            code="UPSTREAM_UNREACHABLE",
            detail=_sanitize_detail(exc, secrets),
        )

    try:
        payload = json_codec.loads(raw_body)
    except json.JSONDecodeError:
        return _result(
            ok=False,
            mode=mode,
            model_id=model_id,
            request_model=request_model,
            started=started,
            status=status,
            code="INVALID_RESPONSE",
            detail="upstream returned non-JSON response",
        )
    if not 200 <= status < 300:
        raw_detail = _error_detail(payload, raw_body)
        return _result(
            ok=False,
            mode=mode,
            model_id=model_id,
            request_model=request_model,
            started=started,
            status=status,
            code=_classify_http_error(status, raw_detail),
            detail=_sanitize_detail(raw_detail, secrets),
        )
    if not _valid_message(payload):
        return _result(
            ok=False,
            mode=mode,
            model_id=model_id,
            request_model=request_model,
            started=started,
            status=status,
            code="INVALID_RESPONSE",
            detail="upstream response is not a valid Messages payload",
        )
    return _result(
        ok=True,
        mode=mode,
        model_id=model_id,
        request_model=request_model,
        started=started,
        status=status,
        code=None,
        detail="connection succeeded",
        usage=dict(payload["usage"]),
    )


def _valid_responses_payload(payload: Any) -> bool:
    """Responses API 成功响应的最小形状。"""
    return bool(
        isinstance(payload, dict)
        and isinstance(payload.get("id"), str)
        and payload.get("id")
        and payload.get("object") == "response"
        and isinstance(payload.get("status"), str)
        and payload.get("status") in ("completed", "in_progress", "incomplete")
    )


def test_codex_model_responses(model_id: str, *, timeout_sec: float | None = None) -> dict[str, Any]:
    """Codex 侧的能力探测：这个模型在 Responses 协议下真能出字吗。

    网关的 ``/v1/models`` 只列「网关注册了哪些模型」，不代表 Codex 那套协议
    （``/v1/responses``）能把请求转出去。实测确实存在网关列着、但 Responses 下
    超时或 5xx 的模型，所以 Codex 目录需要自己探一遍，不能只信网关名录。

    只走网关模式（订阅模式直连 chatgpt.com，目录未落地）。
    """
    from awb_common.engine import engine_auth as ea

    mode = ea.get_mode(ENGINE_CODEX)
    started = time.monotonic()
    request_model = model_id
    secrets: tuple[str, ...] = ()
    if mode == ea.MODE_SUBSCRIPTION:
        return _result(
            ok=False, mode=mode, model_id=model_id, request_model=request_model,
            started=started, status=None, code="ENDPOINT_NOT_FOUND",
            detail="codex subscription mode has no gateway Responses endpoint",
        )
    base = platset.gateway_base(ENGINE_CODEX)
    key = platset.gateway_api_key(ENGINE_CODEX)
    secrets = (key,)
    if not base:
        return _result(
            ok=False, mode=mode, model_id=model_id, request_model=request_model,
            started=started, status=None, code="UPSTREAM_UNREACHABLE",
            detail="gateway base URL unavailable",
        )
    if not key:
        return _result(
            ok=False, mode=mode, model_id=model_id, request_model=request_model,
            started=started, status=None, code="AUTH_INVALID",
            detail="gateway API key unavailable",
        )
    url = gateway_endpoint(base, "/v1/responses")
    headers = {
        "Accept": "application/json",
        "Content-Type": "application/json",
        "Authorization": f"Bearer {key}",
    }
    body = json.dumps(
        {
            "model": request_model,
            "input": "ping",
            "max_output_tokens": CODEX_PROBE_MAX_OUTPUT_TOKENS,
        },
        separators=(",", ":"),
    ).encode("utf-8")
    request = urllib.request.Request(url, data=body, headers=headers, method="POST")
    timeout = timeout_sec if timeout_sec is not None else CODEX_PROBE_TIMEOUT_SEC
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            status = int(response.getcode())
            raw_body = _read_response(response).decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        status = int(exc.code)
        try:
            raw_body = _read_response(exc).decode("utf-8", errors="replace")
        except Exception:  # noqa: BLE001
            raw_body = str(exc.reason or exc)
        try:
            payload = json_codec.loads(raw_body)
        except json.JSONDecodeError:
            payload = None
        raw_detail = _error_detail(payload, raw_body)
        return _result(
            ok=False, mode=mode, model_id=model_id, request_model=request_model,
            started=started, status=status,
            code=_classify_http_error(status, raw_detail),
            detail=_sanitize_detail(raw_detail, secrets),
        )
    except (TimeoutError, socket.timeout):
        return _result(
            ok=False, mode=mode, model_id=model_id, request_model=request_model,
            started=started, status=None, code="TIMEOUT",
            detail="Responses probe timed out",
        )
    except urllib.error.URLError as exc:
        reason = exc.reason
        if isinstance(reason, (TimeoutError, socket.timeout)):
            code, detail = "TIMEOUT", "Responses probe timed out"
        else:
            code, detail = "UPSTREAM_UNREACHABLE", _sanitize_detail(reason, secrets)
        return _result(
            ok=False, mode=mode, model_id=model_id, request_model=request_model,
            started=started, status=None, code=code, detail=detail,
        )
    except Exception as exc:  # noqa: BLE001
        return _result(
            ok=False, mode=mode, model_id=model_id, request_model=request_model,
            started=started, status=None, code="UPSTREAM_UNREACHABLE",
            detail=_sanitize_detail(exc, secrets),
        )
    try:
        payload = json_codec.loads(raw_body)
    except json.JSONDecodeError:
        return _result(
            ok=False, mode=mode, model_id=model_id, request_model=request_model,
            started=started, status=status, code="INVALID_RESPONSE",
            detail="upstream returned non-JSON response",
        )
    if not 200 <= status < 300:
        raw_detail = _error_detail(payload, raw_body)
        return _result(
            ok=False, mode=mode, model_id=model_id, request_model=request_model,
            started=started, status=status,
            code=_classify_http_error(status, raw_detail),
            detail=_sanitize_detail(raw_detail, secrets),
        )
    if not _valid_responses_payload(payload):
        return _result(
            ok=False, mode=mode, model_id=model_id, request_model=request_model,
            started=started, status=status, code="WIRE_INCOMPATIBLE",
            detail="upstream response is not a valid Responses payload",
        )
    return _result(
        ok=True, mode=mode, model_id=model_id, request_model=request_model,
        started=started, status=status, code=None, detail="Responses request succeeded",
        usage=dict(payload["usage"]) if isinstance(payload.get("usage"), dict) else None,
    )
