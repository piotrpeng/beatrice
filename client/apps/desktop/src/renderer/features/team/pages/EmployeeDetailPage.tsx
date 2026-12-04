/**
 * 数字员工详情（照 Multica agent-detail-page）：标题区左边头像、名字 + 工作状态（运行中 n / 并发上限）、描述，
 * 右边「对话」+ 实心「分配任务」+「⋯」（编辑 / 复制 / 转交所有者 / 归档）；
 * 顶部页签照 Multica agent-overview-pane：概览、工作、能力、工位、设置；「能力」（指令 / Skill / MCP / 工具）和「设置」（常规 / 谁能用 / 环境变量 / SSH 主机 /
 * 改动记录）里左侧再一列小导航。标题区、归档横幅、顶部页签固定在正文上面不随它滚动，左侧小导航在宽窗口里吸顶，只有页签内容滚动。概览里「查看全部」就地换成完整运行列表（带筛选）。「工作」照 Multica ActorIssuesPanel：
 * 「已分配 / 已创建」两档，下面是任务页同一个列表（只有列表视图，按负责人 / 创建者定死这名员工）；右侧属性栏见 Properties，可以收起。
 * 已归档时标题区下面一条横幅说明归档意味着什么，右侧「恢复」。
 * 指令、设置有没保存的修改时，切页签或离开页面先问：主按钮（Ctrl+Enter）是「继续编辑」，「放弃修改」是次要按钮。按 can_manage 控制可编辑。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { useQuery } from '@tanstack/react-query';
import { Archive, ChevronRight, ListTodo, MessageSquare, Plus, Settings2 } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useBlocker, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError } from '../api';
import { ActorField, actorOption } from '../components/ActorField';
import { LoadFailed, SkeletonDetail } from '../components/LoadStates';
import { PropertyGrid, PropertyLinkRow, PropertyRow } from '../components/PropertyRow';
import { TeamPage } from '../components/TeamPage';
import { TeamBreadcrumb } from '../components/TeamBreadcrumb';
import { ZoomableAvatar } from '@/components/avatar/ZoomableAvatar';
import { ActorAvatar } from '../avatar/ActorAvatar';
import { useEmployeeStats, windowSummary } from '../employees/activity';
import { AccessBadge, EmployeeMenu, WorkloadBadge, useEmployeeActions } from '../employees/EmployeeBits';
import { RevisionsTab } from '../employees/EmployeeRevisions';
import { RunsOverview, RunsTab } from '../employees/EmployeeRuns';
import { useChannelsConfig } from '../channels/ChannelParts';
import { EmployeeChannelsTab } from '../channels/EmployeeChannelsTab';
import { EnvTab, InstructionsTab, SettingsTab, SshTab, StartersCard, TAB_BODY, type DetailTab } from '../employees/EmployeeTabs';
import { ENGINE_LABEL, employeeApi, workloadOf, type EmployeeRun, type SpaceMember, type TeamEmployee } from '../employees/types';
import { useSpaceMembers } from '../employees/useEmployees';
import { teamQueryClient } from '../query/client';
import { employeeDetailOptions, employeeKeys, employeeRunsOptions } from '../query/pageQueries';
import { EmptyState } from '../inbox/EmptyState';
import { CreateIssueDialog, type IssueDraft } from '../issues/CreateIssueDialog';
import { useIssueCreatedToast } from '../issues/createdToast';
import { IssuesView } from '../issues/IssuesView';
import { RunTranscriptDialog } from '../issues/detail/ExecutionLog';
import { SidebarSectionHeader } from '../issues/detail/SidebarSectionHeader';
import { EmployeeMcpTab } from '../mcp/EmployeeMcpTab';
import { teamPath, useTeamSpaceId } from '../nav';
import { rememberRecent } from '../search/recent';
import { CopyToSpaceDialog } from '../spaces/CopyToSpaceDialog';
import { EmployeeSkillsTab } from '../skills/EmployeeSkillsTab';
import { EmployeeUsageCard } from '../usage/EmployeeUsageCard';
import { TabIndicator } from '../components/motion';

// 「工位」页签带着整套文件浏览和终端，按需加载
const EmployeeWorkspaceTab = lazy(() =>
  import('../employees/EmployeeWorkspaceTab').then((m) => ({ default: m.EmployeeWorkspaceTab })),
);

export function EmployeeDetailPage() {
  const spaceId = useTeamSpaceId();
  return (
    <EmployeeDetail spaceId={spaceId} />
  );
}

/**
 * 有没保存的修改时问一句；没有确认框（测试 / 外层没挂 provider）就直接放行。
 * 主按钮（Ctrl+Enter）是「继续编辑」，只有点「放弃修改」才离开；Esc、点外面也算继续编辑。
 */
