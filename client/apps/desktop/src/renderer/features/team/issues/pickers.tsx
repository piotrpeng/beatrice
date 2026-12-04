/**
 * 任务属性的选择器：状态、优先级、负责人、标签（可新建）、项目、日期、阶段、自定义属性。
 * 都是「按钮 + 弹出列表」，值由调用方持有；字典从 useIssueCatalog() 取。
 */
import {
  CalendarDays,
  CalendarPlus,
  Check,
  CircleUser,
  Copy,
  CornerDownRight,
  ExternalLink,
  FolderKanban,
  Plus,
  Tag,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';

import { toast } from '@/lib/toast';

import { decodeTeamError, teamApi } from '../api';
import { DeferredPopup } from '../components/DeferredPopup';
import { TeamTip } from '../components/TeamTip';
import { InteractiveSubmenu } from '../components/InteractiveSubmenu';
import { movePicker } from '../components/pickerKeys';
import { matchesPinyin } from '../employees/activity';
import { catalogProject, type TeamProject } from '../projects/model';
import { ProjectIcon } from '../projects/ProjectIcon';
import { type Workflow } from '../workflows/model';
import { useIssueStatuses } from '../workflows/useIssueStatuses';
import { WorkflowHandoffConfirm } from '../workflows/WorkflowHandoffConfirm';
import { ActorAvatar, ActorFace } from '../avatar/ActorAvatar';
import { useIssueCatalog } from './catalog';
import { DatePicker } from '@/components/ui/date-picker';
import { groupStatuses, PriorityIcon, StatusIcon } from './icons';
import type {
  ActorType,
  IssuePriority,
  TeamEmployeeLite,
  TeamLabel,
  TeamProperty,
  TeamSquadLite,
  TeamStatus,
} from './types';

export const PRIORITIES: IssuePriority[] = ['urgent', 'high', 'medium', 'low', 'none'];
/** 新建标签时轮流取的颜色（存进标签数据，不是界面样式） */
export const LABEL_COLORS = [
  '#ef4444',
  '#f59e0b',
  '#22c55e',
  '#3b82f6',
  '#8b5cf6',
  '#ec4899',
  '#14b8a6',
  '#6b7280',
];

// ---------------------------------------------------------------------------
// 通用弹出列表
// ---------------------------------------------------------------------------

export interface PickerOption {
  value: string;
  label: string;
  icon?: ReactNode;
  group?: string;
  recent?: boolean;
  disabled?: boolean;
  hint?: string;
  /** 右侧的附加说明（如状态菜单里「交给谁」） */
  trailing?: ReactNode;
  /** 「无负责人」「无项目」这种清空值的行：搜索后回车不默认选它，免得没搜到时把字段清掉（方向键仍能走到） */
  empty?: boolean;
}

/** 输入法正在组词时，回车和方向键归输入法（照 Multica isImeComposing） */
const composing = (e: React.KeyboardEvent) => e.nativeEvent.isComposing || e.keyCode === 229;

/** 名字包含，或拼音（全拼、首字母、混拼）匹配，所以输入 zs / zhangsan 能找到「张三」 */
export const matches = (label: string, q: string) =>
  label.toLowerCase().includes(q) || matchesPinyin(label, q);

export function shownPickerOptions(options: PickerOption[], query: string): PickerOption[] {
  if (query) return options.filter((option) => !option.recent && matches(option.label, query));
  return options;
}

export function OptionsPicker({
  trigger,
  options,
  selected,
  onSelect,
  multiple = false,
  searchable = true,
  searchPlaceholder,
  ariaLabel,
  footer,
  onSearchChange,
  onCommit,
  align = 'start',
  submenu = false,
  width = 'w-64',
  open: openProp,
  onOpenChange,
  defaultOpen = false,
  header,
  wrapLabels = false,
  modal = false,
  portalContainer,
}: {
  trigger: ReactNode;
  options: PickerOption[];
  selected: string[];
  onSelect: (value: string) => void;
  multiple?: boolean;
  searchable?: boolean;
  searchPlaceholder?: string;
  ariaLabel?: string;
  /** 列表下方的附加区（如「新建标签」），拿到当前搜索词 */
  footer?: (query: string, close: () => void) => ReactNode;
  onSearchChange?: (q: string) => void;
  /** 搜索框有字、却没有可选的高亮行时按回车（如「新建标签」） */
  onCommit?: (query: string) => void;
  align?: 'start' | 'end' | 'center';
  /** 在共享下拉菜单中作为二级菜单使用。 */
  submenu?: boolean;
  /** 浮层宽度（Tailwind 宽度类），长名字列表（如挂载员工）给宽一点 */
  width?: string;
  /** 受控打开（右键菜单里选「负责人」后由外面打开）；不给就自己管 */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** 挂上时就打开（新建对话框从「⋯」菜单里露出一个字段时用） */
  defaultOpen?: boolean;
  /** 列表顶上的说明（如「Default 状态 · 无项目」，告诉你列表被收窄了） */
  header?: ReactNode;
  /** 行文字换行显示、不截断（项目名这种要看全的列表用） */
  wrapLabels?: boolean;
  /** 嵌在对话框里时，让点击外面只关闭最上层的选择器。 */
  modal?: boolean;
  portalContainer?: HTMLElement | null;
}) {
  const { t } = useTranslation('teamIssues');
  const [innerOpen, setInnerOpen] = useState(defaultOpen);
  const open = openProp ?? innerOpen;
  const setOpen = (v: boolean) => {
    setInnerOpen(v);
    onOpenChange?.(v);
  };
  const [query, setQuery] = useState('');
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return shownPickerOptions(options, q);
  }, [options, query]);
  // 键盘高亮：下标对着「可选的行」（disabled 的跳过），-1 = 没有高亮
  const live = shown.filter((o) => !o.disabled);
  const [hi, setHi] = useState(-1);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    listRef.current?.querySelector('[data-highlighted]')?.scrollIntoView?.({ block: 'nearest' });
  }, [hi]);
  const close = () => {
    setOpen(false);
    setQuery('');
    setHi(-1);
  };
  const choose = (o: PickerOption) => {
    onSelect(o.value);
    if (!multiple) close();
  };
  // 照 Multica PropertyPicker：↑↓ 循环移动高亮，回车选高亮项；没高亮但只剩一项时回车直接选它
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (composing(e)) return;
    if (e.key === 'Enter' && onCommit && query.trim() && hi < 0 && !(live.length === 1 && !live[0].empty)) {
      e.preventDefault();
      return onCommit(query);
    }
    if (live.length === 0) return;
    const moved = movePicker(e, hi, live.length);
    if (moved !== null) {
      setHi(moved);
    } else if (e.key === 'Enter') {
      const pick = hi >= 0 ? live[hi] : live.length === 1 && !live[0].empty ? live[0] : undefined;
      if (!pick) return;
      e.preventDefault();
      choose(pick);
    }
  };
  let lastGroup: string | undefined;
  const body = (
    <>
      {searchable && (
        <input
          autoFocus={!submenu}
          className="mb-1 w-full rounded-md border border-[var(--border-default)] bg-transparent px-2 py-1 text-sm outline-none"
          placeholder={searchPlaceholder ?? t('picker.search')}
          aria-label={searchPlaceholder}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            onSearchChange?.(e.target.value);
            // 打字后高亮第一个真正命中的行（清空值那行不算）
            const q = e.target.value.trim().toLowerCase();
            const next = shownPickerOptions(options, q).filter(
              (o) => !o.disabled,
            );
            setHi(q ? next.findIndex((o) => !o.empty) : -1);
          }}
        />
      )}
      {header && <div className="truncate px-2 pb-1 pt-1.5 text-xs text-[var(--text-tertiary)]">{header}</div>}
      <div
        ref={listRef}
        role="listbox"
        data-picker-keys=""
        aria-label={ariaLabel}
        aria-multiselectable={multiple || undefined}
        className="max-h-[min(24rem,60vh,calc(var(--radix-popover-content-available-height,var(--radix-dropdown-menu-content-available-height,100vh))-3rem))] overflow-auto"
      >
        {shown.map((o) => {
          const header = o.group && o.group !== lastGroup ? o.group : null;
          lastGroup = o.group;
          const isOn = selected.includes(o.value);
          const lit = !o.disabled && live[hi] === o;
          return (
            <div key={`${o.group ?? ''}:${o.value}`}>
              {header && (
                <div className="px-2 pb-0.5 pt-1.5 text-xs text-[var(--text-tertiary)]">
                  {header}
                </div>
              )}
              <button
                type="button"
                role="option"
                aria-selected={isOn}
                data-value={o.value}
                disabled={o.disabled}
                title={o.hint}
                data-highlighted={lit ? '' : undefined}
                className={cn(
                  'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm',
                  o.disabled
                    ? 'cursor-not-allowed opacity-50'
                    : 'hover:bg-[var(--surface-hover)]',
                  lit && 'bg-[var(--surface-hover)]',
                )}
                onMouseEnter={() => !o.disabled && setHi(live.indexOf(o))}
                onFocus={submenu ? () => setHi(live.indexOf(o)) : undefined}
                onClick={() => choose(o)}
              >
                {o.icon}
                <span className={cn('min-w-0 flex-1', wrapLabels ? 'break-words' : 'truncate')}>{o.label}</span>
                {o.hint && o.disabled && (
                  <span className="shrink-0 text-xs text-[var(--text-tertiary)]">{o.hint}</span>
                )}
                {o.trailing}
                {isOn && <Check className="h-3.5 w-3.5 shrink-0" />}
              </button>
            </div>
          );
        })}
        {shown.length === 0 && (
          <div className="px-2 py-1.5 text-sm text-[var(--text-tertiary)]">
            {t('picker.empty')}
          </div>
        )}
      </div>
      {footer?.(query, close)}
    </>
  );
  const handleOpenChange = (next: boolean) => (next ? setOpen(true) : close());

  if (submenu) {
    return (
      <InteractiveSubmenu
        trigger={trigger}
        label={ariaLabel}
        className={cn('p-1', width)}
        open={open}
        onOpenChange={handleOpenChange}
        onKeyDown={onKeyDown}
        focusSearch={searchable}
      >
        {body}
      </InteractiveSubmenu>
    );
  }

  return (
    <Popover modal={modal} open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild aria-label={ariaLabel}>{trigger}</PopoverTrigger>
      <PopoverContent
        align={align}
        portalContainer={portalContainer}
        collisionPadding={8}
        // 触发器滚出裁剪它的祖先（预览面板、看板列）时把浮层隐藏。
        hideWhenDetached
        className={cn('z-[10001] p-1', width)}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={onKeyDown}
      >
        {body}
      </PopoverContent>
    </Popover>
  );
}

