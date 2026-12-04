/**
 * 列表页共用的工具条与批量操作条（照 Multica 项目 / 小队 / Skills / 自动化列表的 toolbar 与 batch toolbar）：
 * 「筛选」浮层一维一行，点开是这一维的多选（选项后面写这一维里有几条），按钮上写生效了几维、旁边 × 一键清除；
 * 「显示」浮层是排序字段 + 升降序，表格再加列开关（和任务页「显示」同一套开关行）；表头可排序的列点一下按它排、再点换方向。
 * 排序、隐藏的列、筛选按团队空间记在本机（useListView），搜索不记。
 */
import { ArrowDown, ArrowUp, ChevronDown, Filter, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';

import { TeamTip } from './TeamTip';
import { Check, Section } from '../issue-views/DisplayMenu';
import { FilterButton } from '../issue-views/FilterExtras';
import { toggleIn } from '../issue-views/viewConfig';
import { OptionsPicker, type PickerOption } from '../issues/pickers';
import { usePresence } from './motion';

export type SortDir = 'asc' | 'desc';

export interface ListView<S extends string, C extends string> {
  sort: S;
  dir: SortDir;
  hidden: C[];
  /** 每一维选中的值；空数组 = 这一维不筛 */
  filters: Record<string, string[]>;
}

function readView<V extends ListView<string, string>>(key: string, defaults: V): V {
  try {
    const raw = localStorage.getItem(key);
    const saved: Partial<V> = raw ? (JSON.parse(raw) as Partial<V>) : {};
    return { ...defaults, ...saved, filters: { ...defaults.filters, ...saved.filters } };
  } catch {
    return defaults;
  }
}

/** 列表视图偏好：照 Multica 各列表的 view-store（切到别的字段用它的默认方向，表头再点同一列换方向）。 */
export function useListView<S extends string, C extends string, V extends ListView<S, C> = ListView<S, C>>(
  key: string,
  defaults: V,
  defaultDir: Record<S, SortDir>,
  sync?: { value?: V | null; onChange: (value: V) => void; normalize?: (value: V) => V },
) {
  const [view, setView] = useState<V>(() => sync?.normalize?.(readView(key, defaults)) ?? readView(key, defaults));
  const current = useRef(view);
  const normalize = sync?.normalize;
  const onChange = sync?.onChange;
  const remote = sync?.value;
  useEffect(() => {
    const local = readView(key, defaults);
    current.current = normalize?.(local) ?? local;
    setView(current.current);
  }, [key, defaults, normalize]);
  useEffect(() => {
    if (remote == null) return;
    current.current = remote;
    setView(remote);
  }, [key, remote]);
  const update = useCallback(
    (fn: (v: V) => V) => {
      const next = fn(current.current);
      if (next === current.current) return;
      current.current = next;
      setView(next);
      try {
        localStorage.setItem(key, JSON.stringify(next));
      } catch {
        // 存不下只影响下次打开
      }
      onChange?.(next);
    },
    [key, onChange],
  );
  return {
    view,
    update,
    visible: (c: C) => !view.hidden.includes(c),
    setSort: (sort: S) => update((v) => (v.sort === sort ? v : { ...v, sort, dir: defaultDir[sort] })),
    toggleSort: (sort: S) =>
      update((v) =>
        v.sort === sort ? { ...v, dir: v.dir === 'asc' ? 'desc' : 'asc' } : { ...v, sort, dir: defaultDir[sort] },
      ),
    setDir: (dir: SortDir) => update((v) => ({ ...v, dir })),
    toggleColumn: (c: C) => update((v) => ({ ...v, hidden: toggleIn(v.hidden, c) })),
    toggleFilter: (dim: string, value: string) =>
      update((v) => ({ ...v, filters: { ...v.filters, [dim]: toggleIn(v.filters[dim] ?? [], value) } })),
    clearFilters: () => update((v) => ({ ...v, filters: {} })),
  };
}

/** 一行在某一维上的值（多值的如「挂了哪些员工」给数组；没有值给 null） */
export type DimValue<T> = (row: T) => string | string[] | null | undefined;

const valuesOf = (v: string | string[] | null | undefined) => (v == null ? [] : Array.isArray(v) ? v : [v]);

/** 每一维都要命中（维内任一值命中即可），空维不筛。 */
export function filterRows<T>(rows: T[], filters: Record<string, string[]>, dims: Record<string, DimValue<T>>): T[] {
  const active = Object.entries(filters).filter(([k, vs]) => vs.length && dims[k]);
  if (!active.length) return rows;
  return rows.filter((r) => active.every(([k, vs]) => valuesOf(dims[k](r)).some((v) => vs.includes(v))));
}

/** 这一维每个值有几条（筛选选项后面的数字，照 Multica 从未筛的全集算，切一维别的维选项不消失） */
export function countBy<T>(rows: T[], value: DimValue<T>): Map<string, number> {
  const m = new Map<string, number>();
  for (const r of rows) for (const v of valuesOf(value(r))) m.set(v, (m.get(v) ?? 0) + 1);
  return m;
}

/** 按 value 排，相同的按名称；value 为 null 的不论方向都排最后（照 Multica「下次运行」） */
export function sortRows<T>(rows: T[], dir: SortDir, value: (r: T) => string | number | null, name: (r: T) => string): T[] {
  const sign = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const av = value(a);
    const bv = value(b);
    if (av === null || bv === null) return av === bv ? name(a).localeCompare(name(b)) : av === null ? 1 : -1;
    const d = typeof av === 'number' && typeof bv === 'number' ? av - bv : String(av).localeCompare(String(bv));
    return d * sign || name(a).localeCompare(name(b));
  });
}

