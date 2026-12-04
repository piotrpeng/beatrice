/**
 * 「显示」菜单（照 Multica issues-header 的 display 面板 + hidden-columns-panel）：
 * 分组（列表 / 看板共用）、表格分组与层级、泳道分组、排序（字段 + 方向）、显示子任务、卡片属性（看板 / 列表 / 泳道）、
 * 隐藏的状态列、表格列。
 */
import { ChevronDown, SlidersVertical } from 'lucide-react';
import { useId, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';

import { TeamTip } from '../components/TeamTip';
import { useIssueCatalog } from '../issues/catalog';
import { StatusIcon } from '../issues/icons';
import { OptionsPicker, useStatusLabel } from '../issues/pickers';
import type { TeamStatus } from '../issues/types';
import type { IssueSort } from '../issues/useIssues';
import { useColumnLabel } from './IssueTableView';
import {
  CARD_PROPS,
  effectiveSort,
  manualIgnored,
  SWIMLANE_GROUPINGS,
  SYSTEM_COLUMNS,
  toggleIn,
  type TableColumn,
  type TableGrouping,
  type ViewConfig,
} from './viewConfig';
import type { BoardGrouping } from '../issues/IssueViews';

const SORTS: IssueSort[] = ['position', 'priority', 'status', 'created_at', 'updated_at', 'due_date', 'start_date', 'title'];

export function Check({
  checked,
  onChange,
  children,
}: {
  checked: boolean;
  onChange: () => void;
  children: ReactNode;
}) {
  const id = useId();
  // 和 Solo 设置页一样：文字在左、开关在右（应用里的开关组件，不用浏览器自带的蓝色复选框）；点整行都能切
  return (
    <label className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-sm hover:bg-[var(--surface-hover)]">
      <span id={id} className="flex min-w-0 flex-1 items-center gap-1.5 truncate">
        {children}
      </span>
      <Switch checked={checked} onCheckedChange={onChange} aria-labelledby={id} />
    </label>
  );
}

/** 一组单选按钮（分组方式） */
function Radios<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-1 px-2 py-1">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          className={cn(
            'h-7 min-w-14 flex-1 truncate rounded-md px-1.5 text-xs',
            value === o.value
              ? 'bg-[var(--surface-chip)] font-medium'
              : 'hover:bg-[var(--surface-hover)]',
          )}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="pb-1">
      <div className="px-2 pb-0.5 pt-1.5 text-xs text-[var(--text-tertiary)]">{title}</div>
      {children}
    </div>
  );
}

