"""lab 的假模型：站在真网关前面，带 ACC-FAKE 指令的请求按脚本回话，其余原样转给真网关。

引擎 CLI（Claude Code、Codex）、MCP、沙箱、计量都是真的，只有模型是假的，所以用例跑得快、结果固定。

指令写在发给 agent 的话、团队任务描述、评论、员工指令里都行（系统提示、用户消息、工具结果里都会找）：

    ACC-FAKE [{"tool": "issue_get", "input": {"id": "S-1"}}, {"bash": "echo hi > a.txt"}, {"text": "done"}]

列表里每一项是 agent 的一次回话，按顺序用掉：
- ``{"text": "..."}``：回一段文字，这一轮结束
- ``{"tool": "<工具名或后缀>", "input": {...}}``：调一个工具。工具名按后缀去请求里引擎给的工具列表里找；
  团队工具（``issue_get`` 这类）列表里没有，就包成 ``kwork_team`` 的 ``call_tool({name, args})``。
  Claude 把 MCP 工具延迟加载时，先替它调一次 ``ToolSearch`` 载进来（这一步不算脚本里的一次回话）；
  Codex 的 code mode 只给一个 ``exec``，就写一段 JS 经 ``tools.<名字>(...)`` 去调
- ``{"bash": "<命令>"}``：跑一条 shell 命令（Claude 的 Bash、Codex 的 shell / exec_command）；
  带 ``"escalate": true`` 时 Codex 申请沙箱外执行（``require_escalated``，会弹审批）
- 任一项可带 ``"sleep": 秒数``：先等这么久再回（测打断、超时用）
- ``{"error": "..."}``：返回 400，这一轮以失败结束（4xx 引擎不重试）
- ``{"recall": "<正则>"}``：在整份请求里（系统提示、历史消息、工具列表；指令本身除外）找这个正则，
  把不重复的匹配用空格连起来回出去（正则带分组时取第一组），一个都没有回 ``RECALL-NONE``。
  用来证明续接的上文、技能、工具确实送到了模型
- ``{"when": "<正则>", "text": "..."}``：条件步骤，不占顺序。请求里（指令本身除外）匹配到这个正则就直接照它回，
  管同一段对话里 Server 另起的单次请求（起标题、预测下一句这类，它们的提示词里也带着这条指令）
- 工具参数里的字符串可以写 ``{{recall:<正则>}}``，换成上面 recall 的结果；整串就是这个模板、结果又是纯数字时换成整数。
  用来把上一个工具的返回值（比如 ``next_offset``）带进下一个工具调用
脚本用完了还在调，就回 ``ACC-FAKE done`` 结束这一轮。每次回话的用量固定：输入 USAGE_IN、输出 USAGE_OUT。

按请求里最靠后的那条指令走，从它第一次出现的地方数 agent 已经回过几次（被工具结果原样带回来不算新指令）；
agent 自己说的话（含调工具的参数）不算指令来源。
团队任务的提示词不带描述：员工指令里放一段「先 issue_get 读任务」的开场脚本，读回来的描述里那条更靠后，接着就由它管。
请求里没有工具（起标题、摘要、起草这类）时：脚本这一步是文字就照回，否则只回一句敷衍话。

    FAKE_MODEL_UPSTREAM=http://192.0.2.13:3000 python3 fake_model.py   # 默认听 0.0.0.0:3000
"""

from __future__ import annotations

import gzip
import http.client
import json
import os
import re
import secrets
import sys
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

MARK = "ACC-FAKE"
USAGE_IN = 100
USAGE_OUT = 20
DONE_TEXT = "ACC-FAKE done"
AUX_TEXT = "acc fake"


# ---------- 脚本 ----------


