"""turns 表：记账写入与用量报表。

读取分两层（A1）：保留窗口之外的封闭日只剩三张日汇总表（``usage_daily`` /
``usage_turn_group_days`` / ``usage_session_days``，由 ``store/usage_compaction.py``
生成），窗口内仍是 raw ``turns``。所有报表按「汇总（day < 保留窗口前沿）∪ raw
（day >= 保留窗口前沿）」互斥合并——compactor 在单事务里「写汇总 + 删当日明细」，
同一日期段绝不在两侧同时出现，累计口径与全量扫 raw 一致；数值列两侧相加，
轮次/会话数按各自的去重规则回补（见各查询处注释）。**不按高水位切**：高水位是
compactor 的节点级续跑指针，账号迁移把汇总搬到目标节点后它可能不匹配，按它截断
会让导入行读不到。

记账写入（A2）：``session_id`` 是唯一鉴权关联——用户对话必须解析到该 operator
名下真实存在的会话行，绑定不到直接拒绝，不再做 title 扫描 / desktop id 兜底；
无会话的辅助调用落每个 operator 一条固定标题的合成记账桶。
"""

from __future__ import annotations

import hashlib
import re
from datetime import date, datetime, timedelta
from typing import Any

from sqlalchemy import bindparam, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session as SASession

from awb_common.engine import VALID_ENGINES
from awb_common.engine.engine_auth import get_mode
from awb_common.store.models import TurnRow
from awb_common.store.types import Operator, _TZ, _as_int, _days_ago_iso, _now, new_id
from awb_common.store.usage_compaction import USAGE_RETENTION_DAYS, usage_high_water_day

#: 唯一「算在用户自己账上」的记账来源。用户可见口径——桌面用量页、5 小时额度——
#: 只认它，其余一律当平台内部辅助调用：不显示、不扣额度。
#:
#: 方向是白名单，不是「等于 oneshot 就排除」：以后再加语义索引、记忆审阅这类内部
#: 调用，不用回来改这里就自动落在内部一侧。判定看的是**谁发起的调用**，不是哪个
#: 模型答的，所以辅助模型换成任何一档都不影响口径。
USER_TURN_SOURCE = "cc-mgr"

#: 服务端辅助调用来源（``model_oneshot``），不计入个人对话额度。
INTERNAL_ONESHOT_SOURCE = "oneshot"

#: 无会话记账的合成桶标题前缀：辅助调用（``model_oneshot`` 等）不带会话号，落进
#: 每个 operator 按 (operator, source) 一条的占位会话，标题 = 前缀 + 记账来源。
#: 按 (operator, title) 精确查找/创建，一次索引查，不再按标题全表扫 sessions。
SYNTHETIC_USAGE_SESSION_TITLE_PREFIX = "usage:"


def synthetic_usage_session_title(source: str) -> str:
    """某记账来源的合成桶标题。``(operator, source)`` 一桶，互不复用。"""
    return SYNTHETIC_USAGE_SESSION_TITLE_PREFIX + (source.strip() or "internal")


def usage_note(
    source: str,
    desktop_session_id: str | None = None,
    session_resume: str | None = None,
    engine: str = "claude",
) -> str:
    """``turns.note`` 的正文：来源标签 + 会话标识。不落对话正文。

    这里的格式和 :data:`USER_TURN_NOTE_LIKE` 是同一条不变量的两半，必须一起改。

    会话标识的标签跟引擎走：Claude 那侧是 CLI ``--resume`` 的 uuid，codex 那侧是
    app-server 的 threadId，两者不是一回事，管理端读到 ``claude_session=<threadId>``
    会照着去查一条不存在的 Claude 会话。
    """
    note = f"[usage_report source={source}]"
    if desktop_session_id:
        note += f" desktop_session={desktop_session_id}"
    if session_resume:
        note += f" {'codex' if engine == 'codex' else 'claude'}_session={session_resume}"
    return note


#: 匹配用户对话行的 note。``]`` 收尾，免得来源名以 ``cc-mgr`` 开头的其他来源被误算
#: 进来；MySQL LIKE 只有 ``%`` 和 ``_`` 是通配符，这段模式里都没有。
USER_TURN_NOTE_LIKE = f"%source={USER_TURN_SOURCE}]%"

#: 拼进 :func:`sqlalchemy.text` 的 WHERE 片段（含前导 AND）。模式来自模块常量，
#: 不含外部输入。``%`` 按字面写一遍就好：SQLAlchemy 编译 ``text()`` 时会按方言自己
#: 处理 DBAPI 的百分号转义。
_USER_TURNS_ONLY = " AND note LIKE '" + USER_TURN_NOTE_LIKE + "'"


def _token_total(row: dict[str, Any] | None = None, **fields: Any) -> int:
    """Processed tokens: input + output + cache read + cache write.

    Anthropic buckets are mutually exclusive; summing them is the product
    usage total (not a billing equivalent).
    """
    src = dict(row or {})
    src.update(fields)
    return (
        _as_int(src.get("input_tokens"))
        + _as_int(src.get("output_tokens"))
        + _as_int(src.get("cache_read_tokens"))
        + _as_int(src.get("cache_creation_tokens"))
    )


# --- 报表 SQL ---
#
# 全是模块常量：``{}`` 占位只由本模块的白名单片段填（时间桶表达式、来源过滤、
# 时间窗），外部输入一律走 ``:name`` 绑定参数。
#
# raw 侧窗口一律带 ``SUBSTR(created_at, 1, 10) >= :hw``（高水位日）：封闭日已汇总进
# usage_daily 并清理明细，raw 里不该再有更早的行；带上界是双保险，杜绝手工补数
# 造成与汇总表双算。高水位未建立时传 ``_HW_NONE`` 哨兵，条件恒真、语义同旧查询。
#
# **汇总侧不按高水位切**：高水位是 compactor 的节点级续跑指针，不是账号的读边界；
# 账号迁移把封闭日汇总搬到目标节点后它可能不匹配，按它截断会让导入行读不到。汇总
# 侧按保留窗口前沿取（见各报表函数的 ``frontier``）。

#: 高水位未建立时的哨兵值：任何 ``YYYY-MM-DD`` 日期串都 >= 它。
_HW_NONE = "0000-00-00"

_SUMS = (
    "COALESCE(SUM(input_tokens),0) AS input_tokens, "
    "COALESCE(SUM(output_tokens),0) AS output_tokens, "
    "COALESCE(SUM(cache_read_tokens),0) AS cache_read_tokens, "
    "COALESCE(SUM(cache_creation_tokens),0) AS cache_creation_tokens, "
    "COALESCE(SUM(total_cost_usd),0) AS total_cost_usd, "
)
_SUMS_BARE = _SUMS[:-2]
_TURNS = "COUNT(DISTINCT COALESCE(turn_group, id)) AS turns"
_SESSIONS = "COUNT(DISTINCT session_id) AS sessions"

#: 模型 id 的网关路由后缀（`[1m]` 等）。Claude Code 按目录窗口决定要不要加：窗口
#: ≥1M 才带（见桌面 ``awb-model-window.ts``），而同一轮里主线和子代理的请求可以一个
#: 带、一个不带。按原串分组就会把同一个模型拆成「带后缀」和「裸 id」两行。
_MODEL_SUFFIX_RE = re.compile(r"\[[^\]]*\]\s*$")


def normalize_model_id(model: str | None) -> str:
    """模型 id 去掉尾部方括号路由后缀，用于**归组与展示**。

    只剥方括号段，不碰 ``-YYYYMMDD`` 这类日期别名——``deepseek-v4-flash-0731`` 是
    另一个模型，不是同一种写法的两种拼法。空串与全是后缀的串统一落到 ``unknown``。
    """
    stripped = _MODEL_SUFFIX_RE.sub("", (model or "").strip()).strip()
    return stripped or "unknown"


def _model_expr(prefix: str = "") -> str:
    """SQL 里同一个口径的写法，供 GROUP BY 用。

    读侧必须在 SQL 里归一，不能取回来在 Python 里合并：``turns`` 是
    ``COUNT(DISTINCT turn_group)``，同一轮跨两种写法各有一次计数，Python 侧相加会
    **多算轮次**。

    ``TRIM`` 与 :func:`normalize_model_id` 的 strip 对齐——正则允许后缀后带空白，
    不 trim 会让 ``"foo[1m] "`` 这类脏值和 ``"foo"`` 分到两组。``prefix`` 给带表别名
    的查询（``t.model`` 那种）。反斜杠写四层是因为它要先后穿过 Python 字面量与 MySQL
    字符串字面量两道解析，最后才是正则里的 ``\\[``。
    """
    return (
        "COALESCE(NULLIF(TRIM(REGEXP_REPLACE("
        + prefix
        + "model, '\\\\[[^]]*\\\\]$', '')), ''), 'unknown')"
    )


