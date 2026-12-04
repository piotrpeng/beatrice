from __future__ import annotations

import io
import json
import socket
import urllib.error

import pytest

from awb_common.engine import engine_auth
from awb_common.engine import model_connection_test as probe
from awb_common.admin import platform_settings as platset
from awb_common.admin.admin_service import AdminService


class _FakeStore:
    def __init__(self) -> None:
        self._data: dict[str, object] = {}

    def get_platform_setting(self, key: str) -> object | None:
        return self._data.get(key)

    def set_platform_setting(
        self, key: str, value: object, *, updated_by: str | None = None
    ) -> None:
        self._data[key] = value

    def delete_platform_setting(self, key: str) -> bool:
        return self._data.pop(key, None) is not None


class _Response:
    def __init__(self, payload: object, status: int = 200, *, raw: bool = False) -> None:
        self._body = (
            str(payload).encode("utf-8")
            if raw
            else json.dumps(payload, ensure_ascii=False).encode("utf-8")
        )
        self._status = status

    def __enter__(self) -> "_Response":
        return self

    def __exit__(self, *args: object) -> None:
        return None

    def getcode(self) -> int:
        return self._status

    def read(self, size: int = -1) -> bytes:
        return self._body if size < 0 else self._body[:size]


@pytest.fixture(autouse=True)
def _configure_store() -> None:
    platset.configure(store=_FakeStore(), settings=None)


def _stub_catalog(monkeypatch, *model_ids: str) -> None:
    monkeypatch.setattr(probe, "_catalog_model_ids", lambda: set(model_ids))


def _message(model: str) -> dict[str, object]:
    return {
        "id": "msg_test",
        "type": "message",
        "role": "assistant",
        "model": model,
        "content": [{"type": "text", "text": "p"}],
        "stop_reason": "max_tokens",
        "usage": {"input_tokens": 8, "output_tokens": 1},
    }


def _http_error(status: int, payload: object) -> urllib.error.HTTPError:
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    return urllib.error.HTTPError(
        "https://upstream.example/v1/messages",
        status,
        "upstream error",
        {},
        io.BytesIO(body),
    )


def test_gateway_success_uses_raw_model_id_and_double_auth(monkeypatch) -> None:
    platset.set_model_override("custom-long", context_window=1_000_000, actor="test")
    _stub_catalog(monkeypatch, "custom-long")
    monkeypatch.setattr(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_GATEWAY)
    monkeypatch.setattr(platset, "gateway_base", lambda: "https://gateway.example/root")
    monkeypatch.setattr(platset, "gateway_api_key", lambda: "gateway-secret")
    captured: dict[str, object] = {}

    def urlopen(request: object, timeout: float) -> _Response:
        captured["request"] = request
        captured["timeout"] = timeout
        return _Response(_message("custom-long"))

    monkeypatch.setattr(probe.urllib.request, "urlopen", urlopen)

    result = probe.test_model_connection("custom-long")

    request = captured["request"]
    assert isinstance(request, probe.urllib.request.Request)
    assert request.full_url == "https://gateway.example/root/v1/messages"
    assert request.get_method() == "POST"
    assert request.get_header("Authorization") == "Bearer gateway-secret"
    assert request.get_header("X-api-key") == "gateway-secret"
    assert request.get_header("Anthropic-version") == engine_auth.ANTHROPIC_VERSION
    assert json.loads(request.data) == {
        "model": "custom-long",
        "max_tokens": 1,
        "messages": [{"role": "user", "content": "ping"}],
    }
    assert captured["timeout"] == 10.0
    assert result["ok"] is True
    assert result["mode"] == engine_auth.MODE_GATEWAY
    assert result["model_id"] == "custom-long"
    assert result["request_model"] == "custom-long"
    assert result["status"] == 200
    assert result["code"] is None
    assert result["usage"] == {"input_tokens": 8, "output_tokens": 1}