def strings(value: Any) -> list[str]:
    """一段请求内容里的所有字符串。像 JSON 的字符串先解开再往里找：工具结果常是 JSON 文本，
    任务描述里的指令、recall 要找的字段在里面是转义过的（Codex code mode 的 exec 输出还会再套一层）。"""
    out: list[str] = []

    def walk(v: Any) -> None:
        if isinstance(v, str):
            t = v.strip()
            parsed = None
            if t[:1] in "{[" and t[-1:] in "}]":
                try:
                    parsed = json.loads(t)
                except ValueError:
                    pass
            if parsed is not None and MARK in t:  # 指令只认解开后的那份，免得转义过的原文被当成坏指令
                walk(parsed)
                return
            out.append(v)
            if parsed is not None:  # 原文、解开一层的 JSON 文本（带键名）、里面的字符串都留着给 recall 找
                out.append(json.dumps(parsed, ensure_ascii=False))
                walk(parsed)
        elif isinstance(v, dict):
            for x in v.values():
                walk(x)
        elif isinstance(v, list):
            for x in v:
                walk(x)

    walk(value)
    return out


def parse_script(text: str) -> list[dict] | None:
    """一段文字里最后一条能解析的 ACC-FAKE 指令；没有返回 None。"""
    at = text.rfind(MARK)
    while at >= 0:
        try:
            steps, _ = json.JSONDecoder().raw_decode(text[at + len(MARK):].lstrip())
            if isinstance(steps, list) and all(isinstance(x, dict) for x in steps):
                return steps
        except ValueError:
            pass
        sys.stderr.write(f"ACC-FAKE 指令解析不了，跳过：{text[at:at + 200]!r}\n")
        at = text.rfind(MARK, 0, at)
    return None


#: 一个回合单位：(里面的字符串, 是不是 agent 的一次回话)。agent 自己说的话（含它调工具的参数）不算指令来源，
#: 否则脚本让员工发一条带指令的评论，下一次请求就被它自己的评论接管了。
Turn = tuple[list[str], bool]


def find_script(turns: list[Turn]) -> tuple[list[dict], int] | None:
    """返回 (最靠后的那条指令, 它之后 agent 已经回了几次)；整份请求里没有指令返回 None。

    指令可以在系统提示、用户消息、工具结果里：团队任务的提示词不带描述，员工先 issue_get，
    描述（连同指令）是在工具结果里才出现的。同一条指令后面又被工具结果原样带回来（issue_status 返回整个任务），
    从它第一次出现的地方数，不重新开始；内容不同的新指令才接管。
    """
    found: list[tuple[int, list[dict]]] = []
    for i, (texts, is_reply) in enumerate(turns):
        if is_reply:
            continue
        script = None
        for t in texts:
            script = parse_script(t) or script
        if script is not None:
            found.append((i, script))
    if not found:
        return None
    script = found[-1][1]
    first = next(i for i, sc in found if sc == script)
    return script, sum(1 for _, r in turns[first + 1:] if r)


def recall(pattern: str, body: Any) -> str:
    """整份请求里所有字符串（去掉 ACC-FAKE 指令本身）里，pattern 的不重复匹配。"""
    texts: list[str] = []
    for v in strings(body):
        at = v.find(MARK)
        while at >= 0:  # 指令里就写着这个正则，不能让它匹配到自己
            rest = v[at + len(MARK):]
            try:
                _, end = json.JSONDecoder().raw_decode(rest.lstrip())
                v = v[:at] + rest.lstrip()[end:]
            except ValueError:
                v = v[:at] + rest
            at = v.find(MARK)
        texts.append(v)
    found = list(dict.fromkeys(m.group(1) if m.re.groups else m.group(0) for m in re.finditer(pattern, "\n".join(texts))))
    return " ".join(found) or "RECALL-NONE"


_TEMPLATE = re.compile(r"\{\{recall:(.+?)\}\}")


def fill(value: Any, body: Any) -> Any:
    """把工具参数里的 {{recall:正则}} 换成请求里找到的值。"""
    if isinstance(value, str):
        whole = _TEMPLATE.fullmatch(value)
        if whole:
            got = recall(whole.group(1), body)
            return int(got) if got.isdigit() else got
        return _TEMPLATE.sub(lambda m: recall(m.group(1), body), value)
    if isinstance(value, dict):
        return {k: fill(v, body) for k, v in value.items()}
    if isinstance(value, list):
        return [fill(v, body) for v in value]
    return value


