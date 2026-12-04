/**
 * 任务筛选的补充（照 Multica issues-header / filter-chips-bar）：「筛选」浮层里一维一行的入口、自定义属性筛选、日期筛选、
 * 运行状态胶囊（「1 工作中 · 1 失败」），以及把生效的筛选逐维显示成 chip、可单独清除的筛选条。
 * 文本 / 链接 / 数字 / 日期属性照 Multica：选运算符（是、包含、> ≥ < ≤、早于 / 晚于）填一个值，回车或离开输入框生效，「无值」另算一个候选。
 */
import { AlertTriangle, Bot, Check, ChevronRight, X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { AvatarStack } from '@/components/avatar/AvatarStack';
import { DropdownMenuCheckboxItem } from '@/components/ui/dropdown-menu';
import { DateField } from '@/components/ui/date-picker';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { formatSessionDuration } from '@/lib/sessionDurationFormat';
import { cn } from '@/lib/utils';

import { STATE } from '../stateColors';
import { InteractiveSubmenu } from '../components/InteractiveSubmenu';
import { TeamTip } from '../components/TeamTip';
import { useIssueCatalog } from '../issues/catalog';
import type { ExecutionActor } from '../issues/executionActors';
import { ActorFace } from '../avatar/ActorAvatar';
import { matches, useStatusLabel } from '../issues/pickers';
import type { PropertyType, TeamIssue, TeamProperty, TeamRun } from '../issues/types';
import type { PropertyFilterOp, PropertyFilterValue } from '../issues/useIssues';
import { catalogProject, runErrorDetail } from '../projects/model';
import { localDate } from '../wakeups/model';
import { propertyText } from './display';
import {
  activeDimensions,
  clearDimension,
  toggleIn,
  type DateFilter,
  type FilterDimension,
  type ViewFilters,
} from './viewConfig';
import { LIST_ROW_BASE, LIST_ROW_TITLE, listRowState } from '../components/listRow';

export const NO_VALUE = '__none__';

/** 每种标量属性能选的运算符（照 Multica PROPERTY_FILTER_OPS_BY_TYPE）；「是」是等值，总在最前 */
const OPS_BY_TYPE: Partial<Record<PropertyType, PropertyFilterOp[]>> = {
  text: ['contains'],
  url: ['contains'],
  number: ['gt', 'gte', 'lt', 'lte'],
  date: ['before', 'after'],
};
const OP_SYMBOLS: Partial<Record<PropertyFilterOp, string>> = { gt: '>', gte: '≥', lt: '<', lte: '≤' };

/** 一个运算符候选在 chip 上怎么显示 */
function useOperatorText(): (v: { op: PropertyFilterOp; value: string }) => string {
  const { t } = useTranslation('teamIssueViews');
  return (v) =>
    OP_SYMBOLS[v.op] ? `${OP_SYMBOLS[v.op]} ${v.value}` : t(`filter.chip.${v.op}`, { value: v.value });
}

function chipClass(on: boolean) {
  return cn(
    'inline-flex h-7 items-center gap-1 rounded-md border px-2 text-xs',
    on
      ? 'border-[var(--border-default)] bg-[var(--surface-chip)]'
      : 'border-dashed border-[var(--border-default)] text-[var(--text-secondary)]',
  );
}

/**
 * 「筛选」浮层里一个维度的入口（照 Multica 筛选菜单的一行）：名字、生效了几项、›，点开是这个维度的选项；
 * 具体值在下面的筛选条里看、清。外层按钮的可访问名就是维度名（不带数字）。
 */
export function FilterButton({ label, count = 0 }: { label: string; count?: number }) {
  return (
    <span className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-sm hover:bg-[var(--surface-hover)]">
      <span className={cn('min-w-0 flex-1 truncate text-left', count > 0 && 'font-medium')}>{label}</span>
      {count > 0 && (
        <span className="rounded-full bg-[var(--surface-chip)] px-1.5 text-xs tabular-nums" aria-hidden>
          {count}
        </span>
      )}
      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" aria-hidden />
    </span>
  );
}

function Row({ on, onClick, icon, children }: { on: boolean; onClick: () => void; icon?: ReactNode; children: ReactNode }) {
  return (
    <button
      type="button"
      role="menuitemcheckbox"
      aria-checked={on}
      className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-sm hover:bg-[var(--surface-hover)]"
      onClick={onClick}
    >
      {icon}
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {on && <Check className="h-3.5 w-3.5 shrink-0" />}
    </button>
  );
}

/** 一个属性能选的值（文本类另有输入框）。 */
function propertyChoices(
  p: TeamProperty,
  members: { user_id: string; display_name: string; username: string }[],
): { value: string; label: string; icon?: ReactNode }[] {
  if (p.type === 'select' || p.type === 'multi_select')
    return (p.config.options ?? []).map((o) => ({ value: o.id, label: o.name }));
  if (p.type === 'checkbox')
    return [
      { value: 'true', label: '✓' },
      { value: 'false', label: '✗' },
    ];
  if (p.type === 'actor' || p.type === 'multi_actor')
    return members.map((m) => ({
      value: `member:${m.user_id}`,
      label: m.display_name || m.username,
      icon: <ActorFace name={m.display_name || m.username} type="member" id={m.user_id} />,
    }));
  return [];
}

/** 标量属性：运算符 + 一个值（照 Multica issues-header 的 scalar 分支）。提交时只换掉值那一项，「无值」保留。 */
function ScalarFilter({
  property,
  selected,
  onSet,
}: {
  property: TeamProperty;
  selected: PropertyFilterValue[];
  onSet: (v: PropertyFilterValue[]) => void;
}) {
  const { t } = useTranslation('teamIssueViews');
  const committed = selected.find((v) => v !== NO_VALUE);
  const [op, setOp] = useState<PropertyFilterOp | 'is'>(
    typeof committed === 'object' ? committed.op : 'is',
  );
  const [draft, setDraft] = useState(
    committed === undefined ? '' : typeof committed === 'string' ? committed : committed.value,
  );
  const hasNone = selected.includes(NO_VALUE);
  const commit = (raw: string, o: PropertyFilterOp | 'is' = op) => {
    const v = raw.trim();
    if (v === NO_VALUE) return;
    const member: PropertyFilterValue[] = v ? [o === 'is' ? v : { op: o, value: v }] : [];
    onSet([...member, ...(hasNone ? [NO_VALUE] : [])]);
  };
  const ops: (PropertyFilterOp | 'is')[] = ['is', ...(OPS_BY_TYPE[property.type] ?? [])];
  return (
    <>
      <div role="radiogroup" aria-label={t('filter.operator')} className="flex flex-wrap gap-1 px-2 pt-0.5">
        {ops.map((o) => (
          <button
            key={o}
            type="button"
            role="radio"
            aria-checked={op === o}
            className={cn(
              'h-6 rounded-md px-1.5 text-xs',
              op === o ? 'bg-[var(--surface-chip)] font-medium' : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
            )}
            onClick={() => {
              setOp(o);
              commit(draft, o);
            }}
          >
            {o === 'is' ? (property.type === 'number' ? '=' : t('filter.op.is')) : (OP_SYMBOLS[o] ?? t(`filter.op.${o}`))}
          </button>
        ))}
      </div>
      <input
        aria-label={t('filter.propertyValue', { name: property.name })}
        placeholder={t('filter.propertyValuePlaceholder')}
        type={property.type === 'number' ? 'number' : property.type === 'date' ? 'date' : 'text'}
        className="mx-2 my-0.5 h-7 w-[calc(100%-16px)] rounded-md border border-[var(--border-default)] bg-transparent px-2 text-sm outline-none"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={(e) => {
          // 点「无值」会先让输入框失焦：交给那一行自己处理，免得这里先提交把勾选状态改掉
          if (!(e.relatedTarget instanceof HTMLElement && e.relatedTarget.closest('[role="menuitemcheckbox"]')))
            commit(draft);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) commit(draft);
        }}
      />
    </>
  );
}

