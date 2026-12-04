import { cn } from '@/lib/utils';

/**
 * 带字数上限的输入：输入框本身不截断（maxLength 会静默丢字），超了照实显示计数、变红，
 * 有 `message` 时同一行左边写原因；提交按钮由调用方用 overLength 挡住。
 */
export const overLength = (value: string, max: number) => value.length > max;

export function LengthLimit({ value, max, message }: { value: string; max: number; message?: string }) {
  const over = overLength(value, max);
  return (
    <div className="mt-1 flex items-start justify-between gap-2 text-11 tabular-nums">
      <span role={over && message ? 'alert' : undefined} className="min-w-0 text-[var(--error-fg)]">
        {over ? message : null}
      </span>
      <span className={cn('shrink-0', over ? 'text-[var(--error-fg)]' : 'text-[var(--text-secondary)]')}>
        {value.length} / {max}
      </span>
    </div>
  );
}