def test_subscription_success_uses_oauth_and_catalog_model_id(monkeypatch) -> None:
    _stub_catalog(monkeypatch, "claude-sonnet-4-5")
    monkeypatch.setattr(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_SUBSCRIPTION)
    load_calls: list[bool] = []

    def load_oauth(*, refresh_if_needed: bool, account: str) -> dict[str, str]:
        load_calls.append(refresh_if_needed)
        return {"accessToken": "oauth-secret", "refreshToken": "refresh-secret"}

    monkeypatch.setattr(engine_auth, "load_oauth", load_oauth)
    captured: dict[str, object] = {}

    def urlopen(request: object, timeout: float) -> _Response:
        captured["request"] = request
        return _Response(_message("claude-sonnet-4-5"))

    monkeypatch.setattr(probe.urllib.request, "urlopen", urlopen)

    result = probe.test_model_connection("claude-sonnet-4-5")

    request = captured["request"]
    assert isinstance(request, probe.urllib.request.Request)
    assert request.full_url == "https://api.anthropic.com/v1/messages"
    assert request.get_header("Authorization") == "Bearer oauth-secret"
    assert request.get_header("X-api-key") is None
    assert request.get_header("Anthropic-version") == engine_auth.ANTHROPIC_VERSION
    assert request.get_header("Anthropic-beta") == engine_auth.ANTHROPIC_OAUTH_BETA
    assert json.loads(request.data)["model"] == "claude-sonnet-4-5"
    assert load_calls == [True]
    assert result["ok"] is True
    assert result["request_model"] == "claude-sonnet-4-5"


def test_subscription_rejects_gateway_model_without_calling_anthropic(monkeypatch) -> None:
    _stub_catalog(monkeypatch, "claude-sonnet-4-5")
    monkeypatch.setattr(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_SUBSCRIPTION)

    def urlopen(*args: object, **kwargs: object) -> object:
        raise AssertionError("subscription probe must not call upstream for gateway models")

    monkeypatch.setattr(probe.urllib.request, "urlopen", urlopen)

    result = probe.test_model_connection("deepseek-v4-flash")

    assert result["ok"] is False
    assert result["code"] == "MODEL_NOT_FOUND"
    assert result["mode"] == engine_auth.MODE_SUBSCRIPTION
    assert result["model_id"] == "deepseek-v4-flash"
    assert "claude_subscription" in result["detail"]


def test_gateway_rejects_unknown_model_without_calling_upstream(monkeypatch) -> None:
    _stub_catalog(monkeypatch, "custom-long")
    monkeypatch.setattr(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_GATEWAY)
    monkeypatch.setattr(platset, "gateway_base", lambda: "https://gateway.example")
    monkeypatch.setattr(platset, "gateway_api_key", lambda: "secret-key")

    def urlopen(*args: object, **kwargs: object) -> object:
        raise AssertionError("gateway probe must not call upstream for unknown models")

    monkeypatch.setattr(probe.urllib.request, "urlopen", urlopen)

    result = probe.test_model_connection("missing-model")

    assert result["ok"] is False
    assert result["code"] == "MODEL_NOT_FOUND"
    assert "gateway" in result["detail"]


@pytest.mark.parametrize(
    ("status", "message", "code"),
    [
        (401, "invalid api key", "AUTH_INVALID"),
        (403, "access forbidden", "AUTH_FORBIDDEN"),
        (404, "model custom-model not found", "MODEL_NOT_FOUND"),
        (404, "route not found", "ENDPOINT_NOT_FOUND"),
        (429, "rate limit exceeded", "RATE_LIMITED"),
        (429, "credit balance is too low", "QUOTA_EXCEEDED"),
        (400, "messages schema is unsupported", "WIRE_INCOMPATIBLE"),
        (500, "internal failure", "UPSTREAM_ERROR"),
    ],
)
def test_http_failures_are_results(
    monkeypatch, status: int, message: str, code: str
) -> None:
    _stub_catalog(monkeypatch, "custom-model")
    monkeypatch.setattr(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_GATEWAY)
    monkeypatch.setattr(platset, "gateway_base", lambda: "https://gateway.example")
    monkeypatch.setattr(platset, "gateway_api_key", lambda: "secret-key")

    def urlopen(*args: object, **kwargs: object) -> object:
        raise _http_error(status, {"type": "error", "error": {"message": message}})

    monkeypatch.setattr(probe.urllib.request, "urlopen", urlopen)

    result = probe.test_model_connection("custom-model")

    assert result["ok"] is False
    assert result["status"] == status
    assert result["code"] == code
    assert message in result["detail"]


