/**
 * 「能力 → Skill / MCP」两页共用的外形（照 Solo 的 Skill、插件页：一页一个列表）：页标题、
 * 右边放操作；下面一个带边框的列表，各来源合在一起，只在不是这名员工自己那份的行上标来源；全空时一个虚线框。
 */
import type { ReactNode } from 'react';

import { cn } from '@/lib/utils';

export const CAPABILITY_LIST_CLASS =
  'divide-y divide-[var(--settings-theme-card-border)] overflow-hidden rounded-xl border border-[var(--settings-theme-card-border)]';

export const CAPABILITY_ROW_CLASS = 'flex min-h-12 items-center gap-3 px-4 py-2.5';

export function CapabilityEmpty({ children, tone = 'muted' }: { children: ReactNode; tone?: 'muted' | 'error' }) {
  return (
    <p
      role={tone === 'error' ? 'alert' : undefined}
      className={cn(
        'rounded-xl border border-dashed border-[var(--settings-theme-card-border)] px-4 py-5 text-13',
        tone === 'error' ? 'text-[var(--error-fg)]' : 'text-[var(--text-secondary)]',
      )}
    >
      {children}
    </p>
  );
}

/** 行上的小标签：来源（团队空间 / 它自己装的）或状态（已停用 / 已被覆盖） */
export function Chip({ children }: { children: ReactNode }) {
  return (
    <span className="shrink-0 rounded-full border border-[var(--border-default)] px-2 py-0.5 text-11 text-[var(--text-secondary)]">
      {children}
    </span>
  );
}
