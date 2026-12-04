"""第 6 项（节点侧）：无人值守运行驱动。

长轮询控制面 ``/team/node/v1/poll`` 领运行（及插话、停止命令）→ 以数字员工的 operator 身份
准备工位 → 起 / 续会话跑一轮（engines.py）→ 回报执行日志、会话 id、用量、结果。
桌面不在线也照样跑完。额度闸、隔离（spawn_as_operator / 每 operator 的 daemon）、空闲回收沿用现有的。
"""

from __future__ import annotations

import json
import logging
import os
import re
import shutil
import stat
import threading
import time
import urllib.error
import urllib.request
import uuid
from collections import deque
from dataclasses import replace
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Callable, Iterator

from awb_common import json_codec
from awb_common.git_url import same_git_repository
from awb_common.store.usage_metering import TOKEN_FIELDS
from awb_node.team import gc, reaper
from awb_node.team.engines import (
    QUOTA_WINDOW_EXHAUSTED, EngineError, SelectedSkill, SkillContextPackage, TurnRequest, TurnResult, make_turn, window_exhausted_error,
)
from awb_node.team.reply_images import encode_upload, inline_local_images

log = logging.getLogger("awb.team.runner")

POLL_WAIT_SEC = 25
MESSAGE_FLUSH_SEC = 0.5
RAW_EVENT_FLUSH_SEC = 0.1
#: 收尾时最后一批消息发不出去的重试间隔（秒）
CLOSE_FLUSH_RETRY_SEC = (0, 1, 3)
#: turn 建好前到的插话最多等多久让这一轮真正开始（Claude query/start 最长 120 秒）
PENDING_STEER_WAIT_SEC = 150
MCP_TEAM_SCRIPT = "/opt/awb/libexec/awb-team-mcp.py"
MCP_SSH_BUNDLE = "/opt/awb/cc-mgr/kwork-ssh.cjs"
#: 运行结束后还接着把它会话上扫到的用量转给叫它干活的人多久（记账每 10 秒左右扫一轮，留足余量）
PAYER_TAIL_SEC = 600
#: 上报给控制面的改动文件条数上限
CHANGED_FILES_LIMIT = 500
#: 命令回执最多留 24 小时：控制面一直没确认的（节点换过、对话删了）不再每轮重发。
COMMAND_RESULT_TTL_SEC = 24 * 3600
MCP_MEMORY_BUNDLE = "/opt/awb/cc-mgr/kwork-memory.cjs"
MCP_DOCS_BUNDLE = "/opt/awb/cc-mgr/kwork-docs.cjs"
#: 引擎名 → kwork_docs 的 --agent-kind（bundle 的 SessionCtx 类型只认这两个值）
DOCS_AGENT_KIND = {"claude": "claude-code", "codex": "codex"}
#: 自定义环境变量不得覆盖的键（凭证由平台注入，PATH/HOME 由隔离层定）
_ENV_DENY_PREFIX = ("ANTHROPIC_", "CLAUDE_", "CODEX_", "OPENAI_", "AWB_", "XDT_")
_ENV_DENY = {"PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "SHELL"}
_SLUG_RE = re.compile(r"[^a-z0-9-]+")


def _memory_rules() -> str:
    try:
        return (Path(__file__).with_name("memory_prompt.md")).read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def git_identity(payload: dict[str, Any]) -> list[tuple[str, str]]:
    """节点替数字员工提交时用的作者：员工名 + <登录名>@kwork.invalid。"""
    name = str((payload.get("employee") or {}).get("name") or "Kwork")
    username = str((payload.get("employee") or {}).get("username") or "employee")
    return [("user.name", name), ("user.email", f"{username}@kwork.invalid")]


def checkout_error(error: Any) -> str:
    """``repo_checkout`` 失败时回给员工的话：git 原文，认证不过再说清令牌在哪配，让它转告用户。"""
    text = f"Could not check out the repository: {error.message}"
    if error.code == "team_repo_auth_failed":
        text += ("\nGit could not authenticate. Your GitLab token is the GITLAB_TOKEN environment variable in your "
                 "employee settings (Settings → Environment variables). It is only sent to GitLab servers this team "
                 "space is connected to, or to the one in GITLAB_URL. Tell the user what is missing.")
    return text


def filter_custom_env(env: dict[str, Any]) -> dict[str, str]:
    out: dict[str, str] = {}
    for key, value in (env or {}).items():
        k = str(key)
        if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", k) or k in _ENV_DENY or k.startswith(_ENV_DENY_PREFIX):
            continue
        out[k] = str(value)
    return out


def skill_slug(name: str) -> str:
    slug = _SLUG_RE.sub("-", (name or "skill").lower()).strip("-")
    return slug or "skill"


class CPClient:
    def __init__(self, settings: Any, credential: str) -> None:
        self.base = str(getattr(settings, "control_plane_url", "") or "").rstrip("/")
        self.node_id = str(getattr(settings, "node_id", "") or "")
        self.credential = credential

    def _headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.credential}", "X-Node-Id": self.node_id,
                "Content-Type": "application/json"}

    def post(self, path: str, body: dict[str, Any], *, timeout: float = 30.0) -> Any:
        data = json_codec.dump_bytes(body)
        return self._json(self._call("POST", path, data, self._headers(), timeout))

    def get_json(self, path: str, *, timeout: float = 60.0) -> Any:
        return self._json(self._call("GET", path, None, self._headers(), timeout))

    def put_bytes(self, path: str, data: bytes, *, timeout: float = 300.0) -> Any:
        headers = {**self._headers(), "Content-Type": "application/octet-stream"}
        return self._json(self._call("PUT", path, data, headers, timeout))

    def delete(self, path: str, *, timeout: float = 60.0) -> Any:
        return self._json(self._call("DELETE", path, None, self._headers(), timeout))

    @staticmethod
    def _json(raw: bytes) -> Any:
        payload = json_codec.loads(raw or b"{}")
        return payload.get("result") if isinstance(payload, dict) else payload

    def put_stream(self, path: str, body: Any, size: int, *, timeout: float = 300.0) -> Any:
        """请求体边读边发（``body.read``），整份内容不进内存。"""
        headers = {**self._headers(), "Content-Type": "application/octet-stream", "Content-Length": str(size)}
        return self._json(self._call("PUT", path, body, headers, timeout))

    @contextmanager
    def open_stream(self, path: str, *, timeout: float = 300.0) -> Iterator[tuple[int, Any]]:
        """GET 下来的响应不整份读：给出 (Content-Length, 响应流)，调用方边读边处理。"""
        request = urllib.request.Request(f"{self.base}/team{path}", headers=self._headers(), method="GET")
        with self._map_errors():
            response = urllib.request.urlopen(request, timeout=timeout)
        with response:
            length = response.headers.get("Content-Length")
            if length is None or not length.isdigit():
                raise CPError("control plane response has no Content-Length", "cp_unreachable")
            yield int(length), _CPBody(response)

    def _call(self, method: str, path: str, data: Any, headers: dict[str, str], timeout: float) -> bytes:
        request = urllib.request.Request(f"{self.base}/team{path}", data=data, headers=headers, method=method)
        with self._map_errors():
            with urllib.request.urlopen(request, timeout=timeout) as response:
                return response.read()

    @staticmethod
    @contextmanager
    def _map_errors() -> Iterator[None]:
        try:
            yield
        except urllib.error.HTTPError as error:
            try:
                payload = json_codec.loads(error.read() or b"{}")
            except ValueError:
                payload = {}
            raise CPError(str(payload.get("error") or f"HTTP {error.code}"), str(payload.get("code") or ""),
                          error.code, payload.get("data")) from error
        except (urllib.error.URLError, OSError) as error:  # 连不上 / 超时：和 HTTP 错误一样按控制面问题（可重试）报
            raise CPError(f"control plane unreachable: {error}", "cp_unreachable") from error

    def download(self, path: str, target: Path, *, timeout: float = 300.0) -> None:
        request = urllib.request.Request(f"{self.base}/team{path}", headers=self._headers(), method="GET")
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response, target.open("wb") as fh:
                shutil.copyfileobj(response, fh)
        except urllib.error.HTTPError as error:
            raise CPError(f"HTTP {error.code}", "", error.code) from error
        except (urllib.error.URLError, OSError) as error:
            raise CPError(f"control plane unreachable: {error}", "cp_unreachable") from error


class _CPBody:
    """响应流：读的时候断了 / 超时，和请求本身失败一样按控制面问题报（调用方自己的读写错误不混进来）。"""

    def __init__(self, response: Any) -> None:
        self._response = response

    def read(self, n: int = -1) -> bytes:
        with CPClient._map_errors():  # noqa: SLF001
            return self._response.read(n)


#: 完成 / 失败上报报不上去时重发多久（控制面重启、网络闪断一般几分钟内恢复）
FINAL_REPORT_RETRY_SEC = 30 * 60


def backoff_delay(attempt: int, *, base: float = 1.0, cap: float = 60.0) -> float:
    """指数退避加全抖动：第 n 次在 [0, min(cap, base·2^(n-1))] 里随机取，避免所有运行同时重发。"""
    import random

    return random.uniform(0, min(cap, base * 2 ** (attempt - 1)))


def retryable_cp_error(error: "CPError") -> bool:
    """连不上、限流、服务端出错才重发；其余 4xx 是控制面明确拒收（运行已停 / 已删），重发也没用。"""
    return error.code == "cp_unreachable" or error.status in (0, 408, 429) or error.status >= 500

def _ack_supplement(cp: CPClient, supplement_id: str, delivered: bool, error: str | None) -> None:
    for delay in (0, 1, 2):
        if delay:
            time.sleep(delay)
        try:
            cp.post(f"/node/v1/supplements/{supplement_id}/ack", {"delivered": delivered, "error": error}, timeout=5)
            return
        except CPError as exc:
            if not retryable_cp_error(exc):
                break
        except Exception:  # noqa: BLE001 - the next attempt can deliver the same receipt safely
            continue
    log.warning("team supplement ack failed: %s", supplement_id)



class CPError(RuntimeError):
    def __init__(self, message: str, code: str = "", status: int = 0, data: Any = None) -> None:
        super().__init__(message)
        self.code = code
        self.status = status
        self.data = data


#: 工具输出预览的字节上限（Multica toolOutputPreviewBudget）；超出只回报这一段并标 output_truncated
TOOL_OUTPUT_PREVIEW_BYTES = 8192
#: 连续同类型的这两种消息在节点端拼成一条再封 seq
_MERGEABLE = ("text", "thinking")


def tool_output_preview(raw: str) -> tuple[str, bool]:
    """前 ``TOOL_OUTPUT_PREVIEW_BYTES`` 字节内最长的完整字符前缀，及是否丢了内容（Multica toolOutputPreview）。"""
    data = raw.encode("utf-8", "replace")
    if len(data) <= TOOL_OUTPUT_PREVIEW_BYTES:
        return raw, False
    return data[:TOOL_OUTPUT_PREVIEW_BYTES].decode("utf-8", "ignore"), True


#: 每个 sink 内存里最多缓存的待重发字节数；超出部分追加到 data_dir 下的
#: NDJSON 文件，控制面恢复后按原顺序补发。
SPOOL_MEMORY_LIMIT_BYTES = 64 * 1024 * 1024
#: 单次 flush 从一个队列取多少条 / 多少字节。
_FLUSH_MAX_ITEMS = 100
_FLUSH_MAX_BYTES = 1024 * 1024


class _SpoolBatch:
    """一次从 :class:`_SpoolQueue` 取出的批次；发送失败时用它原样回滚。"""

    __slots__ = ("items", "spool_start", "spool_end", "memory_items", "size")

    def __init__(self, items: list[dict[str, Any]], spool_start: int, spool_end: int,
                 memory_items: list[tuple[dict[str, Any], int]], size: int) -> None:
        self.items = items
        self.spool_start = spool_start
        self.spool_end = spool_end
        self.memory_items = memory_items
        self.size = size


class _SpoolQueue:
    """FIFO 重试队列：内存有上限，超出部分按序追加到 NDJSON 文件。

    顺序不变量：**文件里的条目永远比内存里的老**。flush 先读文件再取内存；
    发送失败时回滚，把取出的内存条目放回队头、文件偏移退回批次起点。
    调用方用 sink 自己的锁串行化 append / flush。
    """

    def __init__(self, path: Path | None, *, limit: int = SPOOL_MEMORY_LIMIT_BYTES) -> None:
        self._path = path
        self._limit = max(1, int(limit))
        self._items: deque[dict[str, Any]] = deque()
        self._sizes: deque[int] = deque()
        self._bytes = 0
        self._spool_offset = 0
        self._writer: Any = None
        self._spool_disabled = path is None

    # -- 列表兼容（测试与既有代码直接看队列头部） --

    def __len__(self) -> int:
        return len(self._items)

    def __bool__(self) -> bool:
        return bool(self._items)

    def __getitem__(self, index: Any) -> Any:
        if isinstance(index, slice):
            return list(self._items)[index]
        return self._items[index]

    # -- 写入 --

    @staticmethod
    def _encode(item: dict[str, Any]) -> bytes:
        return json_codec.dump_bytes(item)

    def append(self, item: dict[str, Any]) -> None:
        self.extend([item])

    def extend(self, items: list[dict[str, Any]]) -> None:
        for item in items:
            self._items.append(item)
            size = len(self._encode(item))
            self._sizes.append(size)
            self._bytes += size
        self._trim()

    def _open_writer(self) -> None:
        if self._writer is not None or self._spool_disabled or self._path is None:
            return
        try:
            self._path.parent.mkdir(parents=True, exist_ok=True)
            self._writer = self._path.open("ab")
        except OSError:
            self._spool_disabled = True
            log.warning("team run spool file unavailable: %s", self._path, exc_info=True)

    def _trim(self) -> None:
        """内存超限：把最老的条目挪到文件尾部（文件里仍是更老的整体顺序）。"""
        if self._spool_disabled:
            return
        while self._bytes > self._limit and self._items:
            item = self._items.popleft()
            size = self._sizes.popleft()
            self._bytes -= size
            self._open_writer()
            try:
                if self._writer is None:
                    raise OSError("spool unavailable")
                self._writer.write(self._encode(item) + b"\n")
                self._writer.flush()
            except OSError:
                self._writer = None
                self._spool_disabled = True
                self._items.appendleft(item)
                self._sizes.appendleft(size)
                self._bytes += size
                return

    # -- 读取 --

    def _spool_size(self) -> int:
        if self._path is None:
            return 0
        try:
            return self._path.stat().st_size
        except OSError:
            return 0

    def _next_spool_item(self) -> tuple[dict[str, Any], int] | None:
        """读文件里下一整行；返回 (item, 该行结束偏移)。不移动读进度。"""
        if self._path is None or self._spool_offset >= self._spool_size():
            return None
        try:
            with self._path.open("rb") as fh:
                fh.seek(self._spool_offset)
                while True:
                    line = fh.readline()
                    if not line or not line.endswith(b"\n"):
                        return None
                    end = fh.tell()
                    try:
                        item = json_codec.loads(line)
                    except ValueError:
                        self._spool_offset = end  # 坏行丢掉，继续看下一行
                        continue
                    return item, end
        except OSError:
            return None

    def take_batch(self, budget: int, max_items: int) -> _SpoolBatch:
        start = self._spool_offset
        items: list[dict[str, Any]] = []
        memory_items: list[tuple[dict[str, Any], int]] = []
        size = 0
        while len(items) < max_items:
            got = self._next_spool_item()
            if got is not None:
                item, end = got
                line_size = end - self._spool_offset
                if items and size + line_size > budget:
                    break
                items.append(item)
                size += line_size
                self._spool_offset = end
                continue
            if not self._items:
                break
            item_size = self._sizes[0]
            if items and size + item_size > budget:
                break
            item = self._items.popleft()
            pop_size = self._sizes.popleft()
            self._bytes -= pop_size
            items.append(item)
            memory_items.append((item, pop_size))
            size += pop_size
        return _SpoolBatch(items, start, self._spool_offset, memory_items, size)

    def rollback(self, batch: _SpoolBatch) -> None:
        self._spool_offset = batch.spool_start
        for item, size in reversed(batch.memory_items):
            self._items.appendleft(item)
            self._sizes.appendleft(size)
            self._bytes += size
        self._trim()

    def commit(self, batch: _SpoolBatch) -> None:
        self._spool_offset = batch.spool_end
        self._clear_spool_if_drained()

    def _clear_spool_if_drained(self) -> None:
        if self._path is None or self._spool_offset < self._spool_size():
            return
        try:
            if self._writer is not None:
                self._writer.close()
                self._writer = None
            self._spool_offset = 0
            try:
                self._path.unlink()
            except FileNotFoundError:
                pass
        except OSError:
            log.warning("team run spool cleanup failed: %s", self._path, exc_info=True)

    def drained(self) -> bool:
        return not self._items and self._spool_offset >= self._spool_size()

    def cleanup(self) -> None:
        try:
            if self._writer is not None:
                self._writer.close()
                self._writer = None
            if self._path is not None:
                self._path.unlink(missing_ok=True)
        except OSError:
            pass