function useDiscardGuard(dirty: boolean) {
  const { t } = useTranslation('teamEmployees');
  const confirm = useOptionalConfirmDialog();
  const ask = useCallback(
    async () =>
      !dirty ||
      !confirm ||
      (await confirm.confirmThree({
        title: t('unsaved.title'),
        description: t('unsaved.body'),
        confirmText: t('unsaved.keep'),
        tertiaryText: t('unsaved.discard'),
        tertiaryTone: 'danger',
        showCancel: false,
        autoFocusConfirm: true,
      })) === 'tertiary',
    [confirm, dirty, t],
  );
  // 离开这个页面（点侧栏、去任务页、换一名员工）
  const blocker = useBlocker(({ currentLocation, nextLocation }) => dirty && currentLocation.pathname !== nextLocation.pathname);
  const latest = useRef(blocker);
  latest.current = blocker;
  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    void ask().then((ok) => (ok ? latest.current.proceed?.() : latest.current.reset?.()));
  }, [blocker.state]); // 只在刚被拦下时问一次
  return ask;
}

const NO_RUNS: EmployeeRun[] = [];

type Section = 'overview' | 'work' | 'capabilities' | 'workspace' | 'settings';

/** 顶部页签下的各页；只有一页的页签没有左侧小导航。工位、环境变量、SSH 主机只给能管它的人；
 * 「集成」（聊天工具渠道）只在控制面开放了渠道时出现 */
function sectionViews(section: Section, manage: boolean, channels: boolean): DetailTab[] {
  if (section === 'capabilities') return ['instructions', 'skills', 'mcp', 'tools', ...(channels ? (['integrations'] as DetailTab[]) : [])];
  if (section === 'settings') return manage ? ['general', 'access', 'env', 'ssh', 'history'] : ['general', 'access', 'history'];
  return [section];
}

const sectionOf = (view: DetailTab): Section =>
  view === 'instructions' || view === 'skills' || view === 'mcp' || view === 'tools' || view === 'integrations' ? 'capabilities'
    : view === 'general' || view === 'access' || view === 'env' || view === 'ssh' || view === 'history' ? 'settings'
      : view;

