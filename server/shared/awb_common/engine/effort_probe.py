"""Per-model reasoning-effort probing against the live upstream.

网关 ``/v1/models`` 不报能力（实测只有 id/object/created/owned_by/
supported_endpoint_types），官方 ``/v1/models`` 虽然在订阅模式给了
``capabilities.effort``，但网关模式什么都没有 —— 于是管理端的「推理强度」长期是
按模型 id 猜的（``models._heuristic_efforts``）。这个模块负责拿真实请求问上游。

**探测只在 per-model 基线上做减法，绝不加档**（v4 的结论，也是唯一站得住的模型）：

网关对 effort 常常**照单全收**——非法值也回 200。实测 lab 网关（New API）三条通道都会
回一句**网关自己的**枚举（``expected one of none, minimal, low, medium, high, xhigh,
max``），和是哪个模型无关：``deepseek-v4.1-flash`` / ``gpt-5.5`` / ``gpt-5.6-sol`` 一字
不差。拿「上游 200 = 有这档」反推集合，就是把网关的枚举当模型的档位 —— v3 探出来十几个
模型全是同一个全集，连只有 3 档的 flash 轻量模型都被撑成 6 档。

所以：

1. **档位集合** = per-model 基线（``models.baseline_efforts``：codex 自带目录 > 按模型名
   的启发式）**减去**会校验的通道**明确拒绝（400/422）**的档。上游没拒绝的一律保留，
   **不因 200 加档**。基线本就按模型不同，flash 这类轻量档只有三段。
2. **通道效力**（``native_effort_effective``）= 该引擎原生通道（Claude→``/v1/messages``、
   Codex→``/v1/responses``）对非法值认不认（4xx 即认、200 即不认）。这只说明「这条通道会
   不会解析 effort」，**不等于**某个档在模型上真的生效；单独记、单独标，不拿来定档位。

只有「会校验的通道拒绝了基线里的某档」才是**模型级**证据（confidence=high、
``rejected`` 非空）。一个都没拒（上游全量接受）说明这轮没拿到模型级证据，集合就是基线，
如实标 low（管理端显示「未核实」），不吹成「实测」。

**两个引擎走不同协议**（与 ADR-0012 一致）：Claude 引擎原生打 ``/v1/messages``、
Codex 引擎原生打 ``/v1/responses``。用错协议会得出与真实使用不符的结论。
"""

from __future__ import annotations

import json
import re
import socket
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from typing import Any

from awb_common import json_codec
from awb_common.engine import ENGINE_CLAUDE, ENGINE_CODEX, DEFAULT_ENGINE, VALID_ENGINES
from awb_common.engine.gateway_url import gateway_endpoint
from awb_common.engine.models import effort_ids_for_engine
from awb_common.admin import platform_settings as platset

#: 单次请求超时。**必须小**：实测网关上的推理模型在给足 max_tokens 时会一直想到超时
#: （512 token 的题实测 15s+ 不返回），而小预算（64）稳定 2s 内出字。探测是「问一句
#: 能不能发出去」，不是要它把题做完，所以预算小、超时短。
PROBE_TIMEOUT_SEC = 12.0
#: 逐档实测的输出预算。**必须小**：给大预算会让推理模型把时间全烧在思考上、迟迟不返回，
#: 整个探测被拖到分钟级。64 token 够判断「这档被不被拒绝」——探测只看 HTTP 状态，
#: 不再从产出量反推档位（网关放行一切时那个信号是假的）。
SWEEP_MAX_OUTPUT_TOKENS = 64
#: 同一模型的各档并发数。逐档串行在慢上游上会把单模型拖到分钟级（曾实测 111s/模型），
#: 而档位之间互不依赖，并发发即可。
PROBE_LEVEL_WORKERS = 6
MAX_RESPONSE_BYTES = 1_048_576