def _redact_run_token(value: Any, token: str) -> Any:
    if not token:
        return value
    if isinstance(value, str):
        return value.replace(token, "[REDACTED TEAM TOKEN]")
    if isinstance(value, list):
        return [_redact_run_token(item, token) for item in value]
    if isinstance(value, dict):
        return {_redact_run_token(key, token): _redact_run_token(item, token) for key, item in value.items()}
    return value


class MessageSink:
    """执行日志批量回报，照 Multica daemon：约每 0.5 秒一批，第一条消息立即发；连续的 text / thinking
    先拼成一条，类型切换或 flush 时才封 seq；工具输出超 8192 字节只回报预览。会话 id 一拿到就回报（停在半路也能续接）。

    发送失败时队列原样保留、按指数退避重发；控制面明确说运行不在了（404 / 410）就停发，不再重送。"""

    def __init__(self, cp: CPClient, run_id: str, *, spool_dir: Path | None = None, run_token: str = "") -> None:
        self.cp = cp
        self.run_id = run_id
        self._run_token = run_token
        spool_path = (Path(spool_dir) / f"messages-{run_id[-12:]}-{uuid.uuid4().hex[:8]}.ndjson"
                      if spool_dir is not None else None)
        #: 待重发消息：内存最多 SPOOL_MEMORY_LIMIT_BYTES，超出按序落到文件。
        self._buf = _SpoolQueue(spool_path)
        #: 还没封 seq 的连续 text / thinking：[type, 已拼内容]
        self._pending: list[str] | None = None
        self._lock = threading.Lock()
        #: 串行化实际投递：后台 flush 与 close 的收尾重试不并发打控制面。
        self._send_lock = threading.Lock()
        self._seq = 0
        self._stop = threading.Event()
        self._wake = threading.Event()
        self._first_visible = False
        #: 控制面永久拒收（运行已删等）；之后不再重发，队列留着不算已送达。
        self.delivery_error: CPError | None = None
        #: 连续发送失败次数，决定下一次重发等多久。
        self._failures = 0
        self.session_id: str | None = None
        self.work_dir: str | None = None
        #: 拿到引擎会话号时回调（绑到 Server 会话，节点按调用记账）。
        self.on_session: Callable[[str], None] | None = None
        #: Codex 发起一个 turn 时回调（登记这个 turn 属于本次运行，节点入账按它认）；Claude 账本自带会话号，不用登记。
        self.on_turn: Callable[[str], None] | None = None
        self._thread = threading.Thread(target=self._loop, name=f"team-msgs-{run_id[-8:]}", daemon=True)
        self._thread.start()

    def _seal_pending(self) -> None:
        """调用方持锁。"""
        if self._pending is None:
            return
        self._seq += 1
        self._buf.append({"seq": self._seq, "type": self._pending[0], "tool": "", "call_id": "",
                          "content": _redact_run_token(self._pending[1], self._run_token), "input": None, "output": "", "output_truncated": False})
        self._pending = None

    def message(self, type: str, *, tool: str = "", call_id: str = "", content: str = "",
                input: Any = None, output: str = "") -> None:
        with self._lock:
            if type in _MERGEABLE:
                if not content:
                    return
                if self._pending is not None and self._pending[0] == type:
                    self._pending[1] += "\n\n" + content  # 引擎给的是整块文字，不是增量，块间补空行
                else:
                    self._seal_pending()
                    self._pending = [type, content]
            else:
                self._seal_pending()
                self._seq += 1
                output, truncated = tool_output_preview(_redact_run_token(output, self._run_token))
                self._buf.append({"seq": self._seq, "type": type, "tool": tool, "call_id": call_id,
                                  "content": _redact_run_token(content, self._run_token),
                                  "input": _redact_run_token(input, self._run_token), "output": output,
                                  "output_truncated": truncated})
            if not self._first_visible:
                self._first_visible = True
                self._wake.set()

    def turn(self, turn_id: str) -> None:
        if self.on_turn is not None:
            try:
                self.on_turn(turn_id)
            except Exception:  # noqa: BLE001 - 登记不上就按线程绑定入账
                log.warning("team run %s: usage turn bind failed", self.run_id, exc_info=True)

    def session(self, session_id: str) -> None:
        self.session_id = session_id
        if self.on_session is not None:
            try:
                self.on_session(session_id)
            except Exception:  # noqa: BLE001 - 绑不上就在结束时按整轮记账
                log.warning("team run %s: usage bind failed", self.run_id, exc_info=True)
        try:
            self.cp.post(f"/node/v1/runs/{self.run_id}/session", {"session_id": session_id, "work_dir": self.work_dir})
        except Exception:  # noqa: BLE001 - 结束时还会再报一次
            log.warning("team run %s: session report failed", self.run_id)

    @staticmethod
    def _delivery_rejected(error: CPError) -> bool:
        # 运行不存在 / 已删除，重发多少次都不会被接收。
        # 鉴权、限流、服务故障及未知错误保留重试，不能据此丢消息。
        return error.status in (404, 410)

    def retry_delay(self, base: float) -> float:
        """下一次重发前等多久：没失败过按 base，连续失败后指数退避（最长 60 秒）。"""
        if not self._failures:
            return base
        return max(base, backoff_delay(self._failures, base=base))

    def flush(self) -> None:
        with self._send_lock:
            with self._lock:
                self._seal_pending()
            while self.delivery_error is None:
                with self._lock:
                    batch = self._buf.take_batch(_FLUSH_MAX_BYTES, _FLUSH_MAX_ITEMS)
                if not batch.items:
                    with self._lock:
                        self._buf.commit(batch)
                    return
                try:
                    self.cp.post(f"/node/v1/runs/{self.run_id}/messages", {"messages": batch.items})
                except Exception as error:  # noqa: BLE001 - 放回去，按退避再发或停发
                    with self._lock:
                        self._buf.rollback(batch)
                    if isinstance(error, CPError) and self._delivery_rejected(error):
                        self.delivery_error = error
                        log.error("team run %s: message delivery rejected (HTTP %s, %s): %s",
                                  self.run_id, error.status, error.code, error)
                    else:
                        self._failures += 1
                    return
                self._failures = 0
                with self._lock:
                    self._buf.commit(batch)

    def _loop(self) -> None:
        while not self._stop.is_set() and self.delivery_error is None:
            self._wake.wait(self.retry_delay(MESSAGE_FLUSH_SEC))
            self._wake.clear()
            if not self._stop.is_set():
                self.flush()

    def drained(self) -> bool:
        with self._lock:
            return self._pending is None and self._buf.drained()

    def close(self) -> None:
        self._stop.set()
        self._wake.set()
        # 后台线程已停：最后一批（通常是最终回答）发不出去就隔一会儿再试，控制面短暂抖动不丢消息
        for delay in CLOSE_FLUSH_RETRY_SEC:
            if self.delivery_error is not None:
                self._buf.cleanup()
                return
            time.sleep(delay)
            self.flush()
            if self.drained():
                self._buf.cleanup()
                return
        log.warning("team run %s: messages pending after close, final report may precede delivery",
                    self.run_id)