function EmployeeDetail({ spaceId }: { spaceId: string }) {
  const { t } = useTranslation('teamEmployees');
  const tabList = useRef<HTMLElement>(null);
  const { employeeId = '' } = useParams<{ employeeId: string }>();
  const navigate = useNavigate();
  const members = useSpaceMembers(spaceId);
  const detail = useQuery(employeeDetailOptions(spaceId, employeeId), teamQueryClient);
  const runsQuery = useQuery(employeeRunsOptions(spaceId, employeeId), teamQueryClient);
  const employee = detail.data ?? null;
  useEffect(() => {
    if (employee) rememberRecent(spaceId, { type: 'employee', id: employee.id, name: employee.name, avatar: employee.avatar });
  }, [spaceId, employee?.id, employee?.name, employee?.avatar]); // eslint-disable-line react-hooks/exhaustive-deps
  const runs = runsQuery.data ?? NO_RUNS;
  const runsLoaded = !runsQuery.isPending;
  // 已经有数据时（事件触发的重取失败）不换页，只在首次取不到时整页提示；404「不存在」、403「无权查看」
  // 无论有没有旧数据都换成整页提示（照 Multica agent-detail-page：权限被收回后不留旧快照）
  const failure = detail.error ? decodeTeamError(detail.error) : null;
  const forbidden = failure?.status === 403;
  const missing = failure?.status === 404 || forbidden;
  const loadError = failure && !missing && !employee ? failure.message : null;
  const setEmployee = useCallback(
    (e: TeamEmployee) => teamQueryClient.setQueryData(employeeKeys.detail(spaceId, employeeId), e),
    [spaceId, employeeId],
  );
  // `?tab=settings`：失败卡片「换模型分组」直接打开设置页签
  const [params] = useSearchParams();
  const listScope = useLocation().state?.employeeListScope;
  // `?tab=workspace&run=<id>`：运行记录上的「打开工位」直接定位到那次运行的目录
  const landingTab: DetailTab = params.get('tab') === 'settings' ? 'general' : params.get('tab') === 'workspace' ? 'workspace' : 'overview';
  const focusRun = params.get('run');
  const [tab, setTab] = useState<DetailTab>(landingTab);
  const [allRuns, setAllRuns] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [assigning, setAssigning] = useState(false);
  const [transferring, setTransferring] = useState(false);
  const [copying, setCopying] = useState(false);
  const [transcript, setTranscript] = useState<EmployeeRun | null>(null);
  const askDiscard = useDiscardGuard(dirty);

  // 员工 / 运行 / Skill / 成员事件由缓存规则失效；这里是自己操作后的立即重取
  const load = useCallback(() => {
    void teamQueryClient.invalidateQueries({ queryKey: employeeKeys.detail(spaceId, employeeId) });
    void teamQueryClient.invalidateQueries({ queryKey: employeeKeys.runs(spaceId, employeeId) });
  }, [employeeId, spaceId]);
  useEffect(() => setTab(landingTab), [employeeId, landingTab]);
  const actions = useEmployeeActions(spaceId, load);
  const channels = useChannelsConfig().enabled;
  const listPath = teamPath(spaceId, 'employees') + (listScope === 'all' || listScope === 'archived' ? `?scope=${listScope}` : '');
  const back = () => navigate(listPath);
  const crumb = (leaf?: ReactNode) => <TeamBreadcrumb segments={[{ label: t('title'), to: listPath }]} leaf={leaf} />;
  const switchTab = (next: DetailTab) => {
    setAllRuns(false);
    if (next === tab) return;
    const go = () => {
      setDirty(false);
      setTab(next);
    };
    if (!dirty) return go();
    void askDiscard().then((ok) => ok && go());
  };

  if (missing || !employee) {
    const backToList = (
      <Button size="sm" compact tone="quiet" onClick={back}>
        {t('detail.backToList')}
      </Button>
    );
    return (
      <TeamPage title={crumb()}>
        {missing ? (
          <LoadFailed
            title={t(forbidden ? 'detail.noAccessTitle' : 'detail.notFoundTitle')}
            message={t(forbidden ? 'detail.noAccess' : 'detail.notFound')}
          >
            {backToList}
          </LoadFailed>
        ) : loadError !== null ? (
          <LoadFailed
            title={t('detail.loadFailedTitle')}
            message={loadError || t('detail.loadFailedDefault')}
            onRetry={load}
          >
            {backToList}
          </LoadFailed>
        ) : (
          <SkeletonDetail aside />
        )}
      </TeamPage>
    );
  }

  const manage = Boolean(employee.can_manage);
  const archived = Boolean(employee.archived_at);
  const invocable = Boolean(employee.can_invoke) && !archived;
  const sections: Section[] = ['overview', 'work', 'capabilities', ...(manage ? (['workspace'] as Section[]) : []), 'settings'];
  // 地址里的 ?tab= 不在可见页里（非管理员的 workspace）时显示概览
  const visible = sections.flatMap((s) => sectionViews(s, manage, channels));
  const current: DetailTab = visible.includes(tab) ? tab : 'overview';
  const section = sectionOf(current);
  const subViews = sectionViews(section, manage, channels);

  return (
    <TeamPage
      title={crumb(
        <span className="truncate" title={employee.name}>
          {employee.name}
        </span>,
      )}
      aside={<Properties employee={employee} spaceId={spaceId} workload={workloadOf(runs, employee.id)} onOpen={switchTab} />}
      asideCollapseKey="team.employeeDetail.asideHidden"
      pinned={
        <>
          <header className="flex flex-wrap items-start gap-x-6 gap-y-3 px-6 pt-6">
            <div className="flex min-w-0 flex-1 basis-[420px] items-start gap-4">
              <ZoomableAvatar kind="employee" avatar={employee.avatar} name={employee.name} />
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                  <h2 className="min-w-0 truncate text-20 font-semibold text-[var(--settings-section-title)]" title={employee.name}>
                    {employee.name}
                  </h2>
                  {archived ? (
                    <span className="shrink-0 rounded-full bg-[var(--surface-chip)] px-2 py-0.5 text-12 font-medium text-[var(--text-secondary)]">
                      {t('archived')}
                    </span>
                  ) : (
                    <WorkloadBadge {...workloadOf(runs, employee.id)} limit={employee.max_concurrent} />
                  )}
                </div>
                <p className={cn('text-13', employee.description ? 'text-[var(--text-primary)]' : 'text-[var(--text-secondary)]')}>
                  {employee.description || t('detail.noDescription')}
                </p>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {/* 没权限也留着「对话」，点了说明原因（照 Multica：不默默缺一个入口）；「分配任务」只在有权限时出现 */}
              {!archived && (
                <Button
                  variant="secondary"
                  size="md"
                  compact
                  aria-disabled={!invocable || undefined}
                  className={cn(!invocable && 'opacity-60')}
                  onClick={() =>
                    invocable
                      ? navigate(teamPath(spaceId, `chat?employee=${encodeURIComponent(employee.id)}`))
                      : toast.error(t('detail.noInvokeToast'))
                  }
                >
                  <MessageSquare size={14} />
                  {t('actions.chat')}
                </Button>
              )}
              {invocable && (
                <Button variant="cta" size="md" compact onClick={() => setAssigning(true)}>
                  <Plus size={14} />
                  {t('actions.assign')}
                </Button>
              )}
              <EmployeeMenu
                employee={employee}
                actions={actions}
                workload={workloadOf(runs, employee.id)}
                onEdit={() => switchTab('general')}
                onTransfer={() => setTransferring(true)}
                onCopyToSpace={() => setCopying(true)}
              />
            </div>
          </header>
          {archived && (
            <div className="mx-6 mt-4 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--surface-chip)] px-4 py-2.5 text-13 text-[var(--text-primary)]">
              <Archive size={14} className="shrink-0 text-[var(--text-secondary)]" aria-hidden />
              <span className="min-w-0 flex-1">{t('detail.archivedBanner')}</span>
              {manage && (
                <Button variant="secondary" size="sm" compact onClick={() => void actions.restore(employee)}>
                  {t('actions.restore')}
                </Button>
              )}
            </div>
          )}
          <nav ref={tabList} role="tablist" className="relative mt-4 flex gap-1 overflow-x-auto border-b border-[var(--border-default)] px-6">
            {sections.map((id) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={section === id}
                onClick={() => switchTab(sectionViews(id, manage, channels)[0])}
                className={cn(
                  '-mb-px shrink-0 border-b-2 border-transparent px-2.5 py-2 text-sm text-[var(--text-secondary)] transition-colors',
                  section === id ? 'font-medium text-[var(--text-primary)]' : 'hover:text-[var(--text-primary)]',
                )}
              >
                {t(`tabs.${id}`)}
              </button>
            ))}
            <TabIndicator list={tabList} active={section} className="-bottom-px" />
          </nav>
        </>
      }
    >
      <div className={cn('flex flex-col gap-4 px-6 py-5 md:flex-row md:gap-6', current === 'work' && 'min-h-full')}>
        {subViews.length > 1 && (
          <nav role="tablist" aria-orientation="vertical" aria-label={t(`tabs.${section}`)}
            className="flex shrink-0 gap-1 overflow-x-auto md:sticky md:top-5 md:w-40 md:flex-col md:self-start">
            {subViews.map((id) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={current === id}
                onClick={() => switchTab(id)}
                className={cn(
                  'flex h-8 shrink-0 items-center rounded-md px-2.5 text-left text-13',
                  current === id
                    ? 'bg-[var(--settings-menu-bg-selected)] font-medium text-[var(--text-primary)]'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--settings-menu-bg-hover)] hover:text-[var(--text-primary)]',
                )}
              >
                {t(`tabs.${id}`)}
              </button>
            ))}
          </nav>
        )}
        <div key={current} className={cn(TAB_BODY, 'team-swap min-w-0', current === 'work' && 'flex-1')}>
          {current === 'overview' && !allRuns && (
            <>
              <RunsOverview runs={runs} loaded={runsLoaded} spaceId={spaceId} onOpen={setTranscript} onShowAll={() => setAllRuns(true)} />
              <StartersCard employee={employee} />
              <EmployeeUsageCard employeeId={employee.id} />
            </>
          )}
          {current === 'overview' && allRuns && (
            <>
              <button type="button" onClick={() => setAllRuns(false)}
                className="self-start text-13 text-[var(--text-secondary)] hover:text-[var(--text-primary)]">
                ← {t('runs.backToOverview')}
              </button>
              <RunsTab runs={runs} loaded={runsLoaded} spaceId={spaceId} onOpen={setTranscript} />
            </>
          )}
          {current === 'work' && <WorkTab spaceId={spaceId} employeeId={employee.id} />}
          {current === 'instructions' && <InstructionsTab employee={employee} onSaved={setEmployee} onDirtyChange={setDirty} />}
          {current === 'skills' && <EmployeeSkillsTab spaceId={spaceId} employeeId={employee.id} employeeName={employee.name} canManage={manage} />}
          {current === 'mcp' && <EmployeeMcpTab employee={employee} onSaved={setEmployee} />}
          {current === 'integrations' && (
            <EmployeeChannelsTab spaceId={spaceId} employeeId={employee.id} canManage={manage} archived={archived} />
          )}
          {current === 'workspace' && manage && (
            <Suspense fallback={null}>
              <EmployeeWorkspaceTab employee={employee} runId={focusRun} />
            </Suspense>
          )}
          {current === 'env' && manage && <EnvTab employee={employee} />}
          {current === 'ssh' && manage && <SshTab key={employee.id} employee={employee} />}
          {current === 'history' && <RevisionsTab employeeId={employee.id} spaceId={spaceId} />}
          {(current === 'general' || current === 'access' || current === 'tools') && (
            <SettingsTab key={current} part={current} employee={employee} members={members} onSaved={setEmployee} onDirtyChange={setDirty} />
          )}
        </div>
      </div>

      {assigning && (
        <CreateIssueDialog
          spaceId={spaceId}
          open
          onOpenChange={setAssigning}
          defaults={{ assignee_type: 'employee', assignee_id: employee.id }}
          onCreated={load}
        />
      )}
      <TransferDialog
        open={transferring}
        onOpenChange={setTransferring}
        employee={employee}
        members={members}
        onDone={setEmployee}
      />
      <CopyToSpaceDialog kind="employee" sourceId={employee.id} sourceName={employee.name} currentSpaceId={spaceId}
        open={copying} onOpenChange={setCopying} />
      <RunTranscriptDialog run={transcript} onClose={() => setTranscript(null)} onChanged={load} />
    </TeamPage>
  );
}

