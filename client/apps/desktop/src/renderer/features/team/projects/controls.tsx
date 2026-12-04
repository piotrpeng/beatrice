/**
 * 项目页面共用的小控件：模态框、带标签的字段、进度条、属性行、长地址按「/」换行（选择器在 ./pickers）。
 */
import * as Dialog from '@radix-ui/react-dialog';
import type { ReactNode } from 'react';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { cn } from '@/lib/utils';

export function ProjectDialog({
  open,
  onOpenChange,
  title,
  children,
  footer,
  width = 480,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  width?: number;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-fit max-h-[calc(100vh-64px)] max-w-[calc(100vw-32px)] flex-col p-4"
          style={{ ...WINDOW_NO_DRAG_STYLE, width }}
          aria-describedby={undefined}
        >
          <Dialog.Title className="text-base font-medium">{title}</Dialog.Title>
          <div className="mt-3 min-h-0 flex-1 overflow-auto">{children}</div>
          {footer && <div className="mt-4 flex justify-end gap-2">{footer}</div>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** 带标签的字段；给了 error 就在下面用红字写原因（在说明之前）。 */
export function Field({ label, hint, error, children }: { label: ReactNode; hint?: ReactNode; error?: ReactNode; children: ReactNode }) {
  return (
    <label className="mb-3 block">
      <span className="mb-1 block text-xs text-muted-foreground">{label}</span>
      {children}
      {error && <span className="mt-1 block text-xs text-[var(--error-fg)]">{error}</span>}
      {hint && <span className="mt-1 block text-xs text-muted-foreground">{hint}</span>}
    </label>
  );
}

/** 进度条：底轨比边框深一级（三级文字色压淡，卡片上也看得清），条和数字左对齐。 */
export function ProgressBar({ done, total, wide = false }: { done: number; total: number; wide?: boolean }) {
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  return (
    <div className="flex items-center gap-2" title={`${done}/${total}`}>
      <div className={cn('h-1.5 overflow-hidden rounded-full bg-[color-mix(in_srgb,var(--text-tertiary)_55%,transparent)]', wide ? 'min-w-0 flex-1' : 'w-16 shrink-0')}>
        <div className="h-full rounded-full bg-[var(--accent-cta-bg)]" style={{ width: `${pct}%` }} />
      </div>
      <span className="shrink-0 text-xs tabular-nums text-[var(--text-secondary)]">
        {done}/{total}
      </span>
    </div>
  );
}

/** 项目列表里的进度（照 Multica ProgressRing）：圆环 + 「完成/总数」，没有任务显示「—」。 */
export function ProgressRing({ done, total }: { done: number; total: number }) {
  if (total === 0) return <span className="text-xs text-[var(--text-tertiary)]">—</span>;
  const pct = Math.round((done / total) * 100);
  return (
    <span className="flex items-center gap-1.5" title={`${done}/${total}`}>
      <svg className="h-3.5 w-3.5 shrink-0 -rotate-90" viewBox="0 0 16 16" aria-hidden>
        <circle className="text-[color-mix(in_srgb,var(--text-tertiary)_35%,transparent)]" strokeWidth="2" stroke="currentColor" fill="none" r="6" cx="8" cy="8" />
        <circle
          className="text-[var(--accent-cta-bg)]"
          strokeWidth="2"
          stroke="currentColor"
          fill="none"
          r="6"
          cx="8"
          cy="8"
          strokeDasharray={`${pct * 0.377} 37.7`}
          strokeLinecap="round"
        />
      </svg>
      <span className="text-xs tabular-nums text-[var(--text-secondary)]">
        {done}/{total}
      </span>
    </span>
  );
}

/** 属性栏一行「标签：值」：整行悬停高亮（照 Multica PropRow），工作流那一行也用它。 */
export function PropRow({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="-mx-2 flex min-h-8 items-center gap-2 rounded-md px-2 text-13 transition-colors hover:bg-[var(--surface-hover-soft)]">
      <span className="w-16 shrink-0 text-xs text-[var(--text-secondary)]">{label}</span>
      <div className="flex min-w-0 flex-1 items-center">{children}</div>
    </div>
  );
}

