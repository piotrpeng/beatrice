/**
 * 时间表编辑器（照 Multica schedule-editor）：小标题「时间 / 重复 / 时区」下面是满宽的 14px 控件——时间「定时 / 间隔」分段 +
 * 时间框（16px 等宽数字，比其他控件大一号）；重复（每天 / 工作日 / 每周几天 / 每月 / 每年 / 自定义 cron）下拉，每周是星期 chip、每月 / 每年再给日期、月份；
 * 时区下拉顶部是「当前选中」「常用」两组（中文城市名），下面才是全部 IANA 时区。
 * 底下「预览」卡：人话描述、12px 等宽 cron（✎ 直接改 cron）、控制面 cron 预览给的「接下来」3 次（照 Multica），两列「日期时间 | 距现在多久」。
 */
import { ChevronDown, Clock, Globe, Pencil } from 'lucide-react';
import { forwardRef, useEffect, useMemo, useRef, useState, type ComponentPropsWithoutRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Input } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { cn } from '@/lib/utils';

import { TeamTip } from '../components/TeamTip';
import { teamApi } from '../api';
import { OptionsPicker, type PickerOption } from '../issues/pickers';
import {
  COMMON_TIMEZONES,
  countdown,
  cronPreviewPath,
  describeSchedule,
  FIELD_LABEL,
  formatDateTime,
  fromCron,
  GROUP_TITLE,
  stepNumber,
  timezoneCity,
  timezoneOffset,
  toCron,
  type RepeatKind,
  type ScheduleParts,
} from './autopilotData';

export interface ScheduleValue {
  cron: string;
  timezone: string;
}

const REPEATS: RepeatKind[] = ['daily', 'weekdays', 'weekly', 'monthly', 'yearly', 'custom'];
/** 星期 chip 的顺序：周一在前 */
const WEEK = [1, 2, 3, 4, 5, 6, 0];
const TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const pad = (n: number) => String(n).padStart(2, '0');

