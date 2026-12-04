/**
 * 全局日期控件（照 Multica 的 DateOnlyPicker）。日期是 YYYY-MM-DD 的日历日，不带时区；点哪天就是哪天。
 * - DatePicker：自绘月历浮层，顶上一行「无日期」（没填时带勾，点它清掉），可限定可选区间。
 * - DateField：按钮形态的日期框，议题属性、子任务、用量历史、唤醒、筛选都用它，不用浏览器原生 date 控件。
 * - DateTimeField：日期 + 时分，值是 YYYY-MM-DDTHH:mm（本机时区）。
 */
import { CalendarDays, Check, ChevronLeft, ChevronRight } from 'lucide-react';
import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { SelectField } from '@/components/ui/select';
import { cn } from '@/lib/utils';

const pad = (n: number) => String(n).padStart(2, '0');
export const toDateOnly = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** 截止日期早于本地今天，且任务还没完成 / 关闭（照 Multica 的 isPastDateOnly + 完成态不标红） */
export function isOverdue(due: string | null | undefined, statusCategory?: string | null, today = toDateOnly(new Date())): boolean {
  if (!due || statusCategory === 'done' || statusCategory === 'closed') return false;
  return due.slice(0, 10) < today;
}

function parse(value: string | null | undefined): Date | null {
  const m = value && /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
}

/** 月历的 6 周 × 7 天（周日起，和 Multica 英文界面一致） */
export function monthGrid(year: number, month: number): Date[] {
  const first = new Date(year, month, 1);
  return Array.from({ length: 42 }, (_, i) => new Date(year, month, 1 - first.getDay() + i));
}