class RawEventSink(MessageSink):
    """Chat 原始事件独立排队，失败重发保留 run_seq，CP 分配 chat 序号。"""

    def __init__(self, cp: CPClient, payload: dict[str, Any], *,
                 spool_dir: Path | None = None) -> None:
        self.payload = payload
        self.generation = str(payload["generation"])
        run_id = str(payload["run_id"])
        base = Path(spool_dir) if spool_dir is not None else None
        self._raw_buf = _SpoolQueue(
            base / f"raw-{run_id[-12:]}-{uuid.uuid4().hex[:8]}.ndjson" if base is not None else None)
        self._interaction_buf = _SpoolQueue(
            base / f"interactions-{run_id[-12:]}-{uuid.uuid4().hex[:8]}.ndjson"
            if base is not None else None)
        self._flush_lock = threading.Lock()
        self.chat_temp_dir: str | None = None
        self.cancel_requested = False
        self.on_delivery_error: Callable[[], None] | None = None
        self._raw_finished = False
        self._delta_suffixes: dict[tuple[str, ...], tuple[str, dict[str, Any]]] = {}
        self.capture_files: Callable[[str, str], Any] | None = None
        self.register_files: Callable[[dict, str], dict] | None = None
        self.register_patch: Callable[[str, str, list[str]], dict] | None = None
        self._native_diffs: dict[str, str] = {}
        self._root_thread: str | None = None
        self.turn_changes: Any = None
        self.make_turn_changes: Callable[[], Any] | None = None
        self._native_pending: list[tuple[Any, Any]] = []
        self._native_collectors: dict[str, Any] = {}
        self._active_native_turn: str | None = None
        self._native_before: dict[str, Any] = {}
        self._native_finished: set[str] = set()
        self._urgent_seq = 0
        self._acked_seq = 0
        self._interaction_count = 0
        self._acked_interactions = 0
        super().__init__(cp, run_id, spool_dir=None, run_token=str(payload.get("run_token") or ""))

    def _loop(self) -> None:
        # First output after idle leads immediately; later ordinary events share
        # a fixed window. Wakes do not slide the deadline forward.
        deadline: float | None = None
        while not self._stop.is_set():
            self._wake.wait(None if deadline is None else max(0.0, deadline - time.monotonic()))
            self._wake.clear()
            if self._stop.is_set():
                return
            with self._lock:
                pending = not self._raw_buf.drained() or not self._interaction_buf.drained()
                urgent = self._urgent_seq > self._acked_seq or self._interaction_count > self._acked_interactions
            now = time.monotonic()
            if not pending:
                deadline = None
                continue
            if deadline is None or urgent or now >= deadline:
                self.flush(_one_batch=True)
                deadline = time.monotonic() + RAW_EVENT_FLUSH_SEC

    def prepare_native_turn(self) -> None:
        collector = self.make_turn_changes() if self.make_turn_changes else None
        snapshot = self.capture_files("turn-start", "pending:" + uuid.uuid4().hex) if self.capture_files else None
        self._native_pending.append((snapshot, collector))

    def start_native_turn(self, turn_id: str) -> None:
        if turn_id in self._native_before or turn_id in self._native_finished:
            return
        before, collector = self._native_pending.pop(0) if self._native_pending else (None, None)
        self._native_collectors[turn_id] = collector
        if self._active_native_turn is None:
            self._active_native_turn = turn_id
            self.turn_changes = collector
        anchor_id = f"native-turn:{turn_id}:before"
        if before is not None and self.register_files:
            before = self.register_files(before, anchor_id)
        self._native_before[turn_id] = before
        self.raw_event({"type": "team_native_turn_started", "native_turn_id": turn_id,
                        "file_snapshot": before})

    def complete_native_turn(self, turn_id: str) -> None:
        if turn_id in self._native_finished:
            return
        self._native_finished.add(turn_id)
        after = self.capture_files("after-edit", f"native-turn:{turn_id}:after") if self.capture_files else None
        before = self._native_before.pop(turn_id, None)
        self.raw_event({"type": "team_native_turn_completed", "native_turn_id": turn_id,
                        "file_snapshot": after})
        collector = self._native_collectors.pop(turn_id, None)
        if collector is not None:
            changes = collector.complete(turn_id, before, after)
            if changes is not None:
                self.raw_event(changes)
                if self.register_patch:
                    self.raw_event(self.register_patch(turn_id, changes["diff"], changes["incompleteReasons"]))
        elif self.register_patch and turn_id in self._native_diffs:
            self.raw_event(self.register_patch(turn_id, self._native_diffs.pop(turn_id), []))
        if self._active_native_turn == turn_id:
            self._active_native_turn = next(iter(self._native_collectors), None)
            self.turn_changes = self._native_collectors.get(self._active_native_turn)

    def message(self, type: str, **kwargs: Any) -> None:
        # 简化消息只属于任务；chat 的 SDK / JSON-RPC 内容已经完整记录。
        pass

    def _redact_delta(self, event: dict[str, Any]) -> dict[str, Any]:
        token = self._run_token
        if not token:
            return event
        key: tuple[str, ...]
        params = event.get("params")
        method = str(event.get("method") or "")
        codex_delta = method.endswith(("/delta", "Delta")) and isinstance(params, dict) and isinstance(params.get("delta"), str)
        if codex_delta:
            key = ("codex", str(params.get("threadId")), str(params.get("turnId")), str(params.get("itemId")),
                   method, str(params.get("contentIndex")), str(params.get("summaryIndex")))
            delta = params["delta"]
            target = "delta"
        else:
            stream = event.get("event")
            if not isinstance(stream, dict) or stream.get("type") != "content_block_delta":
                return event
            payload = stream.get("delta")
            if not isinstance(payload, dict):
                return event
            target = {"text_delta": "text", "thinking_delta": "thinking", "input_json_delta": "partial_json"}.get(
                payload.get("type"), "",
            )
            delta = payload.get(target)
            if not isinstance(delta, str):
                return event
            key = ("claude", str(event.get("parent_tool_use_id")), str(stream.get("index")), target)

        def with_delta(value: str) -> dict[str, Any]:
            if codex_delta:
                return {**event, "params": {**params, target: value}}
            return {**event, "event": {**stream, "delta": {**payload, target: value}}}

        pending = self._delta_suffixes.pop(key, None)
        delta = _redact_run_token((pending[0] if pending else "") + delta, token)
        for size in range(min(len(delta), len(token) - 1), 0, -1):
            if delta.endswith(token[:size]):
                suffix = delta[-size:]
                closing = suffix if size < 4 else "[REDACTED TEAM TOKEN]"
                self._delta_suffixes[key] = (suffix, with_delta(closing))
                delta = delta[:-size]
                break
        if len(self._delta_suffixes) > 128:
            self._delta_suffixes.pop(next(iter(self._delta_suffixes)))
        return with_delta(delta)

    def _queue_raw_event(self, event: dict[str, Any], direction: str) -> None:
        from datetime import datetime, timezone

        self._seq += 1
        self._raw_buf.append({"chat_id": self.payload["chat_id"], "run_id": self.run_id,
            "engine": self.payload["engine"], "run_seq": self._seq, "generation": self.generation,
            "direction": direction, "event": _redact_run_token(event, self._run_token),
            "created_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")})

    def _finish_delta_streams(self, event: dict[str, Any] | None = None) -> None:
        method = (event or {}).get("method")
        kind = (event or {}).get("type")
        native = (event or {}).get("event")
        keys = []
        if event is None or kind in ("team_run_finished", "result"):
            keys = list(self._delta_suffixes)
        elif method in ("item/completed", "turn/completed"):
            params = (event or {}).get("params") or {}
            thread_id = str(params.get("threadId"))
            if method == "item/completed":
                item_id = (params.get("item") or {}).get("id")
                if item_id:
                    keys = [key for key in self._delta_suffixes
                            if key[0] == "codex" and key[1] == thread_id and key[3] == str(item_id)]
            else:
                turn_id = (params.get("turn") or {}).get("id") or params.get("turnId")
                if turn_id:
                    keys = [key for key in self._delta_suffixes if key[:3] == ("codex", thread_id, str(turn_id))]
        elif isinstance(native, dict) and native.get("type") in ("content_block_start", "content_block_stop", "message_stop"):
            parent_id = str((event or {}).get("parent_tool_use_id"))
            keys = [key for key in self._delta_suffixes
                    if key[:2] == ("claude", parent_id)
                    and (native.get("type") == "message_stop" or key[2] == str(native.get("index")))]
        for key in keys:
            _, tail = self._delta_suffixes.pop(key)
            self._queue_raw_event(tail, "inbound")

    def raw_event(self, event: dict[str, Any], *, direction: str = "inbound") -> None:
        if self.turn_changes is not None and not str(event.get("type", "")).startswith("team_"):
            self.turn_changes.observe(event)
        if self.payload["engine"] == "codex":
            params = event.get("params") or {}
            if direction == "outbound" and event.get("method") == "turn/start":
                self._root_thread = params.get("threadId")
            if (direction == "inbound" and event.get("method") == "turn/diff/updated" and
                    params.get("threadId") == self._root_thread and
                    isinstance(params.get("turnId"), str) and isinstance(params.get("diff"), str)):
                self._native_diffs[params["turnId"]] = params["diff"]
        with self._lock:
            if self._raw_finished:
                return
            self._finish_delta_streams(event)
            if event.get("type") == "team_run_finished":
                self._raw_finished = True
            if event.get("type") in ("team_run_finished", "result", "control_request", "control_response", "error") or event.get("method") in ("turn/completed", "error"):
                self._urgent_seq = self._seq + 1
            self._queue_raw_event(self._redact_delta(event), direction)
        self._wake.set()

    def interaction(self, request_id: Any, kind: str, request: dict[str, Any], *, status: str) -> None:
        with self._lock:
            self._interaction_buf.append({"request_id": request_id, "kind": kind,
                                          "request": _redact_run_token(request, self._run_token),
                                          "status": status})
            self._interaction_count += 1
        self._wake.set()

    def session(self, session_id: str) -> None:
        self.session_id = session_id
        if self.on_session is not None:
            self.on_session(session_id)
        self.cp.post(f"/node/v1/runs/{self.run_id}/session", {"session_id": session_id,
            "work_dir": self.work_dir, "generation": self.generation, "chat_temp_dir": self.chat_temp_dir})

    @staticmethod
    def _delivery_rejected(error: CPError) -> bool:
        # 除了运行不在了，旧 generation 也不会重新接收这批事件；event gap 等其余错误保留重试。
        return MessageSink._delivery_rejected(error) or (
            error.status == 409 and error.code == "team_chat_stale_generation")

    def flush(self, *, _one_batch: bool = False) -> None:
        with self._flush_lock:
            while self.delivery_error is None:
                with self._lock:
                    raw_batch = self._raw_buf.take_batch(_FLUSH_MAX_BYTES, _FLUSH_MAX_ITEMS)
                    interactions = self._interaction_buf.take_batch(
                        max(0, _FLUSH_MAX_BYTES - raw_batch.size), _FLUSH_MAX_ITEMS)
                if not raw_batch.items and not interactions.items:
                    with self._lock:
                        self._raw_buf.commit(raw_batch)
                        self._interaction_buf.commit(interactions)
                    return
                try:
                    response = self.cp.post(f"/node/v1/runs/{self.run_id}/raw-events",
                        {"generation": self.generation, "raw_events": raw_batch.items,
                         "interactions": interactions.items}) or {}
                except CPError as error:
                    with self._lock:
                        self._raw_buf.rollback(raw_batch)
                        self._interaction_buf.rollback(interactions)
                    if self._delivery_rejected(error):
                        self.delivery_error = error
                        self.cancel_requested = True
                        log.error("team chat %s: raw event delivery rejected (HTTP %s, %s): %s",
                                  self.run_id, error.status, error.code, error)
                        if self.on_delivery_error is not None:
                            # interrupt 可能等 reader；不能持投递锁同步进入引擎。
                            threading.Thread(target=self.on_delivery_error, daemon=True,
                                             name=f"team-delivery-stop-{self.run_id[-8:]}").start()
                    return
                except Exception:
                    # 原队头保留到确认成功，reader 新增内容只追加到队尾。
                    with self._lock:
                        self._raw_buf.rollback(raw_batch)
                        self._interaction_buf.rollback(interactions)
                    return
                with self._lock:
                    self._raw_buf.commit(raw_batch)
                    self._interaction_buf.commit(interactions)
                    if raw_batch.items:
                        self._acked_seq = raw_batch.items[-1]["run_seq"]
                    self._acked_interactions += len(interactions.items)
                    # Advance confirmed control watermarks even when ordinary
                    # deltas arrive during HTTP; they must not inherit urgency.
                    urgent = self._urgent_seq > self._acked_seq or self._interaction_count > self._acked_interactions
                self.cancel_requested = self.cancel_requested or bool(response.get("cancel"))
                if _one_batch and not urgent:
                    return

    def close(self) -> None:
        with self._lock:
            self._finish_delta_streams()
        self._stop.set()
        self._wake.set()
        self._thread.join(35)
        for delay in CLOSE_FLUSH_RETRY_SEC:
            if self.delivery_error is not None:
                return
            if delay:
                time.sleep(delay)
            self.flush()
            if self.drained():
                self._raw_buf.cleanup()
                self._interaction_buf.cleanup()
                return
        if self.delivery_error is None:
            log.error("team chat %s: raw event delivery pending", self.run_id)

    def drained(self) -> bool:
        with self._lock:
            return self._raw_buf.drained() and self._interaction_buf.drained()