TEAM_CALL = "kwork_team__call_tool"
#: Claude Code 把 MCP 工具延迟加载时，模型得先调它把工具载进来；这种回话不算脚本里的一步。
TOOL_SEARCH = "ToolSearch"


def route_tool(name: str, args: dict, tools: list[str], body: Any) -> tuple[str, dict]:
    """脚本里写的工具 → (实际调的工具, 参数)。

    列表里有就直接调。Claude 把 MCP 工具延迟加载时（列表里只有 ToolSearch）：请求里提到过 ``mcp__*__<名字>`` 就
    ``select:`` 载进来；没提到过就按名字搜一次（分配给员工的 MCP 库工具就是这样）。都没有就当团队工具：
    团队工具不是单独的 MCP 工具，统一走 kwork_team 的 call_tool({name, args})。
    """
    try:
        return pick_tool(name, tools), args
    except ValueError:
        pass
    hay = "\n".join(strings(body))
    if TOOL_SEARCH in tools:
        hit = re.search(rf"\bmcp__\w+?__{re.escape(name)}\b", hay)
        if hit:
            return TOOL_SEARCH, {"query": f"select:{hit.group(0)}", "max_results": 1}
        if not _claude_searched(body, name):
            return TOOL_SEARCH, {"query": name, "max_results": 5}
    try:
        return pick_tool(TEAM_CALL, tools), {"name": name, "args": args}
    except ValueError:
        pass
    if TOOL_SEARCH in tools:
        hit = re.search(rf"\bmcp__{TEAM_CALL}\b", hay)
        if hit:
            return TOOL_SEARCH, {"query": f"select:{hit.group(0)}", "max_results": 1}
    return pick_tool(name, tools), args  # 都找不到：抛出带可用列表的错误


def _claude_searched(body: Any, name: str) -> bool:
    return isinstance(body, dict) and any(
        isinstance(b, dict) and b.get("type") == "tool_use" and b.get("name") == TOOL_SEARCH
        and (b.get("input") or {}).get("query") == name
        for m in body.get("messages") or [] if m.get("role") == "assistant" and isinstance(m.get("content"), list)
        for b in m["content"])


def pick_tool(name: str, tools: list[str]) -> str:
    if name in tools:
        return name
    hits = [t for t in tools if t.endswith(name) and re.match(r"[^A-Za-z0-9]", t[-len(name) - 1:] or "_")]
    if len(hits) == 1:
        return hits[0]
    raise ValueError(f"工具 {name!r} 在引擎给的工具列表里{'有多个匹配 ' + str(hits) if hits else '找不到'}；可用：{tools}")


# ---------- Anthropic Messages（Claude Code） ----------


def anthropic_turns(body: dict) -> list[Turn]:
    head: list[Turn] = [(strings(body.get("system")), False)]
    return head + [(strings(m.get("content")), m.get("role") == "assistant" and not _only_tool_search(m))
                   for m in body.get("messages", [])]


def _only_tool_search(message: dict) -> bool:
    """这条 agent 回话只是去 ToolSearch 加载工具（假模型替脚本垫的一步），不算脚本里的一次回话。"""
    content = message.get("content")
    uses = [b for b in content if isinstance(b, dict) and b.get("type") == "tool_use"] if isinstance(content, list) else []
    return bool(uses) and all(b.get("name") == TOOL_SEARCH for b in uses)


def anthropic_tool_names(body: dict) -> list[str]:
    return [t.get("name", "") for t in body.get("tools") or [] if isinstance(t, dict)]