/** 属性栏里的「值按钮」：图标 + 文字，空值显示占位。 */
export function PropertyButton({
  icon,
  label,
  trailing,
  placeholder,
  className,
  ...rest
}: {
  icon?: ReactNode;
  label?: ReactNode;
  trailing?: ReactNode;
  placeholder?: string;
  className?: string;
} & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      className={cn(
        'flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-md px-1.5 text-sm hover:bg-[var(--surface-hover)]',
        className,
      )}
      {...rest}
    >
      {icon}
      {label ? (
        <span className="min-w-0 truncate">{label}</span>
      ) : (
        <span className="truncate text-[var(--text-tertiary)]">{placeholder}</span>
      )}
      {trailing}
    </button>
  );
}

// ---------------------------------------------------------------------------
// 名字
// ---------------------------------------------------------------------------

export function useStatusLabel(): (status: TeamStatus | undefined, key?: string) => string {
  const { t } = useTranslation('teamIssues');
  // 稳定引用：表格的分组 useMemo 依赖它
  return useCallback((status: TeamStatus | undefined, key?: string) => {
    const k = status?.key ?? key ?? '';
    if (status && !status.is_system) return status.name;
    return t(`statusName.${k}`, { defaultValue: status?.name ?? k });
  }, [t]);
}