class RunExecution(threading.Thread):
    def __init__(self, runner: "TeamRunner", payload: dict[str, Any]) -> None:
        super().__init__(name=f"team-run-{str(payload.get('run_id'))[-8:]}", daemon=True)
        self.runner = runner
        self.payload = payload
        self.run_id = str(payload["run_id"])
        self.status = "dispatched"
        self.turn: Any = None
        self.sink: Any = None
        self.file_snapshot_end: dict[str, Any] | None = None
        self.cancelled = threading.Event()
        #: 叫它干活的人额度用完、被控制面叫停时的报错（带 payer 的 ``quota.window_exhausted`` 尾巴）
        self.payer_stop: str | None = None
        #: 后台补发线程：已结束但还有未确认数据的 run，_active() 每轮 poll 只补一次。
        self._flush_lock = threading.Lock()
        self._flush_thread: threading.Thread | None = None
        #: turn 建好前到的插话；和 turn 赋值共用一把锁，不会在「取走队列」和「turn 已赋值」之间丢一条
        self._steer_lock = threading.Lock()
        self._pending_steers: list[tuple[str, str]] = []
        #: 准备好的工位（repo_checkout 往里补主检出和分支起点，收尾据此提交、推送）
        self.node_session_id: str | None = None
        self.op: Any = None
        self.prepared: dict[str, Any] | None = None
        self._checkout_lock = threading.Lock()
        self._ssh_call_lock = threading.Lock()
        self._ssh_accepting = threading.Event()
        self._host_file_tokens: set[str] = set()
        self._host_file_lock = threading.Lock()

    def consume_host_file_token(self, call_id: str) -> bool:
        with self._host_file_lock:
            if call_id in self._host_file_tokens:
                return False
            self._host_file_tokens.add(call_id)
            return True

    # -- 外部命令 --

    def checkout(self, args: dict[str, Any]) -> dict[str, Any] | None:
        """员工 ``repo_checkout``：是这次运行所在 Git 项目的仓库就由节点检出；别的仓库、还没准备好工位返回 None。"""
        prepared = self.prepared
        spec = (prepared or {}).get("spec") or {}
        requested_url, registered_url = str(args.get("url") or ""), str(spec.get("git_url") or "")
        if (spec.get("type") != "git" or not registered_url or not requested_url
                or not same_git_repository(requested_url, registered_url)):
            return None
        with self._checkout_lock:
            return self.runner.checkout_repo(self.op, self.payload, prepared, args)

    def cancel(self) -> None:
        self.cancelled.set()
        if self.turn is not None:
            self.turn.interrupt()

    def stop_for_payer(self, error: str) -> None:
        """叫它干活的人额度用完了：只停这一次运行（同一个员工可能同时在给别人干活），收尾时按额度用完上报。"""
        if self.payer_stop is None:
            self.payer_stop = error
        if self.turn is not None:
            self.turn.interrupt()

    def steer(self, supplement_id: str, text: str) -> None:
        with self._steer_lock:
            if self.turn is None:
                self._pending_steers.append((supplement_id, text))
                return
        delivered = bool(self.turn.steer(text))
        self._ack(supplement_id, delivered, None if delivered else "turn_not_started")

    def _steer_when_ready(self, supplement_id: str, text: str) -> None:
        """等真实引擎就绪信号，再投递建 turn 前排队的插话。"""
        turn = self.turn
        delivered = bool(turn and turn.wait_for_steer(PENDING_STEER_WAIT_SEC) and turn.steer(text))
        self._ack(supplement_id, delivered, None if delivered else "turn_not_started")

    def _ack(self, supplement_id: str, delivered: bool, error: str | None) -> None:
        _ack_supplement(self.runner.cp, supplement_id, delivered, error)

    # -- 收尾补发 --

    def _sink_pending(self) -> bool:
        sink = self.sink
        if sink is None or sink.drained():
            return False
        return sink.delivery_error is None

    def flush_pending(self) -> None:
        """给已结束但控制面还没确认的 sink 起一个后台补发线程。

        正在 flush 时直接返回：_active() 每轮 poll 都调这里，没有这个标志会
        在同一份积压上叠一个又一个线程。
        """
        with self._flush_lock:
            if self._flush_thread is not None and self._flush_thread.is_alive():
                return
            thread = threading.Thread(target=self._flush_pending_loop, daemon=True,
                                      name=f"team-flush-{self.run_id[-8:]}")
            self._flush_thread = thread
            thread.start()

    def _flush_pending_loop(self) -> None:
        try:
            while not self.runner._stop.is_set():  # noqa: SLF001 - 同一模块的收尾生命周期
                if not self._sink_pending():
                    return
                self.sink.flush()
                if not self._sink_pending():
                    return
                self.runner._stop.wait(self.sink.retry_delay(1.0))  # noqa: SLF001
        finally:
            with self._flush_lock:
                self._flush_thread = None

    # -- 执行 --

    def run(self) -> None:
        self._workspace_guard = None
        try:
            if self.cancelled.is_set():
                return
            try:
                claim = self.runner.cp.post(f"/node/v1/runs/{self.run_id}/claim",
                                            {"run_token": self.payload.get("run_token")})
            except CPError as error:
                log.warning("team run %s: claim not confirmed: %s", self.run_id, error)
                return
            if isinstance(claim, dict) and claim.get("accepted") is True:
                self._run()
        finally:
            if self._workspace_guard is not None:
                self._workspace_guard.__exit__(None, None, None)
                self._workspace_guard = None
            self.status = "finished"

    def _run(self) -> None:
        spool = getattr(self.runner, "spool_dir", None)
        spool_dir = spool() if callable(spool) else None
        sink = (RawEventSink(self.runner.cp, self.payload, spool_dir=spool_dir)
                if self.payload.get("chat_id")
                else MessageSink(self.runner.cp, self.run_id, spool_dir=spool_dir,
                                 run_token=str(self.payload.get("run_token") or "")))
        self.sink = sink
        if isinstance(sink, RawEventSink):
            sink.on_delivery_error = self.cancel
        result: TurnResult | None = None
        node_session_id: str | None = None
        cwd: str | None = None
        branch: str | None = None
        op = None
        prepared: dict[str, Any] = {}
        gc_dir: str | None = None
        workspace_guard = None
        start_rejected = False
        try:
            op = self.runner.operator_for(self.payload)
            gc_dir = self.runner.gc.enter(op, self.payload)
            from awb_node.team.turn_patches import workspace_lock
            lock_payload = dict(self.payload)
            inherited = (((lock_payload.get("resume") or {}).get("resume_anchor") or {}).get("workspace_spec"))
            if inherited:
                lock_payload["workspace"] = inherited
            workspace_guard = workspace_lock(str(gc.task_dir(op, lock_payload)))
            workspace_guard.__enter__()
            self._workspace_guard = workspace_guard
            if self.cancelled.is_set():
                raise EngineError("stopped", "cancelled")
            prepared = self.runner.prepare_workspace(op, self.payload)
            self.op, self.prepared = op, prepared
            cwd, branch = prepared["cwd"], prepared.get("branch")
            sink.work_dir = cwd
            if isinstance(sink, RawEventSink):
                from awb_node.git import savepoints
                from awb_node.team.turn_changes import TurnChanges

                sink.chat_temp_dir = self.runner.prepare_chat_temp_dir(op, self.payload["chat_id"])
                sink.capture_files = lambda kind, anchor: self.runner.capture_chat_files(
                    op, cwd, self.payload, kind, anchor_id=anchor)
                def register_files(snapshot, anchor):
                    registered = savepoints.register_snapshot(Path(cwd), op,
                        session_id=snapshot["session_id"], source_commit=snapshot["commit"],
                        kind="turn-start", anchor=anchor)
                    return {**snapshot, "commit": registered["commit"], "anchor_id": anchor}
                sink.register_files = register_files
                sink.register_patch = lambda native_id, patch, reasons: self.runner.patch_store.register(
                    op, cwd, self.payload, native_id, patch, reasons)
                if self.payload["engine"] == "claude":
                    sink.make_turn_changes = lambda: TurnChanges(op, cwd)
            node_session_id = self.runner.create_session(op, prepared["workspace"], self.payload)
            self.node_session_id = node_session_id
            sink.on_session = lambda sid, op=op, nsid=node_session_id: self.runner.store.bind_usage_session(
                op, nsid, sid)
            sink.on_turn = lambda tid, op=op, nsid=node_session_id, engine=self.payload["engine"]: (
                self.runner.store.bind_usage_turn(op, nsid, tid, engine=engine))
            self.runner.admit_payer(self.run_id, node_session_id)
            if self.cancelled.is_set():
                raise EngineError("stopped", "cancelled")
            file_snapshot = None
            if isinstance(sink, RawEventSink):
                file_snapshot = self.runner.capture_chat_files(op, cwd, self.payload, "turn-start")
            start_rejected = True
            started = self.runner.cp.post(f"/node/v1/runs/{self.run_id}/start",
                                {"run_token": self.payload["run_token"],
                                 "node_session_id": node_session_id, "work_dir": cwd, "branch_name": branch,
                                 **({"generation": sink.generation, "chat_temp_dir": sink.chat_temp_dir,
                                     "file_snapshot": file_snapshot}
                                    if isinstance(sink, RawEventSink) else {})})
            if not isinstance(started, dict) or started.get("status") != "running" or started.get("cancel"):
                raise EngineError("run start rejected", "cancelled")
            start_rejected = False
            self.status = "running"
            req = self.runner.build_scoped_request(op, self.payload, cwd=cwd, node_session_id=node_session_id,
                                                 ssh=prepared.get("ssh"))
            req.report_context = lambda receipt: self._report_context(sink, receipt)
            if isinstance(sink, RawEventSink):
                sink.raw_event({"type": "team_run_started", "model": req.model,
                                "fresh_execution": not bool(req.resume_id)})
            turn = make_turn(
                self.payload["engine"], ccmgr=self.runner.ccmgr, codex=self.runner.codex, operator=op, req=req,
                sink=sink, shell_env={**req.env},
            )
            with self._steer_lock:
                self.turn = turn
                pending, self._pending_steers = self._pending_steers, []
            if self.cancelled.is_set():  # cancel() 在 turn 建好前到达时只置了标志
                raise EngineError("stopped", "cancelled")
            if self.payer_stop:  # stop_for_payer() 同理
                raise EngineError(self.payer_stop, QUOTA_WINDOW_EXHAUSTED)
            for sup_id, text in pending:
                threading.Thread(target=self._steer_when_ready, args=(sup_id, text), daemon=True,
                                 name=f"team-steer-{self.run_id[-8:]}").start()
            self._ssh_accepting.set()
            try:
                result = self.turn.run()
            finally:
                self._ssh_accepting.clear()
                helper = getattr(self.runner, "_ssh_helper", None)
                if helper is not None:
                    helper.stop_team_tools(op, self.run_id)
            if isinstance(sink, RawEventSink):
                self.file_snapshot_end = self.runner.capture_chat_files(op, cwd, self.payload, "after-edit")
        except EngineError as error:
            result = TurnResult(failure_reason=error.reason, error=str(error))
        except CPError as error:
            result = TurnResult(failure_reason="runtime_recovery", error=f"control plane: {error}")
        except Exception as error:  # noqa: BLE001 - 一次运行出错不能拖垮节点
            log.exception("team run %s crashed", self.run_id)
            result = TurnResult(failure_reason="environment_prepare_failed", error=str(error))
        finally:
            if isinstance(sink, RawEventSink) and not start_rejected:
                if not sink._seq:
                    sink.raw_event({"type": "team_run_started", "fresh_execution": False})
                status = "cancelled" if self.cancelled.is_set() or (result and result.interrupted) else (
                    "failed" if result and result.failure_reason else "completed")
                sink.raw_event({"type": "team_run_finished", "status": status,
                                **({"error": result.error} if result and result.error else {})})
            sink.close()
        assert result is not None
        if isinstance(sink, RawEventSink):
            # CP 短暂不可达时保留运行和完整队列；最后事件确认前不发 complete/fail。
            while not sink.drained() and sink.delivery_error is None:
                sink.flush()
                if not sink.drained() and sink.delivery_error is None:
                    self.runner._stop.wait(1.0)
        try:
            self._wrap_up(op, result, sink, node_session_id=node_session_id, cwd=cwd, branch=branch,
                          prepared=prepared, gc_dir=gc_dir, deliver=not start_rejected)
        finally:
            # 收尾哪一步抛了也要结束：否则节点一直把它报成 running，控制面不会判失败
            self.status = "finished"

    def _report_context(self, sink: "MessageSink", receipt: dict[str, Any]) -> None:
        def send() -> None:
            body = {"run_token": self.payload["run_token"], "context_receipt": receipt}
            if isinstance(sink, RawEventSink):
                body.update(generation=sink.generation, chat_temp_dir=sink.chat_temp_dir)
            try:
                self.runner.cp.post(f"/node/v1/runs/{self.run_id}/session", body)
            except Exception:  # noqa: BLE001 - 收尾时随运行结果再上报
                log.debug("team run %s: live context receipt was not recorded", self.run_id, exc_info=True)

        threading.Thread(target=send, name=f"team-context-{self.run_id[-8:]}", daemon=True).start()

    def _wrap_up(self, op: Any, result: TurnResult, sink: "MessageSink", *, node_session_id: str | None,
                 cwd: str | None, branch: str | None, prepared: dict[str, Any], gc_dir: str | None,
                 deliver: bool = True) -> None:
        def guarded(label: str, fn: Callable[[], Any]) -> Any:
            try:
                return fn()
            except Exception:  # noqa: BLE001 - 收尾的某一步失败不能挡住结果上报
                log.exception("team run %s: %s failed", self.run_id, label)
                return None

        if result.session_id is None:
            result.session_id = sink.session_id
        if not self.cancelled.is_set() and self.payer_stop and (result.interrupted or result.failure_reason):
            # 叫它干活的人额度用完、被控制面叫停（正好跑完的不算）：控制面据此排到他的额度恢复时刻重跑
            result.failure_reason = QUOTA_WINDOW_EXHAUSTED
            result.error = self.payer_stop
            result.interrupted = False
        if op is not None and not self.payload.get("chat_id"):
            # 任务运行结束就收掉它起的 dev server / watcher；对话里一轮接一轮，后台进程留给下一轮用
            guarded("reap processes", lambda: reaper.reap(self.runner.operator_uid(op), self.run_id))
        if op is not None and node_session_id:
            guarded("usage record", lambda: self.runner.record_usage(op, node_session_id, self.payload, result))
        if not deliver:
            if op is not None:
                guarded("stop ssh worker", lambda: self.runner.ssh_helper.stop_team_tools(op, self.run_id))
            if gc_dir is not None:
                guarded("workspace release", lambda: self.runner.gc.leave(op, self.payload, gc_dir))
            return
        push = None
        if prepared.get("repo") and branch and cwd and op is not None:  # 这次或前几轮检出过仓库
            guarded("commit leftovers", lambda: self.runner.commit_leftovers(
                op, cwd, self.payload, repo=prepared.get("repo"), branch=branch, base_ref=prepared.get("start_ref")))
            # 工位里的东西不算交付：分支推到远端，接手的人和评估才看得到
            if not self.payload.get("chat_id"):
                push = guarded("push branch", lambda: self.runner.push_branch(op, self.payload, prepared, branch))
        svn_result = None
        if prepared.get("svn") and op is not None:
            # SVN 一提交就进主线，不替它提交；只记下这次提交了哪些版本、还剩哪些没提交
            with self._ssh_call_lock:
                svn_result = guarded("svn collect", lambda: self.runner.collect_svn(op, self.payload, prepared))
        if op is not None:
            guarded("stop ssh worker", lambda: self.runner.ssh_helper.stop_team_tools(op, self.run_id))
        sync = None
        if prepared.get("shared") and cwd and op is not None and not self.payload.get("chat_id"):
            # 工位里的改动不算交付：传回共享文件夹，接手的人和评估才看得到
            sync = guarded("shared folder sync", lambda: self.runner.push_shared(op, self.payload, prepared, cwd))
        if gc_dir is not None:
            guarded("workspace release", lambda: self.runner.gc.leave(op, self.payload, gc_dir))
        if isinstance(sink, RawEventSink) and sink.delivery_error is not None:
            # 本地记账 / 释放照常；不能把未确认的事件当作成功投递再报 complete/fail。
            return
        # 没检出过仓库的运行没有分支：报空串让控制面清掉派发时记的分支名（合并请求、目标评估都按它找分支）
        body = {"session_id": result.session_id, "work_dir": cwd,
                "branch_name": "" if branch and not prepared.get("repo") else branch,
                "push": push, "sync": sync, **({"svn": svn_result} if svn_result is not None else {})}
        if result.context_receipt:
            body["context_receipt"] = result.context_receipt
        if isinstance(sink, RawEventSink):
            body.update(generation=sink.generation, chat_temp_dir=sink.chat_temp_dir,
                        file_snapshot_end=self.file_snapshot_end)
        if prepared.get("repo") and branch and cwd and op is not None:
            body.update(guarded("changed files", lambda: self.runner.changed_files(
                op, cwd, base_ref=prepared.get("base_ref"))) or {})
        try:
            if self.cancelled.is_set() or result.interrupted:
                self._report_final("complete", {**body, "output": result.output})
            elif result.failure_reason:
                safe_error = _redact_run_token(result.error or "", str(self.payload.get("run_token") or ""))
                log.warning("team run %s failed: %s %s", self.run_id, result.failure_reason, safe_error[:500])
                self._report_final("fail", {**body, "failure_reason": result.failure_reason,
                                            "error": safe_error})
            else:
                # 正文里的本地图先换成团队附件：路径只在工作区里有效，团队里的人读不到
                output = guarded("inline reply images", lambda: inline_local_images(
                    result.output, root=Path(cwd), trusted_root=Path(op.personal_root),
                    upload=self._upload_reply_image)) if cwd and op is not None else None
                self._report_final("complete", {**body, "output": result.output if output is None else output})
        except CPError as error:
            # CP 明确拒收（运行已取消 / 已删除）只需一行；重发到期仍报不上去时 CP 按节点没报判 runtime_recovery 重试
            log.warning("team run %s: final report rejected (HTTP %s, %s): %s",
                        self.run_id, error.status, error.code, error)
        except Exception:  # noqa: BLE001
            log.exception("team run %s: final report failed", self.run_id)

    def _report_final(self, kind: str, body: dict[str, Any]) -> None:
        """完成 / 失败上报：控制面连不上、限流、5xx 时退避重发，别为一次网络抖动整轮重跑。
        重发期间运行仍是 running 状态报在长轮询里，控制面不会判它丢了；控制面按运行号幂等接收。"""
        token = str(self.payload.get("run_token") or "")
        body = {key: value if key == "run_token" else _redact_run_token(value, token)
                for key, value in body.items()}
        deadline = time.monotonic() + FINAL_REPORT_RETRY_SEC
        attempt = 0
        while True:
            try:
                self.runner.cp.post(f"/node/v1/runs/{self.run_id}/{kind}", body)
                return
            except CPError as error:
                if not retryable_cp_error(error) or time.monotonic() >= deadline or self.runner._stop.is_set():
                    raise
                attempt += 1
                delay = backoff_delay(attempt)
                log.warning("team run %s: final report failed (%s), retry #%d in %.1fs", self.run_id, error,
                            attempt, delay)
                self.runner._stop.wait(delay)  # noqa: SLF001 - 节点停机时立刻放弃

    def _upload_reply_image(self, name: str, data: bytes, ctype: str) -> str | None:
        """经控制面团队工具传一张图，身份认这一轮的运行令牌；传不上去返回 None，正文里的路径原样保留。"""
        try:
            result = self.runner.cp.post("/node/v1/tool", {
                "token": str(self.payload.get("run_token") or ""), "name": "attachment_upload",
                "args": encode_upload(name, data, ctype)}, timeout=120)
        except CPError:
            log.exception("team run %s: upload reply image %s failed", self.run_id, name)
            return None
        return str(result.get("blob_id") or "") or None


class _ControlSink:
    def message(self, *args: Any, **kwargs: Any) -> None:
        pass

    def session(self, session_id: str) -> None:
        pass

    def turn(self, turn_id: str) -> None:
        pass