#: 探测结果的格式版本。**探测方法学变了就+1**：结果按版本读，旧版本条目一律当没探过
#: （回落上报 / 启发式），否则旧方法学算出来的错结论会一直挂在管理端。v2 起区分
#: 「档位集合」与「原生通道认不认 effort」；v3 起原生不校验时改问 chat；v4 起改成
#: **只在 per-model 基线上做减法**（v2/v3 都把「上游 200」当成「有这档」，探出来的
#: 是网关枚举而非模型档位，全部作废重探）。
PROBE_VERSION = 4

#: 探测用的题：短、确定性高，只用来判断「这档能不能发出去、有没有思考」。
_PROBE_PROMPT = "What is 17*23? Answer with just the number."

#: 非法 effort 值：上游若校验就会回 400 并自报合法集合；若静默 200 则说明这条通道不认它。
_ILLEGAL_LEVEL = "__awb_probe__"

_SECRET_PATTERNS = (
    re.compile(r"(?i)(authorization\s*[:=]\s*bearer\s+)[^\s,;\"']+"),
    re.compile(r"\bsk-[A-Za-z0-9_-]{8,}\b"),
)

#: 上游自报合法集合的两种文案。
_SELF_REPORT_PATTERNS = (
    re.compile(r"Supported values are:\s*(.+?)(?:\.|$)", re.IGNORECASE),
    re.compile(r"must be one of:\s*(.+?)(?:\.|$)", re.IGNORECASE),
)
_QUOTED = re.compile(r"'([a-zA-Z_-]+)'")

#: 协议标签。``messages`` / ``responses`` 是引擎原生通道，``chat`` 是校验兜底通道。
PROTOCOL_MESSAGES = "messages"
PROTOCOL_RESPONSES = "responses"
PROTOCOL_CHAT = "chat"


def _sanitize(value: Any) -> str:
    text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
    for secret in (platset.gateway_api_key(ENGINE_CLAUDE), platset.gateway_api_key(ENGINE_CODEX)):
        if secret:
            text = text.replace(secret, "[REDACTED]")
    for pattern in _SECRET_PATTERNS:
        text = pattern.sub(lambda m: (m.group(1) if m.lastindex else "") + "[REDACTED]", text)
    text = " ".join(text.split())
    return text[:400]


def _parse_self_reported_levels(detail: str) -> list[str] | None:
    """从 400 错误文案里抽上游自报的合法档位集合。抽不到返回 None。"""
    for pattern in _SELF_REPORT_PATTERNS:
        match = pattern.search(detail)
        if not match:
            continue
        found = [item.lower() for item in _QUOTED.findall(match.group(1))]
        # new-api 的 DeepSeek 文案把参数名也放在引号里（'reasoning_effort'），过滤掉。
        levels = [item for item in found if item and item not in ("reasoning_effort", "effort")]
        if levels:
            return levels
    return None


def _request(url: str, headers: dict[str, str], payload: dict[str, Any], *, timeout: float) -> tuple[int | None, Any, str]:
    """发一次请求，返回 (status, parsed_json|None, raw_text)。网络异常 status=None。"""
    body = json_codec.dump_bytes(payload)
    request = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read(MAX_RESPONSE_BYTES + 1).decode("utf-8", errors="replace")
            status = int(response.getcode())
    except urllib.error.HTTPError as exc:
        status = int(exc.code)
        try:
            raw = exc.read(MAX_RESPONSE_BYTES + 1).decode("utf-8", errors="replace")
        except Exception:  # noqa: BLE001
            raw = str(exc.reason or exc)
    except (TimeoutError, socket.timeout):
        return None, None, "timeout"
    except urllib.error.URLError as exc:
        return None, None, _sanitize(str(getattr(exc, "reason", exc)))
    except Exception as exc:  # noqa: BLE001 — 探测绝不因单次异常炸掉整轮
        return None, None, _sanitize(exc)
    try:
        return status, json_codec.loads(raw), raw
    except json.JSONDecodeError:
        return status, None, raw


def _error_text(payload: Any, raw: str) -> str:
    if isinstance(payload, dict):
        error = payload.get("error")
        if isinstance(error, dict):
            return str(error.get("message") or error.get("type") or raw)
        if isinstance(error, str):
            return error
        message = payload.get("message")
        if isinstance(message, str):
            return message
    return raw


