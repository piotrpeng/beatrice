/**
 * 数字员工列表（照 Multica agents-page）：页头照 Solo 自动化页（图标、大标题、个数、右侧「新建数字员工」）；
 * 范围（我的 / 全部 / 已归档）、搜索（名称 / 描述 / 所有者，支持拼音全拼、首字母）、引擎 / 谁能用 / 所有者 / 模型筛选胶囊、「显示」（排序、列显隐）；
 * 选「我的」清空筛选，在「我的」里加筛选就切到「全部」（照 Multica）。表格放在 Solo 设置页那种卡片里，
 * 每行勾选框 + 头像 + 名称、工作负载（已归档的写「—」）、所有者、引擎 / 模型、谁能用、最近活跃、近 30 天运行数、近 7 天走势、创建时间（默认隐藏）、行菜单；
 * 名称 / 最近活跃 / 运行次数 / 创建时间的表头点了排序。列多了卡片里横向滚动；窄了只留名称、工作负载、引擎，「⋯」始终在最右。
 * 勾选后底部浮出批量归档 / 恢复。页头个数跟当前范围走。
 * 一个都没有时是图标 + 一句话 + 「新建数字员工」。`?new` 时是新建页（CreateEmployeePage）。
 */
import { useVirtualizer } from '@tanstack/react-virtual';
import { ArrowDown, ArrowUp, Bot, Plus, Search } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';

import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { cn } from '@/lib/utils';

import { useContextMenu } from '../components/contextMenu';
import { LoadFailed, SkeletonRows } from '../components/LoadStates';
import { TeamPage } from '../components/TeamPage';
import { savedScrollOffset, useListScrollRestore } from '../components/scrollRestore';
import { ActorFace } from '../avatar/ActorAvatar';
import { ACCESS_LEVELS, AccessBadge, EmployeeMenu, FilterMenu, WORKLOAD_DOT, WorkloadBadge, useEmployeeActions } from '../employees/EmployeeBits';
import {
  COLUMN_KEYS,
  EMPTY_FILTERS,
  lastActiveDays,
  loadView,
  matchesSearch,
  saveView,
  SORT_DEFAULT,
  sortRows,
  useEmployeeStats,
  type ColumnKey,
  type ListFilters,
  type ListRow,
  type ListView,
  type SortField,
} from '../employees/activity';
import { EmployeeBatchBar, ListDisplayMenu, MultiFilterMenu, Sparkline } from '../employees/EmployeeListControls';
import { ENGINE_LABEL, ENGINES, workloadOf, type Access, type Engine, type TeamEmployee } from '../employees/types';
import { useEmployees } from '../employees/useEmployees';
import { EmptyState, NoMatches } from '../inbox/EmptyState';
import { EmployeeHoverCard } from '../members/MemberBits';
import { teamPath, useTeamSpaceId } from '../nav';
import { InstallFromTemplateButton } from '../templates/InstallFromTemplate';
import { CreateEmployeePage } from './CreateEmployeePage';

type Scope = 'mine' | 'all' | 'archived';

/** 卡片宽度不到这个值时只留名称、工作负载、引擎 */
const WIDE_TABLE = 760;
/** 各列宽度（照 Multica COLUMN_WIDTHS）；名称列至少 200px、和引擎列分剩下的，放不下时卡片里横向滚动 */
const COLUMN_PX: Record<ColumnKey, number> = { workload: 104, owner: 120, engine: 140, access: 100, lastActive: 88, runs: 64, activity: 72, created: 96 };
const track = (k: ColumnKey) => (k === 'engine' ? `minmax(${COLUMN_PX[k]}px,1fr)` : `${COLUMN_PX[k]}px`);
/** 行高固定（名称 + 描述两行），只渲染可视区附近的行 */
const ROW_HEIGHT = 56;
const NARROW_COLUMNS: ColumnKey[] = ['workload', 'engine'];
const EMPTY_WEEK = Array.from({ length: 7 }, () => ({ total: 0, failed: 0, completed: 0, cancelled: 0 }));
const SORTABLE: Partial<Record<ColumnKey | 'name', SortField>> = { name: 'name', lastActive: 'lastActive', runs: 'runs', created: 'created' };

function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(Number.POSITIVE_INFINITY);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return { ref, width };
}

export function EmployeesPage() {
  const [params] = useSearchParams();
  return params.has('new') ? <CreateEmployeePage /> : <EmployeeList />;
}

