import type { LucideIcon } from 'lucide-react';
import { useId } from 'react';

import { cn } from '@/lib/utils';

export function AccessRadioGroup<T extends string>({
  label,
  options,
  value,
  disabled,
  compact = false,
  onChange,
}: {
  label: string;
  options: { value: T; label: string; icon?: LucideIcon; description?: string }[];
  value: T;
  disabled?: boolean;
  compact?: boolean;
  onChange: (value: T) => void;
}) {
  const name = useId();

  return (
    <div role="radiogroup" aria-label={label} className={cn('flex flex-col', compact ? 'gap-1' : 'divide-y divide-[var(--settings-theme-card-border)]')}>
      {options.map(({ value: choice, label: text, icon: Icon, description }) => (
        <label
          key={choice}
          className={cn(
            'relative flex items-center text-left',
            compact ? 'min-h-8 gap-1.5 rounded-md px-1.5 py-1' : 'gap-3 px-4 py-3',
            compact && value === choice && 'bg-[var(--surface-hover)]',
            disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer hover:bg-[var(--surface-hover)]',
          )}
        >
          <input className="peer sr-only" type="radio" name={name} value={choice} checked={value === choice}
            aria-label={text} aria-describedby={description ? `${name}-${choice}-description` : undefined}
            disabled={disabled} onChange={() => onChange(choice)} />
          <span
            className={cn(
              'flex shrink-0 items-center justify-center rounded-full border-[1.5px] border-[var(--text-secondary)] peer-checked:border-[var(--text-primary)] peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2',
              compact ? 'size-3.5' : 'size-4',
            )}
            aria-hidden
          >
            {value === choice && <span className={cn('rounded-full bg-[var(--text-primary)]', compact ? 'size-1.5' : 'size-2')} />}
          </span>
          {Icon && (
            <span className={cn(
              'flex shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--text-secondary)]',
              compact ? 'size-[22px]' : 'size-8',
            )} aria-hidden>
              <Icon size={compact ? 13 : 15} strokeWidth={1.8} />
            </span>
          )}
          <span className="min-w-0">
            <span className={cn('block font-medium text-[var(--text-primary)]', compact ? 'text-13 leading-[18px]' : 'text-14')}>{text}</span>
            {description && (
              <span id={`${name}-${choice}-description`} className="mt-0.5 block text-xs text-muted-foreground">{description}</span>
            )}
          </span>
        </label>
      ))}
    </div>
  );
}
