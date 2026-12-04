"""Per-operator SSH helper daemon: lifecycle + RPC.

The kwork_ssh bundle run with ``--serve`` holds the personal SSH connection
pool. It runs as the operator and is the only writer of ``known_hosts.json``.
Project browsing uses the same bundle over private stdio, with a separate
worker for each operator and project resource.

Lifecycle mirrors :mod:`awb_node.session.ccmgr`: the socket lives under the
operator's own ``state/`` tree (so the non-root daemon can create it), liveness
is decided by connecting to the socket rather than by a process table that a
Server restart would empty, and spawn is serialized so concurrent callers can
never start two daemons on one path.

Env is deliberately *narrower* than a cc-mgr daemon's: the helper talks to
customer machines over SSH and has no business holding model credentials, so
no ``ANTHROPIC_*`` / OAuth material is passed through.
"""

from __future__ import annotations

import logging
import os
import socket
import subprocess
import threading
import time
from concurrent.futures import Future
from math import ceil
from pathlib import Path
from select import POLLOUT, poll
from typing import Any

from awb_common import json_codec
from awb_common.config import Settings
from awb_common.fs_identity import root_only
from awb_common.isolation import Operator, ensure_os_tree, spawn_as_operator
from awb_common.logging_setup import daemon_current_log
from awb_node.session.spawn_locks import OperatorSpawnLocks

log = logging.getLogger("awb.sshhelper")

#: Bundle shipped next to cc-mgr on the execution node.
DEFAULT_BUNDLE = Path("/opt/awb/cc-mgr/kwork-ssh.cjs")
#: How long to wait for a freshly spawned daemon to bind its socket.
READY_TIMEOUT_SEC = 10.0
#: Cap on the liveness ping round trip; a bound-but-wedged daemon must not
#: hold a caller for anything close to the call budget.
PROBE_TIMEOUT_SEC = 2.0
#: Node-side budget per helper op, in seconds. Heavy work (a whole-tree
#: ``fs_tree`` / ``fs_grep``, a remote ``exec``) gets minutes; a small control
#: op gets seconds. This table is the single source of truth for call budgets.
OP_TIMEOUT_SEC: dict[str, float] = {
    "ping": 10.0,
    "release": 10.0,
    "probe": 30.0,
    "exec": 300.0,
    "fs_list": 30.0,
    "fs_stat": 30.0,
    "fs_read": 30.0,
    "fs_read_chunk": 60.0,
    "fs_write": 30.0,
    "fs_write_chunk": 60.0,
    "fs_mkdir": 30.0,
    "fs_rename": 30.0,
    "fs_delete": 300.0,
    "fs_tree": 300.0,
    "fs_grep": 300.0,
    "fs_watch_start": 30.0,
    "fs_watch_stop": 30.0,
    "fs_search_start": 30.0,
    "fs_search_cancel": 30.0,
}
#: Budget for an op the table does not name.
DEFAULT_OP_TIMEOUT_SEC = 60.0
#: Extra slack on this side of the socket so the daemon's own per-op timeout
#: fires first and this read stays a backstop.
CALL_GRACE_SEC = 5.0
#: Daemon exits after this long with no requests, so idle operators cost nothing.
IDLE_EXIT_MS = 30 * 60_000
PROJECT_FILES_TIMEOUT_SEC = 35.0

#: Env keys the helper may inherit. Everything else — DB, admin token, model
#: credentials — is dropped.
_ENV_ALLOWLIST = (
    "PATH",
    "LANG",
    "LC_ALL",
    "TZ",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
)


class SshHelperError(Exception):
    def __init__(self, message: str, code: str = "ssh_helper_failed") -> None:
        super().__init__(message)
        self.message = message
        self.code = code


