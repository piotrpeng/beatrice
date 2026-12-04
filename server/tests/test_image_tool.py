"""kwork_image：节点代发 Codex 订阅生图，以及 awb-image-mcp.py 对着假节点跑。"""

from __future__ import annotations

import base64
import json
import os
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from awb_common.store.types import AuthContext, Operator
from awb_node import image_tool
from awb_node.image_tool import ImageToolError
from awb_node.rpc import RpcRouter

SCRIPT = Path(__file__).resolve().parents[1] / "shared" / "awb_common" / "libexec" / "awb-image-mcp.py"
PNG = b"\x89PNG\r\n\x1a\n" + b"pixels"
PNG_B64 = base64.b64encode(PNG).decode()
SETTINGS = SimpleNamespace(node_credential="nodecred_test", port=9911)
LOGIN = {"accessToken": "chatgpt-token", "accountId": "acct-1"}


def operator(tmp_path: Path | None = None, *, active: bool = True) -> Operator:
    root = tmp_path or Path("/tmp/none")
    return Operator(id="op_1", name="brady", display_name="brady", personal_root=str(root),
                    created_at="2026-10-30T00:00:00Z", active=active, home_dir=str(root / "home"))


class Store:
    def __init__(self, op: Operator | None = None) -> None:
        self.op = op or operator()
        self.usage: list[dict[str, Any]] = []

    def get_operator(self, op_id: str) -> Operator | None:
        return self.op if op_id == self.op.id else None

    def get_session(self, op: Operator, session_id: str) -> dict[str, Any] | None:
        return {"id": session_id, "engine": "claude"} if session_id == "sess_1" else None

    def record_usage(self, op: Operator, **kwargs: Any) -> dict[str, Any]:
        self.usage.append({"operator": op.id, **kwargs})
        return {}


def token(op_id: str = "op_1") -> str:
    return f"{op_id}.{image_tool._mac(SETTINGS, op_id)}"


@pytest.fixture
def upstream(monkeypatch: pytest.MonkeyPatch) -> list[tuple[str, dict[str, Any], dict[str, Any]]]:
    """订阅模式 + 假上游；返回记下的 (url, login, body)。"""
    calls: list[tuple[str, dict[str, Any], dict[str, Any]]] = []

    def post(url: str, login: dict[str, Any], body: bytes) -> tuple[int, bytes]:
        calls.append((url, login, json.loads(body)))
        return 200, json.dumps({"data": [{"b64_json": PNG_B64}]}).encode()

    monkeypatch.setattr(image_tool, "_post", post)
    monkeypatch.setattr(image_tool.engine_auth, "get_mode", lambda engine: image_tool.engine_auth.MODE_SUBSCRIPTION)
    monkeypatch.setattr(image_tool.subscription_pool, "account_for", lambda engine, op_id: "pool-2")
    monkeypatch.setattr(image_tool.codex_auth, "current_login", lambda account: LOGIN)
    monkeypatch.setattr(image_tool.token_quota, "ensure_can_send", lambda op, store: None)
    monkeypatch.setattr(image_tool.token_quota, "record", lambda *a, **k: None)
    return calls


def run(store: Store, **kwargs: Any) -> dict[str, Any]:
    args = {"token": token(), "session_id": "sess_1", "prompt": "a cat", **kwargs}
    return image_tool.generate(store, SETTINGS, **args)


@pytest.mark.parametrize("bad", ["", "op_1", "op_1.deadbeef", "other." + "0" * 64, "op_1.密钥", None])
def test_bad_tokens_are_rejected(bad: Any) -> None:
    with pytest.raises(ImageToolError) as err:
        image_tool.verify_token(Store(), SETTINGS, bad)
    assert err.value.code == "unauthorized"


