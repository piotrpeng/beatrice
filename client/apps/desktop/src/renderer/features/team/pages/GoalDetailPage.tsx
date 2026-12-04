/**
 * 目标详情：顶栏「目标」（点回列表）+ 按状态和身份出现的操作（编辑 / 暂停 / 重开 / 取消）+「属性」开关。
 * 主栏按人来看时问的顺序排：最终目标（标题、一行状态：在干什么 / 第几轮 / 换路阶梯、说明）→ 需要你（暂停横幅，
 * 只有这一处会问人）→ 达成条件（合着最近一次评估）→ 任务树（在跑的任务写「运行中」）和合并请求 →「进展」（时间线和每一轮
 * 按时间合成一列，进行中的那一轮嵌着这一轮的实时运行卡，见 RoundItem；长内容点开才看）和留言框 → 折叠的「目标约定」（其余三段）和「工作记录」（账本：里程碑、尝试、已知事实）。
 * 右栏见 GoalAside。
 * 收到 `goal:*`、`goal_update:created`、`goal_ledger:*`、`goal_iteration:*`、`issue:*`、`run:*` 或 reset 重取；本目标被删回列表。
 */
import { toggleAtScrollAnchor } from '../components/scrollAnchorToggle';
import { teamScrollBehavior } from '../components/motion';
import { ArrowUp, PauseCircle, Target } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';

import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Input, Textarea } from '@/components/ui/input';
import { QuotaBar } from '@/components/status/QuotaBar';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../api';
import { LoadFailed, SkeletonDetail } from '../components/LoadStates';
import { useBackLink, type BackLink } from '../components/backLink';
import { TeamBreadcrumb } from '../components/TeamBreadcrumb';
import { revealBottom } from '../components/scrollFollow';
import { PropertyGrid, PropertyLinkRow, PropertyRow } from '../components/PropertyRow';
import { TeamPage } from '../components/TeamPage';
import { TeamTip } from '../components/TeamTip';
import { TimeLabel } from '../components/TimeLabel';
import { goalApi } from '../goals/goalApi';
import { GoalStatusIcon } from '../goals/GoalBits';
import { ReplyBox, sendOnEnter, useGoalErrorText, useGoalRunner } from '../goals/GoalActionBits';
import { MergeProtectionLines, MergeRequests } from '../goals/MergeRequests';
import { CountPill, DoneConditions, EditGoalSectionsDialog, Fold, GOAL_DONE_WHEN_ID, GoalSectionsView, RowChevron } from '../goals/GoalSections';
import { PauseBanner } from '../goals/PauseBanner';
import { RoundItem } from '../goals/RoundItem';
import {
  buildIssueTree,
  changedFields,
  daysUntil,
  issueProgress,
  type GoalDetail,
  type GoalIssue,
  type GoalUpdate,
  isHalted,
  type IssueNode,
  type LedgerEntry,
  type MilestoneNode,
  goalActions,
  milestoneTree,
  timelineEntries,
  budgetValue,
  type TeamGoal,
  usageTokens,
  validBudget,
} from '../goals/model';
import { MentionChip } from '../comments/MentionChip';
import { platformSentence } from '../platformText';
import { useIssueCatalog } from '../issues/catalog';
import { RunCostBars } from '../issues/detail/RunCostBars';
import { RunsDialog } from '../issues/detail/RunsDialog';
import { buildRunTimeline } from '../issues/detail/runTimeline';
import { SidebarSectionHeader } from '../issues/detail/SidebarSectionHeader';
import { isActiveRun, type ActorType, type TeamRun } from '../issues/types';
import { StatusIcon } from '../issues/icons';
import { DateChip } from '../issues/pickers';
import { ActorAvatar } from '../avatar/ActorAvatar';
import { teamPath, useTeamSpaceId } from '../nav';
import { teamQueryClient } from '../query/client';
import { goalDetailOptions, goalKeys, goalRunsOptions } from '../query/pageQueries';
import { fmtCost, fmtTokens } from '../usage/model';
import { useTeamMe } from '../useTeamMe';

