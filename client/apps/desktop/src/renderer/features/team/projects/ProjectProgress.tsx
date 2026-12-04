import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ActorFace } from '../avatar/ActorAvatar';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { cn } from '@/lib/utils';
import { useIssueCatalog } from '../issues/catalog';

interface ProgressPoint {
  date: string;
  scope: number;
  completed: number;
  started: number;
}

export interface ProjectProgressData {
  scope: number;
  completed: number;
  started: number;
  cancelled: number;
  history: ProgressPoint[];
  completion_date: string | null;
  assignees: { key: string; count: number; completed: number }[];
  labels: { key: string; count: number; completed: number }[];
}

type Distribution = 'assignee' | 'label';

export interface ProjectDistributionFilter {
  field: Distribution;
  value: string;
}

const COMPLETED_COLOR = 'bg-[var(--accent-cta-bg)]';
const STARTED_COLOR = 'bg-[var(--warning-fg)]';
const TRACK_COLOR = 'bg-[color-mix(in_srgb,var(--text-tertiary)_38%,transparent)]';

export function ProjectProgress({ data, dueDate }: {
  data: Omit<ProjectProgressData, 'assignees' | 'labels'>; dueDate: string | null;
}) {
  const { t, i18n } = useTranslation('teamProjects');
  const { scope, completed, started, cancelled, history, completion_date: estimate } = data;
  const daysToDeadline = estimate && dueDate
    ? (Date.parse(dueDate.slice(0, 10)) - Date.parse(estimate.slice(0, 10))) / 86_400_000
    : null;
  const pending = scope - completed - started;
  const percent = scope ? Math.floor(completed * 100 / scope) : 0;
  const percentLabel = new Intl.NumberFormat(i18n.language, { style: 'percent' }).format(percent / 100);
  const formatter = new Intl.DateTimeFormat(i18n.language, { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const format = (day: string) => formatter.format(new Date(day));
  const summary = t('insights.summary', { completed, started, pending, cancelled });
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <strong className="text-lg font-semibold leading-none tabular-nums">{percentLabel}</strong>
        <span className="text-xs text-[var(--text-secondary)]">{t('insights.scopeCompleted', { scope, completed })}</span>
      </div>
      <div className={cn('flex h-1.5 overflow-hidden rounded-full', TRACK_COLOR)} aria-hidden>
        <div className={COMPLETED_COLOR} style={{ width: `${scope ? completed / scope * 100 : 0}%` }} />
        <div className={STARTED_COLOR} style={{ width: `${scope ? started / scope * 100 : 0}%` }} />
      </div>
      <span className="sr-only">{summary}</span>
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-[var(--text-secondary)]" aria-hidden>
        {([
          [COMPLETED_COLOR, t('insights.completed', { count: completed })],
          [STARTED_COLOR, t('insights.started', { count: started })],
          [TRACK_COLOR, t('insights.pending', { count: pending })],
        ] as const).map(([color, label]) => (
          <span key={color} className="inline-flex items-center gap-1">
            <span className={cn('size-1.5 shrink-0 rounded-full', color)} />{label}
          </span>
        ))}
        {cancelled > 0 && <span>{t('insights.cancelled', { count: cancelled })}</span>}
      </div>
      {history.length > 1 && history.some((point) => point.scope > 0) && (
        <ProgressTrend history={history} dueDate={dueDate} estimate={estimate} format={format} />
      )}
      {estimate && <p className="text-xs text-[var(--text-secondary)]">
        {t('insights.estimate', { date: new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(estimate)) })}
        {daysToDeadline != null && Number.isFinite(daysToDeadline) && (
          <span className="ml-1">{t(daysToDeadline === 0 ? 'insights.onDeadline'
            : daysToDeadline > 0 ? 'insights.daysEarly' : 'insights.daysLate', { count: Math.abs(daysToDeadline) })}</span>
        )}
      </p>}
    </div>
  );
}