export function PropertyFilterMenu({
  value,
  onChange,
}: {
  value: ViewFilters['property'];
  onChange: (v: Record<string, PropertyFilterValue[]>) => void;
}) {
  const { t } = useTranslation('teamIssueViews');
  const catalog = useIssueCatalog();
  const current = value ?? {};
  const count = Object.values(current).filter((v) => v.length).length;
  // 人员类属性的值是一串人：多于 8 个就像其它选人列表一样能搜（含拼音）
  const [peopleQuery, setPeopleQuery] = useState<Record<string, string>>({});
  const tPicker = useTranslation('teamIssues').t;
  if (catalog.properties.length === 0) return null;
  const toggle = (pid: string, v: string) =>
    onChange({ ...current, [pid]: toggleIn(current[pid], v) });
  return (
    <InteractiveSubmenu
      label={t('filter.property')}
      trigger={<button type="button" className="w-full"><FilterButton label={t('filter.property')} count={count} /></button>}
      className="max-h-96 w-72 overflow-auto p-1"
    >
      {catalog.properties.map((p) => {
        const sel = current[p.id] ?? [];
        const all = propertyChoices(p, catalog.members);
        const searchable = (p.type === 'actor' || p.type === 'multi_actor') && all.length > 8;
        const q = (peopleQuery[p.id] ?? '').trim().toLowerCase();
        const choices = searchable && q ? all.filter((c) => matches(c.label, q)) : all;
        return (
          <div key={p.id} className="pb-1">
            <div className="px-2 pb-0.5 pt-1.5 text-xs text-[var(--text-tertiary)]">{p.name}</div>
            {searchable && (
              <input
                aria-label={`${p.name} · ${tPicker('picker.search')}`}
                placeholder={tPicker('picker.search')}
                value={peopleQuery[p.id] ?? ''}
                className="mx-1 mb-1 w-[calc(100%-0.5rem)] rounded-md border border-[var(--border-default)] bg-transparent px-2 py-1 text-sm outline-none"
                onChange={(e) => setPeopleQuery({ ...peopleQuery, [p.id]: e.target.value })}
              />
            )}
            {choices.map((c) => (
              <Row key={c.value} on={sel.includes(c.value)} icon={c.icon} onClick={() => toggle(p.id, c.value)}>
                {c.label}
              </Row>
            ))}
            {all.length === 0 && (
              <ScalarFilter
                property={p}
                selected={sel}
                onSet={(v) => onChange({ ...current, [p.id]: v })}
              />
            )}
            <Row on={sel.includes(NO_VALUE)} onClick={() => toggle(p.id, NO_VALUE)}>
              <span className="text-[var(--text-tertiary)]">{t('filter.noValue')}</span>
            </Row>
          </div>
        );
      })}
    </InteractiveSubmenu>
  );
}

