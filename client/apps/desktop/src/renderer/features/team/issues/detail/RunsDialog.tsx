/** 任务和目标共用的运行记录，默认看 Token。费用与用量来自同一批运行。 */
import * as Dialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Spinner } from '@/components/ui/spinner';
import { formatSessionDuration } from '@/lib/sessionDurationFormat';

import { fmtTokens } from '../../usage/model';
import { isActiveRun, type TeamRun } from '../types';
import { HISTORY_METRICS, historyCost, percentOf, RunHistoryChart, type HistoryView, type RunMetric } from './RunHistoryChart';
import { RunHistoryList } from './RunHistoryList';
import { hasRunCost, useNow } from './runTime';
import { buildRunTimeline } from './runTimeline';

interface HistoryProps {
  runs: TeamRun[];
  subject?: string;
  budget?: number | null;
  scope?: {
    includeChildren: boolean;
    onChange: (includeChildren: boolean) => void;
    loading: boolean;
    retry?: () => void;
  };
  onTranscript: (run: TeamRun) => void;
}

const secondary = 'text-[var(--text-secondary)]';
const toggleGroup = 'inline-flex flex-wrap gap-0.5 rounded-md bg-[var(--surface-hover)] p-0.5';
const toggle = 'min-h-6 rounded px-2 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] aria-pressed:bg-[var(--confirm-bg)] aria-pressed:font-semibold aria-pressed:text-[var(--text-primary)]';

