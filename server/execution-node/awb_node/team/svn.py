"""团队 SVN 项目（ADR-0039）：员工用自己的 SSH 账号在远程机上 checkout / update 一份工作副本，收尾时收集这次的提交。

全部命令经员工自己的 ssh helper 在远程机上跑（和 ``kwork_ssh`` 是同一条连接、同一份主机清单），节点本机不需要
svn。SVN 的登录用那个远程账号自己的（登录缓存或 svn+ssh 密钥），这里一律 ``--non-interactive``，缺登录就照
SVN 原话报错。输出用 ``--xml`` + ``LC_ALL=C``，和远程机的语言设置无关。
"""

from __future__ import annotations

import hashlib
import re
import shlex
import xml.etree.ElementTree as ET
from typing import Any, Callable

#: checkout / update 一个几 G 的设计库可能要很久
SYNC_TIMEOUT_SEC = 3600.0
QUERY_TIMEOUT_SEC = 300.0
#: 一次运行最多看这么多个新版本、这么多条未提交改动
LOG_LIMIT = 500
STATUS_LIMIT = 200
MAX_OUTPUT_BYTES = 8 * 1024 * 1024
#: 不算「没提交的改动」的工作副本状态
CLEAN_ITEMS = {"normal", "external", "ignored", "none"}

Exec = Callable[..., dict[str, Any]]


class SvnError(Exception):
    pass


def copy_dir_name(workspace: str, employee: str, url: str) -> str:
    """远程机上 ``~/kwork/`` 下的目录名：资源的工作区名 + 员工 + 地址的短哈希。

    带员工：几名员工登记同一个远程账号时也各有一份副本（锁按员工 + 资源，不同员工会同时跑）；
    带地址：资源改了地址就换一份新副本，不动旧的。
    """
    return f"{workspace}-{employee}-{hashlib.sha256(url.encode('utf-8')).hexdigest()[:6]}"


def _run(exec_: Exec, host: str, script: str, *, timeout: float) -> str:
    # helper 的 exec 跑在一个常驻 shell 里：脚本包进 sh -c，set -e 只结束这一次
    res = exec_(host, "sh -c " + shlex.quote("set -e; export LC_ALL=C; " + script), timeout=timeout,
                max_output_bytes=MAX_OUTPUT_BYTES)
    if res.get("exitCode") != 0:
        detail = (str(res.get("stderr") or "") or str(res.get("stdout") or "")).strip()
        raise SvnError(f"svn on {host} failed (exit {res.get('exitCode')}): {detail[-2000:]}")
    return str(res.get("stdout") or "")


def _xml(text: str) -> ET.Element:
    try:
        return ET.fromstring(text.strip())
    except ET.ParseError as e:
        raise SvnError(f"unexpected svn output: {text[:300]!r}") from e


def _revision(info_xml: str) -> int:
    entry = _xml(info_xml).find("entry")
    if entry is None or not str(entry.get("revision") or "").isdigit():
        raise SvnError("svn info returned no revision")
    return int(entry.get("revision") or 0)


def prepare(exec_: Exec, host: str, url: str, workspace: str, employee: str) -> dict[str, Any]:
    """第一次 checkout 到 ``~/kwork/<目录>``，以后 update；返回 ``{path, revision}``（update 之后的版本）。"""
    wc = f'"$HOME"/kwork/{shlex.quote(copy_dir_name(workspace, employee, url))}'
    q = shlex.quote(url)
    out = _run(exec_, host,
               f'wc={wc}; if [ -d "$wc/.svn" ]; then svn update --non-interactive -q "$wc" >&2; '
               f'else mkdir -p "$HOME/kwork"; svn checkout --non-interactive -q {q} "$wc" >&2; fi; '
               'printf "%s\\n" "$wc"; svn info --xml "$wc"', timeout=SYNC_TIMEOUT_SEC)
    path, _, info = out.partition("\n")
    if not path.startswith("/"):
        raise SvnError(f"could not resolve the working copy path on {host}: {path[:200]!r}")
    return {"path": path, "revision": _revision(info)}


def _mentions(message: str, key: str) -> bool:
    return bool(key) and re.search(rf"(?<![A-Za-z0-9]){re.escape(key)}(?![0-9])", message, re.IGNORECASE) is not None


def collect(exec_: Exec, host: str, url: str, path: str, *, start: int, issue_key: str) -> dict[str, Any]:
    """运行结束：开工之后提交的、说明里带任务编号的版本，以及工作副本里还没提交的改动。"""
    q, wc = shlex.quote(url), shlex.quote(path)
    head = _revision(_run(exec_, host, f"svn info --xml --non-interactive {q}", timeout=QUERY_TIMEOUT_SEC))
    revisions: list[dict[str, Any]] = []
    if issue_key and head > start:
        log = _xml(_run(exec_, host, f"svn log --xml --non-interactive -l {LOG_LIMIT} -r {start + 1}:{head} {q}",
                        timeout=QUERY_TIMEOUT_SEC))
        for e in log.findall("logentry"):
            message = e.findtext("msg") or ""
            if _mentions(message, issue_key):
                revisions.append({"revision": int(e.get("revision") or 0), "author": e.findtext("author") or "",
                                  "date": e.findtext("date") or "", "message": message})
    status = _xml(_run(exec_, host, f"svn status --xml {wc}", timeout=QUERY_TIMEOUT_SEC))
    prefix = path.rstrip("/") + "/"
    uncommitted = []
    for e in status.iter("entry"):
        ws = e.find("wc-status")
        if ws is None or ws.get("item") in CLEAN_ITEMS:
            continue
        p = str(e.get("path") or "")
        uncommitted.append(p[len(prefix):] if p.startswith(prefix) else p)
        if len(uncommitted) >= STATUS_LIMIT:
            break
    return {"url": url, "path": path, "revisions": revisions, "uncommitted": uncommitted}

