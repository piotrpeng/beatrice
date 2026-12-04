/**
 * 自动化列表（照 Multica autopilots-page）：页头照 Solo 自动化页（⚡、大标题、「共 N 条」、右侧深色「新建自动化」）；
 * 页签「自动化 | 唤醒」；表格放在 Solo 设置卡片里：名称 | 执行者（小头像）| 触发器 | 模式 | 状态 | 上次运行 | 下次运行 | 创建者 | 创建时间。
 * 触发器列写类型和人话（「时间表 · 每年 1 月 1 日 09:00」），状态列是可直接切换的开关 + 带颜色的「启用 / 已暂停」，
 * 时间列是「10月26日 05:49」短格式；「上次运行」取最近一次尝试（重试过的按重试算），前面是状态点（完成绿、失败红、跳过灰），
 * 失败写「失败 · 10月26日 07:09」、悬停（应用内提示）给中文原因，还在跑的是蓝色转圈「运行中」；点了去它建的任务（仅运行的去详情的运行历史）。
 * 窗口窄于 1100（Team 共用的 useNarrowWindow）时只留 名称 | 状态开关 | 下次运行，名称下面第二行小字写「执行者 · 时间表」，
 * 上次失败再在后面写红字「失败 · 10月26日 07:09」（不被前面的省略号挤掉）；单元格不折行，放不下用省略号。
 * 页头「新建自动化」一直在；没有自动化时再给 6 个模板和「从空白开始」。收到 `autopilot:*` / `reset` 重取。「唤醒」页签是 `wakeups/WorkspaceWakeups`，
 * 自动化的状态范围和数量在页头下拉，唤醒总数在唤醒页头。
 * 工具条照 Multica autopilot-list-toolbar：按执行者 / 创建者 / 模式 / 触发器类型筛选，「显示」里排序和列开关，表头也能点着排；
 * 加载中画表格骨架；加载失败是红字原因 + 「重试」（不再误报「还没有自动化」）；只有成功返回 0 条才是空状态。
 * 每行末尾悬停出现「⋯」（菜单开着时常亮），右键行弹同一份菜单：暂停 / 恢复、删除（二次确认），没写权限的行没有；
 * 照 Multica autopilot-list-actions，它的「在新标签页打开」没做（Team 没有标签页，见 ADR-0025）。
 * 名称格最前面是勾选框（不单占一列），勾选后底部浮条照 Multica autopilot-list-actions「暂停」「恢复」「删除」，逐条调单条接口，没写权限的跳过。
 */