function timezones(): string[] {
  try {
    return (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone') ?? [];
  } catch {
    return [];
  }
}

/**
 * 时区下拉的选项：「当前选中」「常用」两组置顶（中文城市名 + IANA 名 + 偏移），下面是全部 IANA 时区；
 * 全部时区里不再重复置顶的，搜城市名也只出一条。个人资料的时区也用它。
 */
export function useTimezoneOptions(current: string): PickerOption[] {
  const { t } = useTranslation('teamAutopilots');
  return useMemo(() => {
    const option = (z: string, group: string): PickerOption => {
      const city = timezoneCity(t, z);
      const plain = city === (z.split('/').pop()?.replace(/_/g, ' ') ?? z);
      return { value: z, group, label: plain ? z : `${city} ${z}`,
        trailing: <span className="shrink-0 text-xs text-[var(--text-tertiary)]">{timezoneOffset(z)}</span> };
    };
    const pinned = [current, ...COMMON_TIMEZONES.filter((z) => z !== current)];
    return [
      option(current, t('schedule.tzCurrent')),
      ...pinned.slice(1).map((z) => option(z, t('schedule.tzCommon'))),
      ...timezones().filter((z) => !pinned.includes(z)).map((z) => option(z, t('schedule.tzAll'))),
    ];
  }, [current, t]);
}

/** 弹窗右栏的底色（surface-hover-soft 叠在弹窗底上），吸顶标题用它盖住滚上去的内容 */
const ASIDE_BG = '[background:linear-gradient(var(--surface-hover-soft),var(--surface-hover-soft)),var(--confirm-bg)]';

/**
 * 一组的标题（执行者、触发器、时间表、预览）：13px 加粗。`sticky` 时在滚动的右栏里吸顶（只在本组可见时），
 * 滚上去的控件从标题底下过，不会被栏顶切掉一半还看不出是哪一组。
 */
export function GroupLabel({ children, hint, sticky = false }: { children: ReactNode; hint?: ReactNode; sticky?: boolean }) {
  return (
    <div data-sticky-label={sticky || undefined}
      className={cn('mb-2 flex items-baseline gap-2', sticky && cn('sticky top-0 z-[2] -mx-5 -mt-2 px-5 py-2', ASIDE_BG))}>
      <span className={GROUP_TITLE}>{children}</span>
      {hint && <span className="text-12 text-[var(--text-tertiary)]">{hint}</span>}
    </div>
  );
}

/** 组里的字段名（时间、重复、时区）：12px 灰字 */
export function FieldLabel({ children }: { children: ReactNode }) {
  return <div className={cn('mb-1.5', FIELD_LABEL)}>{children}</div>;
}

/** 满宽的下拉框外观（和 Input 同一套边框、底色），给 OptionsPicker 当触发器 */
export const FieldButton = forwardRef<HTMLButtonElement, ComponentPropsWithoutRef<'button'> & {
  icon?: ReactNode;
  label: ReactNode;
  trailing?: ReactNode;
  placeholder?: boolean;
}>(function FieldButton({ icon, label, trailing, placeholder = false, className, ...rest }, ref) {
  return (
    <button ref={ref} type="button" {...rest}
      className={cn('flex h-9 w-full min-w-0 items-center gap-2 rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 text-left text-14 text-[var(--text-primary)] transition-colors hover:border-[var(--text-tertiary-stone)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
        className)}>
      {icon && <span className="flex shrink-0 text-[var(--text-secondary)]">{icon}</span>}
      <span className={cn('min-w-0 flex-1 truncate', placeholder && 'text-[var(--text-placeholder)]')}>{label}</span>
      {trailing && <span className="shrink-0 text-12 text-[var(--text-tertiary)]">{trailing}</span>}
      <ChevronDown size={14} className="shrink-0 text-[var(--text-tertiary)]" />
    </button>
  );
});

/** 时、分各自步进，编辑键和系统快捷键按各自的规则处理。 */
function TimeField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const { t } = useTranslation('teamAutopilots');
  const hourRef = useRef<HTMLInputElement>(null);
  const minuteRef = useRef<HTMLInputElement>(null);
  const firstDigit = useRef<{ digit: string; until: number } | null>(null);
  const [, hours = '0', minutes = '00'] = TIME_RE.exec(value) ?? [];
  const segment = (hour: boolean) => {
    const current = hour ? Number(hours) : Number(minutes);
    const max = hour ? 23 : 59;
    const assign = (number: number) => onChange(hour ? `${pad(number)}:${minutes}` : `${pad(Number(hours))}:${pad(number)}`);
    return (
      <input
        ref={hour ? hourRef : minuteRef}
        type="text"
        inputMode="numeric"
        maxLength={2}
        aria-label={t(hour ? 'schedule.hour' : 'schedule.minute')}
        className="w-8 rounded-sm bg-transparent text-center text-[16px] font-medium tabular-nums outline-none focus-visible:bg-[var(--surface-hover)]"
        value={pad(current)}
        onFocus={(event) => event.currentTarget.select()}
        onBlur={() => { firstDigit.current = null; }}
        onChange={(event) => {
          const input = event.target.value;
          if (/^\d{0,2}$/.test(input)) assign(Math.min(max, Number(input)));
        }}
        onPaste={(event) => {
          const match = TIME_RE.exec(event.clipboardData.getData('text').trim());
          if (!match) return;
          event.preventDefault();
          firstDigit.current = null;
          onChange(`${pad(Number(match[1]))}:${match[2]}`);
        }}
        onKeyDown={(event) => {
          if (event.ctrlKey || event.altKey || event.metaKey) return;
          const { key } = event;
          if (key === 'ArrowUp' || key === 'ArrowDown') {
            event.preventDefault();
            firstDigit.current = null;
            assign((current + (key === 'ArrowUp' ? 1 : max)) % (max + 1));
          } else if ((hour && key === 'ArrowRight') || (!hour && key === 'ArrowLeft')) {
            event.preventDefault();
            (hour ? minuteRef : hourRef).current?.focus();
          } else if (/^\d$/.test(key)) {
            event.preventDefault();
            const first = firstDigit.current;
            if (first && first.until > Date.now()) {
              assign(Math.min(max, Number(first.digit + key)));
              firstDigit.current = null;
              if (hour) minuteRef.current?.focus();
            } else {
              assign(Number(key));
              firstDigit.current = { digit: key, until: Date.now() + 2_000 };
            }
          } else if (key === 'Backspace' || key === 'Delete') {
            event.preventDefault();
            firstDigit.current = null;
            assign(0);
          }
        }}
      />
    );
  };
  return (
    <div role="group" aria-label={t('schedule.time')} onClick={(event) => {
      if (event.target === event.currentTarget) hourRef.current?.focus();
    }} className="flex h-9 w-full items-center rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 text-[var(--text-primary)] focus-within:ring-2 focus-within:ring-[var(--focus-ring-soft)]">
      <Clock size={14} className="pointer-events-none mr-1.5 text-[var(--text-tertiary)]" />
      {segment(true)}
      <span className="pointer-events-none select-none text-[var(--text-secondary)]" aria-hidden="true">:</span>
      {segment(false)}
    </div>
  );
}