export function DisplayMenu({
  config,
  onConfig,
  columns,
  compact = false,
}: {
  config: ViewConfig;
  onConfig: (patch: Partial<ViewConfig>) => void;
  /** 看板 / 列表的状态列（隐藏列设置用） */
  columns: TeamStatus[];
  /** 工具栏放不下时只留图标 */
  compact?: boolean;
}) {
  const { t } = useTranslation('teamIssueViews');
  const ti = useTranslation('teamIssues').t;
  const tvcs = useTranslation('teamVcs').t;
  const catalog = useIssueCatalog();
  const statusLabel = useStatusLabel();
  const sortLabel = (s: string) =>
    s.startsWith('property:') ? (catalog.properties.find((p) => `property:${p.id}` === s)?.name ?? s) : ti(`sort.${s}`);
  const columnLabel = useColumnLabel();
  const sort = effectiveSort(config);
  const manualOff = manualIgnored({ ...config, sort: 'position' });
  const cards = config.mode === 'board' || config.mode === 'list' || config.mode === 'swimlane';
  const allColumns: TableColumn[] = [
    ...SYSTEM_COLUMNS,
    ...catalog.properties.map((p) => `property:${p.id}` as TableColumn),
  ];

  return (
    <Popover>
      <PopoverTrigger asChild>
        <TeamTip text={compact ? t('display.label') : undefined}>
          <button
            type="button"
            aria-label={t('display.label')}
            className="flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs hover:bg-[var(--surface-hover)]"
          >
            <SlidersVertical className="h-3.5 w-3.5" />
            {!compact && t('display.label')}
          </button>
        </TeamTip>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        // 弹层不超出窗口：最高视口高减 24px，也不超过 Radix 给出的向下剩余高度；超出部分在弹层里滚，底部渐隐提示下面还有
        className="z-[10001] w-72 overflow-auto p-1 pb-0"
        style={{ maxHeight: 'min(calc(100vh - 24px), var(--radix-popover-content-available-height))' }}
        collisionPadding={12}
        aria-label={t('display.label')}
      >
        {(config.mode === 'board' || config.mode === 'list') && (
          <Section title={t('display.grouping')}>
            {/* 照 Multica：状态 / 负责人 / 项目，外加单选属性 */}
            <Radios<BoardGrouping>
              label={t('display.grouping')}
              value={config.grouping}
              onChange={(grouping) => onConfig({ grouping })}
              options={[
                ...(['status', 'assignee', 'project'] as const).map((g) => ({
                  value: g,
                  label: t(`display.group.${g}`),
                })),
                ...catalog.properties
                  .filter((p) => p.type === 'select')
                  .map((p) => ({ value: `property:${p.id}` as const, label: p.name })),
              ]}
            />
          </Section>
        )}
        {config.mode === 'table' && (
          <Section title={t('display.tableGrouping')}>
            {/* 照 Multica：不分组 / 状态 / 负责人 / 项目，外加单选和勾选属性 */}
            <Radios<TableGrouping>
              label={t('display.tableGrouping')}
              value={config.table_grouping}
              onChange={(table_grouping) => onConfig({ table_grouping })}
              options={[
                ...(['none', 'status', 'assignee', 'project'] as const).map((g) => ({
                  value: g,
                  label: t(`display.group.${g}`),
                })),
                ...catalog.properties
                  .filter((p) => p.type === 'select' || p.type === 'checkbox')
                  .map((p) => ({ value: `property:${p.id}` as const, label: p.name })),
              ]}
            />
            <Check
              checked={config.table_hierarchy}
              onChange={() => onConfig({ table_hierarchy: !config.table_hierarchy })}
            >
              <span title={t('display.hierarchyHint')}>{t('display.hierarchy')}</span>
            </Check>
          </Section>
        )}
        {config.mode === 'swimlane' && (
          <Section title={t('display.swimlane')}>
            <div
              role="radiogroup"
              aria-label={t('display.swimlane')}
              className="flex gap-1 px-2 py-1"
            >
              {SWIMLANE_GROUPINGS.map((g) => (
                <button
                  key={g}
                  type="button"
                  role="radio"
                  aria-checked={config.swimlane === g}
                  className={cn(
                    'h-7 flex-1 rounded-md text-xs',
                    config.swimlane === g
                      ? 'bg-[var(--surface-chip)] font-medium'
                      : 'hover:bg-[var(--surface-hover)]',
                  )}
                  onClick={() => onConfig({ swimlane: g })}
                >
                  {t(`swimlane.by.${g}`)}
                </button>
              ))}
            </div>
          </Section>
        )}
        <Section title={ti('sort.label')}>
          <div className="flex items-center gap-1 px-2 py-1">
            <OptionsPicker
              searchable={false}
              align="start"
              ariaLabel={ti('sort.label')}
              options={[
                // 照 Multica sortOptionsForView：不按状态分组时没有「手动」，选着「手动」的显示实际用的「创建时间」；
                // 存的还是「手动」，切回按状态分组照旧（分组和排序分开存，见 effectiveSort）
                ...SORTS.filter((s) => s !== 'position' || !manualOff).map((s) => ({ value: s, label: ti(`sort.${s}`) })),
                ...catalog.properties.map((p) => ({ value: `property:${p.id}`, label: p.name, group: t('sort.properties') })),
              ]}
              selected={[sort.sort]}
              // 从显示着的「创建时间 降序」换别的字段时方向跟着显示的走
              onSelect={(v) => onConfig({ sort: v as IssueSort, direction: sort.direction })}
              trigger={
                <button
                  type="button"
                  className="flex h-7 min-w-0 flex-1 items-center justify-between gap-1 rounded-md border border-[var(--border-default)] px-2 text-xs hover:bg-[var(--surface-hover)]"
                >
                  <span className="truncate">{sortLabel(sort.sort)}</span>
                  <ChevronDown className="h-3 w-3 shrink-0 text-[var(--text-tertiary)]" />
                </button>
              }
            />
            {sort.sort !== 'position' && (
              <button
                type="button"
                aria-label={ti('sort.direction')}
                className="h-7 shrink-0 rounded-md border border-[var(--border-default)] px-2 text-xs hover:bg-[var(--surface-hover)]"
                onClick={() => onConfig({ sort: sort.sort, direction: sort.direction === 'desc' ? 'asc' : 'desc' })}
              >
                {ti(`sort.${sort.direction}`)}
              </button>
            )}
          </div>
        </Section>
        <Check
          checked={config.show_sub_issues}
          onChange={() => onConfig({ show_sub_issues: !config.show_sub_issues })}
        >
          {t('display.showSubIssues')}
        </Check>
        {config.mode === 'board' && (
          <Check checked={!!config.collapse_empty} onChange={() => onConfig({ collapse_empty: !config.collapse_empty })}>
            {t('display.collapseEmpty')}
          </Check>
        )}
        {config.mode === 'table' && (
          <Section title={t('display.columns')}>
            {allColumns.map((col) => (
              <Check
                key={col}
                checked={config.columns.includes(col)}
                onChange={() =>
                  col !== 'title' && onConfig({ columns: toggleIn(config.columns, col) })
                }
              >
                {columnLabel(col)}
              </Check>
            ))}
          </Section>
        )}
        {cards && (
          <Section title={config.mode === 'list' ? t('display.rowProperties') : t('display.cardProperties')}>
            {CARD_PROPS.filter(
              (k) => config.mode === 'board' || config.mode === 'swimlane' || k !== 'description',
            ).map((k) => (
              <Check
                key={k}
                checked={config.card[k]}
                onChange={() => onConfig({ card: { ...config.card, [k]: !config.card[k] } })}
              >
                {k === 'pullRequests' ? tvcs('pr.title') : t(`card.${k}`)}
              </Check>
            ))}
            {catalog.properties.map((p) => (
              <Check
                key={p.id}
                checked={config.card_property_ids.includes(p.id)}
                onChange={() =>
                  onConfig({ card_property_ids: toggleIn(config.card_property_ids, p.id) })
                }
              >
                {p.name}
              </Check>
            ))}
          </Section>
        )}
        {(cards || config.mode === 'table') && (
          <Section title={config.mode === 'board' || config.mode === 'swimlane' ? t('display.hiddenColumns') : t('display.shownStatuses')}>
            {columns.map((s) => (
              <Check
                key={s.key}
                checked={!config.hidden_statuses.includes(s.key)}
                onChange={() =>
                  onConfig({ hidden_statuses: toggleIn(config.hidden_statuses, s.key) })
                }
              >
                <StatusIcon status={s} />
                {statusLabel(s)}
              </Check>
            ))}
          </Section>
        )}
        <div className="pointer-events-none sticky bottom-0 -mx-1 h-6 bg-[linear-gradient(to_top,hsl(var(--popover)),transparent)]" aria-hidden />
      </PopoverContent>
    </Popover>
  );
}
