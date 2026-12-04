/** 工作流各组件共用的小件：状态色点、下拉选择器、弹窗外壳。 */
import * as Dialog from '@radix-ui/react-dialog';
import { ChevronDown } from 'lucide-react';
import type { ReactNode } from 'react';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';

import { decodeTeamError } from '../api';
import { useStatusLabel } from '../issues/pickers';
import type { TeamStatus } from './model';

/** 服务端错误码有译文就用译文，否则用服务端原话（它本来就写给人看）。 */
export function errorText(t: (key: string, opts?: Record<string, unknown>) => string, error: unknown): string {
  const e = decodeTeamError(error);
  return t(`errors.${e.code}`, { defaultValue: e.message || t('errors.generic') });
}

export function StatusDot({ status, className }: { status: Pick<TeamStatus, 'color'> | undefined; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn('inline-block size-2.5 shrink-0 rounded-full border border-[var(--border-default)]', className)}
      style={status ? { backgroundColor: status.color } : undefined}
    />
  );
}

export function StatusLabel({ statusKey, statusOf }: { statusKey: string; statusOf: Map<string, TeamStatus> }) {
  const s = statusOf.get(statusKey);
  const label = useStatusLabel();
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <StatusDot status={s} />
      <span className="truncate">{label(s, statusKey)}</span>
    </span>
  );
}

export interface PickOption {
  value: string;
  label: ReactNode;
}

/** 工作流里下拉的触发框；交接人用的 ActorField 也套它，和同一面板里的下拉一个样子 */
export const PICKER_TRIGGER_CLASS =
  'flex h-8 w-full min-w-0 items-center justify-between gap-2 rounded-md border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2.5 text-left text-13 transition-colors hover:bg-[var(--surface-hover)] disabled:cursor-default disabled:opacity-70';

/** 按钮 + 下拉菜单的单选（不用原生 select：展开菜单不吃主题 token）。 */
export function Picker({
  value,
  options,
  placeholder,
  ariaLabel,
  disabled,
  onChange,
  className,
}: {
  value: string;
  options: PickOption[];
  placeholder?: ReactNode;
  ariaLabel: string;
  disabled?: boolean;
  onChange: (value: string) => void;
  className?: string;
}) {
  const current = options.find((o) => o.value === value);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <button
          type="button"
          aria-label={ariaLabel}
          className={cn(
            PICKER_TRIGGER_CLASS,
            className,
          )}
        >
          <span className={cn('min-w-0 truncate', !current && 'text-muted-foreground')}>
            {current ? current.label : placeholder}
          </span>
          <ChevronDown aria-hidden size={14} className="shrink-0 text-muted-foreground" />
        </button>
      </DropdownMenuTrigger>
      {/* 盖过弹窗（z 10000）和浮层（看板列头的交接，z 10001） */}
      <DropdownMenuContent align="start" className="z-[10002] max-h-80 overflow-y-auto">
        {options.map((o) => (
          <DropdownMenuItem key={o.value} onSelect={() => onChange(o.value)}>
            {o.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** 居中弹窗外壳（modal-scrim / modal-panel）。 */
export function Modal({
  open,
  onOpenChange,
  title,
  description,
  width = 480,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  width?: number;
  children: ReactNode;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-fit max-h-[calc(100vh-48px)] max-w-[calc(100vw-32px)] flex-col gap-4 overflow-auto p-5"
          style={{ ...WINDOW_NO_DRAG_STYLE, width }}
          aria-describedby={undefined}
        >
          <div>
            <Dialog.Title className="text-base font-medium">{title}</Dialog.Title>
            {description && <p className="mt-1 text-13 text-muted-foreground">{description}</p>}
          </div>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
