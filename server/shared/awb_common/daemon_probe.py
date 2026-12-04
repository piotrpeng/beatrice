"""跨引擎共用:探一个 unix socket 上是不是真有 daemon 在应答。

Claude(cc-mgr)与 Codex 各有一个每 operator 一份的 daemon,`ensure_daemon()`
判"没在跑"就会 SIGTERM 现有进程再重新 spawn 一个——这个决定的爆炸半径是
**整个 operator 的 daemon**,不是"这一条连接"：daemon 上挂着的其它会话/连接
（另一个 tab、正在跑的会话）会跟着一起被杀。

单次 0.4s connect 探活在两处（ccmgr.py、codex_host.py）都用过，之前各自只探
一次：daemon 事件循环恰好在忙(比如正在处理另一条会话的 kill/interrupt)时,
这一次探测偶然超时就会被判"没在跑",进而牵连杀掉同一个 operator 下所有活
着的会话——这正是"会话数到上限时新建会话反而把别的会话/自己都断开"的根因
之一。``unix_socket_alive`` 补几次重试再判死,把"daemon 忙一瞬间"和"daemon
真的没了"分开;但重试预算就 1 秒多——daemon 真忙得更久(大会话 kill、GC、
磁盘慢)照样会被这层挡不住的探测判死。``pgrep_pids`` + ``wait_for_socket_alive``
是第二道闸:socket 连不上时先看**进程**还在不在,进程还在就按更宽的预算
(默认 10s)接着等 socket 恢复,而不是立刻套用"没在跑"那套杀掉重建的逻辑。

"连得上"不等于"活着":daemon 被 SIGKILL 之后、进程还没退干净前,内核照样替它
完成 connect,握手却只等到 EOF(lab O-02 实测,``pkill -9`` 后紧跟着的新会话就
撞上这个窗口,codex 桥接报 ``did not receive a valid HTTP response``)。所以探活要
发一段引擎自己的开场白(``hello``),读到对端回的字节才算活;两个引擎各传自己的。
"""

from __future__ import annotations

import socket
import subprocess
import time
from collections.abc import Callable
from pathlib import Path

# 单次探测超时。总预算 = attempts * (timeout + backoff)，默认约 1.2s——
# 比一次 query/start 的 RPC 超时短得多，不会让新建会话感觉变慢。
_PROBE_TIMEOUT_SEC = 0.4
_PROBE_ATTEMPTS = 3
_PROBE_BACKOFF_SEC = 0.15


def unix_socket_alive(
    sock: Path,
    *,
    hello: bytes,
    attempts: int = _PROBE_ATTEMPTS,
    timeout: float = _PROBE_TIMEOUT_SEC,
    backoff: float = _PROBE_BACKOFF_SEC,
) -> bool:
    """探这个 unix socket 上的 daemon 是否在应答:connect 后发 ``hello``,读到
    对端回的第一个字节才算活,读到 EOF / 超时都算没活。

    真没有监听者时 ``connect()`` 立刻失败（``ECONNREFUSED``/``ENOENT``），重试
    对这种情况没有代价——真死的判定不会被拖慢。只有"暂时没答上"（daemon 事件
    循环正忙）才吃到重试的好处。
    """
    if not sock.exists():
        return False
    for attempt in range(attempts):
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
                conn.settimeout(timeout)
                conn.connect(str(sock))
                conn.sendall(hello)
                if conn.recv(1):
                    return True
        except OSError:
            pass
        if attempt < attempts - 1:
            time.sleep(backoff)
    return False


def pgrep_pids(pattern: str, *, timeout: float = 5.0) -> list[int]:
    """按命令行子串找存活 pid——``ensure_daemon`` 系两处"按命令行找残留 daemon"
    (旧版 ``_kill_stale_daemons``)本就用的同一套 ``pgrep -f``,这里抽出来给
    "判断 daemon 进程是否还活着"共用,口径不漂。

    ``pgrep`` 本身跑不起来/超时都当**没有候选**——调用方据此决定"杀掉重建"还是
    "再等等",两种场景都不该因为 pgrep 自己出错而误判成对方。
    """
    try:
        out = subprocess.run(
            ["pgrep", "-f", pattern],
            capture_output=True,
            text=True,
            timeout=timeout,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    if out.returncode != 0 or not out.stdout.strip():
        return []
    pids: list[int] = []
    for pid_str in out.stdout.split():
        try:
            pids.append(int(pid_str))
        except ValueError:
            continue
    return pids


def wait_for_socket_alive(
    sock: Path,
    *,
    hello: bytes,
    process_alive: Callable[[], bool],
    budget_s: float,
    poll_interval_s: float = 0.3,
) -> tuple[bool, float]:
    """已经确认 daemon **进程**还活着、只是 socket 一时不应答时,在 ``budget_s``
    秒内轮询到它恢复。返回 ``(是否等到, 实际等了多久)``——等到了调用方直接放行
    复用这个 daemon,不必走"杀掉重建"那条本该只留给真死场景的路径。

    进程中途没了(``process_alive()`` 为假)就立刻返回没等到:被 SIGKILL 的
    daemon 在退干净之前还能被查到,不能因此把整份预算等满才重建。

    每次探测只探一次（``attempts=1``）：轮询本身就是重试，``unix_socket_alive``
    自带的短重试在这里会重复消耗预算。
    """
    start = time.monotonic()
    deadline = start + budget_s
    while True:
        if unix_socket_alive(sock, hello=hello, attempts=1):
            return True, time.monotonic() - start
        remaining = deadline - time.monotonic()
        if remaining <= 0 or not process_alive():
            return False, time.monotonic() - start
        time.sleep(min(poll_interval_s, remaining))