export function DateFilterMenu({
  value,
  onChange,
}: {
  value: DateFilter | null | undefined;
  onChange: (v: DateFilter | null) => void;
}) {
  const { t } = useTranslation('teamIssueViews');
  const on = !!(value?.from || value?.to);
  const cur: DateFilter = value ?? { field: 'created' };
  // 预设：今天 / 最近 N 天（含今天），按本地日期，点一下就生效，菜单不关（照 Multica applyPreset）
  const preset = (days: number) => {
    const from = new Date();
    from.setDate(from.getDate() - (days - 1));
    onChange({ ...cur, from: localDate(from), to: localDate(new Date()) });
  };
  return (
    <InteractiveSubmenu
      label={t('filter.date')}
      trigger={<button type="button" className="w-full"><FilterButton label={t('filter.date')} count={on ? 1 : 0} /></button>}
      className="flex w-64 flex-col gap-2 p-3"
    >
      <div role="radiogroup" className="flex gap-1">
        {(['created', 'updated'] as const).map((f) => (
          <button
            key={f}
            type="button"
            role="radio"
            aria-checked={cur.field === f}
            className={cn(
              'h-7 flex-1 rounded-md text-xs',
              cur.field === f
                ? 'bg-[var(--surface-chip)] font-medium'
                : 'hover:bg-[var(--surface-hover)]',
            )}
            onClick={() => onChange({ ...cur, field: f })}
          >
            {t(`filter.dateField.${f}`)}
          </button>
        ))}
      </div>
      <div className="flex flex-col">
        {([['today', 1], ['last3Days', 3], ['last7Days', 7]] as const).map(([key, days]) => (
          <button
            key={key}
            type="button"
            className="rounded-md px-2 py-1.5 text-left text-sm hover:bg-[var(--surface-hover)]"
            onClick={() => preset(days)}
          >
            {t(`filter.${key}`)}
          </button>
        ))}
      </div>
      {(['from', 'to'] as const).map((k) => (
        <div key={k} className="flex items-center gap-2 text-xs">
          <span className="w-8 text-[var(--text-tertiary)]">{t(`filter.${k}`)}</span>
          <DateField
            ariaLabel={t(`filter.${k}`)}
            className="h-7 flex-1 text-xs"
            value={cur[k] ?? null}
            onChange={(v) => onChange({ ...cur, [k]: v ?? undefined })}
          />
        </div>
      ))}
      {on && (
        <button
          type="button"
          className="self-end text-xs text-[var(--text-secondary)] hover:underline"
          onClick={() => onChange(null)}
        >
          {t('filter.clear')}
        </button>
      )}
    </InteractiveSubmenu>
  );
}

