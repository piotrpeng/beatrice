/**
 * 执行日志里的迷你 token 柱（照 Multica RunCostBars，口径换成 token）：一次运行一根，高度是它占单次最高 token 的比例，
 * 进行中的柱闪动，失败红、已停止灰，没有用量记录的画虚线框（「没数」不是「零」）。
 * 运行少于 20 次时右边留空位让柱宽稳定，多于 30 次只画最近的；点整条打开「运行记录」。
 *
 *   <RunCostBars timeline={timeline} onOpen={() => setRunsOpen(true)} />
 */
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';

import { formatSessionDuration } from '@/lib/sessionDurationFormat';
import { cn } from '@/lib/utils';

import { fmtCost, fmtTokens } from '../../usage/model';
import { barRatio, MAX_BAR_SLOTS, MIN_BAR_SLOTS, type RunTimeline, type TimelineRun } from './runTimeline';

const BAR_HEIGHT = 40;
const STUB_HEIGHT = 4;

function tone(r: TimelineRun): string {
  if (r.active) return 'animate-pulse bg-[var(--info-700)] opacity-70';
  if (r.run.status === 'failed') return 'bg-[var(--error-fg)] opacity-80';
  if (r.run.status === 'cancelled') return 'bg-[var(--text-disabled)] opacity-60';
  if (!r.priced) return 'border border-dashed border-[var(--text-disabled)]';
  return 'bg-[var(--usage-model-1)] opacity-80';
}

/** 一根柱的悬停说明：谁 · 状态 · token · 费用 · 用时 */
export function barSummary(r: TimelineRun, t: TFunction, tc: TFunction): string {
  return [
    r.run.employee_name,
    t(`status.${r.run.status}`),
    r.priced ? fmtTokens(r.tokens) : t('stripNoUsage'),
    r.priced && r.cost > 0 && fmtCost(r.cost),
    r.workedMs != null && formatSessionDuration(r.workedMs, tc),
  ]
    .filter(Boolean)
    .join(' · ');
}

const shortTime = (ms: number, locale: string) =>
  new Date(ms).toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

export function RunCostBars({ timeline, onOpen }: { timeline: RunTimeline; onOpen: () => void }) {
  const { t, i18n } = useTranslation('teamRuns');
  const { t: tc } = useTranslation();
  const shown = timeline.runs.slice(-MAX_BAR_SLOTS);
  if (shown.length === 0) return null;
  const spare = Math.max(0, MIN_BAR_SLOTS - shown.length);
  const last = shown[shown.length - 1];
  return (
    <button
      type="button"
      data-run-cost-bars
      aria-label={t('stripAria')}
      className="mt-2 block w-full rounded-md p-1 text-left hover:bg-[var(--surface-hover)]"
      onClick={onOpen}
    >
      <span className="flex items-end gap-px" style={{ height: BAR_HEIGHT }} aria-hidden>
        {shown.map((r) => (
          <span
            key={r.run.id}
            data-bar-status={r.run.status}
            title={barSummary(r, t, tc)}
            className={cn('min-w-[3px] flex-1 rounded-[1px]', tone(r))}
            style={{ height: Math.max(STUB_HEIGHT, Math.round(barRatio(r, timeline.maxRunTokens) * BAR_HEIGHT)) }}
          />
        ))}
        {Array.from({ length: spare }, (_, i) => (
          <span key={`spare-${i}`} className="min-w-[3px] flex-1" />
        ))}
      </span>
      <span className="mt-1 flex justify-between text-[10px] text-[var(--text-tertiary)]" aria-hidden>
        <span>{shortTime(shown[0].startMs, i18n.language)}</span>
        <span>{last.active ? t('sparklineNow') : shortTime(last.endMs, i18n.language)}</span>
      </span>
    </button>
  );
}