class TeamRunner:
    def __init__(self, *, settings: Any, store: Any, ccmgr: Any, codex: Any, credential: str,
                 resources: Callable[[], dict[str, Any] | None], provision: Any = None) -> None:
        from awb_node.git.savepoints import configure_team_git

        self.settings = settings
        configure_team_git(settings)
        #: 最近一次内存采样（memory_guard.latest），每次长轮询报给控制面决定还能放几条新运行
        self.resources = resources
        #: (user_id) -> 结果；数字员工刚建好、投影推送时的供给还没完成就被派了活时补一次
        self.provision = provision
        self.store = store
        self.ccmgr = ccmgr
        self.codex = codex
        self.cp = CPClient(settings, credential)
        self.executions: dict[str, RunExecution] = {}
        #: 节点会话 → [运行 id, 运行离开 executions 的时刻]：记账扫到这些会话的用量就转给控制面。
        #: 运行结束后还留 :data:`PAYER_TAIL_SEC`，最后几轮的用量往往在运行结束后才被扫到
        self._payer_sessions: dict[str, list[Any]] = {}
        #: 运行 id → [这次运行在本节点记到的累计 token 分项, 控制面已确认收到的累计]。上报的是累计不是增量：
        #: 回包丢了重发同一个累计，控制面按「比已记的多出多少」扣，不会重复扣
        self._payer_totals: dict[str, list[dict[str, int]]] = {}
        self._payer_lock = threading.Lock()
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._command_lock = threading.Lock()
        from awb_node.team.turn_patches import TurnPatchStore
        self.patch_store = TurnPatchStore(Path(getattr(settings, "data_dir", ".")))
        self._command_inflight: set[str] = set()
        self._command_results: dict[str, dict[str, Any]] = {}
        self._command_path = Path(getattr(settings, "data_dir", ".")) / "team-command-results.json"
        if self._command_path.exists():
            self._command_results = json_codec.loads(self._command_path.read_text(encoding="utf-8"))
            # 旧回执没有完成时间：以启动时刻起算 24 小时，之后随轮询清掉。
            now = time.time()
            for ack in self._command_results.values():
                ack.setdefault("completed_at", now)
            if self._prune_command_results():
                self._save_command_results()
        #: 第 28 项：工位回收，也是运行在用目录的登记处
        self.gc = gc.TeamGC(settings=settings, store=store, cp=self.cp)

    # -- 轮询 --

    def spool_dir(self) -> Path:
        """节点输出重试缓存的落盘目录（内存超 64 MiB 的溢出部分）。"""
        return Path(getattr(self.settings, "data_dir", ".") or ".") / "team-run-spool"

    def _resources(self) -> dict[str, Any] | None:
        """最近一次内存采样，带上它距今几秒：采样之后才开跑的运行还没反映在这份数据里，控制面要替它们留着预留。"""
        sample = self.resources()
        if sample is None:
            return None
        return {**sample, "age_sec": max(0.0, time.time() - float(sample["at"]))}

    def start(self) -> None:
        if self._thread is not None or not self.cp.base or not self.cp.node_id:
            return
        self._thread = threading.Thread(target=self._loop, name="team-runner", daemon=True)
        self._thread.start()
        self.gc.start()

    def stop(self) -> None:
        self._stop.set()
        self.gc.stop()

    def stop_operator(self, op: Any, timeout: float = 30.0) -> None:
        """删号 / 停用前调：取消这个数字员工在本节点上的运行并等线程收尾，免得收尾时按旧账号把目录建回来。"""
        ids = {str(op.id), str(op.name)}
        with self._lock:
            mine = [e for e in self.executions.values()
                    if str((e.payload.get("employee") or {}).get("user_id") or "") in ids and e.is_alive()]
        for execution in mine:
            execution.cancel()
        deadline = time.monotonic() + timeout
        for execution in mine:
            execution.join(max(0.0, deadline - time.monotonic()))

    def _active(self) -> list[dict[str, str]]:
        with self._lock:
            for run_id, execution in list(self.executions.items()):
                if execution.status != "finished":
                    continue
                if execution._sink_pending():  # noqa: SLF001 - 同一个收尾生命周期
                    execution.flush_pending()
                    continue
                self.executions.pop(run_id, None)
            return [{"run_id": r, "status": e.status} for r, e in self.executions.items()]

    def _loop(self) -> None:
        backoff = 1.0
        while not self._stop.is_set():
            try:
                with self._command_lock:
                    command_results = list(self._command_results.values())
                result = self.cp.post("/node/v1/poll", {"runs": self._active(), "wait_sec": POLL_WAIT_SEC,
                                                         "command_results": command_results,
                                                         "resources": self._resources()},
                                      timeout=POLL_WAIT_SEC + 15)
                backoff = 1.0
                acknowledged = {str(item) for item in (result or {}).get("acknowledged_command_ids") or [] if item}
                if acknowledged:
                    with self._command_lock:
                        changed = any(self._command_results.pop(item, None) is not None for item in acknowledged)
                        if changed:
                            self._save_command_results()
                for command in (result or {}).get("commands") or []:
                    self.handle(command)
                with self._command_lock:
                    if self._prune_command_results():
                        self._save_command_results()
            except Exception as error:  # noqa: BLE001
                log.warning("team poll failed: %s", error)
                self._stop.wait(backoff)
                backoff = min(backoff * 2, 30.0)

    def handle(self, command: dict[str, Any]) -> None:
        kind = command.get("type")
        if kind == "run":
            payload = command.get("run") or {}
            execution = RunExecution(self, payload)
            with self._lock:
                if execution.run_id in self.executions:
                    return
                self.executions[execution.run_id] = execution
            execution.start()
        elif kind == "chat_command":
            command_id = str(command["command_id"])
            with self._command_lock:
                if command_id in self._command_results or command_id in self._command_inflight:
                    return
                self._command_inflight.add(command_id)
            threading.Thread(target=self._chat_command, args=(command,), daemon=True,
                             name=f"team-command-{command_id[-8:]}").start()
        elif kind == "cancel":
            with self._lock:
                execution = self.executions.get(str(command.get("run_id")))
            if execution is not None:
                # interrupt 要等引擎回话：放到线程里，别让 poll 停下来（停久了控制面会判节点离线）
                threading.Thread(target=execution.cancel, daemon=True, name=f"team-cancel-{execution.run_id[-8:]}").start()
        elif kind == "steer":
            run_id = str(command["run_id"])
            supplement_id = str(command["supplement_id"])
            with self._lock:
                execution = self.executions.get(run_id)
            if execution is None:
                target, args = _ack_supplement, (self.cp, supplement_id, False, "turn_ended")
            else:
                target, args = execution.steer, (supplement_id, str(command.get("text") or command.get("content") or ""))
            # 补充消息送引擎和回执都走后台，节点持续长轮询。
            threading.Thread(target=target, daemon=True, name=f"team-steer-{run_id[-8:]}", args=args).start()

    def _save_command_results(self) -> None:
        self._command_path.parent.mkdir(parents=True, exist_ok=True)
        temp = self._command_path.with_suffix(".tmp")
        temp.write_text(json_codec.dump_text(self._command_results), encoding="utf-8")
        temp.chmod(0o600)
        os.replace(temp, self._command_path)

    def _prune_command_results(self) -> bool:
        """删掉控制面已经收下 / 超过 24 小时仍没确认的回执；返回有没有变化。"""
        cutoff = time.time() - COMMAND_RESULT_TTL_SEC
        stale = [command_id for command_id, ack in self._command_results.items()
                 if float(ack.get("completed_at") or 0) < cutoff]
        for command_id in stale:
            self._command_results.pop(command_id, None)
        return bool(stale)

    def _chat_command(self, envelope: dict[str, Any]) -> None:
        command_id = str(envelope["command_id"])
        ack: dict[str, Any] = {"command_id": command_id, "status": "failed"}
        workspace_guard = None
        fork_gc = None

        def require_permission() -> None:
            decision = self.cp.post(f"/node/v1/chat-commands/{command_id}/permission", {})
            if not isinstance(decision, dict) or decision.get("allowed") is not True:
                raise EngineError("chat command permission was withdrawn", "team_project_access_blocked")

        try:
            with self._lock:
                execution = self.executions.get(str(envelope["run_id"]))
            command = envelope["command"]
            payload = command.get("run") or (execution.payload if execution is not None else {})
            if (str(payload.get("chat_id")) != str(envelope["chat_id"]) or
                    str(payload.get("generation")) != str(envelope["generation"]) or
                    int(payload.get("chat_revision", -1)) != int(envelope["revision"])):
                raise EngineError("stale chat command", "stale_generation")
            require_permission()
            if command["type"] == "reply":
                if execution is None or execution.turn is None:
                    raise EngineError("chat interaction is not active", "interaction_not_pending")
                result = execution.turn.reply(command["engine_request_id"], command.get("response"))
                execution.sink.flush()
            elif command["type"] == "turn_change":
                op = self.operator_for(payload)
                from awb_node.team.turn_patches import workspace_lock
                workspace_guard = workspace_lock(str(gc.task_dir(op, payload)))
                workspace_guard.__enter__()
                require_permission()
                prepared = self.prepare_workspace(op, payload, sync=False)
                result = self.patch_store.apply(op, prepared["cwd"], payload, command["record"],
                    command["action"], command["expected_state"], command_id)
            else:
                if command["type"] not in ("rollback", "fork", "edit_resend"):
                    raise EngineError("unsupported chat command", "invalid_command")
                if command["type"] != "fork":
                    with self._lock:
                        old_runs = [run for run in self.executions.values()
                                    if run.payload.get("chat_id") == envelope["chat_id"]]
                    for old_run in old_runs:
                        if old_run.is_alive():
                            old_run.cancel()
                    for old_run in old_runs:
                        if old_run.is_alive():
                            old_run.join(180)
                        if old_run.is_alive():
                            raise EngineError("old run did not stop", "control_timeout")
                        if isinstance(old_run.sink, RawEventSink):
                            old_run.sink.flush()
                            if not old_run.sink.drained():
                                raise EngineError("old raw events have not flushed", "raw_events_pending")
                op = self.operator_for(payload)
                from awb_node.team.turn_patches import workspace_lock
                workspace_guard = workspace_lock(str(gc.task_dir(op, payload)))
                workspace_guard.__enter__()
                require_permission()
                prepared = self.prepare_workspace(op, payload, sync=False)
                source_cwd = prepared["cwd"]
                if command["type"] == "fork":
                    from awb_node.team.fork_workspace import prepare_fork_workspace, inherit_snapshots

                    def prepare_target(operator, target_payload):
                        nonlocal fork_gc
                        directory = self.gc.enter(operator, target_payload)
                        fork_gc = (operator, target_payload, directory)
                        return self.prepare_workspace(operator, target_payload, sync=False)

                    prepared = prepare_fork_workspace(op=op, payload=payload, command=command,
                        source_prepared=prepared, prepare_workspace=prepare_target)
                    prepared["snapshot_map"] = inherit_snapshots(Path(source_cwd), Path(prepared["cwd"]),
                                                                  op, payload, command)
                    prepared["patch_map"] = self.patch_store.inherit(op, source_cwd, prepared["cwd"], payload,
                        command["target_chat_id"], command.get("history_patches") or [])
                    from awb_node.team.media import republish_chat_media
                    prepared["media_map"] = republish_chat_media(op=op, source_cwd=source_cwd,
                        target_cwd=prepared["cwd"], source_chat_id=payload["chat_id"],
                        target_chat_id=command["target_chat_id"], source_mappings=command["history_media"]) if command.get("history_media") else []
                req = self.build_scoped_request(op, payload, cwd=source_cwd,
                    node_session_id=f"team-control-{command_id}", ssh=prepared.get("ssh"))
                self.migrate_control_history(op, payload, req, envelope)
                req.chat_id = None
                req.session_key = f"team-control-{command_id}"
                turn = make_turn(payload["engine"], ccmgr=self.ccmgr, codex=self.codex, operator=op,
                    req=req, sink=_ControlSink(), shell_env=dict(req.env))
                anchor = command.get("anchor") or {}
                mode = anchor.get("mode", "before")
                if command["type"] == "edit_resend":
                    mode = "before"
                    command = {**command, "anchor": {**anchor, "mode": mode}}
                if mode not in ("before", "after"):
                    raise EngineError("invalid file rewind mode", "invalid_anchor")
                if command["type"] != "fork":
                    require_permission()
                result = turn.control(command)
                if command["type"] == "fork":
                    self.transfer_fork_history(op, payload, req, prepared, command, result)
                    result.update(work_dir=prepared["cwd"], target_chat_id=command.get("target_chat_id"),
                                  workspace_spec=prepared["workspace_spec"],
                                  snapshot_map=prepared.get("snapshot_map", []),
                                  patch_map=prepared.get("patch_map", []), media_map=prepared.get("media_map", []),
                                  chat_temp_dir=self.prepare_chat_temp_dir(op, command["target_chat_id"]))
                    if prepared.get("file_state"):
                        result["file_state"] = prepared["file_state"]
                if command["type"] != "fork":
                    if payload["engine"] == "codex" or mode == "after":
                        require_permission()
                        result["files_restored"] = self.restore_chat_files(op, prepared["cwd"], payload,
                                                                          {**anchor, "mode": mode})
                    else:
                        result["files_restored"] = True
                    result["file_rewind"] = "restored" if result["files_restored"] else "conversation_only"
            ack.update(status="completed", result=result)
        except Exception as error:
            ack["error"] = str(error)
        finally:
            if workspace_guard is not None:
                workspace_guard.__exit__(None, None, None)
            if fork_gc is not None:
                try:
                    self.gc.leave(*fork_gc)
                except OSError:
                    log.exception("could not record fork workspace for cleanup")
            with self._command_lock:
                self._command_results[command_id] = {**ack, "completed_at": time.time()}
                self._save_command_results()
                self._command_inflight.discard(command_id)

    @staticmethod
    def capture_chat_files(op: Any, cwd: str, payload: dict[str, Any], kind: str,
                           anchor_id: str | None = None) -> dict[str, Any] | None:
        from awb_node.git import savepoints

        sid = "team-chat-" + str(payload["chat_id"])
        try:
            captured = savepoints.capture(Path(cwd), op, session_id=sid, kind=kind,
                                          anchor=anchor_id or payload["run_id"])
        except savepoints.SavepointError as error:
            if error.code == "not_a_git_repo":
                return None
            raise
        return {"session_id": sid, "commit": captured["commit"], "run_id": payload["run_id"],
                "anchor_id": anchor_id or payload["run_id"]}

    @staticmethod
    def restore_chat_files(op: Any, cwd: str, payload: dict[str, Any], anchor: dict[str, Any]) -> bool:
        from awb_node.git import savepoints

        snapshot = anchor.get("file_snapshot")
        if snapshot is None:
            try:
                savepoints.list_savepoints(Path(cwd), op, "team-chat-" + str(payload["chat_id"]))
            except savepoints.SavepointError as error:
                if error.code == "not_a_git_repo":
                    return False
                raise
            raise EngineError("git rewind requires a registered file snapshot", "invalid_anchor")
        sid = "team-chat-" + str(payload["chat_id"])
        if snapshot.get("session_id") != sid or snapshot.get("run_id") != anchor.get("run_id"):
            raise EngineError("file snapshot does not belong to chat anchor", "invalid_anchor")
        registered = savepoints.list_savepoints(Path(cwd), op, sid)
        expected_kind = "after-edit" if anchor.get("mode", "before") == "after" else "turn-start"
        if not any(row.get("commit") == snapshot.get("commit") and row.get("kind") == expected_kind and
                   row.get("anchor") == snapshot.get("anchor_id", snapshot.get("run_id")) for row in registered):
            raise EngineError("file snapshot is not registered for this chat", "invalid_anchor")
        savepoints.capture(Path(cwd), op, session_id=sid, kind="pre-rollback", anchor=anchor["run_id"])
        savepoints.restore_paths(Path(cwd), op, session_id=sid, target_commit=snapshot["commit"])
        return True

    @staticmethod
    def prepare_chat_temp_dir(op: Any, chat_id: str) -> str:
        from awb_common.team_runtime import prepare_chat_temp_path

        if not os.path.isabs(op.personal_root) or any(value is None for value in (op.unix_uid, op.unix_gid)):
            raise EngineError("chat temp directory requires operator identity", "environment_prepare_failed")
        try:
            return str(prepare_chat_temp_path(Path(op.personal_root), chat_id, uid=op.unix_uid, gid=op.unix_gid))
        except ValueError as exc:
            raise EngineError(str(exc), "invalid_chat_id") from exc

    # -- 准备 --

    def operator_for(self, payload: dict[str, Any]) -> Any:
        from awb_common.isolation import ensure_os_tree

        user_id = str((payload.get("employee") or {}).get("user_id") or "")
        # 节点 operators 表的 name 是控制面 user id（主键另有一套），两种都认，与 auth 一致
        op = self.store.get_operator(user_id) or self.store.get_operator_by_name(user_id)
        if op is None or not op.active:
            raise EngineError("digital employee is not provisioned on this node", "environment_prepare_failed")
        if not self._unix_user_exists(op) and self.provision is not None:
            result = self.provision(user_id)
            if isinstance(result, dict) and result.get("ok") is False:
                raise EngineError(f"provision failed: {result.get('error')}", "environment_prepare_failed")
            op = self.store.get_operator_by_name(user_id) or op
        ensure_os_tree(op, self.settings)
        return op

    @staticmethod
    def _unix_user_exists(op: Any) -> bool:
        import pwd

        try:
            pwd.getpwnam(str(op.unix_user or ""))
            return True
        except KeyError:
            return False

    def _workspace(self, op: Any, name: str) -> Any:
        from awb_node.team import repos

        if not repos.WORKSPACE_RE.fullmatch(name):
            raise EngineError("invalid Team workspace name", "environment_prepare_failed")
        expected = repos._workspaces_root(op) / name
        if expected.resolve() != expected:
            raise EngineError("Team workspace path is not canonical", "environment_prepare_failed")
        ws = self.store.get_workspace(op, name)
        if ws is None:
            ws = self.store.create_workspace(op, name)
        if Path(ws.path) != expected or expected.resolve() != expected:
            raise EngineError("Team workspace path is not canonical", "environment_prepare_failed")
        if not expected.exists():
            repos._make_directory(op, expected)  # GC leaves the ledger row behind.
        if op.unix_uid is not None and op.unix_gid is not None:
            fd = os.open(expected, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                os.fchown(fd, int(op.unix_uid), int(op.unix_gid))
                os.fchmod(fd, 0o700)
            finally:
                os.close(fd)
        return ws

    def prepare_workspace(self, op: Any, payload: dict[str, Any], *, sync: bool = True) -> dict[str, Any]:
        """``sync=False``：对话的回滚 / 改写 / 分叉这类控制命令只要工位路径，不拉共享文件夹（拉了会改掉它们要对的文件）。"""
        spec = payload.get("workspace") or {}
        inherited = (((payload.get("resume") or {}).get("resume_anchor") or {}).get("workspace_spec"))
        if inherited:
            spec = inherited
            payload = {**payload, "workspace": spec}
        kind = spec.get("type") or "scratch"
        name = gc.workspace_name(payload)
        if kind == "git":
            from awb_node.team import repos

            # 照 Multica：开工不联网，工作目录先是空的；员工要代码时 repo_checkout（checkout_repo）才克隆、开分支
            branch = spec["branch"]
            cwd = repos.issue_dir(self.store, op, name, branch)
            ws = self._workspace(op, name)
            prepared = {"cwd": str(cwd), "workspace": ws, "branch": branch, "git_url": spec.get("git_url"),
                        "spec": spec, "workspace_name": name}
            prepared.update(repos.resume_checkout(
                self.settings, op, cwd, Path(ws.path), branch, git_url=spec["git_url"],
                ref=spec.get("ref") or None, start_from=spec.get("start_from"), chat_id=payload.get("chat_id"),
            ))
            return prepared
        if kind == "shared":
            from awb_node.team import shared_folder

            ws = self._workspace(op, name)
            if not sync:
                return {"cwd": str(ws.path), "workspace": ws}
            shared = shared_folder.pull(self.settings, self.cp, op, payload, Path(ws.path))
            return {"cwd": str(ws.path), "workspace": ws, "shared": shared}
        ws = self._workspace(op, name)
        out: dict[str, Any] = {"cwd": str(ws.path), "workspace": ws}
        if kind == "ssh":
            out["ssh"] = spec.get("ssh") or {}
        if kind == "svn":
            from awb_node.team import svn

            # 本地只是草稿目录；活在远程机上员工自己那份工作副本里，kwork_ssh 默认落在那里
            ref = spec.get("svn") or {}
            copy = svn.prepare(self.ssh_exec(op, payload, Path(ws.path)), str(ref["host_id"]), str(ref["url"]), name, op.id)
            out["ssh"] = {"host_id": ref["host_id"], "dir": copy["path"]}
            out["svn"] = {**ref, "path": copy["path"], "start": copy["revision"]}
        return out

    @property
    def ssh_helper(self) -> Any:
        """员工自己的 ssh helper（和它会话里的 kwork_ssh 同一份主机清单）；用到才建。"""
        helper = getattr(self, "_ssh_helper", None)
        if helper is None:
            from awb_node.tools.sshhelper import SshHelperHost

            helper = self._ssh_helper = SshHelperHost(self.settings)
        return helper

    def ssh_exec(self, op: Any, payload: dict[str, Any], cwd: Path) -> Callable[..., dict[str, Any]]:
        def run(host: str, command: str, *, timeout: float, max_output_bytes: int) -> dict[str, Any]:
            result = self._ssh_tool(op, payload, cwd, {"host_id": host}, "ssh_exec", {}, internal_exec={
                "host": host, "command": command, "timeoutMs": int(timeout * 1000),
                "maxOutputBytes": max_output_bytes,
            })
            data = json.loads(result["content"][0]["text"])
            if result.get("isError"):
                raise EngineError(str(data.get("data", {}).get("hint") or "SSH command failed"),
                                  "environment_prepare_failed")
            return data
        return run

    def collect_svn(self, op: Any, payload: dict[str, Any], prepared: dict[str, Any]) -> dict[str, Any]:
        from awb_node.team import svn

        ref = prepared["svn"]
        try:
            return svn.collect(self.ssh_exec(op, payload, Path(prepared["cwd"])), str(ref["host_id"]),
                               str(ref["url"]), str(ref["path"]), start=int(ref["start"]),
                               issue_key=str(ref.get("issue_key") or ""))
        except Exception as error:  # noqa: BLE001 - 收集失败也要报上去，任务上看得到原因
            return {"url": ref["url"], "error": str(error)}

    def materialize_skills(self, op: Any, skills: list[dict[str, Any]]) -> None:
        """团队空间 Skills 落到数字员工 user scope 的原生目录：~/.agents/skills/team-<slug>（Codex 经
        codex-home 链接可见）+ ~/.claude/skills/team-<slug> 链接（Claude）。不在本次清单的 team-* 清掉。

        HOME 归 operator，任何一级都可能被换成软链：全程从 HOME 的目录 fd 逐级 O_NOFOLLOW 打开、按名字写，
        root 不会顺着软链写到别处或把别处 chown 给 operator。"""
        from awb_common.ownership import (
            chown_name_to_operator,
            open_operator_dir,
            remove_operator_entry,
            write_operator_file,
        )

        uid, gid = op.unix_uid, op.unix_gid
        home = Path(op.home_dir)
        agents_fd = open_operator_dir(home, (".agents", "skills"), uid=uid, gid=gid)
        try:
            claude_fd = open_operator_dir(home, (".claude", "skills"), uid=uid, gid=gid)
        except BaseException:
            os.close(agents_fd)
            raise
        try:
            wanted: set[str] = set()
            for skill in skills:
                # 控制面给的 slug 已去重（中文名、撞名）；老控制面没给就按名字算
                slug = "team-" + skill_slug(str(skill.get("slug") or skill.get("name") or ""))
                wanted.add(slug)
                files = {"SKILL.md": str(skill.get("content") or "")}
                for f in skill.get("files") or []:
                    rel = str(f.get("path") or "").lstrip("/")
                    if rel and rel != "SKILL.md" and ".." not in Path(rel).parts:
                        files[rel] = str(f.get("content") or "")
                # 整份重建：原来是目录就删掉重写，是软链就只删链接本身
                remove_operator_entry(agents_fd, slug)
                for rel, content in files.items():
                    *dirs, name = Path(rel).parts
                    dir_fd = open_operator_dir(agents_fd, (slug, *dirs), uid=uid, gid=gid)
                    try:
                        write_operator_file(dir_fd, name, content.encode("utf-8"), uid=uid, gid=gid)
                    finally:
                        os.close(dir_fd)
                remove_operator_entry(claude_fd, slug)
                os.symlink(str(home / ".agents" / "skills" / slug), slug, dir_fd=claude_fd)
                chown_name_to_operator(claude_fd, slug, uid=uid, gid=gid)
            for base_fd in (agents_fd, claude_fd):
                for entry in os.listdir(base_fd):
                    if entry.startswith("team-") and entry not in wanted:
                        try:
                            remove_operator_entry(base_fd, entry)
                        except OSError:
                            log.warning("stale team skill %s not removed", entry, exc_info=True)
        finally:
            os.close(agents_fd)
            os.close(claude_fd)

    def apply_disabled_skills(self, op: Any, disabled: list[str], *, reload_running: bool = True) -> None:
        """把工位里自带的 skill 开关对齐到这个数字员工的停用名单（两个引擎一起）。复用桌面技能开关
        ``fsmod.set_skill_enabled``：Claude 写 ``settings.json`` 的 ``skillOverrides``，Codex 写 ``config.toml`` 的
        ``[[skills.config]] enabled=false``。HOME 只归这个数字员工，名单外的一律打开；``team-*`` 是团队空间 Skills，不管。

        Claude 另照 Multica ``prepareClaudeSkillSettings``（``execenv/runtime_skill_policy.go``）给每个停用名加
        ``permissions.deny`` 的 ``Skill(name)`` / ``Skill(name *)``，模型硬调也被拒。Codex 没有按 skill 的权限规则，
        Multica 也只写 ``[[skills.config]]``。"""
        from awb_node.workspace import fs as fsmod

        off = {str(n) for n in disabled if not str(n).startswith("team-")}
        self._sync_claude_skill_deny(fsmod, op, off)
        kw = {"home_dir": Path(op.home_dir), "owner_uid": op.unix_uid, "owner_gid": op.unix_gid}
        changed = False
        for agent in ("claude-code", "codex"):
            for item in fsmod.list_agent_skills(agent=agent, scopes=["user"], **kw)["skills"]:
                name = str(item["name"])
                if item.get("kind") != "skill" or name.startswith("team-"):
                    continue
                if bool(item.get("enabled", True)) == (name in off):
                    fsmod.set_skill_enabled(name=name, enabled=name not in off, **kw)
                    changed = True
        if changed and reload_running and self.codex is not None:
            try:
                if self.codex.daemon_running(op):
                    self.codex.apply_plugin_config(op)
            except Exception:  # noqa: BLE001 - 下一次起 codex 会读到同一份配置
                log.exception("codex skill config reload failed")

    @staticmethod
    def _sync_claude_skill_deny(fsmod: Any, op: Any, off: set[str]) -> None:
        """``Skill(...)`` 拒绝规则只由这里写，整份按停用名单重建；别的 deny 规则原样保留。
        settings.json 在 operator 的 HOME 里，读写都不跟软链（换成软链就当没有、写时删掉链接本身）。"""
        from awb_common.ownership import open_operator_dir, read_operator_file, write_operator_file

        home = Path(op.home_dir)
        path = fsmod._claude_settings_json_path(home)
        dir_fd = open_operator_dir(home, path.parent.relative_to(home).parts, uid=op.unix_uid, gid=op.unix_gid)
        try:
            raw = read_operator_file(dir_fd, path.name)
            try:
                data = json_codec.loads(raw) if raw else {}
            except ValueError:
                data = {}
            if not isinstance(data, dict):
                data = {}
            perms = data.get("permissions") if isinstance(data.get("permissions"), dict) else {}
            current = [r for r in perms.get("deny") or [] if isinstance(r, str)]
            kept = [r for r in current if not r.startswith("Skill(")]
            wanted = kept + [rule for n in sorted(off) for rule in (f"Skill({n})", f"Skill({n} *)")]
            if wanted == current:
                return
            perms = {**perms, "deny": wanted} if wanted else {k: v for k, v in perms.items() if k != "deny"}
            if perms:
                data["permissions"] = perms
            else:
                data.pop("permissions", None)
            write_operator_file(dir_fd, path.name, (json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode("utf-8"),
                                uid=op.unix_uid, gid=op.unix_gid)
        finally:
            os.close(dir_fd)

    def create_session(self, op: Any, workspace: Any, payload: dict[str, Any]) -> str:
        title = f"[team] {payload.get('kind')} {payload.get('issue_id') or payload.get('chat_id') or payload['run_id']}"
        row = self.store.create_session(op, workspace, title=title[:200], engine=payload["engine"])
        return str(row["id"])

    def admit_payer(self, run_id: str, node_session_id: str) -> None:
        """开跑前问控制面：叫它干活的人（发起人，没有就是所有者）额度还够不够。数字员工自己没有额度，
        用量都记在这个人头上。用完了按 ``quota.window_exhausted`` 失败，尾巴带 ``payer``；放行后登记这个会话，
        之后的用量转给他（:meth:`relay_payer_usage`）。"""
        hit = self.cp.post(f"/node/v1/runs/{run_id}/payer-quota", {"total": dict.fromkeys(TOKEN_FIELDS, 0)},
                           timeout=15)
        if (hit or {}).get("exhausted"):
            raise EngineError(window_exhausted_error(hit["message"], hit.get("resets_at"), payer=hit["payer"]),
                              QUOTA_WINDOW_EXHAUSTED)
        with self._payer_lock:
            self._payer_sessions[node_session_id] = [run_id, None]

    def relay_payer_usage(self, by_session: dict[str, dict[str, int]]) -> None:
        """节点记账后调（``usage_meter`` 那个线程）：把数字员工运行新入账的用量转给控制面，记进这次运行的用量，
        也记到叫它干活的人头上。运行的用量只有这一个来源，停掉、崩掉的运行也照实记。
        控制面回答那个人额度用完了，就只停这一次运行。转的是这次运行的累计；没转出去（或回包丢了）下一轮再转同一个累计。"""
        now = time.monotonic()
        with self._payer_lock:
            for sid, usage in by_session.items():
                entry = self._payer_sessions.get(sid)
                if entry is not None and any(usage.values()):
                    total = self._payer_totals.setdefault(
                        entry[0], [dict.fromkeys(TOKEN_FIELDS, 0), dict.fromkeys(TOKEN_FIELDS, 0)])[0]
                    for f in TOKEN_FIELDS:
                        total[f] += int(usage.get(f) or 0)
            with self._lock:
                live = set(self.executions)
            for sid, entry in list(self._payer_sessions.items()):
                if entry[0] in live:
                    continue
                if entry[1] is None:
                    entry[1] = now
                elif now - entry[1] > PAYER_TAIL_SEC and self._payer_settled(entry[0]):
                    del self._payer_sessions[sid]
                    self._payer_totals.pop(entry[0], None)
            pending = {run_id: dict(total) for run_id, (total, sent) in self._payer_totals.items() if total != sent}
        for run_id, total in pending.items():
            try:
                hit = self.cp.post(f"/node/v1/runs/{run_id}/payer-quota", {"total": total}, timeout=15) or {}
            except CPError as error:
                if not retryable_cp_error(error):  # 运行已删除之类：这笔转不出去了
                    log.info("team run %s: payer usage dropped (%s)", run_id, error)
                    with self._payer_lock:
                        if run_id in self._payer_totals:
                            self._payer_totals[run_id][1] = dict(self._payer_totals[run_id][0])
                continue
            except Exception:  # noqa: BLE001 - 控制面连不上：下一轮再转
                log.debug("team run %s: payer usage relay failed", run_id, exc_info=True)
                continue
            with self._payer_lock:
                if run_id in self._payer_totals:
                    self._payer_totals[run_id][1] = total
            if hit.get("exhausted"):
                with self._lock:
                    execution = self.executions.get(run_id)
                if execution is not None and execution.status != "finished":
                    log.info("team run %s: payer %s quota exhausted, stopping", run_id, hit.get("payer"))
                    execution.stop_for_payer(window_exhausted_error(hit["message"], hit.get("resets_at"),
                                                                    payer=hit["payer"]))

    def _payer_settled(self, run_id: str) -> bool:
        """这次运行记到的用量控制面都确认收到了（调用方持 ``_payer_lock``）。"""
        pair = self._payer_totals.get(run_id)
        return pair is None or pair[0] == pair[1]

    def build_scoped_request(self, op, payload, *, cwd, node_session_id, ssh):
        from awb_node.session.runtime_scope import TeamRuntimeScope
        from awb_node.team.native_history import transfer

        scope = TeamRuntimeScope.for_run(self.settings, op, payload, cwd)
        scope.prepare(op)
        scoped_op = replace(op, home_dir=str(scope.home))
        self.materialize_skills(scoped_op, payload.get("skills") or [])
        self.apply_disabled_skills(scoped_op, payload.get("disabled_skills") or [], reload_running=False)
        req = self.build_turn_request(op, payload, cwd=cwd, node_session_id=node_session_id, ssh=ssh, runtime_scope=scope)
        req.selected_skills = [replace(skill, path=str(scope.home / ".agents" / "skills" / skill.name / "SKILL.md"))
                               for skill in req.selected_skills]
        prior = payload.get("resume") or {}
        if prior.get("legacy_history") and req.resume_id and prior.get("work_dir") == cwd:
            transfer(op, payload["engine"], req.resume_id, Path(op.home_dir), Path(cwd), scope.home, scope.cwd, legacy=True)
        return req

    @staticmethod
    def migrate_control_history(op, payload, req, envelope):
        from awb_node.team.native_history import transfer

        command = envelope["command"]
        previous = command.get("legacy_native_history")
        if previous is None:
            return
        anchor = command["anchor"]
        if payload["engine"] == "codex" and anchor.get("thread_start"):
            return
        scope = req.runtime_scope
        prior_anchor = (payload.get("resume") or {}).get("resume_anchor") or {}
        spec = prior_anchor.get("workspace_spec") or payload.get("workspace") or {}
        if (previous["project_id"] != spec.get("project_id")
                or previous["run_id"] != anchor["run_id"] or previous["run_id"] != envelope["run_id"]
                or previous["run_id"] != payload.get("run_id") or payload["chat_id"] != envelope["chat_id"]
                or previous["session_id"] != anchor["session_id"] or previous["work_dir"] != str(scope.cwd)):
            raise EngineError("legacy conversation history does not belong to this workspace", "invalid_anchor")
        if not transfer(op, payload["engine"], previous["session_id"], Path(op.home_dir), scope.cwd,
                        scope.home, scope.cwd, legacy=True):
            raise EngineError("could not migrate the selected conversation history", "invalid_anchor")

    def transfer_fork_history(self, op, payload, req, prepared, command, result):
        from awb_node.session.runtime_scope import TeamRuntimeScope
        from awb_node.team.native_history import transfer

        anchor = command.get("anchor") or {}
        if payload["engine"] == "claude" and not anchor.get("assistant_uuid"):
            return
        target = TeamRuntimeScope.for_run(self.settings, op, {**payload, "chat_id": command["target_chat_id"],
                                              "workspace": prepared["workspace_spec"]}, prepared["cwd"])
        target.prepare(op)
        if not transfer(op, payload["engine"], result["session_id"], req.runtime_scope.home,
                        req.runtime_scope.cwd, target.home, target.cwd,
                        through_assistant=anchor.get("assistant_uuid") if payload["engine"] == "claude" else None):
            raise EngineError("could not transfer the selected conversation history", "invalid_anchor")

    def build_turn_request(self, op: Any, payload: dict[str, Any], *, cwd: str, node_session_id: str,
                           ssh: dict[str, Any] | None, runtime_scope=None) -> TurnRequest:
        from awb_common.isolation import _host_bin

        engine = payload["engine"]
        env = filter_custom_env(payload.get("env") or {})
        env["PATH"] = "/usr/local/bin:/usr/bin:/bin"
        # 两个引擎都走 req.env（Claude 进程环境 / Codex shell_environment_policy.set）；自定义环境变量里的同名键不算
        from awb_node.team.repos import COAUTHOR_ENV, agent_git_config, with_git_config

        if env.get("GITLAB_TOKEN"):  # 员工自己跑 git 也带上 GitLab 令牌，和节点替它克隆 / 推送同一发放范围
            env = with_git_config(env, agent_git_config(env, payload["gitlab_hosts"]))

        env.pop(COAUTHOR_ENV, None)
        if payload.get("coauthor"):
            env[COAUTHOR_ENV] = str(payload["coauthor"])
        # 运行结束时按它收掉这次运行派生的进程（reaper），自定义环境变量里的同名键不算
        env[reaper.RUN_ENV] = str(payload["run_id"])
        python = str(_host_bin("python3") or _host_bin("python") or "python3")
        port = int(getattr(self.settings, "port", 8788) or 8788)
        # 员工设置里的工具开关（控制面每次派发都带，缺了直接报错）
        builtin = payload["builtin_tools"]
        mcp: dict[str, dict[str, Any]] = {
            "kwork_team": {
                "command": python,
                "args": [MCP_TEAM_SCRIPT],
                "env": {"KWORK_TEAM_URL": f"http://127.0.0.1:{port}/internal/team",
                        "KWORK_TEAM_TOKEN": str(payload.get("run_token") or "")},
            },
        }
        if builtin.get("host"):
            mcp["kwork_host"] = {
                "command": python, "args": [MCP_TEAM_SCRIPT, "--desktop-host"],
                "env": dict(mcp["kwork_team"]["env"]),
            }
        if builtin["ssh"]:
            mcp["kwork_ssh"] = {
                "command": "node", "args": [MCP_SSH_BUNDLE, "--team-proxy"],
                "env": {"KWORK_TEAM_SSH_URL": f"http://127.0.0.1:{port}/internal/team/ssh",
                        "KWORK_TEAM_SSH_TOKEN": str(payload.get("run_token") or "")},
            }
        # kwork_docs：文档工坊，输出钳在本次运行的工作目录内。节点没有 Chromium / pdfjs，
        # render_pdf、inspect_pdf 在 bundle 里不注册。
        if builtin["docs"]:
            mcp["kwork_docs"] = {"command": "node", "args": ["--no-warnings", MCP_DOCS_BUNDLE, "--cwd", cwd,
                                                                "--agent-kind", DOCS_AGENT_KIND[engine]]}
        brief_parts = [str(payload.get("brief") or "")]
        if builtin.get("host"):
            brief_parts.append(
                "## Local computer tools\n"
                "kwork_host runs on the desktop that initiated this run. This tool has full access when enabled by the employee and the desktop. "
                "Host paths refer to that computer. For host_upload and host_download, Server paths refer to "
                "your current workspace and are accessed as this digital employee."
            )
        memory = payload.get("memory") or {}
        if memory.get("enabled") and memory.get("scope_key"):
            mcp["kwork_memory"] = {"command": "node",
                                      "args": ["--no-warnings", MCP_MEMORY_BUNDLE, "--scope", str(memory["scope_key"])]}
            rules = _memory_rules()
            if rules:
                brief_parts.append(rules)
            index = self._memory_index(op, str(memory["scope_key"]), runtime_scope)
            if index:
                brief_parts.append(index)
        if engine == "claude":  # Codex 自带生图工具
            from awb_node import image_tool

            try:
                if image_tool.available():
                    mcp[image_tool.MCP_SERVER] = {"command": python,
                                                  "args": [image_tool.MCP_SCRIPT, "--session", node_session_id],
                                                  "env": dict(mcp["kwork_team"]["env"])}
            except Exception:  # noqa: BLE001 - 生图只是可选工具，不能拖垮这次运行
                log.exception("team run %s: image tool unavailable", payload.get("run_id"))
        for name, cfg in (payload.get("mcp_servers") or {}).items():
            if not isinstance(cfg, dict) or name in mcp:
                continue
            if cfg.get("command"):
                mcp[str(name)] = {"command": str(cfg["command"]), "args": [str(a) for a in cfg.get("args") or []],
                                  "env": {str(k): str(v) for k, v in (cfg.get("env") or {}).items()}}
            elif cfg.get("url"):
                # 远程（Streamable HTTP / SSE）：Codex 存成 http_headers，Multica 规范写法是 headers，两种都认
                headers = cfg.get("headers") or cfg.get("http_headers") or {}
                kind = str(cfg.get("type") or "").strip().lower()
                mcp[str(name)] = {"type": "sse" if kind == "sse" else "http", "url": str(cfg["url"]),
                                  "headers": {str(k): str(v) for k, v in headers.items()} if isinstance(headers, dict) else {}}
        machines = list(payload.get("ssh_machines") or []) if builtin["ssh"] else []
        if ssh and ssh.get("host_id") and builtin["ssh"]:
            brief_parts.append(
                "## SSH Project\n\n"
                f"This project lives on the remote machine `{ssh['host_id']}` in `{ssh.get('dir') or '~'}`. "
                "Your local working directory is only a scratch area: read, edit and run things on the remote "
                "machine through the `kwork_ssh` MCP tools (its default target is already set to this host and "
                "directory)."
            )
        if machines:
            brief_parts.append(
                "## Project Machines\n\n"
                "These remote machines belong to this project. Reach them with the `kwork_ssh` MCP tools, passing "
                "the id as `host`" + ("" if ssh and ssh.get("host_id") else " (the first one is the default)") + ":\n"
                + "".join(f"- `{m['host_id']}`" + (f" ({m['label']})" if m.get("label") else "")
                          + (f", usual directory `{m['dir']}`" if m.get("dir") else "") + "\n" for m in machines)
            )
        resume = payload.get("resume") or {}
        anchor = resume.get("resume_anchor") or payload.get("resume_anchor") or {}
        resume_id = resume.get("session_id") or anchor.get("session_id") or None
        if payload.get("chat_id") and anchor and not anchor.get("assistant_uuid") and engine == "claude":
            resume_id = None
        prompt = str(payload.get("prompt") or "")
        # Claude 的转录按工作目录存：任务换了项目、目录变了，旧会话在新目录里找不到。运行前就丢掉它，
        # 用完整提示词开新会话（Multica 在目录对不上时同样先丢会话、不先失败再重试）。Codex 的会话按线程号存，不看目录。
        prior_dir = resume.get("work_dir")
        if (resume_id and engine == "claude" and prior_dir and
                os.path.realpath(prior_dir) != os.path.realpath(cwd) and not anchor.get("fork_session")):
            log.info("team run %s: dropping claude session %s, work dir moved %s -> %s",
                     payload.get("run_id"), resume_id, prior_dir, cwd)
            resume_id, prompt = None, str(payload["fresh_prompt"])
        assigned_skills = {skill.get("skill_id"): skill for skill in (payload.get("skills") or [])}
        selected_skills = []
        for skill_id in payload.get("selected_skill_ids", []):
            if (skill := assigned_skills.get(skill_id)) is None:
                continue
            # 和 materialize_skills 同一路径；不接受消息或领取包里的自定义路径。
            name = "team-" + skill_slug(str(skill.get("slug") or skill.get("name") or ""))
            selected_skills.append(SelectedSkill(
                name=name, path=str(Path(op.home_dir) / ".agents" / "skills" / name / "SKILL.md"),
                content=str(skill.get("content") or ""),
            ))
        packages: list[SkillContextPackage] = []
        for skill_id, skill in assigned_skills.items():
            if not skill_id:
                continue
            content = str(skill.get("content") or "")
            files = sum(len(str(file.get("content") or "").encode("utf-8")) for file in skill.get("files") or [])
            packages.append(SkillContextPackage(
                id=str(skill_id), name=str(skill.get("name") or ""), version=int(skill.get("version") or 1),
                alias="team-" + skill_slug(str(skill.get("slug") or skill.get("name") or "")),
                size_bytes=len(content.encode("utf-8")) + files,
            ))
        brief = "\n\n".join(part for part in brief_parts if part.strip())
        sources = list(payload.get("context_sources") or [])
        additional = len(brief.encode("utf-8")) - sum(int(source.get("size_bytes") or 0) for source in sources)
        if additional > 0:
            sources.append({"kind": "runtime_context", "size_bytes": additional, "delivery": "inline"})
        instruction_names = ("CLAUDE.md", ".claude/CLAUDE.md") if engine == "claude" else ("AGENTS.md",)
        for name in instruction_names:
            path = Path(cwd) / name
            try:
                info = path.lstat()
            except OSError:
                continue
            if stat.S_ISREG(info.st_mode) and path.resolve().is_relative_to(Path(cwd).resolve()):
                sources.append({"kind": "instruction_file", "name": name, "size_bytes": info.st_size,
                                "delivery": "available"})
        return TurnRequest(
            session_key=f"team-{payload['run_id']}",
            runtime_scope=runtime_scope,
            awb_session_id=node_session_id,
            cwd=cwd,
            model=self.resolve_model(op, engine, str(payload.get("model") or "")),
            prompt=prompt,
            brief=brief,
            env=env,
            mcp_servers=mcp,
            resume_id=resume_id,
            effort=str(payload.get("effort") or ""),
            extra_options=self._claude_options() if engine == "claude" else {},
            chat_id=payload.get("chat_id"),
            resume_anchor=anchor,
            selected_skills=selected_skills,
            skill_packages=packages,
            context_sources=sources,
        )

    @staticmethod
    def _claude_options() -> dict[str, Any]:
        # 打包进 cc-mgr 的 SDK 找不到本平台的 claude 原生 CLI，要显式给路径（桌面同样从 agent_capabilities 取）
        from awb_common.engine.models import _resolve_absolute

        return {"pathToClaudeCodeExecutable": _resolve_absolute("AWB_CLAUDE_BIN", "claude") or "/usr/bin/claude"}

    def resolve_model(self, op: Any, engine: str, model: str) -> str:
        """没选模型用 Server 模型目录给这个引擎的默认（按它的模型分组过滤）；选了但整份目录里都没有（下架、隐藏、
        根本不存在）直接按模型不可用失败，不交给网关——网关对不认识的模型常回 500，会被当成供应商故障。
        选了的只对整份目录、不按分组过滤：员工 AI 账号的分组和所有者选模型时看到的不是一份。目录读不出来时不拦。"""
        from awb_common.engine.models import list_models

        if model:
            try:
                ids = {str((m or {}).get("id") or "") for m in list_models(engine=engine).get("models") or []}
            except Exception:  # noqa: BLE001
                ids = set()
            if ids and model not in ids:
                raise EngineError(f"model {model} is not available for {engine}",
                                  "agent_error.model_not_found_or_unavailable")
            return model
        try:
            catalog = list_models(operator=op, engine=engine)
        except Exception:  # noqa: BLE001
            catalog = {}
        default = str(catalog.get("default") or "")
        if not default:
            models = catalog.get("models") or []
            default = str((models[0] or {}).get("id") or "") if models else ""
        if not default:
            raise EngineError(f"no model available for {engine}", "agent_error.model_not_found_or_unavailable")
        return default

    def _memory_index(self, op: Any, scope: str, runtime_scope=None) -> str:
        try:
            from awb_node.tools.memory import run_memory_cli

            result = run_memory_cli(self.settings, op, {"op": "index", "scope": scope}, runtime_scope=runtime_scope)
        except Exception:  # noqa: BLE001 - 记忆读不到不挡执行
            return ""
        if isinstance(result, dict):
            return str(result.get("index") or result.get("content") or "")
        return str(result or "")

    @staticmethod
    def operator_uid(op: Any) -> int:
        import pwd

        return pwd.getpwnam(str(op.unix_user)).pw_uid

    def record_usage(self, op: Any, node_session_id: str, payload: dict[str, Any], result: TurnResult) -> None:
        if result.session_id:
            self.store.bind_usage_session(op, node_session_id, result.session_id, engine=payload["engine"])
            self.store.sync_session_resume(op, node_session_id, payload["engine"], result.session_id)

    def changed_files(self, op: Any, cwd: str, *, base_ref: str | None) -> dict[str, Any]:
        """任务分支相对基点 merge-base 的改动文件（改名按两边各算一条）。算不出就返回空字典，不挡上报。"""
        try:
            from awb_node.team import repos

            for base in ([base_ref] if base_ref else []) + ["origin/HEAD", "origin/main", "origin/master"]:
                code, out = repos._git(self.settings, op, Path(cwd), "merge-base", base, "HEAD", check=False)  # noqa: SLF001
                if code == 0 and out.strip():
                    break
            else:
                return {}
            _, diff = repos._git(self.settings, op, Path(cwd), "diff", "--name-only", "--no-renames", "-z",  # noqa: SLF001
                                 out.strip(), "HEAD")
            files = [f for f in diff.split("\0") if f]
            if len(files) > CHANGED_FILES_LIMIT:
                return {"changed_files": files[:CHANGED_FILES_LIMIT], "changed_files_truncated": True}
            return {"changed_files": files}
        except Exception:  # noqa: BLE001
            log.exception("team changed files failed in %s", cwd)
            return {}

    def commit_leftovers(self, op: Any, cwd: str, payload: dict[str, Any], *, repo: str | None, branch: str,
                         base_ref: str | None) -> None:
        """照 Multica：数字员工没提交的改动提交到它的任务分支上，不静默丢东西；
        没产生任何改动的运行不留分支。"""
        try:
            from awb_node.team import repos

            identity = git_identity(payload)
            _, status = repos._git(self.settings, op, Path(cwd), "status", "--porcelain", check=False)  # noqa: SLF001
            if status.strip():
                repos._git(self.settings, op, Path(cwd), "add", "-A")  # noqa: SLF001
                message = f"Kwork: uncommitted changes from run {payload['run_id']}"
                if payload.get("coauthor"):
                    message += f"\n\n{payload['coauthor']}"
                repos._git(self.settings, op, Path(cwd), "commit", "-m", message, config=identity)  # noqa: SLF001
            elif repo:
                repos.drop_empty_issue_branch(self.settings, op, repo, branch, base_ref=base_ref)
        except Exception:  # noqa: BLE001 - 提交不了就保留 worktree，下一轮还能看到
            log.exception("team run %s: commit leftovers failed", payload.get("run_id"))

    def checkout_repo(self, op: Any, payload: dict[str, Any], prepared: dict[str, Any], args: dict[str, Any]
                      ) -> dict[str, Any]:
        """员工首次需要项目代码时，在本次运行的目录初始化独立检出。"""
        from awb_node.team import repos

        spec = prepared["spec"]
        ref = str(args.get("ref") or "").strip() or None
        refs = repos.checkout(
            self.settings, op, Path(prepared["cwd"]), prepared["branch"], git_url=spec["git_url"],
            ref=ref or spec.get("ref") or None, start_from=None if ref else spec.get("start_from"),
            env=filter_custom_env(payload.get("env") or {}), gitlab_hosts=payload["gitlab_hosts"],
        )
        prepared.update(refs)
        note = ("Your working directory is this private checkout. The platform keeps changes local."
                if payload.get("chat_id") else
                "Your working directory is this checkout. Commit to this branch; when the run ends the "
                "platform commits anything left over and pushes the branch.")
        return {"path": prepared["cwd"], "branch": prepared["branch"], "started_from": refs["start_ref"], "note": note}

    def push_branch(self, op: Any, payload: dict[str, Any], prepared: dict[str, Any], branch: str
                    ) -> dict[str, Any] | None:
        from awb_node.team import repos

        repo, git_url = prepared.get("repo"), prepared.get("git_url")
        if not repo or not git_url:
            return None
        auth = repos.auth_config(git_url, filter_custom_env(payload.get("env") or {}), payload["gitlab_hosts"])
        def authorized() -> bool:
            decision = self.cp.post(f"/node/v1/runs/{payload['run_id']}/delivery-permission", {})
            return isinstance(decision, dict) and decision.get("allowed") is True

        return repos.push_issue_branch(self.settings, op, repo, branch, start_ref=prepared.get("start_ref"),
                                       auth=auth, git_url=git_url, authorize=authorized)

    def push_shared(self, op: Any, payload: dict[str, Any], prepared: dict[str, Any], cwd: str) -> dict[str, Any]:
        from awb_node.team import shared_folder

        return shared_folder.push(self.settings, self.cp, op, payload, Path(cwd), prepared["shared"])

    # -- 回环工具代理（MCP → 节点 → CP） --

    def proxy_ssh(self, body: dict[str, Any]) -> dict[str, Any]:
        execution = self._execution_for_token(str(body.get("token") or ""))
        if (execution is None or execution.op is None or execution.prepared is None
                or not execution.payload["builtin_tools"]["ssh"]):
            raise CPError("SSH run is unavailable", "team_ssh_forbidden", 403)

        def active() -> bool:
            return execution._ssh_accepting.is_set() and not execution.cancelled.is_set()

        # Recheck after any previous command finishes. The private worker reads
        # requests in order, so pre-authorizing a queue would defer revocation.
        with execution._ssh_call_lock:
            if not active():
                raise CPError("SSH run is unavailable", "team_ssh_forbidden", 403)
            prepared = execution.prepared
            try:
                return self._ssh_tool(execution.op, execution.payload, Path(prepared["cwd"]), prepared.get("ssh"),
                                      body.get("name"), body.get("args"), admit=active)
            finally:
                if not active():
                    self.ssh_helper.stop_team_tools(execution.op, execution.run_id)

    def _ssh_tool(self, op: Any, payload: dict[str, Any], cwd: Path, default: dict[str, Any] | None,
                  name: Any, args: Any, *, internal_exec: dict[str, Any] | None = None,
                  admit: Callable[[], bool] | None = None) -> dict[str, Any]:
        from awb_node.tools.sshhelper import SshHelperError
        from awb_node.workspace.fs import FsError, get_ssh_host_secret, read_operator_file, ssh_dir_fd

        targets = self.cp.post(f"/node/v1/runs/{payload['run_id']}/ssh-targets",
                               {"token": payload["run_token"]})
        hosts = {}
        directories = {}
        ssh_dir = Path(op.home_dir) / ".ssh"
        fingerprints = None
        for target in targets:
            host_id = target["host_id"]
            if target.get("secret"):
                login = {k: target[k] for k in ("host", "port", "user", "auth", "secret", "fingerprint") if k in target}
                login.setdefault("port", 22)
            else:
                try:
                    login = get_ssh_host_secret(ssh_dir, id=host_id)
                    if fingerprints is None:
                        with ssh_dir_fd(ssh_dir) as fd:
                            raw = read_operator_file(fd, "known_hosts.json") if fd is not None else None
                        known = json.loads(raw or "{}")
                        fingerprints = known if isinstance(known, dict) else {}
                except (FsError, OSError, ValueError):
                    continue
                port, hostname = login["port"], login["host"]
                if fingerprint := fingerprints.get(f"{hostname}:{port}") or (port == 22 and fingerprints.get(hostname)):
                    login["fingerprint"] = fingerprint
            if login.get("secret"):
                hosts[host_id] = {**login, "id": host_id}
                directories[host_id] = target.get("dir")
        target_id = (default or {}).get("host_id") or next(iter(hosts), None)
        target = None
        if target_id in hosts:
            remote_cwd = (default or {}).get("dir") or directories[target_id]
            target = {"host": target_id}
            if isinstance(remote_cwd, str) and remote_cwd.startswith("/"):
                target["cwd"] = remote_cwd
        if admit is not None and not admit():
            raise CPError("SSH run is unavailable", "team_ssh_forbidden", 403)
        try:
            return self.ssh_helper.team_tool(op, payload["run_id"], cwd, {
                "hosts": list(hosts.values()), "target": target, "name": name,
                "args": args if isinstance(args, dict) else {}, "cwd": str(cwd), "internalExec": internal_exec,
            })
        except SshHelperError as error:
            raise CPError(str(error), error.code, 502) from error

    def generate_image(self, body: dict[str, Any]) -> dict[str, Any]:
        from awb_node import image_tool

        token = body.get("token")
        execution = self._execution_for_token(token) if isinstance(token, str) else None
        if (execution is None or execution.status != "running" or execution.cancelled.is_set()
                or execution.payload["engine"] != "claude" or not execution.node_session_id):
            raise CPError("inactive image session", "team_run_token_invalid", 403)
        self.cp.post("/node/v1/tools/list", {"token": token})
        return image_tool.generate_for_operator(self.store, execution.op, session_id=execution.node_session_id,
                                                **{k: body.get(k) for k in ("prompt", "images", "size", "quality")})

    def proxy_tool(self, body: dict[str, Any]) -> Any:
        if body.get("list"):
            return self.cp.post("/node/v1/tools/list", {"token": body.get("token"), "category": body.get("category")})
        args = body.get("args") or {}
        result = self.cp.post("/node/v1/tool", {"token": body.get("token"), "name": body.get("name"), "args": args},
                              timeout=120)
        if body.get("name") == "repo_checkout":
            # 控制面认过运行令牌了；本项目的仓库由节点在这次运行的工作目录里检出，别的仓库照控制面的说明自己 clone
            execution = self._execution_for_token(str(body.get("token") or ""))
            if execution is not None:
                from awb_node.team import repos

                try:
                    checkout = execution.checkout(args)
                except repos.RepoError as error:
                    raise CPError(checkout_error(error), error.code, 422) from error
                if checkout is not None:
                    return checkout
        return result

    def _execution_for_token(self, token: str) -> "RunExecution | None":
        if not token:
            return None
        with self._lock:
            return next((e for e in self.executions.values() if e.payload.get("run_token") == token), None)