def anthropic_reply(step: dict | None, body: dict) -> tuple[list[dict], str]:
    """(content 块, stop_reason)"""
    if step is None:
        return [{"type": "text", "text": DONE_TEXT}], "end_turn"
    tools = anthropic_tool_names(body)
    if "bash" in step:
        return [_tool_use(pick_tool("Bash", tools), {"command": step["bash"]})], "tool_use"
    if "tool" in step:
        name, args = route_tool(step["tool"], step.get("input") or {}, tools, body)
        return [_tool_use(name, args)], "tool_use"
    return [{"type": "text", "text": str(step.get("text", DONE_TEXT))}], "end_turn"


def _tool_use(name: str, args: dict) -> dict:
    return {"type": "tool_use", "id": f"toolu_acc{secrets.token_hex(8)}", "name": name, "input": args}


def anthropic_sse(model: str, content: list[dict], stop: str) -> bytes:
    def ev(kind: str, data: dict) -> str:
        return f"event: {kind}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"

    msg = {
        "id": f"msg_acc{secrets.token_hex(8)}", "type": "message", "role": "assistant", "model": model,
        "content": [], "stop_reason": None, "stop_sequence": None,
        "usage": {"input_tokens": USAGE_IN, "output_tokens": 1, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0},
    }
    out = [ev("message_start", {"type": "message_start", "message": msg})]
    for i, block in enumerate(content):
        if block["type"] == "text":
            out.append(ev("content_block_start", {"type": "content_block_start", "index": i, "content_block": {"type": "text", "text": ""}}))
            out.append(ev("content_block_delta", {"type": "content_block_delta", "index": i, "delta": {"type": "text_delta", "text": block["text"]}}))
        else:
            start = dict(block, input={})
            out.append(ev("content_block_start", {"type": "content_block_start", "index": i, "content_block": start}))
            out.append(ev("content_block_delta", {"type": "content_block_delta", "index": i,
                                                  "delta": {"type": "input_json_delta", "partial_json": json.dumps(block["input"], ensure_ascii=False)}}))
        out.append(ev("content_block_stop", {"type": "content_block_stop", "index": i}))
    out.append(ev("message_delta", {"type": "message_delta", "delta": {"stop_reason": stop, "stop_sequence": None},
                                    "usage": {"output_tokens": USAGE_OUT}}))
    out.append(ev("message_stop", {"type": "message_stop"}))
    return "".join(out).encode()


def anthropic_json(model: str, content: list[dict], stop: str) -> bytes:
    return json.dumps({
        "id": f"msg_acc{secrets.token_hex(8)}", "type": "message", "role": "assistant", "model": model,
        "content": content, "stop_reason": stop, "stop_sequence": None,
        "usage": {"input_tokens": USAGE_IN, "output_tokens": USAGE_OUT, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0},
    }, ensure_ascii=False).encode()


# ---------- OpenAI Responses（Codex） ----------

_CALL_TYPES = {"function_call", "local_shell_call", "custom_tool_call"}


def responses_turns(body: dict) -> list[Turn]:
    items = body.get("input")
    if isinstance(items, str):
        items = [{"type": "message", "role": "user", "content": items}]
    turns: list[Turn] = [(strings(body.get("instructions")), False)]
    for it in items or []:
        kind = it.get("type", "message")
        if kind == "message":
            turns.append((strings(it.get("content")), it.get("role") == "assistant"))
        elif kind == "tool_search_call":  # 假模型替脚本垫的一步（把延迟加载的工具搜出来），不算一次回话
            continue
        elif kind in _CALL_TYPES:
            turns.append(([], True))
        elif kind in ("tool_search_output", "additional_tools"):  # 工具定义，不是工具结果
            continue
        else:  # function_call_output 这类：工具结果
            turns.append((strings(it.get("output")), False))
    return _merge_replies(turns)


def _merge_replies(turns: list[Turn]) -> list[Turn]:
    """Responses 一次回话可能产出好几个 item（说明文字 + 工具调用），连着的 agent item 只算一次回话。"""
    out: list[Turn] = []
    for t in turns:
        if t[1] and out and out[-1][1]:
            continue
        out.append(t)
    return out


