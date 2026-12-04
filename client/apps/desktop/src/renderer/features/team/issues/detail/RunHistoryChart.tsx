import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { formatSessionDuration } from '@/lib/sessionDurationFormat';
import { formatTurnCostUsd } from '@/lib/usageFormat';
import { cn } from '@/lib/utils';
import '@/components/settings/usage/usageCharts.css';

import { TeamTip } from '../../components/TeamTip';
import { fmtCost, fmtTokens, viewerTz } from '../../usage/model';
import { useIssueCatalog } from '../catalog';
import type { TeamRunUsage } from '../types';
import { barSummary } from './RunCostBars';
import { hasRunCost, shortModel } from './runTime';
import type { RunTimeline, TimelineRun } from './runTimeline';

export const HISTORY_METRICS = ['tokens', 'cost', 'work'] as const;
export type RunMetric = typeof HISTORY_METRICS[number];
export type HistoryView = 'runs' | 'cumulative';

export const TOKEN_PARTS = [
  { key: 'input', tokens: 'input_tokens', cost: 'input_usd' },
  { key: 'output', tokens: 'output_tokens', cost: 'output_usd' },
  { key: 'cacheRead', tokens: 'cache_read_tokens', cost: 'cache_read_usd' },
  { key: 'cacheWrite', tokens: 'cache_creation_tokens', cost: 'cache_write_usd' },
] as const satisfies ReadonlyArray<{ key: string; tokens: keyof TeamRunUsage; cost: keyof NonNullable<TeamRunUsage['cost_breakdown']> }>;

const palette = ['var(--usage-model-1)', 'var(--usage-model-3)', 'var(--usage-model-4)', 'var(--usage-model-5)'];
const otherColor = 'var(--text-tertiary)';
export const historyColor = (index: number) => palette[index] ?? otherColor;
export const historyCost = (value: number) => value > 0 ? formatTurnCostUsd(value) : fmtCost(value);
export const dayKey = (ms: number) => new Date(ms).toLocaleDateString('en-CA', { timeZone: viewerTz() });
export const percentOf = (value: number, total: number) => total > 0 ? Math.round(value / total * 100) : 0;

function metricValue(run: TimelineRun, metric: RunMetric): number {
  if (metric === 'work') return run.workedMs ?? 0;
  return metric === 'cost' ? run.cost : run.tokens;
}

type Share = { key: string; label: string; value: number };

function summarize(runs: TimelineRun[], metric: RunMetric) {
  const employees = new Map<string, Share>();
  const models = new Map<string, Share>();
  let total = 0;
  const add = (map: Map<string, Share>, key: string, label: string, value: number) => {
    const entry = map.get(key);
    if (entry) entry.value += value;
    else map.set(key, { key, label, value });
  };
  for (const r of runs) {
    const value = metricValue(r, metric);
    total += value;
    add(employees, r.run.employee_id, r.run.employee_name, value);
    add(models, r.run.model ?? '', shortModel(r.run.model), value);
  }
  const sorted = (map: Map<string, Share>) => [...map.values()].sort((a, b) => b.value - a.value);
  return { employees: sorted(employees), models: sorted(models), total };
}

function useMetricFormat(metric: RunMetric) {
  const { t } = useTranslation();
  return (n: number) => metric === 'tokens' ? fmtTokens(n) : metric === 'cost' ? historyCost(n) : formatSessionDuration(n, t);
}

function ShareBand({ title, shares, total, format }: {
  title: string;
  shares: Share[];
  total: number;
  format: (value: number) => string;
}) {
  const { t } = useTranslation('teamRuns');
  if (total <= 0) return null;
  const positive = shares.filter((item) => item.value > 0);
  const rows = positive.slice(0, palette.length);
  const rest = positive.slice(palette.length).reduce((sum, item) => sum + item.value, 0);
  if (rest > 0) rows.push({ key: ':other', label: t('history.other'), value: rest });
  return (
    <section aria-label={title} className="min-w-0">
      <p className="text-xs text-[var(--text-secondary)]">{title}</p>
      <div className="my-1.5 flex h-1.5 gap-0.5 overflow-hidden rounded-full" aria-hidden>
        {rows.map((row, i) => <span key={row.key} style={{ flexGrow: row.value / total, flexBasis: 0, background: historyColor(i) }} />)}
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
        {rows.map((row, i) => (
          <span key={row.key} className="inline-flex max-w-full items-baseline gap-1">
            <RunHistorySwatch color={historyColor(i)} />
            <span className="min-w-0 truncate" title={row.label}>{row.label || t('history.unknownModel')}</span>
            <strong className="shrink-0 font-medium">{format(row.value)}</strong>
            <span className="shrink-0 text-[var(--text-secondary)]">{percentOf(row.value, total)}%</span>
          </span>
        ))}
      </div>
    </section>
  );
}

export function RunHistorySwatch({ color }: { color: string }) {
  return <span aria-hidden className="inline-block size-2 shrink-0 rounded-[2px]" style={{ background: color }} />;
}

