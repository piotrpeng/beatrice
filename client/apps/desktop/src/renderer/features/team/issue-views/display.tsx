/** 视图里共用的小块：自定义属性值、子任务进度。 */
import { Check } from 'lucide-react';

import { useIssueCatalog } from '../issues/catalog';
import type { TeamIssue, TeamProperty } from '../issues/types';

export function propertyText(
  property: TeamProperty,
  value: unknown,
  actorName: (type: string, id: string) => string,
): string {
  if (value === undefined || value === null || value === '') return '';
  const options = property.config.options ?? [];
  const option = (id: unknown) => options.find((o) => o.id === id)?.name ?? String(id);
  const actor = (ref: unknown) =>
    actorName('member', String(ref).split(':')[1] ?? '') || String(ref);
  switch (property.type) {
    case 'select':
      return option(value);
    case 'multi_select':
      return Array.isArray(value) ? value.map(option).join(', ') : '';
    case 'actor':
      return actor(value);
    case 'multi_actor':
      return Array.isArray(value) ? value.map(actor).join(', ') : '';
    case 'multi_text':
    case 'multi_url':
      return Array.isArray(value) ? value.join(', ') : '';
    case 'checkbox':
      return value === true ? '✓' : '';
    default:
      return String(value);
  }
}

export function PropertyValue({ property, issue }: { property: TeamProperty; issue: TeamIssue }) {
  const catalog = useIssueCatalog();
  const value = issue.properties?.[property.id];
  if (property.type === 'checkbox')
    return value === true ? <Check className="h-3.5 w-3.5" aria-label={property.name} /> : null;
  const text = propertyText(property, value, catalog.actorName);
  return text ? <span className="truncate">{text}</span> : null;
}

/** 「1/3」+ 细进度条；没有子任务不显示。轨道是不透明的底色，列表行直接压在壁纸上时也看得见（和看板卡片上一样）。 */
export function ChildProgress({ issue }: { issue: TeamIssue }) {
  const p = issue.child_progress;
  if (!p || p.total === 0) return null;
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1 text-xs text-[var(--text-tertiary)]"
      title={`${p.done}/${p.total}`}
    >
      <span className="h-1 w-8 overflow-hidden rounded bg-[color-mix(in_srgb,var(--text-primary)_14%,var(--surface-elevated))]">
        <span
          className="block h-full bg-[var(--accent-cta-bg)]"
          style={{ width: `${(p.done / p.total) * 100}%` }}
        />
      </span>
      {p.done}/{p.total}
    </span>
  );
}

/** 圆环进度（照 Multica ProgressRing）：done/total 的弧，全部完成换成「就绪」绿；没有总数画空环。 */
export function ProgressRing({ done, total, size = 12 }: { done: number; total: number; size?: number }) {
  const stroke = 1.5;
  const radius = (size - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const ratio = total > 0 ? Math.min(done / total, 1) : 0;
  const complete = total > 0 && done >= total;
  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      className={complete ? 'text-[var(--remote-status-ready)]' : 'text-[var(--accent-cta-bg)]'}
      data-complete={complete || undefined}
      aria-hidden
    >
      <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth={stroke} />
      <circle
        cx={size / 2}
        cy={size / 2}
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeWidth={stroke}
        strokeDasharray={circumference}
        strokeDashoffset={circumference * (1 - ratio)}
        strokeLinecap="round"
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
      />
    </svg>
  );
}
