"""model_oneshot guards: input caps, model resolution, rate limit, usage."""

from __future__ import annotations

import io
import json
from typing import Any

import pytest

from awb_node import model_oneshot
from awb_node.model_oneshot import OneShotError, resolve_model_candidates, run_oneshot
from awb_common.store.types import Operator

CATALOG = {
    "models": [
        {"id": "claude-opus-5"},
        {"id": "claude-haiku-4-5"},
    ],
    "default_model": "claude-opus-5",
}


def _operator(op_id: str = "op1") -> Operator:
    return Operator(
        id=op_id,
        name=op_id,
        display_name=op_id,
        personal_root="/tmp/none",
        created_at="2026-08-22T00:00:00Z",
    )


def _patch_target(
    monkeypatch: pytest.MonkeyPatch,
    url: str = "http://x/v1/messages",
    wire: str = "messages",
) -> None:
    """把 endpoint 解析短路成一个假的网关地址 —— 单测不碰真凭证/真网络。"""
    monkeypatch.setattr(
        model_oneshot, "_oneshot_target", lambda engine, account: (url, {}, wire)
    )


class _Store:
    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []

    def record_usage(self, operator: Operator, **kwargs: Any) -> dict[str, Any]:
        self.calls.append({"operator": operator.id, **kwargs})
        return {}


