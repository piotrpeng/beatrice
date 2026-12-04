/**
 * 右侧属性栏的「标签列 + 值列」两列行（照 Multica PropRow，和任务详情 IssueProperties 的行同一套）：
 * `PropertyGrid` 定两列，标签列按内容调整宽度，上限为 8rem；一栏里有好几块分区时给 `aligned`，各块标签列同宽、值上下对齐。
 * `PropertyRow` 用 subgrid 接这两列，整行悬停高亮；`PropertyLinkRow` 的值是按钮、行尾 ›，点了去别处。
 *
 *   <PropertyGrid>
 *     <PropertyRow label="创建者">…</PropertyRow>
 *   </PropertyGrid>
 */
import type { ReactNode } from 'react';

import { ChevronRight } from 'lucide-react';

import { TruncatedTooltip } from '@/components/ui/truncated-tooltip';
import { cn } from '@/lib/utils';

export function PropertyGrid({ children, aligned, className }: { children: ReactNode; aligned?: boolean; className?: string }) {
  return (
    <div className={cn('grid gap-x-2 gap-y-0.5 pl-2', aligned ? 'grid-cols-[5.5rem_minmax(0,1fr)]' : 'grid-cols-[fit-content(8rem)_minmax(0,1fr)]', className)}>{children}</div>
  );
}

/** `top`：值会换成多行时，标签和第一行对齐，不悬在中间 */
export function PropertyRow({ label, children, top }: { label: ReactNode; children: ReactNode; top?: boolean }) {
  return (
    <div
      className={cn(
        '-mx-2 col-span-2 grid min-h-8 grid-cols-subgrid rounded-md px-2 transition-colors hover:bg-[var(--surface-hover)]',
        top ? 'items-start' : 'items-center',
      )}
    >
      <TruncatedTooltip content={label} focusable>
        <span className={cn('min-w-0 truncate text-xs text-[var(--text-secondary)]', top && 'pt-2')}>{label}</span>
      </TruncatedTooltip>
      <div className="flex min-w-0 items-center text-xs [&_button]:text-xs [&_input]:text-xs">{children}</div>
    </div>
  );
}

export function PropertyLinkRow({ label, onClick, children }: { label: ReactNode; onClick: () => void; children: ReactNode }) {
  return (
    <PropertyRow label={label}>
      <button type="button" onClick={onClick} className="flex h-8 w-full min-w-0 items-center gap-1.5 text-left text-[var(--text-primary)]">
        <span className="flex min-w-0 flex-1 items-center gap-1.5">{children}</span>
        <ChevronRight size={12} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
      </button>
    </PropertyRow>
  );
}

/** 虚线框空态（照 Multica 属性区的 dashed 空态） */
export function DashedEmpty({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-lg border border-dashed border-[var(--border-default)] px-3 py-4 text-center text-xs text-[var(--text-secondary)]">
      {children}
    </div>
  );
}
