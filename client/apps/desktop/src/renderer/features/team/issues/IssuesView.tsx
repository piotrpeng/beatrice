/**
 * 任务页主体：一行工具栏（照 Multica issues-header：左边「全部 / 成员 / 数字员工」、
 * 搜索（放大镜，点开或按 / 原地展开）、运行状态胶囊「1 工作中 · 1 失败」（只数当前列表，点开列出是谁在做哪条、哪条失败了）；右边「筛选」（状态 / 优先级 / 负责人 / 创建者 / 项目 /
 * 标签 / 日期 / 属性都在浮层里）、显示、带文字的视图下拉「看板 ▾」（下面是保存的视图「全部任务 / 个人 / 团队」，最底下「保存当前视图…」
 * 「管理视图…」；选中保存的视图时按钮上写视图名）；一行放不下时筛选、显示、视图下拉只留图标）、筛选条、视图本身（列表 / 看板 / 表格 / 泳道 / 甘特）、
 * 被隐藏状态的提示、多选批量操作。卡片 / 行上的「运行失败」点开是那次运行的执行记录。
 * 任务页、我的任务、项目详情、数字员工详情「工作」页签共用（项目详情传 fixed={{ project: [id] }}，员工传 fixed 负责人 / 创建者并且 listOnly；
 * 只有任务页传 savedViews 开视图条）。fixed 里定死的负责人 / 创建者不再出现在筛选里，定死了负责人或创建者也不出「全部 / 成员 / 数字员工」。
 * 项目详情（限定一个项目）另有工具栏「工作流」菜单（完整流程、切换工作流）和看板状态列列头的「交给谁」（照 Multica）。
 * 看板、列表按组分页：每组先取 50 条、滚到底加载更多，组的条数按服务端全量算；表格、泳道、甘特一次最多 500 条。
 * 显示配置见 issue-views/viewConfig.ts，存 localStorage；选中保存的视图时以视图的配置为准、改了可再保存。
 * 进任务详情再返回时滚回原来的位置（照 Multica list-view，按视图和显示方式分别记；看板各列自己的竖向滚动不记）。
 * Shift+点击任务或在任务上按空格：右侧浮出任务预览（issues/peek，照 Multica side peek）；设置里选了「悬浮预览」时普通点击也是预览。
 */
import { ChartGantt, ChevronDown, Filter, KanbanSquare, List, ListTodo, Plus, Rows3, Search, Table2 } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';

import { useAuth } from '@/contexts/AuthContext';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError } from '../api';
import { LoadFailed, Skeleton } from '../components/LoadStates';
import { useScrollCaptureRef, useScrollRestore } from '../components/scrollRestore';
import { TeamTip } from '../components/TeamTip';
import { EmptyState, NoMatches } from '../inbox/EmptyState';
import { BatchToolbar, useBatchContextMenu } from '../issue-views/BatchToolbar';
import { DisplayMenu } from '../issue-views/DisplayMenu';
import { ArchivedFilterMenu, DateFilterMenu, FilterButton, FilterChipsBar, PropertyFilterMenu, RunsChip, SubscribedFilterMenu } from '../issue-views/FilterExtras';
import { IssueGanttView } from '../issue-views/IssueGanttView';
import { IssueSwimlaneView } from '../issue-views/IssueSwimlaneView';
import { IssueTableView } from '../issue-views/IssueTableView';
import { ManageViewsDialog, type SavedView, SavedViewItems, SaveViewDialog, useSavedViews, ViewActions } from '../issue-views/SavedViews';
import {
  activeDimensions,
  configToFilters,
  DEFAULT_CONFIG,
  effectiveSort,
  loadConfig,
  normalizeConfig,
  sameConfig,
  saveConfig,
  toggleIn,
  type ReadState,
  type ScopeTab,
  type ViewConfig,
  type ViewFilters,
  type ViewMode,
} from '../issue-views/viewConfig';
import { teamPath } from '../nav';
import { PROJECT_STATUSES } from '../projects/model';
import { ProjectStatusIcon } from '../projects/pickers';
import { useTeamShortcut } from '../useTeamShortcut';
import { useIssueStatuses } from '../workflows/useIssueStatuses';
import { ColumnHandoff } from '../workflows/ColumnHandoff';
import { canEditWorkflow } from '../workflows/model';
import { WorkflowHandoffConfirm } from '../workflows/WorkflowHandoffConfirm';
import { useIssueCatalog } from './catalog';
import { groupStatuses, PriorityIcon, StatusIcon } from './icons';
import { IssueBoardView, IssueListView } from './IssueViews';
import { ActorFace } from '../avatar/ActorAvatar';
import { type HandoffChoice, LabelDot, OptionsPicker, PRIORITIES, type PickerOption, useStatusLabel } from './pickers';
import { useScrollParent } from '../components/motion';
import { IssueScrollParentContext } from './virtual';
import { IssuePeekHost, useIssuePeek, useIssuePeekClick } from './peek';
import { issueOpeningSummary } from './detail/IssueDetailSkeleton';
import type { TeamIssue, TeamRun } from './types';
import { executionActors } from './executionActors';
import { type IssueFilters, type MyIssuesScope, useFailedRuns, useIssueFacets, useIssues, useWorkingRuns } from './useIssues';
import { useUpdateIssue } from './useUpdateIssue';

// 执行记录弹窗连带 Solo 的消息组件，点「运行失败」时才加载
const RunTranscriptDialog = lazy(() => import('./detail/ExecutionLog').then((m) => ({ default: m.RunTranscriptDialog })));

const MODE_ICONS: Record<ViewMode, typeof List> = { board: KanbanSquare, list: List, table: Table2, swimlane: Rows3, gantt: ChartGantt };

/**
 * 视图下拉（照 Multica 的「Board ▾」）：按钮写着当前视图（选中保存的视图时是「视图名 · 看板」），点开选列表 / 看板 / 表格 / 泳道 / 甘特；
 * 任务页下面再列保存的视图（有才出），最底下始终有「保存当前视图…」，有保存的视图时再加「管理视图…」。
 */