function PerRunChart({ timeline, metric, employees, onPick, selectedId }: {
  timeline: RunTimeline;
  metric: RunMetric;
  employees: Share[];
  onPick: (run: TimelineRun) => void;
  selectedId?: string | null;
}) {
  const { t, i18n } = useTranslation('teamRuns');
  const { t: tc } = useTranslation();
  const format = useMetricFormat(metric);
  const catalog = useIssueCatalog();
  const employeeIndex = new Map(employees.map((employee, i) => [employee.key, i]));
  const date = new Intl.DateTimeFormat(i18n.language, { month: 'short', day: 'numeric', timeZone: viewerTz() });
  const max = timeline.runs.reduce((highest, run) => Math.max(highest, metricValue(run, metric)), 0);
  const magnitude = max > 0 ? 10 ** Math.floor(Math.log10(max / 4)) : 1;
  const minimum = metric === 'tokens' ? 1 : metric === 'cost' ? .01 : 1000;
  const step = Math.max(minimum, Math.ceil(max / (magnitude * 4)) * magnitude);
  const top = max > 0 ? step * 4 : 0;
  const ticks = top > 0 ? [top, top * .75, top * .5, top * .25, 0] : [0];
  const days = new Map<number, string>();
  let previousDay = '';
  let lastLabel = -Infinity;
  timeline.runs.forEach((run, i) => {
    const day = dayKey(run.startMs);
    if (day !== previousDay && i - lastLabel >= Math.ceil(timeline.runs.length / 7)) {
      days.set(i, date.format(run.startMs));
      lastLabel = i;
    }
    previousDay = day;
  });
  return (
    <div data-view-panel="runs" className="space-y-2">
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-[var(--text-secondary)]">
        {metric === 'tokens'
          ? TOKEN_PARTS.map((part, i) => <span key={part.key} className="inline-flex items-center gap-1"><RunHistorySwatch color={historyColor(i)} />{t(`history.${part.key}`)}</span>)
          : employees.slice(0, palette.length).map((employee, i) => {
            const label = catalog.actorName('employee', employee.key) || employee.label;
            return <span key={employee.key} className="inline-flex max-w-full items-center gap-1"><RunHistorySwatch color={historyColor(i)} /><span className="truncate" title={label}>{label}</span></span>;
          })}
        {metric !== 'tokens' && employees.length > palette.length && <span className="inline-flex items-center gap-1"><RunHistorySwatch color={otherColor} />{t('history.other')}</span>}
      </div>
      <div className="flex gap-2">
        <div aria-hidden className="relative h-28 w-16 shrink-0 text-right text-[10px] tabular-nums text-[var(--text-secondary)]">
          {ticks.map((tick, i) => (
            <span key={tick} className="absolute right-0 -translate-y-1/2" style={{ top: `${ticks.length === 1 ? 100 : i * 25}%` }}>{tick === 0 ? '0' : format(tick)}</span>
          ))}
        </div>
        <div className="min-w-0 flex-1 overflow-x-auto">
          <div className="relative flex h-28 border-b border-[var(--border-default)]" style={{ minWidth: timeline.runs.length * 12 }}>
            {ticks.slice(0, -1).map((tick, i) => (
              <span key={tick} aria-hidden className="pointer-events-none absolute inset-x-0 border-t border-[var(--border-default)]" style={{ top: `${i * 25}%` }} />
            ))}
            {timeline.runs.map((r) => {
              const value = metricValue(r, metric);
              const summary = barSummary(r, t, tc);
              const detail = metric === 'cost' && !hasRunCost(r.run) ? '—' : format(value);
              const usage = r.run.usage;
              const color = historyColor(employeeIndex.get(r.run.employee_id) ?? -1);
              return (
                <TeamTip key={r.run.id} text={`${summary} · ${t(`history.${metric}`)} ${detail}`}>
                  <button type="button" data-bar-status={r.run.status} aria-label={`${summary} · ${t('history.runInfo')}`}
                    className={cn('flex min-w-0 flex-1 items-end justify-center rounded-t hover:bg-[var(--surface-hover)] focus-visible:bg-[var(--surface-hover)]', selectedId === r.run.id && 'bg-[var(--surface-hover)]')}
                    onClick={() => onPick(r)}>
                    <span className={cn('flex w-3/5 max-w-5 flex-col-reverse overflow-hidden rounded-t-sm', value === 0 && 'border border-dashed border-[var(--text-tertiary)]')}
                      style={{ height: value > 0 ? `${Math.max(2, value / top * 100)}%` : '3px', background: metric === 'tokens' ? undefined : color }}
                      aria-hidden>
                      {metric === 'tokens' && usage && TOKEN_PARTS.map((part, i) => (
                        <span key={part.key} style={{ flex: usage[part.tokens], background: historyColor(i) }} />
                      ))}
                    </span>
                  </button>
                </TeamTip>
              );
            })}
          </div>
          <div aria-hidden className="relative h-5 text-[10px] text-[var(--text-secondary)]" style={{ minWidth: timeline.runs.length * 12 }}>
            {[...days].map(([i, label]) => <span key={i} className="absolute top-1 whitespace-nowrap" style={{ left: `${i / timeline.runs.length * 100}%` }}>{label}</span>)}
          </div>
        </div>
      </div>
    </div>
  );
}