class _ProjectFilesWorker:
    """One operator and one saved project resource, connected by private stdio."""

    def __init__(self, proc: subprocess.Popen, channel: socket.socket) -> None:
        self.proc = proc
        self.channel = channel
        self._state_lock = threading.Lock()
        self._write_lock = threading.Lock()
        self._pending: dict[int, Future[dict[str, Any]]] = {}
        self._next_id = 0
        self._closed = False
        self.stopping = False

    def request(self, args: dict[str, Any], deadline: float) -> dict[str, Any]:
        with self._state_lock:
            if self._closed:
                raise EOFError("project SSH helper exited")
            self._next_id += 1
            request_id = self._next_id
            future: Future[dict[str, Any]] = Future()
            self._pending[request_id] = future
        try:
            if not self._write_lock.acquire(timeout=max(0, deadline - time.monotonic())):
                return {"error": "unavailable"}
            try:
                self._send({"id": request_id, **args}, deadline)
            except TimeoutError:
                # Partial writes make the stream unusable for subsequent frames.
                self.disconnect()
                raise
            except (OSError, ValueError) as error:
                self.disconnect()
                raise EOFError("project SSH helper stopped reading") from error
            finally:
                self._write_lock.release()
            return future.result(timeout=max(0, deadline - time.monotonic()))
        except TimeoutError:
            return {"error": "unavailable"}
        finally:
            with self._state_lock:
                self._pending.pop(request_id, None)

    def _send(self, frame: dict[str, Any], deadline: float) -> None:
        data = memoryview(json_codec.dump_bytes(frame) + b"\n")
        writable = poll()
        writable.register(self.channel, POLLOUT)
        while data:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not writable.poll(ceil(remaining * 1000)):
                raise TimeoutError("project SSH helper write timed out")
            try:
                sent = self.channel.send(data, socket.MSG_DONTWAIT)
            except BlockingIOError:
                continue
            if sent == 0:
                raise BrokenPipeError("project SSH helper stopped reading")
            data = data[sent:]

    def read_replies(self) -> None:
        try:
            with self.channel.makefile("rb") as reader:
                for line in reader:
                    frame = json_codec.loads(line)
                    if (not isinstance(frame, dict) or not isinstance(frame.get("id"), int)
                            or not isinstance(frame.get("result"), dict)):
                        break
                    with self._state_lock:
                        future = self._pending.pop(frame.get("id"), None)
                        if future is not None:
                            future.set_result(frame["result"])
        except (OSError, ValueError):
            pass
        finally:
            self.disconnect()

    def disconnect(self) -> None:
        # Wake a running request, then the worker sees EOF and closes SFTP.
        with self._state_lock:
            if self._closed:
                return
            self._closed = True
            for future in self._pending.values():
                future.set_exception(EOFError("project SSH helper exited"))
            self._pending.clear()
        try:
            self.channel.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        finally:
            self.channel.close()