// ---------------------------------------------------------------------------
// 状态、优先级
// ---------------------------------------------------------------------------

export interface HandoffChoice {
  stopPreviousRuns: boolean;
}

/**
 * 状态菜单跟随任务所在项目的工作流（照 Multica status-picker）：工作流（Default 或命名）只列它的步骤、按步骤顺序，
 * 右侧写进入后交给谁；没项目的任务只列 Default 的步骤，顶上写明列表被收窄了。给了 `issue` 时，选中会交接的状态先弹交接确认，
 * 确认后 onChange 带上 `handoff`（调用方据此带 stop_previous_assignee_runs、不再弹「确认指派 / 暂不开始」）。
 */
interface StatusPickerProps {
  value: string;
  onChange: (key: string, handoff?: HandoffChoice) => void;
  trigger?: ReactNode;
  projectId?: string | null;
  issue?: { id: string; identifier: string };
  /** 给了就在列表底部放「标为重复…」（照 Multica StatusPicker：它是动作，不是一个状态） */
  onMarkDuplicate?: () => void;
  /** 已是重复时入口改叫「更改原任务…」 */
  isDuplicate?: boolean;
  defaultOpen?: boolean;
}

/** 行内的状态选择器先画假触发器，第一次点击才挂真的（它自己带工作流 / 状态的订阅，见 DeferredPopup）。 */
export function StatusPicker(props: StatusPickerProps) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const label = useStatusLabel();
  const trigger = props.trigger ?? (
    <PropertyButton icon={<StatusIcon status={catalog.status(props.value)} />} label={label(catalog.status(props.value), props.value)} />
  );
  return (
    <DeferredPopup trigger={trigger} ariaLabel={t('field.status')} eager={!!props.defaultOpen}>
      {(open) => <StatusPickerImpl {...props} trigger={trigger} defaultOpen={props.defaultOpen || open} />}
    </DeferredPopup>
  );
}

/**
 * 任务能选的状态，状态下拉和右键 / ⋯ 的「状态」子菜单共用（照上游：工作流只列它的步骤）：
 * 有工作流（Default 或命名）时只列它的步骤、按步骤顺序；任务当前状态不在里面时追加在末尾，仍显示并勾选。
 * 没取到工作流时列全部状态，按分类排（和状态库一致）。
 */
export function issueStatusChoices(
  flow: { workflow: Workflow | null; statuses: TeamStatus[]; loadingProject?: boolean },
  current: string,
  catalogStatuses: TeamStatus[],
): TeamStatus[] {
  if (flow.loadingProject) return [];
  if (!flow.workflow) return groupStatuses(catalogStatuses).flatMap((g) => g.statuses);
  const extra =
    current && !flow.statuses.some((s) => s.key === current) ? catalogStatuses.find((s) => s.key === current) : undefined;
  return extra ? [...flow.statuses, extra] : flow.statuses;
}

function StatusPickerImpl({
  value,
  onChange,
  trigger,
  projectId,
  issue,
  onMarkDuplicate,
  isDuplicate,
  defaultOpen,
}: StatusPickerProps & { trigger: ReactNode }) {
  const { t } = useTranslation('teamIssues');
  const { t: tw } = useTranslation('teamWorkflows');
  const catalog = useIssueCatalog();
  const label = useStatusLabel();
  const flow = useIssueStatuses(catalog.spaceId, projectId);
  const [pending, setPending] = useState<string | null>(null);
  const named = flow.workflow && !flow.workflow.is_default ? flow.workflow : null;
  const hint = (key: string) => {
    const who = key === value ? '' : flow.handlerLabel(key);
    return who ? (
      <span
        className="flex max-w-24 shrink-0 items-center gap-0.5 truncate text-xs text-[var(--text-tertiary)]"
        title={who}
      >
        <CornerDownRight className="h-3 w-3 shrink-0" />
        <span className="truncate">{who}</span>
      </span>
    ) : undefined;
  };
  const options: PickerOption[] = issueStatusChoices(flow, value, catalog.statuses).map((s) => ({
    value: s.key,
    label: label(s),
    icon: <StatusIcon status={s} />,
    // 工作流按步骤顺序列，分组头随分类变（同一分类连着的步骤共用一个头）；命名工作流的头是它的名字
    group: named ? named.name : t(`category.${s.category}`),
    trailing: hint(s.key),
  }));
  // 没项目的任务（projectId 明确为 null；批量条传 undefined，不算）只列 Default 的步骤，列表顶上写明（照上游）
  const header = flow.loadingProject
    ? t('state.loading', { ns: 'team' })
    : projectId === null && flow.workflow?.is_default
      ? t('picker.headerNoProject', { workflow: tw('defaultName') })
      : undefined;
  return (
    <>
      <OptionsPicker
        defaultOpen={defaultOpen}
        ariaLabel={t('field.status')}
        header={header}
        options={options}
        selected={[value]}
        onSelect={(key) => {
          if (issue && key !== value && flow.handlerLabel(key)) return setPending(key);
          onChange(key);
        }}
        trigger={trigger}
        footer={
          onMarkDuplicate &&
          ((_q, close) => (
            <button
              type="button"
              className="mt-1 flex w-full items-center gap-2 rounded-md border-t border-[var(--border-default)] px-2 py-1.5 text-left text-sm hover:bg-[var(--surface-hover)]"
              onClick={() => {
                close();
                onMarkDuplicate();
              }}
            >
              <Copy className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" />
              {t(isDuplicate ? 'relations.changeOriginal' : 'relations.markDuplicate')}
            </button>
          ))
        }
      />
      {issue && (
        <WorkflowHandoffConfirm
          spaceId={catalog.spaceId}
          issue={pending ? issue : null}
          toStatus={pending ?? ''}
          onCancel={() => setPending(null)}
          onConfirm={({ stopPreviousRuns }) => {
            const key = pending;
            setPending(null);
            if (key) onChange(key, { stopPreviousRuns });
          }}
        />
      )}
    </>
  );
}

