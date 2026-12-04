/**
 * 右栏面板统一的居中提示：空状态、加载中、报错都用这一份，字号、颜色、间距
 * 只在这里定。
 */

import type { LucideIcon } from 'lucide-react';

import { Spinner } from '@/components/ui/spinner';

export function CenteredState({
  icon: Icon,
  label,
  detail,
  spinning = false,
  actionLabel,
  onAction,
}: {
  icon: LucideIcon;
  label: string;
  detail?: string;
  spinning?: boolean;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-8 text-center">
      <Spinner icon={Icon} spinning={spinning} size={20} className="text-[var(--text-tertiary)]" />
      <p className="mt-3 text-13 font-medium text-[var(--text-secondary)]">{label}</p>
      {detail ? (
        <p className="mt-1 max-w-[280px] text-12 leading-5 text-[var(--text-tertiary)]">{detail}</p>
      ) : null}
      {actionLabel && onAction ? (
        <button
          type="button"
          onClick={onAction}
          className="mt-3 inline-flex h-8 items-center rounded-full border border-[var(--border-default)] px-3 text-12 text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
        >
          {actionLabel}
        </button>
      ) : null}
    </div>
  );
}
