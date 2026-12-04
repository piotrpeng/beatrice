"""「某天有哪些日志文件」的清单、单文件下载与按天导出，以及 daemon 日志治理。

线上出问题时，同一个账号的证据散在三处：进程日志 ``logs/<role>-<日期>.log`` 和三个
per-operator daemon 日志（cc-mgr / codex / ssh helper）在节点磁盘上，客户端上报在对象存储里
（见 :mod:`client_logs`，由控制面直接列）。这个模块把节点上的列成一份按天的清单，供管理端
「日志」页下载。

**对外一律用规范名**：``<归属>-<日期>.<扩展名>``。盘上的名字只对正在写它的进程负责——
daemon 当前文件不带日期（跟着日子改名会甩掉它的 fd）。文件一旦离开自己的目录，
「归谁 / 哪一天」就只剩文件名能说明，所以 :func:`day_file_map` 在清单里就换成规范名，
下载与导出沿用同一个。
"""

from __future__ import annotations

import re
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from awb_common.logging_setup import (
    DAEMON_SUBSYSTEMS,
    daemon_current_log,
    log_date,
    log_file_name,
    parse_daily_name,
)

#: 下载单个日志文件的字节上限：一个 32MB 的当天文件 + 归档全带上，控制面要把它 base64
#: 过 JSON，太大不划算，管理端也吃不消。
EXPORT_MAX_BYTES_PER_FILE = 64 * 1024 * 1024


def _data_dir(source: Any) -> Path:
    """接受 Path 或带 ``data_dir`` 的 Settings。"""
    return Path(source) if isinstance(source, (str, Path)) else Path(source.data_dir)


def personal_root_for(source: Any, name: str) -> Path:
    """``<data_dir>/operators/<name>`` —— 与 store.ensure_personal_root 同口径。"""
    return _data_dir(source) / "operators" / str(name)


def _blob(path: Path) -> dict[str, Any] | None:
    """读一个文件的原始字节（base64）给导出用。超上限或读不动返回 None。"""
    import base64

    try:
        size = path.stat().st_size
        if size <= 0 or size > EXPORT_MAX_BYTES_PER_FILE:
            return None
        data = path.read_bytes()
    except OSError:
        return None
    return {"name": path.name, "bytes": len(data), "b64": base64.b64encode(data).decode("ascii")}


def _nonempty(path: Path) -> bool:
    """空文件不进清单：没内容可看，下载也取不出东西（:func:`_blob` 对空文件返回 None）。"""
    try:
        return path.is_file() and path.stat().st_size > 0
    except OSError:
        return False


def _written_on(path: Path) -> str | None:
    """文件最后一次写入是北京时间哪天。"""
    try:
        return log_date(path.stat().st_mtime)
    except OSError:
        return None


def _safe_name(name: str) -> bool:
    return bool(re.match(r"^[A-Za-z0-9._-]+$", name or ""))


def day_file_map(
    source: Any,
    *,
    date: str,
    service: bool = False,
    operator_rows: Sequence[Any] = (),
) -> dict[str, dict[str, Any]]:
    """这一天**允许访问**的日志文件白名单：``{rel: {group, path, name, owner, kind}}``。

    - ``service``：收这一天的**进程日志**（``<归属>-<日期>.log`` 及其 ``.N``）。
    - ``operator_rows``：每个账号收它这一天的 **daemon** 日志。
    同一份原始文件只会出现在一个 ``rel`` 下，所以即便 scope 同时要服务与账号，也不会重复。

    ``name`` 是**规范下载名**（``<归属>-<日期>.<扩展名>``），与盘上的名字无关；``rel``
    是内部查表键，只在读文件时原样回传。``owner`` 是归属（服务角色或用户名）、``kind``
    是 ``service`` / ``daemon``——管理端按这一个面分类与展示。

    文件是靠**枚举**出来的，请求里的 ``rel`` 只当查表的键——不拿对端给的名字去拼路径，
    越界/猜测的名字自然查不到。
    """
    data = _data_dir(source)
    out: dict[str, dict[str, Any]] = {}

    if service:
        logs = data / "logs"
        for path in sorted(logs.glob("*.log*")) if logs.is_dir() else []:
            if not _nonempty(path) or not _safe_name(path.name):
                continue
            if parse_daily_name(path.name) != date:
                continue
            # 盘上就是规范名（``<归属>-<日期>.log``，续卷带 ``.N``），原样用。
            out[f"logs/{path.name}"] = {
                "group": "service",
                "path": path,
                "name": path.name,
                "owner": path.name.rsplit("-", 3)[0],
                "kind": "service",
            }

    for operator_row in operator_rows:
        owner = _username(operator_row)
        for label, _subdir in DAEMON_SUBSYSTEMS:
            directory = daemon_state_dir_for(source, operator_row, label)
            if not directory.is_dir():
                continue
            archives: list[Path] = []
            current: list[Path] = []
            for path in sorted(directory.glob("*.log")):
                if not _nonempty(path) or not _safe_name(path.name):
                    continue
                dated = parse_daily_name(path.name)
                if dated is None:
                    current.append(path)
                elif dated == date:
                    archives.append(path)
            # 现行名字是 ``<子系统>.log``；升级前进来的 ``<operator_id>.log`` 还没被迁移合并
            # 时，只取一份（否则同一份内容会以同一个规范名出现两次，下载时互相覆盖）。
            # 优先现行名，没有才退回那份遗留的。
            chosen = next((p for p in current if p.name == f"{label}.log"), None)
            if chosen is None and current:
                chosen = current[0]
            # 当前文件归它**最后一次写入**的那天：今天没写过的不算今天的；跨天后还没被
            # 归档（治理每小时一轮）的，仍算昨天的。
            if chosen is not None and _written_on(chosen) == date:
                archives = archives + [chosen]
            for path in archives:
                # 键里必须带账号目录：各账号的 daemon 文件同名（``ccmgr/ccmgr.log``），
                # 只用子系统目录 + 文件名做键，后一个账号会把前一个顶掉。
                out[f"operators/{directory.parent.parent.name}/{path.parent.name}/{path.name}"] = {
                    "group": label,
                    "path": path,
                    "name": log_file_name(owner, date, subsystem=label),
                    "owner": owner,
                    "kind": "daemon",
                }
    return out