export function PriorityPicker({
  value,
  onChange,
  trigger: triggerProp,
  defaultOpen,
}: {
  value: IssuePriority;
  onChange: (p: IssuePriority) => void;
  trigger?: ReactNode;
  defaultOpen?: boolean;
}) {
  const { t } = useTranslation('teamIssues');
  const trigger = triggerProp ?? (
    <PropertyButton icon={<PriorityIcon priority={value} />} label={t(`priority.${value}`)} />
  );
  return (
    <DeferredPopup trigger={trigger} ariaLabel={t('field.priority')} eager={!!defaultOpen}>
      {(open) => (
        <OptionsPicker
          defaultOpen={defaultOpen || open}
          ariaLabel={t('field.priority')}
          searchable={false}
          options={PRIORITIES.map((p) => ({
            value: p,
            label: t(`priority.${p}`),
            icon: <PriorityIcon priority={p} />,
          }))}
          selected={[value]}
          onSelect={(v) => onChange(v as IssuePriority)}
          trigger={trigger}
        />
      )}
    </DeferredPopup>
  );
}

// ---------------------------------------------------------------------------
// 负责人
// ---------------------------------------------------------------------------

/** 小队派活实际是派给 leader：leader 我调用不了，小队也不能选。 */
export function squadBlocked(employees: TeamEmployeeLite[], squad: TeamSquadLite): boolean {
  const leader = employees.find((employee) => employee.id === squad.leader_id);
  return !leader || leader.can_invoke === false;
}

interface AssigneePickerProps {
  trackPick?: boolean;
  type: ActorType | null;
  id: string | null;
  onChange: (type: ActorType | null, id: string | null) => void;
  trigger?: ReactNode;
  allowNone?: boolean;
  /** 列不列小队（「等谁」只能是成员或数字员工） */
  squads?: boolean;
  ariaLabel?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  defaultOpen?: boolean;
}

/** 受控 / 挂上就开的用法直接挂真的；其余（行内、卡片上的）先画假触发器，第一次点击才挂（见 DeferredPopup）。 */
export function AssigneePicker(props: AssigneePickerProps) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const name = catalog.actorName(props.type, props.id);
  const trigger = props.trigger ?? (
    <PropertyButton
      icon={
        props.type ? (
          <ActorAvatar name={name} type={props.type} id={props.id} />
        ) : (
          <CircleUser className="h-4 w-4 text-[var(--text-tertiary)]" />
        )
      }
      label={name}
      placeholder={t('assignee.none')}
    />
  );
  const eager = props.open !== undefined || props.onOpenChange !== undefined || !!props.defaultOpen;
  return (
    <DeferredPopup trigger={trigger} ariaLabel={props.ariaLabel ?? t('field.assignee')} eager={eager}>
      {(open) => <AssigneePickerImpl {...props} trigger={trigger} defaultOpen={props.defaultOpen || open} />}
    </DeferredPopup>
  );
}

function manualAssigneePicks(spaceId: string, userId: string | undefined): string[] {
  if (!userId || !spaceId) return [];
  try {
    const value: unknown = JSON.parse(localStorage.getItem(`team.assigneePicks:${userId}:${spaceId}`) || '[]');
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string').slice(-100) : [];
  } catch {
    return [];
  }
}

export function useRecordAssigneePick() {
  const { spaceId, me } = useIssueCatalog();
  return (key: string) => {
    if (!spaceId || !me?.user_id || key === 'none') return;
    const latest = [...manualAssigneePicks(spaceId, me.user_id), key].slice(-100);
    try {
      localStorage.setItem(`team.assigneePicks:${me.user_id}:${spaceId}`, JSON.stringify(latest));
    } catch {
      return;
    }
  };
}