/** 引用永远不变、调用时总走最新一次渲染的函数：往 memo 过的行 / 卡片里传，它们才不会因为父组件重渲染而重画 */
function useStable<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const ref = useRef(fn);
  ref.current = fn;
  return useCallback((...args: A) => ref.current(...args), []);
}

function ViewMenu({
  mode,
  onMode,
  compact,
  saved,
  onSaveView,
  onManage,
}: {
  mode: ViewMode;
  onMode: (m: ViewMode) => void;
  compact: boolean;
  /** 保存的视图（只有任务页给） */
  saved?: { views: SavedView[]; active: SavedView | null; onSelect: (id: string | null) => void };
  onSaveView?: () => void;
  onManage?: () => void;
}) {
  const { t } = useTranslation('teamIssues');
  const tv = useTranslation('teamIssueViews').t;
  const label = (v: ViewMode) => (v === 'list' || v === 'board' ? t(`view.${v}`) : tv(`mode.${v}`));
  const Icon = MODE_ICONS[mode];
  const name = `${t('view.label')}：${label(mode)}`;
  const text = saved?.active ? `${saved.active.name} · ${label(mode)}` : label(mode);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <TeamTip text={compact || saved?.active ? text : undefined}>
          <button
            type="button"
            aria-label={name}
            className="flex h-7 min-w-0 shrink-0 items-center gap-1 rounded-md border border-[var(--border-default)] px-2 text-xs hover:bg-[var(--surface-hover)]"
          >
            <Icon className="h-3.5 w-3.5 shrink-0" />
            {!compact && <span className="max-w-48 truncate">{text}</span>}
            <ChevronDown className="h-3 w-3 text-[var(--text-tertiary)]" />
          </button>
        </TeamTip>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="z-[10001] w-56">
        <DropdownMenuRadioGroup value={mode} onValueChange={(v) => onMode(v as ViewMode)}>
          {(Object.keys(MODE_ICONS) as ViewMode[]).map((v) => {
            const ItemIcon = MODE_ICONS[v];
            return (
              <DropdownMenuRadioItem key={v} value={v}>
                <ItemIcon className="mr-2 h-3.5 w-3.5 text-[var(--text-tertiary)]" aria-hidden />
                {label(v)}
              </DropdownMenuRadioItem>
            );
          })}
        </DropdownMenuRadioGroup>
        {saved && <SavedViewItems views={saved.views} activeId={saved.active?.id ?? null} onSelect={saved.onSelect} />}
        {(onSaveView || onManage) && <DropdownMenuSeparator />}
        {onSaveView && <DropdownMenuItem onSelect={onSaveView}>{tv('saveViewMenu')}</DropdownMenuItem>}
        {onManage && <DropdownMenuItem onSelect={onManage}>{tv('manageMenu')}</DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * 工具栏一行放不下就收起（返回 true）。`ref` 是左边那组（展开时不换行、溢出裁掉），量它溢出了多少；
 * 记下整行（它的父元素，宽度不随收起变）展开要多宽，整行够宽了再展开。每次渲染和整行尺寸变化时都量一次。
 */
function useCompactToolbar(ref: RefObject<HTMLElement | null>): boolean {
  const [compact, setCompact] = useState(false);
  const need = useRef(0);
  const check = useRef(() => {});
  check.current = () => {
    const el = ref.current;
    const row = el?.parentElement;
    if (!el || !row) return;
    if (!compact && el.scrollWidth > el.clientWidth + 1) {
      need.current = row.clientWidth + el.scrollWidth - el.clientWidth;
      setCompact(true);
    } else if (compact && row.clientWidth >= need.current) setCompact(false);
  };
  useLayoutEffect(() => check.current());
  useEffect(() => {
    const row = ref.current?.parentElement;
    if (!row || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => check.current());
    ro.observe(row);
    return () => ro.disconnect();
  }, [ref]);
  return compact;
}

/** 筛选项右边的任务数；读屏读选项名时不带它（数字在悬停提示里） */
function FacetCount({ n, title }: { n: number; title: string }) {
  return (
    <span className="shrink-0 tabular-nums text-xs text-[var(--text-tertiary)]" title={title} aria-hidden data-testid="facet-count">
      {n}
    </span>
  );
}

function MultiFilter({
  label,
  options,
  value,
  onChange,
  counts,
  wrapLabels,
}: {
  label: string;
  options: PickerOption[];
  value: string[];
  onChange: (v: string[]) => void;
  /** 每个选项当前命中的任务数（服务端 issues/facets：其它条件生效、本维度除外）；没取到不显示 */
  counts?: Record<string, number> | null;
  /** 项目筛选：名字在下拉里换行显示、不截断 */
  wrapLabels?: boolean;
}) {
  const tv = useTranslation('teamIssueViews').t;
  return (
    <OptionsPicker
      multiple
      submenu
      wrapLabels={wrapLabels}
      ariaLabel={label}
      options={counts ? options.map((o) => ({ ...o, trailing: <FacetCount n={counts[o.value] ?? 0} title={tv('filter.issueCount', { count: counts[o.value] ?? 0 })} /> })) : options}
      selected={value}
      onSelect={(v) => onChange(value.includes(v) ? value.filter((x) => x !== v) : [...value, v])}
      trigger={
        <button type="button" className="w-full">
          <FilterButton label={label} count={value.length} />
        </button>
      }
    />
  );
}

/** 首次加载的占位（照 Multica IssueSurfaceSkeleton）：列表 4 条矮行，其余按看板 5 列各两张卡；表格自己在网格里画占位行 */
function IssuesSkeleton({ list }: { list: boolean }) {
  const { t } = useTranslation('team');
  if (list) {
    return (
      <div role="status" aria-label={t('state.loading')} className="flex flex-col gap-1 p-2">
        {Array.from({ length: 4 }, (_, i) => (
          <Skeleton key={i} className="h-10 w-full rounded-lg" />
        ))}
      </div>
    );
  }
  return (
    <div role="status" aria-label={t('state.loading')} className="flex h-full gap-4 overflow-x-auto p-4">
      {Array.from({ length: 5 }, (_, i) => (
        <div key={i} className="flex min-w-52 flex-1 flex-col gap-2">
          <Skeleton className="h-4 w-20" />
          <Skeleton className="h-24 w-full rounded-lg" />
          <Skeleton className="h-24 w-full rounded-lg" />
        </div>
      ))}
    </div>
  );
}

export function IssuesView({
  spaceId,
  scope,
  fixed,
  toolbarExtra,
  savedViews = false,
  empty,
  onCreate,
  onTotal,
  onRefreshing,
  highlightId,
  storageKey,
  defaultMode,
  transientFilters,
  listOnly = false,
}: {
  spaceId: string;
  scope?: MyIssuesScope;
  fixed?: Partial<IssueFilters>;
  toolbarExtra?: ReactNode;
  /** 一个任务都没有（且没筛选）时显示的空状态；不给就是图标 + 一句话（给了 onCreate 再带「新建任务」） */
  empty?: ReactNode;
  /** 给了就在列表组标题、看板列头放「+」，空状态带「新建任务」：在那一组里新建（预填组的值） */
  onCreate?: (defaults: Record<string, unknown>) => void;
  /** 给了就把条数交给页面显示在标题旁（工具栏不再显示）：是当前视图实际显示的条数，不含被隐藏的状态 */
  onTotal?: (shown: number) => void;
  /** 给了就把「有数据、正在后台重取」交给页面：标题图标转圈用（首次加载画骨架，不算） */
  onRefreshing?: (refreshing: boolean) => void;
  /** 刚建好的任务：滚到它并短暂高亮 */
  highlightId?: string | null;
  /** 开视图条（保存的视图）；选中的视图 id 在地址的 `?view=` 上（侧栏置顶的视图也走它） */
  savedViews?: boolean;
  /** 显示配置单独存一份（项目详情按项目存，不和任务页互相改） */
  storageKey?: string;
  /** 还没存过配置时的视图（项目详情默认看板，照 Multica） */
  defaultMode?: ViewMode;
  transientFilters?: ViewFilters;
  /** 只有列表、不出视图下拉（照 Multica ActorIssuesPanel modes={["list"]}） */
  listOnly?: boolean;
}) {
  const { t } = useTranslation('teamIssues');
  const tv = useTranslation('teamIssueViews').t;
  const tProject = useTranslation('teamProjects').t;
  const navigate = useNavigate();
  const location = useLocation();
  const { dataOwnerId, user } = useAuth();
  const viewerId = dataOwnerId ?? user?.id ?? null;
  const catalog = useIssueCatalog();
  const statusLabel = useStatusLabel();
  const update = useUpdateIssue(spaceId);
  const viewKey = storageKey ?? `team.issues.view.${spaceId}${scope ? `.${scope}` : ''}`;
  const [config, setConfig] = useState<ViewConfig>(() => {
    const c = loadConfig(viewKey);
    if (transientFilters) return { ...c, mode: 'list', tab: 'all', show_sub_issues: true, filters: transientFilters, hidden_statuses: [] };
    if (listOnly) return { ...c, mode: 'list' };
    return c === DEFAULT_CONFIG && defaultMode ? { ...c, mode: defaultMode } : c;
  });
  const [search, setSearch] = useState('');
  /** 搜索平时只是个放大镜，点开（或按 /）原地展开成输入框；有搜索词时一直展开 */
  const [searchOpen, setSearchOpen] = useState(false);
  // 不在输入框里时按 /（「应用设置 → 键盘快捷键」可改）；有弹窗 / 浮层开着时不抢
  useTeamShortcut('team-search-issues', () => setSearchOpen(true));
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const compact = useCompactToolbar(toolbarRef);
  const [q, setQ] = useState('');
  // 「在工作」存在视图配置的筛选里（随视图保存、切回来还在）
  const working = !!config.filters.working;
  const idle = !fixed?.working && !working && !!config.filters.idle;
  /** 「运行失败 N」快捷筛选：只看最近一次运行失败的任务（在本地筛） */
  const [failedOnly, setFailedOnly] = useState(false);
  const [transcript, setTranscript] = useState<TeamRun | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const selectedIds = [...selected];
  const batchContext = useBatchContextMenu(selectedIds);
  const [managing, setManaging] = useState(false);
  const [savingView, setSavingView] = useState(false);
  const [pendingMove, setPendingMove] = useState<{ issue: TeamIssue; status: string; position: number | undefined } | null>(null);
  // 列跟随工作流：限定在一个项目时用它的工作流，否则 Default
  const flow = useIssueStatuses(spaceId, fixed?.project?.length === 1 ? fixed.project[0] : null);
  const ordered = flow.loaded && flow.statuses.length ? flow.statuses : undefined;
  // 项目看板列头「交给谁」：工作流所有者和空间 owner/admin 可编辑，项目负责人可以为项目单独复制工作流。
  const isAdmin = catalog.me?.role === 'owner' || catalog.me?.role === 'admin';
  const canManageProject = isAdmin || (flow.project?.lead_type === 'member' && !!catalog.me && flow.project.lead_id === catalog.me.user_id);
  const canEditFlow = !!flow.workflow && canEditWorkflow(flow.workflow, catalog.me?.role, catalog.me?.user_id);

  // ---- 保存的视图 ----
  const [params, setParams] = useSearchParams();
  const activeId = savedViews ? params.get('view') : null;
  const savedViewScope = scope ? 'my' : 'issues';
  const saved = useSavedViews(savedViews ? spaceId : '', savedViewScope);
  const activeView = saved.views.find((v) => v.id === activeId) ?? null;
  const applied = useRef<{ id: string; revision: number; config: ViewConfig } | null>(null);
  /** 刚保存、列表还没刷新回来的视图：这段时间里找不到它不算被删 */
  const justSaved = useRef<string | null>(null);
  useEffect(() => {
    if (!savedViews) return;
    if (activeId && !activeView) {
      // 视图被删 / 取消共享了：回到「全部任务」
      if (saved.loaded && justSaved.current !== activeId) setParams((p) => (p.delete('view'), p), { replace: true });
      return;
    }
    if (activeView && justSaved.current === activeView.id) justSaved.current = null;
    const previous = applied.current;
    if (activeView) {
      if (previous?.id === activeView.id && (
        activeView.revision <= previous.revision || !sameConfig(config, previous.config)
      )) return;
      const normalized = normalizeConfig(activeView.config);
      applied.current = { id: activeView.id, revision: activeView.revision, config: normalized };
      setConfig(normalized);
    } else if (previous) {
      applied.current = null;
      setConfig(loadConfig(viewKey));
    }
  }, [savedViews, activeId, activeView, saved.loaded, setParams, viewKey, config]);
  const selectView = (id: string | null) => {
    rememberScroll();
    setParams((p) => {
      if (id) p.set('view', id);
      else p.delete('view');
      return p;
    });
  };
  const onSaved = (view: SavedView) => {
    applied.current = { id: view.id, revision: view.revision, config: normalizeConfig(view.config) };
    justSaved.current = view.id;
    saved.refresh();
    selectView(view.id);
  };
  const dirty = !!activeView && !sameConfig(config, normalizeConfig(activeView.config));

  useEffect(() => {
    const h = setTimeout(() => setQ(search), 250);
    return () => clearTimeout(h);
  }, [search]);
  useEffect(() => {
    if (!activeId && !transientFilters) saveConfig(viewKey, config);
  }, [config, viewKey, activeId, transientFilters]);

  const effective = useMemo<IssueFilters>(
    () => ({ ...configToFilters(config), q, ...fixed }),
    [config, q, fixed],
  );
  const filters = config.filters;
  // 按状态筛选时只列筛中的状态（照 Multica：显式筛选优先于隐藏的列），不留一串 0 条的空分组
  const statusFilter = filters.status ?? [];
  // 看板、列表按组分页（照 Multica）：每列 / 每组先取 50 条、滚到底再取，条数按服务端全量算；表格、泳道、甘特仍一次最多 500 条
  const grouped = config.mode === 'board' || config.mode === 'list';
  const groupProperty = config.grouping.startsWith('property:')
    ? catalog.properties.find((p) => `property:${p.id}` === config.grouping && p.type === 'select')
    : undefined;
  const groupBy = config.grouping.startsWith('property:') && !groupProperty ? 'status' : config.grouping;
  const { issues, total, loading, firstLoad, refreshing, error, refresh, patchLocal, paging, hidden: serverHidden } = useIssues(spaceId, effective, {
    scope,
    groupBy: grouped ? groupBy : undefined,
    hiddenStatuses: grouped && !statusFilter.length ? config.hidden_statuses : undefined,
  });
  useEffect(() => {
    onRefreshing?.(refreshing);
    return () => onRefreshing?.(false);
  }, [refreshing, onRefreshing]);
  const [body, setBody] = useScrollParent<HTMLDivElement>();
  const peek = useIssuePeek();
  const peekClick = useIssuePeekClick(peek);
  const scrollKey = `issues:${viewKey}:${activeId ?? ''}:${config.mode}`;
  const bodyRef = useRef<HTMLDivElement>(null);
  const rememberScroll = useScrollRestore(scrollKey, bodyRef, !loading);
  const attachBody = useScrollCaptureRef(bodyRef, rememberScroll, setBody);
  const workingRuns = useWorkingRuns(spaceId);
  // 筛选菜单打开时才去取每项的任务数
  const [filterOpen, setFilterOpen] = useState(false);
  const facets = useIssueFacets(spaceId, effective, scope, filterOpen);
  const failedRuns = useFailedRuns(spaceId);

  // Esc 清掉多选（照 Multica）；弹窗 / 浮层开着时 Esc 先归它们
  useEffect(() => {
    if (!selected.size) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (document.querySelector('[role="dialog"],[role="alertdialog"],[data-radix-popper-content-wrapper]')) return;
      setSelected(new Set());
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [selected.size]);

  // 列表变了就丢掉已不在里面的勾选
  useEffect(() => {
    setSelected((s) => {
      const ids = new Set(issues.map((i) => i.id));
      const next = new Set([...s].filter((id) => ids.has(id)));
      return next.size === s.size ? s : next;
    });
  }, [issues]);

  // 分组和排序分开存：改分组不动排序，实际按什么排见 effectiveSort
  const patch = useStable((p: Partial<ViewConfig>) => {
    if (p.mode && p.mode !== config.mode) rememberScroll();
    setConfig((c) => ({ ...c, ...p }));
  });
  const setFilters = (f: ViewFilters) => setConfig((c) => ({ ...c, filters: f }));
  const setFilter = <K extends keyof ViewFilters>(key: K, value: ViewFilters[K]) =>
    setConfig((c) => ({ ...c, filters: { ...c.filters, [key]: value } }));
  const setWorking = (v: boolean) => setConfig((c) => ({
    ...c, filters: { ...c.filters, working: v || undefined, ...(v ? { idle: undefined } : {}) },
  }));
  const setIdle = (v: boolean) => setConfig((c) => ({
    ...c, filters: { ...c.filters, idle: v || undefined, ...(v ? { working: undefined } : {}) },
  }));
  // 带上来处：任务详情面包屑前出「我的任务」可点回（地址里带着页签）；该开预览时交给预览
  const open = useStable((issue: TeamIssue, e?: MouseEvent) =>
    peekClick(issue.id, e, issueOpeningSummary(issue, viewerId)) || navigate(teamPath(spaceId, `issues/${issue.id}`), {
      state: { from: location.pathname + location.search, issueSummary: issueOpeningSummary(issue, viewerId) },
    }));
  // 「运行失败」标签：打开那次运行的执行记录；弹窗加载不了（离线取不到分包）就进任务详情看执行日志
  const openRun = useStable((run: TeamRun) =>
    void import('./detail/ExecutionLog').then(
      () => setTranscript(run),
      () => run.issue_id && navigate(teamPath(spaceId, `issues/${run.issue_id}`), { state: { from: location.pathname + location.search } }),
    ));
  const onSelect = useStable((ids: string[], on: boolean) =>
    setSelected((s) => {
      const next = new Set(s);
      for (const id of ids) {
        if (on) next.add(id);
        else next.delete(id);
      }
      return next;
    }));

  /** 拖到会交接的列：先弹交接确认（照 Multica board-view），确认后带 handoff 再写 */
  const move = useStable(async (issue: TeamIssue, status: string, position: number | undefined, handoff?: HandoffChoice) => {
    if (!handoff && status !== issue.status && flow.handlerLabelFor(issue.project_id, status)) {
      setPendingMove({ issue, status, position });
      return;
    }
    const p: Record<string, unknown> = {};
    if (status !== issue.status) p.status = status;
    if (position !== undefined) p.position = position;
    await edit(issue, p, handoff);
  });
  const edit = useStable(async (issue: TeamIssue, p: Record<string, unknown>, handoff?: HandoffChoice) => {
    // properties 是合并补丁：本地也合并，别把其它属性冲掉
    const local: Record<string, unknown> = p.properties ? { ...p, properties: { ...issue.properties, ...(p.properties as object) } } : { ...p };
    // 表格里直接改标签：标签 chip 跟着 label_ids 立刻变
    if (p.label_ids) local.labels = catalog.labels.filter((l) => (p.label_ids as string[]).includes(l.id));
    try {
      // 先在缓存里改好再写服务端；成功用返回的任务落定（位置、状态、负责人可能被工作流改过），失败自动退回并重取
      await update(issue, p, local as Partial<TeamIssue>, handoff);
    } catch (e) {
      toast.error(decodeTeamError(e).message);
    }
  });

  const actorOptions = (withNone: boolean): PickerOption[] => [
    ...(withNone ? [{ value: 'none', label: t('assignee.none') }] : []),
    ...catalog.members.map((m) => ({
      value: `member:${m.user_id}`,
      label: m.display_name || m.username,
      group: t('assignee.members'),
      icon: <ActorFace name={m.display_name || m.username} type="member" id={m.user_id} />,
    })),
    ...catalog.employees.map((e) => ({
      value: `employee:${e.id}`,
      label: e.name,
      group: t('assignee.employees'),
      icon: <ActorFace name={e.name} type="employee" id={e.id} />,
    })),
    ...(withNone
      ? catalog.squads.map((s) => ({
          value: `squad:${s.id}`,
          label: s.name,
          group: t('assignee.squads'),
          icon: <ActorFace name={s.name} type="squad" id={s.id} />,
        }))
      : []),
  ];

  const hidden = useMemo(() => new Set(config.hidden_statuses), [config.hidden_statuses]);
  // 运行状态胶囊只数当前列表里看得到的任务（照 Multica：跟着页签、筛选、搜索走），看到「1 工作中」就能在列表里找到那条
  const listed = statusFilter.length ? issues : issues.filter((i) => !hidden.has(i.status));
  const workingRows = listed.flatMap((issue) => {
    const runs = workingRuns.runsByIssue.get(issue.id);
    if (!runs?.length) return [];
    const actors = executionActors(runs, catalog);
    const startedAt = runs.map((r) => r.started_at ?? '').filter(Boolean).sort()[0] ?? null;
    return [{ issue, actors, startedAt }];
  });
  const failedRows = listed.flatMap((issue) => {
    const run = failedRuns.get(issue.id);
    return run ? [{ issue, run }] : [];
  });
  const failedCount = failedRows.length;
  const failedOn = failedOnly && failedCount > 0;
  const hasBuiltinFilter = !!(fixed?.my_work || fixed?.working || fixed?.subscribed);
  const hasFilters = activeDimensions(filters).length > 0 || !!q || working || idle || failedOn || hasBuiltinFilter;
  /** 页签 / 筛选 / 搜索收窄了列表：运行状态胶囊注明「当前筛选」 */
  const narrowed = activeDimensions(filters).length > 0 || !!q || config.tab !== 'all' || hasBuiltinFilter;
  const collapseEmpty = !!config.collapse_empty;
  // 「运行失败」只看最近一次运行失败的（本地筛，没有失败的了就自动不筛）
  const base = useMemo(() => (failedOn ? issues.filter((i) => failedRuns.has(i.id)) : issues), [failedOn, issues, failedRuns]);
  // 看板 / 列表 / 泳道的状态列：工作流的列（没有就按状态库分类），去掉隐藏的列及其任务
  const allColumns = useMemo(() => ordered ?? groupStatuses(catalog.statuses).flatMap((g) => g.statuses), [ordered, catalog.statuses]);
  const shownColumns = useMemo(
    () => allColumns.filter((s) => (statusFilter.length ? statusFilter.includes(s.key) : !hidden.has(s.key))),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [allColumns, filters.status, hidden],
  );
  const shownIssues = useMemo(
    () => (statusFilter.length ? base : base.filter((i) => !hidden.has(i.status))),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [base, filters.status, hidden],
  );
  // 搜索时只列命中的状态（不留一串「待规划 0」把结果夹在中间）；一条都没搜到时列表出「没有匹配」，看板照常留空列
  const viewColumns = useMemo(
    () => (q && shownIssues.length ? shownColumns.filter((s) => shownIssues.some((i) => i.status === s.key)) : shownColumns),
    [q, shownIssues, shownColumns],
  );
  const display = useMemo(() => ({ card: config.card, propertyIds: config.card_property_ids }), [config.card, config.card_property_ids]);
  // 列表 / 看板 / 泳道 / 表格不显示被隐藏状态的任务（列表和表格条数一致）：计数和底部提示都按这个算
  const hidesStatuses = config.mode !== 'gantt';
  // 按组分页时隐藏的状态由服务端只计数（列表里本来就没有它们）
  const localHidden = hidesStatuses ? base.length - shownIssues.length : 0;
  const hiddenIssues = localHidden + (grouped && !failedOn ? serverHidden.total : 0);
  const hiddenKeys = grouped && !failedOn
    ? serverHidden.statuses
    : [...new Set(base.filter((i) => !shownIssues.includes(i)).map((i) => i.status))];
  // 只看运行失败时条数按本地筛出来的算，不用服务端的分组条数
  const groupPaging = failedOn ? null : paging;
  const columnHandoff = flow.project && flow.workflow && groupBy === 'status'
    ? (status: string) => (
        <ColumnHandoff data={flow.data} workflow={flow.workflow!} project={flow.project!} status={status}
          canEdit={canEditFlow} canManageProject={canManageProject} />
      )
    : undefined;
  const manual = effectiveSort(config).sort === 'position';
  const blockedFor = useStable((issue: TeamIssue, status: string) => flow.blockedFor(issue.project_id, status));
  const handoffFor = useStable((issue: TeamIssue, status: string) => flow.handoffFor(issue.project_id, status));
  const onMove = useStable((i: TeamIssue, st: string, pos: number | undefined) => void move(i, st, pos));
  const onPatch = useStable((i: TeamIssue, p: Record<string, unknown>) => void edit(i, p));
  const sortField = effectiveSort(config).sort;
  const orderedBy = manual
    ? undefined
    : sortField.startsWith('property:')
      ? (catalog.properties.find((p) => `property:${p.id}` === sortField)?.name ?? '')
      : t(`sort.${sortField}`);
  const marks = useMemo(
    () => ({ working: workingRuns.byIssue, activity: workingRuns.activityByIssue, failed: failedRuns, onOpenRun: openRun, selected, highlightId }),
    [workingRuns.byIssue, workingRuns.activityByIssue, failedRuns, openRun, selected, highlightId],
  );
  const hideStatus = (key: string) => patch({ hidden_statuses: toggleIn(config.hidden_statuses, key) });
  const clearFilters = () => {
    setSearch('');
    setFailedOnly(false);
    setFilters({});
  };

  const renderView = () => {
    switch (config.mode) {
      case 'board':
        return (
          <IssueBoardView
            scrollKey={scrollKey + ':columns'}
            issues={shownIssues}
            onOpen={open}
            onMove={onMove}
            onPatch={onPatch}
            grouping={config.grouping}
            reorderable={manual}
            ordered={viewColumns}
            display={display}
            marks={marks}
            onCreate={onCreate}
            onHideStatus={hideStatus}
            collapseEmpty={collapseEmpty}
            firstTask={!loading && base.length === 0 && !hasFilters}
            paging={groupPaging}
            columnExtra={columnHandoff}
            orderedBy={orderedBy}
            blockedFor={blockedFor}
            handoffFor={handoffFor}
          />
        );
      case 'table':
        return (
          <IssueTableView
            issues={shownIssues}
            config={config}
            onConfig={patch}
            onOpen={open}
            onEdit={edit}
            onCreate={onCreate}
            selected={selected}
            onSelect={onSelect}
            loading={firstLoad}
          />
        );
      case 'swimlane':
        return (
          <IssueSwimlaneView
            issues={shownIssues}
            allIssues={base}
            by={config.swimlane}
            onOpen={open}
            onMove={onMove}
            ordered={viewColumns}
            display={display}
            order={config.swimlane_order?.[config.swimlane]}
            onReorder={(order) => patch({ swimlane_order: { ...config.swimlane_order, [config.swimlane]: order } })}
          />
        );
      case 'gantt':
        return <IssueGanttView issues={base} zoom={config.gantt_zoom} onZoom={(gantt_zoom) => patch({ gantt_zoom })} onOpen={open} />;
      default:
        return (
          <IssueListView
            issues={shownIssues}
            onOpen={open}
            ordered={viewColumns}
            display={display}
            grouping={config.grouping}
            marks={marks}
            onSelect={onSelect}
            onCreate={onCreate}
            openKey={`${viewKey}.list_open`}
            paging={groupPaging}
            onMove={onMove}
            onPatch={onPatch}
            blockedFor={blockedFor}
            reorderable={manual && config.grouping === 'status'}
            handoffFor={handoffFor}
          />
        );
    }
  };

  // 所有维度都在「筛选」浮层里一维一行（照 Multica），生效的条件在下面的筛选条里看、清
  const filterCount = activeDimensions(filters).length + Number(idle || working);
  const filterMenu = (
    <>
      <MultiFilter
        label={t('field.status')}
        value={filters.status ?? []}
        onChange={(v) => setFilter('status', v)}
        counts={facets?.status}
        // 按分类排好序，但不加分类小标题：「进行中」「已完成」既是分类又是状态名，加了像列了两遍
        options={groupStatuses(catalog.statuses).flatMap((g) =>
          g.statuses.map((s) => ({ value: s.key, label: statusLabel(s), icon: <StatusIcon status={s} /> })),
        )}
      />
      <MultiFilter
        label={t('field.priority')}
        value={filters.priority ?? []}
        onChange={(v) => setFilter('priority', v)}
        counts={facets?.priority}
        options={PRIORITIES.map((p) => ({ value: p, label: t(`priority.${p}`), icon: <PriorityIcon priority={p} /> }))}
      />
      {scope !== 'assigned' && !fixed?.assignee && (
        <MultiFilter label={t('field.assignee')} value={filters.assignee ?? []} onChange={(v) => setFilter('assignee', v)} options={actorOptions(true)} counts={facets?.assignee} />
      )}
      {scope !== 'created' && !fixed?.creator && (
        <MultiFilter label={t('field.creator')} value={filters.creator ?? []} onChange={(v) => setFilter('creator', v)} options={actorOptions(false)} counts={facets?.creator} />
      )}
      {!fixed?.project && (
        <MultiFilter
          label={t('field.project')}
          value={filters.project ?? []}
          onChange={(v) => setFilter('project', v)}
          counts={facets?.project}
          wrapLabels
          options={[{ value: 'none', label: t('project.none') }, ...catalog.projects.map((p) => ({ value: p.id, label: p.title }))]}
        />
      )}
      {!fixed?.project && (
        <MultiFilter
          label={t('field.projectStatus')}
          value={filters.project_status ?? []}
          onChange={(v) => setFilter('project_status', v)}
          counts={facets?.project_status}
          options={PROJECT_STATUSES.map((s) => ({ value: s, label: tProject(`status.${s}`), icon: <ProjectStatusIcon status={s} /> }))}
        />
      )}
      <MultiFilter
        label={t('field.labels')}
        value={filters.label ?? []}
        onChange={(v) => setFilter('label', v)}
        counts={facets?.label}
        options={[{ value: 'none', label: tProject('insights.unlabeled') },
          ...catalog.labels.map((l) => ({ value: l.id, label: l.name, icon: <LabelDot color={l.color} /> }))]}
      />
      <DateFilterMenu value={filters.date} onChange={(v) => setFilter('date', v)} />
      <PropertyFilterMenu value={filters.property} onChange={(v) => setFilter('property', v)} />
      <MultiFilter
        label={tv('filter.agentStatus')}
        value={working || fixed?.working ? ['working'] : idle ? ['idle'] : []}
        onChange={(next) => {
          if (fixed?.working) return;
          if (next.at(-1) === 'idle') setIdle(true);
          else if (next.at(-1) === 'working') setWorking(true);
          else setConfig((c) => ({ ...c, filters: { ...c.filters, working: undefined, idle: undefined } }));
        }}
        options={[
          { value: 'working', label: tv('filter.working'), disabled: !!fixed?.working },
          { value: 'idle', label: tv('filter.idle'), disabled: !!fixed?.working },
        ]}
      />
      {!fixed?.subscribed && <SubscribedFilterMenu value={!!filters.subscribed} onChange={(v) => setFilter('subscribed', v)} />}
      <ArchivedFilterMenu value={!!filters.archived} onChange={(v) => setFilter('archived', v)} />
      <MultiFilter
        label={t('field.readState')}
        value={filters.read_state ?? []}
        onChange={(v) => setFilter('read_state', v as ReadState[])}
        options={[
          { value: 'unread', label: t('readState.unread') },
          { value: 'read', label: t('readState.read') },
        ]}
      />
    </>
  );

  // 看板没有任务时也留着空列（能看出有哪些状态、能在列里新建）
  // 取数失败（手上没数据）时不算空：body 里画「加载失败 + 重试」，标题旁也不报 0 条
  const showEmpty = !error && !loading && base.length === 0 && config.mode !== 'board';
  /** 底部「已隐藏 N 条…取消隐藏」；有它时批量操作条往上让 */
  const hiddenFooter = hiddenIssues > 0 && !showEmpty;
  // 显示的条数：不含被隐藏的状态（按组分页时服务端的 total 已经不含）；只看运行失败时按本地筛出来的算
  const shownTotal = failedOn ? base.length - localHidden : grouped ? total : total - hiddenIssues;
  useEffect(() => {
    if (!loading && !error) onTotal?.(shownTotal);
  }, [loading, error, shownTotal, onTotal]);

  return (
    <div className="relative flex h-full flex-col">
      <div className="flex items-center gap-2 border-b border-[var(--border-default)] px-4 py-2">
        <div ref={toolbarRef} className={cn('flex min-w-0 flex-1 items-center gap-1.5', compact ? 'flex-wrap' : 'overflow-hidden')}>
          {!scope && !fixed?.assignee && !fixed?.creator && (
            <div role="tablist" className="mr-1 flex shrink-0 items-center gap-1">
              {(['all', 'members', 'employees'] as ScopeTab[]).map((s) => (
                <button
                  key={s}
                  type="button"
                  role="tab"
                  aria-selected={config.tab === s}
                  className={cn(
                    'h-7 rounded-md px-2 text-xs transition-colors',
                    config.tab === s ? 'bg-[var(--surface-chip)] font-medium' : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
                  )}
                  onClick={() => patch({ tab: s })}
                >
                  {t(`scope.${s}`)}
                </button>
              ))}
            </div>
          )}
          {!searchOpen && !search ? (
            <TeamTip text={t('filter.search')} keys="/">
              <button
                type="button"
                aria-label={t('filter.search')}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)]"
                onClick={() => setSearchOpen(true)}
              >
                <Search className="h-3.5 w-3.5" />
              </button>
            </TeamTip>
          ) : (
            <label className="flex h-7 shrink-0 items-center gap-1 rounded-md border border-[var(--border-default)] px-2">
              <Search className="h-3.5 w-3.5 text-[var(--text-tertiary)]" />
              <input
                aria-label={t('filter.search')}
                placeholder={t('filter.search')}
                className="w-32 bg-transparent text-xs outline-none"
                autoFocus
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onBlur={() => setSearchOpen(false)}
                onKeyDown={(e) => {
                  if (e.key !== 'Escape') return;
                  e.preventDefault();
                  setSearch('');
                  setSearchOpen(false);
                }}
              />
            </label>
          )}
          <span className="shrink-0">
            <RunsChip
              workingRows={workingRows}
              failedRows={failedRows}
              filtered={narrowed}
              working={working || !!fixed?.working}
              onWorking={fixed?.working ? undefined : setWorking}
              failed={failedOn}
              onFailed={setFailedOnly}
              onOpenIssue={open}
              onOpenRun={openRun}
              compact={compact}
            />
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {!onTotal && <span className="mr-1 whitespace-nowrap text-xs text-[var(--text-secondary)]">{t('list.total', { count: shownTotal })}</span>}
          {savedViews && (
            <ViewActions views={saved.views} activeId={activeView?.id ?? null} dirty={dirty} config={config} onSaved={onSaved} />
          )}
          {toolbarExtra}
          <DropdownMenu modal={false} open={filterOpen} onOpenChange={setFilterOpen}>
            <DropdownMenuTrigger asChild>
              <TeamTip text={compact ? tv('filter.label') : undefined}>
                <button
                  type="button"
                  aria-label={tv('filter.label')}
                  className={cn(
                    'flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs hover:bg-[var(--surface-hover)]',
                    filterCount > 0 && 'bg-[var(--surface-chip)] font-medium',
                  )}
                >
                  <Filter className="h-3.5 w-3.5" />
                  {!compact && tv('filter.label')}
                  {filterCount > 0 && <span className="tabular-nums">{filterCount}</span>}
                </button>
              </TeamTip>
            </DropdownMenuTrigger>
            <DropdownMenuContent loop align="end" className="z-[10001] flex w-56 flex-col p-1" aria-label={tv('filter.label')}>
              {filterMenu}
            </DropdownMenuContent>
          </DropdownMenu>
          <DisplayMenu config={{ ...config, collapse_empty: collapseEmpty }} onConfig={patch} columns={allColumns} compact={compact} />
          {!listOnly && (
            <ViewMenu
              mode={config.mode}
              onMode={(mode) => patch({ mode })}
              compact={compact}
              saved={savedViews ? { views: saved.views, active: activeView, onSelect: selectView } : undefined}
              onSaveView={savedViews ? () => setSavingView(true) : undefined}
              onManage={savedViews && saved.views.length > 0 ? () => setManaging(true) : undefined}
            />
          )}
        </div>
      </div>
      <FilterChipsBar
        filters={filters}
        onChange={setFilters}
        working={working}
        onWorking={setWorking}
        idle={idle}
        onIdle={setIdle}
        failed={failedOn}
        onFailed={setFailedOnly}
        onClearAll={clearFilters}
      />
      {/* 有选中项时底部留出批量操作条的高度，最后一行不被它压住 */}
      <IssuePeekHost peek={peek} summaryFor={(id) => {
        const row = issues.find((issue) => issue.id === id);
        return row ? issueOpeningSummary(row, viewerId) : undefined;
      }}>
      <IssueScrollParentContext.Provider value={body}>
      <div key={scrollKey} ref={attachBody} onContextMenuCapture={batchContext.onContextMenuCapture}
        className={cn('wallpaper-scroll-state min-h-0 flex-1 overflow-auto', selected.size > 0 && 'pb-16')} data-testid="issues-body">
        {error ? (
          <LoadFailed message={t('list.loadFailed')} onRetry={refresh} />
        ) : showEmpty ? (
          hasFilters ? (
            <NoMatches
              title={t('list.noMatch')}
              hasFilters={activeDimensions(filters).length > 0 || working || idle || failedOn}
              hasSearch={!!q}
              onReset={clearFilters}
            />
          ) : (
            (empty ?? (
              <EmptyState
                icon={ListTodo}
                title={t('list.empty')}
                action={
                  onCreate && (
                    <Button variant="cta" size="sm" compact onClick={() => onCreate({})}>
                      <Plus className="h-3.5 w-3.5" />
                      {t('create.button')}
                    </Button>
                  )
                }
              />
            ))
          )
        ) : firstLoad && config.mode !== 'table' ? (
          <IssuesSkeleton list={config.mode === 'list'} />
        ) : (
          renderView()
        )}
      </div>
      </IssueScrollParentContext.Provider>
      </IssuePeekHost>
      {hiddenFooter && (
        <p className="flex shrink-0 items-center gap-1 border-t border-[var(--border-default)] px-4 py-1.5 text-xs text-[var(--text-secondary)]">
          {tv('hidden.count', {
            count: hiddenIssues,
            names: hiddenKeys.map((k) => statusLabel(catalog.status(k), k)).join('、'),
          })}
          <button
            type="button"
            className="rounded px-1 font-medium text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
            onClick={() => patch({ hidden_statuses: config.hidden_statuses.filter((k) => !hiddenKeys.includes(k)) })}
          >
            {tv('hidden.show')}
          </button>
        </p>
      )}
      <BatchToolbar
        spaceId={spaceId}
        selected={selectedIds}
        contextMenu={batchContext.contextMenu}
        issues={issues}
        onClear={() => setSelected(new Set())}
        onSelectSkipped={(ids) => setSelected(new Set(ids))}
        onDone={refresh}
        onLocal={(ids, p) => ids.forEach((id) => patchLocal(id, p))}
        className={hiddenFooter ? 'bottom-11' : undefined}
      />
      {savedViews && (
        <SaveViewDialog spaceId={spaceId} scope={savedViewScope} myScope={scope} open={savingView} onOpenChange={setSavingView} config={config} onSaved={onSaved} />
      )}
      {savedViews && (
        <ManageViewsDialog
          spaceId={spaceId}
          open={managing}
          onOpenChange={setManaging}
          views={saved.views}
          pinOf={saved.pinOf}
          onDeleted={(id) => {
            if (id === activeId) selectView(null);
          }}
        />
      )}
      {transcript && (
        <Suspense fallback={null}>
          <RunTranscriptDialog run={transcript} onClose={() => setTranscript(null)} />
        </Suspense>
      )}
      <WorkflowHandoffConfirm
        spaceId={spaceId}
        issue={pendingMove?.issue ?? null}
        toStatus={pendingMove?.status ?? ''}
        onCancel={() => setPendingMove(null)}
        onConfirm={(choice) => {
          const p = pendingMove;
          setPendingMove(null);
          if (p) void move(p.issue, p.status, p.position, choice);
        }}
      />
    </div>
  );
}
