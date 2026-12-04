/**
 * 项目详情（照 Multica project-detail）：顶栏面包屑可返回项目列表，旁边有 置顶 + 「⋮」（和列表行同一份菜单）+「属性」开关；
 * 主栏是图标按钮 + 单行大号标题（超长省略、悬停看全名、点了或菜单「重命名项目」才编辑，清空了不存、提示「项目名称不能为空」）和项目内任务，标题行带项目下拉和视图页签。
 * （任务页同一个 IssuesView，限定本项目，默认看板、空列展开，显示配置按项目单存；工具条上常驻「添加已有任务」，空项目的空状态里也有）；
 * 概览正文展示项目描述和资源。右栏提供属性、项目进度、任务分布、最近动态。
 * 属性栏用 TeamPage 的「属性」开关收起（记住开合）；页面够宽（ASIDE_MIN_PAGE）时默认常驻、把看板往左挤（看板放不下的列靠右缘「›」和滚动条），
 * 不够宽时默认收起、点开浮在右侧（正文盖遮罩，点遮罩收回）；收起时标题下面留进度和「N 条任务运行失败」，有运行失败时「属性」开关上标红点；
 * 失败是某个资源拉不下来时，点「N 条任务运行失败」直接打开概览、滚到那张标红的资源卡（能看到原因和「编辑」）。
 * 项目数据没回来前画标题 + 正文 + 属性栏骨架；请求失败（不是 404）是红字 + 「重试」，404 才写「未找到该项目」。
 */
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { AlertCircle, ChevronDown, FolderOpen, ListTodo, Pin, Plus } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate, useParams } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError, qs, teamApi } from '../api';
import { ActorFace } from '../avatar/ActorAvatar';
import { ActivityRow } from '../components/ActivityRow';
import { LoadFailed, SkeletonDetail } from '../components/LoadStates';
import { TeamPage, WhenAsideHidden } from '../components/TeamPage';
import { TeamBreadcrumb } from '../components/TeamBreadcrumb';
import { TeamTip } from '../components/TeamTip';
import { EmptyState } from '../inbox/EmptyState';
import { IssuePickDialog } from '../issues/detail/DuplicatesSection';
import { CreateIssueDialog, type IssueDraft } from '../issues/CreateIssueDialog';
import { IssuesView } from '../issues/IssuesView';
import { SidebarSectionHeader } from '../issues/detail/SidebarSectionHeader';
import { DateField, ProjectPicker, useStatusLabel } from '../issues/pickers';
import { StatusIcon } from '../issues/icons';
import { useIssueCatalog } from '../issues/catalog';
import { useFailedRuns } from '../issues/useIssues';
import { useTeamEvents } from '../events';
import type { StatusCategory, TeamRun } from '../issues/types';
import { teamPath, useTeamSpaceId } from '../nav';
import { refreshTeamQueries, teamQueryClient } from '../query/client';
import { issueListKeys } from '../query/queries';
import { projectDetailKeys, projectDetailOptions, projectIssuesOptions, projectResourcesOptions, type ProjectIssue } from '../query/pageQueries';
import { ProgressBar, PropRow } from '../projects/controls';
import {
  type TeamProject,
  type TeamProjectResource,
  canDeleteProject,
  leadKey,
  parseLeadKey,
  resourceFailure,
  resourceMode,
  runErrorDetail,
  usePinnedProjects,
  useSpaceActors,
  canManageSshMachine,
} from '../projects/model';
import { LeadPicker, ProjectIconPicker, ProjectPriorityPicker, ProjectStatusPicker } from '../projects/pickers';
import { ArchivedProjectNotice, useProjectArchive } from '../projects/ProjectArchiveDialog';
import { ProjectDeleteDialog } from '../projects/ProjectDeleteDialog';
import { ProjectDescription } from '../projects/ProjectDescription';
import { ProjectDistribution, ProjectProgress, type ProjectDistributionFilter, type ProjectProgressData } from '../projects/ProjectProgress';
import { ProjectMenu } from '../projects/ProjectMenu';
import { ProjectAccess } from '../projects/ProjectAccess';
import { SubscribeProjectButton } from '../inbox/SubscribeProjectButton';
import { ResourcesSection } from '../projects/ResourcesSection';
import { useSpace } from '../spaces/useSpace';
import { rememberRecent } from '../search/recent';
import { ProjectWorkflowRow } from '../workflows/ProjectWorkflowRow';