function ProgressTrend({ history, dueDate, estimate, format }: {
  history: ProgressPoint[];
  dueDate: string | null;
  estimate: string | null;
  format: (day: string) => string;
}) {
  const { t } = useTranslation('teamProjects');
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const first = history[0];
  const latest = history[history.length - 1];
  const deadline = dueDate && dueDate >= first.date ? dueDate : null;
  const end = [latest.date, deadline ?? '', estimate ?? ''].sort().at(-1)!;
  const fraction = (date: string) => (Date.parse(date) - Date.parse(first.date)) / (Date.parse(end) - Date.parse(first.date));

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof CanvasRenderingContext2D === 'undefined') return;
    const paint = () => {
      const { width, height } = canvas.getBoundingClientRect();
      if (!width || !height) return;
      const ratio = window.devicePixelRatio || 1;
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.scale(ratio, ratio);
      const css = getComputedStyle(canvas);
      const upper = Math.max(1, ...history.map((point) => point.scope));
      const x = (date: string) => 1 + fraction(date) * (width - 2);
      const y = (count: number) => height - 2 - (count / upper) * (height - 6);
      const completed = (point: ProgressPoint) => point.completed;
      const started = (point: ProgressPoint) => point.completed + point.started;
      const series = [
        { value: (point: ProgressPoint) => point.scope, color: '--text-tertiary' },
        { value: started, color: '--warning-fg' },
        { value: completed, color: '--accent-cta-bg' },
      ];
      const fillBand = (upperValue: (point: ProgressPoint) => number, lowerValue: (point: ProgressPoint) => number, color: string) => {
        ctx.beginPath();
        history.forEach((point) => ctx.lineTo(x(point.date), y(upperValue(point))));
        for (const point of [...history].reverse()) ctx.lineTo(x(point.date), y(lowerValue(point)));
        ctx.fillStyle = css.getPropertyValue(color).trim();
        ctx.globalAlpha = 0.16;
        ctx.fill();
        ctx.globalAlpha = 1;
      };
      fillBand(started, completed, '--warning-fg');
      fillBand(completed, () => 0, '--accent-cta-bg');
      for (const { value, color } of series) {
        ctx.beginPath();
        history.forEach((point) => ctx.lineTo(x(point.date), y(value(point))));
        ctx.strokeStyle = css.getPropertyValue(color).trim();
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
      if (estimate) {
        ctx.beginPath();
        ctx.setLineDash([3, 3]);
        ctx.moveTo(x(latest.date), y(latest.completed));
        ctx.lineTo(x(estimate), y(latest.scope));
        ctx.stroke();
      }
    };
    paint();
    const observer = new ResizeObserver(paint);
    observer.observe(canvas);
    const theme = new MutationObserver(paint);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
    return () => { observer.disconnect(); theme.disconnect(); };
  }, [history, estimate, first, latest, end]);

  const pointLabel = (point: ProgressPoint) => t('insights.weeklyPoint', {
    date: format(point.date), completed: point.completed, scope: point.scope,
  });

  return (
    <figure className="space-y-1.5 border-t border-[var(--border-default)] pt-2">
      <figcaption className="text-xs text-[var(--text-secondary)]">{t('insights.weekly')}</figcaption>
      <div className="relative border-b border-[var(--border-default)]">
        <canvas ref={canvasRef} className="block h-20 w-full" aria-hidden />
        {deadline && <div className="absolute inset-y-0 border-l border-dashed border-[var(--error-fg)]"
          style={{ left: `${fraction(deadline) * 100}%` }} aria-hidden />}
        <div className="absolute inset-0" aria-hidden>
          {history.map((point, index) => {
            const center = fraction(point.date);
            const previous = history[index - 1];
            const next = history[index + 1];
            const left = previous ? (fraction(previous.date) + center) / 2 : 0;
            const right = next ? (fraction(next.date) + center) / 2 : Math.min(1, center + 0.025);
            return <div key={point.date} title={pointLabel(point)} className="absolute inset-y-0"
              style={{ left: `${left * 100}%`, right: `${(1 - right) * 100}%` }} />;
          })}
        </div>
      </div>
      <div className="flex justify-between gap-1 text-xs text-[var(--text-secondary)]">
        <span>{format(first.date)}</span><span>{format(end)}</span>
      </div>
      {deadline && <div className="flex items-center gap-1 text-xs text-[var(--text-secondary)]">
        <span aria-hidden className="w-3 border-t border-dashed border-[var(--error-fg)]" />
        {t('insights.deadline', { date: format(deadline) })}
      </div>}
      <ol className="sr-only">
        {history.map((point) => <li key={point.date}>{pointLabel(point)}</li>)}
      </ol>
    </figure>
  );
}

export function ProjectDistribution({ data, onFilter }: {
  data: ProjectProgressData;
  onFilter: (filter: ProjectDistributionFilter) => void;
}) {
  const { t } = useTranslation('teamProjects');
  const [field, setField] = useState<Distribution>('assignee');
  const catalog = useIssueCatalog();
  const rows = field === 'assignee' ? data.assignees : data.labels;
  return (
    <div className="space-y-1">
      <SegmentedControl<Distribution>
        aria-label={t('insights.distribution')}
        fullWidth
        value={field}
        onValueChange={setField}
        options={[
          { value: 'assignee', label: t('insights.assignee') },
          { value: 'label', label: t('insights.label') },
        ]}
      />
      <ul className="max-h-48 overflow-y-auto">
        {rows.map(({ key, completed, count }) => {
          const [type, id] = key.split(':', 2);
          const label = field === 'label' ? catalog.labels.find((entry) => entry.id === key) : undefined;
          const name = field === 'assignee'
            ? catalog.actorName(type, id) || t(key === 'none' ? 'insights.unassigned' : 'insights.unknownAssignee')
            : label?.name
              || t(key === 'none' ? 'insights.unlabeled' : 'insights.unknownLabel');
          return (
            <li key={key}>
              <button type="button" title={name} className="flex w-full min-w-0 items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
                onClick={() => onFilter({ field, value: key })}>
                {field === 'assignee' && id && <span aria-hidden className="shrink-0"><ActorFace type={type} id={id} name={name} /></span>}
                {label && <span aria-hidden className="size-2 shrink-0 rounded-full" style={{ backgroundColor: label.color }} />}
                <span className="min-w-0 flex-1 truncate">{name}</span>{' '}
                <span aria-hidden className={cn('h-1 w-10 shrink-0 overflow-hidden rounded-full', TRACK_COLOR)}>
                  <span className={cn('block h-full rounded-full', COMPLETED_COLOR)} style={{ width: `${completed / count * 100}%` }} />
                </span>
                <span className="shrink-0 tabular-nums text-[var(--text-secondary)]">{completed}/{count}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