def _claude_request_spec(level: str | None) -> tuple[dict[str, Any], dict[str, str]]:
    """Claude 引擎（Messages 协议）的一次探测请求。``level=None`` 表示不带档位。"""
    payload: dict[str, Any] = {
        "model": "",  # 调用方填
        "max_tokens": SWEEP_MAX_OUTPUT_TOKENS,
        "messages": [{"role": "user", "content": _PROBE_PROMPT}],
    }
    if level is not None:
        # Claude Code 真实形状：``output_config.effort`` + effort beta 头
        # （见 cli.js 的 c6A()：K.effort=q 并 push effort-2025-11-24）。
        payload["effort"] = level
        payload["output_config"] = {"effort": level}
    return payload, {"anthropic-beta": "oauth-2025-04-20,effort-2025-11-24"}


def _codex_request_spec(level: str | None) -> tuple[dict[str, Any], dict[str, str]]:
    """Codex 引擎（Responses 协议）的一次探测请求。"""
    payload: dict[str, Any] = {
        "model": "",  # 调用方填
        "input": _PROBE_PROMPT,
        "max_output_tokens": SWEEP_MAX_OUTPUT_TOKENS,
    }
    if level is not None:
        payload["reasoning"] = {"effort": level}
    return payload, {}


def _chat_request_spec(level: str | None) -> tuple[dict[str, Any], dict[str, str]]:
    """备用校验通道（Chat Completions 协议）的一次探测请求。

    档位字段是 OpenAI 风格的顶层 ``reasoning_effort``。原生通道不校验 effort 时用它看看
    这条会不会校验（实测 lab 网关的 chat 会回 400 + 自报集合）；它只当「会不会拒绝某档」
    的第二判据，**不用它定档位集合**（它给的也是网关枚举）。
    """
    payload: dict[str, Any] = {
        "model": "",  # 调用方填
        "max_tokens": SWEEP_MAX_OUTPUT_TOKENS,
        "messages": [{"role": "user", "content": _PROBE_PROMPT}],
    }
    if level is not None:
        payload["reasoning_effort"] = level
    return payload, {}


#: 网关抖动/过载时会回的瞬时状态码：这是「这次没答上来」，不是「上游拒绝该档」。
#: 探测必须把它和确定性 4xx（400/422 = 明确不支持）分开，否则会把网关打嗝误判成
#: 「该档不支持」，进而给出错的档位集合。
_TRANSIENT_STATUSES = frozenset({429, 500, 502, 503, 504})


def _send_retry(send: Any, level: str | None) -> tuple[int | None, Any, str]:
    """发一次请求，网络类失败与瞬时 5xx/429 各重试一次。

    网关抖动是常态（实测同一请求 2s→11.5s→超时，模型映射/限流时回 503），一次失败
    不足以断定「通道不认 effort」「该档不支持」或「上游不可达」。400/422 是确定性答复，
    不重试。
    """
    status: int | None = None
    payload: Any = None
    raw = ""
    for _attempt in range(3):
        status, payload, raw = send(level)
        if status is not None and status not in _TRANSIENT_STATUSES:
            break
    return status, payload, raw


def _native_endpoint(engine: str) -> tuple[str, str]:
    """该引擎原生通道的 URL 与协议标签。"""
    base = (platset.gateway_base(engine) or "").rstrip("/")
    if engine == ENGINE_CODEX:
        return gateway_endpoint(base, "/v1/responses"), PROTOCOL_RESPONSES
    return gateway_endpoint(base, "/v1/messages"), PROTOCOL_MESSAGES


#: 会被当成「上游在解析 effort 取值」的确定性状态码 —— 400/422 = 这个取值非法。
_VALIDATING_STATUSES = frozenset({400, 422})