/** 负责人能选的成员、数字员工、小队。 */
export function useAssigneeOptions({ allowNone = true, squads = true, members = true }: {
  allowNone?: boolean; squads?: boolean; members?: boolean;
} = {}): PickerOption[] {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const counts = new Map<string, number>();
  for (const key of manualAssigneePicks(catalog.spaceId, catalog.me?.user_id).reverse()) {
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const recentOrder = [...counts].sort((a, b) => b[1] - a[1]);
  const options: PickerOption[] = [];
  if (allowNone)
    options.push({
      value: 'none',
      label: t('assignee.none'),
      icon: <CircleUser className="h-4 w-4" />,
      empty: true,
    });
  for (const m of members ? catalog.members : []) {
    const name = m.display_name || m.username;
    options.push({
      value: `member:${m.user_id}`,
      label: name,
      group: t('assignee.members'),
      icon: <ActorAvatar name={name} type="member" id={m.user_id} />,
    });
  }
  for (const e of catalog.employees.filter((x) => !x.archived_at)) {
    options.push({
      value: `employee:${e.id}`,
      label: e.name,
      group: t('assignee.employees'),
      icon: <ActorAvatar name={e.name} type="employee" id={e.id} />,
      disabled: e.can_invoke === false,
      hint: e.can_invoke === false ? t('assignee.noAccess') : undefined,
    });
  }
  for (const s of squads ? catalog.squads : []) {
    const blocked = squadBlocked(catalog.employees, s);
    options.push({
      value: `squad:${s.id}`,
      label: s.name,
      group: t('assignee.squads'),
      icon: <ActorFace name={s.name} type="squad" id={s.id} />,
      disabled: blocked,
      hint: blocked ? t('assignee.noAccess') : undefined,
    });
  }
  const eligible = new Map(options.filter((option) => !option.disabled).map((option) => [option.value, option]));
  const recent = recentOrder.flatMap(([key]) => eligible.get(key) ?? []).slice(0, 3);
  return [
    ...options.filter((option) => option.empty),
    ...recent.map((option) => ({ ...option, group: t('assignee.recent'), recent: true })),
    ...options.filter((option) => !option.empty),
  ];
}

function AssigneePickerImpl({
  type,
  id,
  onChange,
  trigger,
  allowNone = true,
  squads = true,
  trackPick = true,
  ariaLabel,
  open,
  onOpenChange,
  defaultOpen,
}: AssigneePickerProps & { trigger: ReactNode }) {
  const { t } = useTranslation('teamIssues');
  const options = useAssigneeOptions({ allowNone, squads });
  const recordPick = useRecordAssigneePick();
  return (
    <OptionsPicker
      defaultOpen={defaultOpen}
      ariaLabel={ariaLabel ?? t('field.assignee')}
      open={open}
      onOpenChange={onOpenChange}
      options={options}
      selected={[type && id ? `${type}:${id}` : 'none']}
      onSelect={(v) => {
        if (v === 'none') return onChange(null, null);
        if (trackPick && v !== `${type}:${id}`) recordPick(v);
        const [kind, ...rest] = v.split(':');
        onChange(kind as ActorType, rest.join(':'));
      }}
      trigger={trigger}
    />
  );
}

// ---------------------------------------------------------------------------
// 标签
// ---------------------------------------------------------------------------

export function LabelDot({ color }: { color: string }) {
  return (
    <span
      className="inline-block h-2 w-2 shrink-0 rounded-full"
      style={{ backgroundColor: color }}
      aria-hidden
    />
  );
}

/** 标签 chip；给了 `max` 就单行显示前 max 个，其余收成「+N」（悬停看全部） */
export function LabelChips({ labels, max }: { labels: TeamLabel[]; max?: number }) {
  const shown = max === undefined ? labels : labels.slice(0, max);
  const rest = labels.length - shown.length;
  return (
    <span
      className={cn(
        'flex min-w-0 items-center gap-1',
        max === undefined ? 'flex-wrap' : 'flex-nowrap overflow-hidden',
      )}
      title={rest > 0 ? labels.map((l) => l.name).join('、') : undefined}
    >
      {shown.map((l) => (
        <span
          key={l.id}
          className={cn(
            'inline-flex items-center gap-1 rounded-full border border-[var(--border-default)] px-1.5 text-xs',
            max === undefined ? 'min-w-0 max-w-full' : 'min-w-0 max-w-32 shrink',
          )}
          title={l.name}
        >
          <LabelDot color={l.color} />
          <span className="truncate">{l.name}</span>
        </span>
      ))}
      {rest > 0 && <span className="shrink-0 text-xs text-[var(--text-tertiary)]">+{rest}</span>}
    </span>
  );
}

interface LabelPickerProps {
  value: string[];
  onChange: (ids: string[]) => void;
  trigger?: ReactNode;
  defaultOpen?: boolean;
}

export function LabelPicker(props: LabelPickerProps) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const chosen = catalog.labels.filter((l) => props.value.includes(l.id));
  const trigger = props.trigger ?? (
    <PropertyButton
      icon={chosen.length ? undefined : <Tag className="h-3.5 w-3.5 text-[var(--text-tertiary)]" />}
      label={chosen.length ? <LabelChips labels={chosen} /> : undefined}
      placeholder={t('label.none')}
    />
  );
  return (
    <DeferredPopup trigger={trigger} ariaLabel={t('field.labels')} eager={!!props.defaultOpen}>
      {(open) => <LabelPickerImpl {...props} trigger={trigger} defaultOpen={props.defaultOpen || open} />}
    </DeferredPopup>
  );
}

