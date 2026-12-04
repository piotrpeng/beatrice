"""订阅账号池：一个节点挂多份订阅登录，按用户分号，号用满了自动换。

两个引擎共用这一份算法，引擎相关的只有「读登录」和「读用量」两处，分别交给
``engine_auth``（Claude）和 ``codex_auth``（Codex）。

**账号从哪来**。``default`` 是原来那份登录：Claude 是挂进来的 ``~/.claude``，Codex
是挂进来的 ``~/.codex``。另外的账号放在这两个已经挂进来的目录里的
``kwork-accounts/<名字>/``，一个子目录一个账号（``.credentials.json`` / ``auth.json``），
在物理机上用 ``CLAUDE_CONFIG_DIR=<目录> claude auth login``、``CODEX_HOME=<目录> codex login``
登录——登录和使用在同一台机器、同一个出口，加号不用改挂载、不用重建容器。
``kwork-accounts`` 不存在或里面没有子目录，就只有 ``default`` 一个号，行为与没有
账号池时一样。

**按用户分号**。token 是在用户的 daemon 起来时交进去的（Claude 进 cc-mgr 的 env，
Codex 经 ``account/login/start``），一个用户名下的所有会话共用这一份，所以分号的
粒度是用户。分到号后一直用它，直到它用满；分配落盘，节点重启后接得上还活着的 daemon。

**选号**。挑 5 小时用量最低的、没用满的号，用量一样就挑分到人数少的。用量只读各
引擎缓存的订阅余量，不为选号发网络请求；缓存由节点定时 ``refresh_usage`` 刷。

**换号**。某个号的 5 小时或每周窗口到了 100%，到它重置之前算用满。``rebalance``
把分在用满账号上的用户挪到别的号，由节点按引擎让 daemon 换上新号的 token。所有号都
用满时不挪，等重置。
"""

from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from awb_common import json_codec
from awb_common.engine import ENGINE_CLAUDE, VALID_ENGINES

log = logging.getLogger("awb.subscription_pool")

PRIMARY = "default"
POOL_SUBDIR = "kwork-accounts"
#: 判定用满但不知道哪天重置时（上游没给重置时刻），隔这么久再看一次。
EXHAUSTED_RECHECK_SEC = 300
FIVE_HOUR_SEC = 5 * 3600
_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")

_lock = threading.Lock()
_assignments: dict[str, dict[str, str]] | None = None


@dataclass(frozen=True)
class Usage:
    #: 5 小时窗口已用百分比；还没拉到用量时为 None。
    five_hour: float | None
    #: 用满到什么时候（epoch 秒）；没用满为 None。
    exhausted_until: float | None


# ── 账号目录 ──────────────────────────────────────────────────────────────


def pool_root(engine: str) -> Path | None:
    """这个引擎的池目录：``default`` 那份登录目录下的 ``kwork-accounts``。"""
    if engine == ENGINE_CLAUDE:
        from awb_common.engine import engine_auth

        home = engine_auth.primary_config_dir()
    else:
        from awb_common.engine import codex_auth

        home = codex_auth.login_dir()
    return home / POOL_SUBDIR if home is not None else None


def account_dir(engine: str, account: str) -> Path:
    """池里这个账号的登录目录（``default`` 不在池里，各引擎自己定位）。"""
    root = pool_root(engine)
    if account == PRIMARY or not _NAME_RE.match(account) or root is None:
        raise ValueError(f"not a pool account: {account!r}")
    return root / account


def extra_accounts(engine: str) -> list[str]:
    """池目录里这个引擎的账号名（不含 ``default``），按名字排序。"""
    root = pool_root(engine)
    if root is None:
        return []
    try:
        entries = sorted(p.name for p in root.iterdir() if p.is_dir())
    except OSError:
        return []
    return [name for name in entries if name != PRIMARY and _NAME_RE.match(name)]


def accounts(engine: str) -> list[str]:
    return [PRIMARY, *extra_accounts(engine)]


def pooled(engine: str) -> bool:
    """池里有额外账号。没有时一切按单账号走，不分配、不落盘。"""
    return bool(extra_accounts(engine))


def _configured(engine: str, account: str) -> bool:
    if engine == ENGINE_CLAUDE:
        from awb_common.engine import engine_auth

        return engine_auth.account_configured(account)
    from awb_common.engine import codex_auth

    return codex_auth.read_login(account=account) is not None


