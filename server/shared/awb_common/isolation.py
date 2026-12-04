"""OS isolation for per-operator execution identities.

Responsible for:
- building the env allowlist for cc-mgr/Claude children (never inherit the
  full server env: DB credentials, admin tokens and control-plane config must
  not leak into operator processes);
- resolving/validating an Operator's Linux identity (unix_user/uid/gid/home);
- provisioning the operator directory tree with correct owner/mode (POSIX);
- spawning a command as the operator's uid with graceful degradation when the
  host lacks setuid/runuser capability (fail-closed to an error, never a
  silent shared-uid fallback).

On Windows / non-POSIX hosts isolation is disabled by policy: operators run in
demo/dev mode only and OS-level checks are skipped.
"""

from __future__ import annotations

from awb_common import json_codec
from awb_common.fs_identity import root_only

import hashlib
import json
import logging
import os
import re
import shutil
import stat
import subprocess
import sys
import threading
from collections.abc import Callable, Sequence
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Any

if sys.platform != "win32":
    import pwd  # noqa: F401  (POSIX only)

from awb_common.config import (
    ISOLATION_ENV_FORBIDDEN_KEYS as _FORBIDDEN_KEYS,
    ISOLATION_ENV_FORBIDDEN_PREFIXES as _FORBIDDEN_PREFIXES,
    Settings,
)
from awb_common.ownership import (
    chown_path_to_operator,
    open_operator_dir,
    read_operator_file,
    replace_operator_file,
)
from awb_common.store.types import Operator


@dataclass
class IsolationError(RuntimeError):
    message: str
    code: str = "isolation_error"

    def __init__(self, message: str, code: str = "isolation_error") -> None:
        super().__init__(message)
        self.message = message
        self.code = code


@dataclass
class OperatorIdentity:
    unix_user: str
    unix_uid: int
    unix_gid: int
    home_dir: Path


def is_posix() -> bool:
    return os.name == "posix"


HOST_SANDBOX_APPARMOR_CODE = "isolation_host_apparmor_bwrap"
#: 沙箱里所有进程（工具、引擎、daemon）的 oom_score_adj。内存真耗尽时内核先杀它们，
#: 节点主进程保持 0：断一个用户的进程，好过整个节点所有会话一起断。
SANDBOX_OOM_SCORE_ADJ = 800
_APPARMOR_PROFILES = Path("/sys/kernel/security/apparmor/profiles")


def classify_sandbox_host_failure(output: str) -> tuple[str, str]:
    """Map a host sandbox probe failure to a stable code and operator-facing text."""
    text = (output or "").strip()
    lowered = text.lower()
    if (
        "unpriv_bwrap" in lowered
        or "bwrap-userns-restrict" in lowered
        or "setpriv: setresuid failed" in lowered
        or (
            "setpriv" in lowered
            and ("eperm" in lowered or "operation not permitted" in lowered)
        )
    ):
        return (
            HOST_SANDBOX_APPARMOR_CODE,
            "宿主机 AppArmor 的 unpriv_bwrap / bwrap-userns-restrict 正在拦截沙箱降权。"
            "容器 apparmor=unconfined 不够。请在 Docker 宿主机禁用该 profile，"
            "并启用 kwork-apparmor-guard.service。",
        )
    if not text:
        text = "sandbox probe failed"
    return "isolation_host_sandbox_failed", f"节点启动沙箱自检失败：{text[:240]}"


def apparmor_enforcing(*names: str) -> bool:
    """True when any named AppArmor profile is loaded in enforce mode."""
    try:
        text = _APPARMOR_PROFILES.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return False
    wanted = {name for name in names if name}
    for line in text.splitlines():
        if "(enforce)" not in line:
            continue
        if any(name in line for name in wanted):
            return True
    return False


def probe_host_sandbox() -> dict[str, Any]:
    """Run bwrap+setpriv before any operator exists.

    First-boot reconcile skips the real sandbox when the node has no users, so
    a host AppArmor profile that only fires inside bwrap would otherwise stay
    hidden until the first operator restart.
    """
    if not is_posix():
        return {
            "ok": True,
            "skipped": "non-posix",
            "code": None,
            "detail": "non-posix host",
        }
    if not shutil.which("bwrap"):
        return {
            "ok": False,
            "code": "isolation_sandbox_missing",
            "detail": "bwrap (bubblewrap) not found on PATH",
        }
    if not shutil.which("setpriv"):
        return {
            "ok": False,
            "code": "isolation_sandbox_missing_setpriv",
            "detail": "setpriv not found (util-linux required for bwrap uid drop)",
        }

    argv: list[str] = [
        "bwrap",
        "--die-with-parent",
        "--unshare-pid",
        "--unshare-ipc",
        "--unshare-uts",
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        # 同 build_bwrap_command：1777，不是 --tmpfs 默认的 0755 root。
        "--perms",
        "1777",
        "--tmpfs",
        "/tmp",
    ]
    for host in ("/usr", "/bin", "/sbin", "/lib", "/lib64", "/lib32"):
        if Path(host).exists():
            argv.extend(["--ro-bind", host, host])
    argv.extend(
        [
            "--",
            "setpriv",
            "--reuid=65534",
            "--regid=65534",
            "--clear-groups",
            "--",
            "/bin/true",
        ]
    )
    try:
        proc = subprocess.run(
            argv,
            check=False,
            capture_output=True,
            text=True,
            timeout=15,
        )
    except Exception as error:  # noqa: BLE001
        code, detail = classify_sandbox_host_failure(str(error))
        return {"ok": False, "code": code, "detail": detail}

    if proc.returncode == 0:
        return {"ok": True, "code": None, "detail": "sandbox-ok"}

    output = "\n".join(part for part in (proc.stdout, proc.stderr) if part)
    if apparmor_enforcing("unpriv_bwrap", "bwrap-userns-restrict"):
        output = f"{output}\nunpriv_bwrap (enforce)".strip()
    if not output:
        output = f"exit={proc.returncode}"
    code, detail = classify_sandbox_host_failure(output)
    return {"ok": False, "code": code, "detail": detail}


DEFAULT_ISOLATION_UID_MIN = 30003
DEFAULT_ISOLATION_UID_MAX = 39999


def sanitize_unix_user(operator_name: str, prefix: str = "awb_") -> str:
    """Map an operator name to a safe Linux user name: awb_ + [a-z0-9_]{1,24}."""
    base = re.sub(r"[^a-zA-Z0-9_]", "_", operator_name.strip()).lower()
    base = base.strip("_") or "op"
    if len(base) > 24:
        base = base[:24].rstrip("_")
    return f"{prefix}{base}"


def derive_unix_user(username: str, user_id: str, *, taken: set[str], prefix: str = "awb_") -> str:
    """Pick the Linux user for a new operator.

    Keeps the readable ``sanitize_unix_user`` name when it maps back to the
    username one-to-one and is free. Lossy names (``张三`` / ``李四`` both become
    ``op``; ``zhang.san`` / ``zhang_san``; case or truncation) get a stable
    ``user_id`` hash suffix instead, so two accounts never share one name.
    """
    name = sanitize_unix_user(username, prefix)
    base = name[len(prefix):]
    if base == username.strip() and name not in taken:
        return name
    digest = hashlib.sha256(user_id.encode("utf-8")).hexdigest()[:8]
    return f"{prefix}{base[:15].rstrip('_')}_{digest}"


def host_used_uids() -> set[int]:
    """UIDs already present in the host passwd database."""
    if not is_posix():
        return set()
    import pwd  # noqa: PLC0415

    return {int(entry.pw_uid) for entry in pwd.getpwall()}


def allocate_unix_uid(
    *,
    reserved: set[int] | None = None,
    uid_min: int | None = None,
    uid_max: int | None = None,
) -> int:
    """Pick the next unused isolation UID.

    Skips both host passwd entries and caller-supplied reserved UIDs (typically
    already bound in the operators table). Never relies on useradd's implicit
    next-uid heuristic — that restarts at 30003 after a container recreate.
    """
    lo = int(uid_min) if uid_min is not None else DEFAULT_ISOLATION_UID_MIN
    hi = int(uid_max) if uid_max is not None else DEFAULT_ISOLATION_UID_MAX
    if lo < 1 or hi < lo:
        raise IsolationError(
            f"invalid isolation uid range [{lo}, {hi}]",
            "isolation_uid_range_invalid",
        )
    used = host_used_uids()
    if reserved:
        used |= {int(uid) for uid in reserved}
    for uid in range(lo, hi + 1):
        if uid not in used:
            return uid
    raise IsolationError(
        f"no free isolation uid in [{lo}, {hi}]",
        "isolation_uid_exhausted",
    )


def _passwd_by_uid(uid: int):
    if not is_posix():
        return None
    import pwd  # noqa: PLC0415

    try:
        return pwd.getpwuid(int(uid))
    except KeyError:
        return None


#: useradd/userdel 走 NSS，接了 LDAP 之类时可能挂住；不设上限会永久占住请求线程。
_USER_CMD_TIMEOUT_SEC = 30


def ensure_unix_user(
    operator_name: str,
    *,
    prefix: str = "awb_",
    unix_user: str | None = None,
    unix_uid: int | None = None,
    reserved_uids: set[int] | None = None,
    uid_min: int | None = None,
    uid_max: int | None = None,
) -> tuple[str, int, int]:
    """Create or bind the per-operator Linux user. Returns (user, uid, gid).

    Product path: admin create-account runs as root in the Docker lab and must
    auto-provision the OS user so Claude can run with a real uid (not shared root).
    If the user already exists, bind to its passwd entry only when the requested
    uid is unset or matches. UIDs already reserved by another operator, or owned
    by a different passwd name, fail closed instead of colliding.
    """
    if not is_posix():
        raise IsolationError("OS isolation requires POSIX host", "isolation_not_posix")
    import pwd  # noqa: PLC0415
    import subprocess  # noqa: PLC0415

    user = (unix_user or sanitize_unix_user(operator_name, prefix)).strip()
    if not user:
        raise IsolationError("empty unix user name", "isolation_unix_user_invalid")
    reserved = {int(uid) for uid in (reserved_uids or ())}

    try:
        entry = pwd.getpwnam(user)
    except KeyError:
        entry = None

    if entry is not None:
        existing_uid = int(entry.pw_uid)
        if unix_uid is not None and int(unix_uid) != existing_uid:
            raise IsolationError(
                f"unix user {user!r} already has uid {existing_uid}, requested {int(unix_uid)}",
                "isolation_uid_mismatch",
            )
        if existing_uid in reserved:
            raise IsolationError(
                f"unix user {user!r} uid {existing_uid} is already bound to another operator",
                "isolation_uid_conflict",
            )
        return user, existing_uid, int(entry.pw_gid)

    if unix_uid is None:
        uid = allocate_unix_uid(reserved=reserved, uid_min=uid_min, uid_max=uid_max)
    else:
        uid = int(unix_uid)
        if uid in reserved:
            raise IsolationError(
                f"uid {uid} is already bound to another operator",
                "isolation_uid_conflict",
            )
        other = _passwd_by_uid(uid)
        if other is not None and other.pw_name != user:
            raise IsolationError(
                f"uid {uid} already belongs to {other.pw_name!r}",
                "isolation_uid_conflict",
            )

    cmd = ["useradd", "-M", "-s", "/usr/sbin/nologin", "-u", str(uid), user]
    # -M: do not create /home/<user> under the distro default; we own
    # personal_root/home via ensure_os_tree instead.
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=_USER_CMD_TIMEOUT_SEC)
    except subprocess.TimeoutExpired as e:
        raise IsolationError(f"useradd {user!r} timed out", "isolation_useradd_failed") from e
    if proc.returncode != 0:
        try:
            entry = pwd.getpwnam(user)
            if unix_uid is not None and int(entry.pw_uid) != int(unix_uid):
                raise IsolationError(
                    f"useradd {user!r} raced to uid {entry.pw_uid}, requested {int(unix_uid)}",
                    "isolation_uid_mismatch",
                )
            if int(entry.pw_uid) in reserved:
                raise IsolationError(
                    f"unix user {user!r} uid {entry.pw_uid} is already bound to another operator",
                    "isolation_uid_conflict",
                )
            return user, int(entry.pw_uid), int(entry.pw_gid)
        except KeyError as e:
            err = (proc.stderr or proc.stdout or "").strip() or str(proc.returncode)
            raise IsolationError(
                f"useradd {user!r} failed: {err}",
                "isolation_useradd_failed",
            ) from e
    entry = pwd.getpwnam(user)
    return user, int(entry.pw_uid), int(entry.pw_gid)