def probe_model_efforts(
    model_id: str,
    *,
    engine: str = DEFAULT_ENGINE,
    timeout_sec: float = PROBE_TIMEOUT_SEC,
) -> dict[str, Any]:
    """探一个模型在某引擎下真实支持的档位。返回结果形状见 ``_result``。

    **只在 per-model 基线上做减法**：基线（``models.baseline_efforts``）是「这个模型按
    自带目录 / 名字应该有哪些档」；探测只从会校验的通道拿掉上游**明确拒绝（400/422）**的
    档，上游没拒绝的一律保留。绝不因「上游回 200」加档 —— 那正是 v3 把网关自己的枚举
    当成模型档位、把 3 档撑成 6 档的错处。
    """
    eng = engine if engine in VALID_ENGINES else DEFAULT_ENGINE
    started = time.monotonic()
    baseline = _baseline_efforts(model_id, eng)
    baseline_source = _baseline_source(model_id, eng)
    if not baseline:
        return _result(
            model_id, eng, started, ok=False, code="NO_BASELINE",
            detail="no per-model effort baseline to subtract from",
        )
    key = platset.gateway_api_key(eng)
    base = (platset.gateway_base(eng) or "").rstrip("/")
    if not base:
        return _result(
            model_id, eng, started, ok=False, code="NO_GATEWAY",
            detail="gateway base URL unavailable", baseline_efforts=baseline,
        )
    if not key:
        return _result(
            model_id, eng, started, ok=False, code="NO_KEY",
            detail="gateway API key unavailable", baseline_efforts=baseline,
        )

    native_url, native_protocol = _native_endpoint(eng)
    base_headers = {"Accept": "application/json", "Content-Type": "application/json", "Authorization": f"Bearer {key}"}
    native_headers = dict(base_headers)
    if eng == ENGINE_CLAUDE:
        native_headers["x-api-key"] = key
        native_headers["anthropic-version"] = "2023-06-01"

    def send_native(level: str | None) -> tuple[int | None, Any, str]:
        spec, extra = _codex_request_spec(level) if eng == ENGINE_CODEX else _claude_request_spec(level)
        spec["model"] = model_id
        return _request(native_url, {**native_headers, **extra}, spec, timeout=timeout_sec)

    def send_chat(level: str | None) -> tuple[int | None, Any, str]:
        spec, extra = _chat_request_spec(level)
        spec["model"] = model_id
        return _request(
            gateway_endpoint(base, "/v1/chat/completions"), {**base_headers, **extra}, spec, timeout=timeout_sec
        )

    # ── 阶段 1：原生通道的非法值 → 这条通道认不认 effort（通道效力）────────
    native_status, native_payload, native_raw = _send_retry(send_native, _ILLEGAL_LEVEL)
    if native_status is None:
        return _result(
            model_id, eng, started, ok=False, code="UPSTREAM_UNREACHABLE", detail=native_raw,
            protocol=native_protocol, baseline_efforts=baseline,
        )
    if native_status in _VALIDATING_STATUSES:
        # 原生通道会校验 → 引擎真正发送的就是它，直接用它做减法。
        return _subtract(
            model_id, eng, started, baseline, baseline_source, send_native,
            protocol=native_protocol, native_protocol=native_protocol,
            native_effort_effective=True,
            reported=_parse_self_reported_levels(_error_text(native_payload, native_raw)),
        )
    if native_status >= 400:
        # 4xx 但不是「取值非法」：404 模型不存在、401/403 凭据问题 —— 都不是档位结论。
        code = "MODEL_NOT_FOUND" if native_status == 404 else f"HTTP_{native_status}"
        return _result(
            model_id, eng, started, ok=False, code=code,
            detail=_error_text(native_payload, native_raw), protocol=native_protocol,
            baseline_efforts=baseline,
        )

    # 原生回 2xx = 对非法 effort 照单全收（不校验）。换 chat 看它会不会校验。
    chat_status, chat_payload, chat_raw = _send_retry(send_chat, _ILLEGAL_LEVEL)
    if chat_status in _VALIDATING_STATUSES:
        return _subtract(
            model_id, eng, started, baseline, baseline_source, send_chat,
            protocol=PROTOCOL_CHAT, native_protocol=native_protocol,
            native_effort_effective=False,
            reported=_parse_self_reported_levels(_error_text(chat_payload, chat_raw)),
            native_muted=True,
        )
    # 两条通道都不校验 effort → 一根「某档被拒」的模型级证据都拿不到。集合只能是基线本身，
    # 如实标 low（管理端显示「未核实」），并把「原生通道不认 effort」单独说清。
    chat_also_mute = chat_status is not None and chat_status < 400
    note = (
        f"本网关 {native_protocol} 通道不校验 effort（非法值也回 200"
        + (f"，{PROTOCOL_CHAT} 通道同样如此" if chat_also_mute else "")
        + "）；档位为按模型名/自带目录的基线，未获模型级核实"
    )
    return _result(
        model_id, eng, started, ok=True, efforts=baseline, default=_pick_default(baseline),
        method="baseline", confidence="low", protocol=native_protocol,
        baseline_efforts=baseline, baseline_source=baseline_source, rejected=[],
        native_protocol=native_protocol, native_effort_effective=False,
        channel_note=note,
        detail="upstream accepted the illegal value; no model-level evidence, keeping baseline",
    )