def test_non_json_and_invalid_messages_payload_are_rejected(monkeypatch) -> None:
    _stub_catalog(monkeypatch, "custom-model")
    monkeypatch.setattr(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_GATEWAY)
    monkeypatch.setattr(platset, "gateway_base", lambda: "https://gateway.example")
    monkeypatch.setattr(platset, "gateway_api_key", lambda: "secret-key")
    responses = [_Response("not-json", raw=True), _Response({"type": "message"})]
    monkeypatch.setattr(
        probe.urllib.request, "urlopen", lambda *args, **kwargs: responses.pop(0)
    )

    non_json = probe.test_model_connection("custom-model")
    invalid_shape = probe.test_model_connection("custom-model")

    assert non_json["code"] == "INVALID_RESPONSE"
    assert invalid_shape["code"] == "INVALID_RESPONSE"
    assert non_json["status"] == invalid_shape["status"] == 200


def test_oversized_response_is_invalid(monkeypatch) -> None:
    _stub_catalog(monkeypatch, "custom-model")
    monkeypatch.setattr(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_GATEWAY)
    monkeypatch.setattr(platset, "gateway_base", lambda: "https://gateway.example")
    monkeypatch.setattr(platset, "gateway_api_key", lambda: "secret-key")
    monkeypatch.setattr(
        probe.urllib.request,
        "urlopen",
        lambda *args, **kwargs: _Response("x" * (probe.MAX_RESPONSE_BYTES + 1), raw=True),
    )

    result = probe.test_model_connection("custom-model")

    assert result["status"] == 200
    assert result["code"] == "INVALID_RESPONSE"
    assert "exceeds" in result["detail"]


@pytest.mark.parametrize(
    "error",
    [socket.timeout("slow"), urllib.error.URLError(socket.timeout("slow"))],
)
def test_timeout_is_returned_as_result(monkeypatch, error: Exception) -> None:
    _stub_catalog(monkeypatch, "custom-model")
    monkeypatch.setattr(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_GATEWAY)
    monkeypatch.setattr(platset, "gateway_base", lambda: "https://gateway.example")
    monkeypatch.setattr(platset, "gateway_api_key", lambda: "secret-key")

    def urlopen(*args: object, **kwargs: object) -> object:
        raise error

    monkeypatch.setattr(probe.urllib.request, "urlopen", urlopen)

    result = probe.test_model_connection("custom-model")

    assert result["ok"] is False
    assert result["status"] is None
    assert result["code"] == "TIMEOUT"


def test_unreachable_is_returned_as_result(monkeypatch) -> None:
    _stub_catalog(monkeypatch, "custom-model")
    monkeypatch.setattr(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_GATEWAY)
    monkeypatch.setattr(platset, "gateway_base", lambda: "https://gateway.example")
    monkeypatch.setattr(platset, "gateway_api_key", lambda: "secret-key")

    def urlopen(*args: object, **kwargs: object) -> object:
        raise urllib.error.URLError("connection refused")

    monkeypatch.setattr(probe.urllib.request, "urlopen", urlopen)

    result = probe.test_model_connection("custom-model")

    assert result["code"] == "UPSTREAM_UNREACHABLE"
    assert "connection refused" in result["detail"]


def test_error_detail_is_bounded_and_does_not_leak_secrets(monkeypatch) -> None:
    key = "sk-super-secret-gateway-key"
    _stub_catalog(monkeypatch, "custom-model")
    monkeypatch.setattr(engine_auth, "get_mode", lambda engine="claude": engine_auth.MODE_GATEWAY)
    monkeypatch.setattr(platset, "gateway_base", lambda: "https://gateway.example")
    monkeypatch.setattr(platset, "gateway_api_key", lambda: key)
    message = f"Authorization: Bearer {key}; x-api-key={key}; " + ("x" * 2000)

    def urlopen(*args: object, **kwargs: object) -> object:
        raise _http_error(500, {"error": {"message": message}})

    monkeypatch.setattr(probe.urllib.request, "urlopen", urlopen)

    result = probe.test_model_connection("custom-model")
    serialized = json.dumps(result)

    assert key not in serialized
    assert "[REDACTED]" in result["detail"]
    assert len(result["detail"]) <= probe.MAX_DETAIL_CHARS