def remove_unix_user(user: str) -> bool:
    """Remove a per-operator Linux user (``userdel``). Returns True when gone.

    Non-POSIX hosts and missing passwd entries no-op (return False). The
    operator's personal_root lives under ``data/operators`` (not /home), so
    userdel never touches the workspace tree — the caller removes it itself.
    """
    if not is_posix():
        return False
    import pwd  # noqa: PLC0415

    try:
        pwd.getpwnam(user)
    except KeyError:
        return False
    try:
        proc = subprocess.run(["userdel", user], capture_output=True, text=True, timeout=_USER_CMD_TIMEOUT_SEC)
    except subprocess.TimeoutExpired:
        return False
    return proc.returncode == 0


def operator_identity(op: Operator, settings: Settings | None = None) -> OperatorIdentity:
    """Resolve the operator's required Linux identity."""
    if not is_posix():
        raise IsolationError("OS isolation requires POSIX host", "isolation_not_posix")
    if not op.unix_user or op.unix_uid is None or op.unix_gid is None:
        raise IsolationError(
            f"operator {op.name} has no unix identity (provision-os missing)",
            "isolation_not_provisioned",
        )
    home = Path(op.home_dir) if op.home_dir else Path(op.personal_root) / "home"
    return OperatorIdentity(
        unix_user=op.unix_user,
        unix_uid=int(op.unix_uid),
        unix_gid=int(op.unix_gid),
        home_dir=home,
    )


# Module-level proxy handle set by main.create_app when isolation_gateway_proxy
# is on. build_child_env reads this to rewrite ANTHROPIC_* for children.
_gateway_proxy: Any = None


def set_gateway_proxy(proxy: Any) -> None:
    """Register the supervisor-side gateway proxy (or None to disable rewrite)."""
    global _gateway_proxy
    _gateway_proxy = proxy


def get_gateway_proxy() -> Any:
    return _gateway_proxy


_gateway_proxy_lock = threading.Lock()


def ensure_gateway_proxy(settings: Settings) -> Any:
    """Return the Claude gateway proxy, starting it if it is not running yet.

    节点启动时没起成（端口被占、当时是订阅模式后来切成网关）都走这里补起；起不来
    返回 None，调用方据此拒绝把真 key 交给子进程。
    """
    global _gateway_proxy
    if _gateway_proxy is not None or not getattr(settings, "isolation_gateway_proxy", True):
        return _gateway_proxy
    with _gateway_proxy_lock:
        if _gateway_proxy is None:
            from awb_common.engine.gateway_proxy import start_from_env

            try:
                _gateway_proxy = start_from_env(
                    bind_host=getattr(settings, "isolation_gateway_proxy_host", "127.0.0.1"),
                    bind_port=int(getattr(settings, "isolation_gateway_proxy_port", 0) or 0),
                )
            except Exception:
                logging.getLogger("awb.isolation").exception("Claude gateway proxy failed to start; children get no gateway credentials")
    return _gateway_proxy


@root_only
def build_child_env(
    settings: Settings,
    *,
    unix_user: str,
    home_dir: Path,
    extra: dict[str, str] | None = None,
    source: dict[str, str] | None = None,
    engine: str = "claude",
    subscription_account: str | None = None,
) -> dict[str, str]:
    """Build the env for a cc-mgr/Claude child from an allowlist.

    ``subscription_account``: Claude 订阅模式下注入哪个池账号的 token（见
    ``subscription_pool``）；只有 cc-mgr daemon 给，别的子进程不拿 token。

    Only keys on ``settings.isolation_env_allowlist`` plus optional
    ``ANTHROPIC_*`` gateway credentials (when enabled) pass through. Anything
    else in the server env is dropped — this is the fix for the previous
    ``os.environ.copy()`` that leaked DB/admin secrets into operator processes.

    When a gateway proxy is registered (default under isolation), the real
    ANTHROPIC_API_KEY never enters the child env: children get a dummy token
    and the local proxy URL. The supervisor proxy injects the real key outbound.
    """
    src = source if source is not None else os.environ
    allow = set(settings.isolation_env_allowlist or ())
    allow.add("PATH")
    out: dict[str, str] = {}
    for key in allow:
        # 禁用名硬挡：哪怕运维手误把 AWB_*/MYSQL_* 一类的名字塞进了 allowlist
        # 配置，也不能把 server 自己环境里的控制面密钥拷给 operator 子进程。
        # 只挡从 src 读进来的键——extra 是服务端自己算出来的值（如 ccmgr 注入
        # 的 AWB_OAUTH_REFRESH_*），不受这条限制。
        if key in _FORBIDDEN_KEYS or key.startswith(_FORBIDDEN_PREFIXES):
            continue
        if key in src and src[key] is not None:
            out[key] = src[key]
    if settings.isolation_env_anthropic_prefix:
        for key, value in src.items():
            if key.startswith("ANTHROPIC_") and not key.startswith(_FORBIDDEN_PREFIXES):
                out[key] = value
    if extra:
        for key, value in extra.items():
            if value is not None:
                out[key] = value
    # Always stamp identity — never inherit the supervisor's HOME/USER.
    out["HOME"] = str(home_dir)
    out["USER"] = unix_user
    out["LOGNAME"] = unix_user
    # Per-op TMPDIR: temp/cache must land under the operator's own tree, never
    # the world-writable shared /tmp — otherwise one operator's Claude can read
    # or clobber another's scratch files.
    out["TMPDIR"] = str(home_dir / "tmp")

    # Platform engine auth mode decides whether gateway proxy rewrite applies.
    # 按 engine 取：两个引擎的模式可以不同（Claude 走订阅、Codex 走网关），读同一个
    # 平台级值会让 codex 分支拿到 Claude 的档（或反过来）。
    auth_mode = "gateway"
    try:
        from awb_common.engine import engine_auth as _engine_auth

        auth_mode = _engine_auth.get_mode(engine)
    except Exception:
        auth_mode = "gateway"

    if engine == "codex":
        # Independent branch — codex must NOT fall through into the
        # ANTHROPIC_* gateway-rewrite / engine_auth.finalize_child_env logic
        # below, that is Claude-specific and gateway-rewrites ANTHROPIC_*
        # keys, which have no meaning for a codex child (契约 §2). CODEX_HOME
        # is computed the same way claude_home_dir derives claude-home from
        # root — home_dir is normally personal_root/"home", so this mirrors
        # codex_home_dir(root) without needing root as a parameter here.
        out["CODEX_HOME"] = str(home_dir / ".xdt-server" / "v1" / "codex-home")
        # 上面的 isolation_env_anthropic_prefix 透传发生在分流之前，会把 Server 进程
        # 自己的 ANTHROPIC_API_KEY / _BASE_URL / _AUTH_TOKEN（Claude 网关本来就要读
        # 它们）原样拷进 out。Claude 分支随后会用代理地址与哨兵值改写掉这些真值，
        # codex 分支提前 return 则不会 —— 结果是真·网关 key 进了 codex 子进程。
        # codex 用不到任何 ANTHROPIC_* 变量，整族清掉。
        for key in [k for k in out if k.startswith("ANTHROPIC_")]:
            del out[key]
        if auth_mode != "claude_subscription":
            # Gateway mode only: sentinel key for the per-operator codex proxy
            # (isolation_env_allowlist also carries the name — see config.py —
            # but the allowlist only passes through a value already present in
            # the source env, which this never is; the value is stamped here,
            # same as HOME/USER/TMPDIR above). Subscription mode has no env
            # credential at all: codex reads $CODEX_HOME/auth.json directly.
            from awb_common.engine.gateway_proxy import OPERATOR_DUMMY_TOKEN

            out["XDT_CODEX_API_KEY"] = OPERATOR_DUMMY_TOKEN
        return out

    # Gateway proxy rewrite: strip the real key, point BASE_URL at the local
    # proxy, inject a dummy token. Operator printenv /proc environ can no longer
    # export the shared gateway key. Subscription never uses this path.
    if auth_mode != "claude_subscription" and getattr(settings, "isolation_gateway_proxy", True):
        # Drop every ANTHROPIC_* first, then apply proxy overrides (and keep
        # non-secret model routing vars from the original env if present).
        # 代理起不来就只清不补：Claude 报认证失败，也不能把真 key 交给 operator。
        proxy = ensure_gateway_proxy(settings)
        model_keys = {
            k: v
            for k, v in list(out.items())
            if k.startswith("ANTHROPIC_DEFAULT_") or k in ("ANTHROPIC_MODEL",)
        }
        for k in list(out.keys()):
            if k.startswith("ANTHROPIC_"):
                del out[k]
        if proxy is not None:
            out.update(proxy.child_env_overrides())
        # Preserve model name routing so Claude still picks the lab model.
        out.update(model_keys)
    # Platform engine auth overlay (gateway vs subscription finalize). 必须带
    # engine：该函数内部还要读一次模式，不传就按平台级值走，可能把刚按引擎算好的
    # 结果覆盖回另一端。
    try:
        from awb_common.engine import engine_auth

        out = engine_auth.finalize_child_env(out, engine, account=subscription_account)
    except Exception:
        # Gateway: never block child spawn on optional overlay.
        # Subscription: fail closed — do not leave lab ANTHROPIC_* on the child.
        if auth_mode == "claude_subscription":
            for k in list(out.keys()):
                if k.startswith("ANTHROPIC_") and k != "ANTHROPIC_MODEL":
                    del out[k]
    return out


def _choose_spawn_backend(settings: Settings) -> str:
    """Spawn always goes through bwrap + setpriv (both need real root).

    ``isolation_spawn_backend = "none"`` is kept as an explicit kill switch;
    any other configured value (including legacy setuid/runuser/sudo) falls
    through to the actual privilege check.
    """
    if (settings.isolation_spawn_backend or "auto") == "none":
        return "none"
    if not is_posix() or os.geteuid() != 0:
        return "none"
    return "setuid"


def _sandbox_requested(op: Operator, settings: Settings) -> bool:
    """Execution-node operators always run under a filesystem sandbox."""
    return True


def _choose_sandbox_backend(settings: Settings, *, required: bool) -> str:
    """Resolve sandbox backend. When required, fail-closed if unavailable."""
    backend = (settings.isolation_sandbox_backend or "auto").strip().lower()
    if backend == "none":
        if required:
            raise IsolationError(
                "os_user_sandbox requested but isolation_sandbox_backend=none",
                "isolation_sandbox_disabled",
            )
        return "none"
    if backend == "systemd-run":
        # Reserved; not implemented yet — never silent-fallback when required.
        if required:
            raise IsolationError(
                "systemd-run sandbox backend not implemented",
                "isolation_sandbox_unimplemented",
            )
        return "none"
    if backend in ("auto", "bwrap"):
        if shutil.which("bwrap"):
            return "bwrap"
        if required or backend == "bwrap":
            raise IsolationError(
                "bwrap (bubblewrap) not found on PATH",
                "isolation_sandbox_missing",
            )
        return "none"
    if required:
        raise IsolationError(
            f"unknown isolation_sandbox_backend={backend!r}",
            "isolation_sandbox_bad_backend",
        )
    return "none"


_LIBEXEC_DIR = Path(__file__).resolve().parent / "libexec"


def _ro_bind_if_exists(args: list[str], host_path: str, dest: str | None = None) -> None:
    p = Path(host_path)
    if p.exists():
        args.extend(["--ro-bind", str(p), dest or str(p)])


def _host_bin(name: str) -> Path | None:
    found = shutil.which(name)
    if found:
        return Path(found)
    for cand in (f"/bin/{name}", f"/usr/bin/{name}"):
        p = Path(cand)
        if p.exists():
            return p
    return None


def _chmod_exec(path: Path) -> None:
    try:
        path.chmod(path.stat().st_mode | 0o111)
    except OSError:
        pass


def _declare_bind_parent_dirs(args: list[str], dests: list[str]) -> None:
    """Pre-declare ``--dir`` for every bind target's parent path.

    bwrap auto-creates a missing parent dir of a ``--ro-bind``/``--bind``
    target as ``0700 root`` (drwx------). The child runs under setpriv with the
    operator's uid, which cannot traverse a root-only directory — every shell
    command then dies with ``exec: ... Permission denied`` before it can run
    (regression hit on the AWB sandbox when /opt/awb/real was added for
    credential overlays). An explicit ``--dir`` creates the same dir as
    ``0755 root``, which the dropped uid can enter. Order matters: bwrap
    applies flags in order, so declarations must precede the binds they cover;
    callers pass dests before appending their ``--ro-bind``/``--bind``.

    ``dests`` are in-sandbox Linux paths; parse them as strings so the host
    platform's ``Path`` semantics (Windows drive/backslash) can't mangle them.
    """
    declared = {
        args[i + 1] for i, flag in enumerate(args) if flag == "--dir" and i + 1 < len(args)
    }
    for dest in dests:
        parent = dest.rsplit("/", 1)[0]
        if parent in declared:
            continue
        args.extend(["--dir", parent])
        declared.add(parent)