const NO_RESOURCES: TeamProjectResource[] = [];
const NO_ISSUES: ProjectIssue[] = [];

/** 手动收起属性栏（所有项目共用一个偏好，照 Multica 记在本机） */
const ASIDE_HIDDEN_KEY = 'team.project.asideHidden';
/**
 * 页面（不含左侧导航）宽到这个值就常驻属性栏（照 Multica 的停靠栏）：1600 宽的窗口带 360 的侧栏（页面 1240）也常驻，
 * 再窄才收进「属性」开关。页面不到 ASIDE_WIDE_PAGE 时属性栏收到 288，多给看板一点。
 */
const ASIDE_MIN_PAGE = 1100;
const ASIDE_WIDE_PAGE = 1400;

/** 可折叠分区，与任务和目标侧栏共用标题控件。 */
function Section({ title, children, actions }: {
  title: ReactNode; children: ReactNode; actions?: ReactNode;
}) {
  const [open, setOpen] = useState(true);
  return (
    <section>
      <SidebarSectionHeader title={title} open={open} onToggle={() => setOpen(!open)} actions={actions} />
      {open && <div className="pl-2">{children}</div>}
    </section>
  );
}

/** 大号标题：平时是单行纯文本（超长省略，悬停看全名），点一下（或菜单「重命名项目」）才变成输入框；回车 / 失焦保存，Esc 放弃。 */
function ProjectTitle({
  title,
  draft,
  setDraft,
  onSave,
}: {
  title: string;
  /** 正在编辑时的草稿（null = 没在编辑） */
  draft: string | null;
  setDraft: (draft: string | null) => void;
  onSave: (title: string) => void;
}) {
  const { t } = useTranslation('teamProjects');
  const commit = () => {
    const next = draft?.trim();
    setDraft(null);
    // 清空了不存：提示一下，标题恢复成原名（setDraft(null) 已经让它显示原名）
    if (!next) return toast.error(t('detail.titleEmpty'));
    if (next !== title) onSave(next);
  };
  if (draft !== null) {
    return (
      <input
        autoFocus
        aria-label={t('field.title')}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) commit();
          if (e.key === 'Escape') setDraft(null);
        }}
        className="-mx-1.5 min-w-0 flex-1 rounded-md bg-[var(--surface-elevated)] px-1.5 text-xl font-semibold outline-none ring-1 ring-[var(--border-default)]"
      />
    );
  }
  return (
    <h2 className="min-w-0 flex-1 text-xl font-semibold leading-snug" title={title}>
      <button
        type="button"
        title={title}
        className="-mx-1.5 block max-w-full cursor-text truncate rounded-md px-1.5 text-left hover:bg-[var(--surface-hover)]"
        onClick={() => setDraft(title)}
      >
        {title}
      </button>
    </h2>
  );
}

/**
 * 「N 条任务运行失败」：点开列出这些任务、失败原因和报错里的具体原因（如「地址无法解析」），点一条进任务详情。
 * 给了 onClick 就不弹列表，点了交给调用方（用于切到概览并定位到出错的资源卡）。
 */
function FailedIssues({
  issues,
  runs,
  onOpen,
  onClick,
  className,
}: {
  issues: ProjectIssue[];
  runs: Map<string, TeamRun>;
  onOpen: (id: string) => void;
  onClick?: () => void;
  className?: string;
}) {
  const { t } = useTranslation('teamProjects');
  const tr = useTranslation('teamRuns').t;
  const failed = issues.filter((i) => runs.has(i.id));
  if (!failed.length) return null;
  const reason = (run: TeamRun) => {
    const code = run.failure_reason ?? 'agent_error.unknown';
    return tr(`failure.${code}`, { defaultValue: code });
  };
  const trigger = (
    <button
      type="button"
      className={cn('flex items-center gap-1.5 rounded-md text-xs text-[var(--error-fg)] hover:underline', className)}
      data-testid="project-failed-runs"
      onClick={onClick}
    >
      <AlertCircle size={13} />
      {t('detail.failedRuns', { count: failed.length })}
    </button>
  );
  if (onClick) return trigger;
  return (
    <Popover>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent align="start" className="z-[10001] w-80 p-1">
        {failed.map((issue) => {
          const run = runs.get(issue.id)!;
          const detail = runErrorDetail(run.error, t);
          return (
            <button
              key={issue.id}
              type="button"
              className="flex w-full flex-col items-start gap-0.5 rounded-md px-2 py-1.5 text-left hover:bg-[var(--surface-hover)]"
              onClick={() => onOpen(issue.id)}
            >
              <span className="flex w-full min-w-0 items-center gap-2 text-sm">
                <span className="shrink-0 text-xs tabular-nums text-[var(--text-secondary)]">{issue.identifier}</span>
                <span className="min-w-0 truncate">{issue.title}</span>
              </span>
              <span className="flex w-full min-w-0 items-center gap-1.5 text-xs text-[var(--error-fg)]">
                <ActorFace type="employee" id={run.employee_id} name={run.employee_name} />
                <span className="min-w-0 truncate">{run.employee_name} · {reason(run)}</span>
              </span>
              {detail && (
                <span className="line-clamp-2 w-full break-words text-xs text-[var(--text-secondary)]" title={run.error ?? undefined}>
                  {detail}
                </span>
              )}
            </button>
          );
        })}
      </PopoverContent>
    </Popover>
  );
}