def test_token_is_bound_to_the_operator_and_active_state() -> None:
    assert image_tool.verify_token(Store(), SETTINGS, token()).id == "op_1"
    with pytest.raises(ImageToolError):
        image_tool.verify_token(Store(), SETTINGS, token("op_2"))  # 真签名，但账号不存在
    with pytest.raises(ImageToolError):
        image_tool.verify_token(Store(operator(active=False)), SETTINGS, token())
    assert token() != f"op_1.{image_tool._mac(SimpleNamespace(node_credential='other'), 'op_1')}"


def test_write_access_is_owner_only_and_leaves_no_temp(tmp_path: Path) -> None:
    op = operator(tmp_path)
    (tmp_path / "home").mkdir()
    (tmp_path / "state").mkdir()
    image_tool.write_access(SETTINGS, op)
    image_tool.write_access(SETTINGS, op)  # 重写覆盖
    target = tmp_path / "state" / "image" / "access.json"
    assert json.loads(target.read_text()) == {"url": "http://127.0.0.1:9911/internal/image", "token": token()}
    assert [p.name for p in target.parent.iterdir()] == ["access.json"]
    if os.name != "nt":
        assert target.stat().st_mode & 0o777 == 0o600
        assert target.parent.stat().st_mode & 0o777 == 0o700