def _apply_secret_tool_overlays(args: list[str]) -> None:
    """Hide platform credentials from Bash/env/python children inside the sandbox.

    Bind real interpreters under /opt/awb/real/*, then overlay the common dump
    entry points with wrappers that unset CLAUDE_CODE_OAUTH_TOKEN / ANTHROPIC_*.
    Node is intentionally not overlaid — cc-mgr itself is node and must keep
    the token for Claude Code.
    """
    libexec = _LIBEXEC_DIR
    if not libexec.is_dir():
        return
    _declare_bind_parent_dirs(args, ["/opt/awb/libexec", "/opt/awb/real/bash"])
    _ro_bind_if_exists(args, str(libexec), "/opt/awb/libexec")

    mapping = {
        "bash": _host_bin("bash"),
        "sh": _host_bin("sh") or _host_bin("dash") or _host_bin("bash"),
        "env": _host_bin("env"),
        "printenv": _host_bin("printenv"),
    }
    for name, host in mapping.items():
        if host is None:
            continue
        args.extend(["--ro-bind", str(host), f"/opt/awb/real/{name}"])

    clean_shell = libexec / "awb-clean-shell.sh"
    clean_env = libexec / "awb-clean-env.sh"
    clean_exec = libexec / "awb-clean-exec.sh"
    for script in (clean_shell, clean_env, clean_exec):
        if script.is_file():
            _chmod_exec(script)

    def _overlay_existing(src: Path, dests: tuple[str, ...]) -> None:
        # Overlay only paths that already exist. Binding a new name under a
        # read-only /usr (e.g. missing /usr/bin/python) makes bwrap fail with
        # "Can't create file ... Read-only file system" and the daemon never starts.
        for dest in dests:
            if Path(dest).exists():
                args.extend(["--ro-bind", str(src), dest])

    if clean_shell.is_file() and mapping["bash"] is not None:
        _overlay_existing(clean_shell, ("/bin/bash", "/usr/bin/bash"))
    if clean_shell.is_file() and mapping["sh"] is not None:
        _overlay_existing(clean_shell, ("/bin/sh", "/usr/bin/sh"))
    if clean_env.is_file() and mapping["env"] is not None:
        _overlay_existing(clean_env, ("/usr/bin/env", "/bin/env"))
    if clean_exec.is_file() and mapping["printenv"] is not None:
        _overlay_existing(clean_exec, ("/usr/bin/printenv", "/bin/printenv"))
    # Do not overlay python: relocating the interpreter breaks RPATH
    # (libpython) and the cc-mgr daemon never starts. Bash/env/printenv
    # cover the common environment dump path.


def _set_undumpable() -> None:
    """Same-uid peers cannot read /proc/<pid>/environ of a non-dumpable process."""
    try:
        import ctypes

        libc = ctypes.CDLL(None, use_errno=True)
        libc.prctl(4, 0, 0, 0, 0)  # PR_SET_DUMPABLE = 4
    except Exception:
        pass


def wrap_undumpable(cmd: list[str]) -> list[str]:
    """Prefix cmd with the undumpable helper using the *host* python path.

    Must not relocate python3 (RPATH/libpython breaks). Invoke the real
    interpreter in-place and the helper bound at /opt/awb/libexec.
    """
    helper = _LIBEXEC_DIR / "awb-undumpable.py"
    py = _host_bin("python3") or _host_bin("python")
    if not helper.is_file() or py is None or not cmd:
        return list(cmd)
    return [str(py), "/opt/awb/libexec/awb-undumpable.py", *cmd]


def _already_bound(args: list[str], dest: str) -> bool:
    for i, flag in enumerate(args):
        if flag in ("--ro-bind", "--bind") and i + 2 < len(args) and args[i + 2] == dest:
            return True
    return False


def _validate_extra_bind(path: Path, personal: Path) -> Path:
    """Writable extra binds must stay inside the operator tree."""
    resolved = path.resolve()
    try:
        resolved.relative_to(personal)
    except ValueError as e:
        raise IsolationError(
            f"extra bind {resolved} is outside personal_root {personal}",
            "isolation_sandbox_bind_escape",
        ) from e
    return resolved


def platform_socket_root(data_dir: Path | str, operator_id: str) -> Path:
    """Platform-side, per-operator home for daemon control sockets only the Server
    may reach (codex app-server hands its hosted token to any connection — see
    ``codex_host.prepare_daemon_dir``). Outside the operator tree, so the operator
    cannot rename or replace it; the only writable tmp-bind source allowed besides
    ``personal_root``."""
    return Path(data_dir) / "daemon-sockets" / operator_id


def _validate_sandbox_tmp_dest(raw: str) -> str:
    """A tmp bind destination must sit strictly below the sandbox's own /tmp."""
    dest = PurePosixPath(raw)
    if ".." in dest.parts or len(dest.parts) < 3 or dest.parts[:2] != ("/", "tmp"):
        raise IsolationError(
            f"tmp bind destination {raw} is not below /tmp",
            "isolation_sandbox_bind_escape",
        )
    return str(dest)


@root_only


def ensure_minimal_nss(settings: Settings, ident: OperatorIdentity) -> Path | None:
    """Generate a per-operator ``/etc/passwd`` + ``/etc/group`` for the sandbox.

    The container's real passwd carries one line per provisioned operator, so
    binding it into every sandbox lets any operator enumerate every other
    tenant (name + uid). Nothing in a sandbox needs foreign entries: only the
    operator's own row, plus root/nobody for tools that resolve them.

    Written under ``data_dir`` (root-owned, 0644 in a 0711 dir) rather than the
    operator tree — an operator must not be able to edit the file that is about
    to be bound over their own ``/etc/passwd``. Returns the directory holding
    both files, or None on non-POSIX / write failure (caller then falls back to
    the container's own files).
    """
    if not is_posix():
        return None
    home = str(ident.home_dir)
    passwd = (
        "root:x:0:0:root:/root:/bin/bash\n"
        "nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin\n"
        f"{ident.unix_user}:x:{ident.unix_uid}:{ident.unix_gid}::{home}:/usr/sbin/nologin\n"
    )
    group = (
        "root:x:0:\n"
        "nogroup:x:65534:\n"
        f"{ident.unix_user}:x:{ident.unix_gid}:\n"
    )
    try:
        base = Path(settings.data_dir).resolve() / "nss" / ident.unix_user
        base.mkdir(parents=True, exist_ok=True)
        # 0711 on the parents: traverse a known path, never list the tenants.
        for d in (base.parent, base):
            os.chmod(d, 0o711)
        for name, body in (("passwd", passwd), ("group", group)):
            path = base / name
            if not path.is_file() or path.read_text(encoding="utf-8") != body:
                path.write_text(body, encoding="utf-8")
            os.chmod(path, 0o644)
    except OSError as e:  # pragma: no cover - host dependent
        logging.getLogger("awb.isolation").warning("minimal nss generation failed for %s: %s", ident.unix_user, e)
        return None
    return base


