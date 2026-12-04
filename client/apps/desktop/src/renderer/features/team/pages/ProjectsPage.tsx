/**
 * 项目列表（照 Multica projects-page）：页头照 Solo 自动化页（图标、大标题、个数、右侧「新建项目」）；
 * 表格放在和 Solo 设置页同款的不透明卡片里（壁纸上也读得清），列为（名称 | 优先级 | 状态 | 进度 | 负责人 | 任务数 | 创建时间），窄了先收起创建时间、任务数，再窄收起负责人；
 * 状态后面标出运行信号：红色「运行失败 N」、「N 个在工作」（不用点进去就知道哪个项目出了问题、哪个有人在干活），名称列只放名字；
 * 搜索；行菜单（ProjectMenu，和详情页头同一份）和 Solo 侧栏项目菜单同一套说法；没有项目时是图标 + 「新建项目」。
 * 工具条照 Multica projects-page：按状态 / 优先级 / 负责人筛选，「显示」里排序和列开关（表头也能点着排），表格 / 卡片两种视图；
 * 表格行首勾选后底部浮条「置顶」（有没置顶的才出）和「删除」（owner/admin，和单个删除同一个权限）。视图偏好按团队空间记在本机。
 */
import { AlertTriangle, Archive, ArchiveRestore, FolderKanban, LayoutGrid, Pin, Plus, Rows3, Search, Trash2 } from 'lucide-react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { formatRelative } from '@/hooks/useRelativeTime';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { STATE } from '../stateColors';
import { TeamTip } from '../components/TeamTip';
import { teamApi } from '../api';
import { useContextMenu } from '../components/contextMenu';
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
import { LoadFailed, Skeleton } from '../components/LoadStates';
import { TeamPage } from '../components/TeamPage';
import { matchesPinyin } from '../employees/activity';
import { teamQueryClient } from '../query/client';
import { projectKeys, projectListOptions } from '../query/queries';
import { useProjectArchive } from '../projects/ProjectArchiveDialog';
import { ProjectDeleteDialog } from '../projects/ProjectDeleteDialog';
import { EmptyState, NoMatches } from '../inbox/EmptyState';
import { PriorityIcon } from '../issues/icons';
import { ActorAvatar } from '../avatar/ActorAvatar';
import { OptionsPicker, PropertyButton } from '../issues/pickers';
import { teamPath, useTeamSpaceId } from '../nav';
import { ProgressBar, ProgressRing } from '../projects/controls';
import { CreateProjectDialog } from '../projects/CreateProjectDialog';
import { LeadPicker, ProjectIcon, ProjectPriorityPicker, ProjectStatusIcon, ProjectStatusPicker, projectStatusTint } from '../projects/pickers';
import { ProjectMenu } from '../projects/ProjectMenu';
import { PrivateProjectLock } from '../projects/ProjectAccess';
import { useListScrollRestore, useScrollCaptureRef, useScrollRestore } from '../components/scrollRestore';
import {
  type ProjectRunSignal,
  type TeamProject,
  actorName,
  canDeleteProject,
  leadKey,
  parseLeadKey,
  PROJECT_PRIORITIES,
  PROJECT_STATUSES,
  usePinnedProjects,
  useProjectRunSignals,
  useSpaceActors,
} from '../projects/model';

/** 状态后面的运行信号：红色「⚠ 运行失败 N」、跳动圆点 +「N 个在工作」 */
function RunSignals({ signal }: { signal?: ProjectRunSignal }) {
  const { t } = useTranslation('teamProjects');
  if (!signal) return null;
  return (
    <>
      {signal.failed > 0 && (
        <span
          className={cn('inline-flex h-5 shrink-0 items-center gap-1 rounded-full px-1.5 text-xs font-medium', STATE.red.tint)}
          title={t('page.failedHint', { count: signal.failed })}
          data-testid="project-row-failed"
        >
          <AlertTriangle className="h-3 w-3" aria-hidden />
          {t('page.failed', { count: signal.failed })}
        </span>
      )}
      {signal.working.length > 0 && (
        <span
          className={cn('inline-flex h-5 shrink-0 items-center gap-1.5 rounded-full px-2 text-xs font-medium', STATE.orange.tint)}
          title={t('page.workingHint', { names: signal.working.join('、') })}
          data-testid="project-row-working"
        >
          {t('page.working', { count: signal.working.length })}
        </span>
      )}
    </>
  );
}

type SortField = 'name' | 'priority' | 'status' | 'progress' | 'created_at' | 'start_date' | 'due_date' | 'last_activity_at';
type Column = Exclude<SortField, 'name' | 'status'> | 'lead' | 'issues';
type Mode = 'table' | 'board';
type Group = 'none' | 'status' | 'priority' | 'lead';