type ProjectTab = 'overview' | 'issues' | 'activity';

interface ProjectActivity {
  id: string;
  action: 'created' | 'status_changed' | 'assignee_changed' | 'project_changed' | 'priority_changed'
    | 'start_date_changed' | 'due_date_changed' | 'title_changed' | 'duplicate_marked';
  created_at: string;
  actor_id: string;
  actor_type: 'member' | 'employee' | 'squad' | 'system';
  details: { from?: string; to?: string };
  issue: { id: string; identifier: string; title: string; status: string; status_category: StatusCategory | null };
}

function useProjectActivity(spaceId: string, projectId: string, enabled: boolean) {
  const queryKey = [...projectDetailKeys.detail(spaceId, projectId), 'activity'] as const;
  const { data, isError, refetch, fetchNextPage, hasNextPage, isFetchingNextPage } = useInfiniteQuery({
    queryKey,
    initialPageParam: '',
    enabled,
    queryFn: ({ pageParam }) => teamApi.get<{ entries: ProjectActivity[]; next_cursor: string | null }>(
      `/team/v1/projects/${encodeURIComponent(projectId)}/activity${qs({ before: pageParam })}`),
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  }, teamQueryClient);
  const entries = data?.pages.flatMap((page) => page.entries) ?? [];
  useTeamEvents((event) => {
    if (!enabled || event.space_id !== spaceId || !event.type.startsWith('issue:')) return;
    const payload = event.payload as { issue?: { project_id?: string }; prev?: { project_id?: string }; issue_id?: string };
    if (payload?.issue?.project_id === projectId || payload?.prev?.project_id === projectId
        || entries.some((entry) => entry.issue.id === payload?.issue_id)) {
      void refreshTeamQueries({ queryKey });
    }
  });
  return { entries, data, isError, refetch, fetchNextPage, hasNextPage, isFetchingNextPage };
}

