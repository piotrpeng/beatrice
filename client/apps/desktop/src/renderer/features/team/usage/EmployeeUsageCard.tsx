/**
 * 数字员工详情的用量卡（Solo 设置页卡片底）：近 7 / 30 / 90 天的费用、tokens、运行数、运行时长，
 * 照 Multica 概览「近 30 天」再加成功率（成功 / (成功 + 失败)，已停止的不算）和平均耗时（只除真跑过的），
 * 每日运行图在加载、无运行和有运行时占同样的空间。
 * 这个数字员工的运行结束时由缓存规则失效重取。
 *
 *   <EmployeeUsageCard employeeId={employee.id} />
 */
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { formatSessionDuration } from '@/lib/sessionDurationFormat';
import { cn } from '@/lib/utils';

import { successRate } from '../employees/activity';
import { useTeamSpaceId } from '../nav';
import { employeeUsageOptions } from '../query/pageQueries';
import { teamQueryClient } from '../query/client';
import { BarChart } from './BarChart';
import { bucketize, dayKeys, fmtCost, fmtDuration, fmtTokens, totalTokens } from './model';

const RANGES = ['7', '30', '90'] as const;

export function EmployeeUsageCard({ employeeId }: { employeeId: string }) {
  const { t } = useTranslation('teamUsage');
  const { t: tt } = useTranslation('team');
  const { t: te } = useTranslation('teamEmployees');
  const { t: tc } = useTranslation();
  const [days, setDays] = useState<(typeof RANGES)[number]>('30');
  const spaceId = useTeamSpaceId();
  const { data: usage, isError } = useQuery(employeeUsageOptions(spaceId, employeeId, days), teamQueryClient);

  const keys = useMemo(() => dayKeys(Number(days)), [days]);
  const byDate = useMemo(() => new Map((usage?.daily ?? []).map((d) => [d.date, d.run_count])), [usage]);
  const totals = usage?.totals;
  const rate = totals && successRate(totals.run_count - totals.failed_count - totals.cancelled_count, totals.failed_count);
  const avgSeconds = totals?.duration_count ? totals.total_seconds / totals.duration_count : 0;
  const chartMessage = totals ? t('trend.empty.runs') : tt(isError ? 'state.loadFailed' : 'state.loading');

  return (
    <section className={cn(SETTINGS_CARD_CLASS, 'px-4 py-3.5')} aria-label={t('employee.title')}>
      <div className="mb-3 flex items-center gap-2">
        <h2 className="flex-1 text-14 font-medium text-[var(--settings-section-title)]">{t('employee.title')}</h2>
        <SegmentedControl aria-label={t('page.range')} value={days} onValueChange={setDays} height={26} optionHeight={22}
          options={RANGES.map((d) => ({ value: d, label: t('range.days', { count: Number(d) }) }))} />
      </div>
      <div className="grid grid-cols-2 gap-3 text-13 sm:grid-cols-3">
        <Stat label={t('employee.tokens')} value={totals ? fmtTokens(totalTokens(totals)) : '—'} />
        <Stat label={t('employee.cost')} value={totals && totals.cost_usd > 0 ? fmtCost(totals.cost_usd) : '—'}
          title={totals && totals.cost_usd <= 0 && totalTokens(totals) ? t('kpi.unpricedHint') : undefined} />
        <Stat label={t('employee.runs')} value={totals ? `${totals.run_count}${totals.failed_count ? ` (${t('employee.failed', { count: totals.failed_count })})` : ''}` : '—'} />
        <Stat label={t('employee.time')} value={totals ? fmtDuration(t, totals.total_seconds) : '—'} />
        <Stat label={t('employee.successRate')} value={rate == null ? '—' : `${rate}%`}
          title={totals ? t(rate == null ? 'employee.successUnavailable' : 'employee.successHint') : undefined} />
        <Stat label={t('employee.avgDuration')} value={avgSeconds > 0 ? formatSessionDuration(avgSeconds * 1000, tc) : '—'} />
      </div>
      <div className="mt-3">
        <BarChart ariaLabel={te('usage.chartRuns')} height={64} integer format={(n) => te('usage.runsOnDay', { count: n })}
          buckets={totals ? bucketize(keys, (k) => byDate.get(k) ?? 0, 'daily') : []}
          emptyText={totals?.run_count ? undefined : chartMessage} />
      </div>
    </section>
  );
}

function Stat({ label, value, title }: { label: string; value: string; title?: string }) {
  return (
    <div className="flex min-w-0 flex-col" title={title}>
      <span className="text-12 text-[var(--text-secondary)]">{label}</span>
      <span className="truncate font-medium tabular-nums">{value}</span>
    </div>
  );
}
