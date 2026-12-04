// 团队空间列表页正文：指标带、「数字员工状态」（全站员工按工位状态分档，唤不醒的单列原因）、搜索、
// 空间卡片墙（每张卡一排工位，按有风险 / 正常分段）或列表表格，下方是已删空间遗留的数字员工。
import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { getTeamSpace, type ControlPlaneOperator, type TeamSpaceEmployee, type TeamSpaceSummary } from "../../api";
import { CardGrid, EmptyState, GroupTitle, SegBar, Section, Segmented, Stat, Stats, StatusDot, Toolbar, usePersistedState } from "../../components/ui";
import { IconLayers, IconSearch, IconSpark, IconUsage, IconUsers } from "../../icons";
import { fmt, fmtCost } from "../insights/format";
import Orphans from "./Orphans";
import { hasRisk, SEAT_NAME, SEAT_ORDER, seatOf, spacePath, type Seat } from "./teamShared";

export default function SpaceList({
  token,
  spaces,
  orphans,
  loaded,
  onChanged,
}: {
  token: string;
  spaces: TeamSpaceSummary[];
  orphans: ControlPlaneOperator[];
  loaded: boolean;
  onChanged: () => void;
}) {
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [view, setView] = usePersistedState<"cards" | "table">("teams:view", "cards");
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return spaces.filter((s) => !q || `${s.name} ${s.slug} ${s.owners.map((o) => o.name).join(" ")}`.toLowerCase().includes(q));
  }, [spaces, query]);
  const totals = useMemo(
    () => ({
      employees: spaces.reduce((a, s) => a + s.employee_count, 0),
      runs: spaces.reduce((a, s) => a + s.runs_7d, 0),
      failed: spaces.reduce((a, s) => a + s.failed_runs_7d, 0),
      tokens: spaces.reduce((a, s) => a + s.tokens_7d, 0),
      cost: spaces.reduce((a, s) => a + s.cost_7d, 0),
      risky: spaces.filter(hasRisk).length,
    }),
    [spaces],
  );

  // 每个空间的员工（工位看板要用）；一个空间读不到只让它那张卡没工位
  const [staff, setStaff] = useState<Record<string, TeamSpaceEmployee[]>>({});
  useEffect(() => {
    let alive = true;
    void Promise.allSettled(spaces.map((sp) => getTeamSpace(token, sp.id))).then((rs) => {
      if (!alive) return;
      const out: Record<string, TeamSpaceEmployee[]> = {};
      rs.forEach((r, i) => { if (r.status === "fulfilled") out[spaces[i].id] = r.value.employees; });
      setStaff(out);
    });
    return () => { alive = false; };
  }, [token, spaces]);
  const allSeats = useMemo(() => Object.entries(staff).flatMap(([sid, es]) => es.map((e) => ({ e, sid, seat: seatOf(e) }))), [staff]);
  const seatCount = (k: Seat["key"]) => allSeats.filter((x) => x.seat.key === k).length;

  if (!loaded) return <EmptyState loading />;

  return (
    <>
      <Stats>
        <Stat icon={<IconLayers />} tone={totals.risky ? "warn" : undefined} label="团队空间" value={spaces.length} sub={totals.risky ? `${totals.risky} 个有风险` : undefined} />
        <Stat icon={<IconUsers />} label="数字员工" value={totals.employees} sub={orphans.length ? `遗留 ${orphans.length} 个` : undefined} />
        <Stat icon={<IconSpark />} tone={totals.failed ? "bad" : undefined} label="近 7 天运行" value={totals.runs} sub={totals.failed ? <span className="tag bad">{totals.failed} 次失败</span> : undefined} />
        <Stat icon={<IconUsage />} label="近 7 天 Token" value={fmt(totals.tokens)} sub={`费用 ${fmtCost(totals.cost)}`} />
      </Stats>

      {allSeats.length > 0 && (
        <Section title="数字员工状态" desc="待命：3 天内运行过；唤不醒：所有者不可用。">
          <SegBar parts={SEAT_ORDER.map((k) => ({ key: k, label: SEAT_NAME[k], value: seatCount(k), tone: ({ stuck: "bad", busy: "ok", ready: "info", idle: "off", archived: "off" } as const)[k] }))} />
          {seatCount("stuck") + seatCount("idle") > 0 && (
            <>
            <p className="seat-issues-h">需要关注 {seatCount("stuck") + seatCount("idle")} 个 · 共 {allSeats.length} 个工位</p>
            <ul className="seat-issues">
              {allSeats
                .filter((x) => x.seat.key === "stuck" || x.seat.key === "idle")
                .sort((a, b) => SEAT_ORDER.indexOf(a.seat.key) - SEAT_ORDER.indexOf(b.seat.key))
                .slice(0, 6)
                .map(({ e, sid, seat }) => (
                  <li key={e.id}>
                    <button type="button" onClick={() => navigate(spacePath(sid))}>
                      <span className={`seat ${seat.key}`}>{e.name.slice(0, 1)}</span>
                      <b className="cell-trunc" title={e.name}>{e.name}</b>
                      <span className="faint cell-trunc" title={spaces.find((x) => x.id === sid)?.name}>{spaces.find((x) => x.id === sid)?.name}</span>
                      <span className={`badge ${seat.tone === "bad" ? "danger" : "warn"}`}>{seat.label}</span>
                      <span className="seat-why">{seat.why}</span>
                    </button>
                  </li>
                ))}
            </ul>
            </>
          )}
        </Section>
      )}

      <Toolbar end={<>
        <span className="toolbar-count">{shown.length === spaces.length ? `共 ${spaces.length} 个` : `筛出 ${shown.length} / ${spaces.length}`}</span>
        <Segmented value={view} onChange={setView} options={[{ value: "cards", label: "卡片" }, { value: "table", label: "表格" }]} />
      </>}>
        <label className="input">
          <IconSearch />
          <input aria-label="搜索团队空间" placeholder="搜索空间或所有者" value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
      </Toolbar>

      {shown.length && view === "cards" ? (
        <SpaceCards spaces={shown} staff={staff} onOpen={(id) => navigate(spacePath(id))} />
      ) : shown.length ? (
        <div className="ltable">
          <table>
            <thead>
              <tr>
                <th>空间</th>
                <th className="r">成员</th>
                <th className="r">数字员工</th>
                <th className="r">近 7 天运行</th>
                <th className="r">近 7 天 Token</th>
                <th className="r">近 7 天费用（美元）</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((s) => (
                <tr key={s.id} data-id={s.id} className="clickable" onClick={() => navigate(spacePath(s.id))}>
                  <td>
                    <div className="cell-main">
                      <span className="ava">{s.name.slice(0, 1).toUpperCase()}</span>
                      <div>
                        <b className="cell-trunc" title={s.name}>{s.name}</b>
                        <div className="cell-sub" title={s.owners.map((o) => o.name).join("、") || undefined}>{s.owners.length ? s.owners.map((o) => o.name).join("、") : "无空间所有者"}</div>
                      </div>
                    </div>
                  </td>
                  <td className="r">{s.member_count}</td>
                  <td className="r">{s.employee_count}</td>
                  <td className="r">
                    {s.runs_7d}
                    {s.failed_runs_7d > 0 && <span className="team-failed"> （{s.failed_runs_7d} 失败）</span>}
                  </td>
                  <td className="r">{fmt(s.tokens_7d)}</td>
                  <td className="r">{fmtCost(s.cost_7d)}</td>
                  <td>
                    <Risks s={s} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <EmptyState>{spaces.length ? "没有符合条件的团队空间。" : "暂无团队空间。"}</EmptyState>
      )}

      <Orphans token={token} rows={orphans} onChanged={onChanged} />
    </>
  );
}

function Risks({ s }: { s: TeamSpaceSummary }) {
  return hasRisk(s) ? (
    <div className="team-risks">
      {s.no_active_owner && <StatusDot tone="bad">没有可用的空间所有者</StatusDot>}
      {s.stuck_employee_count > 0 && <StatusDot tone="warn">{s.stuck_employee_count} 个员工无人能唤醒</StatusDot>}
    </div>
  ) : (
    <StatusDot tone="ok">正常</StatusDot>
  );
}

/** 卡片墙：有风险的一段排前面，正常的一段在后；每个空间一张卡，点卡进详情。 */
/** 卡片下面一张对比表：每个空间近 7 天的运行（成功 / 失败分段）、Token、费用，按运行次数排。 */
function SpaceCompare({ spaces, onOpen }: { spaces: TeamSpaceSummary[]; onOpen: (id: string) => void }) {
  const rows = [...spaces].sort((a, b) => b.runs_7d - a.runs_7d);
  const maxRuns = Math.max(1, ...rows.map((r) => r.runs_7d));
  const maxTok = Math.max(1, ...rows.map((r) => r.tokens_7d));
  return (
    <Section title="近 7 天对比">
      <div className="team-cmp">
        <div className="team-cmp-row th"><span>空间</span><span>运行</span><span className="r">次数</span><span>Token</span><span className="r">费用</span></div>
        {rows.map((r) => (
          <button type="button" key={r.id} className="team-cmp-row" onClick={() => onOpen(r.id)}>
            <span className="team-cmp-name">{r.name}</span>
            <span className="team-cmp-bar" title={`成功 ${r.runs_7d - r.failed_runs_7d} · 失败 ${r.failed_runs_7d}`}>
              <i className="ok" style={{ width: `${((r.runs_7d - r.failed_runs_7d) / maxRuns) * 100}%` }} />
              <i className="bad" style={{ width: `${(r.failed_runs_7d / maxRuns) * 100}%` }} />
            </span>
            <span className="r num">{r.runs_7d}{r.failed_runs_7d > 0 && <span className="team-failed"> · {r.failed_runs_7d} 失败</span>}</span>
            <span className="team-cmp-tok"><span className="team-cmp-bar thin"><i className="info" style={{ width: `${(r.tokens_7d / maxTok) * 100}%` }} /></span><span className="num">{fmt(r.tokens_7d)}</span></span>
            <span className="r num">{fmtCost(r.cost_7d)}</span>
          </button>
        ))}
      </div>
    </Section>
  );
}

function Seats({ employees }: { employees?: TeamSpaceEmployee[] }) {
  if (!employees) return <div className="seats faint">工位读取中…</div>;
  if (!employees.length) return <div className="seats faint">还没有数字员工</div>;
  const list = employees.map((e) => ({ e, seat: seatOf(e) })).sort((a, b) => SEAT_ORDER.indexOf(a.seat.key) - SEAT_ORDER.indexOf(b.seat.key));
  const sum = SEAT_ORDER.map((k) => [k, list.filter((x) => x.seat.key === k).length] as const).filter(([, n]) => n);
  return (
    <div className="seats">
      <div className="seat-row">
        {list.map(({ e, seat }) => (
          <span key={e.id} className={`seat ${seat.key}`} title={`${e.name} · ${seat.label}：${seat.why}`}>{e.name.slice(0, 1)}</span>
        ))}
      </div>
      <span className="seat-sum">{sum.map(([k, n]) => `${n} ${SEAT_NAME[k]}`).join(" · ")}</span>
    </div>
  );
}

function SpaceCards({ spaces, staff, onOpen }: { spaces: TeamSpaceSummary[]; staff: Record<string, TeamSpaceEmployee[]>; onOpen: (id: string) => void }) {
  const risky = spaces.filter(hasRisk);
  const calm = spaces.filter((s) => !hasRisk(s));
  const card = (s: TeamSpaceSummary) => (
    <button type="button" key={s.id} data-id={s.id} className="ent team-ent" onClick={() => onOpen(s.id)}>
      <div className="ent-head">
        <span className="ava">{s.name.slice(0, 1).toUpperCase()}</span>
        <span className="ent-title">
          <b>{s.name}</b>
          <small>{s.owners.length ? `所有者 ${s.owners.map((o) => o.name).join("、")}` : "没有所有者"}</small>
        </span>
        {hasRisk(s) ? <span className="badge warn">有风险</span> : <span className="badge ok">正常</span>}
        <span className="ent-go" aria-hidden>›</span>
      </div>
      {hasRisk(s) && <Risks s={s} />}
      <Seats employees={staff[s.id]} />
      <dl className="ent-kv">
        <div><dt>成员</dt><dd>{s.member_count}</dd></div>
        <div><dt>数字员工</dt><dd>{s.employee_count}</dd></div>
        <div>
          <dt>近 7 天运行</dt>
          <dd>{s.runs_7d}{s.failed_runs_7d > 0 && <span className="team-failed"> · {s.failed_runs_7d} 失败</span>}</dd>
        </div>
      </dl>
      <div className="ent-foot">
        <span>近 7 天 Token <b className="num">{fmt(s.tokens_7d)}</b></span>
        <span className="sp" />
        <span>费用 <b className="num">{fmtCost(s.cost_7d)}</b></span>
      </div>
    </button>
  );
  return (
    <>
      {risky.length > 0 && <><GroupTitle tone="warn" title="有风险" count={risky.length} /><CardGrid>{risky.map(card)}</CardGrid></>}
      {calm.length > 0 && <><GroupTitle tone="ok" title="正常" count={calm.length} /><CardGrid>{calm.map(card)}</CardGrid></>}
      <SpaceCompare spaces={spaces} onOpen={onOpen} />
    </>
  );
}
