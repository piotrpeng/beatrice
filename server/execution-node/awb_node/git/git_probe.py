"""以 operator 身份运行 git 探针的唯一入口。

Server 进程跑在 root 上（自动供给模型要建 Linux 用户、chown 目录树、再 setuid
降到 operator 起 Claude）。但 git 探针跑的是 **operator 自己的仓库**，仓库里的
``.git/config`` 由用户和 Claude 完全掌控，而 git 会执行其中若干配置项
（``core.fsmonitor``、``core.sshCommand``、``diff.*.textconv``、alias 等）。root
身份跑 git 等于把工作区里的一句配置变成 root 执行——git 自己的 dubious ownership
保护本来挡这一手，但探针需要 ``safe.directory`` 才能应付混合属主的导入目录，
那道保护也就没了。

所以这里做两件事，三处 git 探针（文件树装饰 / worktree / 评审证据）都走这一个口子：

1. **降权**：子进程 setuid 到 operator 的 uid/gid 再 exec。拿不到身份或平台没有
   ``setuid``（非 POSIX 的单测）时不降权——那些场景本来也没有多租户边界。
2. **环境白名单**：从零构造 env，不复制 Server 的环境变量。此前用
   ``os.environ.copy()``，等于把 ``AWB_MYSQL_*`` / ``AWB_ADMIN_TOKEN`` 一起交给
   子进程；isolation 给 Claude 子进程早就是白名单，这里对齐同一口径。

``safe.directory`` 仍然是 ``*``：降权之后运行身份与仓库属主一致，这个开关不再是
安全相关的——operator 在自己的 gitconfig 里本来也能写。它留着只为混合属主的导入
目录（root 解包、随后 chown）不报 dubious ownership。
"""

from __future__ import annotations

import os
import subprocess
from pathlib import Path
from typing import Any, Callable

# 传给 git 子进程的环境变量白名单。只放 git 找得到自己、输出可解析所必需的那几个；
# 其余一律不带（deny-by-default，新增前先问「git 少了它会怎样」）。
GIT_ENV_PASSTHROUGH = ("PATH", "GIT_EXEC_PATH", "GIT_TEMPLATE_DIR", "LANG", "LC_ALL", "TZ")


def drop_privileges_preexec(
    uid: int | None,
    gid: int | None,
) -> Callable[[], None] | None:
    """构造把子进程降到 operator uid/gid 的 ``preexec_fn``。

    拿不到 operator 身份、或平台没有 ``setuid``（非 POSIX 单测）时返回 ``None``，
    子进程沿用 Server 自身身份。
    """
    if uid is None or gid is None or not hasattr(os, "setuid"):
        return None
    target_uid = int(uid)
    target_gid = int(gid)

    def _drop() -> None:  # pragma: no cover - child process
        os.setgid(target_gid)
        try:
            os.setgroups([target_gid])
        except (AttributeError, OSError):
            pass
        os.setuid(target_uid)

    return _drop


def git_env(extra: dict[str, str] | None = None) -> dict[str, str]:
    """git 子进程的环境：白名单 + 进程级 git 配置。

    ``HOME`` 不带（宿主 gitconfig 的 ``core.autocrlf`` 之类不该渗进 operator 的
    仓库），``GIT_TERMINAL_PROMPT=0`` 保证任何要凭证的操作直接失败而不是挂住。
    """
    env = {key: os.environ[key] for key in GIT_ENV_PASSTHROUGH if os.environ.get(key) is not None}
    env["GIT_CONFIG_COUNT"] = "1"
    env["GIT_CONFIG_KEY_0"] = "safe.directory"
    env["GIT_CONFIG_VALUE_0"] = "*"
    env["GIT_TERMINAL_PROMPT"] = "0"
    if extra:
        env.update(extra)
    return env


def run_git(
    root: Path | str,
    args: list[str] | tuple[str, ...],
    *,
    uid: int | None,
    gid: int | None,
    timeout: float,
    stdin: bytes | None = None,
    text: bool = False,
    extra_env: dict[str, str] | None = None,
) -> subprocess.CompletedProcess[Any]:
    """在 ``root`` 里以 operator 身份跑一条 git 命令。不抛非零退出，由调用方判。"""
    return subprocess.run(
        ["git", *args],
        cwd=str(root),
        input=stdin.decode() if (stdin is not None and text) else stdin,
        capture_output=True,
        text=text,
        timeout=timeout,
        env=git_env(extra_env),
        preexec_fn=drop_privileges_preexec(uid, gid),
        check=False,
    )
