"""服务端日志的落盘与轮转策略——**全仓唯一一份**。

在这之前 ``server/`` 里没有任何日志初始化：``awb.*`` 只有 ``getLogger`` 没有 handler，
所以 30 多处 ``log.info`` 一条都没输出过。这个模块把根补齐，并定死轮转/保留规则。

## 一条规则管全部：按天切、按天留

**文件名 = ``<归属>-YYYY-MM-DD.<扩展名>``：日期紧跟扩展名，前面是「这份日志归谁」**，
可能是服务角色（``control-plane`` / ``execution-node``），也可能是「账号-子系统」
（``marcus-ccmgr`` / ``marcus-ssh-helper``）。按**北京时间日期**命名（与行内时间戳同一基准，
``grep 2026-09-14`` 拿到的就是那天的行）::

    <data_dir>/logs/<role>-YYYY-MM-DD.log          # 进程日志（control-plane / execution-node）
    <data_dir>/logs/<role>-YYYY-MM-DD.log.1        # 单日超上限时的续卷

daemon 日志（cc-mgr / codex / ssh-helper）由子进程自己 ``open(..., "a")`` 持有 fd，
服务端不能改名它，所以对它们用 logrotate 的 **copytruncate**：跨天时把当前文件复制成
``<子系统>-<日期>.log`` 再清空原文件（append 模式下重新写入落到末尾，安全）。见
:func:`rotate_daemon_log`。daemon 的**当前文件用不带日期的稳定名**（``ccmgr.log``）——
它正被写、跟着日子改名只会让 fd 落空；「归谁」由所在 operator 目录给出，离开目录时
（管理端清单 / 导出）再补上归属段（见 :func:`log_file_name`）。

保留默认 **30 天**（:data:`RETENTION_DAYS`），与客户端本机日志、客户端上报同量级：
全仓就一条心法——「日志按天，找那天的日期」。

## 行格式（改动要同步 ``parse_log_line``）::

    2026-09-14T20:34:56.789+08:00 INFO  awb.rpc op=alice sess=s_9f2 message

- 时间戳固定北京时间、带 ``+08:00``：运维按北京时间找日志；偏移写在行里，跟别的时区的
  时间线也对得上。
- ``op=`` / ``sess=`` 只在上下文里有时出现，由 :mod:`awb_common.log_context` 决定。
- 人类可读是为了 ``docker logs`` 直接看；固定前缀是为了 ``grep 'op=alice'`` 和诊断页能
  程序化过滤，不必上 JSON。

同时写 stdout 和文件：stdout 供 ``docker logs`` 用（容器重建即丢，只是方便镜），
**文件才是事实源**（挂 ``/data`` volume，跨重建留存）。

## 记什么：只留能回答「谁、做了什么、成没成」的行

日志的价值在于每行都能拿来看，所以判据是**这行能不能推进排查**，不是「多记无害」：

- **访问日志只留失败**（状态码 >= ``ACCESS_LOG_MIN_STATUS``）。成功往返（``POST /rpc 200``）
  量大、恒定，且连调的是哪个方法都没有；真正失败的那几行才要留。
- **第三方库的 INFO 不是我们的信号**（``watchfiles`` 的文件变更、``websockets`` 的握手），
  一律丢掉，见 ``LibraryNoiseFilter``。``uvicorn.error`` 刻意**不**丢：它带 WS 握手行，
  那是排查会话异常要用的可见性；其中零信息的填充行（``connection open``、``Waiting for
  application …``）由 ``FillerMessageFilter`` 按整条精确匹配单独摘掉。
- **周期性心跳式输出降 debug**：``cc-mgr bridge perf`` 每 30 秒一份快照、订阅用量在网关
  模式下的恒定「不可用」，都是「没变化也有输出」，留 INFO 只会把真信号淹掉。
- 成功路径上值得留的少数几条（谁登录了、哪个 RPC 失败、daemon 起了停了）由应用层按自己
  的语义补——那里才知道 operator / 方法名 / 成败原因，访问层答不出来。
"""

from __future__ import annotations

import logging
import os
import re
import sys
import time
from pathlib import Path
from typing import Any, Iterator

from awb_common import log_context

#: 日志的时区：北京时间（UTC+8，没有夏令时，固定偏移即可）。按天切文件、文件名里的日期、
#: 行内时间戳、保留期截止日都按它算。
LOG_UTC_OFFSET_SECONDS = 8 * 3600
LOG_UTC_OFFSET = "+08:00"