function ProjectActivityList({ activity, onOpen, compact = false }: {
  activity: ReturnType<typeof useProjectActivity>;
  onOpen: (id: string) => void;
  compact?: boolean;
}) {
  const { t } = useTranslation('teamProjects');
  const catalog = useIssueCatalog();
  const statusLabel = useStatusLabel();
  const { entries, data, isError, refetch, fetchNextPage, hasNextPage, isFetchingNextPage } = activity;
  if (compact && !entries.length && data && !isError) return <p className="text-xs text-[var(--text-secondary)]">{t('activity.empty')}</p>;
  if (isError) return <LoadFailed message={t('activity.loadFailed')} onRetry={() => void refetch()} />;
  if (!data) return <SkeletonDetail />;
  if (!entries.length && !hasNextPage) return <EmptyState icon={ListTodo} title={t('activity.empty')} />;
  return (
    <div className={compact ? undefined : 'mx-auto w-full max-w-3xl px-5'}>
      <ol className="divide-y divide-[var(--border-default)]">
        {(compact ? entries.slice(0, 5) : entries).map((entry) => {
          const { issue, details } = entry;
          const currentStatus = catalog.status(issue.status);
          const title = issue.identifier + ' ' + issue.title;
          const action = entry.action === 'status_changed' && details.from && details.to
            ? t('activity.status_transition', {
              from: statusLabel(catalog.status(details.from), details.from),
              to: statusLabel(catalog.status(details.to), details.to),
            })
            : t(`activity.${entry.action}`);
          return (
            <ActivityRow key={entry.id} actor={{ type: entry.actor_type, id: entry.actor_id }}
              systemLabel={t('activity.system')} action={<span className="min-w-0 break-words">{action}</span>}
              timestamp={entry.created_at}
              subject={
                <button type="button" className="flex min-w-0 items-center gap-1.5 text-left hover:underline"
                  title={title} aria-label={title} aria-description={statusLabel(currentStatus, issue.status)}
                  onClick={() => onOpen(issue.id)}>
                  <span aria-hidden className="inline-flex shrink-0">
                    <StatusIcon status={currentStatus} statusKey={issue.status} category={issue.status_category} />
                  </span>
                  <span className="truncate">{title}</span>
                </button>
              }>
              {!compact && entry.action === 'title_changed' && details.from && (
                <p className="truncate text-xs text-muted-foreground" title={details.from}>
                  {t('activity.formerTitle', { title: details.from })}
                </p>
              )}
            </ActivityRow>
          );
        })}
      </ol>
      {!compact && hasNextPage && <Button size="sm" variant="secondary" compact className="my-3" loading={isFetchingNextPage}
        onClick={() => void fetchNextPage()}>{t('activity.more')}</Button>}
    </div>
  );
}

export function ProjectDetailPage() {
  const spaceId = useTeamSpaceId();
  const projectId = useParams<{ projectId: string }>().projectId ?? '';
  return <ProjectDetail key={`${spaceId}:${projectId}`} spaceId={spaceId} projectId={projectId} />;
}