def _subtract(
    model_id: str,
    engine: str,
    started: float,
    baseline: list[str],
    baseline_source: str,
    send: Any,
    *,
    protocol: str,
    native_protocol: str,
    native_effort_effective: bool,
    reported: list[str] | None,
    native_muted: bool = False,
) -> dict[str, Any]:
    """在会校验的通道上，从基线里拿掉上游明确拒绝（400/422）的档。

    上游若自报了合法集合，那是对**上游**合法的档；与基线取交集是又一次减法 ——
    **绝不用它加档**（网关自报的是它自己的枚举，跟模型无关）。自报集合与本引擎可选集
    交集为空时（例如 Claude 引擎下上游只报了 codex 的档）当没自报，不据此清空基线。

    只有真拿掉了档才是模型级证据（confidence=high）；一个都没拒说明这轮没结论，
    集合就是基线，标 low，不吹成「实测」。
    """
    legal_levels = _legal_levels(reported, engine) if reported else []
    legal = set(legal_levels) if legal_levels else None

    def probe_one(level: str) -> tuple[str, bool | None]:
        status, _payload, _raw = _send_retry(send, level)
        if status is None or status in _TRANSIENT_STATUSES:
            return level, None  # 探不出结论 → 按保留处理
        return level, status < 400  # 4xx = 明确拒绝；2xx = 接受

    workers = min(PROBE_LEVEL_WORKERS, len(baseline)) or 1
    with ThreadPoolExecutor(max_workers=workers) as pool:
        observed = dict(pool.map(probe_one, baseline))

    rejected = sorted(
        [
            level
            for level in baseline
            if observed.get(level) is False or (legal is not None and level not in legal)
        ],
        key=_level_order(engine),
    )
    kept = [level for level in baseline if level not in set(rejected)]
    # 被 reported 排除的档也算 rejected（上游自报的合法集合就是一次减法）。
    if not kept:
        return _result(
            model_id, engine, started, ok=True, efforts=[], default=None, method="subtract",
            confidence="high", protocol=protocol, baseline_efforts=list(baseline),
            baseline_source=baseline_source, rejected=rejected,
            native_protocol=native_protocol, native_effort_effective=native_effort_effective,
            detail=f"upstream rejected every baseline level: {rejected}",
        )
    removed = [level for level in baseline if level not in set(kept)]
    if removed:
        confidence = "high"
        detail = f"baseline {list(baseline)} minus upstream-rejected {removed}"
    else:
        confidence = "low"
        detail = "upstream rejected none of the baseline levels; no model-level evidence"
    note = None
    if native_muted:
        note = (
            f"本网关 {native_protocol} 通道不校验 effort（非法值照 200）；"
            f"档位取自 {protocol} 通道，该通道经 {native_protocol} 发送时 effort 可能不生效"
        )
    return _result(
        model_id, engine, started, ok=True, efforts=kept, default=_pick_default(kept),
        method="subtract", confidence=confidence, protocol=protocol,
        baseline_efforts=list(baseline), baseline_source=baseline_source, rejected=rejected,
        native_protocol=native_protocol, native_effort_effective=native_effort_effective,
        channel_note=note, detail=detail,
    )