#: 保留天数。客户端本机日志与客户端上报也是 30 天，这里对齐。
RETENTION_DAYS = 30

#: 单日单文件大小上限。超过就滚到 ``.1`` / ``.2`` —— 防日志风暴撑爆 /data volume。
MAX_BYTES_PER_DAY = 32 * 1024 * 1024

#: 单日最多续卷数。写满这么多就封顶：最后一份也写满后不再落盘，一天的总量因此有上界。
MAX_DAILY_BACKUPS = 3

#: 不记入访问日志的路径：健康检查与心跳是平台自己每几秒一次的轮询，属于噪声。
NOISE_PATHS = frozenset({"/health", "/ready", "/node/heartbeat"})

#: 访问日志只记状态码 **>= 这个值** 的请求。
#:
#: 正常往返（``/rpc`` 一次调用一行、控制台刷新一次静态资源一行）不是信号：它们恒定、
#: 量大，且答不出「谁、做了什么」——``POST /rpc 200`` 连调的是哪个方法都没有。实测一天
#: 单节点 1708 行访问日志里 1699 行是这种 2xx，把真正的失败埋在下面。失败（4xx/5xx）
#: 才是要看的东西，所以只留那些；成功路径的「谁、做了什么」由各 RPC 入口按需补。
ACCESS_LOG_MIN_STATUS = 400

#: 不是我们的信号的第三方 logger，其 INFO 一律丢掉（WARNING 起照留）。
#:
#: - ``watchfiles``：每次文件批量变更一行（``N changes detected``），与业务无关；
#: - ``websockets``：握手噪声，独立使用该库时才会走这个 logger 名。
#:
#: **刻意不含 ``uvicorn.error``**：它带 WS 握手行（``"WebSocket /cc-mgr" [accepted]``），
#: 那是「客户端什么时候挂上来的」的唯一记录，会话异常的排查正要靠它，且 URL 里带
#: ``?token=``、必须经脱敏落盘而不是一丢了之。真正无用的只有它那几行零信息填充，
#: 交给 :data:`FILLER_MESSAGES` 按整条精确匹配摘，不必整类丢掉。
NOISY_LIBRARY_LOGGERS = ("watchfiles", "websockets")

#: 消息级噪声：**精确匹配**整条的填充行，丢掉。只列真正零信息的那些。
#:
#: - ``connection open``：``websockets`` 库经 ``uvicorn.error`` 发出的传输层行，与紧邻的
#:   ``"WebSocket /cc-mgr" [accepted]``（uvicorn 自己那行，带路径与来源）**信息完全重复**，
#:   而后者才是排查要看的。
#: - ``Waiting for application startup.`` / ``...shutdown.``：uvicorn 的阶段标记，前后两句
#:   （``Started server process`` / ``Finished server process``）已经表达了同一件事。
#:
#: 只按整条消息相等来判：前缀匹配之类会把「消息里恰好含这个词」的正常日志一起吞掉。
FILLER_MESSAGES = frozenset(
    {
        "connection open",
        "Waiting for application startup.",
        "Waiting for application shutdown.",
    }
)

#: 解析一行日志用的正则，与 AwbFormatter 的格式一一对应。
_LOG_LINE_RE = re.compile(
    r"^(?P<ts>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}) "
    r"(?P<level>[A-Z]+) +"
    r"(?P<logger>\S+) "
    r"(?:op=(?P<operator>\S+) )?"
    r"(?:sess=(?P<session>\S+) )?"
    r"(?P<msg>.*)$"
)

#: ``<role>-YYYY-MM-DD.log`` 或 ``<role>-YYYY-MM-DD.log.<n>``。
_DAILY_NAME_RE = re.compile(r"^(?P<stem>.+?)-(?P<date>\d{4}-\d{2}-\d{2})\.log(?:\.(?P<seq>\d+))?$")

#: daemon 归档 ``<stem>-YYYY-MM-DD.log``。
_DAILY_ARCHIVE_RE = re.compile(r"^.+-(?P<date>\d{4}-\d{2}-\d{2})\.log$")

#: 三个 per-operator daemon 的落盘约定：**子系统名 → operator 目录下的子目录**。
#: 子系统名同时是归档主干（``ccmgr-<日期>.log``）与管理端展示的分类名，写它的人（三个
#: daemon）与读它的人（清单 / 归档 / 保留清理）都从这里取，不各写一份字面量。
DAEMON_SUBSYSTEMS: tuple[tuple[str, str], ...] = (
    ("ccmgr", "ccmgr"),
    ("codex", "codex"),
    ("ssh-helper", "ssh"),
)

