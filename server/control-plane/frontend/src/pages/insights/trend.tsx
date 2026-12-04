// 概览和用量共用的「对照与洞察」：上一周期对照、涨跌标记、面积趋势图、自动洞察。
import { ReactNode, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { EmptyState, Section, usePersistedState, type Tone } from "../../components/ui";
import { addDaysISO, daysBetween, fmt, fmtCost, fmtExact } from "./format";
import { niceTicks, type DailyRow } from "./parts";

/** 和 [start, end] 等长、紧挨在它前面的那一段。 */
export function prevWindow(start: string, end: string) {
  const days = daysBetween(start, end);
  return { start: addDaysISO(start, -days), end: addDaysISO(start, -1), days };
}

/** 环比百分比；上期为 0 时算不出，返回 null。 */
export function pctChange(cur: number, prev: number | null | undefined): number | null {
  if (prev == null || prev === 0) return null;
  return ((cur - prev) / prev) * 100;
}

/** 涨跌标记：↑ 32% 较上期。value 为 null 不渲染；pt=百分点；invert=涨了是坏事。 */
export function Delta({ value, pt, invert, label = "较上期" }: { value: number | null; pt?: boolean; invert?: boolean; label?: ReactNode }) {
  if (value === null || !Number.isFinite(value)) return null;
  const flat = Math.abs(value) < (pt ? 0.05 : 0.5);
  const up = value > 0;
  const cls = flat ? "flat" : up !== !!invert ? "up" : "down";
  const abs = Math.abs(value);
  const num = pt ? `${abs.toFixed(1)} 个点` : up && abs >= 500 ? `${Math.round(1 + value / 100)} 倍` : `${abs >= 100 ? Math.round(abs) : abs.toFixed(abs >= 10 ? 0 : 1)}%`;
  return (
    <span className={`delta ${cls}`}>
      <b>{flat ? "持平" : `${up ? "↑" : "↓"} ${num}`}</b>
      {label && <em>{label}</em>}
    </span>
  );
}

type Totals = { input_tokens?: number; cache_read_tokens?: number; cache_creation_tokens?: number; total_tokens?: number; total_cost_usd?: number; turns?: number };
export function cacheRate(t?: Totals | null): number | null {
  if (!t) return null;
  const read = t.cache_read_tokens || 0;
  const all = read + (t.input_tokens || 0) + (t.cache_creation_tokens || 0);
  return all > 0 ? (read / all) * 100 : null;
}

// ---------- 面积趋势图 ----------

type Metric = "tokens" | "cost" | "turns";
const METRICS: { key: Metric; label: string; invert?: boolean; get: (r: DailyRow) => number; show: (v: number) => string; tick: (v: number) => string }[] = [
  { key: "tokens", label: "Token", get: (r) => r.total_tokens || 0, show: fmt, tick: (v) => (v ? fmt(v) : "0") },
  { key: "cost", label: "费用", invert: true, get: (r) => r.total_cost_usd || 0, show: fmtCost, tick: (v) => `$${+v.toFixed(2)}` },
  { key: "turns", label: "轮次", get: (r) => r.turns || 0, show: (v) => fmtExact(v), tick: (v) => String(+v.toFixed(1)) },
];

/** 单调三次曲线（Fritsch–Carlson），不会冲到 0 以下或越过峰值。 */
function smoothPath(pts: [number, number][]) {
  const n = pts.length;
  if (n < 2) return n ? `M${pts[0][0]},${pts[0][1]}` : "";
  const s: number[] = [];
  for (let i = 0; i < n - 1; i++) s.push((pts[i + 1][1] - pts[i][1]) / (pts[i + 1][0] - pts[i][0]));
  const t = pts.map((_, i) => (i === 0 ? s[0] : i === n - 1 ? s[n - 2] : s[i - 1] * s[i] <= 0 ? 0 : (s[i - 1] + s[i]) / 2));
  for (let i = 0; i < n - 1; i++) {
    if (s[i] === 0) {
      t[i] = 0;
      t[i + 1] = 0;
      continue;
    }
    const a = t[i] / s[i];
    const b = t[i + 1] / s[i];
    const h = a * a + b * b;
    if (h > 9) {
      const k = 3 / Math.sqrt(h);
      t[i] = k * a * s[i];
      t[i + 1] = k * b * s[i];
    }
  }
  let d = `M${pts[0][0]},${pts[0][1]}`;
  for (let i = 0; i < n - 1; i++) {
    const dx = (pts[i + 1][0] - pts[i][0]) / 3;
    d += ` C${pts[i][0] + dx},${pts[i][1] + t[i] * dx} ${pts[i + 1][0] - dx},${pts[i + 1][1] - t[i + 1] * dx} ${pts[i + 1][0]},${pts[i + 1][1]}`;
  }
  return d;
}

const W = 1000;
const H = 260;
const label = (day: string, g: "day" | "hour") => (g === "hour" ? `${day.slice(11)}:00` : day.slice(5));

function AreaChart({ rows, prev, metric, granularity, focus }: { rows: DailyRow[]; prev: DailyRow[]; metric: (typeof METRICS)[number]; granularity: "day" | "hour"; focus?: string | null }) {
  const [hover, setHover] = useState<number | null>(null);
  const plot = useRef<HTMLDivElement>(null);
  const cur = rows.map(metric.get);
  const old = prev.length === rows.length ? prev.map(metric.get) : [];
  const { ticks, top } = niceTicks(Math.max(0, ...cur, ...old));
  const x = (i: number) => (rows.length > 1 ? (i / (rows.length - 1)) * W : W / 2);
  const y = (v: number) => H - (v / top) * H;
  const line = smoothPath(cur.map((v, i) => [x(i), y(v)]));
  const area = rows.length > 1 ? `${line} L${W},${H} L0,${H} Z` : "";
  const oldLine = old.length ? smoothPath(old.map((v, i) => [x(i), y(v)])) : "";
  const step = Math.max(1, Math.ceil(rows.length / 8));
  const move = (e: React.MouseEvent) => {
    const r = plot.current?.getBoundingClientRect();
    if (!r || !rows.length) return;
    const f = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    setHover(Math.round(f * (rows.length - 1)));
  };
  const pinned = focus ? rows.findIndex((r) => r.day === focus) : -1;
  const h = hover !== null && hover < rows.length ? hover : pinned >= 0 ? pinned : null;
  const left = h === null ? 0 : (x(h) / W) * 100;
  return (
    <div className="area">
      <div className="area-y" aria-hidden>
        {[...ticks].reverse().map((t) => (
          <span key={t}>{metric.tick(t)}</span>
        ))}
      </div>
      <div className="area-plot" ref={plot} onMouseMove={move} onMouseLeave={() => setHover(null)}>
        <div className="chart-grid" aria-hidden>
          {ticks.map((t) => (
            <i key={t} />
          ))}
        </div>
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`${metric.label}趋势`}>
          <defs>
            <linearGradient id="area-fill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" style={{ stopColor: "var(--t1)", stopOpacity: 0.1 }} />
              <stop offset="100%" style={{ stopColor: "var(--t1)", stopOpacity: 0 }} />
            </linearGradient>
          </defs>
          {area && <path d={area} fill="url(#area-fill)" />}
          {oldLine && <path className="area-prev" d={oldLine} />}
          <path className="area-line" d={line} />
        </svg>
        {h !== null && (
          <>
            <i className={`area-cursor${hover === null ? " pinned" : ""}`} style={{ left: `${left}%` }} />
            <i className="area-dot" style={{ left: `${left}%`, top: `${(y(cur[h]) / H) * 100}%` }} />
            <div className={`area-tip${left > 60 ? " flip" : ""}`} style={{ left: `${left}%` }}>
              <b>{granularity === "hour" ? `${rows[h].day.slice(0, 10)} ${label(rows[h].day, "hour")}` : rows[h].day}</b>
              {METRICS.map((m) => (
                <span key={m.key} className={m.key === metric.key ? "on" : ""}>
                  <em>{m.label}</em>
                  {m.show(m.get(rows[h]))}
                </span>
              ))}
              {old.length > 0 && (
                <span className="prev">
                  <em>上期 {label(prev[h].day, granularity)}</em>
                  {metric.show(old[h])}
                </span>
              )}
            </div>
          </>
        )}
        <div className="area-x" aria-hidden>
          {rows.map((r, i) =>
            i % step === 0 || i === rows.length - 1 ? (
              <span key={r.day} style={{ left: `${(x(i) / W) * 100}%` }}>
                {label(r.day, granularity)}
              </span>
            ) : null,
          )}
        </div>
      </div>
    </div>
  );
}