/** 额度上限：已用 / 上限和进度条（和 Solo 额度同一根 QuotaBar），没设是「不限」；管理者点开就地改，清空就是不限 */
function BudgetProp({ goal, used, canManage, busy, run }: {
  goal: TeamGoal;
  used: number;
  canManage: boolean;
  busy: boolean;
  run: (fn: () => Promise<unknown>) => Promise<boolean>;
}) {
  const { t } = useTranslation('teamGoals');
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState('');
  const limit = goal.token_budget;
  const pct = limit == null ? 0 : Math.floor((used * 100) / limit);
  const label = limit == null ? t('budget.unlimited') : t('usage.budget', { used: fmtTokens(used), limit: fmtTokens(limit), pct });
  const meter = limit != null && <QuotaBar usedPercent={pct} ariaLabel={label} className="mt-1" />;
  if (!canManage) {
    return (
      <span className="min-w-0 flex-1 py-1.5">
        <span className="block truncate tabular-nums">{label}</span>
        {meter}
      </span>
    );
  }
  const save = async () => {
    if (await run(() => goalApi.patch(goal.id, { token_budget: budgetValue(value) }))) setOpen(false);
  };
  return (
    <Popover
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (o) setValue(goal.token_budget == null ? '' : String(goal.token_budget));
      }}
    >
      <PopoverTrigger asChild>
        <button type="button" aria-label={t('budget.edit')} className="-mx-1 min-w-0 flex-1 rounded px-1 py-1.5 text-left tabular-nums hover:bg-[var(--surface-hover)]">
          <span className="block truncate">{label}</span>
          {meter}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="z-[10001] w-56 p-2.5">
        <Input value={value} onChange={setValue} size="sm" type="number" min={1} max={1e15} placeholder={t('budget.unlimited')} ariaLabel={t('field.tokenBudget')} />
        <p className="mt-1 text-xs text-[var(--text-tertiary)]">{t('create.budgetHint')}</p>
        <div className="mt-2 flex justify-end">
          <Button variant="primary" size="xs" disabled={busy || !validBudget(value)} onClick={() => void save()}>
            {t('budget.save')}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

const NO_RUNS: TeamRun[] = [];
/** 执行记录弹窗带着整套消息渲染，点了才加载 */
const RunTranscriptDialog = lazy(() => import('../issues/detail/ExecutionLog').then((m) => ({ default: m.RunTranscriptDialog })));

/** 正文里「达成条件」「任务」两节的锚点，右栏「进度」点了滚过去 */
const GOAL_ISSUES_ID = 'goal-issues';

/**
 * 右栏（和任务、数字员工、Skill 的右栏同一套分区 + 属性行）：属性（负责人、提出人、截止日期和还剩几天）、
 * 进度（达成条件满足几条、任务完成几个，点了滚到正文那一节）、额度与用量（额度上限可改、已用；下面是和任务执行日志
 * 同款的每次运行迷你 token 柱，点开「运行记录」弹窗，「累计」里画额度上限虚线；最后一行运行次数 · 费用 · 近 24 小时）。
 */