_MODEL = _model_expr()
_WITH_USAGE = (
    "COUNT(DISTINCT CASE WHEN input_tokens IS NOT NULL OR output_tokens IS NOT NULL "
    "OR total_cost_usd IS NOT NULL THEN COALESCE(turn_group, id) END) AS turns_with_usage"
)

_TOKEN_SUM_DESC = (
    " ORDER BY (COALESCE(SUM({p}input_tokens),0) + COALESCE(SUM({p}output_tokens),0) "
    "+ COALESCE(SUM({p}cache_read_tokens),0) + COALESCE(SUM({p}cache_creation_tokens),0)) DESC"
)

#: 一个账号的窗口总计（raw 侧；day >= 高水位）。
_SQL_OP_TOTALS = (
    "SELECT " + _SUMS + _TURNS + ", " + _SESSIONS + ", " + _WITH_USAGE
    + " FROM turns WHERE operator_id = :op AND created_at >= :since "
    "AND SUBSTR(created_at, 1, 10) >= :hw"
)

#: 一个账号按时间桶的序列；``{bucket}`` 是天或小时，``{window}`` 可加上界。
_SQL_OP_BUCKET = (
    "SELECT {bucket} AS day, " + _SUMS + _TURNS + ", " + _SESSIONS
    + " FROM turns WHERE operator_id = :op AND created_at >= :since "
    "AND SUBSTR(created_at, 1, 10) >= :hw{window}{user_only}"
    " GROUP BY {bucket} ORDER BY day"
)

#: 同上，再切一维模型。
_SQL_OP_BUCKET_MODEL = (
    "SELECT {bucket} AS day, " + _MODEL + " AS model, " + _SUMS + _TURNS
    + " FROM turns WHERE operator_id = :op AND created_at >= :since "
    "AND SUBSTR(created_at, 1, 10) >= :hw{window}{user_only}"
    " GROUP BY {bucket}, " + _MODEL + " ORDER BY day, model"
)

#: 设置 → 用量历史：一个账号按 (天, 引擎, 模型) 的 token，热力图、每日柱、按 Agent /
#: 按模型几张表都从这一份里按范围重聚合。
_SQL_OP_DAY_ENGINE_MODEL = (
    "SELECT SUBSTR(created_at, 1, 10) AS day, engine, " + _MODEL + " AS model, " + _SUMS_BARE
    + " FROM turns WHERE operator_id IN :owners AND created_at >= :since "
    "AND SUBSTR(created_at, 1, 10) >= :hw{user_only}"
    + " GROUP BY SUBSTR(created_at, 1, 10), engine, " + _MODEL
)

#: 设置 → 用量历史「最耗 token 的任务」：(天, 会话, 模型, 认证模式) 的 token 与会话元数据。
#: 只有 raw 有会话粒度的 token，封闭日的汇总表没有，所以任务表最多覆盖保留窗口。
_SQL_OP_TASK_DAY = (
    "SELECT SUBSTR(t.created_at, 1, 10) AS day, t.session_id AS session_id, "
    "s.title AS title, t.engine AS engine, s.resume_id AS resume_id, "
    + _model_expr("t.") + " AS model, t.auth_mode AS auth_mode, MAX(t.created_at) AS last_at, "
    "COALESCE(SUM(COALESCE(t.input_tokens,0) + COALESCE(t.output_tokens,0) + "
    "COALESCE(t.cache_read_tokens,0) + COALESCE(t.cache_creation_tokens,0)),0) AS total_tokens "
    "FROM turns t LEFT JOIN sessions s ON s.id = t.session_id AND s.operator_id = t.operator_id "
    "WHERE t.operator_id IN :owners AND t.created_at >= :since "
    "AND SUBSTR(t.created_at, 1, 10) >= :hw AND t.note LIKE '" + USER_TURN_NOTE_LIKE + "'{session_filter}"
    " GROUP BY SUBSTR(t.created_at, 1, 10), t.session_id, s.title, t.engine, s.resume_id, "
    + _model_expr("t.") + ", t.auth_mode"
)

#: 一个账号按 (engine, model) 的窗口聚合。管理端口径，不做来源过滤。
_SQL_OP_MODELS = (
    "SELECT engine, " + _MODEL + " AS model, " + _SUMS + _TURNS
    + " FROM turns WHERE operator_id = :op AND created_at >= :since "
    "AND SUBSTR(created_at, 1, 10) >= :hw"
    " GROUP BY engine, " + _MODEL + _TOKEN_SUM_DESC.format(p="")
)

#: 额度判定的口径：输入+输出+缓存读+缓存写，NULL 当 0。
_SQL_TOKEN_TOTAL = (
    "COALESCE(SUM(COALESCE(input_tokens,0) + COALESCE(output_tokens,0) + "
    "COALESCE(cache_read_tokens,0) + COALESCE(cache_creation_tokens,0)),0) AS total"
)

_SQL_OP_RECENT = (
    "SELECT id, session_id, status, created_at, finished_at, input_tokens, output_tokens, "
    "cache_read_tokens, cache_creation_tokens, total_cost_usd, model "
    "FROM turns WHERE operator_id = :op ORDER BY created_at DESC LIMIT :limit"
)

#: 这里**不**查 COUNT(DISTINCT operator_id)：账号数由下面按人×天分桶的结果
#: 直接 len() 出来，值一样，但省掉一次全表去重（36 万条 turns 上约 250ms）。
#: 控制面那侧本来也是这么算的，它会用自己的 len(operator_map) 覆盖掉节点回的值。
_SQL_ALL_TOTALS = (
    "SELECT " + _SUMS + _TURNS + ", " + _SESSIONS + ", " + _WITH_USAGE
    + " FROM turns WHERE created_at >= :since AND created_at < :until "
    "AND SUBSTR(created_at, 1, 10) >= :hw"
)

_SQL_ALL_BUCKET = (
    "SELECT {bucket} AS day, " + _SUMS + _TURNS + ", " + _SESSIONS
    + " FROM turns t WHERE t.created_at >= :since AND t.created_at < :until "
    "AND SUBSTR(t.created_at, 1, 10) >= :hw"
    " GROUP BY {bucket} ORDER BY day"
)

_SQL_ALL_MODELS = (
    "SELECT t.engine AS engine, " + _model_expr("t.") + " AS model, "
    "COALESCE(SUM(t.input_tokens),0) AS input_tokens, "
    "COALESCE(SUM(t.output_tokens),0) AS output_tokens, "
    "COALESCE(SUM(t.cache_read_tokens),0) AS cache_read_tokens, "
    "COALESCE(SUM(t.cache_creation_tokens),0) AS cache_creation_tokens, "
    "COALESCE(SUM(t.total_cost_usd),0) AS total_cost_usd, " + _TURNS
    + " FROM turns t WHERE t.created_at >= :since AND t.created_at < :until "
    "AND SUBSTR(t.created_at, 1, 10) >= :hw "
    "GROUP BY t.engine, " + _model_expr("t.")
    + _TOKEN_SUM_DESC.format(p="t.")
)

_SQL_ALL_OP_BUCKET = (
    "SELECT t.operator_id, {bucket} AS day, "
    "COALESCE(SUM(t.input_tokens),0) AS input_tokens, "
    "COALESCE(SUM(t.output_tokens),0) AS output_tokens, "
    "COALESCE(SUM(t.cache_read_tokens),0) AS cache_read_tokens, "
    "COALESCE(SUM(t.cache_creation_tokens),0) AS cache_creation_tokens, "
    "COALESCE(SUM(t.total_cost_usd),0) AS total_cost_usd, "
    "COUNT(DISTINCT COALESCE(t.turn_group, t.id)) AS turns "
    "FROM turns t "
    "WHERE t.created_at >= :since AND t.created_at < :until "
    "AND SUBSTR(t.created_at, 1, 10) >= :hw "
    "GROUP BY t.operator_id, {bucket} ORDER BY t.operator_id, day"
)


def parse_usage_task_range(start: str, end: str) -> tuple[date, date]:
    if not all(isinstance(day, str) and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", day)
               for day in (start, end)):
        raise ValueError("start_date and end_date must be YYYY-MM-DD")
    start_day, end_day = date.fromisoformat(start), date.fromisoformat(end)
    if not 0 <= (end_day - start_day).days < 280 or end_day == date.max:
        raise ValueError("task range must be between 1 and 280 days")
    return start_day, end_day


def _rows(s: SASession, sql: str, params: dict[str, Any]) -> list[dict[str, Any]]:
    return [dict(r) for r in s.execute(text(sql), params).mappings().all()]