def _legal_levels(raw: list[str], engine: str) -> list[str]:
    allowed = set(effort_ids_for_engine(engine))
    out: list[str] = []
    for item in raw:
        eid = str(item).strip().lower()
        # 上游可能报 ``none``/``off``：``none`` 是关闭档，只在没有其它档时保留，
        # 单独由 close_level 表达；这里先按引擎可选集过滤。
        if eid in allowed and eid not in out:
            out.append(eid)
    if out:
        return out
    # 上游报了集合但全部不在本引擎可选集里（例如 Claude 引擎下上游报 ultra）：
    # 保留交集失败的事实，返回空由调用方标注，不硬塞非法档。
    return []


def _baseline_efforts(model_id: str, engine: str) -> list[str]:
    """这个模型在某引擎下的档位基线（探测只在这个集合上做减法）。

    基线是**按模型**的：codex 自带的 bundled 目录（官方明说的能力）优先，其次按模型名
    的启发式（``models.baseline_efforts``）。两者都按该引擎的可选集过滤。

    这里**不读**探测结果 / 网关上报：探测结果就是要被本模块重写的对象，拿它当基线会
    自我循环；网关上报在网关模式下通常是空的。
    """
    from awb_common.engine import models as modelsmod

    return modelsmod.baseline_efforts(model_id, engine=engine)


def _baseline_source(model_id: str, engine: str) -> str:
    """基线的来源标签（bundled / heuristic），用于管理端说明。"""
    from awb_common.engine import models as modelsmod

    return modelsmod.baseline_effort_source(model_id, engine=engine)


def _level_order(engine: str) -> Any:
    order = {eid: i for i, eid in enumerate(effort_ids_for_engine(engine))}
    return lambda eid: order.get(eid, 99)


def _pick_default(levels: list[str] | None) -> str | None:
    if not levels:
        return None
    if "high" in levels:
        return "high"
    if "medium" in levels:
        return "medium"
    return levels[-1]


def _result(
    model_id: str,
    engine: str,
    started: float,
    *,
    ok: bool,
    efforts: list[str] | None = None,
    default: str | None = None,
    method: str | None = None,
    confidence: str | None = None,
    code: str | None = None,
    detail: str = "",
    protocol: str | None = None,
    native_protocol: str | None = None,
    native_effort_effective: bool | None = None,
    channel_note: str | None = None,
    baseline_efforts: list[str] | None = None,
    baseline_source: str | None = None,
    rejected: list[str] | None = None,
) -> dict[str, Any]:
    out: dict[str, Any] = {
        "model_id": model_id,
        "engine": engine,
        "ok": ok,
        "probe_version": PROBE_VERSION,
        "protocol": protocol,
        "method": method,
        "confidence": confidence,
        "latency_ms": max(0, round((time.monotonic() - started) * 1000)),
        "detail": _sanitize(detail),
    }
    if code:
        out["code"] = code
    if ok:
        out["efforts"] = list(efforts or [])
        out["default_effort"] = default
        out["probed_at"] = int(time.time())
    if native_protocol:
        out["native_protocol"] = native_protocol
    if native_effort_effective is not None:
        out["native_effort_effective"] = native_effort_effective
    if channel_note:
        out["channel_note"] = _sanitize(channel_note)
    if baseline_efforts is not None:
        out["baseline_efforts"] = list(baseline_efforts)
    if baseline_source:
        out["baseline_source"] = baseline_source
    if rejected is not None:
        out["rejected"] = list(rejected)
    return out


__all__ = ["probe_model_efforts", "PROBE_TIMEOUT_SEC"]