function HistoryContent({ runs, subject, budget, scope, onTranscript }: HistoryProps) {
  const { t } = useTranslation('teamRuns');
  const { t: tc } = useTranslation();
  const [view, setView] = useState<HistoryView>('runs');
  const [metric, setMetric] = useState<RunMetric>('tokens');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const now = useNow(runs.some(isActiveRun));
  const timeline = useMemo(() => buildRunTimeline(runs, now), [runs, now]);
  const unpriced = [...new Set(timeline.runs.filter((r) => r.priced && r.run.usage?.cost_breakdown === null).map((r) => r.run.model || t('history.unknownModel')))];
  const hasEstimate = timeline.runs.some((r) => hasRunCost(r.run));
  const elapsed = timeline.elapsedMs > 0 ? formatSessionDuration(timeline.elapsedMs, tc) : '—';
  const counts = [
    timeline.failedCount > 0 && t('countFailed', { count: timeline.failedCount }),
    timeline.cancelledCount > 0 && t('countCancelled', { count: timeline.cancelledCount }),
    timeline.activeCount > 0 && t('countActive', { count: timeline.activeCount }),
  ].filter(Boolean);
  const tok = timeline.tokens;
  const prompt = tok.input + tok.cacheRead + tok.cacheWrite;
  const stat = [
    { id: 'tokens', label: t('statTokens'), value: tok.total > 0 ? fmtTokens(tok.total) : '—', hint: [
      prompt > 0 && t('history.cachedInput', { percent: percentOf(tok.cacheRead, prompt) }),
      budget && t('budgetLimit', { tokens: fmtTokens(budget) }),
    ].filter(Boolean).join(' · ') },
    { id: 'output', label: t('history.outputTotal'), value: tok.total > 0 ? fmtTokens(tok.output) : '—' },
    { id: 'spent', label: t('history.estimatedCost'), value: hasEstimate ? historyCost(timeline.totalCost) : '—' },
    { id: 'agent', label: t('statAgentTime'), value: timeline.agentMs > 0 ? formatSessionDuration(timeline.agentMs, tc) : '—', hint: `${t('statElapsed')} ${elapsed}` },
    { id: 'runs', label: t('statRuns'), value: String(timeline.runs.length), hint: counts.join(' · ') },
  ];
  const toggleRun = (id: string) => setExpandedId((prev) => prev === id ? null : id);
  return (
    <div ref={panel} className="flex min-h-0 flex-1 flex-col overflow-y-auto text-xs tabular-nums">
      <header className="shrink-0 border-b border-[var(--border-default)] px-3 pb-3 pt-4 sm:px-5">
        <div className="flex items-center justify-between gap-2">
          <Dialog.Title className="text-base font-semibold">{t('timelineTitle')}</Dialog.Title>
          <Dialog.Close aria-label={t('close')} className="shrink-0 rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]">
            <X size={16} />
          </Dialog.Close>
        </div>
        {(subject || scope) && (
          <div className="mt-1 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-[var(--text-secondary)]">
            {subject && <p className="min-w-0 flex-1 truncate" title={subject}>{subject}</p>}
            {scope && (
              <label className="ml-auto flex min-h-6 items-center gap-1.5">
                <input type="checkbox" checked={scope.includeChildren} className="accent-[var(--usage-model-1)]"
                  onChange={(event) => { setExpandedId(null); scope.onChange(event.currentTarget.checked); }} />
                {t('includeChildren')}
              </label>
            )}
          </div>
        )}
      </header>
      {scope?.loading ? <div aria-busy="true" className="flex justify-center p-6"><Spinner size={16} /></div>
        : scope?.retry ? <button type="button" onClick={scope.retry} className="self-start p-4 text-[var(--error-fg)] underline">{t('scopeRetry')}</button>
        : timeline.runs.length === 0 ? <p className="px-5 py-6 text-[var(--text-secondary)]">{t('inline.empty')}</p>
        : (
          <>
            <div className="shrink-0 space-y-3 border-b border-[var(--border-default)] px-3 pb-3 pt-3 sm:px-5">
              <dl className="grid grid-cols-2 gap-2 min-[520px]:grid-cols-3 lg:grid-cols-5" data-run-stats>
                {stat.map((item) => (
                  <div key={item.id} className="min-w-0" data-stat={item.id}>
                    <dt className={secondary}>{item.label}</dt>
                    <dd className="break-words text-lg font-semibold leading-tight sm:text-xl">{item.value}</dd>
                    {item.hint && <p className={`text-[11px] ${secondary}`}>{item.hint}</p>}
                  </div>
                ))}
              </dl>
              <div className="flex flex-wrap gap-2">
                <div className={toggleGroup} role="group" aria-label={t('viewLabel')}>
                  <button type="button" aria-pressed={view === 'runs'} className={toggle} onClick={() => setView('runs')}>{t('viewRuns')}</button>
                  <button type="button" aria-pressed={view === 'cumulative'} className={toggle} onClick={() => setView('cumulative')}>{t('viewCumulative')}</button>
                </div>
                <div className={toggleGroup} role="group" aria-label={t('history.metric')}>
                  {HISTORY_METRICS.map((key) => (
                    <button key={key} type="button" aria-pressed={metric === key} className={toggle} onClick={() => setMetric(key)}>{t(`history.${key}`)}</button>
                  ))}
                </div>
              </div>
              <RunHistoryChart timeline={timeline} view={view} metric={metric} budget={budget} selectedId={expandedId}
                onPick={({ run }) => {
                  setExpandedId(run.id);
                  requestAnimationFrame(() => {
                    panel.current?.querySelector(`[data-timeline-run="${CSS.escape(run.id)}"]`)?.scrollIntoView?.({ block: 'nearest' });
                  });
                }} />
            </div>
            <RunHistoryList rows={timeline.runs} now={now} expandedId={expandedId} onToggle={toggleRun} onTranscript={onTranscript} />
            <footer className={`shrink-0 break-words border-t border-[var(--border-default)] px-3 py-2 text-[11px] sm:px-5 ${secondary}`}>
              {t('history.estimateNote')}
              {unpriced.length > 0 && <p>{t('history.unpriced', { models: unpriced.join(', ') })}</p>}
            </footer>
          </>
        )}
    </div>
  );
}

export function RunsDialog({ open, onClose, ...props }: HistoryProps & { open: boolean; onClose: () => void }) {
  return (
    <Dialog.Root open={open} onOpenChange={(o) => !o && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content aria-describedby={undefined} style={WINDOW_NO_DRAG_STYLE}
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-[min(49rem,calc(100dvh-2rem))] w-[min(65rem,calc(100vw-2rem))] flex-col overflow-hidden">
          <HistoryContent {...props} />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