type WorkScope = 'assigned' | 'created';

/** 「工作」：分配给它的 / 它建的任务（照 Multica ActorIssuesPanel），列表、筛选、多选批量都和任务页同一套 */
function WorkTab({ spaceId, employeeId }: { spaceId: string; employeeId: string }) {
  const { t } = useTranslation('teamEmployees');
  const [scope, setScope] = useState<WorkScope>('assigned');
  const [creating, setCreating] = useState<Partial<IssueDraft> | null>(null);
  const onCreated = useIssueCreatedToast(spaceId);
  const fixed = useMemo(
    () => (scope === 'assigned' ? { assignee: [`employee:${employeeId}`] } : { creator: [`employee:${employeeId}`] }),
    [scope, employeeId],
  );
  return (
    <div className="flex flex-1 flex-col gap-3">
      <SegmentedControl<WorkScope>
        role="tablist"
        aria-label={t('tabs.work')}
        value={scope}
        options={(['assigned', 'created'] as WorkScope[]).map((s) => ({ value: s, label: t(`work.${s}`), title: t(`work.${s}Hint`) }))}
        onValueChange={setScope}
        height={30}
        optionHeight={26}
        className="self-start"
      />
      {/* 跟着窗口高：撑满页签下剩下的地方；窗口太矮时留 400px，整页滚 */}
      <div className={cn(SETTINGS_CARD_CLASS, 'relative min-h-[400px] flex-1 overflow-hidden')}>
        <div className="absolute inset-0">
          <IssuesView
            key={`${employeeId}.${scope}`}
            spaceId={spaceId}
            fixed={fixed}
            listOnly
            storageKey={`team.issues.view.${spaceId}.employee`}
            onCreate={(defaults) => setCreating(defaults as Partial<IssueDraft>)}
            empty={<EmptyState icon={ListTodo} title={t(`work.empty.${scope}`)} />}
          />
        </div>
      </div>
      <CreateIssueDialog
        spaceId={spaceId}
        open={creating !== null}
        onOpenChange={(o) => !o && setCreating(null)}
        defaults={creating ?? undefined}
        onCreated={onCreated}
      />
    </div>
  );
}