#: 凭证类参数的脱敏规则。日志既落盘又进管理端页面，而请求里带的凭证会跟着 URL
#: 进日志（典型是 WS 的 ``?token=<JWT>``：节点票是有效凭证）。
_SECRET_PATTERNS = (
    re.compile(r"(?i)(token|access_token|api_?key|secret|password)=([^&\s\"']+)"),
    re.compile(r"Bearer\s+[A-Za-z0-9._\-]+"),
)

_FORMAT = "%(asctime)s %(levelname)s %(name)s %(context_prefix)s%(message)s"


def redact_secrets(text: str) -> str:
    def _mask(match: re.Match[str]) -> str:
        if match.re.pattern.startswith("Bearer"):
            return "Bearer <redacted>"
        return f"{match.group(1)}=<redacted>"

    out = text
    for pattern in _SECRET_PATTERNS:
        out = pattern.sub(_mask, out)
    return out


class AwbFormatter(logging.Formatter):
    """北京时间毫秒时间戳 + 固定前缀 + operator/session 关联键。"""

    default_time_format = "%Y-%m-%dT%H:%M:%S"

    def formatTime(self, record: logging.LogRecord, datefmt: str | None = None) -> str:  # noqa: N802
        base = time.strftime(self.default_time_format, _log_struct(record.created))
        return f"{base}.{int(record.msecs):03d}{LOG_UTC_OFFSET}"

    def format(self, record: logging.LogRecord) -> str:
        ctx = ""
        operator = getattr(record, "operator", None)
        session = getattr(record, "session", None)
        if operator:
            ctx += f"op={operator} "
        if session:
            ctx += f"sess={session} "
        record.context_prefix = ctx
        return super().format(record)


class ContextFilter(logging.Filter):
    """把 contextvar 里的 operator/session 挂到 record 上，并脱敏消息里的凭证。

    脱敏放在 filter 而不是 formatter：所有 handler 共用同一条 record，只要改一次
    ``record.msg`` / ``args``（而不是格式化后的字符串），stdout 与文件两条路都干净。
    """

    def filter(self, record: logging.LogRecord) -> bool:
        if not getattr(record, "operator", None):
            record.operator = log_context.current_operator()
        if not getattr(record, "session", None):
            record.session = log_context.current_session()
        # 先按最终文本脱敏：格式串里的 %s 由 args 填，分开脱会漏掉拼进来的凭证。
        try:
            rendered = record.getMessage()
        except Exception:  # noqa: BLE001 — 参数对不上时不要因为脱敏把日志搞没
            return True
        redacted = redact_secrets(rendered)
        if redacted != rendered:
            record.msg = redacted
            record.args = ()
        return True


def _is_noisy_logger(name: str) -> bool:
    return any(name == prefix or name.startswith(f"{prefix}.") for prefix in NOISY_LIBRARY_LOGGERS)


class LibraryNoiseFilter(logging.Filter):
    """丢掉第三方库的 INFO 以下记录（见 :data:`NOISY_LIBRARY_LOGGERS`），WARNING 起照留。

    挂在 **handler** 上而不是设 logger 级别：``uvicorn.run()`` 在起服时会按自己的
    ``log_level`` 重新 ``setLevel`` 掉 ``uvicorn.error`` / ``uvicorn.access``，任何写在
    ``configure_logging`` 里的级别都会被覆盖回 INFO。handler 上的 filter 不归 uvicorn 管，
    是唯一能稳定生效的位置（``Logger.callHandlers`` 会逐个询问祖先 handler 的 filter，
    所以经 propagate 上来的记录一样过得了这道闸）。
    """

    def filter(self, record: logging.LogRecord) -> bool:
        if record.levelno >= logging.WARNING:
            return True
        return not _is_noisy_logger(record.name)


class FillerMessageFilter(logging.Filter):
    """丢掉 :data:`FILLER_MESSAGES` 里那些**整条零信息**的填充行。

    按渲染后的整条消息精确比对，不做前缀/包含匹配——后者会把「消息里恰好含这个词」
    的正常日志一起吞掉。这些行来自 uvicorn / websockets 库，我们自己的代码不产这些串
    （有单测钉住，见 test_logging_setup 的 FillerMessageFilterTests）。
    """

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            rendered = record.getMessage()
        except Exception:  # noqa: BLE001 — 渲染不出来时交给下游（不要因噪声过滤吃日志）
            return True
        return rendered not in FILLER_MESSAGES