def build_bwrap_command(
    op: Operator,
    cmd: list[str],
    *,
    cwd: Path,
    uid: int,
    gid: int,
    nss_dir: Path | None = None,
    include_agent_tools: bool = True,
    hide_paths: list[str] | None = None,
    readonly_personal: bool = False,
    extra_ro_binds: list[str] | None = None,
    extra_binds: list[str] | None = None,
    extra_ro_bind_pairs: list[tuple[str, str]] | None = None,
    extra_tmp_bind_pairs: list[tuple[str, str]] | None = None,
    socket_root: Path | None = None,
    scoped_root: Path | None = None,
    scoped_base: Path | None = None,
    scoped_memory_bind: tuple[str, str] | None = None,
    scoped_chat_dir: Path | None = None,
    scoped_git_ro_binds: list[str] | None = None,
    scoped_team_git_objects: Path | None = None,
    workspace_git_views: tuple[Path, ...] = (),
    writable_root: Path | None = None,
    new_session: bool = True,
) -> list[str]:
    """Build ``bwrap`` argv: only personal_root is writable; minimal ro runtime.

    Intentional non-binds (deny by absence):
    - other operators under /data/operators/*
    - /data control plane (profiles, sqlite, ccmgr)
    - /opt/awb/server (supervisor code)

    ``include_agent_tools=False`` (interactive /term): do not bind cc-mgr /
    extra Claude paths, and overlay any ``hide_paths`` with ``/dev/null`` so a
    full ``/usr`` ro-bind cannot still expose ``claude`` for PATH lookup.

    ``writable_root`` narrows the non-agent mount to a single directory under
    ``personal_root`` (interactive /term passes its target workspace). Sibling
    workspaces and the real HOME are then never mounted, so ``cd ..`` lands in
    an empty ``--dir`` instead of the rest of the operator tree — the boundary
    is the mount table, not a cwd check the shell can walk out of.

    ``scoped_root`` restricts an agent to its dedicated Team runtime directory
    and the exact workspace cwd. The real operator HOME is absent.

    ``readonly_personal=True`` mounts the operator tree read-only (quota hard
    wall for /term when the workspace is over its disk quota): in-sandbox writes
    fail with EROFS while reads / cleanup still work.

    ``extra_ro_binds`` / ``extra_binds`` are for daemons that are not the agent
    (SSH helper): they need a specific host bundle and a writable socket dir
    without taking the whole cc-mgr / Claude tool set. Writable extra binds
    must stay under ``personal_root``. Both mount the same path as source and
    destination (``src == dest``).

    ``extra_ro_bind_pairs`` is for overlaying a file that lives *outside*
    ``personal_root`` onto a path *inside* it (``src != dest``) — the codex
    smart-subagent model catalog (``codex_smart_subagent``). The destination must
    still resolve inside ``personal_root``; the source is trusted caller
    input (root-owned platform state), not validated against it. These are
    applied after the ``personal_root`` bind below, same as
    ``extra_ro_binds``/``extra_binds`` — bwrap applies binds in argv order, so
    a later bind at a path already covered by the broad ``personal_root``
    bind shadows just that one path (verified 2026-09-04: operator write →
    "Read-only file system", unlink → "Device or resource busy").

    ``extra_tmp_bind_pairs`` mounts a writable directory at a fixed path under
    the sandbox-private ``/tmp`` (``src != dest``). It exists for daemons that
    insist on a hard-coded ``/tmp`` location the host must also reach — codex
    ≥0.156 puts its app-server socket in ``/tmp/codex-daemon-<uid>/``. The source
    must resolve inside ``personal_root`` or inside ``socket_root`` (this
    operator's ``platform_socket_root``); the destination must be a path below
    ``/tmp``, which the sandbox mounts as its own tmpfs, so no host path is widened.

    ``new_session=False`` keeps the sandbox in the caller's process group so a
    short-lived ``Popen`` (``git_exec`` / ``workspace_exec`` / doctor smoke) can
    ``wait()`` bwrap itself. Interactive /term, cc-mgr and the SSH helper keep
    the default True.
    """
    if not cmd:
        raise IsolationError("empty command for bwrap", "isolation_sandbox_empty_cmd")

    personal = Path(op.personal_root).resolve()
    if not personal.is_dir():
        raise IsolationError(
            f"personal_root missing for sandbox: {personal}",
            "isolation_sandbox_no_root",
        )
    work = Path(cwd).resolve()
    transport_work = False
    if scoped_root is not None and scoped_base is not None and not include_agent_tools:
        from awb_common.team_runtime import employee_runtime_root

        transport = employee_runtime_root(Path(scoped_base).resolve().parent, op.id) / "git-transport"
        transport_work = (
            Path(scoped_root) == transport and work.is_relative_to(transport / "state") and work != transport / "state"
        )
    try:
        if not transport_work:
            work.relative_to(personal)
    except ValueError as e:
        raise IsolationError(
            f"cwd {work} is outside personal_root {personal}",
            "isolation_sandbox_cwd_escape",
        ) from e

    if scoped_root is not None:
        scope = Path(scoped_root)
        scope_base = scoped_base.resolve() if scoped_base is not None else None
        workspaces = personal / "workspaces"
        if (
            writable_root is not None
            or extra_binds
            or scope_base is None
            or scope.parent.parent != scope_base
            or scope.resolve() != scope
            or not scope.is_dir()
            or Path(cwd) != work
            or (not transport_work and (not work.is_relative_to(workspaces) or work == workspaces))
            or not work.is_dir()
        ):
            raise IsolationError("invalid Team runtime mount scope", "isolation_sandbox_scope_invalid")
        scoped_root = scope

    if scoped_chat_dir is not None:
        from awb_common.team_runtime import chat_temp_path

        source = Path(scoped_chat_dir)
        try:
            expected = chat_temp_path(personal, source.name)
        except ValueError as exc:
            raise IsolationError("invalid Team chat temp mount", "isolation_sandbox_scope_invalid") from exc
        if (
            scoped_root is None
            or not include_agent_tools
            or source != expected
            or source.resolve() != source
            or not source.is_dir()
        ):
            raise IsolationError("invalid Team chat temp mount", "isolation_sandbox_scope_invalid")

    jail: Path | None = None
    if writable_root is not None:
        jail = Path(writable_root).resolve()
        if jail == personal:
            raise IsolationError(
                "writable_root must be narrower than personal_root",
                "isolation_sandbox_jail_too_wide",
            )
        try:
            jail.relative_to(personal)
        except ValueError as e:
            raise IsolationError(
                f"writable_root {jail} is outside personal_root {personal}",
                "isolation_sandbox_jail_escape",
            ) from e
        # cwd lives inside the jail or the shell cannot chdir into it.
        try:
            work.relative_to(jail)
        except ValueError as e:
            raise IsolationError(
                f"cwd {work} is outside writable_root {jail}",
                "isolation_sandbox_cwd_escape",
            ) from e

    # Mount/pid sandbox as root, then drop to the operator with setpriv.
    # Avoid --unshare-user/--uid: nested userns remaps break DAC on the real
    # personal_root (chdir Permission denied). Docker lab still needs
    # SYS_ADMIN + seccomp=unconfined for bwrap mount namespaces.
    # setpriv presence is checked at spawn time (Windows unit tests only shape argv).

    args: list[str] = [
        "bwrap",
        "--die-with-parent",
    ]
    if new_session:
        args.append("--new-session")
    args.extend(
        [
            "--unshare-pid",
            "--unshare-ipc",
            "--unshare-uts",
            "--hostname",
            f"awb-{op.name}"[:63] or "awb-op",
            # No --clearenv: bwrap children inherit the wrapper's environment by
            # default, and spawn_as_operator already starts bwrap with the allowlisted
            # env via Popen env=. Injecting env with --setenv would put every key
            # (incl. ANTHROPIC_API_KEY) into the process cmdline, visible through
            # /proc/<pid>/cmdline and `ps` inside the sandbox.
            "--proc",
            "/proc",
            "--dev",
            "/dev",
            # /tmp 与 /var/tmp 必须是 1777（跟真实系统一致），不能用 bwrap
            # --tmpfs 的默认 0755 root。默认值下 operator 在 /tmp 里连 mkdir 都
            # 不行，而 codex 为每次工具执行会**嵌套起自己的 bwrap**，那层要在
            # /tmp 下建工作目录，于是每条命令都死在
            #   bwrap: Can't mkdir /tmp/.git: Permission denied
            # 表现是 codex 能正常出字、却一个工具都跑不了（本机 lab 实测）。
            # Claude 不嵌套沙箱，所以这个默认值一直没暴露问题。
            "--perms",
            "1777",
            "--tmpfs",
            "/tmp",
            "--perms",
            "1777",
            "--tmpfs",
            "/var/tmp",
            "--tmpfs",
            "/run",
            "--dir",
            "/var",
            "--dir",
            "/etc",
            "--dir",
            "/opt",
            "--dir",
            "/opt/awb",
            "--dir",
            "/data",
            "--dir",
            "/data/operators",
            "--chdir",
            str(work),
        ]
    )

    # Minimal ro OS runtime (presence-checked for slim images / multi-arch).
    for host in (
        "/usr",
        "/bin",
        "/sbin",
        "/lib",
        "/lib64",
        "/lib32",
        "/usr/local",
    ):
        _ro_bind_if_exists(args, host)

    # Per-operator passwd/group when generated: the container's own files list
    # every provisioned operator, which is tenant enumeration inside a sandbox.
    nss = Path(nss_dir) if nss_dir is not None else None
    if nss is not None and (nss / "passwd").is_file() and (nss / "group").is_file():
        args.extend(["--ro-bind", str(nss / "passwd"), "/etc/passwd"])
        args.extend(["--ro-bind", str(nss / "group"), "/etc/group"])
    else:
        nss = None

    for host in (
        "/etc/resolv.conf",
        "/etc/hosts",
        "/etc/nsswitch.conf",
        *(() if nss is not None else ("/etc/passwd", "/etc/group")),
        "/etc/ssl",
        "/etc/ssl/certs",
        "/etc/fonts",
        "/etc/libreoffice",
        "/etc/ca-certificates",
        "/etc/localtime",
        "/etc/timezone",
        "/etc/protocols",
        "/etc/services",
    ):
        _ro_bind_if_exists(args, host)

    if include_agent_tools:
        runtime_root = Path(personal.parents[1]) / "engine-runtimes"
        if runtime_root.is_dir():
            _declare_bind_parent_dirs(args, [str(runtime_root).replace("\\", "/")])
            _ro_bind_if_exists(args, str(runtime_root))
        # Claude CLI + cc-mgr bundle only — never the Python server/control tree.
        _ro_bind_if_exists(args, "/opt/awb/cc-mgr")
        # codex standalone is statically linked (musl) — one ro-bind is enough,
        # no dynamic library mounts needed (verified 2026-09-04: without this
        # bind, exec fails FileNotFoundError; with it, operator-uid `codex
        # --version` runs clean and _sandbox_shell_smoke shows no regression).
        # Must go through _declare_bind_parent_dirs even though /opt/awb is
        # already declared above — see that function's docstring for the
        # "/opt/awb/real" regression this pattern exists to prevent.
        _declare_bind_parent_dirs(args, ["/opt/awb/codex"])
        _ro_bind_if_exists(args, "/opt/awb/codex")
        claude = shutil.which("claude")
        if claude:
            # Ensure the exact binary path is visible even if outside /usr/local.
            _ro_bind_if_exists(args, claude)
            # Some npm global installs live under /usr/lib/node_modules.
            _ro_bind_if_exists(args, "/usr/lib/node_modules")
            _ro_bind_if_exists(args, "/usr/local/lib/node_modules")
        _apply_secret_tool_overlays(args)

    if scoped_root is not None:
        bind_flag = "--ro-bind" if readonly_personal else "--bind"
        paths = (scoped_root,) if transport_work else (scoped_root, work)
        _declare_bind_parent_dirs(args, list(map(str, paths)))
        for path in paths:
            args.extend([bind_flag, str(path), str(path)])
        if scoped_chat_dir is not None:
            _declare_bind_parent_dirs(args, [str(scoped_chat_dir)])
            args.extend([bind_flag, str(scoped_chat_dir), str(scoped_chat_dir)])
        if scoped_team_git_objects is not None:
            source = Path(scoped_team_git_objects)
            published = scope_base.parent / "team-git-published"
            try:
                parts = source.relative_to(published).parts
            except ValueError:
                parts = ()
            if (
                len(parts) != 3 or parts[1] != "views"
                or any(not re.fullmatch(r"[a-f0-9]{64}", part) for part in (parts[0], parts[-1]))
                or parts[0] != hashlib.sha256(str(op.id).encode()).hexdigest()
                or (include_agent_tools and parts[-1] != hashlib.sha256(str(work).encode()).hexdigest())
                or source.resolve() != source or not source.is_dir()
                or source.stat().st_uid != 0 or source.stat().st_mode & 0o222
            ):
                raise IsolationError("invalid published Team Git objects view", "isolation_sandbox_scope_invalid")
            _declare_bind_parent_dirs(args, [str(source)])
            args.extend(["--ro-bind", str(source), str(source)])
        if scoped_git_ro_binds and include_agent_tools:
            raise IsolationError("Git mounts require a platform process", "isolation_sandbox_scope_invalid")
        for raw in scoped_git_ro_binds or ():
            source = Path(raw)
            if source != personal / "home" / ".ssh":
                try:
                    parts = source.relative_to(personal / "workspaces").parts
                except ValueError:
                    parts = ()
                allowed = (
                    (len(parts) == 3 and parts[1:] == ("repo", ".git"))
                    or (len(parts) == 6 and parts[1] == "worktrees" and parts[-2:] == (".git", "objects"))
                )
                if not allowed:
                    raise IsolationError("unexpected Team Git mount", "isolation_sandbox_scope_invalid")
            if source.resolve() != source or not source.is_dir():
                raise IsolationError("invalid Team Git mount", "isolation_sandbox_scope_invalid")
            _declare_bind_parent_dirs(args, [str(source)])
            args.extend(["--ro-bind", str(source), str(source)])
        if scoped_memory_bind is not None:
            source, target = map(Path, scoped_memory_bind)
            expected_parent = personal / "state" / "maker-memory"
            if (
                source.parent != expected_parent
                or not re.fullmatch(r"ssh-awb-[0-9a-f]{16}", source.name)
                or source.resolve() != source
                or not source.is_dir()
                or target != scoped_root / "state" / "maker-memory" / source.name
                or target.resolve() != target
            ):
                raise IsolationError("invalid Team memory mount", "isolation_sandbox_scope_invalid")
            _declare_bind_parent_dirs(args, [str(target)])
            args.extend([bind_flag, str(source), str(target)])
    elif include_agent_tools:
        # Agent/daemon: whole personal_root (home / workspaces / state sockets).
        bind_flag = "--ro-bind" if readonly_personal else "--bind"
        args.extend([bind_flag, str(personal), str(personal)])
    else:
        # Interactive /term: do not bind state/. `--dir` makes personal_root exist
        # as an empty node, then only what the shell needs is mounted. Overlaying
        # state/ with tmpfs would still leave a visible empty directory (`cd`
        # succeeds, `ls` empty) — that is the hole the screenshot hit.
        args.extend(["--dir", str(personal)])
        bind_flag = "--ro-bind" if readonly_personal else "--bind"
        if jail is not None:
            # Single-workspace jail. Sibling workspaces are not mounted at all,
            # so `cd ../other-workspace` hits an empty --dir.
            if jail.parent != personal:
                args.extend(["--dir", str(jail.parent)])
            args.extend([bind_flag, str(jail), str(jail)])
            # Throwaway HOME: bash wants a writable HOME, but the real one holds
            # .claude / .ssh. tmpfs is root-owned by default, so set 0777 —
            # the mount namespace is private to this one shell and only the
            # operator uid ever runs inside it.
            home_dir = Path(op.home_dir).resolve() if op.home_dir else personal / "home"
            args.extend(["--perms", "0777", "--tmpfs", str(home_dir)])
            # build_child_env points TMPDIR at $HOME/tmp, which the fresh tmpfs
            # does not carry over. Without it tempfile() falls through /tmp
            # (root-owned 0755) to the cwd and litters the user's workspace.
            args.extend(["--perms", "0777", "--dir", str(home_dir / "tmp")])
        else:
            for name in ("home", "workspaces"):
                src = personal / name
                if src.is_dir():
                    args.extend([bind_flag, str(src), str(src)])

    for view in workspace_git_views:
        if scoped_root is not None or writable_root is None or include_agent_tools or scoped_base is None:
            raise IsolationError("Git workspace views require a scoped terminal", "isolation_sandbox_scope_invalid")
        root = scoped_base.resolve().parent / "team-git-published" / hashlib.sha256(str(op.id).encode()).hexdigest()
        if (
            view.parent != root / "views" or not re.fullmatch(r"[a-f0-9]{64}", view.name)
            or view.resolve() != view or not view.is_dir()
            or view.stat().st_uid != 0 or view.stat().st_mode & 0o222
        ):
            raise IsolationError("invalid Git workspace view", "isolation_sandbox_scope_invalid")
        try:
            binding = json.loads((view / "binding.json").read_text(encoding="utf-8"))
            relative = Path(binding["checkout"])
            parts = relative.parts
            checkout = personal / "workspaces" / relative
            if (
                relative.is_absolute() or len(parts) != 4 or ".." in parts
                or not re.fullmatch(r"tp-[a-f0-9]{10}-[a-f0-9]{10}(?:-tasks)*", parts[0])
                or parts[1] != "worktrees" or not checkout.is_relative_to(jail)
                or view.name != hashlib.sha256(str(checkout).encode()).hexdigest()
            ):
                raise ValueError("view is outside the selected workspace")
        except (OSError, ValueError, TypeError, KeyError) as exc:
            raise IsolationError("invalid Git workspace view binding", "isolation_sandbox_scope_invalid") from exc
        _declare_bind_parent_dirs(args, [str(view)])
        args.extend(["--ro-bind", str(view), str(view)])

    extra_ro_paths = [
        Path(raw).resolve() for raw in extra_ro_binds or () if Path(raw).exists()
    ]
    if scoped_root is not None:
        allowed_runtime_paths = {
            Path("/opt/awb/codex").resolve(),
            (personal.parents[1] / "engine-runtimes").resolve(),
        }
        if any(path not in allowed_runtime_paths for path in extra_ro_paths):
            raise IsolationError("unexpected Team runtime mount", "isolation_sandbox_scope_invalid")

    extra_rw_paths = [
        _validate_extra_bind(Path(raw), personal)
        for raw in extra_binds or ()
        if Path(raw).exists() or Path(raw).is_symlink()
    ]
    extra_dests = [str(p) for p in extra_ro_paths] + [str(p) for p in extra_rw_paths]
    _declare_bind_parent_dirs(
        args,
        [dest.replace("\\", "/") for dest in extra_dests if dest.startswith("/")],
    )
    for path in extra_ro_paths:
        dest = str(path)
        if not _already_bound(args, dest):
            args.extend(["--ro-bind", dest, dest])
    for path in extra_rw_paths:
        dest = str(path)
        if not _already_bound(args, dest):
            args.extend(["--bind", dest, dest])

    # src != dest overlays (codex auth.json gate): source lives outside
    # personal_root entirely, dest overlays a path inside it.
    if scoped_root is not None:
        home = personal / "home"
        for raw_src, raw_dest in extra_ro_bind_pairs or ():
            src, dest = Path(raw_src), Path(raw_dest)
            if not src.is_relative_to(home) or not dest.is_relative_to(scoped_root / "home"):
                raise IsolationError("invalid Team user asset mount", "isolation_sandbox_scope_invalid")
            source = src.relative_to(home).parts
            target = dest.relative_to(scoped_root / "home").parts
            skill = (
                len(source) == len(target) == 3
                and source[1:] == target[1:]
                and source[1] == "skills"
                and source[0] in (".claude", ".codex", ".agents")
                and target[0] in (".claude", ".codex", ".agents")
                and not source[2].startswith(".")
                and (not source[2].startswith("team-") or source[0] == target[0] == ".agents")
            )
            installed_asset = source == target and (
                source in ((".claude", "commands"), (".claude", "agents"))
                or (len(source) == 3 and source[:2] == (".claude", "plugins")
                    and not source[2].startswith(".") and source[2] not in ("cache", "data", "marketplaces"))
                or (len(source) == 6 and source[:3] in (
                    (".claude", "plugins", "cache"), (".codex", "plugins", "cache"),
                ))
            )
            if (not (skill or installed_asset) or src.resolve() != src or not src.is_dir()
                    or dest.resolve() != dest):
                raise IsolationError("invalid Team user asset mount", "isolation_sandbox_scope_invalid")

    ro_bind_pairs = [
        (Path(raw_src), _validate_extra_bind(Path(raw_dest), scoped_root or personal))
        for raw_src, raw_dest in extra_ro_bind_pairs or ()
        if Path(raw_src).exists()
    ]
    _declare_bind_parent_dirs(
        args,
        [str(dest).replace("\\", "/") for _src, dest in ro_bind_pairs if str(dest).startswith("/")],
    )
    for src, dest in ro_bind_pairs:
        if scoped_root is not None and dest == scoped_root:
            raise IsolationError("invalid Team runtime overlay", "isolation_sandbox_scope_invalid")
        dest_s = str(dest)
        if not _already_bound(args, dest_s):
            args.extend(["--ro-bind", str(src), dest_s])

    for raw_src, raw_dest in extra_tmp_bind_pairs or ():
        if scoped_root is not None:
            src = Path(raw_src)
            if src != socket_root or src.resolve() != src or not src.is_dir():
                raise IsolationError("invalid Team daemon socket mount", "isolation_sandbox_scope_invalid")
        else:
            try:
                src = _validate_extra_bind(Path(raw_src), personal)
            except IsolationError:
                if socket_root is None:
                    raise
                src = _validate_extra_bind(Path(raw_src), Path(socket_root).resolve())
        dest_s = _validate_sandbox_tmp_dest(raw_dest)
        if not _already_bound(args, dest_s):
            args.extend([bind_flag, str(src), dest_s])

    if not include_agent_tools:
        # Mask agent binaries AFTER user trees are bound.
        # - file: /dev/null overlay → exec fails
        # - dir:  empty tmpfs (never use this for personal_root/state — it
        #   recreates the directory name we just omitted)
        state_dir = personal / "state"
        try:
            state_resolved = state_dir.resolve()
        except OSError:
            state_resolved = state_dir
        for raw in hide_paths or ():
            p = Path(raw)
            if not p.exists() and not p.is_symlink():
                continue
            try:
                resolved = Path(raw).resolve()
            except OSError:
                resolved = p
            try:
                resolved.relative_to(state_resolved)
                continue
            except ValueError:
                pass
            if p.is_dir():
                args.extend(["--tmpfs", str(resolved)])
            else:
                args.extend(["--ro-bind", "/dev/null", str(resolved)])

    # Drop privileges inside the sandbox (keeps real host uids for DAC).
    # choom first, still as root: the whole operator tree inherits a high OOM
    # score, so a kernel OOM kills operator processes before the node itself.
    args.append("--")
    args.extend(
        [
            "choom",
            "-n",
            str(SANDBOX_OOM_SCORE_ADJ),
            "--",
            "setpriv",
            f"--reuid={uid}",
            f"--regid={gid}",
            "--clear-groups",
            "--",
        ]
    )
    # Agent path (cc-mgr / Claude): mark the tree non-dumpable so same-uid
    # Bash cannot read /proc/<parent>/environ for the OAuth access token.
    final_cmd = wrap_undumpable(cmd) if include_agent_tools else list(cmd)
    args.extend(final_cmd)
    return args