def daemon_state_dir_for(source: Any, operator_row: Any, subsystem: str) -> Path:
    """该账号某个 daemon 的 ``state/<子系统>/`` 目录；没有 ``home_dir`` 时按用户名推。"""
    home_dir = str(getattr(operator_row, "home_dir", "") or "")
    root = Path(home_dir).parent if home_dir else personal_root_for(source, _username(operator_row))
    return daemon_current_log(root / "state", subsystem).parent


def list_day_files(
    source: Any,
    *,
    date: str,
    service: bool = False,
    operator_rows: Sequence[Any] = (),
) -> list[dict[str, Any]]:
    """这一天的日志文件清单（**不含正文**——列表不该把文件内容全读进来）。"""
    rows: list[dict[str, Any]] = []
    files = day_file_map(
        source, date=date, service=service, operator_rows=operator_rows
    )
    for rel, info in files.items():
        try:
            stat = info["path"].stat()
        except OSError:
            continue
        rows.append(
            {
                "rel": rel,
                "name": info["name"],
                "group": info["group"],
                "owner": info["owner"],
                "kind": info["kind"],
                "bytes": stat.st_size,
                "mtimeMs": int(stat.st_mtime * 1000),
            }
        )
    return rows


def read_day_file_bytes(
    source: Any,
    *,
    date: str,
    rel: str,
    service: bool = False,
    operator_rows: Sequence[Any] = (),
) -> dict[str, Any] | None:
    """读白名单里某个文件的**原始字节**（给单文件下载用）。

    与 :func:`collect_day_files` 同一份白名单，只是只取一个。超 ``EXPORT_MAX_BYTES_PER_FILE``
    或不在白名单都返回 None——单文件下载宁可报「过大」，也不该让管理端拉一个几百 MB 的响应。
    """
    files = day_file_map(
        source, date=date, service=service, operator_rows=operator_rows
    )
    info = files.get(str(rel or ""))
    if info is None:
        return None
    blob = _blob(info["path"])
    if blob is None:
        return None
    return {
        **blob,
        "name": info["name"],
        "group": info["group"],
        "owner": info["owner"],
        "kind": info["kind"],
        "rel": rel,
    }


def collect_day_files(
    source: Any,
    *,
    date: str,
    service: bool = False,
    operator_rows: Sequence[Any] = (),
) -> list[dict[str, Any]]:
    """收集**某一天**的原始日志文件（base64 正文），供管理端打包下载。

    与 :func:`list_day_files` 同一份白名单，只是这里连正文一起读出来（导出要留底）。
    单文件超过 ``EXPORT_MAX_BYTES_PER_FILE`` 的跳过。
    """
    out: list[dict[str, Any]] = []
    files = day_file_map(
        source, date=date, service=service, operator_rows=operator_rows
    )
    for rel, info in files.items():
        blob = _blob(info["path"])
        if blob is None:  # 空/超限/读不动
            continue
        out.append(
            {
                **blob,
                "name": info["name"],
                "group": info["group"],
                "owner": info["owner"],
                "kind": info["kind"],
                "rel": rel,
            }
        )
    return out


def daemon_log_paths(operator_row: Any) -> list[tuple[str, Path]]:
    """该 operator 三个 daemon 的 (子系统名, 当前日志路径)，给跨天归档用。"""
    home_dir = str(getattr(operator_row, "home_dir", "") or "")
    if not home_dir:
        return []
    state = Path(home_dir).parent / "state"
    return [(label, daemon_current_log(state, label)) for label, _subdir in DAEMON_SUBSYSTEMS]


def housekeep_daemon_logs(store: Any, *, retention_days: int = 30, now: Any = None) -> dict[str, int]:
    """跨天归档并清理所有 operator 的 daemon 日志。

    daemon 自己持有 fd、只 append 不清空，服务端只能 copytruncate（见
    ``logging_setup.rotate_daemon_log``）。启动期跑一次，之后每天一次——容器重挂
    时启动这次会补上错过的跨天。
    """
    from awb_common.logging_setup import prune_daemon_logs, rotate_daemon_log

    rotated = pruned = 0
    try:
        operators = store.list_operators()
    except Exception:  # noqa: BLE001 — 日志治理失败不该拦启动
        return {"rotated": 0, "pruned": 0}
    for operator in operators:
        for _label, path in daemon_log_paths(operator):
            if not path.is_file():
                continue
            if rotate_daemon_log(path, retention_days=retention_days, now=now) is not None:
                rotated += 1
            pruned += prune_daemon_logs(path.parent, retention_days=retention_days, now=now)
    return {"rotated": rotated, "pruned": pruned}


def _username(operator_row: Any) -> str:
    """取登录用户名。节点侧 Operator 有 :attr:`username` 属性；字典/裸串走兜底。"""
    if isinstance(operator_row, str):
        return operator_row
    prop = getattr(operator_row, "username", None)
    if isinstance(prop, str) and prop:
        return prop
    if isinstance(operator_row, dict):
        return str(operator_row.get("username") or operator_row.get("name") or "")
    return str(getattr(operator_row, "name", "") or "")