class AccessLogFilter(logging.Filter):
    """访问日志只留「不正常」的请求：状态码 >= :data:`ACCESS_LOG_MIN_STATUS`。

    uvicorn 的访问 logger（``uvicorn.access``）把请求行放在 ``record.args``
    （``client_addr, method, full_path, http_version, status_code``）。

    为什么不是「留边缘端点」那种白名单：路径名单要跟着路由改，改漏一个新端点就悄悄
    丢信号；而「成功的请求不值得记、失败的才值得」是一条不需要维护的判据。成功路径里
    真值得留的那几条（谁登录了、哪个 RPC 失败了）由应用层按自己的语义补，那里才知道
    operator / 方法名。

    ``NOISE_PATHS`` 无论状态码一律丢：它们是平台自己每几秒一次的轮询，真出问题会体现为
    容器不健康，不需要每次失败都刷一行。
    """

    def filter(self, record: logging.LogRecord) -> bool:
        args = record.args
        if not isinstance(args, tuple) or len(args) < 5:
            return True
        path = str(args[2]).split("?", 1)[0]
        if path in NOISE_PATHS:
            return False
        try:
            status = int(args[4])
        except (TypeError, ValueError):
            # 形状不是预期的访问记录（uvicorn 换过格式）：宁可留下，不要吞掉未知的东西。
            return True
        return status >= ACCESS_LOG_MIN_STATUS


def _log_struct(stamp: float) -> time.struct_time:
    return time.gmtime(stamp + LOG_UTC_OFFSET_SECONDS)


def log_date(stamp: float | None = None) -> str:
    """某个时刻（缺省为现在）在北京时间是哪一天，``YYYY-MM-DD``。日志按天的唯一口径。"""
    return time.strftime("%Y-%m-%d", _log_struct(stamp if stamp is not None else time.time()))


def log_dir(source: Any) -> Path:
    data_dir = Path(source) if isinstance(source, (str, Path)) else Path(source.data_dir)
    return data_dir / "logs"


def log_file_path(source: Any, owner: str, *, date: str | None = None) -> Path:
    """某天的进程日志路径；``date`` 缺省为**今天**（北京时间）。

    ``owner`` 是 :func:`log_owner` 给出的归属段（控制面是角色名，节点是 node_id）。
    只给测试与工具用——运行时写哪一份由 :class:`DailyFileHandler` 自己按天决定。
    """
    return log_dir(source) / f"{owner}-{date or log_date()}.log"


def daemon_state_dir(state_root: Any, subsystem: str) -> Path:
    """某个 daemon 在 operator ``state/`` 下的目录（``state/ccmgr`` / ``state/ssh`` …）。"""
    for name, subdir in DAEMON_SUBSYSTEMS:
        if name == subsystem:
            return Path(state_root) / subdir
    raise KeyError(f"unknown daemon subsystem: {subsystem}")


def daemon_current_log(state_root: Any, subsystem: str) -> Path:
    """某个 daemon 正在写的那份日志（``state/<子系统>/<子系统>.log``，不带日期）。"""
    return daemon_state_dir(state_root, subsystem) / f"{subsystem}.log"


def log_file_name(owner: str, date: str, *, subsystem: str = "", ext: str = "log") -> str:
    """规范文件名：``<归属>-<日期>.<扩展名>``，其中归属可以是复合词。

    - 平台自己的进程：归属就是角色 —— ``control-plane-2026-09-15.log``。
    - 账号的东西：归属是「账号-子系统」 —— ``marcus-ccmgr-2026-09-15.log``、
      ``marcus-client-AB23-CD45-2026-09-15.jsonl``。一个账号有多个 daemon，
      光写账号名区分不开。

    盘上的名字只对**正在写它的进程**负责——daemon 当前文件不带日期（跟着日子改名会甩掉
    fd），归档用的是子系统主干。文件一旦离开它的目录（管理端清单 / 导出 zip），「归谁」
    就只剩文件名能说明，所以由这里统一补齐，而不是沿用盘上的名字。
    """
    prefix = f"{owner}-{subsystem}" if subsystem else owner
    return f"{prefix}-{date}.{ext}"


