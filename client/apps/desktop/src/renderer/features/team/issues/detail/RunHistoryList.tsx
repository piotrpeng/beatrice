import { AlertCircle, Ban, Check, ChevronDown, ChevronRight, Clock, ScrollText } from 'lucide-react';
import { useId, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';

import { formatSessionDuration } from '@/lib/sessionDurationFormat';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';

import { ActorAvatar } from '../../avatar/ActorAvatar';
import { TeamTip } from '../../components/TeamTip';
import { teamPath } from '../../nav';
import { STATE } from '../../stateColors';
import { fmtTokens, viewerTz } from '../../usage/model';
import { useIssueCatalog } from '../catalog';
import { plainSummary } from '../mentions';
import type { TeamRun } from '../types';
import { useFailure } from './RunFailureNotice';
import { dayKey, historyColor, historyCost, percentOf, RunHistorySwatch, TOKEN_PARTS } from './RunHistoryChart';
import type { TimelineRun } from './runTimeline';
import { hasRunCost, shortModel } from './runTime';

const columns = 'grid grid-cols-[minmax(0,1fr)_auto_auto_1.75rem_1.75rem] items-center gap-2 px-2 sm:grid-cols-[3.5rem_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_4rem_4rem_1.75rem_1.75rem] lg:grid-cols-[4rem_minmax(0,2.5fr)_minmax(0,1fr)_minmax(0,1.15fr)_6rem_4.5rem_4.5rem_1.75rem_1.75rem]';
const secondary = 'text-[var(--text-secondary)]';
const divider = 'border-[var(--border-default)]';

function runCostLabel(row: TimelineRun) {
  return hasRunCost(row.run) ? historyCost(row.cost) : '—';
}

function StatusIcon({ row }: { row: TimelineRun }) {
  const status = row.run.status;
  if (status === 'running') return <Spinner size={13} className={STATE.orange.icon} aria-hidden />;
  const [Icon, tone] = row.active ? [Clock, STATE.gray.icon]
    : status === 'completed' ? [Check, STATE.green.icon]
    : status === 'failed' ? [AlertCircle, STATE.red.icon] : [Ban, secondary];
  return <Icon size={13} className={cn('shrink-0', tone)} aria-hidden />;
}

function RunDetails({ row, id }: { row: TimelineRun; id: string }) {
  const { t, i18n } = useTranslation('teamRuns');
  const { t: tc } = useTranslation();
  const { run } = row;
  const failure = useFailure();
  const usage = run.usage;
  const breakdown = usage?.cost_breakdown;
  const promptTokens = usage ? usage.input_tokens + usage.cache_read_tokens + usage.cache_creation_tokens : 0;
  const costParts = TOKEN_PARTS.map((part) => breakdown?.[part.cost] ?? 0);
  const costTotal = costParts.reduce((total, n) => total + n, 0);
  const crossesDays = dayKey(row.startMs) !== dayKey(row.endMs);
  const when = new Intl.DateTimeFormat(i18n.language, {
    ...(crossesDays && run.completed_at ? { month: 'short', day: 'numeric' } : {}),
    hour: 'numeric', minute: '2-digit', second: '2-digit', timeZone: viewerTz(),
  });
  const time = [when.format(row.startMs), run.completed_at && when.format(row.endMs)].filter(Boolean).join(' – ');
  const cache = [
    promptTokens > 0 && usage ? `${percentOf(usage.cache_read_tokens, promptTokens)}%` : '',
    breakdown && breakdown.cache_savings_usd > 0
      ? t('history.cacheSavingsValue', { cost: historyCost(breakdown.cache_savings_usd) }) : '',
  ].filter(Boolean).join(' · ');
  const info = [
    [t('history.status'), t(`status.${run.status}`, { defaultValue: run.status })],
    ...(run.status === 'failed' ? [[t('history.failure'), failure(run.failure_reason, run.error).label]] : []),
    [t('history.model'), run.model || '—', 'sm:hidden'],
    ...(cache ? [[t('history.cacheHit'), cache]] : []),
    [t('history.timeRange'), time],
    [t('history.duration'), row.workedMs != null ? formatSessionDuration(row.workedMs, tc) : '—', 'lg:hidden'],
    ...(run.branch_name ? [[t('history.branch'), run.branch_name]] : []),
  ];
  return (
    <div id={id} data-run-details className="grid gap-4 rounded-b-md bg-[var(--surface-hover)] px-3 py-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)] lg:gap-6 lg:pl-[4.375rem]">
      <section className="min-w-0">
        <h3 className="mb-2 font-medium">{t('history.breakdown')}</h3>
        {row.priced && usage ? (
          <>
            {costTotal > 0 && (
              <div className="mb-2 flex h-1.5 gap-0.5 overflow-hidden rounded-full" aria-hidden>
                {costParts.map((value, i) => value > 0 && <span key={i} style={{ flexGrow: value / costTotal, flexBasis: 0, background: historyColor(i) }} />)}
              </div>
            )}
            <table className="w-full text-xs tabular-nums">
              <thead className={secondary}>
                <tr>
                  <th scope="col" className="pb-1 text-left font-normal">{t('history.usageType')}</th>
                  <th scope="col" className="pb-1 text-right font-normal">{t('history.tokens')}</th>
                  <th scope="col" className="pb-1 text-right font-normal">{t('history.cost')}</th>
                  <th scope="col" className="pb-1 text-right font-normal">{t('history.costShare')}</th>
                </tr>
              </thead>
              <tbody>
                {TOKEN_PARTS.map((part, i) => (
                  <tr key={part.key} data-usage-part={part.key}>
                    <th scope="row" className="py-0.5 text-left font-normal">
                      <span className="mr-1.5"><RunHistorySwatch color={historyColor(i)} /></span>
                      {t(`history.${part.key}`)}
                    </th>
                    <td className="text-right">{fmtTokens(usage[part.tokens])}</td>
                    <td className="text-right">{breakdown ? historyCost(costParts[i]) : '—'}</td>
                    <td className={cn('text-right', secondary)}>{costTotal > 0 ? `${percentOf(costParts[i], costTotal)}%` : '—'}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className={cn('border-t font-semibold', divider)}>
                  <th scope="row" className="pt-1 text-left">{t('history.total')}</th>
                  <td className="pt-1 text-right">{fmtTokens(row.tokens)}</td>
                  <td className="pt-1 text-right">{runCostLabel(row)}</td>
                  <td />
                </tr>
              </tfoot>
            </table>
          </>
        ) : <p className={secondary}>{t('stripNoUsage')}</p>}
      </section>
      <section className="min-w-0">
        <h3 className="mb-2 font-medium">{t('history.runInfo')}</h3>
        <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
          {info.map(([key, value, visibility]) => (
            <div key={key} className={cn('contents', visibility)}>
              <dt className={cn('break-words', secondary)}>{key}</dt>
              <dd className={cn('break-words', key === t('history.status') && run.status === 'completed' && STATE.green.icon)} title={value}>{value}</dd>
            </div>
          ))}
        </dl>

      </section>
    </div>
  );
}

function RunRow({ row, onTranscript, shown, onToggle }: {
  row: TimelineRun;
  onTranscript: (run: TeamRun) => void;
  shown: boolean;
  onToggle: () => void;
}) {
  const { t, i18n } = useTranslation('teamRuns');
  const { t: tc } = useTranslation();
  const catalog = useIssueCatalog();
  const id = useId();
  const { run } = row;
  const triggerType = t(`trigger.${run.trigger_source}`, { defaultValue: run.trigger_source });
  const rawSummary = run.trigger_summary ?? '';
  const summary = plainSummary(run.trigger_source === 'wakeup' ? rawSummary.replace(/^Wakeup: /, '') : rawSummary);
  const author = catalog.actorName(run.trigger_actor?.type, run.trigger_actor?.id);
  const trigger = summary ? [author || triggerType, summary].join(' · ') : triggerType;
  const name = catalog.actorName('employee', run.employee_id) || run.employee_name;
  const time = new Date(row.startMs).toLocaleTimeString(i18n.language, { hour: 'numeric', minute: '2-digit', timeZone: viewerTz() });
  const status = t(`status.${run.status}`, { defaultValue: run.status });
  return (
    <li data-timeline-run={run.id} className={cn('border-b', divider)}>
      <div className={cn(columns, 'group/run-row min-h-9 py-1.5', shown && 'rounded-t-md bg-[var(--surface-hover)]')}>
        <time className={cn('hidden sm:block', secondary)}>{time}</time>
        <div className="min-w-0">
          <button type="button" className="block max-w-full truncate text-left font-medium hover:underline"
            title={trigger} aria-expanded={shown} aria-controls={shown ? id : undefined} onClick={onToggle}>
            {trigger}
          </button>
          <div className="flex min-w-0 items-center gap-1 text-[11px] text-[var(--text-secondary)]">
            <span className="truncate sm:hidden">{time} · {name}</span>
            {run.source_issue && (
              <Link className="truncate hover:underline" to={teamPath(run.space_id, `issues/${encodeURIComponent(run.source_issue.id)}`)}
                title={run.source_issue.title}>
                {run.source_issue.identifier}
              </Link>
            )}
          </div>
        </div>
        <span className="hidden min-w-0 items-center gap-1.5 sm:flex">
          <ActorAvatar name={name} type="employee" id={run.employee_id} hoverCard />
          <span className="truncate" title={name}>{name}</span>
        </span>
        <span className="hidden min-w-0 sm:block">
          {run.model ? (
            <span className={cn('inline-block max-w-full truncate rounded px-1.5 py-0.5 align-middle bg-[var(--surface-chip)]', secondary)}
              title={run.model}>{shortModel(run.model)}</span>
          ) : <span className={secondary}>—</span>}
        </span>
        <span className={cn('hidden min-w-0 items-center gap-1 lg:flex', secondary)} title={status}>
          <StatusIcon row={row} />
          <span className="truncate">{row.workedMs != null ? formatSessionDuration(row.workedMs, tc) : status}</span>
        </span>
        <span className="text-right">{row.priced ? fmtTokens(row.tokens) : '—'}</span>
        <strong className="text-right font-medium">{runCostLabel(row)}</strong>
        <TeamTip text={t('transcript')}>
          <button type="button" aria-label={t('transcript')}
            className={cn('flex size-7 items-center justify-center rounded hover:bg-[var(--surface-hover)]',
              'opacity-0 [@media(hover:none)]:opacity-100 group-hover/run-row:opacity-100 group-focus-within/run-row:opacity-100')}
            onClick={() => onTranscript(run)}>
            <ScrollText size={14} aria-hidden />
          </button>
        </TeamTip>
        <button type="button" className="flex size-7 items-center justify-center rounded hover:bg-[var(--surface-hover)]"
          title={status} aria-label={t(shown ? 'history.collapse' : 'history.expand', { time, employee: name })}
          aria-expanded={shown} aria-controls={shown ? id : undefined} onClick={onToggle}>
          {shown ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
        </button>
      </div>
      {shown && <RunDetails row={row} id={id} />}
    </li>
  );
}

export function RunHistoryList({ rows, now, expandedId, onToggle, onTranscript }: {
  rows: TimelineRun[];
  now: number;
  expandedId: string | null;
  onToggle: (runId: string) => void;
  onTranscript: (run: TeamRun) => void;
}) {
  const { t, i18n } = useTranslation('teamRuns');
  const { t: tc } = useTranslation();
  const groups = useMemo(() => {
    const days = new Map<string, { ms: number; rows: TimelineRun[]; tokens: number; cost: number; work: number; hasCost: boolean }>();
    for (const r of [...rows].reverse()) {
      const key = dayKey(r.startMs);
      const day = days.get(key) ?? { ms: r.startMs, rows: [], tokens: 0, cost: 0, work: 0, hasCost: false };
      day.rows.push(r);
      day.tokens += r.tokens;
      day.cost += r.cost;
      day.work += r.workedMs ?? 0;
      day.hasCost ||= hasRunCost(r.run);
      days.set(key, day);
    }
    return [...days];
  }, [rows]);
  const date = new Intl.DateTimeFormat(i18n.language, { weekday: 'short', month: 'short', day: 'numeric', timeZone: viewerTz() });
  const today = dayKey(now);
  const yesterday = dayKey(now - 86_400_000);
  return (
    <div aria-label={t('runList')} className="min-h-40 flex-1 overflow-y-auto [scrollbar-gutter:stable] px-3 sm:px-5">
      <div className={cn(columns, 'sticky top-0 z-10 border-b bg-[var(--confirm-bg)] py-2 text-[11px]', secondary, divider)} aria-hidden>
        <span className="hidden sm:block">{t('history.time')}</span>
        <span>{t('history.trigger')}</span>
        <span className="hidden sm:block">{t('history.employee')}</span>
        <span className="hidden sm:block">{t('history.model')}</span>
        <span className="hidden lg:block">{t('history.duration')}</span>
        <span className="text-right">{t('history.tokens')}</span>
        <span className="text-right">{t('history.cost')}</span>
        <span />
        <span />
      </div>
      {groups.map(([key, day]) => {
        const dayLabel = key === today ? t('dayToday') : key === yesterday ? t('dayYesterday') : date.format(day.ms);
        return (
          <section key={key} aria-label={dayLabel}>
            <div className={cn('flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 border-b px-2 pb-1.5 pt-2.5', divider)} data-run-day-total>
              <h3 className="font-semibold">{dayLabel}</h3>
              <p className={cn('text-[11px]', secondary)}>
                {[
                  t('summaryRuns', { count: day.rows.length }),
                  day.work > 0 && formatSessionDuration(day.work, tc),
                  day.tokens > 0 && `${fmtTokens(day.tokens)} ${t('history.tokens')}`,
                  day.hasCost && historyCost(day.cost),
                ].filter(Boolean).join(' · ')}
              </p>
            </div>
            <ul>
              {day.rows.map((r) => <RunRow key={r.run.id} row={r} shown={expandedId === r.run.id} onToggle={() => onToggle(r.run.id)} onTranscript={onTranscript} />)}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
