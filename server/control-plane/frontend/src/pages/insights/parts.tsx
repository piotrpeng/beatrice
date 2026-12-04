// 概览和用量共用的小图件：日趋势柱、行内趋势线、Token 横条。
import { ReactNode } from "react";
import { barLabelStep, EmptyState, Meter, Section } from "../../components/ui";
import { fmt, fmtExact } from "./format";

export type DailyRow = {
  day: string;
  total_tokens: number;
  total_cost_usd?: number;
  turns?: number;
};

/** 纵轴刻度：0 起 5 个整齐刻度（1 / 2 / 2.5 / 5 的倍数），返回刻度值和顶值。 */
export function niceTicks(max: number) {
  const raw = Math.max(max, 1) / 4;
  const p = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * p).find((x) => x >= raw) ?? raw;
  return { ticks: [0, 1, 2, 3, 4].map((i) => i * step), top: step * 4 };
}

/** 一行柱状趋势：左侧纵轴刻度 + 横向网格线；hour 时标签显示「N时」。 */
export function TrendBars({ daily, granularity = "day" }: { daily: DailyRow[]; granularity?: "day" | "hour" }) {
  const { ticks, top } = niceTicks(Math.max(0, ...daily.map((r) => r.total_tokens || 0)));
  const step = barLabelStep(daily.length);
  return (
    <div className="chart">
      <div className="chart-y" aria-hidden>
        {[...ticks].reverse().map((t) => (
          <span key={t}>{t ? fmt(t) : "0"}</span>
        ))}
      </div>
      <div className="bars">
        <div className="chart-grid" aria-hidden>
          {ticks.map((t) => (
            <i key={t} />
          ))}
        </div>
        {daily.map((row, i) => {
          const h = ((row.total_tokens || 0) / top) * 100;
          const cost = row.total_cost_usd !== undefined ? ` · $${Number(row.total_cost_usd).toFixed(2)}` : "";
          const turns = row.turns !== undefined ? ` · ${row.turns} 轮` : "";
          return (
            <div className="bar-col" key={row.day} title={`${row.day}${granularity === "hour" ? "时" : ""}：${fmtExact(row.total_tokens || 0)} Token${cost}${turns}`}>
              <div className="bar-plot">
                <div className="bar-fill" style={{ height: `${Math.max(h, row.total_tokens ? 1.5 : 0)}%` }} />
              </div>
              <div className="bar-label">{i % step === 0 && <span>{granularity === "hour" ? `${row.day.slice(11)}时` : row.day.slice(5)}</span>}</div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function TrendCard({
  title,
  desc,
  actions,
  daily,
  granularity,
  loading,
  error,
}: {
  title: ReactNode;
  desc?: ReactNode;
  actions?: ReactNode;
  daily: DailyRow[];
  granularity?: "day" | "hour";
  loading?: boolean;
  error?: string;
}) {
  return (
    <Section title={title} desc={desc} actions={actions} flush className="ins-trend">
      {error ? (
        <EmptyState>读取失败：{error}</EmptyState>
      ) : loading ? (
        <EmptyState loading />
      ) : daily.length ? (
        <TrendBars daily={daily} granularity={granularity} />
      ) : (
        <EmptyState>暂无趋势</EmptyState>
      )}
    </Section>
  );
}

/** 行内灰阶细线趋势。 */
export function MiniTrend({ daily, granularity = "day" }: { daily: DailyRow[]; granularity?: "day" | "hour" }) {
  const max = Math.max(1, ...daily.map((r) => r.total_tokens || 0));
  const step = daily.length > 1 ? 100 / (daily.length - 1) : 0;
  const points = daily.map((r, i) => `${daily.length > 1 ? i * step : 50},${22 - ((r.total_tokens || 0) / max) * 20}`).join(" ");
  return (
    <svg className="ins-spark" viewBox="0 0 100 24" preserveAspectRatio="none" role="img" aria-label="趋势">
      {daily.length > 0 && <polyline points={points} />}
      {daily.map((r, i) => (
        <rect key={r.day} x={Math.max(0, (daily.length > 1 ? i * step : 50) - step / 2)} y="0" width={Math.max(step, 4)} height="24">
          <title>{`${r.day}${granularity === "hour" ? "时" : ""}：${fmtExact(r.total_tokens || 0)} Token`}</title>
        </rect>
      ))}
    </svg>
  );
}

export function TokenMeter({ value, max }: { value: number; max: number }) {
  const pct = max > 0 ? Math.max(2, Math.round((value / max) * 100)) : 0;
  return (
    <span title={`${fmtExact(value)} Token`} className="num">
      <Meter value={pct} label={fmt(value)} warnAt={101} badAt={101} />
    </span>
  );
}