def normalize_level(raw: str | int | None) -> int:
    if isinstance(raw, int):
        return raw
    name = str(raw or "info").strip().upper()
    level = logging.getLevelName(name)
    return level if isinstance(level, int) else logging.INFO


def parse_log_line(line: str) -> dict[str, str] | None:
    """把一行日志拆成 ts/level/logger/operator/session/msg。

    不符合格式的行（Traceback 续行、别的进程混进同一文件）返回 None，
    调用方按「上一行的续行」处理。
    """
    match = _LOG_LINE_RE.match(line.rstrip("\n"))
    if not match:
        return None
    groups = match.groupdict()
    return {
        "ts": groups["ts"],
        "level": groups["level"],
        "logger": groups["logger"],
        "operator": groups["operator"] or "",
        "session": groups["session"] or "",
        "msg": groups["msg"],
    }


def parse_daily_name(name: str) -> str | None:
    """从 ``<归属>-YYYY-MM-DD.log[.n]`` 取出日期；不是这个形状返回 None。"""
    match = _DAILY_NAME_RE.match(name)
    return match.group("date") if match else None


def _safe_fragment(raw: str) -> str:
    """把名字段（node_id / 用户名）洗成可以进文件名的形状。"""
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "_", str(raw or "")).strip("._-")
    return cleaned or "unknown"


def log_owner(settings: Any, role: str) -> str:
    """进程日志文件名里的**归属**段——这份日志是谁写的。

    控制面就是 ``control-plane``；执行节点用**自己的 node_id**，因为多个节点跑同一个
    角色名，都写 ``execution-node-<日期>.log`` 的话，只看文件名分不出是哪台机器的。
    """
    node_id = str(getattr(settings, "node_id", "") or "").strip()
    if role == "execution-node" and node_id:
        return _safe_fragment(node_id)
    return _safe_fragment(role)


class DailyFileHandler(logging.Handler):
    """按天写 ``<归属>-YYYY-MM-DD.log``；单日超上限滚 ``.N``；跨天与滚动时清过期文件。

    自己管文件而不是用 ``TimedRotatingFileHandler``：后者按**写入时刻**切，且保留是
    「份数」不是「天数」，与我们要的「按天、按天留 30 天」不是一回事。
    """

    def __init__(
        self,
        directory: Path,
        owner: str,
        *,
        retention_days: int = RETENTION_DAYS,
        max_bytes_per_day: int = MAX_BYTES_PER_DAY,
        max_daily_backups: int = MAX_DAILY_BACKUPS,
        now: Any = None,
    ) -> None:
        super().__init__()
        self.directory = Path(directory)
        self.owner = owner
        self.retention_days = retention_days
        self.max_bytes_per_day = max_bytes_per_day
        self.max_daily_backups = max_daily_backups
        self._now = now or time.time  # 注入时钟以便测试跨天
        self._stream = None
        self._date: str | None = None
        self._seq = 0
        self._capped = False  # 当天最后一卷也写满：封顶，不再落盘

    # ---- 生命周期

    def _path_for(self, date: str, seq: int) -> Path:
        suffix = "" if seq == 0 else f".{seq}"
        return self.directory / f"{self.owner}-{date}.log{suffix}"

    def _open(self, date: str, seq: int) -> None:
        # 跨天换文件可能发生在降了权的 RPC 线程里；日志目录是 root 0700。
        from awb_common.fs_identity import as_root

        with as_root():
            self._open_as_root(date, seq)

    def _open_as_root(self, date: str, seq: int) -> None:
        self._close()
        self.directory.mkdir(parents=True, exist_ok=True)
        path = self._path_for(date, seq)
        self._stream = open(path, "a", encoding="utf-8")
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
        self._date, self._seq = date, seq

    def _close(self) -> None:
        if self._stream is not None:
            try:
                self._stream.close()
            except Exception:  # noqa: BLE001
                pass
        self._stream = None

    def close(self) -> None:  # type: ignore[override]
        self._close()
        super().close()

    def _ensure(self, stamp: float) -> bool:
        """确保当前文件可写，返回这条记录能不能落盘。

        跨天：重新从 seq 0 开始（即使旧文件本身已经写满，下一次 _ensure 会按实际大小
        重新滚动，同日重启以 append 打开已满文件也是走这条路径，不会无限增长）。
        同一天：超过单份上限就滚下一卷；连最后一卷也写满，封顶——不再落盘，一天的
        总量因此有上界，只留一行提示，后续记录改走 stderr。
        """
        date = log_date(stamp)
        if self._date != date:
            self._open(date, 0)
            self._capped = False
            prune_daily_logs(self.directory, self.owner, retention_days=self.retention_days, now=stamp)
            return True
        if self._capped:
            return False
        try:
            size = self._stream.tell() if self._stream is not None else 0
        except (OSError, ValueError):
            size = 0
        if size < self.max_bytes_per_day:
            return True
        if self._seq < self.max_daily_backups:
            self._open(date, self._seq + 1)
            return True
        self._capped = True
        if self._stream is not None:
            marker = time.strftime("%Y-%m-%dT%H:%M:%S", _log_struct(stamp)) + f".000{LOG_UTC_OFFSET}"
            try:
                self._stream.write(f"{marker} WARN  awb.logging_setup {date} 日志已达单日上限，后续记录只进 stderr\n")
                self._stream.flush()
            except OSError:
                pass
        return False

    def emit(self, record: logging.LogRecord) -> None:
        try:
            if not self._ensure(record.created):
                return
            if self._stream is None:
                return
            self._stream.write(self.format(record) + "\n")
            self._stream.flush()
        except Exception:  # noqa: BLE001 — 日志写失败不该拖垮进程
            self.handleError(record)