export function DatePicker({
  value,
  onChange,
  trigger,
  emptyLabel,
  defaultOpen,
  min,
  max,
}: {
  value: string | null;
  onChange: (v: string | null) => void;
  /** 触发按钮，由 Popover 接管点击 */
  trigger: ReactNode;
  /** 顶上「无日期」那一行的字，默认「无日期」 */
  emptyLabel?: string;
  defaultOpen?: boolean;
  /** 可选区间（含端点，YYYY-MM-DD）：区间外的日子置灰不可点 */
  min?: string;
  max?: string;
}) {
  const { t, i18n } = useTranslation('teamIssues');
  const [open, setOpen] = useState(!!defaultOpen);
  const selected = parse(value);
  const [shown, setShown] = useState(() => selected ?? new Date());
  const [focused, setFocused] = useState(() => toDateOnly(selected ?? new Date()));
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const triggerRef = useRef<HTMLButtonElement>(null);
  const emptyRef = useRef<HTMLButtonElement>(null);
  const moveFocus = useRef(false);
  const restoreFocus = useRef(false);
  const year = shown.getFullYear();
  const month = shown.getMonth();
  const days = useMemo(() => monthGrid(year, month), [year, month]);
  const lang = i18n?.language;
  const title = new Intl.DateTimeFormat(lang, { year: 'numeric', month: 'long' }).format(shown);
  const dayLabel = useMemo(() => new Intl.DateTimeFormat(lang, { dateStyle: 'full' }), [lang]);
  const weekdays = useMemo(() => {
    const fmt = new Intl.DateTimeFormat(lang, { weekday: 'short' });
    return Array.from({ length: 7 }, (_, i) => fmt.format(new Date(2023, 0, 1 + i)));
  }, [lang]);
  const today = toDateOnly(new Date());
  const inRange = (day: string) => (!min || day >= min) && (!max || day <= max);
  const tabDay = inRange(focused) && days.some((date) => toDateOnly(date) === focused)
    ? focused
    : days.filter((date) => date.getMonth() === month).map(toDateOnly).find(inRange);
  const firstDay = tabDay ?? days.map(toDateOnly).find(inRange);
  const focusDate = (iso: string | undefined) => {
    const day = iso ? buttons.current.get(iso) : null;
    (day ?? emptyRef.current)?.focus();
  };
  useLayoutEffect(() => {
    if (!open || !moveFocus.current) return;
    moveFocus.current = false;
    focusDate(firstDay);
  }, [open, firstDay]);
  const pick = (v: string | null) => {
    restoreFocus.current = true;
    onChange(v);
    setOpen(false);
  };
  const nav = (delta: number) => {
    const next = new Date(year, month + delta, 1);
    setShown(next);
    setFocused(toDateOnly(next));
  };
  const onDayKey = (event: KeyboardEvent<HTMLButtonElement>, day: Date) => {
    const dayOffsets: Record<string, number> = {
      ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7,
      Home: -day.getDay(), End: 6 - day.getDay(),
    };
    let next: Date;
    if (Object.hasOwn(dayOffsets, event.key)) {
      next = new Date(day.getFullYear(), day.getMonth(), day.getDate() + dayOffsets[event.key]);
    } else if (event.key === 'PageUp' || event.key === 'PageDown') {
      const shift = (event.key === 'PageUp' ? -1 : 1) * (event.shiftKey ? 12 : 1);
      const nextMonth = day.getMonth() + shift;
      const last = new Date(day.getFullYear(), nextMonth + 1, 0).getDate();
      next = new Date(day.getFullYear(), nextMonth, Math.min(day.getDate(), last));
    } else {
      return;
    }
    event.preventDefault();
    const iso = toDateOnly(next);
    if (!inRange(iso) || iso === focused) return;
    moveFocus.current = true;
    setFocused(iso);
    if (next.getMonth() !== month || next.getFullYear() !== year) setShown(next);
  };
  return (
    <Popover
      open={open}
      onOpenChange={(v) => {
        if (v) {
          const initial = selected ?? new Date();
          const clamped = toDateOnly(initial) < (min ?? '') ? parse(min) :
            max && toDateOnly(initial) > max ? parse(max) : initial;
          setShown(clamped ?? initial);
          setFocused(toDateOnly(clamped ?? initial));
        }
        setOpen(v);
      }}
    >
      <PopoverTrigger asChild ref={triggerRef}>{trigger}</PopoverTrigger>
      <PopoverContent
        align="start"
        collisionPadding={8}
        className="z-[10001] w-[17rem] p-0"
        onClick={(e) => e.stopPropagation()}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          focusDate(firstDay);
        }}
        onCloseAutoFocus={(event) => {
          if (!restoreFocus.current) return;
          restoreFocus.current = false;
          event.preventDefault();
          triggerRef.current?.focus();
        }}
        data-date-picker
      >
        <button
          type="button"
          data-date-empty
          ref={emptyRef}
          onClick={() => pick(null)}
          className="flex w-full items-center gap-3 border-b border-[var(--border-default)] px-3 py-2 text-left text-sm hover:bg-[var(--surface-hover)]"
        >
          <span className="min-w-0 flex-1 text-[var(--text-secondary)]">{emptyLabel ?? t('datePicker.noDate')}</span>
          <Check className={cn('h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]', value && 'invisible')} />
        </button>
        <div className="p-2">
          <div className="mb-1 flex items-center justify-between">
            <button type="button" aria-label={t('datePicker.prevMonth')} className="rounded p-1 hover:bg-[var(--surface-hover)]" onClick={() => nav(-1)}>
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="text-sm font-medium" data-date-month aria-live="polite">
              {title}
            </span>
            <button type="button" aria-label={t('datePicker.nextMonth')} className="rounded p-1 hover:bg-[var(--surface-hover)]" onClick={() => nav(1)}>
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
          <div className="grid grid-cols-7 text-center text-xs text-[var(--text-tertiary)]">
            {weekdays.map((w, i) => (
              <span key={i} className="py-1">
                {w}
              </span>
            ))}
          </div>
          <div className="grid grid-cols-7 text-center text-sm">
            {days.map((d) => {
              const iso = toDateOnly(d);
              const isSel = iso === value?.slice(0, 10);
              const blocked = !inRange(iso);
              return (
                <button
                  key={iso}
                  type="button"
                  data-date={iso}
                  ref={(element) => {
                    if (element) buttons.current.set(iso, element);
                    else buttons.current.delete(iso);
                  }}
                  aria-label={dayLabel.format(d)}
                  aria-current={iso === today ? 'date' : undefined}
                  aria-pressed={isSel}
                  tabIndex={iso === firstDay ? 0 : -1}
                  disabled={blocked}
                  onFocus={() => setFocused(iso)}
                  onKeyDown={(event) => onDayKey(event, d)}
                  onClick={() => pick(iso)}
                  className={cn(
                    'h-8 rounded-md tabular-nums hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent',
                    d.getMonth() !== month && 'text-[var(--text-placeholder)]',
                    iso === today && !isSel && 'bg-[var(--surface-hover)] font-medium',
                    isSel && 'bg-[var(--accent-cta-bg)] text-[var(--accent-pure-cta-fg)] hover:bg-[var(--accent-cta-bg)]',
                  )}
                >
                  {d.getDate()}
                </button>
              );
            })}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** 按钮形态的日期框：显示本地化日期，没填显示「无日期」。 */