class SshHelperHost:
    """Owns the per-operator helper daemons for this Server process."""

    def __init__(self, settings: Settings, bundle: Path | None = None) -> None:
        self._settings = settings
        self._bundle = Path(bundle) if bundle is not None else DEFAULT_BUNDLE
        # One lock per operator: a slow spawn for tenant A must not serialize
        # tenant B's callers. Same-operator callers still share one lock, so
        # two concurrent RPCs cannot race to bind the same socket path.
        self._spawn_locks = OperatorSpawnLocks()
        self._procs: dict[str, subprocess.Popen] = {}
        self._project_workers: dict[str, dict[str, _ProjectFilesWorker]] = {}
        self._next_id = 0
        self._id_lock = threading.Lock()

    # ---------------------------------------------------------------- paths

    @property
    def bundle(self) -> Path:
        if not self._bundle.is_file():
            raise SshHelperError(
                f"kwork-ssh bundle not found: {self._bundle}", "ssh_bundle_missing"
            )
        return self._bundle

    @property
    def node_bin(self) -> str:
        return self._settings.cc_mgr_node

    def socket_path(self, op: Operator) -> Path:
        """Socket under the operator's own state tree (daemon runs as them)."""
        return Path(op.home_dir).parent / "state" / "ssh" / "helper.sock"

    def log_path(self, op: Operator) -> Path:
        """Subsystem-named log (``ssh-helper.log``) under the operator's own state tree."""
        return daemon_current_log(Path(op.home_dir).parent / "state", "ssh-helper")

    # ------------------------------------------------------------ lifecycle

    def _socket_alive(self, sock: Path) -> bool:
        """Ask the helper to answer one ping rather than merely accepting TCP.

        A hard-killed or wedged daemon can leave a socket file that still
        ``connect``s, so a bare connect is not proof of life. Send one NDJSON
        request and require a parsed ``ok`` reply within ``PROBE_TIMEOUT_SEC``.
        """
        if not sock.exists():
            return False
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
                conn.settimeout(PROBE_TIMEOUT_SEC)
                conn.connect(str(sock))
                conn.sendall(b'{"id": 0, "op": "ping", "args": {}}\n')
                buf = b""
                while b"\n" not in buf:
                    chunk = conn.recv(65536)
                    if not chunk:
                        return False
                    buf += chunk
        except (OSError, ValueError):
            return False
        try:
            reply = json_codec.loads(buf.split(b"\n", 1)[0].decode("utf-8"))
        except ValueError:
            return False
        return isinstance(reply, dict) and bool(reply.get("ok"))

    def _build_env(self, op: Operator) -> dict[str, str]:
        home = Path(op.home_dir)
        env = {key: os.environ[key] for key in _ENV_ALLOWLIST if os.environ.get(key)}
        env.setdefault("PATH", "/usr/local/bin:/usr/bin:/bin")
        env["HOME"] = str(home)
        env["USER"] = op.unix_user or ""
        env["LOGNAME"] = op.unix_user or ""
        env["TMPDIR"] = str(home / "tmp")
        return env

    def _spawn_project_files(self, op: Operator, *, stdin: Any, stdout: Any) -> subprocess.Popen:
        bundle = self.bundle
        ensure_os_tree(op, self._settings)
        return spawn_as_operator(
            self._settings,
            op,
            [self.node_bin, str(bundle), "--project-files"],
            cwd=Path(op.personal_root),
            env=self._build_env(op),
            stdin=stdin,
            stdout=stdout,
            stderr=subprocess.DEVNULL,
            include_agent_tools=False,
            extra_ro_binds=[str(bundle)],
            new_session=False,
        )

    def _forget_project_worker(self, operator_id: str, resource_id: str, worker: _ProjectFilesWorker) -> None:
        with self._spawn_locks.lock(operator_id):
            workers = self._project_workers.get(operator_id)
            if workers is not None and workers.get(resource_id) is worker:
                del workers[resource_id]
                if not workers:
                    del self._project_workers[operator_id]

    def _reap_project_worker(self, operator_id: str, resource_id: str, worker: _ProjectFilesWorker) -> None:
        worker.read_replies()
        self._forget_project_worker(operator_id, resource_id, worker)
        worker.proc.wait()

    def _project_worker(self, op: Operator, resource_id: str, *, workspace: Path | None = None) -> _ProjectFilesWorker:
        with self._spawn_locks.lock(op.id):
            workers = self._project_workers.get(op.id, {})
            existing = workers.get(resource_id)
            if existing is not None and existing.proc.poll() is None:
                return existing
            # No listening socket or operator-visible path accepts this protocol.
            channel, child = socket.socketpair()
            try:
                with child:
                    if workspace is None:
                        proc = self._spawn_project_files(op, stdin=child, stdout=child)
                    else:
                        proc = spawn_as_operator(
                            self._settings, op, [self.node_bin, str(self.bundle), "--team-tool-worker"],
                            cwd=workspace, env=self._build_env(op), stdin=child, stdout=child,
                            stderr=subprocess.DEVNULL, include_agent_tools=False, writable_root=workspace,
                            extra_ro_binds=[str(self.bundle)], new_session=False,
                        )
            except BaseException:
                channel.close()
                raise
            worker = _ProjectFilesWorker(proc, channel)
            workers[resource_id] = worker
            self._project_workers[op.id] = workers
            threading.Thread(
                target=self._reap_project_worker, args=(op.id, resource_id, worker), daemon=True,
            ).start()
            return worker

    @root_only
    def project_files(self, op: Operator, args: dict[str, Any], *, resource_id: str | None) -> dict[str, Any]:
        if resource_id is not None:
            deadline = time.monotonic() + PROJECT_FILES_TIMEOUT_SEC
            # An idle worker can exit between lookup and send. Requests are read-only.
            for _ in range(2):
                worker = self._project_worker(op, resource_id)
                try:
                    return worker.request(args, deadline)
                except EOFError:
                    self._forget_project_worker(op.id, resource_id, worker)
                    if worker.stopping or time.monotonic() >= deadline:
                        break
            return {"error": "unavailable"}

        # Form browsing can try unsaved logins. Its connection lives for one request.
        proc = self._spawn_project_files(op, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        try:
            result, _ = proc.communicate(json_codec.dump_bytes({"id": 0, **args}) + b"\n",
                                         timeout=PROJECT_FILES_TIMEOUT_SEC)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.communicate()
            return {"error": "unavailable"}
        try:
            payload = json_codec.loads(result)["result"]
        except (ValueError, KeyError, TypeError):
            return {"error": "unavailable"}
        return payload if proc.returncode == 0 and isinstance(payload, dict) else {"error": "unavailable"}

    @root_only
    def team_tool(self, op: Operator, run_id: str, cwd: Path, frame: dict[str, Any]) -> dict[str, Any]:
        worker = self._project_worker(op, f"team-run:{run_id}", workspace=cwd)
        # Tool calls may have side effects. A lost reply must not replay the command.
        try:
            result = worker.request(frame, time.monotonic() + 600)
            if not isinstance(result.get("content"), list):
                raise EOFError("Team SSH worker returned no tool result")
            return result
        except (EOFError, TimeoutError, OSError) as exc:
            self.stop_team_tools(op, run_id)
            raise SshHelperError("Team SSH worker did not reply", "ssh_helper_unavailable") from exc

    def stop_team_tools(self, op: Operator, run_id: str) -> None:
        with self._spawn_locks.lock(op.id):
            workers = self._project_workers.get(op.id)
            worker = workers.pop(f"team-run:{run_id}", None) if workers is not None else None
            if workers == {}:
                del self._project_workers[op.id]
        if worker is not None:
            worker.stopping = True
            worker.disconnect()
            if worker.proc.poll() is None:
                worker.proc.terminate()

    def _prepare_state_dir(self, op: Operator, sock: Path) -> None:
        """Create the socket dir owned by the operator, and clear a stale socket."""
        sock_dir = sock.parent
        sock_dir.mkdir(parents=True, exist_ok=True)
        if op.unix_user:
            import pwd  # noqa: PLC0415

            try:
                entry = pwd.getpwnam(op.unix_user)
                os.chown(sock_dir, entry.pw_uid, entry.pw_gid)
                sock_dir.chmod(0o700)
            except (KeyError, PermissionError, OSError):
                pass
        # A hard-killed daemon leaves the socket file behind; a clean exit
        # removes it. Only unlink once we know nothing is listening.
        try:
            if sock.exists() and not self._socket_alive(sock):
                sock.unlink()
        except OSError:
            pass

    def ensure(self, op: Operator) -> Path:
        """Idempotently start this operator's helper; return the socket path."""
        sock = self.socket_path(op)
        # One lock per operator: two concurrent RPCs for the same tenant must
        # not both decide the daemon is missing and race to bind one path, but
        # a slow spawn for this tenant must not block callers of another.
        with self._spawn_locks.lock(op.id):
            if self._socket_alive(sock):
                return sock
            # The ping failed, so anything bound at this path is stale. Clear
            # it before spawning: a hard-killed daemon leaves a socket file
            # behind that would make the new daemon fail to bind. Best-effort.
            try:
                if sock.exists():
                    sock.unlink()
            except OSError:
                pass
            return self._spawn(op, sock)

    @root_only
    def _spawn(self, op: Operator, sock: Path) -> Path:
        bundle = self.bundle
        ensure_os_tree(op, self._settings)
        self._prepare_state_dir(op, sock)

        cmd = [
            self.node_bin,
            str(bundle),
            "--serve",
            "--socket",
            str(sock),
            "--home",
            str(op.home_dir),
            "--idle-exit-ms",
            str(IDLE_EXIT_MS),
        ]
        log_file = self.log_path(op)
        log_handle = log_file.open("a", encoding="utf-8")
        if op.unix_user:
            try:
                from awb_common.ownership import chown_path_to_operator

                chown_path_to_operator(
                    log_file, uid=op.unix_uid, gid=op.unix_gid, mode=0o600
                )
            except Exception:  # noqa: BLE001
                pass
        log.info("spawning ssh helper", extra={"operator": op.id, "socket": str(sock)})

        try:
            proc = spawn_as_operator(
                self._settings,
                op,
                cmd,
                cwd=Path(op.personal_root),
                env=self._build_env(op),
                stdin=subprocess.DEVNULL,
                stdout=log_handle,
                stderr=subprocess.STDOUT,
                # Not the agent: keep Claude CLI / cc-mgr daemon off PATH, but
                # the helper still needs its own bundle and a writable socket.
                include_agent_tools=False,
                extra_ro_binds=[
                    str(bundle.parent if bundle.name == "kwork-ssh.cjs" else bundle),
                    str(bundle),
                    *([str(bundle.with_name("file-service.mjs"))] if bundle.with_name("file-service.mjs").is_file() else []),
                ],
                extra_binds=[str(sock.parent)],
            )
        except Exception as e:  # noqa: BLE001
            log_handle.close()
            raise SshHelperError(f"failed to spawn ssh helper: {e}", "ssh_helper_spawn_failed") from e

        self._procs[op.id] = proc
        deadline = time.time() + READY_TIMEOUT_SEC
        while time.time() < deadline:
            if proc.poll() is not None:
                tail = self._tail_log(op, 20)
                self._procs.pop(op.id, None)
                raise SshHelperError(
                    f"ssh helper exited early (exit={proc.returncode}); log tail:\n{tail}",
                    "ssh_helper_exited",
                )
            if self._socket_alive(sock):
                return sock
            time.sleep(0.05)
        raise SshHelperError("ssh helper did not become ready in time", "ssh_helper_timeout")

    def _tail_log(self, op: Operator, lines: int) -> str:
        try:
            content = self.log_path(op).read_text(encoding="utf-8", errors="replace")
        except OSError:
            return "(no log)"
        return "\n".join(content.splitlines()[-lines:])

    def stop(self, op: Operator) -> None:
        with self._spawn_locks.lock(op.id):
            project_workers = self._project_workers.pop(op.id, {})
        for worker in project_workers.values():
            worker.stopping = True
            worker.disconnect()
        proc = self._procs.pop(op.id, None)
        if proc is None or proc.poll() is not None:
            return
        try:
            proc.terminate()
            proc.wait(timeout=5)
        except Exception:  # noqa: BLE001
            try:
                proc.kill()
            except Exception:  # noqa: BLE001
                pass

    # ------------------------------------------------------------------ RPC

    def _alloc_id(self) -> int:
        with self._id_lock:
            self._next_id += 1
            return self._next_id

    def call(
        self,
        op: Operator,
        method: str,
        args: dict[str, Any] | None = None,
        *,
        timeout: float | None = None,
    ) -> Any:
        """Send one NDJSON request to the operator's helper and return its data.

        A fresh unix-socket connection per call is intentional: it keeps the
        client trivially thread-safe, and the cost that actually matters (the
        SSH handshake) is pooled inside the daemon, not here.

        The read timeout is the per-op budget plus ``CALL_GRACE_SEC``: the
        daemon applies its own per-op budget to the remote command, so this
        side only needs to outlast it and act as a backstop.
        """
        budget = (
            timeout
            if timeout is not None
            else OP_TIMEOUT_SEC.get(method, DEFAULT_OP_TIMEOUT_SEC)
        )
        sock_path = self.ensure(op)
        # The daemon bounds the remote process itself; this side only outlasts
        # it. The budget travels as an OPTIONAL envelope field (``timeout_ms``,
        # milliseconds) so the node stays the single source of truth for per-op
        # budgets and the helper bundle needs no copy of the table. Older
        # daemons ignore the unknown field and use their own conservative
        # defaults.
        req = {
            "id": self._alloc_id(),
            "op": method,
            "timeout_ms": int(budget * 1000),
            "args": args or {},
        }
        payload = json_codec.dump_bytes(req) + b"\n"

        started = time.monotonic()
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
                conn.settimeout(budget + CALL_GRACE_SEC)
                conn.connect(str(sock_path))
                conn.sendall(payload)
                buf = b""
                while b"\n" not in buf:
                    chunk = conn.recv(65536)
                    if not chunk:
                        raise SshHelperError(
                            "ssh helper closed the connection", "ssh_helper_closed"
                        )
                    buf += chunk
        except socket.timeout as e:
            elapsed = time.monotonic() - started
            raise SshHelperError(
                f"ssh helper {method} timed out after {elapsed:.1f}s (budget {budget:.0f}s)",
                "ssh_helper_timeout",
            ) from e
        except OSError as e:
            raise SshHelperError(f"ssh helper unreachable: {e}", "ssh_helper_unreachable") from e

        line = buf.split(b"\n", 1)[0]
        try:
            res = json_codec.loads(line.decode("utf-8"))
        except ValueError as e:
            raise SshHelperError("ssh helper returned malformed output", "ssh_helper_failed") from e

        if res.get("ok") is True:
            return res.get("data")
        code = str(res.get("code") or "ssh_helper_failed")
        message = str(res.get("message") or "ssh helper call failed")
        # Daemon codes are SCREAMING_CASE (SSH_AUTH_FAILED); RPC codes are
        # lower_snake. Normalize so callers see one convention.
        raise SshHelperError(message, code.lower() if code.isupper() else code)


async def bridge_terminal_websocket(
    helper: SshHelperHost,
    websocket: Any,
    op: Operator,
    *,
    host: str,
    cwd: str = "",
    cols: int = 80,
    rows: int = 24,
) -> None:
    """Pump one browser terminal against a remote pty on the helper.

    One helper socket per terminal, deliberately: the daemon ties a shell's
    life to the socket that opened it, so when the tab closes and this socket
    drops, the remote pty dies instead of lingering on the customer's machine.
    """
    import asyncio
    import base64

    sock_path = await asyncio.to_thread(helper.ensure, op)
    reader, writer = await asyncio.open_unix_connection(str(sock_path))

    def send(payload: dict[str, Any]) -> None:
        writer.write(json_codec.dump_bytes(payload) + b"\n")

    await websocket.accept()
    send({"id": 1, "op": "shell_open", "args": {"host": host, "cwd": cwd, "cols": cols, "rows": rows}})
    term_id: str | None = None

    async def helper_to_ws() -> None:
        nonlocal term_id
        while True:
            line = await reader.readline()
            if not line:
                return
            try:
                msg = json_codec.loads(line.decode("utf-8"))
            except ValueError:
                continue
            if msg.get("push") == "shell_data":
                await websocket.send_bytes(base64.b64decode(msg.get("dataB64") or ""))
            elif msg.get("push") == "shell_exit":
                await websocket.send_json({"type": "exit", "code": msg.get("code")})
                return
            elif msg.get("ok") is True and isinstance(msg.get("data"), dict):
                term_id = str(msg["data"].get("term_id") or "") or term_id
                # Same shape as /term so the desktop reuses one bridge.
                await websocket.send_json({"type": "ready", "pid": 0})
            elif msg.get("ok") is False:
                await websocket.send_json(
                    {"error": msg.get("message") or "ssh terminal failed", "code": msg.get("code")}
                )
                return

    async def ws_to_helper() -> None:
        next_id = 2
        while True:
            message = await websocket.receive()
            kind = message.get("type")
            if kind == "websocket.disconnect":
                return
            if kind != "websocket.receive":
                continue
            if not term_id:
                continue
            if (text := message.get("text")) is not None:
                # Control frames (resize) are JSON; anything else is keystrokes.
                try:
                    ctrl = json_codec.loads(text)
                except ValueError:
                    ctrl = None
                if isinstance(ctrl, dict) and ctrl.get("type") == "resize":
                    send({
                        "id": next_id,
                        "op": "shell_resize",
                        "args": {
                            "term_id": term_id,
                            "cols": int(ctrl.get("cols") or 80),
                            "rows": int(ctrl.get("rows") or 24),
                        },
                    })
                    next_id += 1
                    continue
                data = text.encode("utf-8")
            else:
                data = message.get("bytes") or b""
            send({
                "id": next_id,
                "op": "shell_data",
                "args": {"term_id": term_id, "data_b64": base64.b64encode(data).decode("ascii")},
            })
            next_id += 1

    tasks = [asyncio.create_task(helper_to_ws()), asyncio.create_task(ws_to_helper())]
    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for task in tasks:
            task.cancel()
        # 等两个任务真正落地，避免 "Task was destroyed but it is pending"；
        # 顺带捞一下没人取走的异常，不让它们只在 asyncio 日志里裸抛一遍。
        for result in await asyncio.gather(*tasks, return_exceptions=True):
            if isinstance(result, Exception) and not isinstance(result, asyncio.CancelledError):
                log.warning("bridge_terminal_websocket task failed: %s", result)
        # Ask the daemon to tear the pty down, then drop this socket so
        # its `close` handler also runs. writer.close() without
        # wait_closed() left the unix connection half-open and a remote
        # `sleep` kept running on the customer's machine.
        if term_id:
            try:
                send({"id": 0, "op": "shell_close", "args": {"term_id": term_id}})
                await writer.drain()
            except Exception:  # noqa: BLE001
                pass
        writer.close()
        try:
            await writer.wait_closed()
        except Exception:  # noqa: BLE001
            pass


async def bridge_ssh_fs_websocket(
    helper: SshHelperHost,
    websocket: Any,
    op: Operator,
) -> None:
    """Pump one browser file-tree connection against the operator's helper.

    The desktop sends JSON control frames over the WebSocket
    (``watch_open`` / ``watch_close`` / ``search_start`` / ``search_cancel``)
    and the helper streams back ``fs_event`` pushes (``fileTree`` / ``search``).
    One helper socket per WebSocket, so the daemon ties every watch it armed to
    this socket: closing the file browser tears the remote watchers and rg
    children down instead of leaving them on the customer's machine.
    """
    import asyncio

    sock_path = await asyncio.to_thread(helper.ensure, op)
    reader, writer = await asyncio.open_unix_connection(str(sock_path))

    def send(payload: dict[str, Any]) -> None:
        writer.write(json_codec.dump_bytes(payload) + b"\n")

    await websocket.accept()

    async def helper_to_ws() -> None:
        while True:
            line = await reader.readline()
            if not line:
                return
            try:
                msg = json_codec.loads(line.decode("utf-8"))
            except ValueError:
                continue
            if msg.get("push") == "fs_event":
                await websocket.send_json(
                    {
                        "type": "event",
                        "host": msg.get("host"),
                        "event": msg.get("event"),
                        "data": msg.get("data"),
                    }
                )
                continue
            if msg.get("ok") is True:
                # The only reply the desktop awaits is fs_search_start's; it
                # carries the searchId that subsequent `search` events are
                # tagged with, so forward it as an explicit ack.
                data = msg.get("data")
                search_id = data.get("searchId") if isinstance(data, dict) else None
                if isinstance(search_id, str) and search_id:
                    await websocket.send_json({"type": "search_ack", "searchId": search_id})
                continue
            if msg.get("ok") is False:
                await websocket.send_json(
                    {"type": "error", "code": msg.get("code"), "error": msg.get("message")}
                )

    async def ws_to_helper() -> None:
        next_id = 1
        while True:
            message = await websocket.receive()
            kind = message.get("type")
            if kind == "websocket.disconnect":
                return
            if kind != "websocket.receive":
                continue
            text = message.get("text")
            if text is None:
                continue
            try:
                ctrl = json_codec.loads(text)
            except ValueError:
                continue
            if not isinstance(ctrl, dict):
                continue
            frame = str(ctrl.get("type") or "")
            host = str(ctrl.get("host") or "")
            if frame == "watch_open":
                send(
                    {
                        "id": next_id,
                        "op": "fs_watch_start",
                        "args": {
                            "host": host,
                            "path": ctrl.get("path"),
                            "hide_meta_files": ctrl.get("hideMetaFiles"),
                        },
                    }
                )
            elif frame == "watch_close":
                send(
                    {
                        "id": next_id,
                        "op": "fs_watch_stop",
                        "args": {"host": host, "path": ctrl.get("path")},
                    }
                )
            elif frame == "search_start":
                send(
                    {
                        "id": next_id,
                        "op": "fs_search_start",
                        "args": {
                            "host": host,
                            "path": ctrl.get("path"),
                            "query": ctrl.get("query"),
                            "case_sensitive": ctrl.get("caseSensitive"),
                            "max_matches": ctrl.get("maxMatches"),
                        },
                    }
                )
            elif frame == "search_cancel":
                send(
                    {
                        "id": next_id,
                        "op": "fs_search_cancel",
                        "args": {"host": host, "search_id": ctrl.get("searchId")},
                    }
                )
            elif frame == "ping":
                send({"id": next_id, "op": "ping", "args": {}})
            else:
                continue
            next_id += 1

    tasks = [asyncio.create_task(helper_to_ws()), asyncio.create_task(ws_to_helper())]
    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for task in tasks:
            task.cancel()
        # 等两个任务真正落地，避免 "Task was destroyed but it is pending"；
        # 顺带捞一下没人取走的异常，不让它们只在 asyncio 日志里裸抛一遍。
        for result in await asyncio.gather(*tasks, return_exceptions=True):
            if isinstance(result, Exception) and not isinstance(result, asyncio.CancelledError):
                log.warning("bridge_ssh_fs_websocket task failed: %s", result)
        # Drop the socket so the daemon's `close` handler runs and stops every
        # watch / rg child this connection armed.
        writer.close()
        try:
            await writer.wait_closed()
        except Exception:  # noqa: BLE001
            pass
