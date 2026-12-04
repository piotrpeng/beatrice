/** 状态与优先级图标（照 Multica：状态按分类画圈，颜色取状态库；优先级 1~3 格信号条 + 紧急感叹号）。 */
import { cn } from '@/lib/utils';

import type { IssuePriority, StatusCategory, TeamStatus } from './types';

export function StatusIcon({
  status,
  statusKey,
  category,
  color,
  className,
}: {
  status?: TeamStatus;
  /** 手上没有整条状态记录、只有 key 时用（决定进行中 / 待检查 / 阻塞画几分之几） */
  statusKey?: string;
  category?: StatusCategory | null;
  color?: string;
  className?: string;
}) {
  const cat = status?.category ?? category ?? 'unstarted';
  const key = status?.key ?? statusKey;
  const stroke = status?.color ?? color ?? 'currentColor';
  const common = cn('h-3.5 w-3.5 shrink-0', className);
  if (cat === 'done' || cat === 'closed') {
    return (
      <svg viewBox="0 0 16 16" className={common} aria-hidden>
        <circle cx="8" cy="8" r="6.5" fill={stroke} />
        {cat === 'done' ? (
          <path d="M5 8.2l2 2 4-4.2" fill="none" stroke="var(--surface-elevated)" strokeWidth="1.6" strokeLinecap="round" />
        ) : (
          <path d="M5.5 5.5l5 5m0-5l-5 5" stroke="var(--surface-elevated)" strokeWidth="1.5" strokeLinecap="round" />
        )}
      </svg>
    );
  }
  if (cat === 'started') {
    // 进行中画半圆；待检查画 3/4；阻塞画实心环
    const sweep = key === 'in_review' ? 0.75 : key === 'blocked' ? 1 : 0.5;
    const angle = sweep * 2 * Math.PI;
    const x = 8 + 3.5 * Math.sin(angle);
    const y = 8 - 3.5 * Math.cos(angle);
    return (
      <svg viewBox="0 0 16 16" className={common} aria-hidden>
        <circle cx="8" cy="8" r="6.5" fill="none" stroke={stroke} strokeWidth="1.5" />
        {sweep >= 1 ? (
          <circle cx="8" cy="8" r="3.5" fill={stroke} />
        ) : (
          <path d={`M8 8V4.5A3.5 3.5 0 ${sweep > 0.5 ? 1 : 0} 1 ${x} ${y}Z`} fill={stroke} />
        )}
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 16 16" className={common} aria-hidden>
      <circle
        cx="8"
        cy="8"
        r="6.5"
        fill="none"
        stroke={stroke}
        strokeWidth="1.5"
        strokeDasharray={key === 'backlog' ? '2 2' : undefined}
      />
    </svg>
  );
}

const PRIORITY_BARS: Record<IssuePriority, number> = { urgent: 4, high: 3, medium: 2, low: 1, none: 0 };

export function PriorityIcon({ priority, className }: { priority: IssuePriority | string; className?: string }) {
  const bars = PRIORITY_BARS[priority as IssuePriority] ?? 0;
  const common = cn('h-3.5 w-3.5 shrink-0', className);
  if (bars === 0) {
    return (
      <svg viewBox="0 0 16 16" className={cn(common, 'text-muted-foreground')} aria-hidden>
        <line x1="3" y1="8" x2="13" y2="8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    );
  }
  if (bars === 4) {
    return (
      <svg viewBox="0 0 16 16" className={cn(common, 'text-[var(--error-fg)]')} aria-hidden>
        <rect x="2" y="2" width="12" height="12" rx="3" fill="currentColor" />
        <line x1="8" y1="5" x2="8" y2="8.6" stroke="var(--surface-elevated)" strokeWidth="1.7" strokeLinecap="round" />
        <circle cx="8" cy="11" r="0.95" fill="var(--surface-elevated)" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 16 16" className={cn(common, 'text-foreground')} fill="currentColor" aria-hidden>
      {[6, 9, 12].map((h, i) => (
        <rect key={h} x={2 + i * 4.25} y={14 - h} width="3.5" height={h} rx="1" opacity={i < bars ? 1 : 0.3} />
      ))}
    </svg>
  );
}

/** 状态库按分类分组、组内按 position（选择器与看板列共用）。 */
export const CATEGORY_ORDER: StatusCategory[] = ['unstarted', 'started', 'done', 'closed'];

export function groupStatuses(statuses: TeamStatus[]): { category: StatusCategory; statuses: TeamStatus[] }[] {
  const live = statuses.filter((s) => !s.archived_at);
  return CATEGORY_ORDER.map((category) => ({
    category,
    statuses: live.filter((s) => s.category === category).sort((a, b) => a.position - b.position),
  })).filter((g) => g.statuses.length > 0);
}
