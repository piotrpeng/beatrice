"""节点自己记账：定时把引擎自己的调用记录导进 turns 表。

节点直接读两个引擎落在 Server 上的记录，按调用入账：

* **Claude**：cc-mgr daemon 逐条看 SDK 消息，按调用记账后追加写
  ``<personal_root>/state/ccmgr/usage-ledger.ndjson``（见
  ``maker-cc-manager/src/usage-meter.ts``）。这里每轮先导上一轮改名出来的
  ``usage-ledger.<ms>.ingest``、导完删掉，再把当前文件改名留给下一轮——daemon 每次
  追加都是「打开-写-关」，改名那一刻正在写的那一行落进改名后的文件，下一轮才读它。
* **Codex**：app-server 自己把每次模型调用写成 rollout 里的 ``token_usage_record``
  （``$CODEX_HOME/sessions`` 与 ``archived_sessions``），带唯一的 ``response_id``；
  子 agent 的记录也带根 thread（``payload.session_id``）。按文件记读到的偏移增量读。

每笔调用先按它自己带的来源找会话（Claude 账本里的会话号；Codex 的 turn 号，发起 turn 的入口登记过它属于哪条会话），
没有来源才按引擎会话号的绑定——同一个引擎会话会被几次运行先后续接，绑定只记得最后一次。
按 10 分钟累加进 turns、按记录键去重。
读取偏移和待入账记录先原子落盘，再删除已读取的 Claude 文件；数据库提交成功后才确认
待入账记录。数据库不可用时持续重试，节点重启不会丢掉待入账记录；归属超过
:data:`PENDING_DROP_SEC` 仍未知（多半是会话已删除）就丢弃并记一条告警。

每 :data:`SCAN_INTERVAL_SEC` 只扫有 daemon 在跑的账号，全部账号每 :data:`FULL_SCAN_SEC`
扫一遍，兜住 daemon 已经退出、记录还没读完的账号。

这些文件在 operator 自己的目录里，节点以 root 读：只读普通文件、不跟符号链接、
不出 operator 树，单文件每轮读取有上限。
"""

from __future__ import annotations

import logging
import os
import stat
import tempfile
import time
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

from awb_common import json_codec
from awb_common.store.types import _TZ, Operator

log = logging.getLogger("awb.usage_meter")

#: 扫描间隔。额度闸看的是 turns 表，间隔就是长轮里用量最多晚到多久。
SCAN_INTERVAL_SEC = 10.0
#: 归属仍未知超过多久后记录告警（每个会话只记一次），原始用量继续保留。
PENDING_WARN_SEC = 3600.0
#: 归属仍未知超过多久后丢弃：会话已删除时这些用量永远入不了账，留着只会每轮重扫。
PENDING_DROP_SEC = 86400.0
#: turn 登记留几天。待入账记录最多等 :data:`PENDING_DROP_SEC`，比它更早的登记不会再被查到。
TURN_BINDING_KEEP_DAYS = 2
#: 全部账号（含 daemon 没在跑的）多久扫一遍。
FULL_SCAN_SEC = 600.0
#: 单个文件每轮最多读这么多字节，剩下的下一轮接着读。
MAX_READ_BYTES = 32 * 1024 * 1024
#: 首次升级没有读取游标时沿用原有两天回看范围；此后靠持久化游标恢复。
BOOTSTRAP_LOOKBACK_SEC = 2 * 86400.0

LEDGER_NAME = "usage-ledger.ndjson"
LEDGER_INGEST_PREFIX = "usage-ledger."
LEDGER_INGEST_SUFFIX = ".ingest"


@dataclass
class MeteredRow:
    """一笔待入账的调用用量（两个引擎同形）。"""

    key: str
    engine: str
    engine_session_id: str
    #: 产生这笔调用的线程：Codex 子 agent 是自己的 thread；Claude 就是会话号本身。
    thread: str
    created_at: str
    model: str | None
    input_tokens: int = 0
    output_tokens: int = 0
    cache_read_tokens: int = 0
    cache_creation_tokens: int = 0
    total_cost_usd: float | None = None
    turn_group: str | None = None
    awb_session_id: str | None = None
    first_seen: float = field(default_factory=time.time)

    @property
    def tokens(self) -> int:
        return self.input_tokens + self.output_tokens + self.cache_read_tokens + self.cache_creation_tokens


def _count(v: Any) -> int:
    try:
        n = int(v or 0)
    except (TypeError, ValueError):
        return 0
    return n if n > 0 else 0