/**
 * 「有数字员工在工作」快捷筛选（照 Multica workspace-agent-working-chip）：有员工正在跑时是浅橙底胶囊 +
 * 叠放头像 +「N 个数字员工在工作」，和卡片上的「工作中」同一种颜色；没人时置灰写「数字员工工作中 0」，仍可点来筛。
 * 任务页工具栏只在「在工作」筛选开着、人却都跑完了时用它，免得筛出空列表后找不到关掉的入口（见 RunsChip）。
 */
/** 「我订阅的」一维一个开关（照 Multica 关系筛选的 subscribed）：只看我订阅了的任务，结果在服务端按订阅表算 */
export function SubscribedFilterMenu({ value, onChange }: { value: boolean; onChange: (v: boolean) => void }) {
  const { t } = useTranslation('teamIssueViews');
  return (
    <DropdownMenuCheckboxItem
      className="h-8"
      indicatorSide="right"
      checked={value}
      onCheckedChange={onChange}
      onSelect={(event) => event.preventDefault()}
    >
      {t('filter.subscribed')}
    </DropdownMenuCheckboxItem>
  );
}

/** 「含已归档」开关：已归档的任务默认不列出，打开后一起列出（ADR-0026 第 9 条） */
export function ArchivedFilterMenu({ value, onChange }: { value: boolean; onChange: (v: boolean) => void }) {
  const { t } = useTranslation('teamIssueViews');
  return (
    <DropdownMenuCheckboxItem
      className="h-8"
      indicatorSide="right"
      checked={value}
      onCheckedChange={onChange}
      onSelect={(event) => event.preventDefault()}
    >
      {t('filter.archived')}
    </DropdownMenuCheckboxItem>
  );
}

export function WorkingToggle({
  on,
  onChange,
  employees = [],
}: {
  on: boolean;
  onChange: (v: boolean) => void;
  employees?: { id: string; name: string }[];
}) {
  const { t } = useTranslation('teamIssueViews');
  const busy = employees.length > 0;
  const text = busy ? t('filter.workingCount', { count: employees.length }) : t('filter.workingIdle');
  return (
    <TeamTip text={busy ? employees.map((e) => e.name).join('、') : t('filter.workingHint')}>
      <button
        type="button"
        aria-pressed={on}
        aria-label={`${text}，${t('filter.workingHint')}`}
        onClick={() => onChange(!on)}
      >
        {/* 有人在跑：Solo「运行中」的橙色；没人时置灰，仍可点来筛 */}
        <span
          className={cn(
            chipClass(on),
            busy &&
              !on &&
              cn('border-transparent font-medium', STATE.orange.tint),
            !busy && !on && 'border-transparent text-[var(--text-tertiary)]',
          )}
        >
          {busy ? (
            <>
              <span className="flex" aria-hidden>
                <AvatarStack size="xs">
                  {employees.slice(0, 3).map((e) => (
                    <ActorFace key={e.id} name={e.name} type="employee" id={e.id} />
                  ))}
                </AvatarStack>
              </span>
            </>
          ) : (
            <Bot className="h-3 w-3" />
          )}
          {text}
        </span>
      </button>
    </TeamTip>
  );
}

/** 运行状态弹层「工作中」的一行：哪条任务、谁在跑、最早那次运行什么时候开始的（算已运行多久） */
export interface WorkingRow {
  issue: TeamIssue;
  actors: ExecutionActor[];
  startedAt: string | null;
}

/** 运行状态弹层「运行失败」的一行：哪条任务、最近一次失败的运行 */
export interface FailedRow {
  issue: TeamIssue;
  run: TeamRun;
}

