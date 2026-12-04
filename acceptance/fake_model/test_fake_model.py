"""假模型自检：python -m pytest -q acceptance/fake_model"""

from __future__ import annotations

import json
import threading
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from fake_model import DONE_TEXT, USAGE_IN, USAGE_OUT, serve


class Upstream(BaseHTTPRequestHandler):
    def do_POST(self) -> None:
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        body = json.dumps({"from": "upstream", "path": self.path}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_: object) -> None:
        pass


@pytest.fixture(scope="module")
def url():
    up = ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
    fake = serve(0, f"http://127.0.0.1:{up.server_address[1]}")
    for s in (up, fake):
        threading.Thread(target=s.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{fake.server_address[1]}"
    fake.shutdown()
    up.shutdown()


def post(url: str, path: str, body: dict) -> tuple[int, str]:
    req = urllib.request.Request(url + path, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, r.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()


def sse(text: str) -> list[dict]:
    return [json.loads(line[6:]) for line in text.splitlines() if line.startswith("data: ")]


SCRIPT = 'ACC-FAKE [{"tool": "issue_get", "input": {"id": "S-1"}}, {"text": "all good"}]'
CLAUDE_TOOLS = [{"name": "Bash"}, {"name": "mcp__kwork_team__call_tool"}, {"name": "mcp__kwork_team__list_tools"}]


def test_claude_follows_script_step_by_step(url):
    first = [{"role": "user", "content": [{"type": "text", "text": "do it " + SCRIPT}]}]
    status, text = post(url, "/v1/messages?beta=true", {"model": "m", "stream": True, "tools": CLAUDE_TOOLS, "messages": first})
    events = sse(text)
    assert status == 200
    assert events[1]["content_block"]["name"] == "mcp__kwork_team__call_tool"
    assert json.loads(events[2]["delta"]["partial_json"]) == {"name": "issue_get", "args": {"id": "S-1"}}
    assert events[-2]["delta"]["stop_reason"] == "tool_use"
    assert events[0]["message"]["usage"]["input_tokens"] == USAGE_IN and events[-2]["usage"]["output_tokens"] == USAGE_OUT

    tool_id = events[1]["content_block"]["id"]
    second = first + [
        {"role": "assistant", "content": [{"type": "tool_use", "id": tool_id, "name": "x", "input": {}}]},
        {"role": "user", "content": [{"type": "tool_result", "tool_use_id": tool_id, "content": "ok"}]},
    ]
    _, text = post(url, "/v1/messages", {"model": "m", "stream": True, "tools": CLAUDE_TOOLS, "messages": second})
    assert sse(text)[2]["delta"]["text"] == "all good"

    third = second + [{"role": "assistant", "content": [{"type": "text", "text": "all good"}]},
                      {"role": "user", "content": [{"type": "text", "text": "again"}]}]
    # 新的一次用户发言没带指令：还按上一条指令往后数，脚本已用完
    _, text = post(url, "/v1/messages", {"model": "m", "stream": False, "tools": CLAUDE_TOOLS, "messages": third})
    assert json.loads(text)["content"][0]["text"] == DONE_TEXT


def test_codex_bash_and_function_call_progress(url):
    script = 'ACC-FAKE [{"bash": "echo hi"}, {"text": "done here"}]'
    tools = [{"type": "function", "name": "exec_command"}, {"type": "function", "name": "mcp__kwork_team__issue_get"}]
    first = [{"type": "message", "role": "developer", "content": [{"type": "input_text", "text": "rules"}]},
             {"type": "message", "role": "user", "content": [{"type": "input_text", "text": script}]}]
    status, text = post(url, "/v1/responses", {"model": "m", "stream": True, "tools": tools, "input": first})
    done = [e for e in sse(text) if e["type"] == "response.output_item.done"][0]["item"]
    assert status == 200 and done["name"] == "exec_command" and json.loads(done["arguments"]) == {"cmd": "echo hi"}

    second = first + [
        {"type": "reasoning", "summary": []},
        {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "running"}]},
        done,
        {"type": "function_call_output", "call_id": done["call_id"], "output": "hi"},
    ]
    _, text = post(url, "/v1/responses", {"model": "m", "stream": True, "tools": tools, "input": second})
    completed = sse(text)[-1]
    assert completed["type"] == "response.completed"
    assert completed["response"]["output"][0]["content"][0]["text"] == "done here"
    assert completed["response"]["usage"]["total_tokens"] == USAGE_IN + USAGE_OUT