function LabelPickerImpl({ value, onChange, trigger, defaultOpen }: LabelPickerProps & { trigger: ReactNode }) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const toggle = (id: string) =>
    onChange(value.includes(id) ? value.filter((x) => x !== id) : [...value, id]);
  // 同步锁（照 Multica creatingRef）：连按回车 / 连点时 state 还没刷新，两次都会过校验，第二个撞 409 弹出用户没造成的红字
  const creating = useRef(false);
  // 创建请求在路上时用户可能又勾了别的标签：回来时取最新的选中集合
  const valueRef = useRef(value);
  valueRef.current = value;
  const createLabel = async (raw: string) => {
    const name = raw.trim();
    if (!name || creating.current || catalog.labels.some((l) => l.name.toLowerCase() === name.toLowerCase())) return;
    creating.current = true;
    try {
      const label = await teamApi.post<TeamLabel>(`/team/v1/spaces/${catalog.spaceId}/labels`, {
        name,
        color: LABEL_COLORS[catalog.labels.length % LABEL_COLORS.length],
      });
      catalog.refresh();
      onChange([...valueRef.current, label.id]);
    } catch (error) {
      toast.error(decodeTeamError(error).message || t('label.createFailed'));
    } finally {
      creating.current = false;
    }
  };
  return (
    <OptionsPicker
      multiple
      defaultOpen={defaultOpen}
      onCommit={(q) => void createLabel(q)}
      ariaLabel={t('field.labels')}
      options={catalog.labels.map((l) => ({
        value: l.id,
        label: l.name,
        icon: <LabelDot color={l.color} />,
      }))}
      selected={value}
      onSelect={toggle}
      footer={(query) => {
        const name = query.trim();
        if (!name || catalog.labels.some((l) => l.name.toLowerCase() === name.toLowerCase()))
          return null;
        return (
          <button
            type="button"
            className="mt-1 flex w-full items-center gap-2 rounded-md border-t border-[var(--border-default)] px-2 py-1.5 text-left text-sm hover:bg-[var(--surface-hover)]"
            onClick={() => void createLabel(name)}
          >
            <Plus className="h-3.5 w-3.5" />
            {t('label.create', { name })}
          </button>
        );
      }}
      trigger={trigger}
    />
  );
}

// ---------------------------------------------------------------------------
// 项目
// ---------------------------------------------------------------------------

type PickerProject = Pick<TeamProject, 'id' | 'title' | 'icon' | 'archived_at'>;

interface ProjectPickerProps {
  value: string | null;
  onChange: (id: string | null) => void;
  /** 已有任务的当前项目保留在列表里，即使后来归档。 */
  showCurrentArchived?: boolean;
  trigger?: ReactNode;
  defaultOpen?: boolean;
  /** 在项目详情间导航时，允许切到归档项目，并用详情补上当前项目。 */
  switchFrom?: PickerProject;
}

const projectIcon = <FolderKanban className="h-3.5 w-3.5 text-[var(--text-tertiary)]" />;

/**
 * 长名字被截断时才给触发器挂全名的原生 title（Team 约定：被截断的文字用 title 看全文），没截断就不挂。
 * 悬停时量一下，窗口宽度变了也对（照 Multica TruncatedTooltip 的「真截断才出」）。
 */
export const truncTitle = (full: string | undefined) => ({
  onMouseEnter: (e: ReactMouseEvent<HTMLElement>) => {
    const el = e.currentTarget;
    const text = el.querySelector<HTMLElement>('.truncate') ?? el;
    el.title = full && text.scrollWidth > text.clientWidth ? full : '';
  },
});

export function ProjectPicker(props: ProjectPickerProps) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const tp = useTranslation('teamProjects').t;
  const ariaLabel = props.switchFrom ? tp('page.switchProject') : t('field.project');
  const current = props.showCurrentArchived
    ? catalogProject(catalog, props.value)
    : catalog.projects.find((p) => p.id === props.value);
  const trigger = props.trigger ?? (
    <PropertyButton icon={projectIcon} label={current?.title} placeholder={t('project.none')} {...truncTitle(current?.title)} />
  );
  return (
    <DeferredPopup trigger={trigger} ariaLabel={ariaLabel} eager={!!props.defaultOpen}>
      {(open) => <ProjectPickerImpl {...props} trigger={trigger} defaultOpen={props.defaultOpen || open} />}
    </DeferredPopup>
  );
}

function ProjectPickerImpl({ value, onChange, trigger, defaultOpen, showCurrentArchived, switchFrom }: ProjectPickerProps & { trigger: ReactNode }) {
  const { t } = useTranslation('teamIssues');
  const tp = useTranslation('teamProjects').t;
  const catalog = useIssueCatalog();
  const icon = projectIcon;
  const archived = showCurrentArchived && value && !catalog.projects.some((p) => p.id === value)
    ? catalog.archivedProjects?.get(value)
    : undefined;
  const choices = switchFrom
    ? [...catalog.projects, ...(catalog.archivedProjects?.values() ?? [])]
    : archived ? [...catalog.projects, archived] : catalog.projects;
  const projects = new Map<string, PickerProject>(choices.map((project) => [project.id, project]));
  if (switchFrom) projects.set(switchFrom.id, switchFrom);
  return (
    <OptionsPicker
      defaultOpen={defaultOpen}
      ariaLabel={switchFrom ? tp('page.switchProject') : t('field.project')}
      searchPlaceholder={switchFrom ? tp('page.search') : undefined}
      options={[
        ...(switchFrom ? [] : [{ value: 'none', label: t('project.none'), icon, empty: true }]),
        ...Array.from(projects.values(), (p) => ({
          value: p.id,
          label: p.title,
          icon: <span className="shrink-0" aria-hidden>{switchFrom ? <ProjectIcon value={p.icon} size={14} /> : p.icon || icon}</span>,
          trailing: p.archived_at
            ? <span className="shrink-0 rounded bg-[var(--surface-chip)] px-1.5 py-0.5 text-xs text-[var(--text-tertiary)]">{tp('page.archived')}</span>
            : undefined,
        })),
      ]}
      selected={[value ?? 'none']}
      onSelect={(v) => { if (switchFrom || v !== archived?.id) onChange(v === 'none' ? null : v); }}
      // 项目名下拉里完整显示、换行不截断（照上游 #9591）
      wrapLabels
      trigger={trigger}
    />
  );
}

// ---------------------------------------------------------------------------
// 日期、阶段
// ---------------------------------------------------------------------------