export function DateField({
  value,
  onChange,
  ariaLabel,
  min,
  max,
  disabled,
  className,
}: {
  value: string | null;
  onChange: (v: string | null) => void;
  ariaLabel: string;
  min?: string;
  max?: string;
  disabled?: boolean;
  className?: string;
}) {
  const { t, i18n } = useTranslation('teamIssues');
  const selected = parse(value);
  const text = selected
    ? new Intl.DateTimeFormat(i18n?.language, { year: 'numeric', month: '2-digit', day: '2-digit' }).format(selected)
    : t('datePicker.noDate');
  return (
    <DatePicker
      value={value}
      onChange={onChange}
      min={min}
      max={max}
      trigger={
        <button
          type="button"
          aria-label={ariaLabel}
          disabled={disabled}
          className={cn(
            'flex h-8 w-full min-w-0 items-center gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 text-left text-13 disabled:opacity-50',
            className,
          )}
        >
          <CalendarDays className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" />
          <span className={cn('min-w-0 flex-1 truncate tabular-nums', !selected && 'text-[var(--text-placeholder)]')}>{text}</span>
        </button>
      }
    />
  );
}

const HOUR_OPTIONS = Array.from({ length: 24 }, (_, i) => ({ value: pad(i), label: pad(i) }));
const MINUTE_OPTIONS = Array.from({ length: 60 }, (_, i) => ({ value: pad(i), label: pad(i) }));

/**
 * 日期 + 时分，值是 YYYY-MM-DDTHH:mm（没填为空串）。清掉日期整体清空；只填了时或分时，日期补今天，
 * 没选的时分补 09:00 / 00。
 */
export function DateTimeField({
  value,
  onChange,
  ariaLabel,
  className,
}: {
  value: string;
  onChange: (v: string) => void;
  /** 日期部分的 aria-label；时、分下拉用 datePicker.hour / datePicker.minute */
  ariaLabel: string;
  className?: string;
}) {
  const { t } = useTranslation('teamIssues');
  const day = value.slice(0, 10) || null;
  const hour = value.slice(11, 13);
  const minute = value.slice(14, 16);
  const emit = (p: { day?: string | null; hour?: string; minute?: string }) => {
    if ('day' in p && !p.day) return onChange('');
    const d = 'day' in p ? p.day : (day ?? toDateOnly(new Date()));
    onChange(`${d}T${p.hour ?? (hour || '09')}:${p.minute ?? (minute || '00')}`);
  };
  return (
    <div className={cn('flex min-w-0 items-center gap-1.5', className)}>
      <div className="min-w-0 flex-1">
        <DateField value={day} onChange={(d) => emit({ day: d })} ariaLabel={ariaLabel} />
      </div>
      <SelectField
        ariaLabel={t('datePicker.hour')}
        className="w-[72px]"
        value={hour}
        placeholder="--"
        onValueChange={(h) => emit({ hour: h })}
        options={HOUR_OPTIONS}
      />
      <span className="text-[var(--text-tertiary)]">:</span>
      <SelectField
        ariaLabel={t('datePicker.minute')}
        className="w-[72px]"
        value={minute}
        placeholder="--"
        onValueChange={(m) => emit({ minute: m })}
        options={MINUTE_OPTIONS}
      />
    </div>
  );
}