def _local_iso(ts: Any) -> str | None:
    """ISO 时间串 → 与 turns.created_at 同口径的上海时区串（报表按前 10 位取日）。"""
    if not isinstance(ts, str) or not ts:
        return None
    try:
        dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(_TZ).isoformat(timespec="seconds")


# ---------------------------------------------------------------------------
# 安全读 operator 目录里的文件
# ---------------------------------------------------------------------------


def _inside(path: Path, root: Path) -> bool:
    try:
        return os.path.commonpath([os.path.realpath(path), os.path.realpath(root)]) == os.path.realpath(root)
    except ValueError:
        return False


def _read_regular(path: Path, offset: int, limit: int) -> tuple[bytes, int] | None:
    """从 offset 读普通文件，不跟符号链接、不在 FIFO 上卡住。返回 (数据, 文件大小)。"""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            return None
        if offset >= st.st_size:
            return b"", st.st_size
        os.lseek(fd, offset, os.SEEK_SET)
        return os.read(fd, min(limit, st.st_size - offset)), st.st_size
    finally:
        os.close(fd)


def _complete_lines(data: bytes) -> tuple[list[bytes], int]:
    """只要完整的行（最后一个换行之前），返回 (行, 消耗的字节数)。"""
    end = data.rfind(b"\n") + 1
    if not end:
        return [], 0
    return [ln for ln in data[:end].split(b"\n") if ln.strip()], end


def _json_lines(lines: Iterable[bytes]) -> Iterable[dict[str, Any]]:
    for ln in lines:
        try:
            obj = json_codec.loads(ln)
        except ValueError:
            continue
        if isinstance(obj, dict):
            yield obj


# ---------------------------------------------------------------------------
# Claude：cc-mgr daemon 写的记账文件
# ---------------------------------------------------------------------------


def claude_row(obj: dict[str, Any]) -> MeteredRow | None:
    key = obj.get("id")
    esid = obj.get("engineSessionId")
    created = _local_iso(obj.get("ts"))
    if not isinstance(key, str) or not key or not isinstance(esid, str) or not esid or not created:
        return None
    cost = obj.get("costUsd")
    return MeteredRow(
        key=key,
        awb_session_id=obj.get("awbSessionId") if isinstance(obj.get("awbSessionId"), str) else None,
        engine="claude",
        engine_session_id=esid,
        thread=esid,
        created_at=created,
        model=obj.get("model") if isinstance(obj.get("model"), str) and obj.get("model") else None,
        input_tokens=_count(obj.get("input")),
        output_tokens=_count(obj.get("output")),
        cache_read_tokens=_count(obj.get("cacheRead")),
        cache_creation_tokens=_count(obj.get("cacheCreate")),
        total_cost_usd=float(cost) if isinstance(cost, (int, float)) and cost > 0 else None,
        turn_group=obj.get("turnGroup") if isinstance(obj.get("turnGroup"), str) else None,
    )


def take_claude_ledger(ledger_dir: Path, personal_root: Path, now_ms: int | None = None, *, offsets: dict[str, int] | None = None, prefix: str = "") -> tuple[list[MeteredRow], list[Path]]:
    """读出上一轮改名留下的记账文件，再把当前文件改名留给下一轮。

    返回 (记录, 读完可以删的文件)。删文件交给调用方，待入账记录持久化之后再删。
    """
    offsets = offsets if offsets is not None else {}
    rows: list[MeteredRow] = []
    done: list[Path] = []
    if not ledger_dir.is_dir() or ledger_dir.is_symlink() or not _inside(ledger_dir, personal_root):
        return rows, done
    try:
        names = sorted(os.listdir(ledger_dir))
    except OSError:
        return rows, done
    for name in names:
        if not (name.startswith(LEDGER_INGEST_PREFIX) and name.endswith(LEDGER_INGEST_SUFFIX)):
            continue
        path = ledger_dir / name
        offset = offsets.get(prefix + name, 0)
        got = _read_regular(path, offset, MAX_READ_BYTES)
        if got is None:
            continue
        data, size = got
        complete = offset + len(data) >= size
        lines, used = _complete_lines(data + (b"\n" if complete else b""))
        offsets[prefix + name] = min(size, offset + used)
        if complete:
            done.append(path)
        rows.extend(r for r in (claude_row(o) for o in _json_lines(lines)) if r)
    current = ledger_dir / LEDGER_NAME
    try:
        if stat.S_ISREG(os.lstat(current).st_mode):
            stamp = now_ms if now_ms is not None else int(time.time() * 1000)
            os.rename(current, ledger_dir / f"{LEDGER_INGEST_PREFIX}{stamp}{LEDGER_INGEST_SUFFIX}")
    except FileNotFoundError:
        pass
    except OSError:
        log.warning("usage meter: rotate claude ledger failed dir=%s", ledger_dir, exc_info=True)
    return rows, done