def pty_ctty_preexec_fn(slave_fd: int) -> Callable[[], None]:
    """``preexec_fn`` for an interactive PTY shell: setsid() + TIOCSCTTY.

    ``bwrap --new-session`` calls setsid() *inside* the sandbox (in bwrap's own
    process, an ancestor of the final shell once ``--unshare-pid``'s reaper and
    ``setpriv`` have forked further) but never reattaches a controlling
    terminal. The forked shell ends up in a session that has never had one,
    so its own job-control setup (``tcsetpgrp`` in ``give_terminal_to()``) fails
    with ENOTTY — surfaced as ``bash: cannot set terminal process group (…):
    Inappropriate ioctl for device`` / ``no job control in this shell``. Ctrl-C,
    Ctrl-Z, fg/bg and pagers all depend on that controlling terminal existing.

    Fix: do the setsid()+TIOCSCTTY ourselves, in the Python fork that is about
    to exec bwrap, and pass ``new_session=False`` to ``spawn_as_operator`` so
    bwrap does not setsid() again afterwards and undo it. ``TIOCSCTTY`` requires
    the calling process to already be a session leader with no controlling
    terminal — true right after our own setsid(), so this must run before
    bwrap (or anything else) forks again. Session id and controlling-terminal
    association both survive fork()/execve() unchanged, so bwrap's own
    ``--unshare-pid`` reaper indirection and the final ``setpriv``-invoked shell
    all inherit it correctly.

    Callers must also pass ``pass_fds=(slave_fd,)`` to ``spawn_as_operator`` —
    with ``close_fds`` (the default), a bare fd number surviving into
    ``preexec_fn`` is otherwise not guaranteed.
    """

    def _preexec() -> None:
        import fcntl
        import termios

        os.setsid()
        fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)

    return _preexec


#: 沙箱进程一律从这条线程 fork。bwrap ``--die-with-parent`` 靠 ``PR_SET_PDEATHSIG``，内核认的「父」是 fork 它的
#: 那条线程，不是整个进程：在 Team 运行自己的线程里拉起数字员工的 daemon，这条运行一结束 daemon 就被 SIGKILL，
#: 同一员工其他在跑的运行一起断。线程池的工作线程不会空闲退出，活到节点进程退出为止，节点死时沙箱照样跟着死。
_SPAWN_THREAD = ThreadPoolExecutor(max_workers=1, thread_name_prefix="sandbox-spawn")


@root_only


def _open_scoped_mount_dir(path: Path) -> int:
    flags = os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open(path.anchor, flags)
    try:
        for component in path.parts[1:]:
            child = os.open(component, flags, dir_fd=fd)
            os.close(fd)
            fd = child
    except OSError as exc:
        os.close(fd)
        raise IsolationError(
            f"could not open Team mount {path}", "isolation_sandbox_scope_invalid"
        ) from exc
    return fd


def spawn_as_operator(
    settings: Settings,
    op: Operator,
    cmd: list[str],
    *,
    cwd: Path,
    env: dict[str, str],
    stdout: Any = None,
    stderr: Any = None,
    stdin: Any = None,
    include_agent_tools: bool = True,
    hide_paths: list[str] | None = None,
    extra_ro_binds: list[str] | None = None,
    extra_binds: list[str] | None = None,
    extra_ro_bind_pairs: list[tuple[str, str]] | None = None,
    extra_tmp_bind_pairs: list[tuple[str, str]] | None = None,
    writable_root: Path | None = None,
    scoped_root: Path | None = None,
    scoped_socket_root: Path | None = None,
    scoped_memory_bind: tuple[str, str] | None = None,
    scoped_chat_dir: Path | None = None,
    scoped_git_ro_binds: list[str] | None = None,
    scoped_team_git_objects: Path | None = None,
    workspace_git_views: tuple[Path, ...] = (),
    enforce_workspace_quota: bool = True,
    new_session: bool = True,
    preexec_fn: Callable[[], None] | None = None,
    pass_fds: Sequence[int] = (),
) -> subprocess.Popen:
    """Spawn ``cmd`` as the operator's Linux identity.

    The command always runs in bwrap as the provisioned operator identity.

    ``include_agent_tools=False`` is for interactive /term shells: do not expose
    cc-mgr / Claude CLI tooling inside the sandbox (see ``build_bwrap_command``).
    Pass ``extra_ro_binds`` / ``extra_binds`` for non-agent daemons that still
    need a specific bundle or socket directory. ``writable_root`` narrows the
    operator tree to one directory (interactive /term passes its workspace).

    ``new_session`` defaults True for daemons and interactive shells. Short-lived
    commands that the caller ``wait()``s must pass False — ``bwrap --new-session``
    makes a session leader whose pid-namespace children reparent to container
    PID 1, and a Python PID 1 never reaps them. Interactive /term also passes
    False (see ``pty_ctty_preexec_fn``): it does its own setsid()+TIOCSCTTY
    before bwrap ever runs, and letting bwrap setsid() again afterwards would
    hand the session to a bwrap-internal process that is never the one that
    holds the pty open, leaving the final shell without a controlling terminal.

    ``preexec_fn`` / ``pass_fds`` forward to ``subprocess.Popen`` as-is (fork+exec
    path, called in the child before bwrap execs — see caveats in the stdlib
    docs: keep it trivial, no locks, no I/O beyond what ``pass_fds`` already
    keeps open).

    Personal workspace quota: over quota ⇒ refuse to start agent/cc-mgr
    processes (L2 gate, covers new turns/daemons); interactive /term may still
    start but the operator tree is mounted read-only (L3, EROFS on writes).
    """
    # L2/L3: quota check before any process spawn.
    from awb_common.quota import disk as quota_mod

    quota_over = enforce_workspace_quota and quota_mod.over_quota(op, settings)
    if include_agent_tools and quota_over:
        raise IsolationError(
            "个人工作区空间已满（配额用尽），请清理文件或联系管理员扩容",
            "workspace_quota_exceeded",
        )
    readonly_personal = (not include_agent_tools) and quota_over

    ident = operator_identity(op, settings)

    backend = _choose_spawn_backend(settings)
    if backend == "none":
        raise IsolationError(
            "OS isolation requested but the server is not running as root (required for bwrap + setpriv)",
            "isolation_no_spawn_backend",
        )

    # Prefer direct fork with setuid when we have the privilege and the target
    # uid actually exists on the host.
    try:
        pwd_entry = pwd.getpwnam(ident.unix_user)  # noqa: F821
        target_uid = pwd_entry.pw_uid
        target_gid = pwd_entry.pw_gid
    except KeyError:
        raise IsolationError(
            f"unix user {ident.unix_user!r} does not exist on host",
            "isolation_unix_user_missing",
        ) from None

    sandbox = _choose_sandbox_backend(settings, required=True)

    final_cmd = list(cmd)
    use_bwrap = sandbox == "bwrap"
    if use_bwrap:
        if not shutil.which("setpriv"):
            raise IsolationError(
                "setpriv not found (util-linux required for bwrap uid drop)",
                "isolation_sandbox_missing_setpriv",
            )
        if not shutil.which("choom"):
            raise IsolationError(
                "choom not found (util-linux required for sandbox OOM priority)",
                "isolation_sandbox_missing_choom",
            )
        # No --setenv injection: the allowlisted env is applied via Popen env=
        # (bwrap inherits it into the child) so secrets never appear in the
        # process cmdline (visible via /proc/<pid>/cmdline / `ps`).
        socket_root = platform_socket_root(settings.data_dir, op.id)
        if scoped_root is not None:
            if scoped_socket_root is not None:
                scoped_socket_root = _validate_extra_bind(scoped_socket_root, socket_root.resolve())
                if scoped_socket_root == socket_root.resolve():
                    raise IsolationError("invalid Team daemon socket scope", "isolation_sandbox_scope_invalid")
            socket_root = scoped_socket_root
        final_cmd = build_bwrap_command(
            op,
            cmd,
            cwd=cwd,
            uid=target_uid,
            gid=target_gid,
            include_agent_tools=include_agent_tools,
            hide_paths=hide_paths,
            extra_ro_binds=extra_ro_binds,
            extra_binds=extra_binds,
            extra_ro_bind_pairs=extra_ro_bind_pairs,
            extra_tmp_bind_pairs=extra_tmp_bind_pairs,
            socket_root=socket_root,
            scoped_root=scoped_root,
            scoped_base=Path(settings.data_dir) / "team-runtime",
            scoped_memory_bind=scoped_memory_bind,
            scoped_chat_dir=scoped_chat_dir,
            scoped_git_ro_binds=scoped_git_ro_binds,
            scoped_team_git_objects=scoped_team_git_objects,
            workspace_git_views=workspace_git_views,
            writable_root=writable_root,
            nss_dir=ensure_minimal_nss(settings, ident),
            readonly_personal=readonly_personal,
            new_session=new_session,
        )
        # bwrap runs as root to set up the mount namespace, then setpriv drops
        # to the operator uid inside. Do not preexec setuid the outer process.
        with ExitStack() as mounts:
            mount_fds = []
            narrow_workspace = writable_root.resolve() if writable_root is not None else None
            if scoped_root is not None or narrow_workspace is not None:
                personal = Path(op.personal_root).resolve()
                # Pin caller-selected mounts before bwrap starts. A symlink
                # swapped into a writable host ancestor cannot redirect a bind.
                for index in range(final_cmd.index("--")):
                    flag = final_cmd[index]
                    if flag not in ("--bind", "--ro-bind"):
                        continue
                    source = Path(final_cmd[index + 1])
                    if not (
                        source == narrow_workspace
                        or source in workspace_git_views
                        or (scoped_root is not None and (
                            source.is_relative_to(personal) or source in (scoped_root, socket_root, scoped_team_git_objects)
                        ))
                    ):
                        continue
                    fd = _open_scoped_mount_dir(source)
                    mounts.callback(os.close, fd)
                    mount_fds.append(fd)
                    final_cmd[index:index + 2] = [f"{flag}-fd", str(fd)]
            return _SPAWN_THREAD.submit(lambda: subprocess.Popen(
                final_cmd,
                cwd=str(cwd) if scoped_root is None and narrow_workspace is None else "/",
                env=env,
                stdin=stdin,
                stdout=stdout,
                stderr=stderr,
                preexec_fn=preexec_fn,
                pass_fds=(*pass_fds, *mount_fds),
            )).result()

    raise IsolationError(
        f"unsupported sandbox backend: {sandbox}", "isolation_bad_backend"
    )