/** 属性栏里的日期：没填显示灰字「未设置」，点开是自绘日历浮层（和 DateChip 同一个控件）。 */
export function DateField({
  value,
  onChange,
  ariaLabel,
  defaultOpen,
  overdue,
}: {
  value: string | null;
  onChange: (v: string | null) => void;
  ariaLabel: string;
  defaultOpen?: boolean;
  overdue?: boolean;
}) {
  const { t } = useTranslation('teamIssues');
  return (
    <DateChip
      value={value}
      onChange={onChange}
      label={ariaLabel}
      placeholder={t('field.notSet')}
      defaultOpen={defaultOpen}
      overdue={overdue}
    />
  );
}

/**
 * 日期 chip（和「无项目 / 无标签」同款）：没填时显示「开始日期」之类的名字，填了显示日期（逾期标红）；
 * 点开是自绘日历浮层，顶上一行「无日期」点一下清掉。
 */
export function DateChip({
  value,
  onChange,
  label,
  placeholder,
  start = false,
  defaultOpen = false,
  overdue = false,
  className,
}: {
  value: string | null;
  onChange: (v: string | null) => void;
  label: string;
  /** 没填时显示的字，默认就是 label */
  placeholder?: string;
  /** 开始日期用带「+」的日历图标，截止日期用普通日历 */
  start?: boolean;
  /** 挂上时就弹出日历（新建对话框从「⋯」菜单里露出日期时用） */
  defaultOpen?: boolean;
  /** 已逾期：日期用红字 */
  overdue?: boolean;
  className?: string;
}) {
  const Icon = start ? CalendarPlus : CalendarDays;
  const trigger = (
    <TeamTip text={label}>
      <PropertyButton
        aria-label={label}
        icon={<Icon className={cn('h-3.5 w-3.5', overdue ? 'text-[var(--error-fg)]' : 'text-[var(--text-tertiary)]')} />}
        label={value ?? undefined}
        placeholder={placeholder ?? label}
        data-overdue={overdue || undefined}
        className={cn(overdue && 'text-[var(--error-fg)]', className)}
      />
    </TeamTip>
  );
  return (
    <DeferredPopup trigger={trigger} ariaLabel={label} eager={defaultOpen}>
      {(open) => <DatePicker value={value} onChange={onChange} defaultOpen={defaultOpen || open} trigger={trigger} />}
    </DeferredPopup>
  );
}

const showStage = (v: number | null) => (v === null ? '' : String(v));

export function StageField({
  value,
  onChange,
  defaultOpen,
  commitOn = 'blur',
}: {
  value: number | null;
  onChange: (v: number | null) => void;
  /** 从「添加字段」点出来时直接聚焦输入框 */
  defaultOpen?: boolean;
  /** 什么时候交给 onChange：`blur`（默认）失焦或回车才提交，已有任务上每次提交就是一次写服务端；`change` 逐键提交（新建对话框，Cmd+Enter 直接提交时草稿里要有最新值） */
  commitOn?: 'change' | 'blur';
}) {
  const { t } = useTranslation('teamIssues');
  const [text, setText] = useState(showStage(value));
  // 值被别处改了（实时事件、撤销）：输入框跟着
  useEffect(() => setText(showStage(value)), [value]);
  const commit = (raw: string) => {
    const n = Number.parseInt(raw, 10);
    const next = Number.isFinite(n) && n >= 1 ? n : null;
    setText(showStage(next));
    if (next !== value) onChange(next);
  };
  return (
    <input
      autoFocus={defaultOpen}
      type="number"
      min={1}
      aria-label={t('field.stage')}
      placeholder={t('stage.none')}
      className="h-7 w-20 rounded-md bg-transparent px-1.5 text-sm hover:bg-[var(--surface-hover)]"
      value={text}
      onChange={(e) => {
        if (commitOn === 'change') commit(e.target.value);
        else setText(e.target.value);
      }}
      onBlur={() => commitOn === 'blur' && commit(text)}
      onKeyDown={(e) => {
        if (commitOn === 'blur' && e.key === 'Enter' && !e.nativeEvent.isComposing) {
          e.preventDefault();
          commit(text);
        }
      }}
    />
  );
}

// ---------------------------------------------------------------------------
// 自定义属性
// ---------------------------------------------------------------------------

/**
 * 多行文本 / 多个链接（照 Multica ListPropertyEditor）：已有条目是可删的行，下面一个输入框回车追加；
 * 每次增删都整组写回，删到最后一条就清除这个值。链接必须以 http(s):// 开头。
 */