/** 趋势卡：头部三格（Token / 费用 / 轮次，带环比，点选切换），下面面积图，虚线是上一周期。 */
export function TrendPanel({
  title,
  desc,
  actions,
  daily,
  prev,
  granularity = "day",
  loading,
  error,
  empty = "暂无趋势",
  focus,
}: {
  title: ReactNode;
  desc?: ReactNode;
  actions?: ReactNode;
  daily: DailyRow[];
  prev?: DailyRow[] | null;
  /** 洞察里点中的那一天 / 那一小时，图上钉住显示 */
  focus?: string | null;
  granularity?: "day" | "hour";
  loading?: boolean;
  error?: string;
  empty?: ReactNode;
}) {
  const [key, setKey] = usePersistedState<Metric>("trend.metric", "tokens");
  const metric = METRICS.find((m) => m.key === key) || METRICS[0];
  const hasPlot = !error && !loading && daily.length > 0;
  const sum = (rows: DailyRow[] | null | undefined, m: (typeof METRICS)[number]) => (rows ? rows.reduce((a, r) => a + m.get(r), 0) : null);
  return (
    <Section title={title} desc={desc} actions={actions} flush className="tp">
      <div className="tp-tabs" role="tablist">
        {METRICS.map((m) => {
          const v = sum(daily, m) || 0;
          return (
            <button key={m.key} type="button" role="tab" aria-selected={m.key === metric.key} className={`tp-tab${m.key === metric.key ? " on" : ""}`} onClick={() => setKey(m.key)}>
              <span className="tp-l">{m.label === "Token" ? "总 Token" : m.label === "费用" ? "总费用" : "总轮次"}</span>
              <b>{m.show(v)}</b>
              <span className="tp-delta"><Delta invert={m.invert} value={pctChange(v, sum(prev, m))} /></span>
            </button>
          );
        })}
      </div>
      <div className="tp-plot">
        {hasPlot ? (
          <AreaChart rows={daily} prev={prev || []} metric={metric} granularity={granularity} focus={focus} />
        ) : (
          <EmptyState loading={loading && !error}>{error ? `读取失败：${error}` : empty}</EmptyState>
        )}
      </div>
      <div className={hasPlot ? "tp-legend" : "tp-legend tp-legend-hidden"} aria-hidden={!hasPlot || undefined}>
        <span><i className="cur" />本期</span>
        {prev && prev.length === daily.length && <span><i className="prev" />上一周期</span>}
      </div>
    </Section>
  );
}