/**
 * 属性栏（照 Multica agent-properties-panel）：状态、所有者、模型、思考强度、谁能用、近 7 天运行和成功率、创建时间与工号，
 * 下面「全部设置」；「能力」一块只写挂了几个 Skill、开了哪些工具。带 › 的行点了去对应页签。
 */
function Properties({
  employee,
  spaceId,
  workload,
  onOpen,
}: {
  employee: TeamEmployee;
  spaceId: string;
  workload: ReturnType<typeof workloadOf>;
  onOpen: (tab: DetailTab) => void;
}) {
  const { t, i18n } = useTranslation('teamEmployees');
  const { t: tc } = useTranslation();
  const { activity } = useEmployeeStats(spaceId);
  const week = windowSummary(activity.get(employee.id), 7);
  const [propsOpen, setPropsOpen] = useState(true);
  const [capsOpen, setCapsOpen] = useState(true);
  const skills = employee.skills?.length ?? 0;
  const tools = (
    [
      [employee.memory_enabled, 'memory'],
      [employee.ssh_enabled, 'ssh'],
      [employee.docs_enabled, 'docs'],
      [employee.host_enabled, 'host'],
      [employee.allow_manage_employees, 'manage'],
    ] as const
  )
    .filter(([on]) => on)
    .map(([, k]) => t(`detail.toolShort.${k}`));
  const dim = (text: ReactNode) => <span className="text-[var(--text-secondary)]">{text}</span>;
  return (
    <div className="flex flex-col gap-3 py-3 pl-3">
      <section aria-label={t('detail.properties')}>
        <SidebarSectionHeader title={t('detail.properties')} open={propsOpen} onToggle={() => setPropsOpen((v) => !v)} />
        {propsOpen && (
          <>
            <PropertyGrid aligned>
              <PropertyRow label={t('detail.status')}>
                {employee.archived_at ? (
                  t('archived')
                ) : (
                  <span className="flex min-w-0 items-center gap-1.5">
                    <WorkloadBadge {...workload} />
                    {dim(`· ${t('detail.limit', { n: employee.max_concurrent })}`)}
                  </span>
                )}
              </PropertyRow>
              <PropertyRow label={t('detail.owner')}>
                <span className="flex min-w-0 items-center gap-1.5">
                  <ActorAvatar name={employee.owner_name} type="member" id={employee.owner_id} hoverCard />
                  <span className="truncate">{employee.owner_name}</span>
                </span>
              </PropertyRow>
              <PropertyLinkRow label={t('form.model')} onClick={() => onOpen('general')}>
                <span className="truncate" title={employee.model}>
                  {ENGINE_LABEL[employee.engine]} · {employee.model}
                </span>
              </PropertyLinkRow>
              <PropertyLinkRow label={t('form.effort')} onClick={() => onOpen('general')}>
                {employee.effort ? tc(`effortLevels.${employee.effort}`, { defaultValue: employee.effort }) : '—'}
              </PropertyLinkRow>
              <PropertyLinkRow label={t('tabs.access')} onClick={() => onOpen('access')}>
                <AccessBadge access={employee.access} />
              </PropertyLinkRow>
              <PropertyRow label={t('detail.week')}>
                <span className="flex min-w-0 items-center gap-1.5 tabular-nums">
                  {t('detail.runCount', { count: week.runs })}
                  {week.rate !== null && dim(`· ${t('detail.success', { rate: week.rate })}`)}
                </span>
              </PropertyRow>
              <PropertyRow label={t('detail.created')}>
                <span className="flex min-w-0 items-center gap-1.5 tabular-nums">
                  {new Date(employee.created_at).toLocaleDateString(i18n.language)}
                  {dim(`· ${t('detail.number')} ${employee.number}`)}
                </span>
              </PropertyRow>
            </PropertyGrid>
            <div className="mt-1 border-t border-[var(--border-default)] pt-1">
              <button
                type="button"
                onClick={() => onOpen('general')}
                className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-xs text-[var(--text-primary)] transition-colors hover:bg-[var(--surface-hover)]"
              >
                <Settings2 size={14} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
                <span className="flex-1">{t('detail.allSettings')}</span>
                <ChevronRight size={12} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
              </button>
            </div>
          </>
        )}
      </section>
      <section aria-label={t('tabs.capabilities')}>
        <SidebarSectionHeader title={t('tabs.capabilities')} open={capsOpen} onToggle={() => setCapsOpen((v) => !v)} />
        {capsOpen && (
          <PropertyGrid aligned>
            <PropertyLinkRow label={t('form.skills')} onClick={() => onOpen('skills')}>
              {skills ? t('detail.skillCount', { count: skills }) : dim(t('detail.noSkills'))}
            </PropertyLinkRow>
            <PropertyLinkRow label={t('tabs.tools')} onClick={() => onOpen('tools')}>
              <span className="truncate">{tools.length ? tools.join(' · ') : dim(t('detail.noTools'))}</span>
            </PropertyLinkRow>
          </PropertyGrid>
        )}
      </section>
    </div>
  );
}