export interface FilterDim {
  key: string;
  label: string;
  options: PickerOption[];
}

/** 选项后面的条数 */
export const countTrailing = (n: number | undefined) => (
  <span className="shrink-0 text-xs tabular-nums text-[var(--text-tertiary)]">{n ?? 0}</span>
);

export function ListFilterMenu({
  dims,
  filters,
  onToggle,
  onClear,
}: {
  dims: FilterDim[];
  filters: Record<string, string[]>;
  onToggle: (dim: string, value: string) => void;
  onClear: () => void;
}) {
  const { t } = useTranslation('team');
  const active = dims.filter((d) => (filters[d.key] ?? []).length).length;
  return (
    <span className="flex items-center">
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button
            variant="secondary"
            size="sm"
            compact
            aria-label={t('list.filter')}
            className={cn('font-normal', active > 0 && 'text-[var(--text-primary)]')}
          >
            <Filter size={13} />
            {active > 0 ? t('list.filterCount', { count: active }) : t('list.filter')}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent loop align="start" className="z-[10001] flex w-56 flex-col p-1" aria-label={t('list.filter')}>
          {dims.map((d) => {
            const value = filters[d.key] ?? [];
            return (
              <OptionsPicker
                key={d.key}
                multiple
                submenu
                searchable={d.options.length > 8}
                ariaLabel={d.label}
                options={d.options}
                selected={value}
                onSelect={(v) => onToggle(d.key, v)}
                trigger={
                  <button type="button" className="w-full">
                    <FilterButton label={d.label} count={value.length} />
                  </button>
                }
              />
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>
      {active > 0 && (
        <TeamTip text={t('list.clearFilters')}>
          <button
            type="button"
            aria-label={t('list.clearFilters')}
            onClick={onClear}
            className="ml-0.5 rounded-full p-1 text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            <X size={13} />
          </button>
        </TeamTip>
      )}
    </span>
  );
}

export function ListDisplayMenu<S extends string, C extends string>({
  sorts,
  sort,
  dir,
  onSort,
  onDir,
  columns,
  visible,
  onToggleColumn,
}: {
  sorts: { value: S; label: string }[];
  sort: S;
  dir: SortDir;
  onSort: (s: S) => void;
  onDir: (d: SortDir) => void;
  /** 能藏的列（卡片视图不给） */
  columns?: { value: C; label: string }[];
  visible?: (c: C) => boolean;
  onToggleColumn?: (c: C) => void;
}) {
  const { t } = useTranslation('team');
  const Arrow = dir === 'asc' ? ArrowUp : ArrowDown;
  const label = sorts.find((s) => s.value === sort)?.label ?? sort;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <TeamTip text={t('list.display')}>
          <Button variant="secondary" size="sm" compact aria-label={t('list.display')} className="font-normal">
            <Arrow size={13} />
            {label}
          </Button>
        </TeamTip>
      </PopoverTrigger>
      <PopoverContent align="end" className="z-[10001] w-64 p-1" aria-label={t('list.display')}>
        <Section title={t('list.sortBy')}>
          <div className="flex items-center gap-1 px-2 py-1">
            <OptionsPicker
              searchable={false}
              align="start"
              ariaLabel={t('list.sortBy')}
              options={sorts}
              selected={[sort]}
              onSelect={(v) => onSort(v as S)}
              trigger={
                <button
                  type="button"
                  className="flex h-7 min-w-0 flex-1 items-center justify-between gap-1 rounded-md border border-[var(--border-default)] px-2 text-xs hover:bg-[var(--surface-hover)]"
                >
                  <span className="truncate">{label}</span>
                  <ChevronDown className="h-3 w-3 shrink-0 text-[var(--text-tertiary)]" />
                </button>
              }
            />
            <button
              type="button"
              aria-label={t('list.direction')}
              className="flex h-7 shrink-0 items-center gap-1 rounded-md border border-[var(--border-default)] px-2 text-xs hover:bg-[var(--surface-hover)]"
              onClick={() => onDir(dir === 'asc' ? 'desc' : 'asc')}
            >
              <Arrow size={12} />
              {t(`list.${dir}`)}
            </button>
          </div>
        </Section>
        {columns && visible && onToggleColumn && (
          <Section title={t('list.columns')}>
            {columns.map((c) => (
              <Check key={c.value} checked={visible(c.value)} onChange={() => onToggleColumn(c.value)}>
                {c.label}
              </Check>
            ))}
          </Section>
        )}
      </PopoverContent>
    </Popover>
  );
}

/** 可点着排序的表头：当前排序列带箭头，`aria-sort` 跟着方向 */
export function SortTh({
  label,
  active,
  dir,
  onSort,
  className,
}: {
  label: string;
  active: boolean;
  dir: SortDir;
  onSort: () => void;
  className?: string;
}) {
  const Arrow = dir === 'asc' ? ArrowUp : ArrowDown;
  return (
    <th className={className} aria-sort={active ? (dir === 'asc' ? 'ascending' : 'descending') : undefined}>
      <button
        type="button"
        onClick={onSort}
        className={cn('inline-flex items-center gap-1 hover:text-[var(--text-primary)]', active && 'text-[var(--text-primary)]')}
      >
        {label}
        {active && <Arrow size={11} aria-hidden />}
      </button>
    </th>
  );
}

/** 行首 / 表头的勾选框（照 Multica：没勾时悬停整行才露出来） */
export function SelectBox({
  checked,
  indeterminate = false,
  label,
  onChange,
  className,
}: {
  checked: boolean;
  indeterminate?: boolean;
  label: string;
  onChange: () => void;
  className?: string;
}) {
  return (
    <input
      type="checkbox"
      aria-label={label}
      checked={checked}
      ref={(el) => {
        if (el) el.indeterminate = indeterminate && !checked;
      }}
      onClick={(e) => e.stopPropagation()}
      onChange={onChange}
      className={cn(!checked && !indeterminate && 'opacity-0 focus-visible:opacity-100 group-hover:opacity-100', className)}
    />
  );
}

/** 多选：选中集合 + 勾一行 + 全选 / 全不选当前可见的 */
export function useSelection(visibleIds: string[]) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const picked = visibleIds.filter((id) => selected.has(id));
  const all = visibleIds.length > 0 && picked.length === visibleIds.length;
  return {
    selected,
    picked,
    all,
    some: picked.length > 0 && !all,
    toggle: (id: string) =>
      setSelected((prev) => {
        const next = new Set(prev);
        if (!next.delete(id)) next.add(id);
        return next;
      }),
    toggleAll: () => setSelected(all ? new Set() : new Set(visibleIds)),
    clear: () => setSelected(new Set()),
  };
}

/** 多选后浮在列表底部的操作条：「已选 N 项 ×」+ 页面给的按钮 */
export function ListBatchBar({ count, onClear, children }: { count: number; onClear: () => void; children: ReactNode }) {
  const { t } = useTranslation('team');
  // 取消勾选后条先播完退场动画再卸，退场期间「已选 N 项」停在最后一次的数
  const presence = usePresence(count || null);
  if (!presence.value) return null;
  return (
    <div
      role="toolbar"
      aria-label={t('list.selected', { count: presence.value })}
      ref={presence.ref}
      data-state={presence.state}
      onAnimationEnd={presence.onAnimationEnd}
      className="team-rise sticky bottom-4 z-50 mx-auto max-[899px]:bottom-[calc(1rem+var(--chat-launcher-clearance,0px))] flex w-fit items-center gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 py-1.5 shadow-lg"
    >
      <span className="flex items-center gap-1.5 border-r border-[var(--border-default)] pl-1 pr-2 text-13 font-medium">
        {t('list.selected', { count: presence.value })}
        <button type="button" aria-label={t('list.clearSelection')} onClick={onClear} className="rounded p-0.5 hover:bg-[var(--surface-hover)]">
          <X size={13} className="text-muted-foreground" />
        </button>
      </span>
      {children}
    </div>
  );
}