def responses_tools(body: dict) -> list[dict]:
    """引擎给的全部工具：顶层 tools，加上 input 里 additional_tools / tool_search_output 条目带的。
    命名空间（``mcp__kwork_memory`` 这类）展开成里面的工具，每个带上 ``_ns``。"""
    out: list[dict] = []

    def add(tools: Any, ns: str | None = None) -> None:
        for t in tools or []:
            if not isinstance(t, dict):
                continue
            if t.get("type") == "namespace":
                add(t.get("tools"), t.get("name"))
            else:
                out.append(dict(t, _ns=ns) if ns else t)

    add(body.get("tools"))
    for it in body.get("input") or []:
        if isinstance(it, dict) and it.get("type") in ("additional_tools", "tool_search_output"):
            add(it.get("tools"))
    return out


def _tool_name(t: dict) -> str:
    """命名空间里的工具按 ``<命名空间>__<名字>`` 算（code mode 的 ``functions`` 空间除外），后缀匹配照样用。"""
    name = t.get("name") or (t.get("function") or {}).get("name") or t.get("type", "")
    ns = t.get("_ns")
    return f"{ns}__{name}" if ns and ns != "functions" else name


def responses_reply(step: dict | None, body: dict) -> dict:
    """一个 output item。"""
    if step is None:
        return _message_item(DONE_TEXT)
    tools = responses_tools(body)
    names = [_tool_name(t) for t in tools]
    call_id = f"call_acc{secrets.token_hex(8)}"
    code_mode = any(t.get("type") == "custom" and t.get("name") == "exec" for t in tools) and "exec_command" not in names
    if code_mode:  # Codex 的 code mode：只有 exec，模型写 JS 经 tools.<名字>(...) 去调别的工具
        if "bash" in step:
            target, args = "exec_command", {"cmd": step["bash"]}
        elif "tool" in step:
            target, args = _code_mode_target(step["tool"], step.get("input") or {}, body)
        else:
            return _message_item(str(step.get("text", DONE_TEXT)))
        js = _code_mode_js(target, args, step.get("tool"))
        return {"type": "custom_tool_call", "id": f"ctc_acc{secrets.token_hex(8)}", "call_id": call_id, "name": "exec",
                "input": js, "status": "completed"}
    if "bash" in step:
        cmd = step["bash"]
        if "exec_command" in names:
            extra = {"sandbox_permissions": "require_escalated", "justification": "acc"} if step.get("escalate") else {}
            return _function_call("exec_command", {"cmd": cmd, **extra}, call_id)
        if "shell" in names:
            return _function_call("shell", {"command": ["bash", "-lc", cmd]}, call_id)
        if "local_shell" in names:
            return {"type": "local_shell_call", "id": f"lsc_acc{secrets.token_hex(8)}", "call_id": call_id, "status": "completed",
                    "action": {"type": "exec", "command": ["bash", "-lc", cmd]}}
        raise ValueError(f"Codex 的工具列表里没有 shell 类工具：{names}")
    if "tool" in step:
        try:
            name, args = route_tool(step["tool"], step.get("input") or {}, names, body)
        except ValueError:
            if "tool_search" not in names or _searched(body, step["tool"]):
                raise
            # MCP 工具被延迟加载：先搜出来，下一次请求里它就在 tool_search_output 里了（这一步不算脚本里的一次回话）
            return {"type": "tool_search_call", "id": f"tsc_acc{secrets.token_hex(8)}", "call_id": call_id,
                    "status": "completed", "execution": "client", "arguments": {"query": step["tool"], "limit": 8}}
        tool = next((t for t in tools if _tool_name(t) == name), {})
        if tool.get("type") == "custom":
            # Codex apply_patch accepts raw patch text over Responses.
            patch = args.get("patch")
            if name != "apply_patch" or not isinstance(patch, str):
                raise ValueError(f"unsupported fake custom tool: {name}")
            return {"type": "custom_tool_call", "id": f"ctc_acc{secrets.token_hex(8)}", "call_id": call_id,
                    "name": name, "input": patch, "status": "completed"}
        ns = tool.get("_ns")
        if ns:
            return _function_call(name[len(ns) + 2:], args, call_id, namespace=ns)
        return _function_call(name, args, call_id)
    return _message_item(str(step.get("text", DONE_TEXT)))