const GROUPS: Group[] = ['status', 'priority', 'lead'];
const PROJECT_DRAG_TYPE = 'application/kwork-team-project';
type ProjectView = ListView<SortField, Column> & { mode: Mode; group: Group };

const SORTS: SortField[] = ['name', 'priority', 'status', 'progress', 'start_date', 'due_date', 'created_at', 'last_activity_at'];
const COLUMNS: Column[] = ['priority', 'progress', 'lead', 'issues', 'start_date', 'due_date', 'created_at', 'last_activity_at'];
const SORT_DIR = { name: 'asc', priority: 'desc', status: 'asc', progress: 'desc', created_at: 'desc',
  start_date: 'asc', due_date: 'asc', last_activity_at: 'desc' } as const;
const PRIORITY_ORDER: Record<string, number> = { urgent: 4, high: 3, medium: 2, low: 1, none: 0 };
const STATUS_ORDER: Record<string, number> = Object.fromEntries(PROJECT_STATUSES.map((s, i) => [s, i]));
/** 默认显示的列沿用改版前的表格（Multica 默认藏起任务数） */
const DEFAULT_VIEW: ProjectView = { sort: 'created_at', dir: 'desc', hidden: ['start_date', 'due_date', 'last_activity_at'],
  filters: {}, mode: 'table', group: 'none' };

function normalizeView(view: ProjectView): ProjectView {
  const raw = view as Omit<ProjectView, 'sort' | 'mode' | 'hidden' | 'group'> & {
    sort: SortField | 'created'; mode: Mode | 'cards'; hidden: (Column | 'created')[]; group: Group | 'folder';
  };
  return { ...view, sort: raw.sort === 'created' ? 'created_at' : raw.sort,
    mode: raw.mode === 'cards' ? 'board' : raw.mode,
    group: raw.group === 'folder' ? 'none' : raw.group,
    hidden: raw.hidden.map((column) => column === 'created' ? 'created_at' : column) };
}

const sortValue = (field: SortField) => (p: TeamProject): string | number | null => {
  if (field === 'priority') return PRIORITY_ORDER[p.priority] ?? 0;
  if (field === 'status') return STATUS_ORDER[p.status] ?? 0;
  if (field === 'progress') return p.issue_count > p.cancelled_count ? p.done_count / (p.issue_count - p.cancelled_count) : -1;
  if (field === 'created_at') return Date.parse(p.created_at);
  if (field === 'last_activity_at') return Date.parse(p.last_activity_at ?? p.created_at);
  if (field === 'start_date' || field === 'due_date') return p[field];
  return p.title;
};

/** 表格宽度不到这些值时收起次要列 */
const SHOW_META_WIDTH = 760;
const SHOW_LEAD_WIDTH = 600;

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

/** 名称格里就地改名：回车 / 失焦保存，Esc 放弃。 */
function RenameInput({ initial, label, onDone }: { initial: string; label: string; onDone: (title: string | null) => void }) {
  const [value, setValue] = useState(initial);
  const finished = useRef(false);
  const finish = (title: string | null) => {
    if (finished.current) return;
    finished.current = true;
    onDone(title);
  };
  return (
    <input
      autoFocus
      aria-label={label}
      value={value}
      maxLength={256}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => finish(value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) finish(value);
        if (e.key === 'Escape') finish(null);
      }}
      className="h-7 min-w-0 flex-1 rounded-md bg-[var(--surface-elevated)] px-1.5 text-sm outline-none ring-1 ring-[var(--border-default)]"
    />
  );
}

const NO_PROJECTS: TeamProject[] = [];

/** 首次加载的占位（照 Multica projects-page LoadingState）：表格模式 6 条矮行，卡片模式 8 张卡 */
function ProjectsSkeleton({ cards }: { cards: boolean }) {
  const { t } = useTranslation('team');
  if (!cards) {
    return (
      <div role="status" aria-label={t('state.loading')} className="flex flex-col gap-2">
        {Array.from({ length: 6 }, (_, i) => (
          <Skeleton key={i} className="h-11 w-full" />
        ))}
      </div>
    );
  }
  return (
    <div role="status" aria-label={t('state.loading')} className="grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-3">
      {Array.from({ length: 8 }, (_, i) => (
        <div key={i} className="flex flex-col gap-2 rounded-xl border border-[var(--settings-theme-card-border)] p-3">
          <div className="flex items-center gap-2">
            <Skeleton className="h-8 w-8" />
            <Skeleton className="h-4 w-3/4" />
          </div>
          <div className="flex gap-1.5">
            <Skeleton className="h-5 w-16" />
            <Skeleton className="h-5 w-20" />
          </div>
        </div>
      ))}
    </div>
  );
}