function EmployeeList() {
  const { t, i18n } = useTranslation('teamEmployees');
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const { employees, activeRuns, loaded, error, refresh } = useEmployees(spaceId);
  const { activity, runCounts } = useEmployeeStats(spaceId);
  const actions = useEmployeeActions(spaceId, refresh);
  // 行上右键弹「⋯」那份菜单：整张表一份，记住右键的是哪位
  const ctx = useContextMenu();
  const [menuId, setMenuId] = useState<string | null>(null);
  const [params, setParams] = useSearchParams();
  const scopeParam = params.get('scope');
  const scope: Scope = scopeParam === 'all' || scopeParam === 'archived' ? scopeParam : 'mine';
  const setScopeRaw = (next: Scope) => setParams((current) => {
    if (next === 'mine') current.delete('scope');
    else current.set('scope', next);
    return current;
  }, { replace: true });
  const [search, setSearch] = useState('');
  const [filters, setFilters] = useState<ListFilters>(EMPTY_FILTERS);
  const [view, setViewRaw] = useState<ListView>(() => loadView(spaceId));
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const { ref, width } = useWidth();
  const wide = width >= WIDE_TABLE;

  useEffect(() => setViewRaw(loadView(spaceId)), [spaceId]);
  const setView = (next: ListView) => {
    setViewRaw(next);
    saveView(spaceId, next);
  };
  // 照 Multica：「我的」是不带筛选的个人视图，进「我的」清空筛选；在「我的」里加筛选就切到「全部」
  const setScope = (next: Scope) => {
    setScopeRaw(next);
    setSelected(new Set());
    if (next === 'mine') setFilters(EMPTY_FILTERS);
  };
  const patchFilters = (patch: Partial<ListFilters>) => {
    setFilters((f) => ({ ...f, ...patch }));
    if (scope === 'mine') setScopeRaw('all');
  };
  const toggleIn = (key: 'owners' | 'models', v: string) =>
    patchFilters({ [key]: filters[key].includes(v) ? filters[key].filter((x) => x !== v) : [...filters[key], v] });

  const counts = useMemo(() => {
    const c = { mine: 0, all: 0, archived: 0 };
    for (const e of employees) {
      if (e.archived_at) c.archived += 1;
      else {
        c.all += 1;
        if (e.is_owner) c.mine += 1;
      }
    }
    return c;
  }, [employees]);

  /** 当前范围里的全部员工（筛选项和个数从这里数，选了一项其它项不会消失） */
  const scoped = useMemo(
    () => employees.filter((e) => (scope === 'archived' ? e.archived_at : !e.archived_at && (scope !== 'mine' || e.is_owner))),
    [employees, scope],
  );
  const tally = (key: (e: TeamEmployee) => string, label: (e: TeamEmployee) => string) => {
    const m = new Map<string, { value: string; label: string; count: number }>();
    for (const e of scoped) {
      const k = key(e);
      if (!k) continue;
      const o = m.get(k) ?? { value: k, label: label(e), count: 0 };
      o.count += 1;
      m.set(k, o);
    }
    return [...m.values()];
  };
  const ownerOptions = tally((e) => e.owner_id, (e) => e.owner_name);
  const modelOptions = tally((e) => e.model, (e) => e.model);

  const rows = useMemo<ListRow[]>(() => {
    const kept = scoped.filter(
      (e) =>
        (!filters.engine || e.engine === filters.engine) &&
        (!filters.access || e.access === filters.access) &&
        (!filters.owners.length || filters.owners.includes(e.owner_id)) &&
        (!filters.models.length || filters.models.includes(e.model)) &&
        matchesSearch(e, search),
    );
    const list = kept.map((e) => {
      const a = activity.get(e.id);
      return { employee: e, activity: a, runCount: runCounts.get(e.id) ?? 0, lastActive: lastActiveDays(a) };
    });
    return sortRows(list, view.sortField, view.sortDirection);
  }, [scoped, filters, search, activity, runCounts, view.sortField, view.sortDirection]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollKey = `employees:${spaceId}:${scope}`;
  const virtual = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 10,
    initialOffset: () => savedScrollOffset(scrollKey),
  });
  const attachScroll = useListScrollRestore(scrollKey, scrollRef, loaded && rows.length > 0);
  const virtualRows = virtual.getVirtualItems();
  const padTop = virtualRows.length > 0 ? virtualRows[0].start : 0;
  const padBottom = virtual.getTotalSize() - (virtualRows.at(-1)?.end ?? 0);

  const open = (id: string) => navigate(teamPath(spaceId, `employees/${id}`), { state: { employeeListScope: scope } });
  const create = () => navigate(`${teamPath(spaceId, 'employees')}?new=1`);
  // 取失败时 employees 也是空的：别当成「还没有数字员工」，整张表换成失败态和「重试」
  const failed = Boolean(error) && employees.length === 0;
  const empty = loaded && !failed && employees.length === 0;
  const query = search.trim();
  const hasFilters = Boolean(filters.engine || filters.access || filters.owners.length || filters.models.length);
  /** 照 Multica no_matches：按「已归档 × 搜索词 × 筛选」选文案，搜索词原样回显；「我的」本身也算筛选 */
  const noMatchText = scope === 'archived'
    ? query ? t('noMatches.archivedQuery', { query }) : t('noMatches.archivedNone')
    : query ? t(hasFilters ? 'noMatches.queryFiltered' : 'noMatches.query', { query }) : t('noMatches.filtered');
  const columns = (wide ? COLUMN_KEYS : NARROW_COLUMNS).filter((k) => !view.hidden.includes(k));
  // 左右内边距 32 + 勾选框 16 + 名称 200 + 「⋯」32 + 各列 + 列间距 12
  const grid: CSSProperties = {
    gridTemplateColumns: [wide && '16px', 'minmax(200px,2fr)', ...columns.map(track), '32px'].filter(Boolean).join(' '),
    minWidth: wide ? 32 + 16 + 200 + 32 + columns.reduce((n, k) => n + COLUMN_PX[k], 0) + 12 * (columns.length + 2) : undefined,
  };
  const picked = rows.filter((r) => selected.has(r.employee.id)).map((r) => r.employee);
  const allPicked = rows.length > 0 && picked.length === rows.length;
  const toggle = (id: string) =>
    setSelected((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const newButton = (
    <div className="flex items-center gap-2">
      <InstallFromTemplateButton spaceId={spaceId} />
      <Button variant="cta" size="md" compact onClick={create}>
        <Plus className="h-3.5 w-3.5" />
        {t('new')}
      </Button>
    </div>
  );
  const header = (key: ColumnKey | 'name', label: ReactNode, right = false) => {
    const field = SORTABLE[key];
    const on = field && view.sortField === field;
    return (
      <span
        key={key}
        role="columnheader"
        aria-sort={on ? (view.sortDirection === 'asc' ? 'ascending' : 'descending') : undefined}
        className={cn('flex min-w-0', right && 'justify-end')}
      >
        {field ? (
          <button
            type="button"
            className="inline-flex min-w-0 items-center gap-1 hover:text-[var(--text-primary)]"
            onClick={() =>
              setView(
                on
                  ? { ...view, sortDirection: view.sortDirection === 'asc' ? 'desc' : 'asc' }
                  : { ...view, sortField: field, sortDirection: SORT_DEFAULT[field] },
              )
            }
          >
            <span className="truncate">{label}</span>
            {on && (view.sortDirection === 'asc' ? <ArrowUp size={11} /> : <ArrowDown size={11} />)}
          </button>
        ) : (
          <span className="truncate">{label}</span>
        )}
      </span>
    );
  };
  const cell = (key: ColumnKey, row: ListRow): ReactNode => {
    const e = row.employee;
    switch (key) {
      case 'workload':
        return e.archived_at ? <span className="text-xs text-[var(--text-tertiary)]">—</span> : <WorkloadBadge {...workloadOf(activeRuns, e.id)} />;
      case 'owner':
        return (
          <span className="flex min-w-0 items-center gap-1.5">
            <ActorFace type="member" id={e.owner_id} name={e.owner_name} size="xs" />
            <span className="truncate text-xs text-[var(--text-secondary)]" title={e.owner_name}>
              {e.owner_name}
            </span>
          </span>
        );
      case 'engine':
        return (
          <span className="truncate text-xs text-[var(--text-secondary)]" title={`${ENGINE_LABEL[e.engine]}${e.model ? ` · ${e.model}` : ''}`}>
            {ENGINE_LABEL[e.engine]}
            {e.model && ` · ${e.model}`}
          </span>
        );
      case 'access':
        return <AccessBadge access={e.access} />;
      case 'lastActive':
        return (
          <span className="truncate whitespace-nowrap text-xs tabular-nums text-[var(--text-secondary)]">
            {/* 已归档的也写「30 天内无活动」：「—」留给工作负载列（D-345） */}
            {row.lastActive === null
              ? t('lastActive.none')
              : row.lastActive === 0
                ? t('lastActive.today')
                : t('lastActive.daysAgo', { count: row.lastActive })}
          </span>
        );
      case 'runs':
        return <span className="w-full text-right font-mono text-xs tabular-nums text-[var(--text-secondary)]">{row.runCount.toLocaleString(i18n.language)}</span>;
      case 'activity':
        return <Sparkline buckets={(row.activity?.buckets ?? EMPTY_WEEK).slice(-7)} />;
      case 'created':
        return (
          <span className="whitespace-nowrap text-xs tabular-nums text-[var(--text-secondary)]">
            {new Date(e.created_at).toLocaleDateString(i18n.language)}
          </span>
        );
    }
  };

  return (
    <TeamPage headerVariant="list" title={t('title')} icon={Bot} count={loaded ? t('count', { count: counts[scope] }) : undefined} actions={!empty && newButton}>
      <div ref={ref} className="relative flex h-full flex-col gap-3 px-6 py-4">
        {empty ? (
          <EmptyState icon={Bot} title={t('emptyTitle')} action={newButton} />
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <SegmentedControl<Scope>
                aria-label={t('scope.label')}
                role="tablist"
                value={scope}
                height={32}
                optionHeight={26}
                options={(['mine', 'all', 'archived'] as Scope[]).map((s) => ({
                  value: s,
                  label: `${t(`scope.${s}`)} ${counts[s]}`,
                }))}
                onValueChange={setScope}
              />
              <FilterMenu<Engine>
                label={t('filter.engine')}
                allLabel={t('filter.anyEngine')}
                value={filters.engine}
                options={ENGINES.map((e) => ({ value: e, label: ENGINE_LABEL[e] }))}
                onChange={(engine) => patchFilters({ engine })}
              />
              <FilterMenu<Access>
                label={t('filter.access')}
                allLabel={t('filter.anyAccess')}
                value={filters.access}
                options={ACCESS_LEVELS.map((a) => ({ value: a, label: t(`access.${a}`) }))}
                onChange={(access) => patchFilters({ access })}
              />
              <MultiFilterMenu label={t('filter.owner')} value={filters.owners} options={ownerOptions.map((o) => ({ ...o, icon: <ActorFace type="member" id={o.value} name={o.label} /> }))} onToggle={(v) => toggleIn('owners', v)} />
              {modelOptions.length > 0 && (
                <MultiFilterMenu label={t('filter.model')} value={filters.models} options={modelOptions} onToggle={(v) => toggleIn('models', v)} />
              )}
              <div className="ml-auto flex max-w-full items-center gap-2">
                <ListDisplayMenu view={view} onChange={setView} />
                <div className="w-64 max-w-full">
                  <Input
                    size="sm"
                    value={search}
                    onChange={setSearch}
                    placeholder={t('search')}
                    ariaLabel={t('search')}
                    trailing={<Search size={13} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--text-tertiary)]" />}
                  />
                </div>
              </div>
            </div>

            <div ref={attachScroll} role="table" aria-label={t('title')} className={cn(SETTINGS_CARD_CLASS, 'min-h-0 overflow-auto')}>
              <div
                role="row"
                style={grid}
                className="group/header sticky top-0 z-10 grid items-center gap-3 border-b bg-inherit border-[var(--settings-theme-card-border)] px-4 py-2 text-xs text-[var(--text-secondary)]"
              >
                {wide && (
                  <span role="columnheader" className="flex">
                    <input
                      type="checkbox"
                      aria-label={t('batch.selectAll')}
                      className={cn(!selected.size && 'opacity-0 focus:opacity-100 group-hover/header:opacity-100')}
                      checked={allPicked}
                      onChange={() => setSelected(allPicked ? new Set() : new Set(rows.map((r) => r.employee.id)))}
                    />
                  </span>
                )}
                {header('name', t('columns.employee'))}
                {columns.map((k) => header(k, t(`columns.${k}`), k === 'runs'))}
                <span />
              </div>
              {failed ? (
                <LoadFailed title={t('list.loadFailedTitle')} message={error || t('list.loadFailedDefault')} onRetry={refresh} />
              ) : (
                !loaded && <SkeletonRows rows={5} />
              )}
              {padTop > 0 && <div aria-hidden style={{ height: padTop }} />}
              {virtualRows.map((v) => {
                const row = rows[v.index];
                const e = row.employee;
                const on = selected.has(e.id);
                return (
                  <div
                    key={e.id}
                    role="row"
                    tabIndex={0}
                    style={{ ...grid, height: ROW_HEIGHT }}
                    onClick={() => open(e.id)}
                    onKeyDown={(ev) => ev.target === ev.currentTarget && ev.key === 'Enter' && open(e.id)}
                    onContextMenu={(ev) => {
                      setMenuId(e.id);
                      ctx.onContextMenu(ev);
                    }}
                    className={cn(
                      'group grid cursor-pointer items-center gap-3 border-b border-[var(--settings-theme-card-border)] px-4 hover:bg-[var(--surface-hover)]',
                      on && 'bg-[var(--surface-hover)]',
                    )}
                  >
                    {wide && (
                      <span role="cell" className="flex" onClick={(ev) => ev.stopPropagation()}>
                        <input
                          type="checkbox"
                          aria-label={t('batch.select', { name: e.name })}
                          className={cn(!on && 'opacity-0 focus:opacity-100 group-hover:opacity-100')}
                          checked={on}
                          onChange={() => toggle(e.id)}
                        />
                      </span>
                    )}
                    <span role="cell" className="flex min-w-0 items-center gap-2.5">
                      <EmployeeHoverCard employeeId={e.id}>
                        {/* 状态点在头像右下角（照 Multica showStatusDot）；已归档的头像置灰、没有状态点 */}
                        <span className="relative inline-flex shrink-0">
                          <span className={cn('inline-flex', e.archived_at && 'opacity-50 grayscale')}>
                            <ActorFace size="lg" type="employee" id={e.id} name={e.name} />
                          </span>
                          {!e.archived_at && (
                            <span
                              aria-hidden
                              data-avatar-status={workloadOf(activeRuns, e.id).state}
                              className={cn(
                                'absolute -bottom-0.5 -right-0.5 size-2 rounded-full border border-[var(--surface-elevated)]',
                                WORKLOAD_DOT[workloadOf(activeRuns, e.id).state],
                              )}
                            />
                          )}
                        </span>
                      </EmployeeHoverCard>
                      <span className="flex min-w-0 flex-col">
                        <span
                          className={cn(
                            'flex min-w-0 items-center gap-1.5 text-sm',
                            e.archived_at ? 'text-[var(--text-secondary)]' : 'text-[var(--text-primary)]',
                          )}
                        >
                          <span className="truncate" title={e.name}>
                            {e.name}
                          </span>
                          {e.archived_at && (
                            <span className="shrink-0 rounded bg-[var(--surface-chip)] px-1 text-10 text-[var(--text-secondary)]">
                              {t('archived')}
                            </span>
                          )}
                        </span>
                        {e.description && (
                          <span className="truncate text-xs text-[var(--text-secondary)]" title={e.description}>
                            {e.description}
                          </span>
                        )}
                      </span>
                    </span>
                    {columns.map((k) => (
                      <span key={k} role="cell" data-column={k} className="flex min-w-0">
                        {cell(k, row)}
                      </span>
                    ))}
                    <span role="cell" className="flex justify-end">
                      <EmployeeMenu employee={e} actions={actions} workload={workloadOf(activeRuns, e.id)} onEdit={() => actions.settings(e)} />
                    </span>
                  </div>
                );
              })}
              {padBottom > 0 && <div aria-hidden style={{ height: padBottom }} />}
              {loaded && !failed && rows.length === 0 && (
                <NoMatches
                  title={t('noMatches.title')}
                  hint={noMatchText}
                  hasFilters={hasFilters}
                  hasSearch={query !== ''}
                  onReset={() => {
                    setSearch('');
                    setFilters(EMPTY_FILTERS);
                  }}
                />
              )}
            </div>
            {(() => {
              const employee = rows.find((r) => r.employee.id === menuId)?.employee;
              return employee && <EmployeeMenu employee={employee} actions={actions} workload={workloadOf(activeRuns, employee.id)} ctx={ctx}
                onEdit={() => actions.settings(employee)} />;
            })()}
            <EmployeeBatchBar selected={picked} onClear={() => setSelected(new Set())} onDone={refresh} />
          </>
        )}
      </div>
    </TeamPage>
  );
}