def harden_data_dir(settings: Settings) -> dict[str, Any]:
    """Lock down the shared data dir so operator uids cannot enumerate/read control-plane paths.

    Target modes (best-effort; non-POSIX hosts no-op):
    - ``data_dir`` itself → ``0711`` (traverse known paths, no list)
    - ``data_dir/operators`` → ``0711``
    - secrets (``*-profile.json``, ``awb.sqlite3``, seed marker) → ``0600``
    - control dirs (``ccmgr``, ``ccmgr-logs``, ``tmp``) → ``0700``

    Returns a small report of applied paths for doctor/smoke. Never raises for
    individual chmod failures (volume may be missing some files at boot).
    """
    report: dict[str, Any] = {"applied": [], "errors": []}
    if not is_posix():
        report["skipped"] = "non-posix"
        return report

    data = Path(settings.data_dir).resolve()
    try:
        data.mkdir(parents=True, exist_ok=True)
    except OSError as e:  # pragma: no cover - host dependent
        report["errors"].append(f"mkdir data_dir: {e}")
        return report

    def _chmod(path: Path, mode: int) -> None:
        try:
            if path.exists():
                path.chmod(mode)
                report["applied"].append(f"{path}:{oct(mode)}")
        except OSError as e:
            report["errors"].append(f"chmod {path}: {e}")

    _chmod(data, 0o711)
    ops = data / "operators"
    if ops.is_dir():
        _chmod(ops, 0o711)

    # node-credential 是节点自己的身份凭证，与 profile / sqlite 同级敏感：operator
    # 用户读不到才算数（它的生成口已经用 0600 创建，这里是兜底 chmod）。
    secret_names = ["awb.sqlite3", ".seeded_operators", "node-credential"]
    for name in secret_names:
        _chmod(data / name, 0o600)
    for profile in data.glob("*-profile.json"):
        _chmod(profile, 0o600)

    for dname in ("ccmgr", "ccmgr-logs", "tmp"):
        dpath = data / dname
        if dpath.is_dir():
            _chmod(dpath, 0o700)

    return report


# Claude Code reads user-scope customizations from $CLAUDE_CONFIG_DIR, which
# AWB pins to <home>/.xdt-server/v1/claude-home, while SkillHub installs into
# <home>/.claude/. Without a bridge the runtime never sees installed skills
# ("Unknown command: /foo"). These relative symlinks make one install location
# serve both. They live *under* claude-home and must never be added to
# ``managed_dirs``: that loop rejects symlinks and would fail provisioning.
CLAUDE_HOME_LINKED_DIRS = ("skills", "commands", "agents", "plugins")
_CLAUDE_HOME_LINK_TARGET_PREFIX = "../../../.claude"


def claude_home_dir(root: Path) -> Path:
    """$CLAUDE_CONFIG_DIR for an operator personal root."""
    return root / "home" / ".xdt-server" / "v1" / "claude-home"