def _dir_owner(directory: Path) -> tuple[int, int] | None:
    chown = getattr(os, "chown", None)
    if chown is None:
        return None
    try:
        stat = directory.stat()
    except OSError:
        return None
    return (stat.st_uid, stat.st_gid)


def _apply_owner(path: Path, owner: tuple[int, int] | None) -> None:
    if owner is None:
        return
    chown = getattr(os, "chown", None)
    if chown is None:
        return
    try:
        chown(path, owner[0], owner[1])
        os.chmod(path, 0o600)
    except OSError:
        pass


def prune_daily_logs(directory: Path, owner: str, *, retention_days: int = RETENTION_DAYS, now: Any = None) -> int:
    """删掉 ``<归属>-<日期>.log[.n]`` 里日期早于保留窗口的份。返回删除数。"""
    stamp = now if now is not None else time.time()
    if callable(stamp):
        stamp = stamp()
    cutoff = log_date(float(stamp) - retention_days * 86400)
    removed = 0
    try:
        entries = list(Path(directory).iterdir())
    except OSError:
        return 0
    for entry in entries:
        if not entry.is_file():
            continue
        date = parse_daily_name(entry.name)
        if date is None or not entry.name.startswith(f"{owner}-"):
            continue
        if date >= cutoff:
            continue
        try:
            entry.unlink()
            removed += 1
        except OSError:
            continue
    return removed


def _remove_awb_handlers(root: logging.Logger) -> None:
    """卸掉本模块装的 handler 并 close。

    close 是必须的：文件 handler 不关会占着 fd，Windows 上文件删不掉、Linux 上
    reconfigure 时旧 fd 泄漏。
    """
    for handler in [h for h in list(root.handlers) if getattr(h, "_awb_handler", False)]:
        root.removeHandler(handler)
        try:
            handler.close()
        except Exception:  # noqa: BLE001
            pass


def reset_logging() -> None:
    """测试与热重配用：卸掉本模块装的 handler，不改 root 级别。"""
    _remove_awb_handlers(logging.getLogger())