const W = 720;
const H = 120;
const PAD = 6;

function CumulativeChart({ timeline, metric, budget }: { timeline: RunTimeline; metric: RunMetric; budget?: number | null }) {
  const { t, i18n } = useTranslation('teamRuns');
  const format = useMetricFormat(metric);
  const pts = timeline.cumulative;
  const missing = metric === 'cost' && !timeline.runs.some((row) => hasRunCost(row.run));
  if (pts.length === 0 || missing) return <p className="py-6 text-center text-xs text-[var(--text-secondary)]" data-view-panel="cumulative">{t('noUsage')}</p>;
  const t0 = timeline.runs[0].startMs;
  const t1 = Math.max(t0 + 1, pts[pts.length - 1].t);
  const x = (ms: number) => PAD + (ms - t0) / (t1 - t0) * (W - PAD * 2);
  const limit = metric === 'tokens' ? budget : null;
  const total = pts[pts.length - 1][metric];
  const top = (limit ? Math.max(total, limit) * 1.05 : total) || 1;
  const y = (n: number) => H - PAD - n / top * (H - PAD * 2);
  const d = pts.reduce((path, p, i) => `${path}L${x(p.t)},${y(pts[i - 1]?.[metric] ?? 0)}L${x(p.t)},${y(p[metric])}`, `M${x(t0)},${y(0)}`);
  const when = (ms: number) => new Date(ms).toLocaleString(i18n.language, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: viewerTz() });
  return (
    <div data-view-panel="cumulative">
      <div className="relative">
        <svg viewBox={`0 0 ${W} ${H}`} className="h-28 w-full" role="img" aria-label={t('history.cumulative', { metric: t(`history.${metric}`) })} preserveAspectRatio="none">
          {limit != null && limit > 0 && <line x1={PAD} x2={W - PAD} y1={y(limit)} y2={y(limit)} stroke="var(--quota-bar-warn)" strokeWidth={1.5} strokeDasharray="6 4" vectorEffect="non-scaling-stroke" data-budget-line />}
          <path d={d} fill="none" stroke="var(--usage-model-1)" strokeWidth={2} vectorEffect="non-scaling-stroke" />
          {pts.map((p, i) => (
            <circle key={i} cx={x(p.t)} cy={y(p[metric])} r={2.5} fill="var(--usage-model-1)">
              <title>{`${when(p.t)} · ${format(p[metric])}`}</title>
            </circle>
          ))}
        </svg>
        {limit != null && limit > 0 && (
          <span className="absolute right-1 text-[11px] text-[var(--quota-bar-warn)]" style={{ top: `calc(${y(limit) / H * 100}% - 16px)` }}>
            {t('budgetLimit', { tokens: fmtTokens(limit) })}
          </span>
        )}
      </div>
      <p className="mt-1 flex flex-wrap justify-between gap-2 text-xs text-[var(--text-secondary)]">
        <span>{when(t0)}</span>
        <span>{t('history.cumulative', { metric: t(`history.${metric}`) })} · {format(total)}</span>
        <span>{when(t1)}</span>
      </p>
      {metric === 'tokens' && timeline.peak && (
        <p className="mt-1 text-xs text-[var(--text-secondary)]" data-peak>
          {t('peak', { name: timeline.peak.run.employee_name, tokens: fmtTokens(timeline.peak.tokens), percent: percentOf(timeline.peak.tokens, timeline.tokens.total) })}
        </p>
      )}
    </div>
  );
}

export function RunHistoryChart({ timeline, view, metric, budget, onPick, selectedId }: {
  timeline: RunTimeline;
  view: HistoryView;
  metric: RunMetric;
  budget?: number | null;
  onPick: (run: TimelineRun) => void;
  selectedId?: string | null;
}) {
  const { t } = useTranslation('teamRuns');
  const catalog = useIssueCatalog();
  const format = useMetricFormat(metric);
  const { employees, models, total } = useMemo(() => summarize(timeline.runs, metric), [timeline.runs, metric]);
  return (
    <>
      {view === 'runs'
        ? <PerRunChart timeline={timeline} metric={metric} employees={employees} onPick={onPick} selectedId={selectedId} />
        : <CumulativeChart timeline={timeline} metric={metric} budget={budget} />}
      <div className="grid gap-4 sm:grid-cols-2">
        <ShareBand title={t('byEmployee')} shares={employees.map((entry) => ({ ...entry, label: catalog.actorName('employee', entry.key) || entry.label }))} total={total} format={format} />
        <ShareBand title={t('byModel')} shares={models} total={total} format={format} />
      </div>
    </>
  );
}