def test_write_access_hands_dir_and_file_to_the_operator(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    op = operator(tmp_path)
    op.unix_uid, op.unix_gid = 40123, 40124
    (tmp_path / "home").mkdir()
    (tmp_path / "state").mkdir()
    calls: list[tuple[str, int, int]] = []

    def record(fd: int, uid: int, gid: int) -> None:
        rel = str(Path(os.readlink(f"/proc/self/fd/{fd}")).relative_to(tmp_path))
        if (rel, uid, gid) not in calls:
            calls.append((rel, uid, gid))

    monkeypatch.setattr("os.fchown", record)
    image_tool.write_access(SETTINGS, op)
    assert calls == [("state/image", 40123, 40124), ("state/image/access.json.tmp", 40123, 40124)]


def test_attach_follows_codex_auth_mode(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    op = operator(tmp_path)
    (tmp_path / "home").mkdir()
    (tmp_path / "state").mkdir()
    router = RpcRouter(store=None, settings=SETTINGS)
    ctx = AuthContext(kind="operator", operator=op)
    target = tmp_path / "state" / "image" / "access.json"

    monkeypatch.setattr(image_tool, "available", lambda: False)
    assert router.image_tool_attach(ctx, {}) == {"available": False}
    assert not target.exists()

    monkeypatch.setattr(image_tool, "available", lambda: True)
    assert router.image_tool_attach(ctx, {}) == {"available": True}
    assert target.exists()


def test_text_prompt_uses_generations_and_this_users_pool_account(upstream: list) -> None:
    store = Store()
    assert run(store, size="1536x1024") == {"images": [PNG_B64]}
    url, login, body = upstream[0]
    assert url == "https://chatgpt.com/backend-api/codex/images/generations"
    assert login == LOGIN
    assert body == {"model": "gpt-image-2", "prompt": "a cat", "background": "opaque", "size": "1536x1024"}


def test_reference_images_use_edits(upstream: list) -> None:
    run(Store(), images=["data:image/png;base64,AAAA"], quality="high")
    url, _, body = upstream[0]
    assert url.endswith("/images/edits")
    assert body["images"] == [{"image_url": "data:image/png;base64,AAAA"}] and body["quality"] == "high"


def test_usage_is_charged_per_image_to_the_session(upstream: list, monkeypatch: pytest.MonkeyPatch) -> None:
    recorded: list[int] = []
    monkeypatch.setattr(image_tool.token_quota, "record", lambda op, *, tokens: recorded.append(tokens))
    monkeypatch.setattr(image_tool, "_post", lambda *a: (200, json.dumps(
        {"data": [{"b64_json": PNG_B64}, {"b64_json": PNG_B64}]}).encode()))
    store = Store()
    run(store)
    tokens = image_tool.QUOTA_TOKENS_PER_IMAGE * 2
    assert store.usage == [{"operator": "op_1", "output_tokens": tokens, "model": "gpt-image-2", "session_id": "sess_1"}]
    assert recorded == [tokens]


def test_usage_failure_does_not_lose_the_image(upstream: list) -> None:
    store = Store()
    store.record_usage = lambda *a, **k: (_ for _ in ()).throw(ValueError("boom"))  # type: ignore[method-assign]
    assert run(store) == {"images": [PNG_B64]}


def test_expired_login_refreshes_once(upstream: list, monkeypatch: pytest.MonkeyPatch) -> None:
    answers = iter([(401, b"{}"), (200, json.dumps({"data": [{"b64_json": PNG_B64}]}).encode())])
    logins: list[str] = []

    def post(url: str, login: dict[str, Any], body: bytes) -> tuple[int, bytes]:
        logins.append(login["accessToken"])
        return next(answers)

    monkeypatch.setattr(image_tool, "_post", post)
    monkeypatch.setattr(image_tool.codex_auth, "refresh", lambda *, stale_access_token, account: {
        "accessToken": "renewed", "accountId": "acct-1"})
    assert run(Store())["images"] == [PNG_B64]
    assert logins == ["chatgpt-token", "renewed"]


@pytest.mark.parametrize(("status", "raw", "code"), [
    (400, b'{"error":{"message":"model not supported"}}', "upstream_failed"),
    (403, b"nope", "auth_invalid"),
    (200, b'{"data":[]}', "upstream_failed"),
    (200, b'{"data":[{"b64_json":"x"},{}]}', "upstream_failed"),
    (200, b"not json", "upstream_failed"),
])
def test_upstream_failures_are_not_charged(upstream: list, monkeypatch: pytest.MonkeyPatch,
                                           status: int, raw: bytes, code: str) -> None:
    monkeypatch.setattr(image_tool, "_post", lambda *a: (status, raw))
    store = Store()
    with pytest.raises(ImageToolError) as err:
        run(store)
    assert err.value.code == code and store.usage == []
    assert "chatgpt-token" not in err.value.message


def test_gateway_mode_never_reaches_upstream(upstream: list, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(image_tool.engine_auth, "get_mode", lambda engine: image_tool.engine_auth.MODE_GATEWAY)
    with pytest.raises(ImageToolError) as err:
        run(Store())
    assert err.value.code == "image_tool_unavailable" and err.value.http_status == 409 and upstream == []


def test_exhausted_quota_is_refused_before_dispatch(upstream: list, monkeypatch: pytest.MonkeyPatch) -> None:
    def refuse(op: Operator, store: Any) -> None:
        raise image_tool.token_quota.TokenQuotaError("额度已用完")

    monkeypatch.setattr(image_tool.token_quota, "ensure_can_send", refuse)
    with pytest.raises(ImageToolError) as err:
        run(Store())
    assert err.value.code == "token_quota_exceeded" and err.value.http_status == 429 and upstream == []


@pytest.mark.parametrize("kwargs", [
    {"prompt": ""},
    {"prompt": "x" * (image_tool.MAX_PROMPT_CHARS + 1)},
    {"images": []},
    {"images": ["/etc/passwd"]},
    {"session_id": "sess_someone_else"},
    {"session_id": ""},
])
def test_bad_params_are_refused_before_dispatch(upstream: list, kwargs: dict[str, Any]) -> None:
    with pytest.raises(ImageToolError) as err:
        run(Store(), **kwargs)
    assert err.value.code == "bad_params" and upstream == []


def test_post_sends_codex_headers(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: dict[str, Any] = {}

    class Response:
        status = 200

        def __enter__(self) -> "Response":
            return self

        def __exit__(self, *_: Any) -> None:
            pass

        def read(self, _: int) -> bytes:
            return b"{}"

    def urlopen(request: Any, timeout: float) -> Response:
        seen.update(url=request.full_url, headers=dict(request.header_items()), timeout=timeout)
        return Response()

    monkeypatch.setattr(image_tool.urllib.request, "urlopen", urlopen)
    assert image_tool._post("https://x/images/generations", LOGIN, b"{}") == (200, b"{}")
    headers = {k.lower(): v for k, v in seen["headers"].items()}
    assert headers["authorization"] == "Bearer chatgpt-token"
    assert headers["chatgpt-account-id"] == "acct-1"
    assert headers["originator"] == "codex_cli_rs"
    assert headers["x-codex-image-turn-id"]


class FakeNode:
    def __init__(self, status: int = 200, payload: dict[str, Any] | None = None) -> None:
        self.requests: list[tuple[str, dict[str, Any]]] = []
        node = self
        answer = payload if payload is not None else {"result": {"images": [PNG_B64]}}

        class H(BaseHTTPRequestHandler):
            def do_POST(self) -> None:  # noqa: N802
                node.requests.append((self.path, json.loads(self.rfile.read(int(self.headers["Content-Length"])))))
                data = json.dumps(answer).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *_: Any) -> None:
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}/internal/image"


def mcp(tmp_path: Path, node: FakeNode | None, messages: list[dict[str, Any]],
        argv: tuple[str, ...] = ("--session", "sess_1"),
        env: dict[str, str] | None = None) -> dict[Any, dict[str, Any]]:
    home = tmp_path / "op" / "home"
    home.mkdir(parents=True, exist_ok=True)
    if node is not None:
        access = tmp_path / "op" / "state" / "image" / "access.json"
        access.parent.mkdir(parents=True, exist_ok=True)
        access.write_text(json.dumps({"url": node.url, "token": "tok"}))
    work = tmp_path / "work"
    work.mkdir(exist_ok=True)
    proc = subprocess.run([sys.executable, str(SCRIPT), *argv], capture_output=True, text=True, timeout=60, cwd=work,
                          input="".join(json.dumps(m) + "\n" for m in messages), env={**os.environ, "HOME": str(home), **(env or {})})
    return {msg.get("id"): msg for msg in map(json.loads, proc.stdout.splitlines())}


def tool(i: int, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": i, "method": "tools/call", "params": {"name": name, "arguments": arguments}}


def test_mcp_lists_both_tools(tmp_path: Path) -> None:
    out = mcp(tmp_path, None, [{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
                               {"jsonrpc": "2.0", "id": 2, "method": "tools/list"}])
    assert out[1]["result"]["serverInfo"]["name"] == "kwork_image"
    assert [t["name"] for t in out[2]["result"]["tools"]] == ["image_generate", "image_edit"]


def test_mcp_saves_the_image_and_returns_an_image_block(tmp_path: Path) -> None:
    node = FakeNode()
    out = mcp(tmp_path, node, [tool(1, "image_generate", {"prompt": "a cat", "size": "1024x1024"})])
    content = out[1]["result"]["content"]
    result = json.loads(content[0]["text"])
    paths = result["paths"]
    assert Path(paths[0]).read_bytes() == PNG and paths[0].endswith(".png")
    assert paths[0].startswith(str(tmp_path / "work" / "generated-images") + "/")  # 桌面按绝对路径取原图
    assert "attachments" not in result and "note" not in result  # Solo 不传团队附件
    assert content[1] == {"type": "image", "data": PNG_B64, "mimeType": "image/png"}
    assert node.requests == [("/internal/image/generate", {
        "session_id": "sess_1", "prompt": "a cat", "size": "1024x1024", "quality": None, "token": "tok"})]


class FakeTeam:
    """``$KWORK_TEAM_URL/tool``：记下 attachment_upload，按 status 回固定结果。"""

    def __init__(self, status: int = 200) -> None:
        self.requests: list[dict[str, Any]] = []
        team = self

        class H(BaseHTTPRequestHandler):
            def do_POST(self) -> None:  # noqa: N802
                team.requests.append({"path": self.path, **json.loads(
                    self.rfile.read(int(self.headers["Content-Length"])))})
                generate = self.path == "/internal/team/image/generate"
                data = json.dumps({"result": {"images": [PNG_B64]} if generate else {"blob_id": "blob_1"}}).encode()
                self.send_response(200 if generate else status)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *_: Any) -> None:
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}/internal/team"


def test_mcp_uploads_a_team_attachment_for_digital_employees(tmp_path: Path) -> None:
    team = FakeTeam()
    out = mcp(tmp_path, None, [tool(1, "image_generate", {"prompt": "a cat"})],
              env={"KWORK_TEAM_URL": team.url, "KWORK_TEAM_TOKEN": "trt_1"})
    result = json.loads(out[1]["result"]["content"][0]["text"])
    assert result["attachments"] == [{"path": result["paths"][0], "blob_id": "blob_1"}]
    assert "attachment_ids" in result["note"]
    assert team.requests[0]["path"] == "/internal/team/image/generate"
    assert team.requests[0]["token"] == "trt_1"
    request = team.requests[1]
    assert request["path"] == "/internal/team/tool" and request["token"] == "trt_1"
    assert request["name"] == "attachment_upload"
    assert request["args"] == {"content_base64": PNG_B64, "filename": Path(result["paths"][0]).name,
                               "content_type": "image/png"}


def test_mcp_keeps_the_image_when_the_team_upload_fails(tmp_path: Path) -> None:
    team = FakeTeam(status=500)
    out = mcp(tmp_path, None, [tool(1, "image_generate", {"prompt": "a cat"})],
              env={"KWORK_TEAM_URL": team.url, "KWORK_TEAM_TOKEN": "trt_1"})
    assert "isError" not in out[1]["result"]
    result = json.loads(out[1]["result"]["content"][0]["text"])
    assert result["attachments"] == [{"path": result["paths"][0], "upload_failed": True}]
    assert Path(result["paths"][0]).read_bytes() == PNG


def test_mcp_sends_reference_images_as_data_urls(tmp_path: Path) -> None:
    node = FakeNode()
    (tmp_path / "work").mkdir()
    (tmp_path / "work" / "ref.png").write_bytes(PNG)
    out = mcp(tmp_path, node, [tool(1, "image_edit", {"prompt": "red", "image_paths": ["ref.png"]})])
    assert "isError" not in out[1]["result"]
    assert node.requests[0][1]["images"] == [f"data:image/png;base64,{PNG_B64}"]


def test_mcp_refuses_files_that_are_not_images(tmp_path: Path) -> None:
    node = FakeNode()
    (tmp_path / "work").mkdir()
    (tmp_path / "work" / "secret.txt").write_text("hello")
    out = mcp(tmp_path, node, [tool(1, "image_edit", {"prompt": "x", "image_paths": ["secret.txt"]}),
                               tool(2, "image_edit", {"prompt": "x", "image_paths": ["missing.png"]}),
                               tool(3, "image_edit", {"prompt": "x", "image_paths": []})])
    for i in (1, 2, 3):
        assert out[i]["result"]["isError"] is True
        assert json.loads(out[i]["result"]["content"][0]["text"])["code"] == "INVALID_ARGS"
    assert node.requests == []


def test_mcp_passes_node_errors_to_the_model(tmp_path: Path) -> None:
    node = FakeNode(429, {"error": "额度已用完", "code": "token_quota_exceeded"})
    out = mcp(tmp_path, node, [tool(1, "image_generate", {"prompt": "a cat"})])
    assert out[1]["result"]["isError"] is True
    body = json.loads(out[1]["result"]["content"][0]["text"])
    assert body == {"ok": False, "code": "token_quota_exceeded", "error": "额度已用完"}
    assert not (tmp_path / "work" / "generated-images").exists()


def test_mcp_without_access_file_says_unavailable(tmp_path: Path) -> None:
    out = mcp(tmp_path, None, [tool(1, "image_generate", {"prompt": "a cat"})])
    assert json.loads(out[1]["result"]["content"][0]["text"])["code"] == "UNAVAILABLE"