def configure_logging(settings: Any, role: str, *, force: bool = False) -> None:
    """配置 root logger。幂等：重复调用只替换本模块装的 handler。

    文件名里的归属取 :func:`log_owner`（节点用 node_id），所以每个进程只往**自己那份**
    文件写，不再是一个角色名多个进程抢同一个文件。
    """
    level = normalize_level(getattr(settings, "log_level", None))
    retention = int(getattr(settings, "log_retention_days", RETENTION_DAYS) or RETENTION_DAYS)

    root = logging.getLogger()
    root.setLevel(level)
    _remove_awb_handlers(root)

    formatter = AwbFormatter(_FORMAT)
    context_filter = ContextFilter()
    content_filters = (LibraryNoiseFilter(), FillerMessageFilter())

    stream = logging.StreamHandler(sys.stderr)
    stream.setFormatter(formatter)
    stream.addFilter(context_filter)
    for noise_filter in content_filters:
        stream.addFilter(noise_filter)
    stream._awb_handler = True  # type: ignore[attr-defined]
    root.addHandler(stream)

    directory = log_dir(settings)
    try:
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(directory, 0o700)
        owner = log_owner(settings, role)
        file_handler = DailyFileHandler(directory, owner, retention_days=retention)
        file_handler.setFormatter(formatter)
        file_handler.addFilter(context_filter)
        for noise_filter in content_filters:
            file_handler.addFilter(noise_filter)
        file_handler._awb_handler = True  # type: ignore[attr-defined]
        root.addHandler(file_handler)
    except OSError:
        # 落盘失败不该让整个服务起不来：stdout 那条路还在，照样能从 docker logs 看。
        logging.getLogger("awb.logging").warning(
            "file log handler unavailable at %s; stdout only", directory
        )

    # uvicorn 只在自己那三个 logger 上装 handler；让它们汇进 root，
    # 免得启动横幅/访问日志与 awb.* 两种格式并存。
    for name in ("uvicorn", "uvicorn.error", "uvicorn.access", "awb"):
        logger = logging.getLogger(name)
        logger.handlers = []
        logger.propagate = True
    # 访问日志只留失败：2xx 是机器之间的正常往返，量大且答不出「谁做了什么」。
    # 直接赋值（而不是 addFilter）保证重复 configure 时不会叠加同一道闸。
    logging.getLogger("uvicorn.access").filters = [AccessLogFilter()]

    _ = force  # 保留参数以显式表达「强制重配」，当前实现本就无条件重配


# ────────────────────────────── daemon 日志轮转 ──────────────────────────────

def rotate_daemon_log(
    path: Path,
    *,
    retention_days: int = RETENTION_DAYS,
    now: Any = None,
) -> Path | None:
    """把「昨天及更早」写下的 daemon 当前日志归档成 ``<子系统>-<日期>.log`` 并清空原文。

    归档主干取当前文件的主干：现行命名下当前文件就叫 ``<子系统>.log``（``ccmgr.log``、
    ``ssh-helper.log``），主干天然是子系统名，不必再传。

    daemon 用自己的 fd ``open(..., "a")`` 持续写，服务端不能改名它（改了它还在写旧
    inode），所以用 copytruncate。append 模式下清空后新写入自动落到文件末尾，不需要
    daemon 配合。复制与清空之间理论上有极小窗口丢行 —— 与 logrotate 同一代价。

    当天（北京时间）仍在写的文件不动，返回 None；归档了则返回归档路径。同日已有归档
    （daemon 跨天重启过）时不再覆盖，只清空当前文件续写。
    """
    path = Path(path)
    try:
        stat = path.stat()
    except OSError:
        return None
    if stat.st_size == 0:
        return None
    stamp = now if now is not None else time.time()
    if callable(stamp):
        stamp = stamp()
    content_date = log_date(stat.st_mtime)
    if content_date >= log_date(float(stamp)):
        return None  # 还是今天写的，留着
    archive = path.with_name(f"{path.stem}-{content_date}{path.suffix}")
    if not archive.exists():
        try:
            archive.write_bytes(path.read_bytes())
        except OSError:
            return None
        # 归档必须跟原文件同属主：服务端以 root 写，不 chown 的话 operator 读不了
        # 自己的日志（隔离要求 operator 对 state 下的文件可读写）。权限沿用 0600。
        _apply_owner(archive, _dir_owner(path.parent))
    try:
        with open(path, "r+b") as fh:
            fh.truncate(0)
    except OSError:
        return None
    return archive


def prune_daemon_logs(directory: Path, *, retention_days: int = RETENTION_DAYS, now: Any = None) -> int:
    """删掉 daemon 归档里日期早于保留窗口的 ``<stem>-<日期>.log``。

    ``<stem>-<日期>.log`` 与进程日志的 ``<role>-<日期>.log`` 同形，但这里只处理
    传入目录下的文件——调用方按 ``state/<子系统>/`` 逐个传。
    """
    directory = Path(directory)
    if not directory.is_dir():
        return 0
    stamp = now if now is not None else time.time()
    if callable(stamp):
        stamp = stamp()
    cutoff = log_date(float(stamp) - retention_days * 86400)
    removed = 0
    for entry in directory.glob("*.log"):
        if not entry.is_file():
            continue
        match = _DAILY_ARCHIVE_RE.match(entry.name)
        if not match or match.group("date") >= cutoff:
            continue
        try:
            entry.unlink()
            removed += 1
        except OSError:
            continue
    return removed