def usable(engine: str) -> list[str]:
    """登录可用的账号，``default`` 在前。"""
    return [a for a in accounts(engine) if _configured(engine, a)]


def first_usable(engine: str) -> str:
    """不分用户的读取（模型目录、管理端验证）用哪个号：第一个登录可用的，都没有就 ``default``。"""
    found = usable(engine)
    return found[0] if found else PRIMARY


# ── 用量 ──────────────────────────────────────────────────────────────────


def _num(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value)


def usage(engine: str, account: str, *, now: float | None = None) -> Usage:
    """这个号的用量，只读缓存。"""
    now = time.time() if now is None else now
    windows: list[tuple[float | None, float | None]] = []
    five_index = 0
    reached = False
    if engine == ENGINE_CLAUDE:
        from awb_common.engine import engine_auth

        snap = engine_auth.cached_subscription_usage_snapshot(account=account) or {}
        for key in ("fiveHour", "sevenDay"):
            w = snap.get(key) if isinstance(snap.get(key), dict) else {}
            windows.append((_num(w.get("utilization")), _num(w.get("resetsAt"))))
    else:
        from awb_common.engine import codex_auth

        limits = (codex_auth.cached_usage_snapshot(account=account) or {}).get("rate_limit") or {}
        reached = limits.get("limit_reached") is True
        for key in ("primary_window", "secondary_window"):
            w = limits.get(key) if isinstance(limits.get(key), dict) else {}
            if w.get("limit_window_seconds") == FIVE_HOUR_SEC:
                five_index = len(windows)
            windows.append((_num(w.get("used_percent")), _num(w.get("reset_at"))))
    five, five_reset = windows[five_index]
    if five_reset is not None and five_reset <= now:
        five = 0.0  # 这一档已经重置，缓存里的数是上一档的
    until: float | None = None
    for pct, reset_at in windows:
        if reset_at is not None and reset_at <= now:
            continue  # 这一档已经重置过，缓存里的百分比是上一档的
        if pct is not None and pct >= 100:
            end = reset_at if reset_at is not None else now + EXHAUSTED_RECHECK_SEC
            until = end if until is None else max(until, end)
    if reached and until is None:
        until = now + EXHAUSTED_RECHECK_SEC
    return Usage(five_hour=five, exhausted_until=until)


def refresh_usage(engine: str) -> None:
    """逐个拉各账号的订阅余量（各引擎自带缓存和退避，频率不会超过上游能接受的）。"""
    for account in usable(engine):
        try:
            if engine == ENGINE_CLAUDE:
                from awb_common.engine import engine_auth

                engine_auth.subscription_usage_snapshot(account=account)
            else:
                from awb_common.engine import codex_auth

                codex_auth.usage_snapshot(account=account)
        except Exception:  # noqa: BLE001 — 一个号拉不到不影响别的号
            log.warning("subscription pool: usage refresh failed engine=%s account=%s", engine, account, exc_info=True)


# ── 分配 ──────────────────────────────────────────────────────────────────


def _state_path() -> Path:
    root = (os.environ.get("AWB_DATA_DIR") or "").strip()
    return (Path(root) if root else Path("./data")) / "subscription-pool" / "assignments.json"