export function ProjectsPage() {
  const { t } = useTranslation('teamProjects');
  const tl = useTranslation('team').t;
  const common = useTranslation().t;
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const { actors, role } = useSpaceActors(spaceId);
  const { pinned, toggle } = usePinnedProjects(spaceId);
  const signals = useProjectRunSignals(spaceId);
  const [params, setParams] = useSearchParams();
  const showArchived = params.get('archived') === '1';
  const openProject = (id: string) => navigate(teamPath(spaceId, `projects/${id}`), { state: { projectListArchived: showArchived } });
  const [deleteTarget, setDeleteTarget] = useState<{ projects: TeamProject[]; batch: boolean } | null>(null);
  const { archive, restore, busy: changingArchive, offerAfterCompletion, dialog: archiveDialog } = useProjectArchive(spaceId);
  const projectsQuery = useQuery(projectListOptions(spaceId, showArchived), teamQueryClient);
  const all: TeamProject[] = projectsQuery.data ?? NO_PROJECTS;
  const loaded = !projectsQuery.isPending;
  /** 首次就没取到：整块换成失败态 + 重试，不能当成「还没有项目」 */
  const loadFailed = projectsQuery.isError && !projectsQuery.data;
  /** 改名 / 改字段先在缓存里改，之后实时同步拿服务端的覆盖 */
  const setProjects = useCallback(
    (fn: (list: TeamProject[]) => TeamProject[]) =>
      teamQueryClient.setQueryData<TeamProject[]>(projectListOptions(spaceId, showArchived).queryKey, (prev) => fn(prev ?? NO_PROJECTS)),
    [spaceId, showArchived],
  );
  const [query, setQuery] = useState('');
  const [creating, setCreating] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  // 行上右键弹「⋮」那份菜单：整张表一份，记住右键的是哪个项目
  const ctx = useContextMenu();
  const [menuId, setMenuId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const { ref, width } = useWidth();
  const preferencesUrl = `/team/v1/spaces/${spaceId}/projects/preferences`;
  const preferencesKey = projectKeys.preferences(spaceId);
  const preferences = useQuery({ queryKey: preferencesKey, enabled: Boolean(spaceId),
    queryFn: () => teamApi.get<ProjectView | null>(preferencesUrl) }, teamQueryClient);
  const savePreference = useMutation({ mutationFn: (value: ProjectView) => teamApi.put<ProjectView>(preferencesUrl, value),
    scope: { id: preferencesUrl }, onError: (error) => toast.error(error.message) }, teamQueryClient);
  const list = useListView<SortField, Column, ProjectView>(`team.projects.view.${spaceId}`, DEFAULT_VIEW, SORT_DIR, {
    value: preferences.data, normalize: normalizeView,
    onChange: (value) => {
      if (preferences.isSuccess) savePreference.mutate(value);
    },
  });
  const { view } = list;
  const cards = view.mode === 'board';
  const boardRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLDivElement>(null);
  const grouping = cards && view.group === 'none' ? 'status' : view.group;
  const boardScrollKey = `projects-board:${spaceId}:${showArchived}:${grouping}`;
  const canDelete = canDeleteProject(role);
  /** 列开关打开、而且表格放得下 */
  const show = (c: Column) =>
    list.visible(c) && (c === 'issues' || c === 'created_at' || c === 'start_date' || c === 'due_date' || c === 'last_activity_at' ? width >= SHOW_META_WIDTH : c === 'lead' ? width >= SHOW_LEAD_WIDTH : true);

  // 搜索在本地筛（标题包含或拼音前缀，照 Multica projects-page），服务端的 q 只认原文
  const projects = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? all.filter((p) => p.title.toLowerCase().includes(q) || matchesPinyin(p.title, q)) : all;
  }, [all, query]);

  const refresh = useCallback(() => {
    void teamQueryClient.invalidateQueries({ queryKey: projectKeys.all(spaceId) });
  }, [spaceId]);
  useEffect(() => {
    setError(projectsQuery.error ? projectsQuery.error.message : '');
  }, [projectsQuery.error]);

  const dims = useMemo(
    () => ({
      status: (p: TeamProject) => p.status,
      priority: (p: TeamProject) => p.priority,
      lead: (p: TeamProject) => leadKey(p.lead_type, p.lead_id) || null,
    }),
    [],
  );
  const rows = useMemo(
    () => sortRows(filterRows(projects, view.filters, dims), view.dir, sortValue(view.sort), (p) => p.title),
    [projects, view.filters, view.sort, view.dir, dims],
  );
  const boardReady = loaded && cards && rows.length > 0;
  const rememberBoardLeft = useScrollRestore(boardScrollKey, boardRef, boardReady, false, 'scrollLeft');
  const rememberBoardTop = useScrollRestore(`${boardScrollKey}:vertical`, boardRef, boardReady);
  const rememberBoard = useCallback(() => {
    rememberBoardLeft();
    rememberBoardTop();
  }, [rememberBoardLeft, rememberBoardTop]);
  const attachBoard = useScrollCaptureRef(boardRef, rememberBoard);
  const attachTable = useListScrollRestore(`projects-table:${spaceId}:${showArchived}:${grouping}`,
    tableRef, loaded && !cards && rows.length > 0);
  const filterDims = useMemo(() => {
    const leads = countBy(projects, dims.lead);
    const statuses = countBy(projects, dims.status);
    const priorities = countBy(projects, dims.priority);
    return [
      {
        key: 'status',
        label: t('field.status'),
        options: PROJECT_STATUSES.map((s) => ({ value: s, label: t(`status.${s}`), icon: <ProjectStatusIcon status={s} />, trailing: countTrailing(statuses.get(s)) })),
      },
      {
        key: 'priority',
        label: t('field.priority'),
        options: PROJECT_PRIORITIES.map((p) => ({ value: p, label: t(`priority.${p}`), icon: <PriorityIcon priority={p} />, trailing: countTrailing(priorities.get(p)) })),
      },
      {
        key: 'lead',
        label: t('field.lead'),
        options: [...leads].map(([key, n]) => {
          const { lead_type, lead_id } = parseLeadKey(key);
          const name = actorName(actors, lead_type, lead_id) || key;
          return { value: key, label: name, icon: <ActorAvatar name={name} type={lead_type} id={lead_id} />, trailing: countTrailing(n) };
        }),
      },
    ];
  }, [projects, dims, actors, t]);
  const sel = useSelection(cards ? [] : rows.map((p) => p.id));
  const picked = rows.filter((p) => sel.picked.includes(p.id));

  const pinPicked = async () => {
    for (const p of picked) if (!pinned.has(p.id)) await toggle(p.id).catch((e: Error) => setError(e.message));
    sel.clear();
  };

  const rename = async (project: TeamProject, title: string | null) => {
    setRenaming(null);
    const next = title?.trim();
    if (!next || next === project.title) return;
    setProjects((list) => list.map((p) => (p.id === project.id ? { ...p, title: next } : p)));
    await teamApi.patch(`/team/v1/projects/${project.id}`, { title: next }).catch((e: Error) => setError(e.message));
    refresh();
  };

  /** 列表 / 卡片里直接改状态、优先级、负责人：先变，写失败就 toast 并按服务端重取回滚 */
  const patchProject = async (project: TeamProject, patch: Record<string, unknown>) => {
    setProjects((list) => list.map((p) => (p.id === project.id ? { ...p, ...patch } : p)));
    try {
      await teamApi.patch(`/team/v1/projects/${project.id}`, patch);
      if (patch.status === 'completed') offerAfterCompletion(project);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
    refresh();
  };
  const createdAgo = (p: TeamProject) => formatRelative(new Date(p.created_at).getTime(), Date.now(), common);
  const archivedAgo = (p: TeamProject) => p.archived_at
    ? formatRelative(Date.parse(p.archived_at), Date.now(), common)
    : null;
  /** 选择器的点击和按键不当成「点了这一行」（Popover 是 portal，事件仍沿 React 树冒泡） */
  const inline = (node: ReactNode) => (
    <span className="flex min-w-0" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      {node}
    </span>
  );
  const statusPicker = (p: TeamProject) => (
    <ProjectStatusPicker
      value={p.status}
      onChange={(status) => void patchProject(p, { status })}
      trigger={
        <PropertyButton
          aria-label={t('field.status')}
          className="h-5 shrink-0 rounded-sm px-1.5 text-xs font-medium hover:opacity-80"
          style={{ backgroundColor: projectStatusTint(p.status) }}
          label={t(`status.${p.status}`)}
        />
      }
    />
  );
  const priorityPicker = (p: TeamProject, compact?: boolean) => (
    <ProjectPriorityPicker
      value={p.priority}
      onChange={(priority) => void patchProject(p, { priority })}
      trigger={
        <PropertyButton
          aria-label={t('field.priority')}
          className="h-5 rounded-sm px-1.5 text-xs font-medium"
          icon={<PriorityIcon priority={p.priority} />}
          label={compact ? undefined : t(`priority.${p.priority}`)}
        />
      }
    />
  );
  const leadPicker = (p: TeamProject, lead: string) => (
    <LeadPicker
      actors={actors}
      value={leadKey(p.lead_type, p.lead_id)}
      onChange={(k) => void patchProject(p, parseLeadKey(k))}
      trigger={
        <PropertyButton
          aria-label={t('field.lead')}
          className="h-6 px-1 text-xs"
          icon={lead ? <ActorAvatar name={lead} type={p.lead_type} id={p.lead_id} hoverCard /> : undefined}
          label={lead || undefined}
          placeholder="—"
        />
      }
    />
  );

  const rowMenu = (p: TeamProject, ctxMenu?: typeof ctx) => (
    <ProjectMenu
      projectId={p.id}
      ctx={ctxMenu}
      pinned={pinned.has(p.id)}
      onRename={() => setRenaming(p.id)}
      onTogglePin={() => void toggle(p.id).catch((e: Error) => setError(e.message))}
      onDelete={canDelete ? () => setDeleteTarget({ projects: [p], batch: false }) : undefined}
      archived={!!p.archived_at}
      deleting={!!deleteTarget}
      onToggleArchive={() => void (p.archived_at ? restore([p]) : archive([p]))}
    />
  );
  const title = (p: TeamProject) =>
    renaming === p.id ? (
      <RenameInput initial={p.title} label={t('field.title')} onDone={(next) => void rename(p, next)} />
    ) : (
      <>
        <span className="min-w-0 truncate" title={p.title}>{p.title}</span>
        {p.visibility === 'private' && <PrivateProjectLock />}
      </>
    );

  const empty = loaded && !loadFailed && projects.length === 0 && !query;
  const filtered = Object.values(view.filters).some((v) => v.length > 0);
  const th = 'whitespace-nowrap px-2 py-2 font-normal';
  const td = 'whitespace-nowrap px-2';
  const sortTh = (field: SortField, label: string) => (
    <SortTh className={th} label={label} active={view.sort === field} dir={view.dir} onSort={() => list.toggleSort(field)} />
  );
  const columnLabel: Record<Column, string> = {
    priority: t('field.priority'),
    progress: t('field.progress'),
    lead: t('field.lead'),
    issues: t('field.issues'),
    created_at: t('field.createdAt'),
    start_date: t('field.startDate'),
    due_date: t('field.dueDate'),
    last_activity_at: t('view.lastActivity'),
  };
  const sortLabel = (field: SortField) => field === 'name' ? t('field.title')
    : field === 'status' ? t('field.status') : columnLabel[field];
  const groupLabel = (group: Group) => group === 'none' ? t('view.noGrouping') : t(`field.${group}`);
  const keyOf = (project: TeamProject) => grouping === 'status' ? project.status
    : grouping === 'priority' ? project.priority
    : grouping === 'lead' ? leadKey(project.lead_type, project.lead_id) : '';
  const groupKeys = grouping === 'status' ? PROJECT_STATUSES
    : grouping === 'priority' ? PROJECT_PRIORITIES
    : grouping === 'lead' ? [...new Set([...rows.map(keyOf), ''])] : [''];
  const groups = groupKeys.map((key) => ({
    key, rows: rows.filter((project) => keyOf(project) === key),
    label: grouping === 'status' ? t(`status.${key}`)
      : grouping === 'priority' ? t(`priority.${key}`)
      : grouping === 'lead' ? actorName(actors, parseLeadKey(key).lead_type, parseLeadKey(key).lead_id) || t('lead.none') : '',
  }));
  const activeGroup = (id: string, key: string) => {
    const project = rows.find((row) => row.id === id);
    if (grouping === 'none' || !project || keyOf(project) === key) return;
    const patch = grouping === 'status' ? { status: key } : grouping === 'priority' ? { priority: key }
      : parseLeadKey(key);
    void patchProject(project, patch);
  };
  const formatDate = (date: string | null) => date ?? '—';
  const ViewIcon = cards ? LayoutGrid : Rows3;

  return (
    <TeamPage headerVariant="list"
      title={t(showArchived ? 'page.archived' : 'page.title')}
      icon={FolderKanban}
      count={loaded && !loadFailed ? t('page.count', { count: projects.length }) : undefined}
      actions={
        <>
          <Button variant="secondary" size="md" compact onClick={() => {
            sel.clear();
            setParams((current) => {
              if (showArchived) current.delete('archived');
              else current.set('archived', '1');
              return current;
            }, { replace: true });
          }}>
            {t(showArchived ? 'page.title' : 'page.archived')}
          </Button>
          {!showArchived && loaded && !empty && (
            <Button variant="cta" size="md" compact onClick={() => setCreating(true)}>
              <Plus className="h-3.5 w-3.5" />
              {t('page.new')}
            </Button>
          )}
        </>
      }
    >
      <div ref={ref} className="flex h-full flex-col px-6 py-4">
        {loadFailed ? (
          <LoadFailed message={projectsQuery.error?.message} onRetry={refresh} />
        ) : empty ? (
          <EmptyState
            icon={FolderKanban}
            title={t(showArchived ? 'page.archivedEmpty' : 'page.empty')}
            action={!showArchived && (
              <Button variant="cta" size="sm" compact onClick={() => setCreating(true)}>
                <Plus className="h-3.5 w-3.5" />
                {t('page.new')}
              </Button>
            )}
          />
        ) : (
          <>
            <div className="mb-3 flex flex-wrap items-center gap-2">
              <div className="w-72 max-w-full">
                <Input
                  value={query}
                  onChange={setQuery}
                  size="md"
                  placeholder={t('page.search')}
                  ariaLabel={t('page.search')}
                  trailing={<Search size={14} className="absolute right-3 top-1/2 -translate-y-1/2 text-[var(--text-tertiary)]" />}
                />
              </div>
              {filtered && (
                <span className="text-xs tabular-nums text-[var(--text-secondary)]" title={tl('list.resultTitle')}>
                  {tl('list.resultCount', { shown: rows.length, total: projects.length })}
                </span>
              )}
              <div className="ml-auto flex items-center gap-1">
                <ListFilterMenu dims={filterDims} filters={view.filters} onToggle={list.toggleFilter} onClear={list.clearFilters} />
                <ListDisplayMenu<SortField, Column>
                  sorts={SORTS.map((s) => ({ value: s, label: sortLabel(s) }))}
                  sort={view.sort}
                  dir={view.dir}
                  onSort={list.setSort}
                  onDir={list.setDir}
                  columns={cards ? undefined : COLUMNS.map((c) => ({ value: c, label: columnLabel[c] }))}
                  visible={list.visible}
                  onToggleColumn={list.toggleColumn}
                />
                <OptionsPicker searchable={false} align="end" width="w-48" ariaLabel={t('view.groupBy')}
                  options={(cards ? GROUPS : ['none' as const, ...GROUPS])
                    .map((group) => ({ value: group, label: groupLabel(group) }))}
                  selected={[grouping]} onSelect={(group) => list.update((current) => ({ ...current, group: group as Group }))}
                  trigger={<Button variant="secondary" size="sm" compact aria-label={t('view.groupBy')}>
                    {grouping === 'none' ? t('view.groupBy') : groupLabel(grouping)}
                  </Button>} />
                <OptionsPicker
                  searchable={false}
                  align="end"
                  width="w-40"
                  ariaLabel={tl('list.view')}
                  options={(['table', 'board'] as Mode[]).map((m) => ({
                    value: m,
                    label: m === 'table' ? tl('list.viewTable') : t('view.board'),
                    icon: m === 'table' ? <Rows3 size={14} /> : <LayoutGrid size={14} />,
                  }))}
                  selected={[view.mode]}
                  onSelect={(m) => list.update((v) => ({ ...v, mode: m as Mode }))}
                  trigger={
                    <TeamTip text={tl('list.view')}>
                      <Button variant="secondary" size="sm" compact className="font-normal">
                        <ViewIcon size={13} />
                        {cards ? t('view.board') : tl('list.viewTable')}
                      </Button>
                    </TeamTip>
                  }
                />
              </div>
            </div>
            {error && <p className="mb-2 text-sm text-[var(--error-fg)]">{error}</p>}
            {!loaded ? (
              <ProjectsSkeleton cards={cards} />
            ) : rows.length === 0 ? (
              <NoMatches
                title={t('page.noMatch')}
                hasFilters={filtered}
                hasSearch={!!query.trim()}
                onReset={() => {
                  setQuery('');
                  list.clearFilters();
                }}
              />
            ) : cards ? (
              <div key={boardScrollKey} ref={attachBoard} className="flex min-h-0 items-start gap-3 overflow-x-auto pb-4" data-testid="project-board">
                {groups.map(({ key, label, rows: columnRows }) => (
                  <section key={key} aria-label={label} className="flex min-h-0 w-[290px] shrink-0 flex-col gap-2"
                    onDragOver={(event) => { if (event.dataTransfer.types.includes(PROJECT_DRAG_TYPE)) event.preventDefault(); }}
                    onDrop={(event) => { event.preventDefault(); activeGroup(event.dataTransfer.getData(PROJECT_DRAG_TYPE), key); }}>
                    <header className="flex min-w-0 items-center gap-2 px-1 py-2 text-sm font-medium">
                      <span className="min-w-0 truncate" title={label}>{label}</span>
                      <span className="shrink-0 text-xs text-[var(--text-tertiary)]">{columnRows.length}</span>
                    </header>
                    <div className="min-h-24 space-y-2 overflow-y-auto">
                  {columnRows.map((p) => {
                  const lead = actorName(actors, p.lead_type, p.lead_id);
                  return (
                    <div
                      key={p.id}
                      data-testid="project-card"
                      draggable={!showArchived && renaming !== p.id}
                      onDragStart={(event) => event.dataTransfer.setData(PROJECT_DRAG_TYPE, p.id)}
                      role="link"
                      tabIndex={0}
                      onClick={() => renaming !== p.id && openProject(p.id)}
                      onKeyDown={(e) => e.target === e.currentTarget && e.key === 'Enter' && renaming !== p.id && openProject(p.id)}
                      onContextMenu={(e) => {
                        setMenuId(p.id);
                        ctx.onContextMenu(e);
                      }}
                      className="flex cursor-pointer flex-col gap-2 rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)] p-3 text-sm hover:bg-[var(--surface-hover)]"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="flex w-5 shrink-0 justify-center">
                          <ProjectIcon value={p.icon} />
                        </span>
                        <span className="flex min-w-0 flex-1 font-medium">{title(p)}</span>
                        {pinned.has(p.id) && <Pin size={12} className="shrink-0 text-[var(--text-tertiary)]" fill="currentColor" />}
                        <span onClick={(e) => e.stopPropagation()}>{rowMenu(p)}</span>
                      </span>
                      <span className="flex flex-wrap items-center gap-1.5 text-xs">
                        {inline(statusPicker(p))}
                        <RunSignals signal={signals.get(p.id)} />
                      </span>
                      <ProgressBar done={p.done_count} total={p.issue_count - p.cancelled_count} wide />
                      <span className="flex items-center gap-2 border-t border-[var(--border-default)] pt-2 text-xs text-[var(--text-secondary)]">
                        <span className="flex min-w-0 flex-1 items-center gap-1.5">{inline(leadPicker(p, lead))}</span>
                        {inline(priorityPicker(p, true))}
                        {p.archived_at ? inline(
                          <Button variant="secondary" size="xs" compact disabled={changingArchive} onClick={() => void restore([p])}>
                            <ArchiveRestore size={13} />
                            {t('action.restoreProject')}
                          </Button>,
                        ) : <span>{createdAgo(p)}</span>}
                      </span>
                    </div>
                  );
                  })}
                    </div>
                  </section>
                ))}
              </div>
            ) : (
              <div ref={attachTable} className="min-h-0 overflow-auto rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="group border-b border-[var(--border-default)] text-left text-xs text-[var(--text-secondary)]">
                      <th className="w-8 py-2 pl-4 pr-0 font-normal">
                        <SelectBox checked={sel.all} indeterminate={sel.some} label={tl('list.selectAll')} onChange={sel.toggleAll} />
                      </th>
                      {sortTh('name', t('field.title'))}
                      {show('priority') && sortTh('priority', t('field.priority'))}
                      {sortTh('status', t('field.status'))}
                      {show('progress') && sortTh('progress', t('field.progress'))}
                      {show('lead') && <th className={th}>{t('field.lead')}</th>}
                      {show('issues') && <th className={th}>{t('field.issues')}</th>}
                      {show('start_date') && sortTh('start_date', t('field.startDate'))}
                      {show('due_date') && sortTh('due_date', t('field.dueDate'))}
                      {show('created_at') && sortTh('created_at', t('field.createdAt'))}
                      {show('last_activity_at') && sortTh('last_activity_at', t('view.lastActivity'))}
                      {showArchived && <th className={th}>{t('archive.archivedAt')}</th>}
                      <th className="w-10" />
                    </tr>
                  </thead>
                  <tbody>
                    {groups.filter((group) => group.rows.length).flatMap((group) => [
                      ...(grouping === 'none' ? [] : [<tr key={`group:${group.key}`}>
                        <th colSpan={20} scope="rowgroup" className="px-4 py-2 text-left text-xs font-medium text-[var(--text-secondary)]">
                          <span className="inline-block max-w-64 truncate align-middle" title={group.label}>{group.label}</span> · {group.rows.length}
                        </th>
                      </tr>]),
                      ...group.rows.map((p) => {
                      const lead = actorName(actors, p.lead_type, p.lead_id);
                      const checked = sel.selected.has(p.id);
                      return (
                        <tr
                          key={p.id}
                          className={cn(
                            'group cursor-pointer border-b border-[var(--border-default)] last:border-b-0 hover:bg-[var(--surface-hover)]',
                            checked && 'bg-[var(--surface-hover)]',
                          )}
                          onClick={() => renaming !== p.id && openProject(p.id)}
                          onContextMenu={(e) => {
                            setMenuId(p.id);
                            ctx.onContextMenu(e);
                          }}
                        >
                          <td className="py-2 pl-4 pr-0" onClick={(e) => e.stopPropagation()}>
                            <SelectBox checked={checked} label={tl('list.select', { name: p.title })} onChange={() => sel.toggle(p.id)} />
                          </td>
                          <td className="w-full max-w-0 px-2 py-2">
                            <span className="flex min-w-0 items-center gap-2">
                              <span className="flex w-5 shrink-0 justify-center">
                                <ProjectIcon value={p.icon} />
                              </span>
                              {title(p)}
                              {pinned.has(p.id) && <Pin size={12} className="shrink-0 text-[var(--text-tertiary)]" fill="currentColor" />}
                            </span>
                          </td>
                          {show('priority') && (
                            <td className={td}>
                              {inline(priorityPicker(p))}
                            </td>
                          )}
                          <td className={td}>
                            <span className="flex items-center gap-1.5">
                              {inline(statusPicker(p))}
                              <RunSignals signal={signals.get(p.id)} />
                            </span>
                          </td>
                          {show('progress') && (
                            <td className={td}>
                              <ProgressRing done={p.done_count} total={p.issue_count - p.cancelled_count} />
                            </td>
                          )}
                          {show('lead') && (
                            <td className={td}>
                              <span className="flex max-w-40">{inline(leadPicker(p, lead))}</span>
                            </td>
                          )}
                          {show('issues') && <td className={`${td} tabular-nums`}>{p.issue_count}</td>}
                          {show('start_date') && <td className={td}>{formatDate(p.start_date)}</td>}
                          {show('due_date') && <td className={td}>{formatDate(p.due_date)}</td>}
                          {show('created_at') && <td className={`${td} whitespace-nowrap text-[var(--text-secondary)]`}>{createdAgo(p)}</td>}
                          {show('last_activity_at') && <td className={td}>{formatRelative(Date.parse(p.last_activity_at ?? p.created_at), Date.now(), common)}</td>}
                          {showArchived && (
                            <td className={td}>
                              <div className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
                                <span>{archivedAgo(p)}</span>
                                {inline(
                                  <Button variant="secondary" size="xs" compact disabled={changingArchive} onClick={() => void restore([p])}>
                                    <ArchiveRestore size={13} />
                                    {t('action.restoreProject')}
                                  </Button>,
                                )}
                              </div>
                            </td>
                          )}
                          <td className="pr-2" onClick={(e) => e.stopPropagation()}>
                            {rowMenu(p)}
                          </td>
                        </tr>
                      );
                      }),
                    ])}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
        <ListBatchBar count={picked.length} onClear={sel.clear}>
          {picked.some((p) => !pinned.has(p.id)) && (
            <Button size="sm" variant="secondary" tone="quiet" onClick={() => void pinPicked()}>
              <Pin size={14} />
              {t('batch.pin')}
            </Button>
          )}
          <Button
            size="sm"
            variant="secondary"
            tone="quiet"
            disabled={changingArchive}
            onClick={() => void (showArchived ? restore(picked, sel.clear) : archive(picked, { onChanged: sel.clear }))}
          >
            {showArchived ? <ArchiveRestore size={14} /> : <Archive size={14} />}
            {t(showArchived ? 'archive.restore' : 'archive.confirm')}
          </Button>
          {canDelete && (
            <Button size="sm" variant="secondary" tone="quiet" className="text-[var(--error-fg)]" onClick={() => setDeleteTarget({ projects: picked, batch: true })}>
              <Trash2 size={14} />
              {t('action.delete')}
            </Button>
          )}
        </ListBatchBar>
      </div>
      {(() => {
        const p = menuId ? projects.find((x) => x.id === menuId) : undefined;
        return p && rowMenu(p, ctx);
      })()}
      {archiveDialog}
      {deleteTarget && (
        <ProjectDeleteDialog
          spaceId={spaceId}
          projects={deleteTarget.projects}
          batch={deleteTarget.batch}
          onClose={() => setDeleteTarget(null)}
          onArchiveInstead={(projects) => void archive(projects, {
            confirmed: true,
            onChanged: deleteTarget.batch ? sel.clear : undefined,
          })}
          onDeleted={() => {
            if (deleteTarget.batch) sel.clear();
            toast.success(t('batch.deleted', { count: deleteTarget.projects.length }));
          }}
        />
      )}
      <CreateProjectDialog
        open={creating}
        onOpenChange={setCreating}
        spaceId={spaceId}
        actors={actors}
        onCreated={(p) => navigate(teamPath(spaceId, `projects/${p.id}`))}
      />
    </TeamPage>
  );
}