import { useQuery } from '@tanstack/react-query';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ChevronDown, MoreHorizontal, Pause, Play, Plus, Trash2, Zap } from 'lucide-react';
import { useCallback, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';

import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { TeamTip } from '../components/TeamTip';
import { teamApi } from '../api';
import { AutopilotDialog, TemplateGrid, usePickerData, type Template } from '../autopilots/AutopilotDialog';
import {
  autopilotErrorText,
  autopilotPath,
  failureText,
  formatShortDateTime,
  RUN_DOT,
  scheduleSummary,
  STATUS_TEXT,
  type Autopilot,
} from '../autopilots/autopilotData';
import {
  countBy,
  countTrailing,
  filterRows,
  ListBatchBar,
  ListDisplayMenu,
  ListFilterMenu,
  SelectBox,
  sortRows,
  SortTh,
  useListView,
  useSelection,
  type ListView,
} from '../components/ListToolbar';
import { useContextMenu } from '../components/contextMenu';
import { NoMatches } from '../inbox/EmptyState';
import { LoadFailed, SkeletonRows } from '../components/LoadStates';
import { TeamPage } from '../components/TeamPage';
import { savedScrollOffset, useListScrollRestore } from '../components/scrollRestore';
import { ActorAvatar } from '../avatar/ActorAvatar';
import { teamPath, useTeamSpaceId } from '../nav';
import { InstallFromTemplateButton } from '../templates/InstallFromTemplate';
import { teamQueryClient } from '../query/client';
import { autopilotKeys, autopilotListOptions } from '../query/pageQueries';
import { useSpace } from '../spaces/useSpace';
import { useNarrowWindow } from '../useNarrowWindow';
import { useEmployees } from '../squads/squadData';
import { WorkspaceWakeups } from '../wakeups/WorkspaceWakeups';

type Tab = 'autopilots' | 'wakeups';
type Col = 'name' | 'assignee' | 'trigger' | 'mode' | 'status' | 'lastRun' | 'nextRun' | 'creator' | 'created';

/** 时间列按「2027年1月1日 09:00」的宽度给 */
const COL_WIDTH: Record<Exclude<Col, 'name'>, number> = {
  assignee: 160, trigger: 200, mode: 80, status: 100, lastRun: 170, nextRun: 140, creator: 100, created: 140,
};
const ALL_COLS: Col[] = ['name', 'assignee', 'trigger', 'mode', 'status', 'lastRun', 'nextRun', 'creator', 'created'];
/** 窄窗口：名称（第二行写执行者 · 时间表）占大半，状态只留开关 */
const NARROW_COLS: Col[] = ['name', 'status', 'nextRun'];
const NARROW_WIDTH: Partial<Record<Col, number>> = { status: 64 };
/** 最后一格右端留给悬停的「⋯」 */
const MENU_WIDTH = 32;

type Scope = 'all' | 'active' | 'paused';
type SortField = 'name' | 'lastRun' | 'nextRun' | 'created';
type HideCol = Exclude<Col, 'name' | 'status'>;
const SORTS: SortField[] = ['name', 'lastRun', 'nextRun', 'created'];
const HIDEABLE: HideCol[] = ['assignee', 'trigger', 'lastRun', 'nextRun', 'mode', 'creator', 'created'];
/** 照 Multica AUTOPILOT_SORT_DEFAULT_DIRECTION；默认显示的列沿用改版前的表格（Multica 默认藏起模式、创建者、创建时间） */
const SORT_DIR = { name: 'asc', lastRun: 'desc', nextRun: 'asc', created: 'desc' } as const;
const DEFAULT_VIEW: ListView<SortField, HideCol> & { scope: Scope } = { sort: 'lastRun', dir: 'desc', hidden: [], filters: {}, scope: 'all' };
const time = (v: string | null) => (v ? Date.parse(v) : null);
/** 没跑过的当最早；没有下次运行的不论方向都排最后（照 Multica） */
const sortValue = (field: SortField) => (a: Autopilot): string | number | null =>
  field === 'lastRun' ? (time(a.last_run_at) ?? 0) : field === 'nextRun' ? time(a.next_run_at) : field === 'created' ? Date.parse(a.created_at) : a.title;
const DIMS = {
  assignee: (a: Autopilot) => `${a.assignee_type}:${a.assignee_id}`,
  creator: (a: Autopilot) => a.created_by,
  mode: (a: Autopilot) => a.execution_mode,
  trigger: (a: Autopilot) => [...new Set(a.triggers.map((tr) => tr.kind))],
};

/** 表格行固定高度（窄窗口名称格两行也放得下） */
const ROW_HEIGHT = 56;

export function AutopilotsPage() {
  const { t, i18n } = useTranslation('teamAutopilots');
  const { t: tRuns } = useTranslation('teamRuns');
  const tl = useTranslation('team').t;
  const navigate = useNavigate();
  const spaceId = useTeamSpaceId();
  const [params, setParams] = useSearchParams();
  const tab: Tab = params.get('tab') === 'wakeups' ? 'wakeups' : 'autopilots';
  const { space, members } = useSpace(spaceId);
  const employees = useEmployees(spaceId);
  const pickers = usePickerData(spaceId, employees, members, space?.name);
  const query = useQuery(autopilotListOptions(spaceId), teamQueryClient);
  const rows: Autopilot[] | null = query.data ?? null;
  /** 第一次加载失败的原因（已经有列表时重取失败不换掉列表） */
  const loadError = rows === null && query.error ? autopilotErrorText(t, query.error) : null;
  const setRows = useCallback(
    (update: (list: Autopilot[] | undefined) => Autopilot[] | undefined) =>
      void teamQueryClient.setQueryData<Autopilot[]>(autopilotKeys.list(spaceId), update),
    [spaceId],
  );
  // 行上右键弹「⋯」那份菜单：整张表一份，记住右键的是哪一条
  const ctx = useContextMenu();
  const [menuId, setMenuId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<{ template: Template | null } | null>(null);
  const [wakeupCount, setWakeupCount] = useState<number | null>(null);
  const narrow = useNarrowWindow();
  const { confirm } = useConfirmDialog();
  const list = useListView<SortField, HideCol, typeof DEFAULT_VIEW>(`team.autopilots.view.${spaceId}`, DEFAULT_VIEW, SORT_DIR);
  const { view } = list;
  const scopeCounts = useMemo(() => {
    const c = { all: 0, active: 0, paused: 0 };
    for (const a of rows ?? []) {
      c.all += 1;
      if (a.status === 'active' || a.status === 'paused') c[a.status] += 1;
    }
    return c;
  }, [rows]);
  // 筛选选项从当前范围里没筛的那些算（照 Multica）
  const scopeRows = useMemo(() => (rows ?? []).filter((a) => view.scope === 'all' || a.status === view.scope), [rows, view.scope]);
  const shown = useMemo(
    () => sortRows(filterRows(scopeRows, view.filters, DIMS), view.dir, sortValue(view.sort), (a) => a.title),
    [scopeRows, view.filters, view.sort, view.dir],
  );
  const filterDims = useMemo(() => {
    const assignees = countBy(scopeRows, DIMS.assignee);
    const creators = countBy(scopeRows, DIMS.creator);
    const modes = countBy(scopeRows, DIMS.mode);
    const triggers = countBy(scopeRows, DIMS.trigger);
    return [
      {
        key: 'assignee',
        label: t('table.assignee'),
        options: [...assignees].map(([key, n]) => {
          const a = scopeRows.find((x) => DIMS.assignee(x) === key)!;
          return { value: key, label: a.assignee_name, icon: <ActorAvatar name={a.assignee_name} type={a.assignee_type} id={a.assignee_id} />, trailing: countTrailing(n) };
        }),
      },
      {
        key: 'creator',
        label: t('table.creator'),
        options: [...creators].map(([id, n]) => {
          const name = scopeRows.find((x) => x.created_by === id)?.creator_name || id;
          return { value: id, label: name, icon: <ActorAvatar name={name} type="member" id={id} />, trailing: countTrailing(n) };
        }),
      },
      { key: 'mode', label: t('table.mode'), options: [...modes].map(([m, n]) => ({ value: m, label: t(`mode.${m}`), trailing: countTrailing(n) })) },
      { key: 'trigger', label: t('table.trigger'), options: [...triggers].map(([k, n]) => ({ value: k, label: t(`triggerKind.${k}`), trailing: countTrailing(n) })) },
    ].filter((d) => d.options.length > 0);
  }, [scopeRows, t]);
  // 行高固定，只渲染可视区附近的行（自动化多到几百条时不卡）
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollKey = `autopilots:${spaceId}:${view.scope}`;
  const virtual = useVirtualizer({
    count: shown.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 10,
    initialOffset: () => savedScrollOffset(scrollKey),
  });
  const attachScroll = useListScrollRestore(scrollKey, scrollRef, tab === 'autopilots' && shown.length > 0);
  const virtualRows = virtual.getVirtualItems();
  const padTop = virtualRows.length > 0 ? virtualRows[0].start : 0;
  const padBottom = virtual.getTotalSize() - (virtualRows.at(-1)?.end ?? 0);
  const sel = useSelection(shown.map((a) => a.id));
  const picked = shown.filter((a) => sel.selected.has(a.id));
  const writable = picked.filter((a) => a.can_write !== false);

  /** 改完让自动化列表和详情一起重取 */
  const load = useCallback(() => void teamQueryClient.invalidateQueries({ queryKey: autopilotKeys.all(spaceId) }), [spaceId]);

  const open = (id: string) => navigate(teamPath(spaceId, `autopilots/${id}`));
  /** 上次运行：建了任务去任务，否则去详情并滚到运行历史 */
  const openLastRun = (a: Autopilot) => (a.last_run_issue_id
    ? navigate(teamPath(spaceId, `issues/${a.last_run_issue_id}`))
    : navigate(teamPath(spaceId, `autopilots/${a.id}`), { state: { focus: 'history' } }));
  const lastFailed = (a: Autopilot) => a.last_run_status === 'failed';
  const lastRunTip = (a: Autopilot) => (lastFailed(a)
    ? failureText(t, tRuns, a.last_run_failure_code, a.last_run_failure_reason) || t('runStatus.failed')
    : a.last_run_status ? t(`runStatus.${a.last_run_status}`) : '');
  /** 「上次运行」：状态点 + 时间，失败写「失败 · 10月26日 07:09」、悬停给中文原因（也放进 aria-description），点了去任务 / 运行历史 */
  const lastRunCell = (a: Autopilot) => {
    if (!a.last_run_at) return '--';
    const time = formatShortDateTime(a.last_run_at, i18n.language);
    const tip = a.last_run_active ? t('runStatus.running') : lastRunTip(a);
    return (
      <TeamTip text={tip || null}>
        <button type="button" aria-description={tip || undefined} data-last-run={a.last_run_status ?? ''}
          data-last-run-active={a.last_run_active || undefined}
          onClick={(e) => {
            e.stopPropagation();
            openLastRun(a);
          }}
          className="flex max-w-full items-center gap-1.5 rounded hover:underline">
          {a.last_run_active
            ? <Spinner size={10} className="text-[var(--msg-link)]" />
            : <span aria-hidden className={cn('h-2 w-2 shrink-0 rounded-full', RUN_DOT[a.last_run_status ?? ''] ?? 'bg-[var(--text-secondary)]')} />}
          <span className={cn('truncate', lastFailed(a) && 'text-[var(--error-fg)]', a.last_run_active && 'text-[var(--msg-link)]')}>
            {lastFailed(a) ? `${t('runStatus.failed')} · ${time}` : a.last_run_active ? `${t('runStatus.running')} · ${time}` : time}
          </span>
        </button>
      </TeamTip>
    );
  };
  const setStatus = async (a: Autopilot, active: boolean) => {
    setRows((list) => list?.map((x) => (x.id === a.id ? { ...x, status: active ? 'active' : 'paused' } : x)));
    try {
      await teamApi.patch(autopilotPath(a.id), { status: active ? 'active' : 'paused' });
      toast.success(active ? t('detail.resumed') : t('detail.paused'));
    } catch (error) {
      toast.error(autopilotErrorText(t, error));
    }
    load();
  };
  /** 批量暂停 / 恢复：照 Multica useSetStatus 逐条改，已是目标状态的跳过 */
  const setPickedStatus = async (status: 'active' | 'paused') => {
    let failed = 0;
    for (const a of writable) {
      if (a.status !== status) await teamApi.patch(autopilotPath(a.id), { status }).catch(() => failed++);
    }
    if (failed) toast.error(t('batch.partial', { failed }));
    else toast.success(status === 'active' ? t('batch.resumed') : t('batch.paused'));
    load();
  };
  const removePicked = async () => {
    const count = writable.length;
    const ok = await confirm({
      title: t('batch.deleteTitle', { count }),
      description: t('batch.deleteDescription', { count }),
      confirmText: t('detail.deleteConfirm'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
    let failed = 0;
    for (const a of writable) await teamApi.del(autopilotPath(a.id)).catch(() => failed++);
    if (failed) toast.error(t('batch.partial', { failed }));
    else toast.success(t('batch.deleted', { count }));
    sel.clear();
    load();
  };
  /** 行菜单的「删除」：和详情页同一句确认 */
  const removeOne = async (a: Autopilot) => {
    const ok = await confirm({
      title: t('detail.deleteTitle'),
      description: t('detail.deleteDescription', { title: a.title }),
      confirmText: t('detail.deleteConfirm'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
    try {
      await teamApi.del(autopilotPath(a.id));
      toast.success(t('detail.deleted'));
      sel.clear();
    } catch (error) {
      toast.error(autopilotErrorText(t, error));
    }
    load();
  };
  /** 行菜单（悬停的「⋯」和右键共用）：暂停 / 恢复、删除；归档的只能删 */
  const rowItems = (a: Autopilot) => (
    <>
      {a.status === 'active' && (
        <DropdownMenuItem onSelect={() => void setStatus(a, false)}>
          <Pause size={14} />{t('batch.pause')}
        </DropdownMenuItem>
      )}
      {a.status === 'paused' && (
        <DropdownMenuItem onSelect={() => void setStatus(a, true)}>
          <Play size={14} />{t('batch.resume')}
        </DropdownMenuItem>
      )}
      {(a.status === 'active' || a.status === 'paused') && <DropdownMenuSeparator />}
      <DropdownMenuItem className="text-[var(--error-fg)]" onSelect={() => void removeOne(a)}>
        <Trash2 size={14} />{t('batch.delete')}
      </DropdownMenuItem>
    </>
  );
  const triggerParts = (a: Autopilot) => {
    const kinds = [...new Set(a.triggers.map((tr) => t(`triggerKind.${tr.kind}`)))].join(' · ');
    const schedule = a.triggers.find((tr) => tr.kind === 'schedule');
    return { kinds, summary: schedule ? scheduleSummary(t, schedule.cron_expression, null) : '' };
  };
  /** 窄窗口名称下的第二行：有时间表写人话，否则写触发器类型 */
  const triggerLine = (a: Autopilot) => {
    if (!a.triggers.length) return t('page.noTrigger');
    const { kinds, summary } = triggerParts(a);
    return summary || kinds;
  };
  const triggerCell = (a: Autopilot) => {
    if (!a.triggers.length) return <span className="text-muted-foreground">{t('page.noTrigger')}</span>;
    const { kinds, summary } = triggerParts(a);
    return (
      <span className="flex min-w-0 items-center gap-1.5" title={summary || undefined}>
        <span className="shrink-0">{kinds}</span>
        {summary && <span className="min-w-0 truncate text-muted-foreground">{summary}</span>}
      </span>
    );
  };

  const empty = rows !== null && rows.length === 0;
  const loading = rows === null;
  const cols = (narrow ? NARROW_COLS : ALL_COLS).filter((c) => c === 'name' || c === 'status' || list.visible(c));
  const sortable = (c: Col): c is SortField => (SORTS as string[]).includes(c);
  const filtered = Object.values(view.filters).some((v) => v.length > 0);
  const colWidth = (c: Exclude<Col, 'name'>) => (narrow ? NARROW_WIDTH[c] : undefined) ?? COL_WIDTH[c];
  const minWidth = cols.reduce((sum, c) => sum + (c === 'name' ? (narrow ? 220 : 160) : colWidth(c)), MENU_WIDTH);
  const lastCol = cols[cols.length - 1];
  const assigneeText = (a: Autopilot) => (
    <>
      {a.assignee_name}
      {a.assignee_type === 'squad' && <span className="ml-1 text-11 text-muted-foreground">{t('page.squadTag')}</span>}
    </>
  );
  const scopeTitle = (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button type="button" aria-label={t('page.scope')} className="flex min-w-0 items-center gap-1.5 rounded px-1.5 py-1 hover:bg-sidebar-item-hover [-webkit-app-region:no-drag]">
          <span className="truncate">{t(`page.scopes.${view.scope}`)}</span>
          <ChevronDown className="size-3 shrink-0" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-44">
        <DropdownMenuRadioGroup value={view.scope} onValueChange={(scope) => list.update((v) => ({ ...v, scope: scope as Scope }))}>
          {(['all', 'active', 'paused'] as const).map((scope) => (
            <DropdownMenuRadioItem key={scope} value={scope}>
              <span className="flex-1">{t(`page.scopes.${scope}`)}</span>
              <span className="ml-3 tabular-nums text-muted-foreground">{scopeCounts[scope]}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
  const td = 'truncate whitespace-nowrap px-3 py-2.5';
  const newButton = (
    <div className="flex items-center gap-2">
      {tab === 'autopilots' && <InstallFromTemplateButton spaceId={spaceId} />}
      <Button variant="cta" size="md" compact onClick={() => setDialog({ template: null })}>
        <Plus className="h-3.5 w-3.5" />
        {t('page.new')}
      </Button>
    </div>
  );

  return (
    <TeamPage headerVariant="list"
      title={tab === 'autopilots' ? scopeTitle : t('page.tabWakeups')}
      icon={Zap}
      count={tab === 'wakeups' && wakeupCount != null ? t('page.count', { count: wakeupCount }) : undefined}
      actions={newButton}
    >
      <div className="flex h-full flex-col gap-3 px-6 py-4">
        <SegmentedControl
          aria-label={t('page.tabs')}
          value={tab}
          onValueChange={(next: Tab) => setParams(next === 'wakeups' ? { tab: 'wakeups' } : {}, { replace: true })}
          options={[
            { value: 'autopilots', label: t('page.tabAutopilots') },
            { value: 'wakeups', label: t('page.tabWakeups') },
          ]}
          className="self-start"
        />
        {tab === 'wakeups' ? (
          <WorkspaceWakeups onTotal={setWakeupCount} />
        ) : loading ? (
          loadError
            ? <LoadFailed message={loadError} onRetry={() => void query.refetch()} />
            : <SkeletonRows rows={6} />
        ) : empty ? (
          <div className="flex flex-col items-center px-5 py-12">
            <Zap className="mb-3 h-10 w-10 text-muted-foreground" />
            <p className="text-14">{t('page.emptyTitle')}</p>
            <TemplateGrid className="mt-6 max-w-3xl" onPick={(tpl) => setDialog({ template: tpl })} />
            <Button variant="cta" size="md" compact className="mt-4" onClick={() => setDialog({ template: null })}>
              <Plus className="h-3.5 w-3.5" />{t('page.startBlank')}
            </Button>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              {filtered && (
                <span className="text-xs tabular-nums text-muted-foreground" title={tl('list.resultTitle')}>
                  {tl('list.resultCount', { shown: shown.length, total: scopeRows.length })}
                </span>
              )}
              <div className="ml-auto flex items-center gap-1">
                <ListFilterMenu dims={filterDims} filters={view.filters} onToggle={list.toggleFilter} onClear={list.clearFilters} />
                <ListDisplayMenu<SortField, HideCol>
                  sorts={SORTS.map((f) => ({ value: f, label: t(`table.${f}`) }))}
                  sort={view.sort}
                  dir={view.dir}
                  onSort={list.setSort}
                  onDir={list.setDir}
                  columns={HIDEABLE.map((c) => ({ value: c, label: t(`table.${c}`) }))}
                  visible={list.visible}
                  onToggleColumn={list.toggleColumn}
                />
              </div>
            </div>
            {shown.length === 0 ? (
              <NoMatches
                title={t('page.noMatch')}
                hasFilters={filtered || view.scope !== 'all'}
                onReset={() => list.update((v) => ({ ...v, scope: 'all', filters: {} }))}
              />
            ) : (
              <div ref={attachScroll} className={cn(SETTINGS_CARD_CLASS, 'min-h-0 overflow-auto')}>
                <table className="w-full table-fixed" style={{ minWidth }}>
                  <colgroup>
                    {cols.map((c) => <col key={c} style={c === 'name' ? undefined : { width: colWidth(c) + (c === lastCol ? MENU_WIDTH : 0) }} />)}
                  </colgroup>
                  <thead>
                    <tr className="group border-b border-[var(--settings-theme-card-border)] text-left text-12 text-muted-foreground">
                      {cols.map((c) => {
                        const cls = 'truncate whitespace-nowrap px-3 py-2 font-normal';
                        const head = sortable(c)
                          ? <SortTh key={c} className={cls} label={t(`table.${c}`)} active={view.sort === c} dir={view.dir} onSort={() => list.toggleSort(c)} />
                          : <th key={c} className={cls}>{t(`table.${c}`)}</th>;
                        if (c !== 'name') return head;
                        // 勾选框放在名称格里，不单占一列
                        return (
                          <th key={c} className={cls} aria-sort={view.sort === 'name' ? (view.dir === 'asc' ? 'ascending' : 'descending') : undefined}>
                            <span className="flex items-center gap-2">
                              <SelectBox checked={sel.all} indeterminate={sel.some} label={tl('list.selectAll')} onChange={sel.toggleAll} />
                              <button type="button" onClick={() => list.toggleSort('name')} className="hover:text-[var(--text-primary)]">
                                {t('table.name')}
                              </button>
                            </span>
                          </th>
                        );
                      })}
                    </tr>
                  </thead>
                  <tbody>
                    {padTop > 0 && <tr aria-hidden style={{ height: padTop }}><td colSpan={cols.length} /></tr>}
                    {virtualRows.map((v) => {
                      const a = shown[v.index];
                      const box = (
                        <span className="inline-flex shrink-0" onClick={(e) => e.stopPropagation()}>
                          <SelectBox checked={sel.selected.has(a.id)} label={tl('list.select', { name: a.title })} onChange={() => sel.toggle(a.id)} />
                        </span>
                      );
                      const cell: Record<Col, React.ReactNode> = {
                        name: (
                          <span className="flex min-w-0 items-center gap-2">
                            {box}
                            {narrow ? (
                              <span className="flex min-w-0 flex-col">
                                <span className="truncate font-medium" title={a.title}>{a.title}</span>
                                <span className="flex min-w-0 items-center gap-1 text-12 text-muted-foreground">
                                  <span className="truncate">{assigneeText(a)} · {triggerLine(a)}</span>
                                  {/* 窄窗口没有「上次运行」列：上次失败写在这一行最后，不被前面的省略号挤掉 */}
                                  {lastFailed(a) && <span className="flex shrink-0 items-center gap-1">·{lastRunCell(a)}</span>}
                                </span>
                              </span>
                            ) : <span className="truncate font-medium" title={a.title}>{a.title}</span>}
                          </span>
                        ),
                        assignee: (
                          <span className="flex min-w-0 items-center gap-1.5" title={a.assignee_name}>
                            <ActorAvatar name={a.assignee_name} type={a.assignee_type} id={a.assignee_id} hoverCard />
                            <span className="min-w-0 truncate">{assigneeText(a)}</span>
                          </span>
                        ),
                        trigger: triggerCell(a),
                        mode: t(`mode.${a.execution_mode}`),
                        status: (
                          <span className="flex items-center gap-2">
                            {a.status !== 'archived' && (
                              // 开关在可点的行里：点它只切状态，不进详情
                              <span className="inline-flex" onClick={(e) => e.stopPropagation()}>
                                <Switch checked={a.status === 'active'} disabled={!a.can_write}
                                  aria-label={t('page.toggleStatus', { title: a.title })}
                                  onCheckedChange={(on: boolean) => void setStatus(a, on)} />
                              </span>
                            )}
                            {(!narrow || a.status === 'archived') && (
                              <span className={STATUS_TEXT[a.status] ?? 'text-muted-foreground'}>{t(`status.${a.status}`)}</span>
                            )}
                          </span>
                        ),
                        lastRun: lastRunCell(a),
                        nextRun: a.next_run_at ? formatShortDateTime(a.next_run_at, i18n.language) : '--',
                        creator: a.creator_name,
                        created: formatShortDateTime(a.created_at, i18n.language),
                      };
                      return (
                        <tr key={a.id} style={{ height: ROW_HEIGHT }} onClick={() => open(a.id)}
                          onContextMenu={a.can_write !== false ? (e) => {
                            setMenuId(a.id);
                            ctx.onContextMenu(e);
                          } : undefined}
                          className="group cursor-pointer border-b border-[var(--settings-theme-card-border)] text-13 last:border-b-0 hover:bg-[var(--surface-hover)]">
                          {cols.map((c) => (
                            <td key={c} className={cn(td, ['lastRun', 'nextRun', 'created'].includes(c) && 'text-12 text-muted-foreground',
                              ['mode', 'creator'].includes(c) && 'text-12', c === lastCol && 'relative')}
                              style={c === lastCol ? { paddingRight: MENU_WIDTH } : undefined}>
                              {cell[c]}
                              {c === lastCol && a.can_write !== false && (
                                // 菜单按钮叠在最后一格的右端，不单占一列
                                <span className="absolute right-1.5 top-1/2 -translate-y-1/2" onClick={(e) => e.stopPropagation()}>
                                  <DropdownMenu>
                                    <DropdownMenuTrigger asChild>
                                      <button type="button" aria-label={t('page.rowMenu', { title: a.title })}
                                        className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-[var(--surface-hover)] group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:bg-[var(--surface-hover)] data-[state=open]:opacity-100">
                                        <MoreHorizontal size={16} />
                                      </button>
                                    </DropdownMenuTrigger>
                                    <DropdownMenuContent align="end" className="min-w-40">{rowItems(a)}</DropdownMenuContent>
                                  </DropdownMenu>
                                </span>
                              )}
                            </td>
                          ))}
                        </tr>
                      );
                    })}
                    {padBottom > 0 && <tr aria-hidden style={{ height: padBottom }}><td colSpan={cols.length} /></tr>}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
        {tab === 'autopilots' && (
          <ListBatchBar count={picked.length} onClear={sel.clear}>
            {writable.some((a) => a.status === 'active') && (
              <Button size="sm" variant="secondary" tone="quiet" onClick={() => void setPickedStatus('paused')}>
                <Pause size={14} />
                {t('batch.pause')}
              </Button>
            )}
            {writable.some((a) => a.status === 'paused') && (
              <Button size="sm" variant="secondary" tone="quiet" onClick={() => void setPickedStatus('active')}>
                <Play size={14} />
                {t('batch.resume')}
              </Button>
            )}
            <TeamTip text={writable.length === 0 ? t('batch.noWrite') : null}>
              <span className="inline-flex">
                <Button size="sm" variant="secondary" tone="quiet" className="text-[var(--error-fg)]" disabled={writable.length === 0}
                  onClick={() => void removePicked()}>
                  <Trash2 size={14} />
                  {t('batch.delete')}
                </Button>
              </span>
            </TeamTip>
          </ListBatchBar>
        )}
      </div>
      {(() => {
        const row = rows?.find((a) => a.id === menuId);
        return row && ctx.menu(rowItems(row));
      })()}
      <AutopilotDialog
        open={dialog !== null}
        onOpenChange={(next) => !next && setDialog(null)}
        spaceId={spaceId}
        data={pickers}
        template={dialog?.template ?? null}
        onSaved={(a) => {
          toast.success(t('dialog.created'));
          open(a.id);
        }}
      />
    </TeamPage>
  );
}