def _state() -> dict[str, dict[str, str]]:
    """``{engine: {operator_id: account}}``，首次用时从盘上读。调用方持 ``_lock``。"""
    global _assignments
    if _assignments is None:
        loaded: dict[str, dict[str, str]] = {}
        try:
            raw = json_codec.loads(_state_path().read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                for engine in VALID_ENGINES:
                    rows = raw.get(engine)
                    if isinstance(rows, dict):
                        loaded[engine] = {str(k): str(v) for k, v in rows.items()}
        except FileNotFoundError:
            pass
        except (OSError, ValueError) as e:
            log.warning("subscription pool: assignments unreadable, starting empty: %s", e)
        _assignments = {engine: loaded.get(engine, {}) for engine in VALID_ENGINES}
    return _assignments


def _save() -> None:
    path = _state_path()
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    try:
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        tmp.write_text(json.dumps(_state(), ensure_ascii=False, sort_keys=True), encoding="utf-8")
        os.chmod(tmp, 0o600)
        tmp.replace(path)
    except OSError as e:
        tmp.unlink(missing_ok=True)
        log.warning("subscription pool: save assignments failed: %s", e)


def _pick(engine: str, candidates: list[str], snapshot: dict[str, Usage], *, exclude_operator: str) -> str:
    rows = _state()[engine]
    counts = {a: sum(1 for op, acct in rows.items() if acct == a and op != exclude_operator) for a in candidates}
    order = {a: i for i, a in enumerate(candidates)}
    # 拉不到用量的号（刚加、登录被撤销、余量端点拒绝）排在知道用量的号后面。
    return min(
        candidates,
        key=lambda a: (snapshot[a].five_hour is None, snapshot[a].five_hour or 0.0, counts[a], order[a]),
    )


def _resolve(engine: str, operator_id: str, *, now: float) -> tuple[str, bool]:
    """这个用户该用的号，以及是不是要改分配。调用方持 ``_lock``。"""
    live = usable(engine)
    if not live:
        return PRIMARY, False  # 一个号都没登录：交给各引擎按「没有登录」报错
    snapshot = {a: usage(engine, a, now=now) for a in live}
    fresh = [a for a in live if snapshot[a].exhausted_until is None]
    current = _state()[engine].get(operator_id)
    if current in snapshot and (current in fresh or not fresh):
        return current, False
    if fresh:
        return _pick(engine, fresh, snapshot, exclude_operator=operator_id), True
    # 全都用满：分到最早重置的那个
    return min(live, key=lambda a: snapshot[a].exhausted_until or 0.0), True


def account_for(engine: str, operator_id: str) -> str:
    """给这个用户的 daemon 用哪个号；需要时分配并落盘。起 daemon、续 token 时调。"""
    if not pooled(engine):
        return PRIMARY
    with _lock:
        account, changed = _resolve(engine, operator_id, now=time.time())
        if changed:
            _state()[engine][operator_id] = account
            _save()
            log.info("subscription pool: engine=%s operator=%s -> %s", engine, operator_id, account)
        return account


def current(engine: str, operator_id: str) -> str:
    """这个用户现在用的号，只看不分配（桌面查余量用）。"""
    if not pooled(engine):
        return PRIMARY
    with _lock:
        return _resolve(engine, operator_id, now=time.time())[0]


def rebalance(engine: str) -> list[tuple[str, str, str]]:
    """把分在用满或已移除账号上的用户挪到别的号。

    返回 ``[(operator_id, 旧号, 新号)]``，调用方据此让这些用户的 daemon 换 token
    （Claude 要重起 daemon）。登录文件一时读不到（宿主刚换文件、挂载抖一下）不算，
    免得为一次读失败打断用户；那种号下次起 daemon 时自然换掉。池里最后一个额外
    账号被删掉之后也要跑一次，把还分在它上面的人挪回 ``default``。
    """
    moves: list[tuple[str, str, str]] = []
    now = time.time()
    listed = set(accounts(engine))
    with _lock:
        rows = _state()[engine]
        for operator_id, old in list(rows.items()):
            if old in listed and usage(engine, old, now=now).exhausted_until is None:
                continue
            new, changed = _resolve(engine, operator_id, now=now)
            if changed and new != old:
                rows[operator_id] = new
                moves.append((operator_id, old, new))
        if moves:
            _save()
    for operator_id, old, new in moves:
        log.info("subscription pool: engine=%s operator=%s moved %s -> %s", engine, operator_id, old, new)
    return moves


def overview(engine: str) -> list[dict[str, Any]]:
    """管理端看的账号列表：登录状态、5 小时用量、用满到何时、分到几个人。"""
    now = time.time()
    with _lock:
        rows = dict(_state()[engine]) if pooled(engine) else {}
    out = []
    for account in accounts(engine):
        ok = _configured(engine, account)
        u = usage(engine, account, now=now) if ok else Usage(None, None)
        out.append({
            "account": account,
            "configured": ok,
            "five_hour": u.five_hour,
            "exhausted_until": int(u.exhausted_until) if u.exhausted_until else None,
            "operators": sum(1 for acct in rows.values() if acct == account),
        })
    return out


def _reset_for_tests() -> None:
    global _assignments
    with _lock:
        _assignments = None