@pytest.fixture(autouse=True)
def _catalog(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(model_oneshot.modelsmod, "list_models", lambda **_: CATALOG)
    # 网关清单缺省与目录一致；要测「目录里有、网关没有」的用例自己覆盖它。
    monkeypatch.setattr(
        model_oneshot.modelsmod,
        "gateway_model_ids",
        lambda: [m["id"] for m in CATALOG["models"]],
    )
    monkeypatch.setattr(model_oneshot.platset, "oneshot_model", lambda engine="claude": "")
    # 认证模式按引擎各一份；缺省两个引擎都按网关(与 lab / 产品路径同口径)。
    monkeypatch.setattr(model_oneshot.engine_auth, "get_mode", lambda engine="claude": "gateway")


def test_candidates_put_the_lite_model_first() -> None:
    assert resolve_model_candidates(None) == ["claude-haiku-4-5", "claude-opus-5"]


def test_candidates_skip_a_model_the_gateway_cannot_serve(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """目录里被强插的默认模型不在网关清单里 —— 照发必然 503,不能进候选。"""
    monkeypatch.setattr(
        model_oneshot.modelsmod,
        "list_models",
        lambda **_: {
            "models": [{"id": "ghost-flash"}, {"id": "claude-haiku-4-5"}, {"id": "claude-opus-5"}],
            "default_model": "ghost-flash",
        },
    )
    assert resolve_model_candidates(None) == ["claude-haiku-4-5", "claude-opus-5"]


def test_pinned_model_leads_the_chain_but_keeps_the_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(model_oneshot.platset, "oneshot_model", lambda engine="claude": "claude-opus-5")
    assert resolve_model_candidates(None) == ["claude-opus-5", "claude-haiku-4-5"]


def test_unserveable_pinned_model_is_ignored(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(model_oneshot.platset, "oneshot_model", lambda engine="claude": "gpt-not-ours")
    assert resolve_model_candidates(None) == ["claude-haiku-4-5", "claude-opus-5"]


def test_an_explicit_model_never_falls_back_to_another_one() -> None:
    """Auto 审阅传会话自己的模型 —— 偷偷换一个会得出与会话不符的裁决。"""
    assert resolve_model_candidates("claude-opus-5") == ["claude-opus-5"]


def test_candidates_reject_an_unknown_id() -> None:
    with pytest.raises(OneShotError) as e:
        resolve_model_candidates("gpt-not-ours")
    assert e.value.code == "model_not_found"


@pytest.mark.parametrize("prompt", ["", "   ", None, 42])
def test_bad_prompts_are_rejected(prompt: object) -> None:
    with pytest.raises(OneShotError) as e:
        run_oneshot(_Store(), _operator(), prompt=prompt)
    assert e.value.code == "bad_params"


def test_oversized_prompt_is_rejected() -> None:
    with pytest.raises(OneShotError) as e:
        run_oneshot(_Store(), _operator(), prompt="x" * (model_oneshot.MAX_PROMPT_CHARS + 1))
    assert e.value.code == "bad_params"


def test_max_tokens_is_clamped() -> None:
    assert model_oneshot._clamp_max_tokens(None) == model_oneshot.DEFAULT_MAX_TOKENS
    assert model_oneshot._clamp_max_tokens(0) == 1
    assert model_oneshot._clamp_max_tokens(10_000) == model_oneshot.MAX_MAX_TOKENS
    assert model_oneshot._clamp_max_tokens("nope") == model_oneshot.DEFAULT_MAX_TOKENS


def test_long_form_raises_the_caps_for_drafting(monkeypatch: pytest.MonkeyPatch) -> None:
    """起草数字员工配置（long_form）：输出 token、等待时间、回给调用方的字数都放宽；默认档不变。"""
    _patch_target(monkeypatch)
    seen: list[tuple[int, float]] = []
    long_prompt = "规📝\n\\" * 8_000
    long_text = json.dumps({"instructions": long_prompt}, ensure_ascii=False)

    class _Response:
        def __enter__(self) -> "_Response":
            return self

        def __exit__(self, *_: object) -> None:
            return None

        def read(self, _n: int) -> bytes:
            return json.dumps({"content": [{"type": "text", "text": long_text}]}).encode()

    def _urlopen(request: Any, timeout: float) -> _Response:
        request_body = json.loads(request.data)
        seen.append((request_body["max_tokens"], timeout))
        if timeout == model_oneshot.LONG_TIMEOUT_SEC:
            assert request_body["messages"][0]["content"] == long_prompt
        return _Response()

    monkeypatch.setattr(model_oneshot.urllib.request, "urlopen", _urlopen)
    drafted = run_oneshot(_Store(), _operator(), prompt=long_prompt, model="claude-haiku-4-5", max_tokens=10_000, long_form=True)
    plain = run_oneshot(_Store(), _operator(), prompt="title", max_tokens=10_000)
    assert seen == [(model_oneshot.LONG_MAX_TOKENS, model_oneshot.LONG_TIMEOUT_SEC),
                    (model_oneshot.MAX_MAX_TOKENS, model_oneshot.TIMEOUT_SEC)]
    assert json.loads(drafted["text"])["instructions"] == long_prompt
    assert len(plain["text"]) == model_oneshot.MAX_OUTPUT_CHARS


def test_every_gateway_request_disables_thinking(monkeypatch: pytest.MonkeyPatch) -> None:
    """推理模型默认先写 reasoning_content,预算被思考吃光后正文是空的 ——
    实测同一段标题素材过半概率空响应。网关上关思考必须固定带上,不能只在某个模型上补。"""
    bodies: list[dict[str, Any]] = []

    class _Response:
        def __enter__(self) -> "_Response":
            return self

        def __exit__(self, *_: object) -> None:
            return None

        def read(self, _n: int) -> bytes:
            return _OK_BODY

    def _urlopen(request: Any, **_k: Any) -> _Response:
        bodies.append(json.loads(request.data.decode()))
        return _Response()

    _patch_target(monkeypatch)
    monkeypatch.setattr(model_oneshot.urllib.request, "urlopen", _urlopen)

    run_oneshot(_Store(), _operator(), prompt="hi")

    assert bodies[0]["thinking"] == {"type": "disabled"}
    # 其余请求形状不变:换了模型也一样带。
    assert bodies[0]["model"] == "claude-haiku-4-5"
    assert bodies[0]["messages"] == [{"role": "user", "content": "hi"}]


def test_subscription_request_leaves_thinking_alone(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """订阅直连官方:Claude 5.5 一代关思考就 400。带了 disabled,所有候选全判死,AI 命名全挂。
    上游拒绝时把状态码和原文记进节点日志,线上才查得到原因。"""
    monkeypatch.setattr(model_oneshot.engine_auth, "get_mode", lambda engine="claude": "claude_subscription")
    monkeypatch.setattr(
        model_oneshot.engine_auth, "load_oauth", lambda **_: {"accessToken": "tok"}
    )
    bodies: list[dict[str, Any]] = []
    urls: list[str] = []
    uas: list[str] = []

    class _Response:
        def __enter__(self) -> "_Response":
            return self

        def __exit__(self, *_: object) -> None:
            return None

        def read(self, _n: int) -> bytes:
            return _OK_BODY

    def _urlopen(request: Any, **_k: Any) -> _Response:
        body = json.loads(request.data.decode())
        urls.append(request.full_url)
        bodies.append(body)
        uas.append(request.get_header("User-agent"))
        if "thinking" in body:
            raise model_oneshot.urllib.error.HTTPError(  # type: ignore[arg-type]
                request.full_url, 400, "bad", {},
                io.BytesIO(b'{"error":{"message":"thinking cannot be disabled"}}'),
            )
        return _Response()

    monkeypatch.setattr(model_oneshot.urllib.request, "urlopen", _urlopen)

    result = run_oneshot(_Store(), _operator(), prompt="hi")

    assert result["text"] == "标题"
    assert urls[0].startswith(model_oneshot.engine_auth.ANTHROPIC_API_BASE)
    assert "thinking" not in bodies[0]
    assert uas == [f"claude-code/{model_oneshot.engine_auth._claude_code_version_for_ua()}"]

    # 上游拒绝时节点日志里要有状态码和原文。
    def _reject(request: Any, **_k: Any) -> Any:
        raise model_oneshot.urllib.error.HTTPError(  # type: ignore[arg-type]
            request.full_url, 400, "bad", {}, io.BytesIO(b'{"error":{"message":"nope-detail"}}')
        )

    monkeypatch.setattr(model_oneshot.urllib.request, "urlopen", _reject)
    with caplog.at_level("WARNING", logger="awb.oneshot"), pytest.raises(OneShotError):
        run_oneshot(_Store(), _operator(), prompt="hi")
    assert "status=400" in caplog.text and "nope-detail" in caplog.text


def test_successful_call_returns_text_and_records_usage(monkeypatch: pytest.MonkeyPatch) -> None:
    store = _Store()
    _patch_target(monkeypatch)

    class _Response:
        def __enter__(self) -> "_Response":
            return self

        def __exit__(self, *_: object) -> None:
            return None

        def read(self, _n: int) -> bytes:
            return (
                b'{"content":[{"type":"text","text":"fix(x): \xe4\xbf\xae"}],'
                b'"usage":{"input_tokens":12,"output_tokens":7}}'
            )

    monkeypatch.setattr(model_oneshot.urllib.request, "urlopen", lambda *_a, **_k: _Response())

    result = run_oneshot(store, _operator(), prompt="diff...")

    assert result["text"] == "fix(x): 修"
    assert result["model"] == "claude-haiku-4-5"
    # A2 后 record_usage 不再有 engine 缺省：辅助调用必须显式带（claude 是
    # run_oneshot 的 engine 参数缺省，不是 store 的兜底）。
    assert store.calls == [
        {
            "operator": "op1",
            "input_tokens": 12,
            "output_tokens": 7,
            "cache_read_tokens": 0,
            "cache_creation_tokens": 0,
            "model": "claude-haiku-4-5",
            "source": "oneshot",
            "engine": "claude",
        }
    ]


def test_empty_model_output_is_an_error(monkeypatch: pytest.MonkeyPatch) -> None:
    _patch_target(monkeypatch)

    class _Response:
        def __enter__(self) -> "_Response":
            return self

        def __exit__(self, *_: object) -> None:
            return None

        def read(self, _n: int) -> bytes:
            return b'{"content":[]}'

    monkeypatch.setattr(model_oneshot.urllib.request, "urlopen", lambda *_a, **_k: _Response())

    with pytest.raises(OneShotError) as e:
        run_oneshot(_Store(), _operator(), prompt="diff...")
    assert e.value.code == "upstream_failed"


def _responder(monkeypatch: pytest.MonkeyPatch, by_model: dict[str, bytes]) -> list[str]:
    """按请求体里的 model 返回不同响应；返回实际被请求过的模型顺序。"""
    seen: list[str] = []

    class _Response:
        def __init__(self, body: bytes) -> None:
            self._body = body

        def __enter__(self) -> "_Response":
            return self

        def __exit__(self, *_: object) -> None:
            return None

        def read(self, _n: int) -> bytes:
            return self._body

    def _urlopen(request: Any, **_k: Any) -> _Response:
        import json as _json

        model = _json.loads(request.data.decode())["model"]
        seen.append(model)
        body = by_model.get(model)
        if body is None:
            raise model_oneshot.urllib.error.HTTPError(
                "http://x", 503, "no channel", {}, None  # type: ignore[arg-type]
            )
        return _Response(body)

    _patch_target(monkeypatch)
    monkeypatch.setattr(model_oneshot.urllib.request, "urlopen", _urlopen)
    return seen


_OK_BODY = b'{"content":[{"type":"text","text":"\xe6\xa0\x87\xe9\xa2\x98"}],"usage":{}}'


def test_a_model_the_gateway_cannot_route_falls_through_to_the_next(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seen = _responder(monkeypatch, {"claude-opus-5": _OK_BODY})  # haiku → 503

    result = run_oneshot(_Store(), _operator(), prompt="hi")

    assert result["model"] == "claude-opus-5"
    assert seen == ["claude-haiku-4-5", "claude-opus-5"]


def test_an_empty_answer_also_falls_through(monkeypatch: pytest.MonkeyPatch) -> None:
    """上游回了空正文(例如这个模型不认 thinking 开关、照旧把预算烧在思考上)——
    换下一个,别整体哑掉。"""
    seen = _responder(
        monkeypatch,
        {"claude-haiku-4-5": b'{"content":[{"type":"text","text":""}]}', "claude-opus-5": _OK_BODY},
    )

    assert run_oneshot(_Store(), _operator(), prompt="hi")["model"] == "claude-opus-5"
    assert seen == ["claude-haiku-4-5", "claude-opus-5"]


def test_auth_failure_does_not_burn_the_other_candidates(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """401/403 换谁都一样,试第二个只是白付一次延迟。"""
    seen: list[str] = []

    def _urlopen(request: Any, **_k: Any) -> Any:
        import json as _json

        seen.append(_json.loads(request.data.decode())["model"])
        raise model_oneshot.urllib.error.HTTPError("http://x", 401, "nope", {}, None)  # type: ignore[arg-type]

    _patch_target(monkeypatch)
    monkeypatch.setattr(model_oneshot.urllib.request, "urlopen", _urlopen)

    with pytest.raises(OneShotError) as e:
        run_oneshot(_Store(), _operator(), prompt="hi")
    assert e.value.code == "auth_invalid"
    assert seen == ["claude-haiku-4-5"]


def test_all_candidates_rate_limited_returns_429(monkeypatch: pytest.MonkeyPatch) -> None:
    _patch_target(monkeypatch)
    seen = []

    def limited(request, **_):
        seen.append(json.loads(request.data)["model"])
        raise model_oneshot.urllib.error.HTTPError(request.full_url, 429, "limited", {}, None)

    monkeypatch.setattr(model_oneshot.urllib.request, "urlopen", limited)
    with pytest.raises(OneShotError) as error:
        run_oneshot(_Store(), _operator(), prompt="hi")
    assert seen == ["claude-haiku-4-5", "claude-opus-5"]
    assert (error.value.http_status, error.value.code) == (429, "upstream_rate_limited")


@pytest.mark.parametrize("status", [402, 429])
def test_explicit_upstream_quota_exhaustion_is_distinct(monkeypatch: pytest.MonkeyPatch, status: int) -> None:
    _patch_target(monkeypatch)

    def exhausted(request, **_):
        raise model_oneshot.urllib.error.HTTPError(
            request.full_url, status, "limited", {},
            io.BytesIO(b'{"error":{"code":"insufficient_quota","message":"private provider detail"}}'),
        )

    monkeypatch.setattr(model_oneshot.urllib.request, "urlopen", exhausted)
    with pytest.raises(OneShotError) as error:
        run_oneshot(_Store(), _operator(), prompt="hi")
    assert (error.value.http_status, error.value.code) == (402, "upstream_quota_exhausted")
    assert "private provider detail" not in str(error.value)


def test_the_chain_is_capped(monkeypatch: pytest.MonkeyPatch) -> None:
    """全挂时最多试 MAX_MODEL_ATTEMPTS 个,不能把 best-effort 调用拖成长等待。"""
    monkeypatch.setattr(
        model_oneshot.modelsmod,
        "list_models",
        lambda **_: {"models": [{"id": f"m{i}-mini"} for i in range(6)], "default_model": "m0-mini"},
    )
    monkeypatch.setattr(
        model_oneshot.modelsmod, "gateway_model_ids", lambda: [f"m{i}-mini" for i in range(6)]
    )
    seen = _responder(monkeypatch, {})  # 全部 503

    with pytest.raises(OneShotError):
        run_oneshot(_Store(), _operator(), prompt="hi")
    assert len(seen) == model_oneshot.MAX_MODEL_ATTEMPTS


# ── 引擎维度 ────────────────────────────────────────────────────────────────
#
# 这条通道曾经对所有调用方都读 Claude 的目录、Claude 的辅助模型标记、讲 Claude 的
# 协议：Codex 会话的标题实际由平台的 Claude 凭证生成，而只配了 Codex 的部署连一次
# 辅助调用都发不出去。下面把这四种串味各钉一条。


@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_each_engine_reads_its_own_auxiliary_mark(
    monkeypatch: pytest.MonkeyPatch, engine: str
) -> None:
    """两个引擎的辅助模型标记各存一份，读错就会让一边用掉另一边的选择。"""
    asked: list[str] = []

    def _oneshot_model(name: str = "claude") -> str:
        asked.append(name)
        return "claude-opus-5" if name == engine else ""

    monkeypatch.setattr(model_oneshot.platset, "oneshot_model", _oneshot_model)
    assert resolve_model_candidates(None, engine)[0] == "claude-opus-5"
    assert asked == [engine]


@pytest.mark.parametrize("engine", ["claude", "codex"])
def test_each_engine_lists_its_own_catalog(
    monkeypatch: pytest.MonkeyPatch, engine: str
) -> None:
    """目录按引擎取；只给某个引擎配了模型时，另一边的候选不该混进来。"""
    seen: list[str] = []

    def _list_models(**kwargs: Any) -> dict[str, Any]:
        seen.append(str(kwargs.get("engine")))
        return CATALOG if kwargs.get("engine") == engine else {"models": [], "default_model": None}

    monkeypatch.setattr(model_oneshot.modelsmod, "list_models", _list_models)
    monkeypatch.setattr(model_oneshot.modelsmod, "gateway_model_ids", lambda: ["claude-haiku-4-5"])
    assert resolve_model_candidates(None, engine) == ["claude-haiku-4-5"]
    assert seen == [engine]


@pytest.mark.parametrize(
    ("engine", "expected_path"),
    [("claude", "messages"), ("codex", "responses")],
)
def test_gateway_oneshot_keeps_base_prefix_with_one_version_segment(
    monkeypatch: pytest.MonkeyPatch, engine: str, expected_path: str,
) -> None:
    monkeypatch.setattr(model_oneshot.platset, "gateway_base", lambda: "http://gw/proxy/v1/?region=lab")
    monkeypatch.setattr(model_oneshot.platset, "gateway_api_key", lambda: "k")

    url, _, _ = model_oneshot._oneshot_target(engine, account="test")

    assert url == f"http://gw/proxy/v1/{expected_path}?region=lab"


def test_codex_speaks_the_responses_wire(monkeypatch: pytest.MonkeyPatch) -> None:
    """Codex 走 Responses 协议：路径、请求体字段、正文位置都与 Messages 不同。"""
    monkeypatch.setattr(model_oneshot.platset, "gateway_base", lambda: "http://gw")
    monkeypatch.setattr(model_oneshot.platset, "gateway_api_key", lambda: "k")
    monkeypatch.setattr(
        model_oneshot.modelsmod, "list_models", lambda **_: {"models": [{"id": "gpt-5.6-sol"}]}
    )
    monkeypatch.setattr(model_oneshot.modelsmod, "gateway_model_ids", lambda: ["gpt-5.6-sol"])

    bodies: list[dict[str, Any]] = []
    urls: list[str] = []

    class _Response:
        def __enter__(self) -> "_Response":
            return self

        def __exit__(self, *_: object) -> None:
            return None

        def read(self, _n: int) -> bytes:
            # 正文在 output[].content[] 里，而不是 content[]；取错就是空串。
            return (
                b'{"output":[{"type":"message","content":[{"type":"output_text",'
                b'"text":"\\u6807\\u9898"}]}],"usage":{"input_tokens":9,"output_tokens":3}}'
            )

    def _urlopen(request: Any, **_k: Any) -> _Response:
        urls.append(request.full_url)
        bodies.append(json.loads(request.data.decode()))
        return _Response()

    monkeypatch.setattr(model_oneshot.urllib.request, "urlopen", _urlopen)

    result = run_oneshot(_Store(), _operator(), prompt="hi", engine="codex")

    assert result["text"] == "标题"
    assert urls == ["http://gw/v1/responses"]
    assert bodies[0]["input"][0]["content"][0]["text"] == "hi"
    # Responses 不认识 Messages 的 max_tokens / thinking 字段。
    assert "max_tokens" not in bodies[0]
    assert "thinking" not in bodies[0]
    assert "input" in bodies[0]


_SUB_LOGIN = {"accessToken": "tok-1", "accountId": "acct-1", "planType": "plus", "expiresAt": None}


def _codex_subscription(monkeypatch: pytest.MonkeyPatch, logins: list[dict[str, Any]]) -> None:
    """Codex 切订阅、Claude 仍是网关;平台登录依次给出 ``logins``。"""
    monkeypatch.setattr(
        model_oneshot.engine_auth,
        "get_mode",
        lambda engine="claude": "claude_subscription" if engine == "codex" else "gateway",
    )
    monkeypatch.setattr(model_oneshot.codex_auth, "current_login", lambda account="default": logins[0])
    monkeypatch.setattr(
        model_oneshot.modelsmod,
        "list_models",
        lambda **_: {
            "models": [
                {"id": "gpt-6-astra", "efforts": ["low", "medium", "high"]},
                {"id": "gpt-6-sol", "efforts": ["low", "medium", "high"]},
                {"id": "gpt-6-luna", "efforts": ["high", "medium", "low"]},
            ]
        },
    )


def _sse(*events: dict[str, Any]) -> bytes:
    return "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events).encode()


class _Raw:
    def __init__(self, raw: bytes) -> None:
        self.raw = raw

    def __enter__(self) -> "_Raw":
        return self

    def __exit__(self, *_: object) -> None:
        return None

    def read(self, _n: int) -> bytes:
        return self.raw


_TITLE_STREAM = _sse(
    {"type": "response.created"},
    {"type": "response.output_text.delta", "delta": "修复"},
    {"type": "response.output_text.delta", "delta": "空指针"},
    {
        "type": "response.completed",
        "response": {
            "usage": {"input_tokens": 31, "input_tokens_details": {"cached_tokens": 1}, "output_tokens": 11}
        },
    },
)


def test_codex_subscription_streams_from_chatgpt_with_the_platform_login(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """订阅模式直连 chatgpt.com:必须流式、低推理、轻量档打头,正文与用量从 SSE 里取。"""
    _codex_subscription(monkeypatch, [_SUB_LOGIN])
    seen: list[Any] = []

    def _urlopen(request: Any, **_k: Any) -> _Raw:
        seen.append(request)
        return _Raw(_TITLE_STREAM)

    monkeypatch.setattr(model_oneshot.urllib.request, "urlopen", _urlopen)
    store = _Store()

    result = run_oneshot(store, _operator(), prompt="hi", engine="codex")

    assert result["text"] == "修复空指针"
    assert result["model"] == "gpt-6-luna"
    (request,) = seen
    assert request.full_url == "https://chatgpt.com/backend-api/codex/responses"
    headers = {k.lower(): v for k, v in request.header_items()}
    assert headers["authorization"] == "Bearer tok-1"
    assert headers["chatgpt-account-id"] == "acct-1"
    body = json.loads(request.data.decode())
    assert body["stream"] is True
    assert body["reasoning"] == {"effort": "low"}  # 目录里声明的最低档,与声明顺序无关
    assert "max_output_tokens" not in body
    assert store.calls[0]["engine"] == "codex"
    assert (store.calls[0]["input_tokens"], store.calls[0]["cache_read_tokens"]) == (30, 1)


@pytest.mark.parametrize(
    ("status", "replacement", "expected_tokens"),
    [(401, "valid", ["stale", "valid"]), (401, None, ["stale"]), (401, "stale", ["stale"]), (403, None, ["stale"])],
)
def test_claude_subscription_only_retries_401_with_a_new_token(
    monkeypatch: pytest.MonkeyPatch, status: int, replacement: str | None, expected_tokens: list[str],
) -> None:
    tokens = []
    refreshes = []
    monkeypatch.setattr(model_oneshot.subscription_pool, "account_for", lambda engine, operator_id: "assigned")
    monkeypatch.setattr(model_oneshot, "_oneshot_target", lambda *_: (
        "http://x/messages", {"Authorization": "Bearer stale"}, model_oneshot.WIRE_ANTHROPIC
    ))

    def refresh(stale_token: str, *, account: str) -> str | None:
        refreshes.append((stale_token, account))
        return replacement

    def urlopen(request: Any, **kwargs: Any) -> _Raw:
        token = request.get_header("Authorization").removeprefix("Bearer ")
        tokens.append(token)
        if token != "valid":
            raise model_oneshot.urllib.error.HTTPError(request.full_url, status, "denied", {}, io.BytesIO(b"{}"))
        return _Raw(_OK_BODY)

    monkeypatch.setattr(model_oneshot.engine_auth, "get_fresh_access_token", refresh)
    monkeypatch.setattr(model_oneshot.urllib.request, "urlopen", urlopen)
    if replacement == "valid":
        assert run_oneshot(_Store(), _operator(), prompt="hi")["text"]
    else:
        with pytest.raises(OneShotError) as exc:
            run_oneshot(_Store(), _operator(), prompt="hi")
        assert exc.value.code == "auth_invalid"
    assert tokens == expected_tokens
    assert refreshes == ([("stale", "assigned")] if status == 401 else [])


def test_codex_subscription_renews_the_login_once_on_401(monkeypatch: pytest.MonkeyPatch) -> None:
    """平台 token 被换代:续期一次后用新 token 重试同一个模型,而不是换模型或报错。"""
    _codex_subscription(monkeypatch, [_SUB_LOGIN])
    renewed = {**_SUB_LOGIN, "accessToken": "tok-2"}
    stale: list[Any] = []
    monkeypatch.setattr(
        model_oneshot.codex_auth,
        "refresh",
        lambda *, stale_access_token, account: stale.append(stale_access_token) or renewed,
    )
    tokens: list[str] = []

    def _urlopen(request: Any, **_k: Any) -> _Raw:
        tokens.append(dict(request.header_items())["Authorization"])
        if len(tokens) == 1:
            raise model_oneshot.urllib.error.HTTPError(
                request.full_url, 401, "unauthorized", {}, io.BytesIO(b"{}")
            )
        return _Raw(_TITLE_STREAM)

    monkeypatch.setattr(model_oneshot.urllib.request, "urlopen", _urlopen)

    result = run_oneshot(_Store(), _operator(), prompt="hi", engine="codex")

    assert result["model"] == "gpt-6-luna"
    assert stale == ["tok-1"]
    assert tokens == ["Bearer tok-1", "Bearer tok-2"]


def test_codex_subscription_stream_failure_falls_through(monkeypatch: pytest.MonkeyPatch) -> None:
    """流里报 response.failed 算上游失败:换下一个候选,而不是把空串当标题。"""
    _codex_subscription(monkeypatch, [_SUB_LOGIN])
    models: list[str] = []

    def _urlopen(request: Any, **_k: Any) -> _Raw:
        models.append(json.loads(request.data.decode())["model"])
        if len(models) == 1:
            return _Raw(_sse({"type": "response.failed", "response": {"error": {"code": "x"}}}))
        return _Raw(_TITLE_STREAM)

    monkeypatch.setattr(model_oneshot.urllib.request, "urlopen", _urlopen)

    result = run_oneshot(_Store(), _operator(), prompt="hi", engine="codex")

    assert models == ["gpt-6-luna", "gpt-6-astra"]
    assert result["text"] == "修复空指针"


def test_codex_subscription_effort_follows_what_each_model_declares(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """推理档不写死:下一代模型最低档变了就跟着变,没声明档位的模型不带 reasoning。"""
    _codex_subscription(monkeypatch, [_SUB_LOGIN])
    monkeypatch.setattr(
        model_oneshot.modelsmod,
        "list_models",
        lambda **_: {
            "models": [
                {"id": "gpt-7-luna", "efforts": ["medium", "high"]},
                {"id": "gpt-7-mini", "efforts": []},
            ]
        },
    )
    bodies: list[dict[str, Any]] = []

    def _urlopen(request: Any, **_k: Any) -> _Raw:
        bodies.append(json.loads(request.data.decode()))
        if len(bodies) == 1:
            return _Raw(_sse({"type": "response.failed"}))
        return _Raw(_TITLE_STREAM)

    monkeypatch.setattr(model_oneshot.urllib.request, "urlopen", _urlopen)

    run_oneshot(_Store(), _operator(), prompt="hi", engine="codex")

    assert [b["model"] for b in bodies] == ["gpt-7-luna", "gpt-7-mini"]
    assert bodies[0]["reasoning"] == {"effort": "medium"}
    assert "reasoning" not in bodies[1]


def test_codex_subscription_without_a_login_never_uses_claude(monkeypatch: pytest.MonkeyPatch) -> None:
    """节点没挂平台 ChatGPT 登录:如实报认证不可用,不许悄悄改用 Claude 或网关凭证。"""
    _codex_subscription(monkeypatch, [_SUB_LOGIN])

    def _no_login(account: str = "default") -> Any:
        raise model_oneshot.codex_auth.CodexAuthError("missing", "codex_subscription_not_configured")

    monkeypatch.setattr(model_oneshot.codex_auth, "current_login", _no_login)

    def _urlopen(*_a: Any, **_k: Any) -> Any:  # pragma: no cover - 不该被调用
        raise AssertionError("must not dispatch without a platform login")

    monkeypatch.setattr(model_oneshot.urllib.request, "urlopen", _urlopen)

    with pytest.raises(OneShotError) as e:
        run_oneshot(_Store(), _operator(), prompt="hi", engine="codex")
    assert e.value.code == "auth_invalid"


def test_unknown_engine_is_rejected() -> None:
    with pytest.raises(OneShotError) as e:
        run_oneshot(_Store(), _operator(), prompt="hi", engine="pi")
    assert e.value.code == "bad_params"


def test_responses_usage_does_not_double_count_cached_tokens(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Responses 的 input_tokens **含**缓存；直接照搬会把缓存部分记两次。"""
    monkeypatch.setattr(model_oneshot.platset, "gateway_base", lambda: "http://gw")
    monkeypatch.setattr(model_oneshot.platset, "gateway_api_key", lambda: "k")
    monkeypatch.setattr(
        model_oneshot.modelsmod, "list_models", lambda **_: {"models": [{"id": "gpt-5.6-sol"}]}
    )
    monkeypatch.setattr(model_oneshot.modelsmod, "gateway_model_ids", lambda: ["gpt-5.6-sol"])

    class _Response:
        def __enter__(self) -> "_Response":
            return self

        def __exit__(self, *_: object) -> None:
            return None

        def read(self, _n: int) -> bytes:
            return (
                b'{"output":[{"content":[{"type":"output_text","text":"t"}]}],'
                b'"usage":{"input_tokens":1000,"output_tokens":5,'
                b'"input_tokens_details":{"cached_tokens":900}}}'
            )

    monkeypatch.setattr(
        model_oneshot.urllib.request, "urlopen", lambda *_a, **_k: _Response()
    )
    store = _Store()

    run_oneshot(store, _operator(), prompt="hi", engine="codex")

    # engine=codex 时 _record_usage 必须把 engine 带给 record_usage——否则 codex 的
    # 辅助调用被记成 claude（旧账）或被拒绝（新契约）。
    assert store.calls[0]["engine"] == "codex"
    assert store.calls[0]["input_tokens"] == 100  # 1000 - 900,不重复计
    assert store.calls[0]["cache_read_tokens"] == 900


def test_candidates_ignore_the_operator_model_group(monkeypatch: pytest.MonkeyPatch) -> None:
    """辅助调用不受账号模型分组限制:分组里没有轻量档,候选照样先是轻量档。"""
    asked: list[Any] = []

    def _list_models(**kwargs: Any) -> dict[str, Any]:
        asked.append(kwargs.get("operator"))
        return CATALOG

    monkeypatch.setattr(model_oneshot.modelsmod, "list_models", _list_models)
    assert resolve_model_candidates(None)[0] == "claude-haiku-4-5"
    assert asked == [None]