def _row1(s: SASession, sql: str, params: dict[str, Any]) -> dict[str, Any]:
    return dict(s.execute(text(sql), params).mappings().first() or {})


def _bucket_tokens(row: dict[str, Any] | None = None) -> dict[str, int]:
    src = row or {}
    return {
        "input_tokens": _as_int(src.get("input_tokens")),
        "output_tokens": _as_int(src.get("output_tokens")),
        "cache_read_tokens": _as_int(src.get("cache_read_tokens")),
        "cache_creation_tokens": _as_int(src.get("cache_creation_tokens")),
        "total_tokens": _token_total(src),
    }


def _fill_series(keys: list[str], rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """按 ``keys`` 的顺序出序列，没有数据的桶补 0——图表要稳定的横轴。"""
    by_key = {r["day"]: r for r in rows if r.get("day")}
    out: list[dict[str, Any]] = []
    for key in keys:
        row = by_key.get(key) or {}
        out.append(
            {
                "day": key,
                **_bucket_tokens(row),
                "total_cost_usd": float(row.get("total_cost_usd") or 0),
                "turns": _as_int(row.get("turns")),
                "sessions": _as_int(row.get("sessions")),
            }
        )
    return out


def _day_keys(end: date, days: int) -> list[str]:
    return [(end - timedelta(days=i)).isoformat() for i in range(days - 1, -1, -1)]


def _hour_keys(day: str) -> list[str]:
    return [f"{day} {h:02d}" for h in range(24)]


def _model_entry(head: dict[str, Any], row: dict[str, Any]) -> dict[str, Any]:
    """一条 (维度, 模型) 聚合行。``head`` 是前置维度：engine 或 day。"""
    return {
        **head,
        "model": str(row.get("model") or "unknown"),
        **_bucket_tokens(row),
        "total_cost_usd": float(row.get("total_cost_usd") or 0),
        "turns": _as_int(row.get("turns")),
    }


def _totals_block(totals: dict[str, Any]) -> dict[str, Any]:
    tin = _as_int(totals.get("input_tokens"))
    tout = _as_int(totals.get("output_tokens"))
    tread = _as_int(totals.get("cache_read_tokens"))
    tcreate = _as_int(totals.get("cache_creation_tokens"))
    out: dict[str, Any] = {
        "input_tokens": tin,
        "output_tokens": tout,
        "total_tokens": _token_total(
            input_tokens=tin,
            output_tokens=tout,
            cache_read_tokens=tread,
            cache_creation_tokens=tcreate,
        ),
        "cache_read_tokens": tread,
        "cache_creation_tokens": tcreate,
        "total_cost_usd": float(totals.get("total_cost_usd") or 0),
        "turns": _as_int(totals.get("turns")),
        "turns_with_usage": _as_int(totals.get("turns_with_usage")),
        "sessions": _as_int(totals.get("sessions")),
    }
    return out


def _history_block(
    engine_model_rows: list[dict[str, Any]], task_rows: list[dict[str, Any]]
) -> dict[str, Any]:
    """「设置 → 用量历史」的三组数据。两侧按日互斥，engine_model_rows 直接拼接即可。"""
    task_daily: dict[tuple[str, str], int] = {}
    tasks: dict[str, dict[str, Any]] = {}
    for r in task_rows:
        sid = str(r.get("session_id") or "")
        day = str(r.get("day") or "")
        if not sid or not day:
            continue
        task_daily[(day, sid)] = task_daily.get((day, sid), 0) + _as_int(r.get("total_tokens"))
        last_at = str(r.get("last_at") or "")
        meta = tasks.get(sid)
        # 模型、认证模式取该会话最后一轮的
        if meta is None or last_at > meta["last_active_at"]:
            tasks[sid] = {
                "session_id": sid,
                "title": str(r.get("title") or ""),
                "engine": str(r.get("engine") or ""),
                "resume_id": r.get("resume_id") or None,
                "model": str(r.get("model") or ""),
                "auth_mode": r.get("auth_mode") or None,
                "last_active_at": last_at,
            }
    return {
        "daily_by_engine_model": [
            {
                "day": str(r.get("day") or ""),
                "engine": str(r.get("engine") or ""),
                "model": str(r.get("model") or "unknown"),
                **_bucket_tokens(r),
            }
            for r in engine_model_rows
            if r.get("day")
        ],
        "task_daily": [
            {"day": day, "session_id": sid, "total_tokens": tokens}
            for (day, sid), tokens in sorted(task_daily.items())
        ],
        "tasks": list(tasks.values()),
    }


# --- 汇总侧（封闭日）读取与两侧合并 ---------------------------------------
#
# 封闭日的行只在四张汇总表里；这里的查询与 raw 侧同口径，合并规则：
# 数值列相加（两侧日期段互斥，同一天只在一侧）；``total_cost_usd`` 按 float 相加。


def _summary_day_map(
    s: SASession, *, day_from: str, day_until: str, op_id: str | None = None
) -> dict[str, dict[str, Any]]:
    """封闭日按天的合并行：token/费用来自 ``usage_daily``，轮次按 (日,人) 从
    ``usage_turn_group_days`` 去重回补，会话数从 ``usage_session_days`` 去重回补。

    轮次不能从 ``usage_daily.turns`` 按天求和——那是逐 (engine, model) 桶的去重数，
    同一轮拆多模型会重复；tgd 每个出现过的轮占一行，按天 ``COUNT(DISTINCT
    turn_group)`` 与 raw 的 ``COUNT(DISTINCT COALESCE(turn_group, id))`` 同口径。
    """
    params: dict[str, Any] = {"day_from": day_from, "day_until": day_until}
    op_where = ""
    if op_id is not None:
        op_where = " AND operator_id = :op"
        params["op"] = op_id
    out: dict[str, dict[str, Any]] = {}

    def _blank(day: str) -> dict[str, Any]:
        return {
            "day": day,
            "input_tokens": 0,
            "output_tokens": 0,
            "cache_read_tokens": 0,
            "cache_creation_tokens": 0,
            "total_cost_usd": 0.0,
            "turns": 0,
            "sessions": 0,
        }

    for r in _rows(
        s,
        "SELECT day, " + _SUMS_BARE + " FROM usage_daily "
        "WHERE day >= :day_from AND day < :day_until" + op_where + " GROUP BY day",
        params,
    ):
        row = out.setdefault(str(r["day"]), _blank(str(r["day"])))
        for col in ("input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens"):
            row[col] = _as_int(r.get(col))
        row["total_cost_usd"] = float(r.get("total_cost_usd") or 0)
    for r in _rows(
        s,
        "SELECT day, COUNT(DISTINCT turn_group) AS turns FROM usage_turn_group_days "
        "WHERE day >= :day_from AND day < :day_until" + op_where + " GROUP BY day",
        params,
    ):
        out.setdefault(str(r["day"]), _blank(str(r["day"])))["turns"] = _as_int(r["turns"])
    for r in _rows(
        s,
        "SELECT day, COUNT(DISTINCT session_id) AS sessions FROM usage_session_days "
        "WHERE day >= :day_from AND day < :day_until" + op_where + " GROUP BY day",
        params,
    ):
        out.setdefault(str(r["day"]), _blank(str(r["day"])))["sessions"] = _as_int(r["sessions"])
    return out


def _summary_day_model_rows(
    s: SASession, *, day_from: str, day_until: str, op_id: str | None = None
) -> list[dict[str, Any]]:
    """封闭日按 (天, 模型) 的聚合行。模型 id 在 compactor 写入时已归一。

    ``turns`` 取逐桶去重数之和：raw 侧同口径查询也是按 (day, model) 桶去重，
    同一轮跨天落两桶时两侧各计一次，口径一致。
    """
    params: dict[str, Any] = {"day_from": day_from, "day_until": day_until}
    op_where = ""
    if op_id is not None:
        op_where = " AND operator_id = :op"
        params["op"] = op_id
    return _rows(
        s,
        "SELECT day, model, " + _SUMS_BARE + ", COALESCE(SUM(turns),0) AS turns "
        "FROM usage_daily WHERE day >= :day_from AND day < :day_until" + op_where +
        " GROUP BY day, model ORDER BY day, model",
        params,
    )


def _summary_model_rows(
    s: SASession, *, day_from: str, day_until: str, op_id: str | None = None
) -> list[dict[str, Any]]:
    """封闭日按 (engine, model) 的聚合行（不带天）。"""
    params: dict[str, Any] = {"day_from": day_from, "day_until": day_until}
    op_where = ""
    if op_id is not None:
        op_where = " AND operator_id = :op"
        params["op"] = op_id
    return _rows(
        s,
        "SELECT engine, model, " + _SUMS_BARE + ", COALESCE(SUM(turns),0) AS turns "
        "FROM usage_daily WHERE day >= :day_from AND day < :day_until" + op_where +
        " GROUP BY engine, model",
        params,
    )


def _summary_op_day_rows(
    s: SASession, *, day_from: str, day_until: str
) -> list[dict[str, Any]]:
    """全账号封闭日按 (人, 天) 的聚合行，形状与 raw 的 ``_SQL_ALL_OP_BUCKET`` 一致。

    账号名在 Python 侧解析——``COALESCE(name, CONCAT('op#', id))`` 是 MySQL 方言，
    会挡住 SQLite 内存库的测试；行数与字段和旧写法一致。
    """
    params = {"day_from": day_from, "day_until": day_until}
    rows = _rows(
        s,
        "SELECT operator_id, day, " + _SUMS_BARE + " FROM usage_daily "
        "WHERE day >= :day_from AND day < :day_until "
        "GROUP BY operator_id, day",
        params,
    )
    if not rows:
        return []
    turns_by_op_day = {
        (str(r["operator_id"]), str(r["day"])): _as_int(r["turns"])
        for r in _rows(
            s,
            "SELECT operator_id, day, COUNT(*) AS turns FROM usage_turn_group_days "
            "WHERE day >= :day_from AND day < :day_until GROUP BY operator_id, day",
            params,
        )
    }
    names = {
        str(r["id"]): str(r["name"] or "")
        for r in _rows(s, "SELECT id, name FROM operators", {})
    }
    out: list[dict[str, Any]] = []
    for r in rows:
        op_id = str(r["operator_id"])
        out.append(
            {
                "operator": names.get(op_id) or f"op#{op_id}",
                "operator_id": op_id,
                "day": str(r["day"]),
                "input_tokens": _as_int(r.get("input_tokens")),
                "output_tokens": _as_int(r.get("output_tokens")),
                "cache_read_tokens": _as_int(r.get("cache_read_tokens")),
                "cache_creation_tokens": _as_int(r.get("cache_creation_tokens")),
                "total_cost_usd": float(r.get("total_cost_usd") or 0),
                "turns": turns_by_op_day.get((op_id, str(r["day"])), 0),
            }
        )
    return out


def _summary_totals(
    s: SASession, *, day_from: str, day_until: str, op_id: str | None = None
) -> dict[str, Any]:
    """封闭日的窗口总计。``session_ids`` 返回集合：会话数与 raw 侧并集去重。"""
    params: dict[str, Any] = {"day_from": day_from, "day_until": day_until}
    op_where = ""
    if op_id is not None:
        op_where = " AND operator_id = :op"
        params["op"] = op_id
    sums = _row1(
        s,
        "SELECT " + _SUMS_BARE + " FROM usage_daily "
        "WHERE day >= :day_from AND day < :day_until" + op_where,
        params,
    )
    tg = _row1(
        s,
        "SELECT COUNT(DISTINCT turn_group) AS turns, "
        "COUNT(DISTINCT CASE WHEN with_usage = 1 THEN turn_group END) AS turns_with_usage "
        "FROM usage_turn_group_days WHERE day >= :day_from AND day < :day_until" + op_where,
        params,
    )
    session_ids = {
        str(r["session_id"])
        for r in _rows(
            s,
            "SELECT DISTINCT session_id FROM usage_session_days "
            "WHERE day >= :day_from AND day < :day_until" + op_where,
            params,
        )
    }
    return {
        "input_tokens": _as_int(sums.get("input_tokens")),
        "output_tokens": _as_int(sums.get("output_tokens")),
        "cache_read_tokens": _as_int(sums.get("cache_read_tokens")),
        "cache_creation_tokens": _as_int(sums.get("cache_creation_tokens")),
        "total_cost_usd": float(sums.get("total_cost_usd") or 0),
        "turns": _as_int(tg.get("turns")),
        "turns_with_usage": _as_int(tg.get("turns_with_usage")),
        "session_ids": session_ids,
        "turn_groups": {
            str(r["turn_group"])
            for r in _rows(
                s,
                "SELECT DISTINCT turn_group FROM usage_turn_group_days "
                "WHERE day >= :day_from AND day < :day_until" + op_where,
                params,
            )
        },
        "turn_groups_with_usage": {
            str(r["turn_group"])
            for r in _rows(
                s,
                "SELECT DISTINCT turn_group FROM usage_turn_group_days "
                "WHERE day >= :day_from AND day < :day_until AND with_usage = 1" + op_where,
                params,
            )
        },
    }


def _raw_turn_groups(
    s: SASession,
    *,
    since: str,
    hw: str,
    until: str | None = None,
    op_id: str | None = None,
) -> tuple[set[str], set[str]]:
    """raw 侧窗口内出现过的轮次键集合（day >= 高水位）。

    返回 ``(全部组, 有用量的组)``。键与两侧 ``turns`` 的去重键同形，都是
    ``COALESCE(turn_group, id)``：一轮的 turn_group 是客户端按轮铸造的 UUID，一轮
    拆出的多行若横跨高水位两侧（compactor 在一轮进行中跑、或长轮跨日撞上批边界），
    汇总侧与 raw 侧会各记一次。两侧的 turns 都是 ``COUNT(DISTINCT 该键)``，直接相加
    就会把这轮算两遍；用交集扣掉。``turns_with_usage`` 同理，但它按「该键是否任一
    行有用量」去重，只能扣**两侧都记了用量**的那些键，故单独返回。
    """
    key_expr = "COALESCE(turn_group, id)"
    sql = (
        "SELECT DISTINCT " + key_expr + " AS turn_key, "
        "MAX(CASE WHEN input_tokens IS NOT NULL OR output_tokens IS NOT NULL "
        "OR total_cost_usd IS NOT NULL THEN 1 ELSE 0 END) AS with_usage "
        "FROM turns WHERE created_at >= :since "
    )
    params: dict[str, Any] = {"since": since, "hw": hw}
    if until:
        sql += "AND created_at < :until "
        params["until"] = until
    sql += "AND SUBSTR(created_at, 1, 10) >= :hw"
    if op_id is not None:
        sql += " AND operator_id = :op"
        params["op"] = op_id
    sql += " GROUP BY " + key_expr
    rows = _rows(s, sql, params)
    all_keys = {str(r["turn_key"]) for r in rows}
    with_usage = {str(r["turn_key"]) for r in rows if _as_int(r["with_usage"])}
    return all_keys, with_usage


def _raw_session_ids(
    s: SASession,
    *,
    since: str,
    hw: str,
    until: str | None = None,
    op_id: str | None = None,
) -> set[str]:
    """raw 侧窗口内出现过的会话 id 集合（day >= 高水位）。"""
    sql = "SELECT DISTINCT session_id FROM turns WHERE created_at >= :since "
    params: dict[str, Any] = {"since": since, "hw": hw}
    if until:
        sql += "AND created_at < :until "
        params["until"] = until
    sql += "AND SUBSTR(created_at, 1, 10) >= :hw"
    if op_id is not None:
        sql += " AND operator_id = :op"
        params["op"] = op_id
    return {str(r["session_id"]) for r in _rows(s, sql, params)}


def _operator_names(s: SASession) -> dict[str, str]:
    """operator id → 展示名；查不到行（已删账号）回退 ``op#<id>``。"""
    return {
        str(r["id"]): str(r["name"] or "")
        for r in _rows(s, "SELECT id, name FROM operators", {})
    }


def _operator_display(name: str | None, op_id: str) -> str:
    return name or f"op#{op_id}"


#: 两侧合并时按 int 相加的列；``total_cost_usd`` 单独按 float 相加。
_MERGE_ADD_INT = (
    "input_tokens",
    "output_tokens",
    "cache_read_tokens",
    "cache_creation_tokens",
    "turns",
    "sessions",
)


def _merge_rows(
    summary_rows: list[dict[str, Any]], raw_rows: list[dict[str, Any]], key_fields: tuple[str, ...]
) -> list[dict[str, Any]]:
    """同 key 的汇总行与 raw 行合并成一行：数值列相加，其余取先到的一侧。"""
    merged: dict[tuple[str, ...], dict[str, Any]] = {}
    order: list[tuple[str, ...]] = []
    for row in list(summary_rows) + list(raw_rows):
        key = tuple(str(row.get(f)) for f in key_fields)
        base = merged.get(key)
        if base is None:
            merged[key] = dict(row)
            order.append(key)
            continue
        for col in _MERGE_ADD_INT:
            base[col] = _as_int(base.get(col)) + _as_int(row.get(col))
        # 两侧 cost 相加与单侧 SQL SUM 的浮点舍入顺序不同，会差出 1e-16 尾巴；
        # 报表是展示口径，按 1e-10 归一，保证「合并前 = 合并后」逐字段可比。
        base["total_cost_usd"] = round(
            float(base.get("total_cost_usd") or 0) + float(row.get("total_cost_usd") or 0), 10
        )
    return [merged[k] for k in order]


def _model_token_sum(row: dict[str, Any]) -> int:
    return (
        _as_int(row.get("input_tokens"))
        + _as_int(row.get("output_tokens"))
        + _as_int(row.get("cache_read_tokens"))
        + _as_int(row.get("cache_creation_tokens"))
    )


class UsageMixin:
    def record_usage(
        self,
        operator: Operator,
        *,
        input_tokens: int = 0,
        output_tokens: int = 0,
        cache_read_tokens: int = 0,
        cache_creation_tokens: int = 0,
        total_cost_usd: float | None = None,
        model: str | None = None,
        session_id: str | None = None,
        source: str = USER_TURN_SOURCE,
        resume_id: str | None = None,
        turn_group: str | None = None,
        engine: str | None = None,
    ) -> dict[str, Any]:
        """Record one product turn's model usage for an operator (cc-mgr path).

        ``session_id`` 是唯一鉴权关联（A2）：用户对话（``source=USER_TURN_SOURCE``）
        必须带会话号且解析到该 operator 名下真实存在的会话行——客户端两引擎都显式
        上报 ``sess_*``；缺会话号或绑定不到一律拒绝记账，没有任何 title / desktop
        id 兜底。engine 以绑定会话行为准（服务端派生，调用方传的只当核对）。

        辅助调用（``model_oneshot`` 的 ``INTERNAL_ONESHOT_SOURCE``）没有会话号，落
        每个 operator 按 (operator, source) 一条的合成记账桶（标题 =
        :data:`SYNTHETIC_USAGE_SESSION_TITLE_PREFIX` + 来源）：一次精确查找/创建，
        有则复用。辅助调用 ``engine`` 必填——没有会话行可派生，缺了就拒绝，
        绝不默认成 claude。

        模型 id 落库前先剥掉网关路由后缀（见 :func:`normalize_model_id`）——客户端上报
        的是 wire 串，同一模型带不带 `[1m]` 会并存。读侧同样归一，所以这里只负责让新
        行不再制造新的两种写法；老行不用回填。
        """
        model = normalize_model_id(model) if (model or "").strip() else None

        sess_id = (session_id or "").strip()
        bound = None
        if sess_id:
            # 唯一鉴权关联：会话必须存在且属于这个 operator。get_session 按
            # (operator, id) 索引查，一次点查。
            bound = self.get_session(operator, sess_id)
            if not bound:
                raise ValueError(
                    f"record_usage: session {sess_id!r} not found for operator "
                    f"{operator.name!r}; refusing to record usage without a bound session"
                )
        elif source == USER_TURN_SOURCE:
            raise ValueError(
                "record_usage: session_id is required for user turns; "
                "refusing to record usage into the synthetic bucket"
            )

        # engine 以绑定会话行为准（服务端派生，不听客户端）：绑定路径上调用方传的
        # engine 只当核对，不是真源。无会话的辅助调用没有会话行可派生，用调用方的
        # engine（model_oneshot 的请求自带）。没有「缺省成 claude」：用户轮绑定不到
        # 会话在上面直接拒绝；辅助调用缺 engine 在这里直接拒绝。
        if bound is not None:
            derived = str(bound.get("engine") or "").strip()
            if not derived:
                raise ValueError(
                    f"record_usage: bound session {sess_id!r} has no engine; refusing to guess"
                )
            engine = derived
        elif engine is None:
            raise ValueError(
                "record_usage: engine is required when recording sessionless internal usage"
            )
        if engine not in VALID_ENGINES:
            raise ValueError(f"unknown engine: {engine!r}; expected one of {VALID_ENGINES}")

        if not sess_id:
            sess_id = self._ensure_synthetic_usage_session(operator, source, engine)

        session_resume = self.sync_session_resume(operator, sess_id, engine, resume_id)

        auth_mode = get_mode(engine, store=self)
        tid = new_id("turn_")
        now = _now()
        note = usage_note(source, None, session_resume, engine)
        with self._session() as s:
            s.add(
                TurnRow(
                    id=tid,
                    session_id=sess_id,
                    operator_id=operator.id,
                    status="done",
                    note=note,
                    created_at=now,
                    finished_at=now,
                    input_tokens=int(input_tokens or 0),
                    output_tokens=int(output_tokens or 0),
                    cache_read_tokens=int(cache_read_tokens or 0),
                    cache_creation_tokens=int(cache_creation_tokens or 0),
                    total_cost_usd=float(total_cost_usd) if total_cost_usd is not None else None,
                    model=(model or None),
                    turn_group=(turn_group or None),
                    engine=engine,
                    auth_mode=auth_mode,
                )
            )
        return {
            "turn_id": tid,
            "session_id": sess_id,
            "operator": operator.name,
            "input_tokens": int(input_tokens or 0),
            "output_tokens": int(output_tokens or 0),
            "total_cost_usd": float(total_cost_usd) if total_cost_usd is not None else None,
            "model": model,
            "resume_id": session_resume,
            "engine": engine,
            "created_at": now,
        }

    def sync_session_resume(
        self, operator: Operator, sess_id: str, engine: str, resume_id: str | None
    ) -> str | None:
        """把会话行的 resume_id 对齐到引擎真实的会话号，返回归一化后的值。

        让 admin / compact 与该会话真实的 transcript 对齐。
        """
        from awb_common.resume_id import normalize_claude_resume_id, normalize_codex_resume_id

        normalize_resume = (
            normalize_codex_resume_id if engine == "codex" else normalize_claude_resume_id
        )
        session_resume = normalize_resume(resume_id)
        if session_resume and sess_id:
            bound = self.get_session(operator, sess_id)
            if not bound or bound.get("engine") != engine:
                return session_resume
            prev = normalize_resume(bound.get("resume_id"))
            if prev != session_resume:
                self.update_session(sess_id, resume_id=session_resume)
        return session_resume

    def _ensure_synthetic_usage_session(self, operator: Operator, source: str, engine: str) -> str:
        """辅助记账的合成桶：每 (operator, source) 一条固定标题的会话，有则复用无则创建。

        查找按 (operator, title) 走 ``idx_sess_op`` 一次点查；桶的 engine 列只在
        创建时定型，后续轮次的归属由 turns.engine 自带，桶本身不参与归属。

        创建时用 (operator, title) 派生的确定性 id，而不是随机 id：两次并发的
        「查无 → 建」撞的是同一个主键，后一个建表撞 IntegrityError 就回查刚才
        赢的那条，不会建出第二条孤儿桶。旧版本随机 id 建的桶不受影响——它们照样
        能被上面的 (operator, title) 查找命中并复用，不会因为新桶改了取 id 的
        方式就被晾在一边、另起一条。
        """
        title = synthetic_usage_session_title(source)
        with self._session() as s:
            row = s.execute(
                text(
                    "SELECT id FROM sessions WHERE operator_id = :op AND title = :title "
                    "ORDER BY created_at LIMIT 1"
                ),
                {"op": operator.id, "title": title},
            ).first()
            if row:
                return str(row[0])
        ws = self.get_workspace(operator, "default") or self.create_workspace(operator, "default")
        sid = "sess_usage_" + hashlib.sha1(f"{operator.id}\0{title}".encode()).hexdigest()[:16]
        try:
            return str(
                self.create_session(operator, ws, title=title, engine=engine, session_id=sid)["id"]
            )
        except IntegrityError:
            with self._session() as s:
                row = s.execute(
                    text(
                        "SELECT id FROM sessions WHERE operator_id = :op AND title = :title "
                        "ORDER BY created_at LIMIT 1"
                    ),
                    {"op": operator.id, "title": title},
                ).first()
            if row:
                return str(row[0])
            raise

    def token_usage_since(self, operator_id: str, since_iso: str) -> int:
        """某账号从 ``since_iso`` 起处理的 token 总数（输入+输出+缓存读+缓存写）。

        额度判定走这条：只算用户自己的对话——平台内部的辅助调用（起标题、任务
        摘要之类）不该啃用户额度。

        只扫 raw、不并汇总表：5 小时窗口恒在开放侧（compactor 的高水位不晚于
        ``today - keep_days`` 且 ``keep_days >= 1``，窗口起点至多在昨天），封闭日
        明细已删、但它们也不可能落在 5 小时窗口里，所以 raw 单侧就是完整口径。
        """
        sql = (
            "SELECT " + _SQL_TOKEN_TOTAL + " FROM turns WHERE operator_id = :operator_id "
            "AND created_at >= :since" + _USER_TURNS_ONLY
        )
        with self._session() as s:
            total = s.execute(
                text(sql), {"operator_id": operator_id, "since": since_iso}
            ).scalar()
        return _as_int(total)

    def token_usage_since_all(self, since_iso: str) -> dict[str, int]:
        """全账号从 ``since_iso`` 起的 token 总数，口径同 ``token_usage_since``。

        管理端额度总表用：一次 GROUP BY 顶掉逐账号查询。没有用量的账号不在返回里。
        窗口口径同上：5 小时窗口恒在开放侧，只扫 raw 即完整。
        """
        sql = (
            "SELECT operator_id, " + _SQL_TOKEN_TOTAL + " FROM turns WHERE created_at >= :since"
            + _USER_TURNS_ONLY
            + " GROUP BY operator_id"
        )
        with self._session() as s:
            rows = _rows(s, sql, {"since": since_iso})
        return {str(row["operator_id"]): _as_int(row["total"]) for row in rows}

    def _usage_owner_ids(self, user_id: str) -> list[str]:
        # 迁走清号后的历史用稳定 user_id；迁回重建账号后旧历史和新账号 id 会同时存在。
        op = self.get_operator_by_name(user_id)
        return list(dict.fromkeys([user_id, *([op.id] if op else [])]))

    def operator_usage_history(
        self, user_id: str, *, days: int, user_only: bool = True, include_tasks: bool = True
    ) -> dict[str, Any]:
        if not 1 <= days <= 280:
            raise ValueError("days must be between 1 and 280")
        since = _days_ago_iso(days)
        frontier = (datetime.now(_TZ).date() - timedelta(days=USAGE_RETENTION_DAYS)).isoformat()
        owners = self._usage_owner_ids(user_id)

        def query(s, sql, **params):
            return [dict(r) for r in s.execute(
                text(sql).bindparams(bindparam("owners", expanding=True)),
                {"owners": owners, **params},
            ).mappings().all()]

        with self._session() as s:
            engine_model_rows = query(s,
                _SQL_OP_DAY_ENGINE_MODEL.format(user_only=_USER_TURNS_ONLY if user_only else ""),
                since=since, hw=usage_high_water_day(self) or _HW_NONE)
            task_rows = query(s,
                _SQL_OP_TASK_DAY.format(session_filter=""),
                since=max(since, frontier), hw=frontier) if user_only and include_tasks else []
            if since[:10] < frontier:
                engine_model_rows += query(s,
                    "SELECT day, engine, model, " + _SUMS_BARE + " FROM usage_daily "
                    "WHERE day >= :day_from AND day < :day_until AND operator_id IN :owners "
                    "GROUP BY day, engine, model", day_from=since[:10], day_until=frontier)
        return {"operator": user_id, "days": days, "since": since,
                **_history_block(engine_model_rows, task_rows)}

    def operator_usage_task_totals(
        self, user_id: str, start: date, end: date, *, session_ids: list[str] | None = None,
    ) -> dict[str, Any]:
        frontier = datetime.now(_TZ).date() - timedelta(days=USAGE_RETENTION_DAYS)
        if end < frontier:
            return {"totals": [], "first_day": None}
        owners = self._usage_owner_ids(user_id)
        # Session totals are merged across nodes before ranking, so all nonzero totals are needed.
        source = " FROM turns WHERE operator_id IN :owners" + _USER_TURNS_ONLY
        session_filter = " AND session_id IN :session_ids" if session_ids is not None else ""
        tokens = text(
            "SELECT session_id, " + _SQL_TOKEN_TOTAL + source + session_filter
            + " AND created_at >= :since AND created_at < :until GROUP BY session_id HAVING total <> 0"
        ).bindparams(bindparam("owners", expanding=True))
        if session_ids is not None:
            tokens = tokens.bindparams(bindparam("session_ids", expanding=True))
        first = text(
            "SELECT created_at" + source + " AND created_at >= :frontier ORDER BY created_at LIMIT 1"
        ).bindparams(bindparam("owners", expanding=True))
        with self._session() as s:
            params = {
                "owners": owners, "since": max(start, frontier).isoformat(),
                "until": (end + timedelta(days=1)).isoformat(),
            }
            if session_ids is not None:
                params["session_ids"] = session_ids
            totals = s.execute(tokens, params).all()
            first_at = (
                s.execute(first, {"owners": owners, "frontier": frontier.isoformat()}).scalar()
                if session_ids is None else None
            )
        return {"totals": [[sid, _as_int(total)] for sid, total in totals if sid],
                "first_day": first_at[:10] if first_at else None}

    def operator_usage_task_metadata(self, user_id: str, session_ids: list[str]) -> dict[str, Any]:
        frontier = (datetime.now(_TZ).date() - timedelta(days=USAGE_RETENTION_DAYS)).isoformat()
        owners = self._usage_owner_ids(user_id)
        sql = text(_SQL_OP_TASK_DAY.format(session_filter=" AND t.session_id IN :ids")).bindparams(
            bindparam("owners", expanding=True), bindparam("ids", expanding=True)
        )
        with self._session() as s:
            rows = [dict(row) for row in s.execute(sql, {
                "owners": owners, "ids": session_ids, "since": frontier, "hw": frontier,
            }).mappings()]
        return {"tasks": _history_block([], rows)["tasks"],
                "sessions": self.operator_history_sessions(user_id, session_ids)}

    def operator_history_sessions(self, user_id: str, session_ids: list[str]) -> list[dict[str, Any]]:
        if not session_ids:
            return []
        with self._session() as s:
            return [dict(r) for r in s.execute(text(
                "SELECT id AS session_id, title, engine, resume_id FROM sessions "
                "WHERE operator_id IN :owners AND id IN :ids"
            ).bindparams(bindparam("owners", expanding=True), bindparam("ids", expanding=True)),
                {"owners": self._usage_owner_ids(user_id), "ids": session_ids}).mappings().all()]

    def operator_usage(
        self,
        operator_name: str,
        *,
        days: int = 30,
        recent_limit: int = 20,
        slim: bool = False,
        history: bool = False,
    ) -> dict[str, Any] | None:
        """Per-operator model token usage: totals + daily series + recent turns.

        ``slim`` 是桌面用量页的口径：它只渲染日/小时两组序列，totals、models、
        recent_turns 一个都不读，按天×模型也只看最近 30 天。带上它就跳过那三条
        扫满 ``days`` 的聚合，按天×模型也收窄——管理端仍走默认的全量口径。

        ``slim`` 同时把平台内部的辅助调用整个排除：用户在用量页只该看见自己的对话，
        不该在饼图里撞见一个自己从没选过的辅助模型。管理端的全量口径照旧带上它们，
        排查成本要靠那份数。**已知边界**：slim 窗口伸进封闭日（days > 保留窗口）时，
        封闭日的汇总行没有来源维度，内部辅助调用会一并出现；桌面实际只发 1/7/30
        天，窗口起点不早于高水位，汇总侧为空，口径不受影响。

        recent_turns 只出 raw：明细保留窗口（30 天）内的行；更早的明细按 A1 决策
        已清理，只余逐日汇总。

        ``history`` 是桌面「设置 → 用量历史」的口径，只出这三组、不带 slim 的日/小时序列：
        ``daily_by_engine_model``（整段窗口，按天 × 引擎 × 模型）、``task_daily`` 与
        ``tasks``（按会话，只覆盖保留窗口——会话粒度只有 raw 有）。只算用户对话，
        已知边界同 slim：封闭日的汇总行没有来源维度，内部辅助调用会一并出现。
        """
        op = self.get_operator_by_name(operator_name)
        if not op:
            return None
        days = max(1, min(int(days), 280))
        recent_limit = max(1, min(int(recent_limit), 100))
        since = _days_ago_iso(days)
        by_model_since = _days_ago_iso(min(days, 30)) if slim else since
        user_only = _USER_TURNS_ONLY if slim else ""
        # 「当天」档要 24 根小时柱：created_at 是 ISO 串，把 T 归一成空格好和零填充对齐
        today = datetime.now(_TZ).date()
        today_iso = today.isoformat()
        tomorrow_iso = (today + timedelta(days=1)).isoformat()
        day_fmt = {"bucket": "SUBSTR(created_at, 1, 10)", "window": "", "user_only": user_only}
        hour_fmt = {
            "bucket": "REPLACE(SUBSTR(created_at, 1, 13), 'T', ' ')",
            "window": " AND created_at < :until",
            "user_only": user_only,
        }
        high_water = usage_high_water_day(self)
        hw = high_water or _HW_NONE
        # 汇总侧按**保留窗口前沿**取，不按高水位：高水位是 compactor 的节点级续跑
        # 指针，不是账号的读边界。账号迁移把封闭日汇总整片搬到目标节点，若目标节点
        # 还没推进过（新节点）或推得比源浅，按高水位截断会让这些导入行永远读不到
        # （表现为用量为 0）。汇总行只可能存在于保留窗口之外——compactor 只处理
        # ``day < frontier`` 且在同一事务里删掉对应 raw，所以两侧按日互斥，读满窗口
        # 不会双算；``since >= frontier`` 时汇总侧必空，直接跳过（桌面 slim 的
        # 1/7/30 天窗口起点不早于 frontier，保持零汇总查询）。
        frontier = (today - timedelta(days=USAGE_RETENTION_DAYS)).isoformat()
        day_window = {"op": op.id, "since": since, "hw": hw}
        model_window = {"op": op.id, "since": by_model_since, "hw": hw}
        hour_window = {"op": op.id, "since": today_iso, "until": tomorrow_iso, "hw": hw}
        if history:
            return self.operator_usage_history(operator_name, days=days)
        with self._session() as s:
            totals: dict[str, Any] = {} if slim else _row1(s, _SQL_OP_TOTALS, day_window)
            daily_rows = _rows(s, _SQL_OP_BUCKET.format(**day_fmt), day_window)
            daily_model_rows = _rows(s, _SQL_OP_BUCKET_MODEL.format(**day_fmt), model_window)
            hourly_rows = _rows(s, _SQL_OP_BUCKET.format(**hour_fmt), hour_window)
            hourly_model_rows = _rows(s, _SQL_OP_BUCKET_MODEL.format(**hour_fmt), hour_window)
            model_rows: list[dict[str, Any]] = []
            recent: list[dict[str, Any]] = []
            if not slim:
                model_rows = _rows(s, _SQL_OP_MODELS, day_window)
                recent = _rows(s, _SQL_OP_RECENT, {"op": op.id, "limit": recent_limit})

            # 封闭日（保留窗口之外，只剩汇总、没有明细）从汇总表取。
            sum_daily: dict[str, dict[str, Any]] = {}
            sum_daily_model: list[dict[str, Any]] = []
            sum_models: list[dict[str, Any]] = []
            sum_totals: dict[str, Any] = {}
            raw_session_ids: set[str] = set()
            raw_turn_groups: set[str] = set()
            raw_turn_groups_with_usage: set[str] = set()
            if since[:10] < frontier:
                sum_daily = _summary_day_map(
                    s, day_from=since[:10], day_until=frontier, op_id=op.id
                )
                sum_daily_model = _summary_day_model_rows(
                    s, day_from=by_model_since[:10], day_until=frontier, op_id=op.id
                )
                if not slim:
                    sum_models = _summary_model_rows(
                        s, day_from=since[:10], day_until=frontier, op_id=op.id
                    )
                    sum_totals = _summary_totals(
                        s, day_from=since[:10], day_until=frontier, op_id=op.id
                    )
                    # 会话数 = 汇总会话与 raw 会话并集去重：同一会话横跨封闭日与
                    # 开放日时两侧各出现一次，只能按 id 并集。
                    raw_session_ids = _raw_session_ids(s, since=since, hw=hw, op_id=op.id)
                    # 轮次两侧各自去重后相加，但要扣掉**跨封闭边界**的轮：一轮拆出的
                    # 行落在两侧时，两侧各计一次。交集按轮次键扣。
                    raw_turn_groups, raw_turn_groups_with_usage = _raw_turn_groups(
                        s, since=since, hw=hw, op_id=op.id
                    )

        if since[:10] < frontier:
            daily_rows = _merge_rows(sorted(sum_daily.values(), key=lambda r: r["day"]), daily_rows, ("day",))
            daily_rows.sort(key=lambda r: str(r.get("day") or ""))
            daily_model_rows = _merge_rows(sum_daily_model, daily_model_rows, ("day", "model"))
            daily_model_rows.sort(key=lambda r: (str(r.get("day") or ""), str(r.get("model") or "")))
            if not slim:
                model_rows = _merge_rows(sum_models, model_rows, ("engine", "model"))
                model_rows.sort(key=_model_token_sum, reverse=True)
                for col in ("input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens"):
                    totals[col] = _as_int(totals.get(col)) + _as_int(sum_totals.get(col))
                totals["total_cost_usd"] = round(
                    float(totals.get("total_cost_usd") or 0)
                    + float(sum_totals.get("total_cost_usd") or 0),
                    10,
                )
                # 轮次两侧各自去重后相加，再扣掉跨封闭边界的轮（两侧都出现过的键）；
                # 会话数按 id 并集去重。
                turns_dup = len(raw_turn_groups & sum_totals.get("turn_groups", set()))
                turns_with_usage_dup = len(
                    raw_turn_groups_with_usage & sum_totals.get("turn_groups_with_usage", set())
                )
                totals["turns"] = (
                    _as_int(totals.get("turns"))
                    + _as_int(sum_totals.get("turns"))
                    - turns_dup
                )
                totals["turns_with_usage"] = (
                    _as_int(totals.get("turns_with_usage"))
                    + _as_int(sum_totals.get("turns_with_usage"))
                    - turns_with_usage_dup
                )
                totals["sessions"] = len(raw_session_ids | sum_totals.get("session_ids", set()))

        payload: dict[str, Any] = {
            "operator": op.name,
            "days": days,
            "since": since,
            "daily": _fill_series(_day_keys(today, days), daily_rows),
            "daily_by_model": [
                _model_entry({"day": str(r.get("day") or "")}, r)
                for r in daily_model_rows
                if r.get("day")
            ],
            "hourly": _fill_series(_hour_keys(today_iso), hourly_rows),
            "hourly_by_model": [
                _model_entry({"day": str(r.get("day") or "")}, r)
                for r in hourly_model_rows
                if r.get("day")
            ],
        }
        if slim:
            return payload
        payload.update(
            {
                "totals": _totals_block(totals),
                "models": [_model_entry({"engine": str(r["engine"])}, r) for r in model_rows],
                "recent_turns": recent,
            }
        )
        return payload

    def node_usage_daily(self, start: date, end: date) -> dict[str, Any]:
        since = start.isoformat()
        until = (end + timedelta(days=1)).isoformat()
        frontier = (datetime.now(_TZ).date() - timedelta(days=USAGE_RETENTION_DAYS)).isoformat()
        params = {"since": since, "until": until, "hw": usage_high_water_day(self) or _HW_NONE}
        token_fields = ("input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens")
        sums = ", ".join(f"COALESCE(SUM({field}),0) AS {field}" for field in token_fields)
        with self._session() as s:
            rows = _rows(s,
                "SELECT SUBSTR(created_at, 1, 10) AS day, operator_id, engine, " + _MODEL + " AS model, "
                + sums + " FROM turns WHERE created_at >= :since AND created_at < :until "
                "AND SUBSTR(created_at, 1, 10) >= :hw GROUP BY 1, 2, 3, 4", params)
            if since < frontier:
                rows.extend(_rows(s,
                    "SELECT day, operator_id, engine, model, " + sums + " FROM usage_daily "
                    "WHERE day >= :since AND day < :until GROUP BY 1, 2, 3, 4",
                    {"since": since, "until": min(frontier, until)}))
            names = _operator_names(s)

        by_model: dict[tuple[str, str, str], dict[str, int]] = {}
        by_operator: dict[str, dict[str, int]] = {}
        for row in rows:
            day, engine, model = row["day"], row["engine"], row["model"]
            bucket = by_model.setdefault((day, engine, model), dict.fromkeys(token_fields, 0))
            for field in token_fields:
                bucket[field] += _as_int(row[field])
            operator = _operator_display(names.get(row["operator_id"]), row["operator_id"])
            daily = by_operator.setdefault(operator, {})
            daily[day] = daily.get(day, 0) + _token_total(row)

        return {
            "daily_by_engine_model": [
                {"day": day, "engine": engine, "model": model, **_bucket_tokens(by_model[day, engine, model])}
                for day, engine, model in sorted(by_model)
            ],
            "per_operator": [
                {"operator": operator, "daily": [{"day": day, "total_tokens": tokens}
                                               for day, tokens in sorted(daily.items())]}
                for operator, daily in by_operator.items()
            ],
        }

    def usage_overview(
        self,
        *,
        days: int = 30,
        start_date: str | None = None,
        end_date: str | None = None,
        model_days: bool = False,
    ) -> dict[str, Any]:
        """Global token usage across all operators: totals + daily + models + per-operator.

        Filter by calendar-day window. Pass ``start_date``/``end_date`` as
        ``YYYY-MM-DD`` (both inclusive); without them, fall back to the last
        ``days`` days. Daily series is zero-filled for the whole window.

        封闭日（day < 高水位）从四张汇总表取，开放日扫 raw；会话数按两侧会话 id
        并集去重，轮次按两侧各自去重后相加。单日区间按小时聚合——小时柱只有 raw
        能给（汇总表是天粒度），而「单日」窗口若落在封闭日，当天明细已清理，
        totals/逐日数仍由汇总表给出，小时柱为 0（结构性的粒度上限，见报告）。
        """
        today = datetime.now(_TZ).date()

        def _parse_day(v: str | None, *, default: date) -> date:
            if v:
                try:
                    return date.fromisoformat(str(v).strip())
                except ValueError:
                    raise ValueError(f"invalid date {v!r}, expected YYYY-MM-DD")
            return default

        start: date
        end: date
        if start_date or end_date:
            start = _parse_day(start_date, default=date(2020, 1, 1))
            end = _parse_day(end_date, default=today)
            if start > end:
                raise ValueError("start_date must not be after end_date")
            days = max(1, (end - start).days + 1)
        else:
            days = max(1, min(int(days), 280))
            end = today
            start = end - timedelta(days=days - 1)

        since = start.isoformat()
        until = (end + timedelta(days=1)).isoformat()
        # 单日区间按小时聚合（24 根柱），多日区间按天聚合
        hourly = start == end
        # created_at 存的是 ISO 串（"2026-08-28T10:23:45"），小时桶要把 T 归一成空格，
        # 否则和下面零填充的 "YYYY-MM-DD HH" 对不上，单日趋势会整排是 0。
        bucket = (
            "REPLACE(SUBSTR(t.created_at, 1, 13), 'T', ' ')" if hourly else "SUBSTR(t.created_at, 1, 10)"
        )
        high_water = usage_high_water_day(self)
        hw = high_water or _HW_NONE
        # 汇总侧按**保留窗口前沿**取，不按高水位（理由同 operator_usage：高水位是
        # compactor 的节点级续跑指针，不是账号的读边界；迁移导入的封闭日汇总在目标
        # 节点可能早于其高水位）。汇总行只存在于保留窗口之外，两侧按日互斥。
        frontier = (today - timedelta(days=USAGE_RETENTION_DAYS)).isoformat()
        window = {"since": since, "until": until, "hw": hw}
        with self._session() as s:
            totals = _row1(s, _SQL_ALL_TOTALS, window)
            daily_rows = _rows(s, _SQL_ALL_BUCKET.format(bucket=bucket), window)
            model_rows = _rows(s, _SQL_ALL_MODELS, window)
            model_day_rows = _rows(
                s,
                "SELECT SUBSTR(created_at, 1, 10) AS day, engine, " + _MODEL + " AS model, " + _SUMS_BARE
                + " FROM turns WHERE created_at >= :since AND created_at < :until "
                "AND SUBSTR(created_at, 1, 10) >= :hw "
                "GROUP BY SUBSTR(created_at, 1, 10), engine, " + _MODEL,
                window,
            ) if model_days else []
            op_day_rows = _rows(s, _SQL_ALL_OP_BUCKET.format(bucket=bucket), window)
            # 账号名在 Python 侧解析（见 _operator_names）：SQL 里不写方言函数。
            op_names = _operator_names(s)
            for r in op_day_rows:
                r["operator"] = _operator_display(
                    op_names.get(str(r["operator_id"])), str(r["operator_id"])
                )

            # 封闭日（保留窗口之外，只剩汇总）从汇总表取。
            sum_daily: dict[str, dict[str, Any]] = {}
            sum_models: list[dict[str, Any]] = []
            sum_op_days: list[dict[str, Any]] = []
            sum_totals: dict[str, Any] = {}
            raw_session_ids: set[str] = set()
            raw_turn_groups: set[str] = set()
            raw_turn_groups_with_usage: set[str] = set()
            if since < frontier:
                day_until = min(frontier, until)
                sum_daily = _summary_day_map(s, day_from=since, day_until=day_until)
                sum_models = _summary_model_rows(s, day_from=since, day_until=day_until)
                if model_days:
                    model_day_rows.extend(_rows(
                        s,
                        "SELECT day, engine, model, " + _SUMS_BARE + " FROM usage_daily "
                        "WHERE day >= :day_from AND day < :day_until GROUP BY day, engine, model",
                        {"day_from": since, "day_until": day_until},
                    ))
                sum_op_days = _summary_op_day_rows(s, day_from=since, day_until=day_until)
                sum_totals = _summary_totals(s, day_from=since, day_until=day_until)
                raw_session_ids = _raw_session_ids(s, since=since, until=until, hw=hw)
                raw_turn_groups, raw_turn_groups_with_usage = _raw_turn_groups(
                    s, since=since, until=until, hw=hw
                )

        if since < frontier:
            daily_rows = _merge_rows(sorted(sum_daily.values(), key=lambda r: r["day"]), daily_rows, ("day",))
            daily_rows.sort(key=lambda r: str(r.get("day") or ""))
            model_rows = _merge_rows(sum_models, model_rows, ("engine", "model"))
            model_rows.sort(key=_model_token_sum, reverse=True)
            op_day_rows = _merge_rows(
                sorted(sum_op_days, key=lambda r: (r["operator"], r["day"])),
                op_day_rows,
                ("operator_id", "day"),
            )
            op_day_rows.sort(key=lambda r: (str(r.get("operator") or ""), str(r.get("day") or "")))
            for col in ("input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens"):
                totals[col] = _as_int(totals.get(col)) + _as_int(sum_totals.get(col))
            totals["total_cost_usd"] = round(
                float(totals.get("total_cost_usd") or 0)
                + float(sum_totals.get("total_cost_usd") or 0),
                10,
            )
            turns_dup = len(raw_turn_groups & sum_totals.get("turn_groups", set()))
            turns_with_usage_dup = len(
                raw_turn_groups_with_usage & sum_totals.get("turn_groups_with_usage", set())
            )
            totals["turns"] = (
                _as_int(totals.get("turns")) + _as_int(sum_totals.get("turns")) - turns_dup
            )
            totals["turns_with_usage"] = (
                _as_int(totals.get("turns_with_usage"))
                + _as_int(sum_totals.get("turns_with_usage"))
                - turns_with_usage_dup
            )
            totals["sessions"] = len(raw_session_ids | sum_totals.get("session_ids", set()))

        # global daily series with zero-filled buckets (hours for single-day range)
        keys = _hour_keys(end.isoformat()) if hourly else _day_keys(end, days)
        daily = _fill_series(keys, daily_rows)

        # per-operator: aggregate over days + per-day series for mini trends
        op_map: dict[str, dict[str, Any]] = {}
        for r in op_day_rows:
            name = str(r.get("operator") or "unknown")
            if name not in op_map:
                op_map[name] = {
                    "operator": name,
                    "input_tokens": 0,
                    "output_tokens": 0,
                    "cache_read_tokens": 0,
                    "cache_creation_tokens": 0,
                    "total_tokens": 0,
                    "total_cost_usd": 0.0,
                    "turns": 0,
                    "daily": [],
                }
            entry = op_map[name]
            buckets = _bucket_tokens(r)
            entry["input_tokens"] += buckets["input_tokens"]
            entry["output_tokens"] += buckets["output_tokens"]
            entry["cache_read_tokens"] += buckets["cache_read_tokens"]
            entry["cache_creation_tokens"] += buckets["cache_creation_tokens"]
            entry["total_tokens"] += buckets["total_tokens"]
            entry["total_cost_usd"] += float(r.get("total_cost_usd") or 0)
            entry["turns"] += _as_int(r.get("turns"))
            entry["daily"].append(
                {
                    "day": str(r.get("day") or ""),
                    "total_tokens": buckets["total_tokens"],
                    "total_cost_usd": float(r.get("total_cost_usd") or 0),
                    "turns": _as_int(r.get("turns")),
                }
            )
        per_operator = sorted(
            op_map.values(), key=lambda e: e["total_tokens"], reverse=True
        )

        return {
            "days": days,
            "since": since,
            "start_date": start.isoformat(),
            "end_date": end.isoformat(),
            "granularity": "hour" if hourly else "day",
            "totals": {**_totals_block(totals), "operators": len(op_map)},
            "daily": daily,
            # 按 (engine, model) 出：管理端要能说清「这笔钱烧在哪个引擎上」。模型 id
            # 不跨引擎，所以多这一维不会把同一个模型拆成两条。
            "models": [_model_entry({"engine": str(r["engine"])}, r) for r in model_rows],
            "per_operator": per_operator,
            **({"daily_by_engine_model": _history_block(model_day_rows, [])["daily_by_engine_model"]} if model_days else {}),
        }