def _searched(body: dict, query: str) -> bool:
    """这个工具已经搜过一次了（还找不到就别再搜，直接报错）。"""
    return any(isinstance(it, dict) and it.get("type") == "tool_search_call"
               and _args(it).get("query") == query for it in body.get("input") or [])


def _args(item: dict) -> dict:
    a = item.get("arguments")
    if isinstance(a, str):
        try:
            a = json.loads(a)
        except ValueError:
            return {}
    return a if isinstance(a, dict) else {}


def _code_mode_target(name: str, args: dict, body: Any) -> tuple[str, dict | str]:
    """code mode 下 tools.<名字> 用哪个：写了完整的 mcp__服务__工具 就用它；请求里提到过 mcp__*__<名字> 就用那个；
    都没有交给 _code_mode_js 运行时在 ALL_TOOLS 里找（延迟加载的工具描述里不写，但在 ALL_TOOLS 里）。"""
    if name == "apply_patch":
        return name, args["patch"]
    if name.startswith("mcp__"):
        return name, args
    hit = re.search(rf"\bmcp__\w+?__{re.escape(name)}\b", "\n".join(strings(body)))
    if hit:
        return hit.group(0), args
    return "", args


def _code_mode_js(target: str, args: dict | str, name: str | None) -> str:
    a = json.dumps(args, ensure_ascii=False)
    if target:
        return f"const r = await tools.{target}({a});\ntext(JSON.stringify(r));"
    # 不知道在哪：ALL_TOOLS 里有叫这个名字（或 *__名字）的就直接调，没有就当团队工具走 call_tool
    n = json.dumps(name)
    return (f"const hit = ALL_TOOLS.find(t => t.name === {n} || t.name.endsWith('__' + {n}));\n"
            f"const r = hit ? await tools[hit.name]({a})\n"
            f"  : await tools.mcp__{TEAM_CALL}({{name: {n}, args: {a}}});\ntext(JSON.stringify(r));")


def _function_call(name: str, args: dict, call_id: str, namespace: str | None = None) -> dict:
    item = {"type": "function_call", "id": f"fc_acc{secrets.token_hex(8)}", "call_id": call_id, "name": name,
            "arguments": json.dumps(args, ensure_ascii=False), "status": "completed"}
    return dict(item, namespace=namespace) if namespace else item


def _message_item(text: str) -> dict:
    return {"type": "message", "id": f"msg_acc{secrets.token_hex(8)}", "role": "assistant", "status": "completed",
            "content": [{"type": "output_text", "text": text, "annotations": []}]}


def _response(model: str, output: list[dict], status: str) -> dict:
    return {
        "id": f"resp_acc{secrets.token_hex(8)}", "object": "response", "created_at": int(time.time()), "model": model,
        "status": status, "output": output,
        "usage": {"input_tokens": USAGE_IN, "input_tokens_details": {"cached_tokens": 0},
                  "output_tokens": USAGE_OUT, "output_tokens_details": {"reasoning_tokens": 0},
                  "total_tokens": USAGE_IN + USAGE_OUT},
    }


def responses_sse(model: str, item: dict) -> bytes:
    def ev(data: dict) -> str:
        return f"event: {data['type']}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"

    resp = _response(model, [], "in_progress")
    out = [ev({"type": "response.created", "response": resp})]
    added = dict(item, status="in_progress")
    if item["type"] == "message":
        added["content"] = []
    out.append(ev({"type": "response.output_item.added", "output_index": 0, "item": added}))
    if item["type"] == "message":
        text = item["content"][0]["text"]
        out.append(ev({"type": "response.output_text.delta", "item_id": item["id"], "output_index": 0, "content_index": 0, "delta": text}))
        out.append(ev({"type": "response.output_text.done", "item_id": item["id"], "output_index": 0, "content_index": 0, "text": text}))
    out.append(ev({"type": "response.output_item.done", "output_index": 0, "item": item}))
    done = _response(model, [item], "completed")
    done["id"] = resp["id"]
    out.append(ev({"type": "response.completed", "response": done}))
    return "".join(out).encode()