def test_without_directive_goes_to_upstream(url):
    _, text = post(url, "/v1/messages", {"model": "m", "messages": [{"role": "user", "content": "hello"}]})
    assert json.loads(text) == {"from": "upstream", "path": "/v1/messages"}


def test_request_without_tools_only_follows_text_steps(url):
    _, text = post(url, "/v1/messages", {"model": "m", "messages": [{"role": "user", "content": "title for: " + SCRIPT}]})
    assert json.loads(text)["content"][0]["text"] == "acc fake"  # 这一步是调工具，没工具可调：敷衍一句
    draft = 'ACC-FAKE [{"text": "{\\"name\\": \\"acc-x\\"}"}]'
    _, text = post(url, "/v1/messages", {"model": "m", "messages": [{"role": "user", "content": "draft: " + draft}]})
    assert json.loads(json.loads(text)["content"][0]["text"]) == {"name": "acc-x"}


def test_error_step_and_bad_tool_fail_the_turn(url):
    msgs = [{"role": "user", "content": 'ACC-FAKE [{"error": "boom"}]'}]
    status, text = post(url, "/v1/messages", {"model": "m", "tools": CLAUDE_TOOLS, "messages": msgs})
    assert status == 400 and "boom" in text
    msgs = [{"role": "user", "content": 'ACC-FAKE [{"tool": "nope"}]'}]
    status, text = post(url, "/v1/messages", {"model": "m", "tools": [{"name": "Bash"}], "messages": msgs})
    assert status == 400 and "nope" in text


def test_recall_finds_context_but_not_the_directive_itself(url):
    msgs = [
        {"role": "user", "content": "remember ACC-SECRET-41"},
        {"role": "assistant", "content": "ok"},
        {"role": "user", "content": 'what was it? ACC-FAKE [{"recall": "ACC-SECRET-\\\\d+|acc-skill-[a-z]+"}]'},
    ]
    body = {"model": "m", "system": "skills: acc-skill-alpha", "tools": CLAUDE_TOOLS, "messages": msgs}
    _, text = post(url, "/v1/messages", body)
    assert set(json.loads(text)["content"][0]["text"].split()) == {"ACC-SECRET-41", "acc-skill-alpha"}
    body["messages"] = [{"role": "user", "content": 'ACC-FAKE [{"recall": "ACC-SECRET-\\\\d+"}]'}]
    body["system"] = ""
    _, text = post(url, "/v1/messages", body)
    assert json.loads(text)["content"][0]["text"] == "RECALL-NONE"


