"""两座 Agent 桥（cc-mgr / codex app-server）共用的工作目录门禁。

桥转发的是 **operator 可控输入**：上行帧里的工作目录由桌面客户端填。不验的话，
改过的客户端可以把会话 cwd 指向沙箱内任意路径——包括 fs RPC 明令拒绝的
``state/`` 运行时树，也绕开工作区配额与改动集口径。

引擎中立：两个协议的字段不同名（cc-mgr 的 ``query/start`` 是 ``cwd`` /
``additionalDirectories``，codex 是 ``cwd`` / ``runtimeWorkspaceRoots`` /
``cwds``），所以字段名由各自的桥声明，这里只负责「按名字找出所有工作目录、逐个
钉在 ``<personal_root>/workspaces/`` 里」。

字段是递归找的，不是只看 params 顶层：两个协议都有嵌套形态，而且嵌套那一层正是
绕过点——codex 的 ``skills/list`` 把 cwd 放在 ``perCwdExtraUserRoots[].cwd``；
cc-mgr 的 ``extraOptions`` 在 daemon 侧是 spread 到 SDK options 最后一位的
（bin/cc-mgr.ts），``extraOptions.cwd`` 会盖掉顶层的 ``cwd``。
"""

from __future__ import annotations

from collections.abc import Iterable
from pathlib import Path
from typing import Any

# 递归深度上限。协议里的工作目录最深只到第二层（perCwdExtraUserRoots[].cwd），
# 留足余量即可；上限本身是防着构造出来的超深 params 把栈啃掉。
_MAX_DEPTH = 12


class WorkdirEscape(RuntimeError):
    """工作目录越界。``code`` 供各桥拼自己协议的 error 信封。"""

    def __init__(self, message: str, code: str) -> None:
        super().__init__(message)
        self.code = code


def assert_workdir_within_operator(
    personal_root: Path | str,
    workdir: str,
    *,
    field: str = "cwd",
) -> None:
    """确认 ``workdir`` 落在 ``<personal_root>/workspaces/`` 里，否则抛 WorkdirEscape。

    错误信息带上字段名与越界路径：只断流的话，桌面那边看到的就是一条莫名其妙的
    socket 掉线，排查时看不出是哪个字段的哪个路径出的问题。
    """
    raw = (workdir or "").strip()
    workspaces_root = (Path(personal_root) / "workspaces").resolve()
    if not raw.startswith("/"):
        raise WorkdirEscape(
            f"{field} must be an absolute path under {workspaces_root}, got: {raw[:120]!r}",
            "workdir_unsupported",
        )
    try:
        Path(raw).resolve().relative_to(workspaces_root)
    except ValueError as error:
        raise WorkdirEscape(
            f"{field} escapes the operator workspace root {workspaces_root}: {raw[:120]!r}",
            "workdir_escape",
        ) from error


def check_workdir_frame(
    frame: dict[str, Any],
    personal_root: Path | str,
    *,
    fields: Iterable[str],
) -> bool:
    """校验一帧上行消息 ``params`` 里所有工作目录字段（含嵌套）。

    返回是否验过（即这帧是否带工作目录）。不带路径的帧返回 False——桥对它们仍是
    纯中继。只验**入站请求**（带 ``method``）：回给 daemon 的 response 不带路径。
    """
    if not isinstance(frame.get("method"), str):
        return False
    params = frame.get("params")
    if not isinstance(params, dict):
        return False
    return _walk(params, personal_root, frozenset(fields), 0)


def _walk(node: Any, personal_root: Path | str, fields: frozenset[str], depth: int) -> bool:
    if depth > _MAX_DEPTH:
        return False
    checked = False
    if isinstance(node, dict):
        for key, value in node.items():
            if key in fields:
                checked = _check_value(key, value, personal_root) or checked
            if isinstance(value, (dict, list)):
                checked = _walk(value, personal_root, fields, depth + 1) or checked
    elif isinstance(node, list):
        for item in node:
            if isinstance(item, (dict, list)):
                checked = _walk(item, personal_root, fields, depth + 1) or checked
    return checked


def _check_value(field: str, value: Any, personal_root: Path | str) -> bool:
    """一个工作目录字段可以是单个路径串，也可以是路径数组，两种都验。"""
    if isinstance(value, str):
        assert_workdir_within_operator(personal_root, value, field=field)
        return True
    if isinstance(value, list):
        checked = False
        for item in value:
            if isinstance(item, str):
                assert_workdir_within_operator(personal_root, item, field=field)
                checked = True
        return checked
    return False
