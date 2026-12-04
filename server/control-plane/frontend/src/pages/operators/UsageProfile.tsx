// 账号详情「使用画像」：近 90 天日历热力格（一列一周、一行一个星期几）、几个习惯数字、模型构成。
// 回答「这个人怎么用 Kwork」：是天天用、偶尔用，还是早就不用了；主要用哪个模型。
import type { ReactNode } from "react";
import { addDaysISO, engineLabel, fmt, fmtCost, todayISO } from "../insights/format";

export type ProfileDay = { day: string; total_tokens: number; turns?: number };
export type ProfileModel = { engine: string; model: string; total_tokens: number; total_cost_usd?: number };

const WEEK = ["一", "二", "三", "四", "五", "六", "日"];
const dow = (iso: string) => (new Date(iso + "T00:00:00").getDay() + 6) % 7; // 周一 = 0

export function UsageProfile({ daily, models, actions }: { daily: ProfileDay[]; models: ProfileModel[]; actions?: ReactNode }) {
  const by = new Map(daily.map((d) => [d.day, d]));
  const end = todayISO();
  // 从 90 天前那周的周一开始，铺满到今天
  let start = addDaysISO(end, -89);
  start = addDaysISO(start, -dow(start));
  const days: string[] = [];
  for (let d = start; d <= end; d = addDaysISO(d, 1)) days.push(d);
  const weeks: string[][] = [];
  for (let i = 0; i < days.length; i += 7) weeks.push(days.slice(i, i + 7));

  const vals = daily.map((d) => d.total_tokens).filter((v) => v > 0).sort((a, b) => a - b);
  const q = (p: number) => vals[Math.min(vals.length - 1, Math.floor(p * vals.length))] || 0;
  const cuts = [q(0.25), q(0.5), q(0.75)];
  const level = (v: number) => (v <= 0 ? 0 : v <= cuts[0] ? 1 : v <= cuts[1] ? 2 : v <= cuts[2] ? 3 : 4);

  const active = daily.filter((d) => d.total_tokens > 0);
  const last = active.length ? active[active.length - 1].day : null;
  const idle = last ? Math.round((new Date(end + "T00:00:00").getTime() - new Date(last + "T00:00:00").getTime()) / 86400000) : null;
  let streak = 0;
  let best = 0;
  for (const d of [...daily].sort((a, b) => a.day.localeCompare(b.day))) {
    streak = d.total_tokens > 0 ? streak + 1 : 0;
    best = Math.max(best, streak);
  }
  const perDow = WEEK.map((_, i) => daily.filter((d) => dow(d.day) === i).reduce((a, d) => a + d.total_tokens, 0));
  const busiest = perDow.indexOf(Math.max(...perDow));
  const total = daily.reduce((a, d) => a + d.total_tokens, 0);

  const mt = models.reduce((a, m) => a + (m.total_tokens || 0), 0);
  const top = [...models].sort((a, b) => b.total_tokens - a.total_tokens).slice(0, 4);
  const restT = mt - top.reduce((a, m) => a + m.total_tokens, 0);
  const shades = ["var(--d1)", "var(--d2)", "var(--d3)", "var(--d4)"];

  return (
    <section className="card up">
      <header className="up-head">
        <h2>近 90 天使用画像</h2>
        {actions}
      </header>
      <div className="up-body">
        <div className="up-cal">
          <div className="up-dows">{WEEK.map((w, i) => <span key={w}>{i % 2 === 0 ? w : ""}</span>)}</div>
          <div className="up-grid">
            {weeks.map((w) => (
              <div key={w[0]} className="up-col">
                {w.map((d) => {
                  const r = by.get(d);
                  return <i key={d} className={`l${d > end ? "x" : level(r?.total_tokens || 0)}`} title={`${d}（周${WEEK[dow(d)]}）：${fmt(r?.total_tokens || 0)} Token${r?.turns ? ` · ${r.turns} 轮` : ""}`} />;
                })}
              </div>
            ))}
          </div>
          <div className="up-scale"><span>少</span>{[0, 1, 2, 3, 4].map((l) => <i key={l} className={`l${l}`} />)}<span>多</span></div>
        </div>
        <dl className="up-facts">
          <div><dt>用过的天数</dt><dd>{active.length}<small> / 90 天</small></dd></div>
          <div><dt>最近一次</dt><dd>{idle === null ? "—" : idle === 0 ? "今天" : <>{idle}<small> 天前</small></>}</dd></div>
          <div><dt>最长连续</dt><dd>{best}<small> 天</small></dd></div>
          <div><dt>最忙</dt><dd>{total ? `周${WEEK[busiest]}` : "—"}</dd></div>
          <div><dt>用的那天平均</dt><dd>{active.length ? fmt(total / active.length) : "—"}<small> Token</small></dd></div>
        </dl>
      </div>
      {mt > 0 && (
        <div className="up-models">
          <span className="up-k">模型构成</span>
          <div className="up-mbar">
            {top.map((m, i) => <i key={`${m.engine}:${m.model}`} style={{ width: `${(m.total_tokens / mt) * 100}%`, background: shades[i] }} title={`${m.model}：${fmt(m.total_tokens)}`} />)}
            {restT > 0 && <i style={{ width: `${(restT / mt) * 100}%`, background: "var(--chip)" }} />}
          </div>
          <div className="up-mlegend">
            {top.map((m, i) => (
              <span key={`${m.engine}:${m.model}`}>
                <i style={{ background: shades[i] }} />
                <b>{m.model}</b>
                <em>{engineLabel(m.engine)} · {Math.round((m.total_tokens / mt) * 100)}%{m.total_cost_usd ? ` · ${fmtCost(m.total_cost_usd)}` : ""}</em>
              </span>
            ))}
            {restT > 0 && (
              <span>
                <i style={{ background: "var(--chip)" }} />
                <b>其他 {models.length - top.length} 个</b>
                <em>{Math.round((restT / mt) * 100)}%</em>
              </span>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