function ListPropertyEditor({
  property,
  value,
  onChange,
  defaultOpen,
}: {
  property: TeamProperty;
  value: unknown;
  onChange: (value: unknown) => void;
  defaultOpen?: boolean;
}) {
  const { t } = useTranslation('teamIssues');
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const isUrl = property.type === 'multi_url';
  const items = Array.isArray(value) ? (value as string[]) : [];
  const commit = (next: string[]) => onChange(next.length ? next : null);
  const add = () => {
    const text = draft.trim();
    if (!text) return;
    if (isUrl && !/^https?:\/\//i.test(text)) return setError(t('property.urlScheme'));
    if (!items.includes(text)) commit([...items, text]);
    setDraft('');
    setError(null);
  };
  return (
    <Popover defaultOpen={defaultOpen}>
      <PopoverTrigger asChild aria-label={property.name}>
        <PropertyButton
          label={items.length ? items.join(', ') : undefined}
          placeholder={t('property.empty')}
        />
      </PopoverTrigger>
      <PopoverContent
        align="start"
        collisionPadding={8}
        className="z-[10001] w-64 p-2"
        onClick={(e) => e.stopPropagation()}
      >
        {items.length > 0 && (
          <ul className="mb-2 max-h-48 overflow-y-auto">
            {items.map((item) => (
              <li
                key={item}
                className="flex min-w-0 items-center gap-1 rounded-md px-1 py-0.5 hover:bg-[var(--surface-hover)]"
              >
                <span className="min-w-0 flex-1 truncate text-sm">{item}</span>
                {isUrl && (
                  <button
                    type="button"
                    aria-label={t('property.openLink')}
                    className="shrink-0 rounded p-0.5 hover:bg-[var(--surface-hover)]"
                    onClick={() => window.open(item, '_blank', 'noopener,noreferrer')}
                  >
                    <ExternalLink className="h-3.5 w-3.5 text-[var(--text-tertiary)]" />
                  </button>
                )}
                <button
                  type="button"
                  aria-label={t('property.removeItem', { value: item })}
                  className="shrink-0 rounded p-0.5 hover:bg-[var(--surface-hover)]"
                  onClick={() => commit(items.filter((x) => x !== item))}
                >
                  <X className="h-3.5 w-3.5 text-[var(--text-tertiary)]" />
                </button>
              </li>
            ))}
          </ul>
        )}
        <input
          autoFocus
          aria-label={property.name}
          aria-invalid={error !== null}
          placeholder={isUrl ? 'https://…' : t('property.addPlaceholder')}
          className="h-8 w-full rounded-md border border-[var(--border-default)] bg-transparent px-2 text-sm outline-none"
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              add();
            }
          }}
        />
        {error && (
          <p role="alert" className="mt-1 text-xs text-[var(--error-fg)]">
            {error}
          </p>
        )}
      </PopoverContent>
    </Popover>
  );
}

/** 按属性类型渲染编辑控件；onChange(null) 表示清除这个值。`defaultOpen`：从「添加字段」点出来时直接弹出选择器 / 聚焦输入框。 */
export function PropertyEditor({
  property,
  value,
  onChange,
  defaultOpen,
}: {
  property: TeamProperty;
  value: unknown;
  onChange: (value: unknown) => void;
  defaultOpen?: boolean;
}) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const [draft, setDraft] = useState<string | null>(null);
  const options = property.config.options ?? [];
  const textCommit = (raw: string) => {
    setDraft(null);
    if (property.type === 'number') {
      const n = Number(raw);
      onChange(raw.trim() === '' ? null : Number.isFinite(n) ? n : value);
    } else {
      onChange(raw.trim() === '' ? null : raw.trim());
    }
  };

  switch (property.type) {
    case 'checkbox':
      return (
        <input
          type="checkbox"
          aria-label={property.name}
          autoFocus={defaultOpen}
          checked={value === true}
          onChange={(e) => onChange(e.target.checked ? true : null)}
        />
      );
    case 'date':
      return (
        <DateField
          ariaLabel={property.name}
          value={(value as string) ?? null}
          onChange={onChange}
          defaultOpen={defaultOpen}
        />
      );
    case 'select':
    case 'multi_select': {
      const multi = property.type === 'multi_select';
      const sel = multi ? ((value as string[]) ?? []) : value ? [value as string] : [];
      const names = options.filter((o) => sel.includes(o.id));
      return (
        <OptionsPicker
          multiple={multi}
          defaultOpen={defaultOpen}
          ariaLabel={property.name}
          options={options.map((o) => ({
            value: o.id,
            label: o.name,
            icon: <LabelDot color={o.color} />,
          }))}
          selected={sel}
          onSelect={(id) => {
            if (!multi) return onChange(sel.includes(id) ? null : id);
            const next = sel.includes(id) ? sel.filter((x) => x !== id) : [...sel, id];
            onChange(next.length ? next : null);
          }}
          trigger={
            <PropertyButton
              label={names.length ? names.map((o) => o.name).join(', ') : undefined}
              placeholder={t('property.empty')}
            />
          }
        />
      );
    }
    case 'actor':
    case 'multi_actor': {
      const multi = property.type === 'multi_actor';
      const sel = multi ? ((value as string[]) ?? []) : value ? [value as string] : [];
      return (
        <OptionsPicker
          multiple={multi}
          defaultOpen={defaultOpen}
          ariaLabel={property.name}
          options={catalog.members.map((m) => ({
            value: `member:${m.user_id}`,
            label: m.display_name || m.username,
            icon: <ActorFace name={m.display_name || m.username} type="member" id={m.user_id} />,
          }))}
          selected={sel}
          onSelect={(ref) => {
            if (!multi) return onChange(sel.includes(ref) ? null : ref);
            const next = sel.includes(ref) ? sel.filter((x) => x !== ref) : [...sel, ref];
            onChange(next.length ? next : null);
          }}
          trigger={
            <PropertyButton
              label={
                sel.length
                  ? sel.map((r) => catalog.actorName('member', r.split(':')[1])).join(', ')
                  : undefined
              }
              placeholder={t('property.empty')}
            />
          }
        />
      );
    }
    case 'multi_text':
    case 'multi_url':
      return (
        <ListPropertyEditor
          property={property}
          value={value}
          onChange={onChange}
          defaultOpen={defaultOpen}
        />
      );
    default: {
      const shown = draft ?? (value == null ? '' : String(value));
      return (
        <input
          type={property.type === 'number' ? 'number' : property.type === 'url' ? 'url' : 'text'}
          aria-label={property.name}
          autoFocus={defaultOpen}
          placeholder={t('property.empty')}
          className="h-7 w-full min-w-0 rounded-md bg-transparent px-1.5 text-sm hover:bg-[var(--surface-hover)]"
          value={shown}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => draft !== null && textCommit(draft)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
          }}
        />
      );
    }
  }
}