/** 小数字框（间隔、第几分、窗口起止小时）：↑ ↓ 加减并在边界绕回，超范围的数失焦时夹回边界（不再悄悄退回旧值） */
function NumberField({ value, min, max, label, onChange }: {
  value: number; min: number; max: number; label: string; onChange: (n: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const commit = (n: number) => {
    setDraft(String(n));
    if (n !== value) onChange(n);
  };
  return (
    <Input size="md" className="w-16 shrink-0" inputClassName="text-14 tabular-nums" inputMode="numeric" aria-label={label} value={draft}
      onChange={(v) => {
        setDraft(v);
        const n = parseInt(v, 10);
        if (!Number.isNaN(n) && n >= min && n <= max) onChange(n);
      }}
      onKeyDown={(e) => {
        if (e.ctrlKey || e.metaKey || e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
        e.preventDefault();
        commit(stepNumber(parseInt(draft, 10), value, min, max, e.key === 'ArrowUp' ? 1 : -1));
      }}
      onBlur={() => {
        const n = parseInt(draft, 10);
        if (Number.isNaN(n)) setDraft(String(value));
        else commit(Math.min(max, Math.max(min, n)));
      }} />
  );
}

function Pick<T extends string | number>({ label, value, options, onChange, text, className }: {
  label: string;
  value: T;
  options: T[];
  onChange: (v: T) => void;
  text: (v: T) => string;
  className?: string;
}) {
  return (
    <OptionsPicker ariaLabel={label} searchable={false} width="w-44"
      options={options.map((o) => ({ value: String(o), label: text(o) }))}
      selected={[String(value)]}
      onSelect={(v) => onChange((typeof value === 'number' ? Number(v) : v) as T)}
      trigger={<FieldButton className={className} label={text(value)} />} />
  );
}

export function ScheduleEditor({ spaceId, value, onChange }: {
  spaceId: string;
  value: ScheduleValue;
  onChange: (next: ScheduleValue) => void;
}) {
  const { t, i18n } = useTranslation('teamAutopilots');
  const [parts, setParts] = useState<ScheduleParts>(() => fromCron(value.cron));
  const [editCron, setEditCron] = useState(false);
  const [preview, setPreview] = useState<{ runs: string[]; error: string }>({ runs: [], error: '' });
  const zoneOptions = useTimezoneOptions(value.timezone);

  const update = (patch: Partial<ScheduleParts>) => {
    const next = { ...parts, ...patch };
    setParts(next);
    if (next.repeat !== 'custom') onChange({ ...value, cron: toCron(next) });
  };
  const setCron = (cron: string) => {
    // 已在自定义里就留在自定义：输入中间值恰好能解析成预设时，输入框不能被卸载
    setParts(parts.repeat === 'custom' ? { ...fromCron(cron), repeat: 'custom' } : fromCron(cron));
    onChange({ ...value, cron });
  };

  useEffect(() => {
    if (!value.cron.trim()) {
      setPreview({ runs: [], error: '' });
      return undefined;
    }
    let alive = true;
    const timer = setTimeout(() => {
      teamApi
        .post<{ next_runs: string[] }>(cronPreviewPath(spaceId), { cron_expression: value.cron, timezone: value.timezone, count: 3 })
        .then((r) => alive && setPreview({ runs: r.next_runs ?? [], error: '' }))
        .catch(() => alive && setPreview({ runs: [], error: t('schedule.invalid') }));
    }, 300);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [spaceId, value.cron, value.timezone, t]);

  const custom = parts.repeat === 'custom';
  const human = describeSchedule(t, value.cron);
  const showCronInput = custom || editCron;
  const dated = parts.repeat === 'monthly' || parts.repeat === 'yearly';
  return (
    <div className="flex flex-col gap-4">
      {!custom && (
        <div>
          <FieldLabel>{t('schedule.time')}</FieldLabel>
          <SegmentedControl aria-label={t('schedule.timeKind')} value={parts.timeKind} fullWidth
            onValueChange={(timeKind) => update({ timeKind })}
            options={[{ value: 'at', label: t('schedule.at') }, { value: 'every', label: t('schedule.every') }]} />
          <div className="mt-2 flex items-center gap-2 text-14">
            {parts.timeKind === 'at' ? (
              <TimeField value={parts.time} onChange={(time) => update({ time })} />
            ) : (
              <>
                <span className="shrink-0">{t('schedule.everyPrefix')}</span>
                <NumberField label={t('schedule.interval')} value={parts.interval} min={1}
                  max={parts.unit === 'hours' ? 23 : 59} onChange={(interval) => update({ interval })} />
                <Pick label={t('schedule.unit')} value={parts.unit} options={['hours', 'minutes'] as ('hours' | 'minutes')[]}
                  className="w-24 shrink-0" text={(u) => t(`schedule.units.${u}`)}
                  onChange={(unit) => update({ unit, interval: Math.min(parts.interval, unit === 'hours' ? 23 : 59) })} />
                {parts.unit === 'hours' && (
                  <>
                    <span className="shrink-0">{t('schedule.atMinute')}</span>
                    <NumberField label={t('schedule.minute')} value={parts.minute} min={0} max={59}
                      onChange={(minute) => update({ minute })} />
                    <span className="shrink-0">{t('schedule.minuteSuffix')}</span>
                  </>
                )}
              </>
            )}
          </div>
          {parts.timeKind === 'every' && (
            // 时间窗口（Multica 的「每 2 小时，9:00–18:00」）：全天就是 0 到 23，不另设开关
            <div role="group" aria-label={t('schedule.window')} className="mt-2 flex items-center gap-2 text-14">
              <span className="shrink-0">{t('schedule.windowPrefix')}</span>
              <NumberField label={t('schedule.windowFrom')} value={parts.winFrom} min={0} max={23}
                onChange={(winFrom) => update({ winFrom, winTo: Math.max(parts.winTo, winFrom) })} />
              <span className="shrink-0">{t('schedule.windowMid')}</span>
              <NumberField label={t('schedule.windowTo')} value={parts.winTo} min={parts.winFrom} max={23}
                onChange={(winTo) => update({ winTo })} />
              {t('schedule.windowSuffix') && <span className="shrink-0">{t('schedule.windowSuffix')}</span>}
            </div>
          )}
        </div>
      )}
      <div>
        <FieldLabel>{t('schedule.repeat')}</FieldLabel>
        <Pick label={t('schedule.repeat')} value={parts.repeat} options={REPEATS} text={(m) => t(`schedule.modes.${m}`)}
          onChange={(repeat) => (repeat === 'custom' ? setParts({ ...parts, repeat }) : update({ repeat }))} />
        {dated && (
          <div className="mt-2 flex gap-2">
            {parts.repeat === 'yearly' && (
              <Pick label={t('schedule.month')} value={parts.month} options={Array.from({ length: 12 }, (_, i) => i + 1)}
                className="flex-1" text={(m) => t('schedule.monthOption', { month: m })} onChange={(month) => update({ month })} />
            )}
            <Pick label={t('schedule.monthDay')} value={parts.monthDay} options={Array.from({ length: 31 }, (_, i) => i + 1)}
              className="flex-1" text={(d) => t('schedule.monthDayOption', { day: d })} onChange={(monthDay) => update({ monthDay })} />
          </div>
        )}
        {parts.repeat === 'weekly' && (
          <div role="group" aria-label={t('schedule.weekday')} className="mt-2 flex gap-1">
            {WEEK.map((d) => {
              const on = parts.weekdays.includes(d);
              return (
                <button key={d} type="button" aria-pressed={on} aria-label={t(`schedule.days.${d}`)}
                  className={cn('h-9 flex-1 rounded-full border text-13 transition-colors',
                    on ? 'border-[var(--confirm-btn-secondary-border)] bg-[var(--chat-input-chip-bg)] font-medium text-[var(--msg-assistant-text)]'
                      : 'border-[var(--cmd-palette-border)] text-[var(--cmd-palette-item-meta)] hover:text-[var(--msg-assistant-text)]')}
                  onClick={() => {
                    const next = on ? parts.weekdays.filter((x) => x !== d) : [...parts.weekdays, d];
                    if (next.length) update({ weekdays: next });
                  }}>
                  {t(`schedule.daysShort.${d}`)}
                </button>
              );
            })}
          </div>
        )}
      </div>
      <div>
        <FieldLabel>{t('schedule.timezone')}</FieldLabel>
        <OptionsPicker ariaLabel={t('schedule.timezone')} width="w-80" options={zoneOptions} selected={[value.timezone]}
          onSelect={(timezone) => onChange({ ...value, timezone })}
          trigger={<FieldButton icon={<Globe size={14} />} label={timezoneCity(t, value.timezone)} trailing={timezoneOffset(value.timezone)} />} />
      </div>
      <div>
        <GroupLabel>{t('schedule.preview')}</GroupLabel>
        <div className="flex flex-col gap-2 rounded-xl bg-[var(--surface-hover-soft)] p-3 text-14">
          {human && (
            <div className="flex items-center gap-1.5 font-medium">
              <Clock size={14} className="shrink-0 text-[var(--text-secondary)]" />
              {human}
            </div>
          )}
          {showCronInput ? (
            <div className="flex flex-col gap-1">
              <Input size="sm" mono value={value.cron} aria-label={t('schedule.cron')} placeholder="0 9 * * 1-5"
                autoFocus={editCron} onChange={setCron} onBlur={() => setEditCron(false)} />
              <span className="text-11 text-muted-foreground">{t('schedule.cronHint')}</span>
            </div>
          ) : (
            <TeamTip text={t('schedule.editCron')}>
              <button type="button" className="group flex w-fit items-center gap-1.5 font-mono text-12 tracking-normal text-muted-foreground hover:text-[var(--text-primary)]"
                aria-label={t('schedule.editCron')} onClick={() => setEditCron(true)}>
                {value.cron}
                <Pencil size={11} className="opacity-60 group-hover:opacity-100" />
              </button>
            </TeamTip>
          )}
          <div aria-label={t('schedule.next')} className="text-13">
            <div className={cn('mb-1', FIELD_LABEL)}>{t('schedule.next')}</div>
            {preview.error ? (
              <p className="text-[var(--error-fg)]" role="alert">{preview.error}</p>
            ) : (
              <ul className={cn('flex flex-col gap-1 text-14', !preview.runs.length && 'text-muted-foreground')}>
                {preview.runs.length
                  ? preview.runs.map((r) => (
                    <li key={r} className="grid grid-cols-[minmax(0,1fr)_auto] gap-3">
                      <span className="truncate tabular-nums">{formatDateTime(r, i18n.language)}</span>
                      <span className="text-[var(--text-secondary)]">{countdown(t, r)}</span>
                    </li>
                  ))
                  : <li>{t('schedule.noPreview')}</li>}
              </ul>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