# ---------------------------------------------------------------------------
# Codex：rollout 里的 token_usage_record
# ---------------------------------------------------------------------------


@dataclass
class _RolloutState:
    offset: int = 0
    model: str | None = None
    turn_models: dict[str, str] = field(default_factory=dict)


def codex_rows_from_lines(objs: Iterable[dict[str, Any]], state: _RolloutState) -> list[MeteredRow]:
    """rollout 行 → 每次模型调用一笔。模型从同文件的 ``turn_context`` 取。"""
    out: list[MeteredRow] = []
    for obj in objs:
        kind = obj.get("type")
        payload = obj.get("payload") if isinstance(obj.get("payload"), dict) else {}
        if kind == "turn_context":
            model = payload.get("model")
            if isinstance(model, str) and model:
                state.model = model
                turn_id = payload.get("turn_id")
                if isinstance(turn_id, str) and turn_id:
                    state.turn_models[turn_id] = model
            continue
        if kind != "token_usage_record":
            continue
        usage = payload.get("usage") if isinstance(payload.get("usage"), dict) else {}
        root = payload.get("session_id") or payload.get("thread_id")
        response_id = payload.get("response_id")
        created = _local_iso(obj.get("timestamp"))
        if not isinstance(root, str) or not root or not created:
            continue
        thread = payload.get("thread_id") if isinstance(payload.get("thread_id"), str) else root
        key = response_id if isinstance(response_id, str) and response_id else None
        if key is None:
            ordinal = obj.get("ordinal")
            if ordinal is None:
                continue
            key = f"{thread}#{ordinal}"
        cached = _count(usage.get("cached_input_tokens"))
        cache_write = _count(usage.get("cache_write_input_tokens"))
        turn_id = payload.get("turn_id") if isinstance(payload.get("turn_id"), str) else None
        root_turn = payload.get("root_turn_id") if isinstance(payload.get("root_turn_id"), str) else None
        out.append(
            MeteredRow(
                key=key,
                engine="codex",
                engine_session_id=root,
                thread=thread,
                created_at=created,
                model=state.turn_models.get(turn_id or "") or state.model,
                # 与桌面同口径：未命中输入 = input - 命中 - 写缓存；output 已含 reasoning。
                input_tokens=max(0, _count(usage.get("input_tokens")) - cached - cache_write),
                output_tokens=_count(usage.get("output_tokens")),
                cache_read_tokens=cached,
                cache_creation_tokens=cache_write,
                turn_group=root_turn or turn_id,
            )
        )
    return out