/** 转交所有者（ADR-0006）：选团队空间里另一位真人成员；只改所有者，工位、记忆、额度、凭证都不动。 */
export function TransferDialog({
  open,
  onOpenChange,
  employee,
  members,
  onDone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  employee: TeamEmployee;
  members: SpaceMember[];
  onDone: (e: TeamEmployee) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  const [target, setTarget] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (open) {
      setTarget('');
      setError('');
    }
  }, [open]);
  const candidates = members.filter((m) => m.kind !== 'ai' && m.user_id !== employee.owner_id);
  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      onDone(await employeeApi.transfer(employee.id, target));
      toast.success(t('transfer.done'));
      onOpenChange(false);
    } catch (e) {
      setError(decodeTeamError(e).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-fit w-[440px] max-w-[calc(100vw-32px)] flex-col gap-3 p-5"
          style={WINDOW_NO_DRAG_STYLE}
        >
          <Dialog.Title className="text-base font-medium">{t('transfer.title', { name: employee.name })}</Dialog.Title>
          <Dialog.Description className="text-sm text-[var(--text-secondary)]">{t('transfer.body')}</Dialog.Description>
          <ActorField
            ariaLabel={t('transfer.to')}
            placeholder={t('transfer.pick')}
            value={target}
            onChange={setTarget}
            options={candidates.map((m) => actorOption('member', m.user_id, m.display_name || m.username, m.user_id))}
          />
          {error && <p className="text-sm text-[var(--error-fg)]">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" size="md" compact onClick={() => onOpenChange(false)} disabled={busy}>
              {t('common.cancel')}
            </Button>
            <Button variant="cta" size="md" compact onClick={() => void submit()} disabled={!target || busy} loading={busy}>
              {t('transfer.confirm')}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