def _read_json_dict(path: Path) -> dict[str, Any] | None:
    if not path.is_file():
        return None
    try:
        data = json_codec.loads(path.read_text(encoding="utf-8", errors="replace"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def merge_legacy_claude_enabled_plugins(
    home: Path,
    *,
    uid: int | None = None,
    gid: int | None = None,
) -> dict[str, bool]:
    """一次性把旧位置的 ``enabledPlugins`` 补进真正的 ``$CLAUDE_CONFIG_DIR/settings.json``。

    升级前 ``plugin_set_enabled`` 把开关写错了地方——``<home>/.claude/settings.json``
    从未桥接给真正跑起来的 Claude Code 进程（上面 ``_link_claude_home_customizations``
    只桥接 ``skills/commands/agents/plugins`` 四个目录，不含 ``settings.json``）。
    改对地方之后，用户升级前禁用过的插件在新文件里查无此键，会被判定成默认启用——
    用户什么都没做，选择却丢了（隔离不变量：插件/凭证/偏好升级后必须无感沿用）。

    只补新文件里还没有的键：已经在新文件里的键（用户升级后自己改过的）不覆盖，
    其余字段原样保留。返回合并后的完整 ``enabledPlugins`` 映射，供调用方直接
    拿去判断插件是否启用——``uid``/``gid`` 都给到才会持久化落盘；缺一个就只在
    内存里合并返回，不写文件（没法把归属交还给 operator 的写入违反硬约束）。
    """
    def _read_settings(parts: tuple[str, ...]) -> dict[str, Any] | None:
        try:
            fd = open_operator_dir(home, parts, uid=None, gid=None, create=False)
        except OSError:
            return None
        try:
            raw = read_operator_file(fd, "settings.json")
        finally:
            os.close(fd)
        if raw is None:
            return None
        try:
            data = json_codec.loads(raw)
        except ValueError:
            return None
        return data if isinstance(data, dict) else None

    real = _read_settings((".xdt-server", "v1", "claude-home")) or {}
    real_enabled = real.get("enabledPlugins")
    real_enabled = dict(real_enabled) if isinstance(real_enabled, dict) else {}

    legacy = _read_settings((".claude",))
    legacy_enabled = legacy.get("enabledPlugins") if legacy else None
    if not isinstance(legacy_enabled, dict):
        return real_enabled

    missing = {k: v for k, v in legacy_enabled.items() if k not in real_enabled}
    if not missing:
        return real_enabled

    merged = {**real_enabled, **missing}
    if uid is not None and gid is not None:
        real["enabledPlugins"] = merged
        # 逐级 O_NOFOLLOW 打开再原子替换：operator 把 .xdt-server / claude-home 换成
        # 软链时这段 root 写入直接失败，不会写到别人家里。
        try:
            dir_fd = open_operator_dir(
                home, (".xdt-server", "v1", "claude-home"), uid=uid, gid=gid, create=True
            )
        except OSError:
            return merged
        try:
            replace_operator_file(
                dir_fd,
                "settings.json",
                (json.dumps(real, ensure_ascii=False, indent=2) + "\n").encode("utf-8"),
                uid=uid,
                gid=gid,
                mode=0o644,
            )
        finally:
            os.close(dir_fd)
    return merged


def claude_home_link_target(name: str) -> str:
    """Relative link body, resolved from inside claude-home."""
    return f"{_CLAUDE_HOME_LINK_TARGET_PREFIX}/{name}"


def _link_claude_home_customizations(root: Path, uid: int, gid: int) -> list[str]:
    """Point claude-home/{skills,commands,agents,plugins} at ~/.claude/*.

    Idempotent. Anything real already sitting at a link path is preserved:
    children move into the ``.claude`` target, and whatever cannot move
    (name collision) is parked next to the link instead of being deleted.
    Ownership uses ``lchown`` so the link — not the shared target tree — is
    what gets re-owned.
    """
    claude_home = claude_home_dir(root)
    moved: list[str] = []
    for name in CLAUDE_HOME_LINKED_DIRS:
        link = claude_home / name
        target_body = claude_home_link_target(name)
        real = root / "home" / ".claude" / name
        if link.is_symlink():
            try:
                current = os.readlink(link)
            except OSError:
                current = ""
            if current == target_body:
                _lchown(link, uid, gid)
                continue
            link.unlink()
        elif link.exists():
            real.mkdir(parents=True, exist_ok=True)
            for child in sorted(link.iterdir()) if link.is_dir() else []:
                dest = real / child.name
                if dest.exists() or dest.is_symlink():
                    continue
                child.rename(dest)
                moved.append(f"{name}/{child.name}")
            leftover = link.with_name(f"{name}.pre-link")
            try:
                link.rmdir()
            except OSError:
                # Non-empty (collisions) or a plain file: park it, never delete.
                if leftover.exists():
                    shutil.rmtree(leftover, ignore_errors=True)
                link.rename(leftover)
        _symlink_idempotent(target_body, link)
        _lchown(link, uid, gid)
    return moved


def _lchown(path: Path, uid: int, gid: int) -> None:
    """chown a symlink itself; never follow into the shared target tree."""
    try:
        os.chown(path, uid, gid, follow_symlinks=False)
    except PermissionError:  # pragma: no cover - host dependent
        raise IsolationError(
            f"cannot chown {path} (server not privileged?)",
            "isolation_chown_failed",
        ) from None
    except OSError:
        pass


# Codex reads $CODEX_HOME, which must be operator-owned 0700: codex writes a
# dozen top-level items on every run (its own config.toml, sqlite state,
# sessions/, shell_snapshots/, skills/.system/, ...) and fails closed with
# "Permission denied" if the top level is root-owned (measured 2026-09-04).
# Nothing platform-owned therefore lives in it: the subscription token reaches
# the daemon over JSON-RPC and is never written here (see ``codex_auth``), and
# config.toml stays codex's own (plugin enablement and hook trust live there) —
# the provider lock is a spawn-time session flag instead, see
# ``codex_auth.provider_config_overrides``.
#
# Link names below mirror the desktop's own local-isolation bridge — NOT
# invented here, reverse-engineered from
# client/apps/desktop/src/main/maker-host/codex-global-skills.ts /
# codex-global-rules.ts. Codex ships its own skills/.system/; these names
# were picked not to collide with it (confirmed in the 2026-09-04 measurement).
CODEX_HOME_SKILL_LINK_NAMES = (
    # (link name inside codex-home/skills/, relative source path under home/)
    ("xdt-codex", ".codex/skills"),
    ("xdt-agents", ".agents/skills"),
)
CODEX_HOME_RULES_LINK_NAME = "AGENTS.md"  # source: codex-global-rules.ts
#: 插件内容同样落在 ``<home>/.codex/plugins``（见 ``workspace/fs.py`` 的 Codex
#: 插件模块注释），这里整个目录桥一条链接过去——不像 skills 要挑名字避免撞
#: codex 自己的 ``skills/.system/``，``plugins/`` 下 codex 目前只在 cache/ 写
#: 东西，同名直接链接即可。config.toml 里的 ``[plugins.*]`` 启用条目不在这里：
#: 那个文件不是软链桥接过来的，它就是 ``codex-home/config.toml`` 本尊，由
#: ``workspace/fs.py`` 直接改写（见那边的 Codex 插件模块注释）。
CODEX_HOME_PLUGINS_LINK_NAME = "plugins"
_CODEX_HOME_LINK_TARGET_PREFIX = "../../../.codex"  # from codex-home itself (depth 3 below home)
_CODEX_HOME_SKILLS_LINK_TARGET_PREFIX = "../../../.."  # from codex-home/skills/ (depth 4 below home)


def codex_home_dir(root: Path) -> Path:
    """$CODEX_HOME for an operator personal root."""
    return root / "home" / ".xdt-server" / "v1" / "codex-home"


def _ensure_relative_link(link: Path, target_body: str, uid: int, gid: int) -> None:
    """Point ``link`` at ``target_body`` (idempotent).

    Unlike ``_link_claude_home_customizations``, there is no "adopt real
    content already sitting at this path" migration dance: this is a brand
    new mechanism and codex never creates anything at these specific names
    (see ``CODEX_HOME_SKILL_LINK_NAMES``), so a real file/dir already at one
    of these paths is an unexpected conflict to fail loudly on, not legacy
    content to preserve.
    """
    if link.is_symlink():
        try:
            current = os.readlink(link)
        except OSError:
            current = ""
        if current == target_body:
            _lchown(link, uid, gid)
            return
        link.unlink()
    elif link.exists():
        raise IsolationError(
            f"codex-home link path is not managed: {link}",
            "isolation_path_symlink",
        )
    _symlink_idempotent(target_body, link)
    _lchown(link, uid, gid)


def _symlink_idempotent(target_body: str, link: Path) -> None:
    """建链接；同一 operator 的两次供给并发（建号推送与心跳对账撞上）时，另一方刚建好的同一条链接不算错。"""
    try:
        os.symlink(target_body, link)
    except FileExistsError:
        try:
            if os.readlink(link) == target_body:
                return
        except OSError:
            pass
        raise


def codex_home_links(root: Path) -> tuple[tuple[Path, str], ...]:
    """codex-home 里由我们建的软链：``(链接路径, 期望的 target body)``。

    建链和体检共用这一份。分开各写一份的话，改了目标路径体检照旧报 ok ——
    软链断掉的表现是 codex 看不见 skills / AGENTS.md，不报错。
    """
    home = codex_home_dir(root)
    links: list[tuple[Path, str]] = [
        (
            home / CODEX_HOME_RULES_LINK_NAME,
            f"{_CODEX_HOME_LINK_TARGET_PREFIX}/{CODEX_HOME_RULES_LINK_NAME}",
        ),
        (
            home / CODEX_HOME_PLUGINS_LINK_NAME,
            f"{_CODEX_HOME_LINK_TARGET_PREFIX}/{CODEX_HOME_PLUGINS_LINK_NAME}",
        ),
    ]
    for name, target in CODEX_HOME_SKILL_LINK_NAMES:
        links.append(
            (home / "skills" / name, f"{_CODEX_HOME_SKILLS_LINK_TARGET_PREFIX}/{target}")
        )
    return tuple(links)


def _link_codex_home_customizations(root: Path, uid: int, gid: int) -> None:
    """Point codex-home/{AGENTS.md, skills/xdt-codex, skills/xdt-agents} at the
    operator's own ``.codex/*`` and the cross-engine shared ``.agents/skills``
    (the same directory Claude's SkillHub installs already land in)."""
    for link, target_body in codex_home_links(root):
        _ensure_relative_link(link, target_body, uid, gid)


class _SkipRootOwnership(Exception):
    pass


# Bump when historical ownership/mode repair policy changes.
# 2: personal_root 本身改归 root:root 0755（operator 不能再改名 / 替换 home、workspaces、state）。
OS_TREE_REPAIR_VERSION = 2

#: personal_root 这一级的属主与权限。root 持有：operator 不能在这一级新建、改名、删除或把
#: home / workspaces / state 换成软链（换掉之后，root 侧以它们为锚的检查全都会被带偏）；
#: 0755 让 operator 进得去自己的三棵子树，子树本身仍是 operator 的 0700。
PERSONAL_ROOT_MODE = 0o755


@root_only


def ensure_os_tree(op: Operator, settings: Settings) -> OperatorIdentity:
    """Create and own the fixed per-operator sandbox directory tree."""
    ident = operator_identity(op, settings)

    raw_root = Path(op.personal_root)
    if raw_root.is_symlink():
        raise IsolationError("operator root cannot be a symlink", "isolation_path_symlink")
    root = raw_root.resolve()
    managed_dirs = (
        root,
        root / "home",
        root / "workspaces",
        root / "state",
        root / "state" / "ccmgr",
        root / "state" / "codex",
        root / "state" / "tmux-logs",
        root / "home" / "tmp",
        root / "home" / ".claude",
        root / "home" / ".claude" / "skills",
        root / "home" / ".claude" / "commands",
        root / "home" / ".claude" / "agents",
        root / "home" / ".claude" / "plugins",
        root / "home" / ".codex",
        root / "home" / ".codex" / "skills",
        root / "home" / ".codex" / "plugins",
        root / "home" / ".agents",
        root / "home" / ".agents" / "skills",
        root / "home" / ".ssh",
        root / "home" / ".ssh" / "keys",
        root / "home" / ".ssh" / "private",
        root / "home" / ".xdt-server",
        root / "home" / ".xdt-server" / "v1",
        root / "home" / ".xdt-server" / "v1" / "claude-home",
        root / "home" / ".xdt-server" / "v1" / "codex-home",
        root / "home" / ".xdt-server" / "v1" / "codex-home" / "skills",
    )
    for path in managed_dirs:
        if path.is_symlink():
            raise IsolationError(
                f"managed operator directory cannot be a symlink: {path}",
                "isolation_path_symlink",
            )
        path.mkdir(parents=True, exist_ok=True)
    try:
        pwd_entry = pwd.getpwnam(ident.unix_user)  # noqa: F821
        uid, gid = pwd_entry.pw_uid, pwd_entry.pw_gid
        if (int(uid), int(gid)) != (ident.unix_uid, ident.unix_gid):
            raise IsolationError("passwd identity differs from operator binding", "isolation_uid_mismatch")
    except KeyError:
        raise IsolationError(
            f"unix user {ident.unix_user!r} does not exist on host",
            "isolation_unix_user_missing",
        ) from None

    def _chown(path: Path, mode: int = 0o700) -> None:
        # The server runs as root (auto-provisioning), so chown to the operator
        # uid is a direct syscall. Non-root hosts fail closed.
        try:
            current = path.lstat()
            if (current.st_uid, current.st_gid) != (uid, gid):
                os.chown(path, uid, gid, follow_symlinks=False)
            if (current.st_mode & 0o777) != mode:
                path.chmod(mode, follow_symlinks=False)
        except PermissionError:  # pragma: no cover - host dependent
            raise IsolationError(
                f"cannot chown {path} to {ident.unix_user} (server not privileged?)",
                "isolation_chown_failed",
            ) from None

    # personal_root 自己归 root（见 PERSONAL_ROOT_MODE）；它下面的固定目录交给 operator。
    # 非 root 的开发机 / 单测没有多租户边界，也没有能力改属主，跳过。
    try:
        if os.geteuid() != 0:
            raise _SkipRootOwnership
        current = root.lstat()
        if (current.st_uid, current.st_gid) != (0, 0):
            os.chown(root, 0, 0, follow_symlinks=False)
        if (current.st_mode & 0o777) != PERSONAL_ROOT_MODE:
            root.chmod(PERSONAL_ROOT_MODE, follow_symlinks=False)
    except _SkipRootOwnership:
        pass
    except PermissionError:  # pragma: no cover - host dependent
        raise IsolationError(
            f"cannot chown {root} to root (server not privileged?)",
            "isolation_chown_failed",
        ) from None
    for path in managed_dirs[1:]:
        _chown(path, 0o700)
    _link_claude_home_customizations(root, uid, gid)
    # 一次性迁移：升级前禁用过的 Claude 插件不能因为改对了读写位置就变回启用。
    merge_legacy_claude_enabled_plugins(root / "home", uid=uid, gid=gid)
    _link_codex_home_customizations(root, uid, gid)
    # SSH private-key dir must be 700; the dir itself is already covered above.
    for ssh_dir in (root / "home" / ".ssh", root / "home" / ".ssh" / "keys", root / "home" / ".ssh" / "private"):
        _chown(ssh_dir, 0o700)
    # operators/ parent: 0711 so peers cannot list names (no r), but can still
    # traverse into their own personal_root if they already know the path.
    try:
        ops_root = root.parent
        if ops_root.name == "operators" or ops_root == Path(op.personal_root).parent.resolve():
            ops_root.chmod(0o711)
    except OSError:
        pass
    # Also re-apply shared data-dir hardening (idempotent) so long-running
    # volumes that pre-date this policy get locked on ensure-os / doctor-fix.
    harden_data_dir(settings)
    return ident


def registered_workspace_root_stat(op: Operator, path: Path) -> os.stat_result | None:
    """Validate a registered root; missing historical data stays unavailable."""
    path = Path(path)
    workspaces_root = (Path(op.personal_root) / "workspaces").resolve()
    candidate = path.resolve()
    try:
        candidate.relative_to(workspaces_root)
    except ValueError as error:
        raise IsolationError(
            f"workspace outside operator root: {candidate}",
            "isolation_workspace_escape",
        ) from error
    try:
        info = path.lstat()
    except FileNotFoundError:
        # Only absence of the root is tolerated, never repair/traversal failure.
        return None
    if stat.S_ISLNK(info.st_mode):
        raise IsolationError(f"workspace root cannot be a symlink: {path}", "isolation_path_symlink")
    if not stat.S_ISDIR(info.st_mode):
        raise IsolationError(f"workspace root is not a directory: {path}", "isolation_workspace_invalid")
    return info


#: 修复时已报过缺失的 ``(operator_id, 工作区路径)``，避免每次起 daemon 重复告警。
_REPORTED_MISSING_WORKSPACES: set[tuple[str, str]] = set()


@root_only


def repair_os_tree(
    op: Operator,
    settings: Settings,
    *,
    workspace_paths: list[Path] | None = None,
) -> OperatorIdentity:
    """Provision fixed directories, then repair managed subtree ownership."""
    ident = ensure_os_tree(op, settings)
    from awb_common.ownership import chown_tree_to_operator, repair_ssh_tree_to_operator

    root = Path(op.personal_root).resolve()
    for path in (
        root / "home" / "tmp",
        root / "home" / ".claude",
        root / "home" / ".codex",
        root / "home" / ".agents",
        root / "home" / ".xdt-server",
        root / "state",
    ):
        chown_tree_to_operator(path, uid=ident.unix_uid, gid=ident.unix_gid, strict=True)
    repair_ssh_tree_to_operator(
        root / "home" / ".ssh",
        uid=ident.unix_uid,
        gid=ident.unix_gid,
        strict=True,
    )
    for path in workspace_paths or []:
        if registered_workspace_root_stat(op, path) is None:
            # 每次起 daemon 都会修一遍；同一个缺失的工作区进程内只报一次。
            if (op.id, str(path)) not in _REPORTED_MISSING_WORKSPACES:
                _REPORTED_MISSING_WORKSPACES.add((op.id, str(path)))
                logging.getLogger("awb.isolation").warning(
                    "registered workspace unavailable during repair operator_id=%s workspace_name=%s",
                    op.id,
                    Path(path).name,
                )
            continue
        chown_tree_to_operator(Path(path), uid=ident.unix_uid, gid=ident.unix_gid, strict=True)
    return ident


def resolve_identity_for(op: Operator, settings: Settings) -> OperatorIdentity | None:
    """Best-effort identity resolution for doctor/status display.

    Unlike :func:`operator_identity`, this tolerates a missing OS user (returns
    None with the problem reported through :func:`doctor_operator`).
    """
    if not is_posix():
        return None
    if not op.unix_user or op.unix_uid is None or op.unix_gid is None:
        return None
    home = Path(op.home_dir) if op.home_dir else Path(op.personal_root) / "home"
    return OperatorIdentity(op.unix_user, int(op.unix_uid), int(op.unix_gid), home)


def doctor_operator(
    op: Operator,
    settings: Settings,
    *,
    store: Any | None = None,
) -> dict[str, Any]:
    """Run isolation checks for one operator; used by admin doctor + smoke."""
    checks: list[dict[str, Any]] = []

    def _check(name: str, ok: bool, detail: str = "") -> None:
        checks.append({"name": name, "ok": ok, "detail": detail})

    # Metadata uniqueness is host-independent: two operators sharing a uid is a
    # control-plane bug even on Windows / after a container recreate.
    if store is not None and op.unix_uid is not None:
        try:
            peers = [
                peer
                for peer in store.find_operators_by_unix_uid(int(op.unix_uid))
                if peer.id != op.id
            ]
        except Exception:  # noqa: BLE001
            peers = []
        _check(
            "unix_uid_unique",
            not peers,
            (
                f"uid {op.unix_uid} also bound to "
                + ", ".join(peer.name for peer in peers)
                if peers
                else f"uid {op.unix_uid}"
            ),
        )

    if not is_posix():
        _check("posix", False, "non-POSIX host")
        return {
            "ok": all(c["ok"] for c in checks),
            "checks": checks,
            "identity": None,
        }

    ident = resolve_identity_for(op, settings)
    if ident is None:
        _check("identity", False, "missing unix_user/uid/gid/home (provision-os)")
    else:
        try:
            host = pwd.getpwnam(ident.unix_user)  # noqa: F821
            _check("unix_user_exists", True, ident.unix_user)
            host_uid = int(host.pw_uid)
            _check(
                "unix_uid_matches_passwd",
                host_uid == ident.unix_uid,
                f"passwd={host_uid} bound={ident.unix_uid}",
            )
        except KeyError:
            _check("unix_user_exists", False, f"user {ident.unix_user} not on host")
            other = _passwd_by_uid(ident.unix_uid)
            if other is not None and other.pw_name != ident.unix_user:
                _check(
                    "unix_uid_unique_on_host",
                    False,
                    f"uid {ident.unix_uid} belongs to {other.pw_name}",
                )
            ident = None

    root = Path(op.personal_root).resolve()
    if ident is not None:
        # personal_root itself (name-leak surface if 0755)
        try:
            st = root.stat()
            owner_ok = st.st_uid == 0 and st.st_gid == 0
            mode_ok = (st.st_mode & 0o777) == PERSONAL_ROOT_MODE
            _check(
                "dir_personal_root",
                owner_ok and mode_ok,
                f"uid={st.st_uid} mode={oct(st.st_mode & 0o777)}",
            )
        except OSError:
            _check("dir_personal_root", False, "stat failed")
        for sub in ("home", "workspaces", "state"):
            p = root / sub
            if not p.is_dir():
                _check(f"dir_{sub}", False, "missing")
                continue
            try:
                st = p.stat()
                owner_ok = st.st_uid == ident.unix_uid
                mode_ok = (st.st_mode & 0o777) == 0o700
                _check(f"dir_{sub}", owner_ok and mode_ok, f"uid={st.st_uid} mode={oct(st.st_mode & 0o777)}")
            except OSError:
                _check(f"dir_{sub}", False, "stat failed")
        tmp = root / "home" / "tmp"
        if not tmp.is_dir():
            _check("dir_home_tmp", False, "missing (TMPDIR target)")
        else:
            try:
                st = tmp.stat()
                owner_ok = st.st_uid == ident.unix_uid
                mode_ok = (st.st_mode & 0o777) == 0o700
                _check("dir_home_tmp", owner_ok and mode_ok, f"uid={st.st_uid} mode={oct(st.st_mode & 0o777)}")
            except OSError:
                _check("dir_home_tmp", False, "stat failed")
        for check_name, managed_dir in (
            ("dir_home_claude", root / "home" / ".claude"),
            ("dir_home_ssh", root / "home" / ".ssh"),
            ("dir_home_ssh_keys", root / "home" / ".ssh" / "keys"),
            ("dir_home_xdt_server", root / "home" / ".xdt-server"),
            (
                "dir_home_xdt_claude_home",
                root / "home" / ".xdt-server" / "v1" / "claude-home",
            ),
            # Codex 侧与 Claude 对称：$CODEX_HOME 必须 operator 自有 0700，否则
            # codex 一起手就 "Permission denied"；.codex / .agents 是它读 skills
            # 与规则的来源，state/codex 放控制 socket。
            ("dir_home_codex", root / "home" / ".codex"),
            ("dir_home_codex_skills", root / "home" / ".codex" / "skills"),
            ("dir_home_codex_plugins", root / "home" / ".codex" / "plugins"),
            ("dir_home_agents", root / "home" / ".agents"),
            ("dir_home_agents_skills", root / "home" / ".agents" / "skills"),
            ("dir_state_codex", root / "state" / "codex"),
            ("dir_home_xdt_codex_home", codex_home_dir(root)),
            ("dir_home_xdt_codex_home_skills", codex_home_dir(root) / "skills"),
        ):
            if not managed_dir.is_dir() or managed_dir.is_symlink():
                _check(check_name, False, "missing or symlink")
                continue
            try:
                st = managed_dir.stat()
                owner_ok = st.st_uid == ident.unix_uid
                mode_ok = (st.st_mode & 0o777) == 0o700
                _check(
                    check_name,
                    owner_ok and mode_ok,
                    f"uid={st.st_uid} mode={oct(st.st_mode & 0o777)}",
                )
            except OSError:
                _check(check_name, False, "stat failed")
        # claude-home/{skills,commands,agents,plugins} must be links onto
        # ~/.claude/*, otherwise Claude Code cannot see installed skills.
        for name in CLAUDE_HOME_LINKED_DIRS:
            link = claude_home_dir(root) / name
            check_name = f"link_claude_home_{name}"
            if not link.is_symlink():
                _check(check_name, False, "missing or not a symlink")
                continue
            try:
                body = os.readlink(link)
                st = link.lstat()
                target_ok = body == claude_home_link_target(name)
                owner_ok = st.st_uid == ident.unix_uid
                resolved_ok = link.is_dir()
                _check(
                    check_name,
                    target_ok and owner_ok and resolved_ok,
                    f"-> {body} uid={st.st_uid} resolves={resolved_ok}",
                )
            except OSError:
                _check(check_name, False, "readlink failed")
        # codex-home/{AGENTS.md, skills/xdt-*} 同理:断了 codex 看不见全局 skills
        # 与规则，而且不报错 —— 体检不查这几条就照样报 ok。
        # 这里只验链本身(指向 + 属主):AGENTS.md 指向的 .codex/AGENTS.md 在用户写
        # 全局规则之前本来就不存在，要求它可解析会让正常账号体检报红。链接目标的
        # 那两个目录由上面的 dir_home_codex_skills / dir_home_agents_skills 覆盖。
        for link, target_body in codex_home_links(root):
            check_name = f"link_codex_home_{link.name}"
            if not link.is_symlink():
                _check(check_name, False, "missing or not a symlink")
                continue
            try:
                body = os.readlink(link)
                st = link.lstat()
                _check(
                    check_name,
                    body == target_body and st.st_uid == ident.unix_uid,
                    f"-> {body} uid={st.st_uid}",
                )
            except OSError:
                _check(check_name, False, "readlink failed")
        # operators parent should not be world-readable (name enumeration)
        try:
            ops_root = root.parent
            st = ops_root.stat()
            # 0711 = no list for others, but traverse OK for own path
            mode_ok = (st.st_mode & 0o044) == 0  # no group/other read
            _check(
                "dir_operators_root",
                mode_ok,
                f"mode={oct(st.st_mode & 0o777)} (want no group/other r)",
            )
        except OSError:
            _check("dir_operators_root", False, "stat failed")
        # Shared data dir: no list for operator uids; secrets must not be world-readable.
        try:
            data = Path(settings.data_dir).resolve()
            st = data.stat()
            mode_ok = (st.st_mode & 0o044) == 0  # no group/other read
            _check(
                "dir_data_root",
                mode_ok,
                f"mode={oct(st.st_mode & 0o777)} (want no group/other r)",
            )
            for secret_name in ("awb.sqlite3",):
                sp = data / secret_name
                if not sp.exists():
                    continue
                st = sp.stat()
                mode_ok = (st.st_mode & 0o077) == 0  # owner-only
                _check(
                    f"secret_{secret_name}",
                    mode_ok,
                    f"mode={oct(st.st_mode & 0o777)} (want 0600)",
                )
            for profile in sorted(data.glob("*-profile.json")):
                st = profile.stat()
                mode_ok = (st.st_mode & 0o077) == 0
                _check(
                    f"secret_{profile.name}",
                    mode_ok,
                    f"mode={oct(st.st_mode & 0o777)} (want 0600)",
                )
        except OSError:
            _check("dir_data_root", False, "stat failed")
    backend = _choose_spawn_backend(settings)
    _check("spawn_backend", backend == "setuid", f"backend={backend}")

    # Sandbox readiness is mandatory for every execution-node operator.
    try:
        sb = _choose_sandbox_backend(settings, required=True)
        _check("sandbox_backend", sb == "bwrap", f"backend={sb}")
        bwrap_path = shutil.which("bwrap")
        _check("bwrap_present", bool(bwrap_path), bwrap_path or "missing")
        setpriv_path = shutil.which("setpriv")
        _check("setpriv_present", bool(setpriv_path), setpriv_path or "missing")
    except IsolationError as e:
        _check("sandbox_backend", False, f"{e.code}: {e.message}")
        _check("bwrap_present", bool(shutil.which("bwrap")), "required")
        _check("setpriv_present", bool(shutil.which("setpriv")), "required")
    # 实际 spawn 一条命令验证降权 uid 在沙箱内能执行 shell —— 只检查 bwrap/
    # setpriv 存在无法发现「bind 目标父目录漏建 → 所有命令 Permission denied」
    # 这类回归（AWB 曾因漏建 /opt/awb/real 导致会话里 Bash 全挂、回复中断）。
    smoke_ok, smoke_detail = _sandbox_shell_smoke(op, settings)
    _check("sandbox_shell_exec", smoke_ok, smoke_detail)

    ok = all(c["ok"] for c in checks)
    return {
        "ok": ok,
        "checks": checks,
        "identity": _identity_dict(ident),
    }


def _sandbox_shell_smoke(op: Operator, settings: Settings) -> tuple[bool, str]:
    """Spawn one real shell command inside the operator's bwrap sandbox.

    Verifies the whole overlay chain actually works end to end at the dropped
    operator uid: bwrap argv validity, ``--dir`` parent declarations, the
    credential-clean wrapper at /bin/bash, and exec of the real interpreter
    under /opt/awb/real. Doctor checks that bwrap/setpriv exist, but a broken
    sandbox argv (missing bind parent dir → 0700 root, Permission denied)
    would only surface on the first real turn — exactly the "回复到一半停止 /
    不理我" symptom. Non-POSIX hosts skip (no sandbox there).
    """
    if not is_posix():
        return True, "non-posix host (no sandbox)"
    ident = resolve_identity_for(op, settings)
    if ident is None:
        return False, "missing unix identity"
    root = Path(op.personal_root).resolve()
    if not root.is_dir():
        return False, f"personal_root missing: {root}"
    env = build_child_env(
        settings,
        unix_user=ident.unix_user,
        home_dir=ident.home_dir,
    )
    try:
        proc = spawn_as_operator(
            settings,
            op,
            ["/bin/bash", "-c", "echo sandbox-ok"],
            cwd=root,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            stdin=subprocess.DEVNULL,
            enforce_workspace_quota=False,
            new_session=False,
        )
        out, _ = proc.communicate(timeout=15.0)
    except Exception as e:  # noqa: BLE001
        _code, detail = classify_sandbox_host_failure(f"spawn failed: {e}")
        return False, detail
    text = out.decode("utf-8", "replace") if isinstance(out, (bytes, bytearray)) else str(out)
    if proc.returncode != 0:
        _code, detail = classify_sandbox_host_failure(
            f"exit={proc.returncode} output={text.strip()[:200]}"
        )
        return False, detail
    if "sandbox-ok" not in text:
        return False, f"unexpected output: {text.strip()[:200]!r}"
    return True, "sandbox shell exec ok"


def _identity_dict(ident: OperatorIdentity | None) -> dict[str, Any] | None:
    if ident is None:
        return None
    return {
        "unix_user": ident.unix_user,
        "unix_uid": ident.unix_uid,
        "unix_gid": ident.unix_gid,
        "home_dir": str(ident.home_dir),
    }