class UsageMeter:
    """节点的记账扫描器。``scan_once`` 同步执行，节点在线程里定时调。"""

    def __init__(self, store: Any, *, codex_home: Any, ccmgr_dir: Any, live_operator_ids: Any, team_directories: Any = None) -> None:
        self._store = store
        # 两个目录回调都收 Operator，返回该 operator 的目录（Path）。
        self._team_directories = team_directories
        self._codex_home = codex_home
        self._ccmgr_dir = ccmgr_dir
        # 返回当前有 daemon 在跑的 operator id。
        self._live_operator_ids = live_operator_ids
        self._rollouts: dict[str, _RolloutState] = {}
        self._pending: set[str] = set()
        #: 已告警过的会话，同一个会话每轮重扫不再重复告警（进程内记忆，重启后再报一次）。
        self._warned: set[tuple[str, ...]] = set()
        #: 本轮扫描是否改动了要落盘的状态；没改就不重写 checkpoint。
        self._dirty = False
        self._last_full = 0.0
        #: 上一轮新入账了用量的账号——还有东西在烧额度，额度叫停只看它们（见 ``quota_stop``）。
        self.charged: list[Operator] = []
        self.changed_user_ids: set[str] = set()
        #: 上一轮各会话（``sess_*``）新入账的 token 分项：数字员工运行的那几个转给控制面，记进那次运行的用量、
        #: 算到叫它干活的人头上（见 ``TeamRunner.relay_payer_usage``）
        self.charged_sessions: dict[str, dict[str, int]] = {}

    # -- 入口 --------------------------------------------------------------

    def scan_once(self, operator_ids: set[str] | None = None) -> dict[str, int]:
        totals = {"recorded": 0, "pending": 0}
        self.charged = []
        self.changed_user_ids.clear()
        self.charged_sessions = {}
        now = time.time()
        try:
            if operator_ids is None:
                operators = self._store.list_operators()
            else:
                operators = [op for operator_id in operator_ids if (op := self._store.get_operator(operator_id))]
            full = operator_ids is None and now - self._last_full >= FULL_SCAN_SEC
            if full:
                self._last_full = now
            elif operator_ids is None:
                live = set(self._live_operator_ids()) | set(self._pending)
                operators = [op for op in operators if op.id in live]
        except Exception:  # noqa: BLE001 — 库读不到就本轮不动
            log.warning("usage meter: list operators failed", exc_info=True)
            return totals
        if full:
            try:
                self._store.prune_usage_turn_bindings(TURN_BINDING_KEEP_DAYS)
            except Exception:  # noqa: BLE001 — 清不掉下一次全量扫描再清，不挡入账
                log.warning("usage meter: prune turn bindings failed", exc_info=True)
        for op in operators:
            if not getattr(op, "personal_root", None):
                continue
            try:
                got = self._scan_operator(op)
            except Exception:  # noqa: BLE001 — 单个 operator 失败不拖累别人
                log.exception("usage meter: scan failed operator=%s", op.id)
                continue
            totals["recorded"] += got["recorded"]
            totals["pending"] += got["pending"]
        return totals

    # -- 单个 operator ----------------------------------------------------

    def _scan_operator(self, op: Operator) -> dict[str, int]:
        from awb_common.store.usage_metering import MeteredCall

        root = Path(op.personal_root)
        checkpoint = Path(self._store.operators_root) / ".usage-meter" / f"{op.id}.json"
        try:
            saved = json_codec.loads(checkpoint.read_bytes())
        except FileNotFoundError:
            saved = {}
        self._bootstrap = not saved
        self._dirty = False
        self._rollouts = {k: _RolloutState(**v) for k, v in saved.get("rollouts", {}).items()}
        offsets = saved.get("ledgers", {})
        offsets_before = dict(offsets)
        groups: dict[tuple[str, str], list[MeteredRow]] = {}
        ledger_rows, done = take_claude_ledger(Path(self._ccmgr_dir(op)), root, offsets=offsets)
        codex_dirs = [("", Path(self._codex_home(op)), root)]
        finished_offsets = [p.name for p in done]
        if self._team_directories is not None:
            for key, scope_root, home, ledger in self._team_directories(op):
                prefix = key + "/"
                scoped_rows, finished = take_claude_ledger(ledger, ledger.parent.parent.parent, offsets=offsets,
                                                          prefix=prefix)
                ledger_rows.extend(scoped_rows)
                done.extend(finished)
                finished_offsets.extend(prefix + p.name for p in finished)
                codex_dirs.append((prefix, home, scope_root))
        codex_rows = self._codex_rows(codex_dirs)
        rows = [*(MeteredRow(**r) for r in saved.get("pending", [])), *ledger_rows, *codex_rows]
        if ledger_rows or done or offsets != offsets_before:
            self._dirty = True
        # 读完的账本不再需要偏移；先落盘再删文件，删失败下一轮重读、按记录键去重。
        for key in finished_offsets:
            offsets.pop(key, None)
        # 删除失败的账本会重读；同一笔只需在待入账队列里留一份。
        for row in {(r.engine, r.key): r for r in rows}.values():
            groups.setdefault((row.engine, row.engine_session_id), []).append(row)
        self._pending.add(op.id)
        self._checkpoint(checkpoint, groups, offsets)
        for path in done:
            try:
                os.unlink(path)
            except OSError:
                continue

        # 账本里带着会话号的，补上引擎会话号的绑定和续接号。同一个引擎会话被几次运行续接时按记录时间排，
        # 最后续接它的会话留在绑定上（只给没带来源的记录兜底用）。
        latest: dict[tuple[str, str, str], str] = {}
        for rows in groups.values():
            for r in rows:
                if r.awb_session_id:
                    ctx = (r.awb_session_id, r.engine, r.engine_session_id)
                    latest[ctx] = max(latest.get(ctx, ""), r.created_at)
        for sid, engine, native_id in sorted(latest, key=latest.__getitem__):
            try:
                self._store.bind_usage_session(op, sid, native_id, engine=engine)
                self._store.sync_session_resume(op, sid, engine, native_id)
            except ValueError as error:
                if ("unresolved", op.id, sid) not in self._warned:
                    self._warned.add(("unresolved", op.id, sid))
                    log.warning("usage meter: unresolved session operator=%s session=%s: %s", op.id, sid, error)
        owners = self._owners(op, groups) if groups else {}
        calls: list[MeteredCall] = []
        keep: dict[tuple[str, str], list[MeteredRow]] = {}
        now = time.time()
        for pair, group in groups.items():
            rows = []
            for r in group:
                session_id = owners.get((r.engine, r.key))
                if session_id is None:
                    rows.append(r)
                elif r.tokens or r.total_cost_usd:
                    calls.append(self._metered_call(r, session_id))
            if rows:
                expired = [r for r in rows if now - r.first_seen >= PENDING_DROP_SEC]
                if expired:
                    self._dirty = True
                    age = now - min(r.first_seen for r in expired)
                    log.warning("usage meter: attribution dropped after %.0fh operator=%s engine=%s session=%s "
                                "rows=%d tokens=%d", age / 3600, op.id, *pair, len(expired), sum(r.tokens for r in expired))
                    rows = [r for r in rows if now - r.first_seen < PENDING_DROP_SEC]
                    if not rows:
                        self._warned.discard(("pending", op.id, *pair))
                        continue
                age = now - min(r.first_seen for r in rows)
                keep[pair] = rows
                if age >= PENDING_WARN_SEC and ("pending", op.id, *pair) not in self._warned:
                    self._warned.add(("pending", op.id, *pair))
                    log.warning("usage meter: attribution pending operator=%s engine=%s session=%s rows=%d",
                                op.id, *pair, len(rows))
        recorded, by_session = self._store.ingest_metered_calls(op, calls) if calls else (0, {})
        tokens = sum(sum(usage.values()) for usage in by_session.values())
        for sid, usage in by_session.items():
            acc = self.charged_sessions.setdefault(sid, dict.fromkeys(usage, 0))
            for f, n in usage.items():
                acc[f] += n
        if calls:
            # 这些记录从 pending 变成已入账（哪怕库按 key 去重、recorded=0），
            # checkpoint 必须重写，否则重启后还会拿旧 pending 再导一遍。
            self._dirty = True
        if tokens:
            self._record_quota(op, tokens)
            self.charged.append(op)
        if recorded and op.kind == "human":
            self.changed_user_ids.add(op.name)
        self._checkpoint(checkpoint, keep, offsets)
        if keep:
            self._pending.add(op.id)
        else:
            self._pending.discard(op.id)
        return {"recorded": recorded, "pending": sum(len(v) for v in keep.values())}

    def _owners(self, op: Operator, groups: dict[tuple[str, str], list[MeteredRow]]) -> dict[tuple[str, str], str]:
        """每笔调用归哪条会话，``{(引擎, 记录键): 会话 id}``，找不到的不出。

        一个引擎会话会被几次运行先后续接（数字员工在同一任务上的每次运行各开一条会话），所以先认记录自己带的来源：
        Claude 账本记着发起调用的会话号，Codex 按 turn 号查发起这个 turn 的会话（子 agent 的调用按根 turn）。
        都没有时才按引擎会话号的绑定算，绑定只记最后续接的那条会话。
        """
        rows = [r for group in groups.values() for r in group]
        tagged = {r.awb_session_id for r in rows if r.awb_session_id}
        alive = self._store.existing_session_ids(op.id, tagged) if tagged else set()
        turns = {(r.engine, r.turn_group) for r in rows if r.engine == "codex" and r.turn_group}
        by_turn = self._store.turn_session_ids(op.id, turns) if turns else {}
        bound = self._store.metered_session_ids(op.id, groups)
        owners: dict[tuple[str, str], str] = {}
        for r in rows:
            if r.awb_session_id in alive:
                sid = r.awb_session_id
            else:
                sid = by_turn.get((r.engine, r.turn_group or "")) or bound.get((r.engine, r.engine_session_id))
            if sid:
                owners[(r.engine, r.key)] = sid
        return owners

    @staticmethod
    def _metered_call(r: MeteredRow, session_id: str) -> Any:
        from awb_common.store.usage_metering import MeteredCall

        return MeteredCall(
            key=r.key,
            session_id=session_id,
            engine=r.engine,
            engine_session_id=r.engine_session_id,
            thread=r.thread,
            created_at=r.created_at,
            model=r.model,
            input_tokens=r.input_tokens,
            output_tokens=r.output_tokens,
            cache_read_tokens=r.cache_read_tokens,
            cache_creation_tokens=r.cache_creation_tokens,
            total_cost_usd=r.total_cost_usd,
            turn_group=r.turn_group,
        )

    def _checkpoint(self, path: Path, groups: dict, offsets: dict[str, int]) -> None:
        # 没变化就不重写；但第一次仍要落一份空 checkpoint——没有它，下次启动会走 bootstrap
        # 规则把「比回溯窗口旧」的 rollout 直接跳过，刚入账的用量就丢了。
        if not self._dirty and path.exists():
            return
        data = json_codec.dump_bytes({
            "pending": [asdict(r) for rows in groups.values() for r in rows],
            "rollouts": {k: asdict(v) for k, v in self._rollouts.items()},
            "ledgers": offsets,
        })
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, temp = tempfile.mkstemp(dir=path.parent, suffix=".tmp")
        try:
            with os.fdopen(fd, "wb") as out:
                out.write(data)
                out.flush()
                os.fsync(out.fileno())
            os.replace(temp, path)
            if os.name != "nt":
                directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
                try:
                    os.fsync(directory)
                finally:
                    os.close(directory)
        finally:
            if os.path.exists(temp):
                os.unlink(temp)
        self._dirty = False

    def _record_quota(self, op: Operator, tokens: int) -> None:
        try:
            from awb_common.quota.token import record

            record(op, tokens=tokens)
        except Exception:  # noqa: BLE001 — 增量失败不影响记账，冷加载 SUM 本就算得对
            pass

    def _codex_rows(self, directories: list[tuple[str, Path, Path]]) -> list[MeteredRow]:
        from awb_node.session.codex_host import note_rollout_paths

        out: list[MeteredRow] = []
        seen: set[str] = set()
        for prefix, home, root in directories:
            paths: list[Path] = []
            for sub in ("sessions", "archived_sessions"):
                top = home / sub
                if not top.is_dir() or top.is_symlink() or not _inside(top, root):
                    continue
                for dirpath, dirnames, filenames in os.walk(top, followlinks=False):
                    for name in filenames:
                        if not (name.startswith("rollout-") and name.endswith(".jsonl")):
                            continue
                        path = Path(dirpath) / name
                        seen.add(prefix + name)
                        paths.append(path)
                        out.extend(self._read_rollout(path, prefix + name))
            # 回收（codex_host.rollout_path）查的是同一份目录布局：这次走完顺手登记，
            # 它就不用再为每个空闲 thread 把两棵树走一遍。
            note_rollout_paths(home, paths)
        # 被删掉 / 回收的会话不再有文件：游标顺手清掉，checkpoint 才不会无限长。
        for key in [k for k in self._rollouts if k not in seen]:
            del self._rollouts[key]
            self._dirty = True
        return out

    def _read_rollout(self, path: Path, key: str) -> list[MeteredRow]:
        # 归档会把文件从 sessions/ 挪到 archived_sessions/：按文件名（含 threadId）记偏移，
        # 挪过去也接着读，不从头再来。
        try:
            st = os.lstat(path)
        except OSError:
            return []
        if not stat.S_ISREG(st.st_mode):
            return []
        state = self._rollouts.get(key)
        if state is None:
            state = self._rollouts[key] = _RolloutState()
            self._dirty = True
            if self._bootstrap and st.st_mtime < time.time() - BOOTSTRAP_LOOKBACK_SEC:
                state.offset = st.st_size
        if st.st_size < state.offset:
            # 文件被截短 / 重写：从头再读，重复的靠确定性 id 去重。
            state.offset = 0
            self._dirty = True
        if st.st_size == state.offset:
            return []
        got = _read_regular(path, state.offset, MAX_READ_BYTES)
        if got is None:
            return []
        lines, used = _complete_lines(got[0])
        if used:
            state.offset += used
            self._dirty = True
        rows = codex_rows_from_lines(_json_lines(lines), state)
        if rows:
            # turn_context 也会改 state（当前模型 / turn→模型表），有记录就算变化。
            self._dirty = True
        return rows