function ProjectDetail({ spaceId, projectId }: { spaceId: string; projectId: string }) {
  const { t } = useTranslation('teamProjects');
  const ti = useTranslation('teamIssues').t;
  const navigate = useNavigate();
  const { actors, role } = useSpaceActors(spaceId);
  const { space, myId } = useSpace(spaceId);
  const tabKey = myId ? `team.project.tab:${myId}:${spaceId}:${projectId}` : '';
  const [tabChoice, setTabChoice] = useState<{ key: string; tab: ProjectTab } | null>(null);
  let savedTab: string | null = null;
  try {
    savedTab = tabKey ? localStorage.getItem(tabKey) : null;
  } catch {
    // 未开放本地存储时，本次打开仍可切换。
  }
  const showTab = useCallback((next: ProjectTab) => {
    setTabChoice({ key: tabKey, tab: next });
    try {
      if (tabKey) localStorage.setItem(tabKey, next);
    } catch {
      // 未开放本地存储时，本次打开仍可切换。
    }
  }, [tabKey]);
  const { pinned, toggle } = usePinnedProjects(spaceId);
  const failedRuns = useFailedRuns(spaceId);
  const detail = useQuery(projectDetailOptions(spaceId, projectId), teamQueryClient);
  const project = detail.data ?? null;
  const rememberedTab = savedTab === 'overview' || savedTab === 'issues' || savedTab === 'activity' ? savedTab : 'overview';
  const tab = tabChoice?.key === tabKey ? tabChoice.tab : project?.issue_count === 0 ? 'overview' : rememberedTab;
  const progress = useQuery({
    queryKey: [...projectDetailKeys.detail(spaceId, projectId), 'progress'],
    queryFn: ({ signal }) => teamApi.get<ProjectProgressData>(
      `/team/v1/projects/${encodeURIComponent(projectId)}/progress`, signal),
    enabled: !!project && !detail.isError,
  }, teamQueryClient);
  const activity = useProjectActivity(spaceId, projectId, !!project && !detail.isError);
  const [drilldown, setDrilldown] = useState<{ projectKey: string; filter: ProjectDistributionFilter } | null>(null);
  const distributionFilter = drilldown && drilldown.projectKey === tabKey ? drilldown.filter : null;
  const filterTasks = (filter: ProjectDistributionFilter) => {
    setDrilldown({ projectKey: tabKey, filter });
    showTab('issues');
  };
  const [deleteTarget, setDeleteTarget] = useState<TeamProject | null>(null);
  const { archive, restore, busy: changingArchive, offerAfterCompletion, dialog: archiveDialog } = useProjectArchive(spaceId);
  useEffect(() => {
    if (project) rememberRecent(spaceId, { type: 'project', id: project.id, title: project.title, icon: project.icon });
  }, [spaceId, project?.id, project?.title, project?.icon]); // eslint-disable-line react-hooks/exhaustive-deps
  const resources = useQuery(projectResourcesOptions(spaceId, projectId), teamQueryClient).data ?? NO_RESOURCES;
  const issues = useQuery(projectIssuesOptions(spaceId, projectId), teamQueryClient).data ?? NO_ISSUES;
  const failure = detail.error ? decodeTeamError(detail.error) : null;
  const missing = failure?.status === 404 || failure?.status === 403;
  /** 没拿到项目、又不是 404（断网 / 服务端出错）：给「重试」 */
  const loadError = failure && !missing && !project ? failure.message : null;
  const setProject = useCallback(
    (next: TeamProject | ((cur: TeamProject | undefined) => TeamProject | undefined)) =>
      teamQueryClient.setQueryData<TeamProject>(projectDetailKeys.detail(spaceId, projectId), (cur) =>
        typeof next === 'function' ? next(cur) : next,
      ),
    [spaceId, projectId],
  );
  const reload = useCallback(() => {
    for (const queryKey of projectDetailKeys.allOf(spaceId, projectId)) void teamQueryClient.invalidateQueries({ queryKey });
  }, [spaceId, projectId]);
  const [creating, setCreating] = useState<Partial<IssueDraft> | null>(null);
  const [created, setCreated] = useState<string | null>(null);
  /** 「添加已有任务」的选任务弹窗（工具条常驻、空状态里也有，共用这一个）：选中就把它的项目改成这个 */
  const [adding, setAdding] = useState(false);
  const addExisting = async (issue: { id: string }) => {
    try {
      await teamApi.patch(`/team/v1/issues/${encodeURIComponent(issue.id)}`, { project_id: projectId });
      toast.success(t('detail.issueAdded'));
      setCreated(issue.id);
      void refreshTeamQueries({ queryKey: issueListKeys.all(spaceId) });
      reload();
    } catch (e) {
      toast.error(decodeTeamError(e).message);
    }
  };
  const [titleDraft, setTitleDraft] = useState<string | null>(null);
  const fixed = useMemo(() => ({
    project: [projectId],
    ...(distributionFilter ? { status_category: ['unstarted', 'started', 'done'] } : {}),
  }), [projectId, distributionFilter]);
  const transientFilters = useMemo(() => distributionFilter
    ? { [distributionFilter.field]: [distributionFilter.value], archived: true }
    : undefined, [distributionFilter]);
  const projectFailed = useMemo(() => issues.flatMap((i) => failedRuns.get(i.id) ?? []), [issues, failedRuns]);
  const failingResource = useMemo(() => resources.find((r) => resourceFailure(r, projectFailed)), [resources, projectFailed]);
  /** 概览资源定位；n 每点一次加一，重复点也会再滚一次。 */
  const [focusResource, setFocusResource] = useState<{ id: string; n: number; edit?: boolean } | null>(null);
  const openResource = useCallback((id: string, edit = false) => {
    showTab('overview');
    setDrilldown(null);
    setFocusResource((current) => ({ id, n: (current?.n ?? 0) + 1, edit }));
  }, [showTab]);
  // ?fix=repo（自动化「去项目改仓库地址」）：打开概览并编辑出问题的资源。参数留在地址里，
  // 同一次进入（location.key）只打开一次，资源列表刷新不会再弹编辑
  const location = useLocation();
  const fixHandled = useRef<string | null>(null);
  useEffect(() => {
    if (fixHandled.current === location.key || new URLSearchParams(location.search).get('fix') !== 'repo') return;
    const target = failingResource ?? resources.find((r) => resourceMode(r) === 'worktree');
    if (!target) return;
    fixHandled.current = location.key;
    openResource(target.id, true);
  }, [location.key, location.search, resources, failingResource, openResource]);

  // 打开着的项目被删：回项目列表（有旧数据的重取遇 404 / 403 才是被删，首次就取不到走「未找到」）
  const hadProject = useRef<string | null>(null);
  useEffect(() => {
    if (project) hadProject.current = projectId;
    else if (missing && hadProject.current === projectId) navigate(teamPath(spaceId, 'projects'));
  }, [project, missing, projectId, spaceId, navigate]);

  useEffect(() => {
    if (!created) return;
    const h = setTimeout(() => setCreated(null), 2000);
    return () => clearTimeout(h);
  }, [created]);

  const projectRef = useRef(project);
  projectRef.current = project;
  /** 先显示新值，失败只退回这次改的字段并 toast（照 Multica useUpdateProject 的乐观更新）；返回是否成功 */
  const update = useCallback(
    async (patch: Record<string, unknown>) => {
      const before = projectRef.current;
      setProject((cur) => (cur ? { ...cur, ...patch } : cur));
      try {
        const next = await teamApi.patch<TeamProject>(`/team/v1/projects/${projectId}`, patch);
        // 只合并本次改的字段：并发的几次 PATCH 乱序返回时，不会用旧响应盖掉别的字段的新值
        const mine = Object.fromEntries(Object.keys(patch).map((k) => [k, next[k as keyof TeamProject]]));
        setProject((cur) => (cur ? { ...cur, ...mine } : cur));
        if (before && patch.status === 'completed') offerAfterCompletion(before);
        return true;
      } catch (e) {
        const back = Object.fromEntries(Object.keys(patch).map((k) => [k, before?.[k as keyof TeamProject]]));
        setProject((cur) => (cur ? { ...cur, ...back } : cur));
        toast.error(e instanceof Error ? e.message : String(e));
        return false;
      }
    },
    [projectId, setProject, offerAfterCompletion],
  );

  const projectsPath = teamPath(spaceId, 'projects') + (location.state?.projectListArchived === true ? '?archived=1' : '');
  const breadcrumb = (
    <TeamBreadcrumb
      segments={[{ label: t('page.title'), to: projectsPath }]}
      leaf={project && <span className="truncate" title={project.title}>{project.title}</span>}
    />
  );

  if (missing && !deleteTarget) {
    return (
      <TeamPage title={breadcrumb}>
        <p className="p-6 text-sm text-[var(--text-secondary)]">{t('detail.notFound')}</p>
      </TeamPage>
    );
  }
  if (!project) {
    return (
      <TeamPage title={breadcrumb}>
        {loadError ? <LoadFailed message={loadError} onRetry={reload} /> : <SkeletonDetail aside />}
      </TeamPage>
    );
  }

  const isPinned = pinned.has(project.id);
  const openIssue = (id: string) => navigate(teamPath(spaceId, `issues/${id}`));
  const resourceSection = (
    <section>
      <ResourcesSection
        spaceId={spaceId}
        projectId={projectId}
        resources={resources}
        failedRuns={projectFailed}
        focus={focusResource}
        onEditFocused={(request) => setFocusResource((current) =>
          current?.n === request ? { ...current, edit: false } : current)}
        canManageSsh={canManageSshMachine(space?.role, project, myId)}
        onChanged={reload}
        onError={toast.error}
      />
    </section>
  );
  const insights = (
    <>
      <Section title={t('field.progress')}>
        {progress.data?.history ? <ProjectProgress data={progress.data} dueDate={project.due_date} /> : (
          <ProgressBar done={project.done_count} total={project.issue_count - project.cancelled_count} wide />
        )}
        {progress.isError && <LoadFailed message={t('insights.loadFailed')} onRetry={() => void progress.refetch()} />}
        {project.issue_count > 0 && <FailedIssues issues={issues} runs={failedRuns} onOpen={openIssue} className="mt-2" />}
      </Section>
      {!!progress.data?.scope && <Section title={t('insights.distribution')}>
        <ProjectDistribution data={progress.data} onFilter={filterTasks} />
      </Section>}
      <Section title={t('insights.recent')} actions={
        <Button size="xs" variant="secondary" tone="quiet" compact
          onClick={() => showTab('activity')}>{t('insights.viewActivity')}</Button>
      }>
        <ProjectActivityList activity={activity} onOpen={openIssue} compact />
      </Section>
    </>
  );
  const renderAside = (showInsights: boolean) => (
    <div className="flex flex-col gap-3 py-3 pl-3" data-testid="project-aside-sections">
      <Section title={t('detail.properties')}>
        <PropRow label={t('field.status')}>
          <ProjectStatusPicker value={project.status} onChange={(v) => void update({ status: v })} />
        </PropRow>
        <PropRow label={t('field.priority')}>
          <ProjectPriorityPicker value={project.priority} onChange={(v) => void update({ priority: v })} />
        </PropRow>
        <PropRow label={t('field.lead')}>
          <LeadPicker actors={actors} value={leadKey(project.lead_type, project.lead_id)} onChange={(k) => void update(parseLeadKey(k))} />
        </PropRow>
        <PropRow label={t('field.startDate')}>
          <DateField value={project.start_date} onChange={(v) => void update({ start_date: v })} ariaLabel={t('field.startDate')} />
        </PropRow>
        <PropRow label={t('field.dueDate')}>
          <DateField value={project.due_date} onChange={(v) => void update({ due_date: v })} ariaLabel={t('field.dueDate')} />
        </PropRow>
        <PropRow label={t('access.label')}>
          <ProjectAccess spaceId={spaceId} project={project} onSaved={setProject} />
        </PropRow>
        <ProjectWorkflowRow
          key={project.id}
          spaceId={spaceId}
          project={{
            id: project.id,
            title: project.title,
            lead_type: project.lead_type,
            lead_id: project.lead_id,
            workflow_id: project.workflow_id ?? null,
          }}
        />
      </Section>
      {showInsights && insights}
    </div>
  );

  return (
    <>
      <TeamPage
        title={breadcrumb}
        actions={
          <>
            <Button variant="secondary" size="sm" compact onClick={() => navigate(teamPath(spaceId, `projects/${project.id}/files`))}>
              <FolderOpen size={14} /> {t('files.title')}
            </Button>
            <TeamTip text={isPinned ? t('action.unpin') : t('action.pin')}>
              <Button
                variant="secondary"
                tone="quiet"
                size="sm"
                compact
                aria-label={isPinned ? t('action.unpin') : t('action.pin')}
                aria-pressed={isPinned}
                onClick={() => void toggle(project.id).catch((e: Error) => toast.error(e.message))}
              >
                <Pin size={14} fill={isPinned ? 'currentColor' : 'none'} />
              </Button>
            </TeamTip>
            <SubscribeProjectButton projectId={project.id} spaceId={spaceId} />
            <ProjectMenu
              projectId={project.id}
              className="flex h-7 w-7 items-center justify-center"
              pinned={isPinned}
              onRename={() => setTitleDraft(project.title)}
              onTogglePin={() => void toggle(project.id).catch((e: Error) => toast.error(e.message))}
              onDelete={canDeleteProject(role) ? () => setDeleteTarget(project) : undefined}
              archived={!!project.archived_at}
              deleting={!!deleteTarget}
              onToggleArchive={() => void (project.archived_at ? restore([project]) : archive([project]))}
            />
          </>
        }
        aside={renderAside(true)}
        floatingAside={renderAside(false)}
        asideCollapseKey={ASIDE_HIDDEN_KEY}
        asideResizeKey="team.projectAsideWidth"
        asideMinPage={ASIDE_MIN_PAGE}
        asideWidePage={ASIDE_WIDE_PAGE}
        asideNarrowWidth={288}
        asideBadge={projectFailed.length > 0}
      >
        <div className="flex h-full flex-col">
          <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 px-5 pb-2 pt-4" data-testid="project-title-row">
            <div className="flex min-h-9 min-w-0 max-w-full items-center gap-2">
              <ProjectIconPicker value={project.icon} onChange={(icon) => void update({ icon })} size="lg" />
              <ProjectTitle title={project.title} draft={titleDraft} setDraft={setTitleDraft} onSave={(title) => void update({ title })} />
              <ProjectPicker
                value={project.id}
                switchFrom={project}
                onChange={(id) => {
                  if (id && id !== project.id) navigate(teamPath(spaceId, `projects/${encodeURIComponent(id)}`), { state: location.state });
                }}
                trigger={
                  <button type="button" aria-label={t('page.switchProject')}
                    className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]">
                    <ChevronDown size={14} aria-hidden />
                  </button>
                }
              />
            </div>
            <nav aria-label={t('tabs.label')} className="flex min-h-9 max-w-full items-stretch overflow-x-auto">
              {(['overview', 'issues', 'activity'] as const).map((name) => (
                <button key={name} type="button"
                  className={cn('flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-2 text-xs focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]',
                    tab === name ? 'border-current font-medium text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground')}
                  aria-current={tab === name ? 'page' : undefined} onClick={() => { setDrilldown(null); showTab(name); }}>
                  {t(`tabs.${name}`)}
                  {name === 'issues' && <span aria-hidden className="tabular-nums text-muted-foreground">{project.issue_count}</span>}
                </button>
              ))}
            </nav>
          </div>
          {project.archived_at && (
            <ArchivedProjectNotice restoring={changingArchive} onRestore={() => void restore([project])} />
          )}
          {tab !== 'overview' && <WhenAsideHidden>
            <div className="flex shrink-0 items-center gap-4 px-5 pb-2" data-testid="project-summary">
              <div className="w-48">
                <ProgressBar done={project.done_count} total={project.issue_count - project.cancelled_count} wide />
              </div>
              <FailedIssues
                issues={issues}
                runs={failedRuns}
                onOpen={openIssue}
                onClick={
                  failingResource && (() => openResource(failingResource.id))
                }
              />
            </div>
          </WhenAsideHidden>}
          {tab === 'overview' && (
            <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
              <div className="mx-auto flex max-w-3xl flex-col gap-4">
                <Section title={t('field.description')} actions={
                  <span className="shrink-0 text-xs text-[var(--text-secondary)]">{t('insights.descriptionContext')}</span>
                }>
                  <ProjectDescription key={projectId} spaceId={spaceId} projectId={projectId} value={project.description ?? ''} onSaved={setProject} compact />
                </Section>
                <div className="border-t border-[var(--border-default)] pt-3">{resourceSection}</div>
                <WhenAsideHidden><div className="space-y-3">{insights}</div></WhenAsideHidden>
              </div>
            </div>
          )}
          {tab === 'activity' && (
            <div className="min-h-0 flex-1 overflow-y-auto">
              <ProjectActivityList activity={activity} onOpen={openIssue} />
            </div>
          )}
          {tab === 'issues' && <div className="min-h-0 flex-1">
            <IssuesView
              key={distributionFilter ? `${projectId}:${distributionFilter.field}:${distributionFilter.value}` : projectId}
              spaceId={spaceId}
              fixed={fixed}
              transientFilters={transientFilters}
              storageKey={`team.issues.view.${spaceId}.project.${projectId}`}
              defaultMode="board"
              onCreate={project.archived_at ? undefined : (defaults) => setCreating(defaults as Partial<IssueDraft>)}
              toolbarExtra={(distributionFilter || !project.archived_at) && <>
                {distributionFilter && <Button variant="secondary" size="sm" compact onClick={() => setDrilldown(null)}>
                  {t('insights.clearDistribution')}
                </Button>}
                {!project.archived_at && <Button variant="secondary" size="sm" compact onClick={() => setAdding(true)}>
                  {t('detail.addExistingIssue')}
                </Button>}
              </>}
              highlightId={created}
              empty={
                <EmptyState
                  icon={ListTodo}
                  title={t('detail.issuesEmpty')}
                  hint={t('detail.issuesEmptyHint')}
                  action={project.archived_at ? undefined : (
                    <>
                      <Button variant="cta" size="sm" compact onClick={() => setCreating({})}>
                        <Plus className="h-3.5 w-3.5" />
                        {ti('create.button')}
                      </Button>
                      <Button variant="secondary" size="sm" compact onClick={() => setAdding(true)}>
                        {t('detail.addExistingIssue')}
                      </Button>
                    </>
                  )}
                />
              }
            />
          </div>}
        </div>
      </TeamPage>
      {archiveDialog}
      {deleteTarget && (
        <ProjectDeleteDialog
          spaceId={spaceId}
          projects={[deleteTarget]}
          onClose={() => setDeleteTarget(null)}
          onArchiveInstead={(projects) => void archive(projects, { confirmed: true })}
          onDeleted={() => {
            toast.success(t('batch.deleted', { count: 1 }));
            navigate(teamPath(spaceId, 'projects'));
          }}
        />
      )}
      <IssuePickDialog
        spaceId={spaceId}
        excludeIds={[]}
        hide={(i) => i.project_id === projectId}
        open={adding}
        onOpenChange={setAdding}
        title={t('detail.addExistingIssue')}
        onPick={(i) => void addExisting(i)}
      />
      <CreateIssueDialog
        spaceId={spaceId}
        open={creating !== null}
        onOpenChange={(open) => !open && setCreating(null)}
        defaults={{ ...creating, project_id: projectId }}
        onCreated={(issue) => setCreated(issue.id)}
      />
    </>
  );
}
