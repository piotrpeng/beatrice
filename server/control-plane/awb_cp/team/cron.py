"""自动化时间表用的 5 段 cron（分 时 日 月 星期），语义照 Multica 用的 robfig/cron v3 标准解析器。

- 每段：``*`` / ``?``、数字、月份与星期英文缩写（JAN、MON）、``a-b`` 区间、``/n`` 步长、``,`` 列表；
  带步长的单个值跑到该段上限（``9/2`` 在小时段即 9-23/2）；星期 0-6，0 是周日
- 日与星期：任一段写成 ``*`` / ``?``（步长为 1）时两者取交集，否则取并集（robfig dayMatches）
- 时间在 IANA 时区里按墙上时间计算；夏令时跳过的不存在时刻不触发，重复的时刻取第一次

    sched = parse("0 9 * * 1-5")
    sched.next_times("Asia/Shanghai", after, 5)
    sched.between("UTC", after, until)
"""

from __future__ import annotations

from datetime import date, datetime, timedelta, timezone
from typing import Iterator
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

MONTHS = {n: i + 1 for i, n in enumerate("JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC".split())}
DOWS = {n: i for i, n in enumerate("SUN MON TUE WED THU FRI SAT".split())}
#: 与 robfig 相同：往后最多找 5 年
HORIZON_DAYS = 366 * 5
#: 存 cron 的列是 VARCHAR(128)
CRON_MAX = 128


class CronError(ValueError):
    pass


def zone(name: str) -> ZoneInfo:
    try:
        return ZoneInfo(str(name or "").strip())
    except (ZoneInfoNotFoundError, ValueError) as error:
        raise CronError(f"invalid timezone {name!r}") from error


def _value(text: str, lo: int, hi: int, names: dict[str, int] | None) -> int:
    if names and text.upper() in names:
        return names[text.upper()]
    if not text.isdigit():
        raise CronError(f"invalid value {text!r}")
    n = int(text)
    if not lo <= n <= hi:
        raise CronError(f"value {n} out of range {lo}-{hi}")
    return n


def _field(text: str, lo: int, hi: int, names: dict[str, int] | None = None) -> tuple[frozenset[int], bool]:
    values: set[int] = set()
    star = False
    for part in text.split(","):
        rng, slash, step_text = part.partition("/")
        step = 1
        if slash:
            if not step_text.isdigit() or int(step_text) < 1:
                raise CronError(f"invalid step in {part!r}")
            step = int(step_text)
        if rng in ("*", "?"):
            a, b = lo, hi
            star = star or step == 1
        else:
            first, dash, last = rng.partition("-")
            a = _value(first, lo, hi, names)
            b = _value(last, lo, hi, names) if dash else (hi if slash else a)
            if a > b:
                raise CronError(f"invalid range {rng!r}")
        values.update(range(a, b + 1, step))
    return frozenset(values), star


class Schedule:
    def __init__(self, expr: str) -> None:
        if len(str(expr or "").strip()) > CRON_MAX:
            raise CronError(f"cron expression must be {CRON_MAX} characters or fewer")
        parts = str(expr or "").split()
        if len(parts) != 5:
            raise CronError("expected 5 fields: minute hour day-of-month month day-of-week")
        self.expr = " ".join(parts)
        self.minutes = sorted(_field(parts[0], 0, 59)[0])
        self.hours = sorted(_field(parts[1], 0, 23)[0])
        self.dom, self.dom_star = _field(parts[2], 1, 31)
        self.months = _field(parts[3], 1, 12, MONTHS)[0]
        self.dow, self.dow_star = _field(parts[4], 0, 6, DOWS)

    def _day_matches(self, d: date) -> bool:
        if d.month not in self.months:
            return False
        dom_hit = d.day in self.dom
        dow_hit = (d.weekday() + 1) % 7 in self.dow
        if self.dom_star or self.dow_star:
            return dom_hit and dow_hit
        return dom_hit or dow_hit

    def _iter(self, tz: str, after: datetime) -> Iterator[datetime]:
        """``after`` 之后（不含）的触发时刻，UTC，升序。"""
        loc = zone(tz)
        after_utc = after.astimezone(timezone.utc)
        day = after_utc.astimezone(loc).date()
        for _ in range(HORIZON_DAYS):
            if self._day_matches(day):
                for h in self.hours:
                    for m in self.minutes:
                        wall = datetime(day.year, day.month, day.day, h, m)
                        at = wall.replace(tzinfo=loc).astimezone(timezone.utc)
                        if at.astimezone(loc).replace(tzinfo=None) != wall:
                            continue  # 夏令时跳过的时刻
                        if at > after_utc:
                            yield at
            day += timedelta(days=1)

    def next_times(self, tz: str, after: datetime, count: int) -> list[datetime]:
        out: list[datetime] = []
        for at in self._iter(tz, after):
            out.append(at)
            if len(out) >= count:
                break
        return out

    def between(self, tz: str, after: datetime, until: datetime) -> list[datetime]:
        """``(after, until]`` 里的全部触发时刻。"""
        out: list[datetime] = []
        for at in self._iter(tz, after):
            if at > until:
                break
            out.append(at)
        return out


def parse(expr: str) -> Schedule:
    return Schedule(expr)