function GoalAside({ spaceId, goal, canManage, busy, run }: {
  spaceId: string;
  goal: GoalDetail;
  canManage: boolean;
  busy: boolean;
  run: (fn: () => Promise<unknown>) => Promise<boolean>;
}) {
  const { t } = useTranslation('teamGoals');
  const [open, setOpen] = useState({ props: true, progress: true, usage: true });
  const toggle = (k: keyof typeof open) => setOpen((o) => ({ ...o, [k]: !o[k] }));
  const scrollTo = (id: string) => document.getElementById(id)?.scrollIntoView({ block: 'start', behavior: teamScrollBehavior() });
  const dim = (text: ReactNode) => <span className="text-[var(--text-secondary)]">{text}</span>;

  const days = goal.due_date && goal.status === 'running' ? daysUntil(goal.due_date) : null;
  const items = goal.evaluation?.items ?? [];
  const lines = goal.done_when.split('\n').filter((l) => l.trim()).length;
  const issues = issueProgress(goal.issues);
  const usage = goal.usage;
  const tokens = usageTokens(usage);
  const ran = (usage?.run_count ?? 0) > 0;
  const runs = useQuery(goalRunsOptions(spaceId, goal.id), teamQueryClient).data ?? NO_RUNS;
  const timeline = useMemo(() => buildRunTimeline(runs, Date.now()), [runs]);
  const [runsOpen, setRunsOpen] = useState(false);
  const [transcript, setTranscript] = useState<TeamRun | null>(null);

  return (
    <div className="flex flex-col gap-3 py-3 pl-3">
      <section aria-label={t('detail.properties')}>
        <SidebarSectionHeader title={t('detail.properties')} open={open.props} onToggle={() => toggle('props')} />
        {open.props && (
          <PropertyGrid aligned>
            <PropertyRow label={t('field.owner')}>
              <span className="flex min-w-0 items-center gap-1.5">
                <ActorAvatar name={goal.owner_name} type={goal.owner_type} id={goal.owner_id} hoverCard />
                <span className="truncate">{goal.owner_name}</span>
              </span>
            </PropertyRow>
            <PropertyRow label={t('field.proposer')}>
              <span className="flex min-w-0 items-center gap-1.5">
                <ActorAvatar name={goal.proposer_name} type="member" id={goal.proposer_id} />
                <span className="truncate">{goal.proposer_name}</span>
              </span>
            </PropertyRow>
            <PropertyRow label={t('field.dueDate')}>
              <span className="flex min-w-0 items-center gap-1.5">
                {canManage ? (
                  <DateChip
                    label={t('field.dueDate')}
                    value={goal.due_date}
                    onChange={(due_date) => void run(() => goalApi.patch(goal.id, { due_date }))}
                    className="pl-0 [&>svg]:size-4 [&>svg]:shrink-0"
                  />
                ) : (
                  goal.due_date ?? dim('—')
                )}
                {days !== null &&
                  (days < 0 ? (
                    <span className="whitespace-nowrap text-[var(--error-fg)]">{t('detail.overdue', { count: -days })}</span>
                  ) : (
                    dim(<span className="whitespace-nowrap">{days === 0 ? t('detail.dueToday') : t('detail.dueIn', { count: days })}</span>)
                  ))}
              </span>
            </PropertyRow>
          </PropertyGrid>
        )}
      </section>

      <section aria-label={t('detail.progress')}>
        <SidebarSectionHeader title={t('detail.progress')} open={open.progress} onToggle={() => toggle('progress')} />
        {open.progress && (
          <PropertyGrid aligned>
            <PropertyLinkRow label={t('section.done_when')} onClick={() => scrollTo(GOAL_DONE_WHEN_ID)}>
              {items.length
                ? t('evaluation.progress', { met: items.filter((i) => i.met).length, total: items.length })
                : (
                    <>
                      {t('detail.conditionCount', { count: lines })}
                      {dim(`· ${t('evaluation.notEvaluated')}`)}
                    </>
                  )}
            </PropertyLinkRow>
            <PropertyLinkRow label={t('detail.issues')} onClick={() => scrollTo(GOAL_ISSUES_ID)}>
              {issues.total ? <span className="tabular-nums">{t('detail.issueProgress', issues)}</span> : dim(t('detail.none'))}
            </PropertyLinkRow>
          </PropertyGrid>
        )}
      </section>

      <section aria-label={t('detail.budgetUsage')}>
        <SidebarSectionHeader title={t('detail.budgetUsage')} open={open.usage} onToggle={() => toggle('usage')} />
        {open.usage && (
          <>
            <PropertyGrid aligned>
              <PropertyRow label={t('detail.budget')}>
                <BudgetProp goal={goal} used={usage?.budget?.used ?? tokens} canManage={canManage} busy={busy} run={run} />
              </PropertyRow>
              {!ran ? (
                <PropertyRow label={t('detail.usage')}>{dim(t('detail.noUsage'))}</PropertyRow>
              ) : (
                // 设了上限时上一行已经写了已用多少
                goal.token_budget == null && (
                  <PropertyRow label={t('detail.used')}>
                    <span className="tabular-nums">{t('detail.usageTokens', { tokens: fmtTokens(tokens) })}</span>
                  </PropertyRow>
                )
              )}
            </PropertyGrid>
            <div className="-ml-1 pl-2">
              <RunCostBars timeline={timeline} onOpen={() => setRunsOpen(true)} />
            </div>
            {ran && (
              <p className="mt-0.5 pl-2 text-xs tabular-nums text-[var(--text-secondary)]" data-goal-usage-summary>
                {[
                  t('detail.usageSummary', { runs: usage?.run_count ?? 0, cost: fmtCost(usage?.cost_usd ?? 0) }),
                  (usage?.burn_per_day ?? 0) > 0 && `${t('detail.burn')} ${fmtTokens(usage?.burn_per_day ?? 0)}`,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
            )}
          </>
        )}
      </section>
      <RunsDialog
        open={runsOpen}
        runs={runs}
        subject={goal.title}
        budget={goal.token_budget}
        onClose={() => setRunsOpen(false)}
        onTranscript={setTranscript}
      />
      {transcript && (
        <Suspense fallback={null}>
          <RunTranscriptDialog run={transcript} onClose={() => setTranscript(null)} />
        </Suspense>
      )}
    </div>
  );
}

/** 正文区块：标题 + 可选数量胶囊（照任务页子任务区） */
function Section({ id, title, count, children }: { id?: string; title: string; count?: number; children: ReactNode }) {
  return (
    <section id={id} aria-label={title} className="mt-8 scroll-mt-4">
      <header className="mb-2 flex min-h-7 items-center gap-2">
        <h2 className="text-sm font-medium">{title}</h2>
        {count != null && <CountPill>{count}</CountPill>}
      </header>
      {children}
    </section>
  );
}

const fmtTime = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : '—');

/**
 * 在等 / 卡住时的横幅，和暂停横幅一个样子：第一句说在等什么、会自己接着推；下面是负责人在等的其它任务、再看的时间、
 * 要谁做什么（goal_blockers）。回复就是目标留言，留言本身会叫醒负责人（goal_engine._wakes）。
 */
function HoldBanner({ goal, spaceId }: { goal: GoalDetail; spaceId: string }) {
  const { t } = useTranslation('teamGoals');
  const catalog = useIssueCatalog();
  const { busy, error, run } = useGoalRunner(spaceId);
  const wait = goal.paused || goal.status !== 'running' ? null : goal.wait;
  if (wait?.kind !== 'waiting' && wait?.kind !== 'stalled') return null;
  const ident = (id: string) => goal.issues.find((i) => i.id === id)?.identifier ?? '';
  const asked = new Set(goal.blockers.map((b) => b.issue_id));
  const others = wait.kind === 'waiting' ? wait.issues.filter((id) => !asked.has(id)) : [];
  const head =
    wait.kind === 'waiting' ? t('hold.waiting') : goal.blockers.length > 0 ? t('hold.blocked', { count: goal.blockers.length }) : t('hold.stalled');
  return (
    <div
      role="status"
      className="mt-4 rounded-xl border border-[var(--warning-fg)]/30 bg-[var(--warning-bg-soft)] px-4 py-3"
      data-testid="goal-hold-banner"
      data-kind={wait.kind}
    >
      <div className="flex items-center gap-2 text-sm font-medium text-[var(--warning-fg)]">
        <PauseCircle size={15} aria-hidden />
        {head}
      </div>
      <div className="mt-1 space-y-1.5 text-13">
        {wait.kind === 'waiting' && wait.reason && <p className="whitespace-pre-wrap break-words">{wait.reason}</p>}
        {others.length > 0 && (
          <p className="flex flex-wrap items-center gap-x-1.5 gap-y-1" data-testid="goal-waiting-on">
            <span className="text-[var(--text-secondary)]">{t('hold.waitingOn')}</span>
            {others.map((id) => {
              const issue = goal.issues.find((i) => i.id === id);
              return issue ? <MentionChip key={id} kind="issue" id={id} label={`${issue.identifier} ${issue.title}`} /> : null;
            })}
          </p>
        )}
        {wait.kind === 'waiting' && wait.until && <p className="text-[var(--text-secondary)]">{t('hold.until', { time: fmtTime(wait.until) })}</p>}
        {goal.blockers.length > 0 && (
          <div>
            <span className="text-[var(--text-secondary)]">{t('hold.asks')}</span>
            <ul aria-label={t('blockers.label')} className="mt-1 list-disc space-y-2 pl-5" data-testid="goal-blockers">
              {goal.blockers.map((b) => (
                <li key={b.issue_id}>
                  <p className="whitespace-pre-wrap break-words">{b.ask || t('blockers.noAsk')}</p>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[var(--text-secondary)]">
                    {b.owner_type && b.owner_id && (
                      <span className="inline-flex items-center gap-1">
                        <ActorAvatar type={b.owner_type} id={b.owner_id} hoverCard />
                        {catalog.actorName(b.owner_type, b.owner_id)}
                      </span>
                    )}
                    <MentionChip kind="issue" id={b.issue_id} label={`${b.identifier} ${b.title}`} />
                    {b.waiting.length > 0 && <span>{t('blockers.waiting', { list: b.waiting.map(ident).filter(Boolean).join('、') })}</span>}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
      <ReplyBox placeholder={t('pause.replyPlaceholder')} submitLabel={t('pause.reply')} busy={busy} onSubmit={(text) => run(() => goalApi.comment(goal.id, text))} />
      {error && <p className="mt-1.5 text-xs text-[var(--error-fg)]">{error}</p>}
    </div>
  );
}

/** 标题下一行：状态（停着的一律「已暂停」，为什么停在横幅里说）、进行中时在干什么（时间用 fmtTime）、第几轮 */
function StatusLine({ goal }: { goal: GoalDetail }) {
  const { t } = useTranslation('teamGoals');
  const halted = isHalted(goal);
  const wait = halted ? null : goal.wait;
  let text: ReactNode = '';
  if (wait?.kind === 'throttled') text = t('wait.throttled', { limit: wait.limit, time: fmtTime(wait.until) });
  else if (wait?.kind === 'retry' || wait?.kind === 'quota') text = t(`wait.${wait.kind}`, { time: fmtTime(wait.until) });
  else if (wait?.kind === 'iterating') text = t('wait.iterating', { n: wait.iteration });
  else if (wait?.kind === 'work') text = t('wait.work', { n: wait.iteration, runs: wait.runs });
  else if (wait?.kind === 'evaluating') text = t('wait.evaluating', { n: wait.iteration });
  else if (wait?.kind === 'starting') text = t('wait.starting');
  // 「在干什么」里已经带轮次的就不再单写
  const latest = wait && 'iteration' in wait ? null : goal.iterations[0];
  const parts: ReactNode[] = [
    halted ? (
      <span key="status" className="flex items-center gap-1 font-medium text-[var(--warning-fg)]" data-testid="goal-status-paused">
        <PauseCircle className="h-3.5 w-3.5" aria-hidden />
        {t('wait.paused')}
      </span>
    ) : (
      <span key="status" className="flex items-center gap-1">
        <GoalStatusIcon status={goal.status} />
        {t(`status.${goal.status}`)}
      </span>
    ),
    text && <span key="wait">{text}</span>,
    latest && <span key="round">{t('iteration.seq', { n: latest.seq })}</span>,
  ].filter(Boolean);
  return (
    <p className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 pl-7 text-sm text-[var(--text-secondary)]" data-testid="goal-wait">
      {parts.map((part, i) => (
        <span key={i} className="contents">
          {i > 0 && <span aria-hidden>·</span>}
          {part}
        </span>
      ))}
    </p>
  );
}

/**
 * 嵌在别处（收件箱）时：`extraActions` 追加到头部右侧；`back` 在面包屑最前放一个返回（窄窗口回到通知列表）。
 */
export function GoalDetailPage({ extraActions, back }: { extraActions?: ReactNode; back?: BackLink } = {}) {
  const spaceId = useTeamSpaceId();
  return (
    <GoalDetailView spaceId={spaceId} extraActions={extraActions} back={back} />
  );
}

function GoalDetailView({ spaceId, extraActions, back }: { spaceId: string; extraActions?: ReactNode; back?: BackLink }) {
  const { t } = useTranslation('teamGoals');
  const goalId = useParams<{ goalId: string }>().goalId ?? '';
  const navigate = useNavigate();
  const confirm = useOptionalConfirmDialog();
  const catalog = useIssueCatalog();
  const me = useTeamMe();
  const query = useQuery(goalDetailOptions(spaceId, goalId), teamQueryClient);
  const goal: GoalDetail | null = query.data ?? null;
  // 和右栏同一份缓存：「进展」里每一轮的运行、任务行的「运行中」都从这里取
  const runs = useQuery(goalRunsOptions(spaceId, goalId), teamQueryClient).data ?? NO_RUNS;
  const runningIssues = useMemo(() => new Set(runs.filter(isActiveRun).map((r) => r.issue_id)), [runs]);
  const failure = goal === null && query.isError ? decodeTeamError(query.error) : null;
  /** 只有 404 / 403 才是「不存在」；断网 / 服务端出错给「重试」 */
  const missing = failure?.status === 404 || failure?.status === 403;
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [comment, setComment] = useState('');
  const [reopenNote, setReopenNote] = useState('');
  const [editing, setEditing] = useState(false);
  const commentRef = useRef<HTMLDivElement>(null);
  const backLink = useBackLink(back);
  const errorText = useGoalErrorText();

  /** 改完让这个目标的详情和列表一起重取 */
  const load = useCallback(() => teamQueryClient.invalidateQueries({ queryKey: goalKeys.all(spaceId) }), [spaceId]);
  // 正看着的目标被删了：事件让详情重取得到 404（旧数据还留着），回目标列表；一开始就取不到则显示「不存在」
  const deleted = goal !== null && query.isError && decodeTeamError(query.error).status === 404;
  useEffect(() => {
    if (deleted) navigate(teamPath(spaceId, 'goals'));
  }, [deleted, navigate, spaceId]);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
      setError('');
      await load();
      return true;
    } catch (e) {
      setError(errorText(e));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const act = (path: string, body?: unknown) => run(() => teamApi.post(`/team/v1/goals/${goalId}/${path}`, body));
  const sendComment = () => {
    if (busy || !comment.trim()) return;
    void act('comments', { content: comment.trim() }).then((ok) => {
      if (!ok) return;
      setComment('');
      revealBottom(() => commentRef.current);
    });
  };

  const crumb = (
    <TeamBreadcrumb
      back={backLink}
      segments={[{ label: t('page.title'), to: teamPath(spaceId, 'goals') }]}
      leaf={goal && <span className="truncate" title={goal.title}>{goal.title}</span>}
    />
  );
  if (missing) {
    return (
      <TeamPage title={crumb}>
        <p className="p-6 text-sm text-[var(--text-secondary)]">{t('detail.notFound')}</p>
      </TeamPage>
    );
  }
  if (failure) {
    return (
      <TeamPage title={crumb}>
        <LoadFailed message={errorText(failure)} onRetry={() => void query.refetch()} />
      </TeamPage>
    );
  }
  if (!goal)
    return (
      <TeamPage title={crumb}>
        <SkeletonDetail />
      </TeamPage>
    );

  const can = goalActions(goal, me?.id, catalog.me?.role);
  const cancel = async () => {
    const ok = confirm
      ? await confirm.confirm({
          title: t('action.cancelTitle', { name: goal.title }),
          description: t('action.cancelHint'),
          confirmText: t('action.cancelGoal'),
          confirmVariant: 'destructive',
        })
      : true;
    if (ok) await act('cancel');
  };

  const actions = (
    <>
      {can.reopen && (
        <Popover>
          <PopoverTrigger asChild>
            <Button variant="secondary" size="sm" compact disabled={busy}>
              {t('action.reopen')}
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" className="z-[10001] w-80 p-3">
            <Textarea value={reopenNote} onChange={setReopenNote} rows={3} aria-label={t('action.reopenNote')} placeholder={t('action.reopenNote')} />
            <div className="mt-2 flex justify-end">
              <Button
                variant="primary"
                size="xs"
                disabled={busy}
                onClick={() => void act('reopen', reopenNote.trim() ? { content: reopenNote.trim() } : {}).then((ok) => ok && setReopenNote(''))}
              >
                {t('action.reopen')}
              </Button>
            </div>
          </PopoverContent>
        </Popover>
      )}
      {can.manage && (
        <Button variant="secondary" tone="quiet" size="sm" compact disabled={busy} onClick={() => setEditing(true)}>
          {t('action.edit')}
        </Button>
      )}
      {can.pause && (
        <Button variant="secondary" tone="quiet" size="sm" compact disabled={busy} onClick={() => void act('pause')}>
          {t('action.pause')}
        </Button>
      )}
      {can.cancel && (
        <Button variant="secondary" tone="quiet" size="sm" compact disabled={busy} onClick={() => void cancel()}>
          {t('action.cancelGoal')}
        </Button>
      )}
      {extraActions}
    </>
  );

  const aside = <GoalAside spaceId={spaceId} goal={goal} canManage={can.manage} busy={busy} run={run} />;

  return (
    <TeamPage title={crumb} actions={actions} aside={aside}>
      <div className="mx-auto max-w-4xl px-6 pb-10 pt-4">
        {error && <p className="mb-2 text-sm text-[var(--error-fg)]">{error}</p>}

        <div className="flex items-start gap-2">
          <Target size={20} className="mt-1 shrink-0 text-[var(--text-tertiary)]" />
          <h1 className="min-w-0 flex-1 text-xl font-semibold leading-snug">{goal.title}</h1>
        </div>
        <StatusLine goal={goal} />
        {goal.description && (
          <div className="mt-3 pl-7 text-sm">
            <MarkdownRenderer content={goal.description} workingDir="" />
          </div>
        )}
        <GoalSectionsView goal={goal} className="mt-3 pl-7" />

        <PauseBanner goal={goal} spaceId={spaceId} canResume={can.resume} />
        <HoldBanner goal={goal} spaceId={spaceId} />

        <DoneConditions goal={goal} evaluation={goal.evaluation} />

        <Section id={GOAL_ISSUES_ID} title={t('detail.issues')} count={goal.issues.length}>
          {goal.issues.length ? (
            <ul
              aria-label={t('detail.issues')}
              className="divide-y divide-[var(--border-default)] overflow-hidden rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]"
            >
              {buildIssueTree(goal.issues).map((node) => (
                <IssueTreeRow key={node.issue.id} node={node} depth={0} running={runningIssues} onOpen={(id) => navigate(teamPath(spaceId, `issues/${id}`))} />
              ))}
            </ul>
          ) : (
            <p className="text-sm text-[var(--text-secondary)]">{t('detail.noIssues')}</p>
          )}
          {goal.merge_requests.length > 0 && (
            <section aria-label={t('merge.title')} className="mt-3">
              <h3 className="mb-1 text-xs font-medium text-[var(--text-secondary)]">
                {t('merge.title')} <span className="text-[var(--text-tertiary)]">{goal.merge_requests.length}</span>
              </h3>
              <MergeRequests items={goal.merge_requests} />
              <MergeProtectionLines goalId={goal.id} spaceId={spaceId} />
            </section>
          )}
        </Section>

        <Section title={t('timeline.title')}>
          <ol className="space-y-0.5" aria-label={t('timeline.title')}>
            {timelineEntries(goal.updates, goal.iterations).map((e) =>
              'update' in e ? <UpdateItem key={e.update.id} update={e.update} /> : (
                <RoundItem key={e.iteration.id} iteration={e.iteration} runs={runs} issues={goal.issues} live={goal.status === 'running'} onChanged={() => void load()} />
              ),
            )}
          </ol>
          {/* 留言框照任务页评论框：输入框和发送按钮在一个框里，发送按钮在右下角 */}
          <div ref={commentRef} className="mt-4 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] focus-within:border-[var(--text-tertiary-stone)]">
            <textarea
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              onKeyDown={sendOnEnter(sendComment)}
              rows={2}
              aria-label={t('timeline.comment')}
              placeholder={t('timeline.commentPlaceholder')}
              className="block w-full resize-none bg-transparent px-3 pt-2.5 text-sm text-[var(--text-primary)] outline-none placeholder:text-[var(--text-placeholder)]"
            />
            <div className="flex justify-end px-2 pb-2">
              <TeamTip text={t('timeline.send')}>
                <button
                  type="button"
                  aria-label={t('timeline.send')}
                  disabled={busy || !comment.trim()}
                  onClick={sendComment}
                  className="flex h-7 w-7 items-center justify-center rounded-full bg-[var(--accent-cta-bg)] text-[var(--accent-pure-cta-fg)] disabled:bg-[var(--surface-chip)] disabled:text-[var(--text-tertiary)]"
                >
                  <ArrowUp className="h-4 w-4" />
                </button>
              </TeamTip>
            </div>
          </div>
        </Section>

        <WorkRecord goal={goal} />
        <EditGoalSectionsDialog goal={goal} open={editing} onOpenChange={setEditing} onSaved={() => void load()} />
      </div>
    </TeamPage>
  );
}

function LedgerGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="mb-3 last:mb-0">
      <h3 className="mb-1 text-xs font-medium text-[var(--text-secondary)]">{title}</h3>
      <ul className="divide-y divide-[var(--border-default)] overflow-hidden rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]">
        {children}
      </ul>
    </div>
  );
}

function MilestoneRows({ nodes, depth = 0 }: { nodes: MilestoneNode[]; depth?: number }) {
  const { t } = useTranslation('teamGoals');
  return (
    <>
      {nodes.map((node) => (
        <li key={node.entry.id}>
          <div className="flex items-center gap-2 py-1.5 pr-3" style={{ paddingLeft: 12 + depth * 18 }}>
            <span className="shrink-0 rounded-full bg-[var(--surface-hover)] px-1.5 py-0.5 text-xs text-[var(--text-secondary)]">
              {t(`milestone.${node.entry.status}`)}
            </span>
            <span className="min-w-0 flex-1 truncate text-sm">{node.entry.title}</span>
          </div>
          {node.entry.detail && <p className="whitespace-pre-wrap break-words pb-1.5 pr-3 text-13 text-[var(--text-secondary)]" style={{ paddingLeft: 32 + depth * 18 }}>{node.entry.detail}</p>}
          {node.children.length > 0 && (
            <ul className="divide-y divide-[var(--border-default)]">
              <MilestoneRows nodes={node.children} depth={depth + 1} />
            </ul>
          )}
        </li>
      ))}
    </>
  );
}

function AttemptRow({ entry }: { entry: LedgerEntry }) {
  const { t } = useTranslation('teamGoals');
  const [open, setOpen] = useState(false);
  return (
    <li>
      {/* 有详情时整行可点、行尾箭头，详情接在下面 */}
      <button
        type="button"
        disabled={!entry.detail}
        aria-expanded={entry.detail ? open : undefined}
        onClick={(event) => toggleAtScrollAnchor(event.currentTarget, () => setOpen((v) => !v))}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm enabled:hover:bg-[var(--surface-hover)]"
      >
        <span className="shrink-0 rounded-full bg-[var(--surface-hover)] px-1.5 py-0.5 text-xs text-[var(--text-secondary)]">
          {t(`attempt.${entry.status}`)}
        </span>
        <span className="min-w-0 flex-1 font-medium">{entry.title}</span>
        {entry.detail && <RowChevron open={open} />}
      </button>
      {open && <p className="whitespace-pre-wrap break-words px-3 pb-2 text-13 text-[var(--text-secondary)]">{entry.detail}</p>}
    </li>
  );
}

/** 工作记录：数字员工跨轮记住的东西（里程碑、尝试、已知事实），默认折叠，摘要写各有几条。每一轮在「进展」里。 */
function WorkRecord({ goal }: { goal: GoalDetail }) {
  const { t } = useTranslation('teamGoals');
  const l = goal.ledger;
  const summary = ([
    ['milestones', l.milestones.length],
    ['attempts', l.attempts.length],
    ['facts', l.facts.length],
  ] as const).filter(([, n]) => n > 0).map(([key, n]) => `${t(`ledger.${key}`)} ${n}`);
  if (!summary.length) return null;
  return (
    <Fold title={t('work.title')} count={l.milestones.length + l.attempts.length + l.facts.length} summary={summary.join(' · ')} className="mt-8">
      {l.milestones.length > 0 && (
        <LedgerGroup title={t('ledger.milestones')}>
          <MilestoneRows nodes={milestoneTree(l.milestones)} />
        </LedgerGroup>
      )}
      {l.attempts.length > 0 && (
        <LedgerGroup title={t('ledger.attempts')}>
          {l.attempts.map((entry) => <AttemptRow key={entry.id} entry={entry} />)}
        </LedgerGroup>
      )}
      {l.facts.length > 0 && (
        <LedgerGroup title={t('ledger.facts')}>
          {l.facts.map((entry) => (
            <li key={entry.id} className="px-3 py-2">
              <p className="text-sm font-medium">{entry.title}</p>
              {entry.detail && <p className="mt-0.5 whitespace-pre-wrap break-words text-13 text-[var(--text-secondary)]">{entry.detail}</p>}
            </li>
          ))}
        </LedgerGroup>
      )}
    </Fold>
  );
}

/**
 * 「进展」里的一条系统记录，照任务页时间线的活动行：左边 16px 的头像（系统发的是圆点）、13px 一句话（事件名加粗）、右边时间。
 * 有 `full`（长内容）时整行可点、行尾箭头，全文接在下面。
 */
function SystemRow({ label, preview = '', full = '', at, kind, actor }: {
  label: string;
  preview?: string;
  full?: string;
  at: string;
  kind: string;
  actor?: { type: ActorType; id: string; name: string } | null;
}) {
  const [open, setOpen] = useState(false);
  const body = (
    <>
      <span className="flex w-4 shrink-0 justify-center">
        {actor ? <ActorAvatar type={actor.type} id={actor.id} name={actor.name} hoverCard /> : <span className="h-1.5 w-1.5 rounded-full bg-[var(--text-tertiary)]" />}
      </span>
      <span className="min-w-0 flex-1 truncate">
        <span className="font-medium text-[var(--text-primary)]">{label}</span>
        {preview && !open && ` · ${preview}`}
      </span>
      {full && <RowChevron open={open} />}
    </>
  );
  return (
    <li data-update-kind={kind}>
      <div className="flex items-center gap-3 py-1 text-13 text-[var(--text-secondary)]">
        {full ? (
          <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="flex min-w-0 flex-1 items-center gap-3 text-left">
            {body}
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-3">{body}</div>
        )}
        <TimeLabel iso={at} />
      </div>
      {open && (
        <div className="pb-1 pl-7 text-sm text-[var(--text-primary)]">
          <MarkdownRenderer content={full} workingDir="" />
        </div>
      )}
    </li>
  );
}

/**
 * 任务树的一行，照任务页的子任务区（也是 Multica 的写法）：卡片里行之间分隔线、悬停整条变色；状态图标、编号、标题、
 * 负责人头像（列表行尺寸）；任务上有在跑的运行时写「运行中」。
 */
function IssueTreeRow({ node, depth, running, onOpen }: { node: IssueNode; depth: number; running: ReadonlySet<string | null>; onOpen: (id: string) => void }) {
  const { t } = useTranslation('teamGoals');
  const catalog = useIssueCatalog();
  const i: GoalIssue = node.issue;
  const status = catalog.status(i.status);
  const finished = i.status_category === 'done' || i.status_category === 'closed';
  const assignee = i.assignee_type ? i.assignee_name || catalog.actorName(i.assignee_type, i.assignee_id) : '';
  return (
    <>
      <li>
        <button
          type="button"
          className="flex h-9 w-full items-center gap-2 pr-3 text-left text-sm hover:bg-[var(--surface-hover)]"
          style={{ paddingLeft: 8 + depth * 20 }}
          onClick={() => onOpen(i.id)}
          data-issue-id={i.id}
        >
          <span className="flex h-6 w-6 shrink-0 items-center justify-center">
            <StatusIcon status={status} category={i.status_category} />
          </span>
          <span className="w-16 shrink-0 truncate text-xs text-[var(--text-tertiary)]">{i.identifier}</span>
          <span className={cn('min-w-0 flex-1 truncate', finished && 'text-[var(--text-tertiary)]')} title={i.title}>
            {i.title}
          </span>
          {running.has(i.id) && (
            <span className="flex shrink-0 items-center gap-1 text-xs text-[var(--text-secondary)]" data-issue-running>
              <Spinner size={12} aria-hidden />
              {t('tree.running')}
            </span>
          )}
          <span className="flex h-6 w-6 shrink-0 items-center justify-center" title={assignee || t('tree.unassigned')}>
            {assignee && <ActorAvatar name={assignee} type={i.assignee_type} id={i.assignee_id} hoverCard size="sm" />}
          </span>
        </button>
      </li>
      {node.children.map((c) => (
        <IssueTreeRow key={c.issue.id} node={c} depth={depth + 1} running={running} onOpen={onOpen} />
      ))}
    </>
  );
}

function UpdateItem({ update: u }: { update: GoalUpdate }) {
  const { t } = useTranslation('teamGoals');
  const catalog = useIssueCatalog();
  const author = u.author_name || catalog.actorName(u.author_type, u.author_id) || t('timeline.system');
  if (u.kind === 'system') {
    // 人或数字员工做的（改目标、交审计）画头像，平台发的画圆点
    const actor = u.author_type === 'member' || u.author_type === 'employee' ? { type: u.author_type, id: u.author_id, name: author } : null;
    const fields = u.event === 'goal_changed' ? changedFields(u.content) : null;
    const label = t(`event.${u.event}`, { defaultValue: u.event });
    if (fields) {
      const names = fields.map((k) => t(`changedField.${k}`, { defaultValue: k })).join(t('changedFieldSep'));
      return <SystemRow label={label} preview={names} at={u.created_at} kind="system" actor={actor} />;
    }
    // 长内容（多行或一行写不下）只露第一行，点开看全文；平台写的句子按 details 用当前语言渲染
    const text = (platformSentence(t, u.details) ?? u.content).trim();
    const long = text.includes('\n') || text.length > 80;
    return <SystemRow label={label} preview={text.split('\n')[0]} full={long ? text : ''} at={u.created_at} kind="system" actor={actor} />;
  }
  return (
    // 照任务页的评论：中号头像、名字 14px、时间 12px，正文 15px
    <li className="py-3" data-update-kind="comment">
      <div className="flex items-center gap-2 text-xs">
        <ActorAvatar name={author} type={u.author_type} id={u.author_id} hoverCard size="md" />
        <span className="text-14 font-medium text-[var(--text-primary)]">{author}</span>
        <span className="text-[var(--text-secondary)]">{t('timeline.commented')}</span>
        <span className="flex-1" />
        <TimeLabel iso={u.created_at} />
      </div>
      <div className="mt-1 pl-8 [&>div]:text-15 [&>div]:leading-[1.6]">
        <MarkdownRenderer content={u.content} workingDir="" />
      </div>
    </li>
  );
}