// ---------- 洞察 ----------

/** day：点这条时在趋势图上钉住的时间桶；to：点了跳去的页面。 */
export type Insight = { key: string; tone: Tone; icon: ReactNode; title: ReactNode; detail?: ReactNode; to?: string; day?: string };

type OpRow = { operator: string; operator_id?: string; total_tokens: number; total_cost_usd?: number; turns?: number };
type ModelRow = { engine: string; model: string; total_tokens: number };
export type UsageLike = { totals?: Totals; daily?: DailyRow[]; per_operator?: OpRow[]; models?: ModelRow[]; granularity?: "day" | "hour" };

const pct = (v: number) => `${v >= 10 ? Math.round(v) : v.toFixed(1)}%`;
const names = (xs: string[], n = 3) => xs.slice(0, n).join("、") + (xs.length > n ? ` 等 ${xs.length} 个` : "");

/** 从本期 / 上期用量里挑出值得一看的变化。纯函数，规则按重要性排。 */
export function usageInsights(
  cur: UsageLike | null | undefined,
  prev: UsageLike | null | undefined,
  opts: { nameOf: (op: string) => string; isAi?: (row: OpRow) => boolean | undefined; usageTo?: (tab: string) => string },
): Insight[] {
  if (!cur) return [];
  const out: Insight[] = [];
  const to = opts.usageTo;
  const total = cur.totals?.total_tokens || 0;
  const prevTotal = prev?.totals?.total_tokens || 0;
  const ops = [...(cur.per_operator || [])].filter((r) => r.total_tokens > 0).sort((a, b) => b.total_tokens - a.total_tokens);
  const prevOps = new Map((prev?.per_operator || []).map((r) => [r.operator, r.total_tokens || 0]));

  if (total === 0) {
    out.push({ key: "none", tone: "off", icon: <IcoFlat />, title: "所选范围内没有用量", detail: prevTotal ? `上一周期用了 ${fmt(prevTotal)} Token` : "上一周期也没有" });
    return out;
  }

  // 1. 总量环比
  const ch = pctChange(total, prevTotal);
  if (ch !== null && Math.abs(ch) >= 5) {
    const costCh = pctChange(cur.totals?.total_cost_usd || 0, prev?.totals?.total_cost_usd);
    // 归因：变化量里贡献最大的那个账号
    const curOps = new Map(ops.map((r) => [r.operator, r.total_tokens]));
    const keys = new Set([...curOps.keys(), ...prevOps.keys()]);
    let who = "";
    let part = 0;
    for (const k of keys) {
      const d = (curOps.get(k) || 0) - (prevOps.get(k) || 0);
      if (Math.sign(d) === Math.sign(ch) && Math.abs(d) > Math.abs(part)) {
        who = k;
        part = d;
      }
    }
    const share = who ? Math.round((Math.abs(part) / Math.abs(total - prevTotal)) * 100) : 0;
    out.push({
      key: "total",
      tone: "info",
      icon: ch > 0 ? <IcoUp /> : <IcoDown />,
      title: <>Token 比上期{ch > 0 ? "多" : "少"} <b>{pct(Math.abs(ch))}</b></>,
      detail: who && share >= 30
        ? `主要因为 ${opts.nameOf(who)} ${part > 0 ? "多用" : "少用"}了 ${fmt(Math.abs(part))}${
            share > 100 ? `，其他账号合计${part > 0 ? "少用" : "多用"} ${fmt(Math.abs(part) - Math.abs(total - prevTotal))}` : `（占变化的 ${share}%）`
          }${costCh !== null ? `；费用${costCh >= 0 ? "涨" : "降"} ${pct(Math.abs(costCh))}` : ""}`
        : `${fmt(prevTotal)} → ${fmt(total)}${costCh !== null ? `；费用${costCh >= 0 ? "涨" : "降"} ${pct(Math.abs(costCh))}` : ""}`,
    });
  } else if (prev && prevTotal === 0) {
    out.push({ key: "total", tone: "info", icon: <IcoUp />, title: "上一周期没有用量，本期是新增", detail: `本期 ${fmt(total)} Token` });
  }

  // 2. 峰值
  const daily = cur.daily || [];
  if (daily.length >= 3) {
    const peak = daily.reduce((a, r) => ((r.total_tokens || 0) > (a.total_tokens || 0) ? r : a), daily[0]);
    const mean = total / daily.length;
    const ratio = mean > 0 ? (peak.total_tokens || 0) / mean : 0;
    const hour = cur.granularity === "hour";
    if (ratio >= 1.5)
      out.push({
        key: "peak",
        tone: "info",
        icon: <IcoPeak />,
        title: `${hour ? `${Number(peak.day.slice(11))} 点` : peak.day.slice(5)}是用量高峰`,
        detail: `${fmt(peak.total_tokens || 0)} Token，是${hour ? "小时" : "日"}均的 ${ratio.toFixed(1)} 倍 · 点一下在图上定位`,
        day: peak.day,
      });
    const idle = daily.filter((r) => !r.total_tokens).length;
    if (!hour && idle >= Math.max(2, daily.length / 3)) out.push({ key: "idle", tone: "off", icon: <IcoFlat />, title: `${daily.length} 天里有 ${idle} 天没有任何用量` });
  }

  // 3. 集中度
  if (ops.length >= 3) {
    const s1 = (ops[0].total_tokens / total) * 100;
    const s3 = (ops.slice(0, 3).reduce((a, r) => a + r.total_tokens, 0) / total) * 100;
    out.push(
      s1 >= 40
        ? { key: "conc", tone: "warn", icon: <IcoPie />, title: <>{opts.nameOf(ops[0].operator)} 一个账号用掉 <b>{pct(s1)}</b></>, detail: `共 ${ops.length} 个账号有用量；前 3 个合计 ${pct(s3)}`, to: to?.("account") }
        : { key: "conc", tone: "info", icon: <IcoPie />, title: <>前 3 个账号用掉 <b>{pct(s3)}</b></>, detail: names(ops.slice(0, 3).map((r) => opts.nameOf(r.operator))), to: to?.("account") },
    );
  }

  // 4. 涨得最快 / 新出现 / 沉寂
  if (prev) {
    const risers = ops
      .map((r) => ({ r, d: r.total_tokens - (prevOps.get(r.operator) || 0), p: prevOps.get(r.operator) || 0 }))
      .filter((x) => x.p > 0 && x.d > 0)
      .sort((a, b) => b.d - a.d);
    if (risers.length && risers[0].d >= total * 0.05)
      out.push({
        key: "riser",
        tone: "info",
        icon: <IcoUp />,
        title: <>{opts.nameOf(risers[0].r.operator)} 涨得最多</>,
        detail: risers[0].d / risers[0].p > 5 ? `从 ${fmt(risers[0].p)} 涨到 ${fmt(risers[0].r.total_tokens)} Token` : `多用了 ${fmt(risers[0].d)} Token（↑ ${pct((risers[0].d / risers[0].p) * 100)}）`,
        to: risers[0].r.operator_id ? `/operators/${encodeURIComponent(risers[0].r.operator_id)}` : undefined,
      });
    const fresh = ops.filter((r) => !prevOps.get(r.operator));
    if (fresh.length) out.push({ key: "new", tone: "ok", icon: <IcoNew />, title: `${fresh.length} 个账号本期第一次有用量`, detail: names(fresh.map((r) => opts.nameOf(r.operator))) });
    const curSet = new Set(ops.map((r) => r.operator));
    const quiet = [...prevOps.entries()].filter(([k, v]) => v > 0 && !curSet.has(k)).map(([k]) => k);
    if (quiet.length) out.push({ key: "quiet", tone: "warn", icon: <IcoFlat />, title: `${quiet.length} 个上期在用的账号本期没用`, detail: names(quiet.map(opts.nameOf)) });
  }

  // 5. 缓存命中率
  const cr = cacheRate(cur.totals);
  if (cr !== null) {
    const pr = cacheRate(prev?.totals);
    const diff = pr === null ? null : cr - pr;
    out.push({
      key: "cache",
      tone: cr < 30 ? "warn" : "ok",
      icon: <IcoBolt />,
      title: <>缓存命中率 <b>{pct(cr)}</b></>,
      detail: cr < 30 ? "偏低：多数输入没吃到缓存，费用会偏高" : diff !== null && Math.abs(diff) >= 1 ? `比上期${diff > 0 ? "高" : "低"} ${Math.abs(diff).toFixed(1)} 个点` : "大部分输入走了缓存",
    });
  }

  // 6. 数字员工占比
  if (opts.isAi) {
    let ai = 0;
    let known = 0;
    for (const r of ops) {
      const v = opts.isAi(r);
      if (v === undefined) continue;
      known += r.total_tokens;
      if (v) ai += r.total_tokens;
    }
    if (known > 0 && ai > 0) out.push({ key: "ai", tone: "info", icon: <IcoBot />, title: <>数字员工用掉 <b>{pct((ai / known) * 100)}</b> 的 Token</>, detail: `真人 ${pct(((known - ai) / known) * 100)}`, to: to?.("space") });
  }

  // 7. 每轮成本
  const turns = cur.totals?.turns || 0;
  if (turns > 0) {
    const per = total / turns;
    const prevTurns = prev?.totals?.turns || 0;
    const perCh = prevTurns ? pctChange(per, prevTotal / prevTurns) : null;
    out.push({
      key: "turn",
      tone: "info",
      icon: <IcoTurn />,
      title: <>平均每轮 <b>{fmt(per)}</b> Token</>,
      detail: `每轮 ${fmtCost((cur.totals?.total_cost_usd || 0) / turns)}${perCh !== null && Math.abs(perCh) >= 5 ? `，比上期${perCh > 0 ? "重" : "轻"} ${pct(Math.abs(perCh))}` : ""}`,
    });
  }

  // 8. 主力模型
  const models = new Map<string, number>();
  for (const m of cur.models || []) models.set(m.model, (models.get(m.model) || 0) + (m.total_tokens || 0));
  const topModel = [...models.entries()].sort((a, b) => b[1] - a[1])[0];
  if (topModel && models.size > 1) out.push({ key: "model", tone: "info", icon: <IcoChip />, title: <>{topModel[0]} 占 <b>{pct((topModel[1] / total) * 100)}</b></>, detail: `共用到 ${models.size} 个模型`, to: to?.("model") });

  return out;
}