/**
 * 运行状态胶囊（照 Multica workspace-agent-working-chip，并把「运行失败」并进来）：「头像 1 工作中 · ⚠ 1 失败」一个胶囊，
 * 头像叠最多 3 个、再多写「+N」。两个数都只算当前列表里的任务（照 Multica：跟着页签和筛选走），筛选过时胶囊上注明「当前筛选」。
 * 有人在工作时点开是两段列表：「工作中」每行小队或员工 + 任务 + 已运行多久，「运行失败」每行任务 + 失败原因 + 执行记录，
 * 点行进任务详情；每段右边「只看这些」切换只看这一类。只有失败一类时点胶囊直接切换「只看运行失败」。
 * 都没有时整个胶囊不显示；只有「在工作」筛选还开着时退回置灰的「数字员工工作中 0」，点了关掉筛选。
 */
export function RunsChip({
  workingRows,
  failedRows,
  filtered = false,
  working,
  onWorking,
  failed,
  onFailed,
  onOpenIssue,
  onOpenRun,
  compact = false,
}: {
  workingRows: WorkingRow[];
  failedRows: FailedRow[];
  /** 列表经过页签 / 筛选 / 搜索收窄了：胶囊和弹层注明「当前筛选」 */
  filtered?: boolean;
  working: boolean;
  onWorking?: (v: boolean) => void;
  failed: boolean;
  onFailed: (v: boolean) => void;
  onOpenIssue: (issue: TeamIssue) => void;
  onOpenRun: (run: TeamRun) => void;
  /** 工具栏放不下时不放头像和注明，计数照留 */
  compact?: boolean;
}) {
  const { t } = useTranslation('teamIssueViews');
  const tc = useTranslation().t;
  const tr = useTranslation('teamRuns').t;
  const tp = useTranslation('teamProjects').t;
  const actors = [...new Map(workingRows.flatMap((row) => row.actors).map((actor) => [`${actor.type}:${actor.id}`, actor])).values()];
  const failedCount = failedRows.length;
  if (!actors.length && !failedCount) return working && onWorking ? <WorkingToggle on onChange={onWorking} /> : null;
  const parts = [
    actors.length > 0 && t('filter.runsWorking', { count: actors.length }),
    failedCount > 0 && t('filter.runsFailed', { count: failedCount }),
  ].filter(Boolean);
  const note = filtered ? t('filter.runsScopeNote') : '';
  const on = working || failed;
  const onlyFailed = !actors.length;
  const chip = (
    <TeamTip text={actors.length ? actors.map((e) => e.name).join('、') : t('filter.failedHint')}>
      <button
        type="button"
        aria-pressed={onlyFailed ? failed : undefined}
        onClick={onlyFailed ? () => onFailed(!failed) : undefined}
        aria-label={[...parts, note].filter(Boolean).join(' · ')}
        className={cn(chipClass(on), !on && 'border-transparent bg-[var(--surface-chip)]', 'font-medium')}
      >
        {actors.length > 0 && (
          <span className={cn('inline-flex items-center gap-1', STATE.orange.text)}>
            {!compact && (
              <span className="flex items-center" aria-hidden data-testid="runs-avatars">
                <AvatarStack size="xs" more={actors.length - 3}>
                  {actors.slice(0, 3).map((e) => (
                    <ActorFace key={`${e.type}:${e.id}`} name={e.name} type={e.type} id={e.id} />
                  ))}
                </AvatarStack>
              </span>
            )}
            {parts[0]}
          </span>
        )}
        {actors.length > 0 && failedCount > 0 && <span className="text-[var(--text-tertiary)]">·</span>}
        {failedCount > 0 && (
          <span className={cn('inline-flex items-center gap-1', STATE.red.text)}>
            <AlertTriangle className="h-3 w-3" aria-hidden />
            {parts[parts.length - 1]}
          </span>
        )}
        {note && !compact && <span className="font-normal text-[var(--text-tertiary)]">· {note}</span>}
      </button>
    </TeamTip>
  );
  if (onlyFailed) return chip;

  const section = (label: string, count: number, pressed: boolean, toggle: (() => void) | undefined, rows: ReactNode) => (
    <section aria-label={label} className="py-1">
      <header className="flex h-7 items-center gap-2 px-2 text-xs font-medium text-[var(--text-secondary)]">
        {label}
        <span className="tabular-nums text-[var(--text-tertiary)]">{count}</span>
        <span className="flex-1" />
        {toggle && (
          <button
            type="button"
            aria-pressed={pressed}
            className={cn(
              'h-6 rounded-md px-1.5 font-normal hover:bg-[var(--surface-hover)]',
              pressed ? 'bg-[var(--surface-chip)] text-[var(--text-primary)]' : 'text-[var(--text-secondary)]',
            )}
            onClick={toggle}
          >
            {pressed && <Check className="mr-0.5 inline h-3 w-3" aria-hidden />}
            {t('filter.runsOnly')}
          </button>
        )}
      </header>
      {rows}
    </section>
  );
  const ROW = cn(LIST_ROW_BASE, listRowState(false), 'py-1.5 text-left', LIST_ROW_TITLE);
  const elapsed = (at: string | null) => {
    const start = Date.parse(at ?? '');
    return Number.isNaN(start) ? '' : formatSessionDuration(Math.max(0, Date.now() - start), tc);
  };
  return (
    <Popover>
      <PopoverTrigger asChild>{chip}</PopoverTrigger>
      <PopoverContent align="start" className="z-[10001] max-h-[70vh] w-96 overflow-y-auto p-1" aria-label={t('filter.runsTitle')}>
        {note && <p className="px-2 pt-1 text-xs text-[var(--text-tertiary)]">{t('filter.runsScopeFiltered')}</p>}
        {section(
          t('filter.runsWorkingSection'),
          actors.length,
          working,
          onWorking ? () => onWorking(!working) : undefined,
          workingRows.map((row) => {
            const time = elapsed(row.startedAt);
            return (
              <button key={row.issue.id} type="button" className={ROW} data-run-row="working" onClick={() => onOpenIssue(row.issue)}>
                <span className="flex shrink-0" aria-hidden>
                  <AvatarStack size="sm">
                    {row.actors.slice(0, 2).map((e) => (
                      <ActorFace key={`${e.type}:${e.id}`} name={e.name} type={e.type} id={e.id} size="sm" />
                    ))}
                  </AvatarStack>
                </span>
                <span className="max-w-[8em] shrink-0 truncate text-xs font-medium">{row.actors.map((e) => e.name).join('、')}</span>
                <span className="shrink-0 text-xs tabular-nums text-[var(--text-tertiary)]">{row.issue.identifier}</span>
                <span className="min-w-0 flex-1 truncate" title={row.issue.title}>
                  {row.issue.title}
                </span>
                {time && (
                  <span className="shrink-0 text-xs tabular-nums text-[var(--text-tertiary)]" title={t('filter.runsElapsed', { time })}>
                    {time}
                  </span>
                )}
              </button>
            );
          }),
        )}
        {failedCount > 0 && (
          <>
            <div className="mx-2 border-t border-[var(--border-default)]" />
            {section(
              t('filter.runsFailedSection'),
              failedCount,
              failed,
              () => onFailed(!failed),
              failedRows.map(({ issue, run }) => {
                const code = run.failure_reason ?? 'agent_error.unknown';
                const detail = runErrorDetail(run.error, tp);
                const reason = `${tr(`failure.${code}`, { defaultValue: code })}${detail ? `：${detail}` : ''}`;
                return (
                  <div key={issue.id} className="flex items-center gap-1 rounded-md pr-1 hover:bg-[var(--surface-hover)]" data-run-row="failed">
                    <button type="button" className={cn(ROW, 'flex-col items-start gap-0.5 hover:bg-transparent')} onClick={() => onOpenIssue(issue)}>
                      <span className="flex w-full min-w-0 items-center gap-2">
                        <span className="shrink-0 text-xs tabular-nums text-[var(--text-tertiary)]">{issue.identifier}</span>
                        <span className="min-w-0 truncate" title={issue.title}>
                          {issue.title}
                        </span>
                      </span>
                      <span className="w-full truncate text-xs text-[var(--error-fg)]" title={run.error ?? reason}>
                        {reason}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="h-6 shrink-0 rounded-md px-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)]"
                      onClick={() => onOpenRun(run)}
                    >
                      {t('filter.runsLog')}
                    </button>
                  </div>
                );
              }),
            )}
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}

/** 生效的筛选一维一个 chip（「状态：待办、进行中 ×」），点 × 单独清掉那一维。 */
export function FilterChipsBar({
  filters,
  onChange,
  working,
  onWorking,
  idle = false,
  onIdle,
  failed = false,
  onFailed,
  onClearAll,
}: {
  filters: ViewFilters;
  onChange: (f: ViewFilters) => void;
  working: boolean;
  onWorking: (v: boolean) => void;
  idle?: boolean;
  onIdle?: (v: boolean) => void;
  failed?: boolean;
  onFailed?: (v: boolean) => void;
  /** 给了就在末尾放「清除筛选」 */
  onClearAll?: () => void;
}) {
  const { t } = useTranslation('teamIssueViews');
  const ti = useTranslation('teamIssues').t;
  const tp = useTranslation('teamProjects').t;
  const catalog = useIssueCatalog();
  const statusLabel = useStatusLabel();
  const operatorText = useOperatorText();
  const dims = activeDimensions(filters);
  if (!dims.length && !working && !idle && !failed) return null;

  const actor = (v: string) => {
    if (v === 'none') return ti('assignee.none');
    const [type, ...rest] = v.split(':');
    return catalog.actorName(type, rest.join(':')) || v;
  };
  const describe = (dim: FilterDimension): [string, string] => {
    if (dim.startsWith('property:')) {
      const prop = catalog.properties.find((p) => p.id === dim.slice('property:'.length));
      const values = filters.property?.[dim.slice('property:'.length)] ?? [];
      const text = values.map((v) =>
        typeof v === 'object'
          ? operatorText(v)
          : v === NO_VALUE
            ? t('filter.noValue')
            : prop
              ? propertyText(prop, v, catalog.actorName) || v
              : v,
      );
      return [prop?.name ?? dim, text.join(', ')];
    }
    switch (dim) {
      case 'status':
        return [
          ti('field.status'),
          (filters.status ?? []).map((k) => statusLabel(catalog.status(k), k)).join(', '),
        ];
      case 'priority':
        return [
          ti('field.priority'),
          (filters.priority ?? []).map((p) => ti(`priority.${p}`)).join(', '),
        ];
      case 'assignee':
        return [ti('field.assignee'), (filters.assignee ?? []).map(actor).join(', ')];
      case 'creator':
        return [ti('field.creator'), (filters.creator ?? []).map(actor).join(', ')];
      case 'subscribed':
        return [t('filter.subscribed'), ''];
      case 'archived':
        return [t('filter.archived'), ''];
      case 'read_state':
        return [ti('field.readState'), (filters.read_state ?? []).map((v) => ti(`readState.${v}`)).join(', ')];
      case 'project':
        return [
          ti('field.project'),
          (filters.project ?? [])
            .map((p) =>
              p === 'none'
                ? ti('project.none')
                : (catalogProject(catalog, p)?.title ?? p),
            )
            .join(', '),
        ];
      case 'project_status':
        return [
          ti('field.projectStatus'),
          (filters.project_status ?? []).map((s) => tp(`status.${s}`)).join(', '),
        ];
      case 'label':
        return [
          ti('field.labels'),
          (filters.label ?? [])
            .map((l) => l === 'none' ? tp('insights.unlabeled') : (catalog.labels.find((x) => x.id === l)?.name ?? l))
            .join(', '),
        ];
      default: {
        const d = filters.date;
        return [
          t(`filter.dateField.${d?.field ?? 'created'}`),
          `${d?.from ?? '…'} → ${d?.to ?? '…'}`,
        ];
      }
    }
  };

  const chip = (key: string, label: string, text: string, clear: () => void) => (
    <span
      key={key}
      data-filter-chip={key}
      className="inline-flex h-6 max-w-80 items-center gap-1 rounded-full bg-[var(--surface-chip)] pl-2 pr-1 text-xs"
    >
      <span className="shrink-0 text-[var(--text-tertiary)]">{label}</span>
      {text && <span className="truncate">{text}</span>}
      <button
        type="button"
        aria-label={t('filter.clearOne', { name: label })}
        className="rounded-full p-0.5 hover:bg-[var(--surface-hover)]"
        onClick={clear}
      >
        <X className="h-3 w-3" />
      </button>
    </span>
  );

  return (
    <div
      className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border-default)] px-4 py-1.5"
      aria-label={t('filter.active')}
    >
      {dims.map((dim) => {
        const [label, text] = describe(dim);
        return chip(dim, label, text, () => onChange(clearDimension(filters, dim)));
      })}
      {working && chip('working', t('filter.working'), '', () => onWorking(false))}
      {idle && chip('idle', t('filter.idle'), '', () => onIdle?.(false))}
      {failed && chip('failed', t('filter.failed'), '', () => onFailed?.(false))}
      {onClearAll && (
        <button
          type="button"
          className="h-6 rounded-full px-2 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          onClick={onClearAll}
        >
          {ti('filter.reset')}
        </button>
      )}
    </div>
  );
}