def test_tool_input_template_carries_previous_tool_result(url):
    script = 'ACC-FAKE [{"tool": "issue_get", "input": {"offset": "{{recall:next_offset\\\\D+(\\\\d+)}}", "note": "page {{recall:next_offset\\\\D+(\\\\d+)}}"}}]'
    msgs = [{"role": "user", "content": "x"},
            {"role": "assistant", "content": [{"type": "tool_use", "id": "t1", "name": "a", "input": {}}]},
            {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t1", "content": '{"next_offset": 20}'}]},
            {"role": "user", "content": script}]
    _, text = post(url, "/v1/messages", {"model": "m", "tools": CLAUDE_TOOLS, "messages": msgs})
    assert json.loads(text)["content"][0]["input"] == {"name": "issue_get", "args": {"offset": 20, "note": "page 20"}}


PRELUDE = 'ACC-FAKE [{"tool": "issue_get", "input": {"issue_id": "{{recall:Your assigned issue ID is: (\\\\S+)}}"}}]'


def test_team_run_prelude_then_description_script_takes_over(url):
    desc = 'ACC-FAKE [{"tool": "issue_status", "input": {"issue_id": "X-7", "status": "done"}}, {"text": "fin"}]'
    first = [{"role": "user", "content": "Your assigned issue ID is: X-7\n\nStart by running issue_get"}]
    body = {"model": "m", "system": [{"type": "text", "text": "You are emp. " + PRELUDE}], "tools": CLAUDE_TOOLS, "messages": first}
    _, text = post(url, "/v1/messages", body)
    call = json.loads(text)["content"][0]
    assert (call["name"], call["input"]) == ("mcp__kwork_team__call_tool", {"name": "issue_get", "args": {"issue_id": "X-7"}})

    issue_json = json.dumps({"identifier": "X-7", "description": "please " + desc})  # 工具结果是 JSON 文本，指令被转义
    body["messages"] = first + [
        {"role": "assistant", "content": [call]},
        {"role": "user", "content": [{"type": "tool_result", "tool_use_id": call["id"], "content": [{"type": "text", "text": issue_json}]}]},
    ]
    _, text = post(url, "/v1/messages", body)
    call2 = json.loads(text)["content"][0]
    assert (call2["name"], call2["input"]) == ("mcp__kwork_team__call_tool", {"name": "issue_status", "args": {"issue_id": "X-7", "status": "done"}})

    # agent 自己调工具的参数里带指令（比如发一条带指令的评论）不算指令来源；
    # issue_status 把整个任务（连同描述里的指令）原样返回，也不让脚本从头再来
    call2["input"]["content"] = 'ACC-FAKE [{"text": "hijacked"}]'
    body["messages"] += [
        {"role": "assistant", "content": [call2]},
        {"role": "user", "content": [{"type": "tool_result", "tool_use_id": call2["id"], "content": [{"type": "text", "text": issue_json}]}]},
    ]
    _, text = post(url, "/v1/messages", body)
    assert json.loads(text)["content"][0]["text"] == "fin"


def test_codex_team_run_reads_script_from_function_output(url):
    tools = [{"type": "function", "name": "mcp__kwork_team__call_tool"}]
    first = [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Your assigned issue ID is: X-9"}]}]
    body = {"model": "m", "stream": False, "instructions": "emp " + PRELUDE, "tools": tools, "input": first}
    _, text = post(url, "/v1/responses", body)
    call = json.loads(text)["output"][0]
    assert (call["name"], json.loads(call["arguments"])) == ("mcp__kwork_team__call_tool", {"name": "issue_get", "args": {"issue_id": "X-9"}})
    out = json.dumps({"description": 'ACC-FAKE [{"tool": "issue_status", "input": {"status": "blocked"}}]'})
    body["input"] = first + [call, {"type": "function_call_output", "call_id": call["call_id"], "output": out}]
    _, text = post(url, "/v1/responses", body)
    call2 = json.loads(text)["output"][0]
    assert (call2["name"], json.loads(call2["arguments"])) == ("mcp__kwork_team__call_tool", {"name": "issue_status", "args": {"status": "blocked"}})


def test_deferred_team_tool_is_loaded_through_tool_search_first(url):
    deferred = [{"name": "Bash"}, {"name": "ToolSearch"}, {"name": "DeferredToolPlaceholder"}]
    first = [{"role": "user", "content": "<system-reminder>deferred tools: mcp__kwork_team__call_tool, mcp__kwork_team__list_tools</system-reminder>"},
             {"role": "user", "content": 'ACC-FAKE [{"tool": "issue_get", "input": {"issue_id": "X-1"}}, {"text": "ok"}]'}]
    _, text = post(url, "/v1/messages", {"model": "m", "tools": deferred, "messages": first})
    by_name = json.loads(text)["content"][0]
    # 没见过的名字先按名字搜一次（可能是分配给员工的 MCP 库工具）；搜不到才当团队工具
    assert (by_name["name"], by_name["input"]) == ("ToolSearch", {"query": "issue_get", "max_results": 5})
    first = first + [{"role": "assistant", "content": [by_name]},
                     {"role": "user", "content": [{"type": "tool_result", "tool_use_id": by_name["id"], "content": "No matching deferred tools found"}]}]
    _, text = post(url, "/v1/messages", {"model": "m", "tools": deferred, "messages": first})
    search = json.loads(text)["content"][0]
    assert (search["name"], search["input"]) == ("ToolSearch", {"query": "select:mcp__kwork_team__call_tool", "max_results": 1})
    # 加载之后工具出现在列表里；那两步 ToolSearch 不算脚本里的回话，所以这次才是第 1 步
    loaded = first + [{"role": "assistant", "content": [search]},
                      {"role": "user", "content": [{"type": "tool_result", "tool_use_id": search["id"], "content": "loaded"}]}]
    _, text = post(url, "/v1/messages", {"model": "m", "tools": deferred + [{"name": "mcp__kwork_team__call_tool"}], "messages": loaded})
    call = json.loads(text)["content"][0]
    assert (call["name"], call["input"]) == ("mcp__kwork_team__call_tool", {"name": "issue_get", "args": {"issue_id": "X-1"}})


def test_codex_code_mode_calls_tools_through_exec(url):
    ns = {"type": "additional_tools", "role": "developer", "tools": [
        {"type": "namespace", "name": "functions", "tools": [{"type": "custom", "name": "exec"}, {"type": "function", "name": "wait"}]}]}
    first = [ns, {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Your assigned issue ID is: X-3"}]}]
    body = {"model": "m", "stream": False, "input": first,
            "include": [], "instructions": None}
    body["input"].insert(1, {"type": "message", "role": "developer", "content": [{"type": "input_text", "text": PRELUDE}]})
    _, text = post(url, "/v1/responses", body)
    call = json.loads(text)["output"][0]
    assert (call["type"], call["name"]) == ("custom_tool_call", "exec")
    # 不知道是哪个服务的工具：运行时在 ALL_TOOLS 里找，找不到再当团队工具
    assert 'ALL_TOOLS.find(t => t.name === "issue_get"' in call["input"]
    assert 'tools.mcp__kwork_team__call_tool({name: "issue_get", args: {"issue_id": "X-3"}})' in call["input"]
    # exec 的输出是 JS text() 出来的 JSON：MCP 结果里再套一层 JSON 文本，描述里的指令被转义了两次
    mcp_result = {"content": [{"type": "text", "text": json.dumps({"description": 'ACC-FAKE [{"bash": "echo hi"}]'})}]}
    body["input"] = body["input"] + [call, {"type": "custom_tool_call_output", "call_id": call["call_id"], "output": json.dumps(mcp_result)}]
    _, text = post(url, "/v1/responses", body)
    call2 = json.loads(text)["output"][0]
    assert 'tools.exec_command({"cmd": "echo hi"})' in call2["input"]


def test_codex_code_mode_uses_full_mcp_name_when_known(url):
    ns = {"type": "additional_tools", "role": "developer", "tools": [{"type": "namespace", "name": "functions", "tools": [{"type": "custom", "name": "exec"}]}]}
    msgs = [ns, {"type": "message", "role": "developer", "content": [{"type": "input_text", "text": "servers: mcp__kwork_ssh__ssh_exec"}]},
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": 'ACC-FAKE [{"tool": "ssh_exec", "input": {"host": "h"}}]'}]}]
    _, text = post(url, "/v1/responses", {"model": "m", "stream": False, "input": msgs})
    assert 'tools.mcp__kwork_ssh__ssh_exec({"host": "h"})' in json.loads(text)["output"][0]["input"]


def test_when_step_answers_side_requests_without_using_up_the_script(url):
    script = 'ACC-FAKE [{"text": "main reply"}, {"when": "You predict what the user", "text": "{\\"actions\\": []}"}]'
    chat = [{"role": "user", "content": script}]
    _, text = post(url, "/v1/messages", {"model": "m", "tools": CLAUDE_TOOLS, "messages": chat})
    assert json.loads(text)["content"][0]["text"] == "main reply"
    side = [{"role": "user", "content": "You predict what the user will type next.\n[user] " + script + "\n[agent] main reply"}]
    _, text = post(url, "/v1/messages", {"model": "m", "tools": CLAUDE_TOOLS, "messages": side})
    assert json.loads(json.loads(text)["content"][0]["text"]) == {"actions": []}


def test_codex_namespaced_and_deferred_mcp_tools(url):
    user = {"type": "message", "role": "user", "content": [{"type": "input_text", "text":
            'ACC-FAKE [{"tool": "memory_write", "input": {"name": "a"}}, {"tool": "acc_echo", "input": {"text": "x"}}, {"text": "ok"}]'}]}
    memory = {"type": "namespace", "name": "mcp__kwork_memory", "tools": [{"type": "function", "name": "memory_write"}]}
    tools = [{"type": "function", "name": "exec_command"}, memory, {"type": "tool_search", "execution": "client"}]
    body = {"model": "m", "stream": False, "tools": tools, "input": [user]}
    call = json.loads(post(url, "/v1/responses", body)[1])["output"][0]
    # 命名空间里的工具：name 是工具名，namespace 单独给
    assert (call["type"], call["name"], call["namespace"]) == ("function_call", "memory_write", "mcp__kwork_memory")
    body["input"] += [call, {"type": "function_call_output", "call_id": call["call_id"], "output": "saved"}]
    search = json.loads(post(url, "/v1/responses", body)[1])["output"][0]
    # 列表里没有 acc_echo：先搜（不算脚本里的一步），搜回来再调
    assert (search["type"], search["arguments"]["query"]) == ("tool_search_call", "acc_echo")
    found = {"type": "tool_search_output", "call_id": search["call_id"], "execution": "client", "status": "completed",
             "tools": [{"type": "namespace", "name": "mcp__acc_test", "tools": [{"type": "function", "name": "acc_echo"}]}]}
    body["input"] += [search, found]
    echo = json.loads(post(url, "/v1/responses", body)[1])["output"][0]
    assert (echo["name"], echo["namespace"], json.loads(echo["arguments"])) == ("acc_echo", "mcp__acc_test", {"text": "x"})
    body["input"] += [echo, {"type": "function_call_output", "call_id": echo["call_id"], "output": "ACC_ECHO:X"}]
    assert json.loads(post(url, "/v1/responses", body)[1])["output"][0]["content"][0]["text"] == "ok"
    # 搜过还找不到：报错，不反复搜
    body["input"] = [user, {"type": "tool_search_call", "call_id": "c1", "arguments": {"query": "memory_write"}}]
    body["tools"] = [{"type": "function", "name": "exec_command"}, {"type": "tool_search"}]
    assert post(url, "/v1/responses", body)[0] == 400


def test_recall_sees_fields_inside_double_encoded_exec_output(url):
    issue = json.dumps({"issues": [{"identifier": "ACCT-1"}, {"identifier": "ACCT-2"}]})
    mcp = json.dumps({"content": [{"type": "text", "text": issue}]})  # code mode：MCP 结果再被 JSON.stringify 一次
    user = {"type": "message", "role": "user", "content": [{"type": "input_text", "text":
            'ACC-FAKE [{"tool": "x", "input": {}}, {"recall": "\\"identifier\\"\\\\s*:\\\\s*\\"([^\\"]+)\\""}]'}]}
    tools = [{"type": "function", "name": "x"}]
    call = json.loads(post(url, "/v1/responses", {"model": "m", "stream": False, "tools": tools, "input": [user]})[1])["output"][0]
    out = {"type": "custom_tool_call_output", "call_id": call["call_id"],
           "output": [{"type": "input_text", "text": "Script completed\nOutput:\n"}, {"type": "input_text", "text": mcp}]}
    body = {"model": "m", "stream": False, "tools": tools, "input": [user, call, out]}
    assert json.loads(post(url, "/v1/responses", body)[1])["output"][0]["content"][0]["text"] == "ACCT-1 ACCT-2"


def test_step_sleep_is_not_spent_on_the_tool_search_padding(url):
    """claude 先替脚本垫一步 ToolSearch 再真调工具：这一步的 sleep 只睡在真调的那次，不睡两遍。"""
    import time
    deferred = [{"name": "Bash"}, {"name": "ToolSearch"}]
    msgs = [{"role": "user", "content": "<system-reminder>deferred tools: mcp__kwork_team__call_tool</system-reminder>"},
            {"role": "user", "content": 'ACC-FAKE [{"tool": "issue_get", "input": {"issue_id": "X-1"}, "sleep": 1.5}]'}]
    started = time.monotonic()
    _, text = post(url, "/v1/messages", {"model": "m", "tools": deferred, "messages": msgs})
    search = json.loads(text)["content"][0]
    assert search["name"] == "ToolSearch" and time.monotonic() - started < 1, "垫的 ToolSearch 也睡了"
    loaded = msgs + [{"role": "assistant", "content": [search]},
                     {"role": "user", "content": [{"type": "tool_result", "tool_use_id": search["id"], "content": "loaded"}]}]
    started = time.monotonic()
    _, text = post(url, "/v1/messages", {"model": "m", "tools": deferred + [{"name": "mcp__kwork_team__call_tool"}], "messages": loaded})
    assert json.loads(text)["content"][0]["name"] == "mcp__kwork_team__call_tool"
    assert time.monotonic() - started >= 1.5, "真调工具那次没睡"


def test_responses_apply_patch_uses_raw_custom_input(url):
    patch = "*** Begin Patch\n*** Add File: example.txt\n+example\n*** End Patch\n"
    prompt = "ACC-FAKE " + json.dumps([{"tool": "apply_patch", "input": {"patch": patch}}])
    body = {"model": "m", "stream": False, "tools": [{"type": "custom", "name": "apply_patch"}],
            "input": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": prompt}]}]}
    call = json.loads(post(url, "/v1/responses", body)[1])["output"][0]
    assert (call["type"], call["name"], call["input"]) == ("custom_tool_call", "apply_patch", patch)