const RANK: Record<Tone, number> = { bad: 0, warn: 1, ok: 2, info: 3, off: 4 };

/** 洞察卡：最多 max 条，严重的排前面。 */
const TONE_WORD: Record<Tone, string> = { bad: "风险", warn: "留意", ok: "良好", info: "变化", off: "提示" };

export function InsightCard({
  items,
  max = 6,
  desc,
  loading,
  error,
  className = "",
  focus,
  onFocus,
}: {
  items: Insight[];
  max?: number;
  desc?: ReactNode;
  loading?: boolean;
  error?: string;
  className?: string;
  focus?: string | null;
  onFocus?: (day: string | null) => void;
}) {
  const shown = useMemo(() => items.map((it, i) => ({ it, i })).sort((a, b) => RANK[a.it.tone] - RANK[b.it.tone] || a.i - b.i).slice(0, max).map((x) => x.it), [items, max]);
  return (
    <Section title="洞察" desc={desc ?? "和上一周期对比，自动挑出值得注意的变化"} className={`insights ${className}`}>
      {error ? (
        <EmptyState>读取失败：{error}</EmptyState>
      ) : loading ? (
        <EmptyState loading />
      ) : shown.length ? (
        <ul className="insight-list">
          {shown.map((it, i) => {
            const lead = i === 0 && shown.length > 2;
            const body = (
              <>
                <span className={`insight-ic ${it.tone}`}>{it.icon}</span>
                <span className="insight-main">
                  {lead && <span className={`tag ${it.tone === "bad" ? "bad" : it.tone === "warn" ? "warn" : it.tone === "ok" ? "ok" : "info"}`}>最该看 · {TONE_WORD[it.tone]}</span>}
                  <span className="insight-t">{it.title}</span>
                  {it.detail && <span className="insight-d">{it.detail}</span>}
                </span>
                {(it.to || (it.day && onFocus)) && <span className="insight-go" aria-hidden>›</span>}
              </>
            );
            const cls = `insight${lead ? " lead" : ""}${it.day && it.day === focus ? " on" : ""}`;
            return (
              <li key={it.key}>
                {it.to ? (
                  <Link className={cls} to={it.to}>{body}</Link>
                ) : it.day && onFocus ? (
                  <button type="button" className={cls} onClick={() => onFocus(it.day === focus ? null : it.day!)}>{body}</button>
                ) : (
                  <div className={cls}>{body}</div>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <EmptyState>暂时没有值得注意的变化</EmptyState>
      )}
    </Section>
  );
}

// 洞察用的小图标（与 icons.tsx 同一套描边规格）
const ico = (d: ReactNode) => (
  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    {d}
  </svg>
);
export const IcoUp = () => ico(<><path d="M3 17l6-6 4 4 8-8" /><path d="M15 7h6v6" /></>);
export const IcoDown = () => ico(<><path d="M3 7l6 6 4-4 8 8" /><path d="M15 17h6v-6" /></>);
export const IcoPeak = () => ico(<><path d="M3 20h18" /><path d="M6 16v-3M10 16V8M14 16v-5M18 16V4" /></>);
export const IcoPie = () => ico(<><path d="M12 3a9 9 0 1 0 9 9h-9z" /><path d="M15 3.5A9 9 0 0 1 20.5 9H15z" /></>);
export const IcoNew = () => ico(<><circle cx="9" cy="8" r="3.25" /><path d="M3.5 19.5c.7-3 2.9-4.75 5.5-4.75s4.8 1.75 5.5 4.75" /><path d="M18 8v6M15 11h6" /></>);
export const IcoFlat = () => ico(<><path d="M4 12h16" /><path d="M8 8l-4 4 4 4" /></>);
export const IcoBolt = () => ico(<path d="M13 3L5 14h6l-1 7 8-11h-6z" />);
export const IcoBot = () => ico(<><rect x="5" y="8" width="14" height="11" rx="3" /><path d="M12 4v4M9 13h.01M15 13h.01" /></>);
export const IcoTurn = () => ico(<><path d="M4 12a8 8 0 0 1 14-5.3L20 9" /><path d="M20 4v5h-5" /><path d="M20 12a8 8 0 0 1-14 5.3L4 15" /></>);
export const IcoChip = () => ico(<><rect x="6" y="6" width="12" height="12" rx="2" /><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4" /></>);
export const IcoAlert = () => ico(<><path d="M12 3l9.5 17h-19z" /><path d="M12 10v4M12 17h.01" /></>);