# ---------- HTTP ----------


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    upstream: urllib.parse.SplitResult

    def log_message(self, fmt: str, *args: Any) -> None:  # 一行一请求，看 docker logs 排查
        sys.stderr.write(f"{time.strftime('%H:%M:%S')} {fmt % args}\n")

    def do_GET(self) -> None:
        self._forward(b"")

    def do_POST(self) -> None:
        raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        path = urllib.parse.urlsplit(self.path).path
        try:
            body = json.loads(gzip.decompress(raw) if self.headers.get("Content-Encoding") == "gzip" else raw or b"{}")
        except ValueError:
            body = None
        self.body = body
        dump = os.environ.get("FAKE_MODEL_DUMP")  # 排查用：把模型请求原样存下来（目录），平时不设
        if dump and (path.startswith("/v1/messages") or path.endswith("/responses")):
            os.makedirs(dump, exist_ok=True)
            with open(os.path.join(dump, f"{time.strftime('%H%M%S')}-{secrets.token_hex(3)}{path.replace('/', '_')}.json"), "wb") as f:
                f.write(raw)
        try:
            if isinstance(body, dict) and path.startswith("/v1/messages"):
                if self._fake_anthropic(path, body):
                    return
            elif isinstance(body, dict) and path.endswith("/responses"):
                if self._fake_responses(body):
                    return
        except ValueError as e:  # 指令写错：让这一轮失败并带上原因，用例日志里看得到
            self.log_message("ACC-FAKE 400：%s", str(e)[:1500])
            self._send(400, "application/json", json.dumps(
                {"type": "error", "error": {"type": "invalid_request_error", "message": str(e)}}, ensure_ascii=False).encode())
            return
        if path.startswith("/v1/messages") or path.endswith("/responses"):
            # 排查用：模型请求没被脚本接管时，说清是解不开还是里面没指令
            if body is None:
                self.log_message("ACC-FAKE 转发：请求体解不开（Content-Encoding=%s，%d 字节）",
                                 self.headers.get("Content-Encoding"), len(raw))
            elif MARK.encode() in raw:
                self.log_message("ACC-FAKE 转发：请求里有 %s 字样但没找到能用的指令", MARK)
        self._forward(raw)

    def _scripted(self, found: tuple[list[dict], int], has_tools: bool, wait: Any = time.sleep) -> dict | None | bool:
        """返回这一次要回的步骤（None = 脚本用完）；返回 False 表示已经回了错误。``wait`` 是这一步的 sleep 怎么等。"""
        script, done = found
        for cond in (x for x in script if "when" in x):  # 条件步骤：请求里出现这段话就照它回，不占顺序
            if recall(str(cond["when"]), self.body) != "RECALL-NONE":
                self.log_message("ACC-FAKE 条件步骤：%s", str(cond["when"])[:80])
                return {k: v for k, v in cond.items() if k != "when"}
        script = [x for x in script if "when" not in x]
        step = script[done] if done < len(script) else None
        if not has_tools:  # 起标题、摘要、起草这类不给工具的请求：脚本这一步是文字就照回，否则回一句敷衍话
            return {"text": step["text"]} if step and "text" in step else {"text": AUX_TEXT}
        if step and step.get("sleep"):
            (time.sleep if "error" in step else wait)(float(step["sleep"]))
        if step and "error" in step:
            self._send(400, "application/json", json.dumps(
                {"type": "error", "error": {"type": "invalid_request_error", "message": str(step["error"])}}, ensure_ascii=False).encode())
            return False
        self.log_message("ACC-FAKE 第 %d 步：%s", done + 1, json.dumps(step, ensure_ascii=False)[:200])
        if step and "recall" in step:
            return {"text": recall(str(step["recall"]), self.body)}
        if step and "tool" in step:
            return dict(step, input=fill(step.get("input") or {}, self.body))
        return step

    def _fake_anthropic(self, path: str, body: dict) -> bool:
        found = find_script(anthropic_turns(body))
        if found is None:
            return False
        if path.endswith("/count_tokens"):
            self._send(200, "application/json", json.dumps({"input_tokens": USAGE_IN}).encode())
            return True
        slept: list[float] = []
        step = self._scripted(found, bool(body.get("tools")), slept.append)
        if step is False:
            return True
        content, stop = anthropic_reply(step, body)
        # 替脚本垫的 ToolSearch 不算这一步（见 _only_tool_search），下一次请求才真正回这一步，sleep 留到那时；
        # 两次都睡的话 claude 侧这一步睡两遍，比 codex 慢一倍
        if content[0].get("name") != TOOL_SEARCH:
            time.sleep(sum(slept))
        model = str(body.get("model", "acc-fake"))
        if body.get("stream"):
            self._send(200, "text/event-stream", anthropic_sse(model, content, stop))
        else:
            self._send(200, "application/json", anthropic_json(model, content, stop))
        return True

    def _fake_responses(self, body: dict) -> bool:
        found = find_script(responses_turns(body))
        if found is None:
            return False
        step = self._scripted(found, bool(responses_tools(body)))
        if step is False:
            return True
        item = responses_reply(step, body)
        model = str(body.get("model", "acc-fake"))
        if body.get("stream"):  # Codex CLI 显式带 stream=true；节点的单次请求（起标题、起草）不带，要普通 JSON
            self._send(200, "text/event-stream", responses_sse(model, item))
        else:
            self._send(200, "application/json", json.dumps(_response(model, [item], "completed"), ensure_ascii=False).encode())
        return True

    def _send(self, status: int, ctype: str, data: bytes) -> None:
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _forward(self, raw: bytes) -> None:
        up = self.upstream
        conn_cls = http.client.HTTPSConnection if up.scheme == "https" else http.client.HTTPConnection
        conn = conn_cls(up.netloc, timeout=600)
        headers = {k: v for k, v in self.headers.items() if k.lower() not in {"host", "content-length", "connection"}}
        headers["Host"] = up.netloc
        if raw:
            headers["Content-Length"] = str(len(raw))
        try:
            conn.request(self.command, up.path.rstrip("/") + self.path, body=raw or None, headers=headers)
            resp = conn.getresponse()
        except OSError as e:
            self._send(502, "text/plain", f"fake_model 连不上真网关 {up.netloc}: {e}".encode())
            return
        self.send_response(resp.status)
        for k, v in resp.getheaders():
            if k.lower() not in {"transfer-encoding", "content-length", "connection"}:
                self.send_header(k, v)
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        while chunk := resp.read1(65536):  # SSE 要边收边发
            self.wfile.write(f"{len(chunk):x}\r\n".encode() + chunk + b"\r\n")
            self.wfile.flush()
        self.wfile.write(b"0\r\n\r\n")
        conn.close()


def serve(port: int, upstream: str) -> ThreadingHTTPServer:
    handler = type("H", (Handler,), {"upstream": urllib.parse.urlsplit(upstream)})
    return ThreadingHTTPServer(("0.0.0.0", port), handler)


if __name__ == "__main__":
    up = os.environ.get("FAKE_MODEL_UPSTREAM")
    if not up:
        sys.exit("要设 FAKE_MODEL_UPSTREAM（真网关地址）")
    srv = serve(int(os.environ.get("FAKE_MODEL_PORT", "3000")), up)
    print(f"fake_model 听 :{srv.server_address[1]}，其余转发到 {up}", flush=True)
    srv.serve_forever()
