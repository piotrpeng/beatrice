/**
 * 执行日志（照 Multica execution-log-section + issue-runs-dialog）：
 * 头部是「执行日志」（点了收起）、进行中的运行数、「N 次运行 · $费用」（点了打开「运行记录」弹窗：RunsDialog）；
 * 正文先列进行中的运行（用时每秒走；排队中的两条以上折成一行「谁 · N 个排队中」，点开逐条列），再是已花费 / Token / 数字员工工作三项合计，
 * 最近 3 次已结束的运行压成一行（员工 · 触发来源 + 费用，失败写原因，细节在悬停提示里），更早的写「打开时间线 · 还有 N 次」。进行中的运行每行两行字，悬停时右侧换成 查看记录 / 停止 / 重试 三个图标。
 * 停止任何成员都能按（ADR-0007，公开留痕），先二次确认；失败 / 已停止的可重试；「查看记录」打开执行记录弹窗。
 * 最近一次运行失败时，任务标题下方显示红色状态条（FailedRunBanner）。
 *
 * 执行记录弹窗（照 Multica task-transcript）：头部状态胶囊 + 员工 · 触发来源，开始时间 · 耗时 · 事件数，
 * 筛选 / 最新在前 / 复制全部，下方按事件类型着色的时间轴。正文复用 Solo 会话页的组件：
 * 工具调用走 AgentActionRow（团队工具 call_tool 拆成「查看任务 UX-16」这样的人话），思考走 ThinkingCard（默认折叠），
 * 文字走 TeamMarkdown。失败运行顶部只放一个错误块（原因、处理建议、重试），事件里同一段报错不再重复。
 */
import { toggleAtScrollAnchor } from '../../components/scrollAnchorToggle';
import { formatBytes } from '../../skills/skills';
import type { TeamRunContextReceipt } from '../types';
import * as Dialog from '@radix-ui/react-dialog';
import { AlertCircle, ArrowDownUp, Ban, Check, ChevronRight, Clock, Copy, FolderOpen, ListFilter, RotateCcw, ScrollText, Search, Square, X } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { forwardRef, memo, useCallback, useMemo, useRef, useState, type HTMLAttributes } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate } from 'react-router-dom';
import type { TFunction } from 'i18next';
import { Virtuoso, type Components, type VirtuosoHandle } from 'react-virtuoso';

import { AgentActionRow } from '@/components/chat/AgentActionRow';
import { ThinkingCard } from '@/components/chat/ThinkingCard';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { ErrorNotice } from '@/components/ui/error-notice';
import type { ChatMessage } from '@/lib/makerChatStore';
import { formatSessionDuration } from '@/lib/sessionDurationFormat';
import { toast } from '@/lib/toast';
import { Spinner } from '@/components/ui/spinner';
import { TruncatedTooltip } from '@/components/ui/truncated-tooltip';
import { cn } from '@/lib/utils';
import { Collapse } from '@/components/ui/collapse';

import { STATE } from '../../stateColors';
import { TeamTip } from '../../components/TeamTip';
import { decodeTeamError, teamApi } from '../../api';
import { teamPath } from '../../nav';
import { useIssueCatalog } from '../catalog';
import { TeamMarkdown } from '../mentions';
import { ActorAvatar } from '../../avatar/ActorAvatar';
import { teamQueryClient } from '../../query/client';
import { issueRunsOptions, runDetailOptions } from '../../query/issueDetail';
import { isActiveRun, latestFailedRun, type TeamRun, type TeamRunMessage } from '../types';
import { fmtCost, fmtTokens } from '../../usage/model';
import { RunFailureNotice, useFailure } from './RunFailureNotice';
import { RunCostBars } from './RunCostBars';
import { SidebarSectionHeader } from './SidebarSectionHeader';
import { RunsDialog } from './RunsDialog';
import { revealRetry } from './reveal';
import { useRunMessages } from './runMessages';
import { buildRunTimeline } from './runTimeline';
import { EXECUTION_LOG_ID, hasUsage, runElapsedMs, runTokens, shortModel, useNow } from './runTime';
import { CHEVRON_MOTION } from '../../components/motion';

function when(run: TeamRun, locale: string): string {
  const iso = run.completed_at ?? run.started_at ?? run.created_at;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export { isActiveRun, latestFailedRun };

export { useFailure };

/** 停止 / 重试这类一次性动作：点下去路径就锁住，请求在飞时按钮转圈。
 *  停止成功后不放开（运行随即变成已取消，按钮会消失）；重试不管成败返回就放开（失败卡片一直在，不放开就是永久转圈；
 *  连点由服务端并成同一个新运行）。失败时 toast；`failures` 每失败一次加一，给要在失败时复位自己状态的调用方（停止中的转圈）用。 */
export function useRunAction(onChanged: () => void) {
  const { t } = useTranslation('teamRuns');
  const sent = useRef(new Set<string>());
  const [, rerender] = useState(0);
  const [failures, setFailures] = useState(0);
  const call = async (path: string, run?: { trigger_comment_id?: string | null }, body?: { fresh: boolean }) => {
    if (sent.current.has(path)) return false;
    sent.current.add(path);
    rerender((n) => n + 1);
    const isRetry = path.endsWith('/retry');
    try {
      await (body ? teamApi.post(path, body) : teamApi.post(path));
      if (isRetry) {
        sent.current.delete(path);
        rerender((n) => n + 1);
      }
      onChanged();
      if (isRetry) revealRetry(run?.trigger_comment_id);
      return true;
    } catch (e) {
      sent.current.delete(path);
      rerender((n) => n + 1);
      setFailures((n) => n + 1);
      const err = decodeTeamError(e);
      toast.error(err.code === 'unknown' ? t(path.endsWith('/retry') ? 'retryFailed' : 'stopFailed') : err.message);
      return false;
    }
  };
  const pending = (path: string) => sent.current.has(path);
  return { failures, call, pending };
}

export const retryPath = (run: { id: string }) => `/team/v1/runs/${run.id}/retry`;

/** 停止（任何成员都能按，先二次确认）和重试：执行日志的行、评论里的运行块共用 */
export function useRunActions(onChanged: () => void) {
  const { t } = useTranslation('teamRuns');
  const dialog = useOptionalConfirmDialog();
  const { failures, call, pending } = useRunAction(onChanged);
  const stop = async (run: TeamRun) => {
    const ok = dialog
      ? await dialog.confirm({
          title: t('stopTitle'),
          description: t('stopDescription', { name: run.employee_name }),
          confirmText: t('stop'),
          confirmVariant: 'destructive',
        })
      : true;
    if (ok) void call(`/team/v1/runs/${run.id}/cancel`);
    return ok;
  };
  const retry = (run: TeamRun, fresh: boolean) => void call(retryPath(run), run, { fresh });
  return { failures, stop, retry, retrying: (run: TeamRun) => pending(retryPath(run)) };
}

/** 运行耗时（还在跑的算到现在；没开始的不算） */
function runDuration(run: TeamRun): number | null {
  const start = Date.parse(run.started_at ?? '');
  if (Number.isNaN(start)) return null;
  const end = run.completed_at ? Date.parse(run.completed_at) : Date.now();
  return Number.isNaN(end) ? null : Math.max(0, end - start);
}

function RunStatusIcon({ status }: { status: TeamRun['status'] }) {
  const cls = 'h-3.5 w-3.5 shrink-0';
  if (status === 'running') return <Spinner size={14} className={STATE.orange.icon} aria-hidden />;
  if (status === 'completed') return <Check className={cn(cls, STATE.green.icon)} aria-hidden />;
  if (status === 'failed') return <AlertCircle className={cn(cls, STATE.red.icon)} aria-hidden />;
  if (status === 'cancelled') return <Ban className={cn(cls, 'text-[var(--text-tertiary)]')} aria-hidden />;
  return <Clock className={cn(cls, 'text-[var(--text-secondary)]')} aria-hidden />;
}

const ICON_BUTTON = 'flex h-5 w-5 items-center justify-center rounded text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]';

/** 进行中的运行的用时：每秒走，只有它自己重渲染（不牵动整个日志） */
function RunTimer({ run }: { run: TeamRun }) {
  const { t: tc } = useTranslation();
  const elapsed = runElapsedMs(run, useNow(true));
  return elapsed != null ? <span data-run-timer>{formatSessionDuration(elapsed, tc)}</span> : null;
}

/** 一次运行一行（照 Multica 执行日志）：第一行 数字员工 · 触发来源 + 右侧状态（进行中的是跳动的用时，结束的是状态图标 + 费用），
 *  第二行微字 时间 · 用时 · tokens · 模型 / 失败原因。悬停（或键盘聚焦）时右侧换成 查看记录 / 停止 / 重试 三个图标。
 *  `compact`：已结束的运行压成一行（员工 · 触发来源 + 右侧费用，失败时右侧写原因），其余细节挂在悬停提示里（参考 Multica #9659）。 */
function OpenWorkspaceButton({ run }: { run: TeamRun }) {
  const { t } = useTranslation('teamRuns');
  const navigate = useNavigate();
  return (
    <TeamTip text={t('openWorkspace')}>
      <button
        type="button"
        aria-label={t('openWorkspace')}
        className={ICON_BUTTON}
        onClick={() =>
          navigate(teamPath(run.space_id, `employees/${encodeURIComponent(run.employee_id)}?tab=workspace&run=${encodeURIComponent(run.id)}`))
        }
      >
        <FolderOpen className="h-3.5 w-3.5" />
      </button>
    </TeamTip>
  );
}

function RunRow({
  run,
  onTranscript,
  actions,
  compact = false,
}: {
  run: TeamRun;
  onTranscript: (run: TeamRun) => void;
  actions: ReturnType<typeof useRunActions>;
  compact?: boolean;
}) {
  const { t, i18n } = useTranslation('teamRuns');
  const { t: tc } = useTranslation();
  const failure = useFailure();
  const active = isActiveRun(run);
  const retryable = run.status === 'failed' || run.status === 'cancelled';
  const failed = run.status === 'failed' ? failure(run.failure_reason, run.error) : null;
  const took = active ? null : runDuration(run);
  const priced = hasUsage(run);
  // 能管这个员工的人可以直接进它这次运行的目录（ADR-0028）
  const canOpenWorkspace = useIssueCatalog().employees.some((e) => e.id === run.employee_id && e.can_manage);
  const detail = [
    active ? t(`status.${run.status}`, { defaultValue: run.status }) : when(run, i18n.language),
    took != null && t('meta.took', { duration: formatSessionDuration(took, tc) }),
    run.status === 'cancelled' && run.cancelled_by_name && t('cancelledBy', { name: run.cancelled_by_name }),
    priced && run.usage && run.usage.cost_usd > 0 && fmtCost(run.usage.cost_usd),
    shortModel(run.model),
  ].filter(Boolean);
  return (
    <div
      className={cn('group', compact ? 'py-1' : 'py-1.5')}
      data-run-id={run.id}
      data-run-status={run.status}
      title={compact ? detail.join(' · ') : undefined}
    >
      <div className="flex items-center gap-2 text-xs">
        <ActorAvatar name={run.employee_name} type="employee" id={run.employee_id} hoverCard />
        <span className="min-w-0 flex-1 truncate">
          <span className="font-medium">{run.employee_name}</span>
          <span className="text-[var(--text-secondary)]"> · {t(`trigger.${run.trigger_source}`, { defaultValue: run.trigger_source })}</span>
        </span>
        <span className="relative flex h-5 shrink-0 items-center justify-end">
          <span className="flex items-center gap-1.5 tabular-nums group-focus-within:opacity-0 group-hover:opacity-0" data-run-state>
            {active ? (
              <>
                <RunStatusIcon status={run.status} />
                <RunTimer run={run} />
              </>
            ) : (
              <>
                <RunStatusIcon status={run.status} />
                {compact && failed ? (
                  <span className="max-w-28 truncate text-[var(--error-fg)]">{failed.label}</span>
                ) : (
                  <span className="text-[var(--text-secondary)]">{priced ? fmtTokens(runTokens(run.usage!)) : '—'}</span>
                )}
              </>
            )}
          </span>
          <span className="absolute inset-y-0 right-0 flex items-center gap-0.5 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
            <TeamTip text={t('transcript')}>
              <button type="button" aria-label={t('transcript')} className={ICON_BUTTON} onClick={() => onTranscript(run)}>
                <ScrollText className="h-3.5 w-3.5" />
              </button>
            </TeamTip>
            {canOpenWorkspace && <OpenWorkspaceButton run={run} />}
            {active && (
              <TeamTip text={t('stop')}>
                <button type="button" aria-label={t('stop')} className={ICON_BUTTON} onClick={() => void actions.stop(run)}>
                  <Square className="h-3.5 w-3.5" />
                </button>
              </TeamTip>
            )}
            {retryable && (
              <TeamTip text={t('retry')}>
                <span className="inline-flex">
                  <button
                    type="button"
                    aria-label={t('retry')}
                    className={cn(ICON_BUTTON, 'disabled:opacity-60')}
                    disabled={actions.retrying(run)}
                    onClick={() => actions.retry(run, false)}
                  >
                    {actions.retrying(run) ? <Spinner size={14} /> : <RotateCcw className="h-3.5 w-3.5" />}
                  </button>
                </span>
              </TeamTip>
            )}
          </span>
        </span>
      </div>
      {run.source_issue && (
        <TruncatedTooltip content={`${run.source_issue.identifier} ${run.source_issue.title}`}>
          <Link
            to={teamPath(run.space_id, `issues/${encodeURIComponent(run.source_issue.id)}`)}
            className="ml-6 block truncate text-[10px] text-[var(--text-secondary)] hover:underline"
          >
            {run.source_issue.identifier} {run.source_issue.title}
          </Link>
        </TruncatedTooltip>
      )}
      {/* 第二行微字，一行放不下就截断，不在词中间折行 */}
      {!compact && (
        <TruncatedTooltip content={[failed?.label, ...detail].filter(Boolean).join(' · ')} focusable>
          <div className="truncate pl-6 text-[11px] text-[var(--text-tertiary)]">
            {failed && <span className="text-[var(--error-fg)]">{failed.label} · </span>}
            {detail.join(' · ')}
          </div>
        </TruncatedTooltip>
      )}
    </div>
  );
}

/** 排队中的运行两条以上折成一行：谁在排、几个，点开逐条列出（各带停止）。只有一条就照常一行。 */
function QueuedRunsGroup({
  runs,
  onTranscript,
  actions,
}: {
  runs: TeamRun[];
  onTranscript: (run: TeamRun) => void;
  actions: ReturnType<typeof useRunActions>;
}) {
  const { t } = useTranslation('teamRuns');
  const [expanded, setExpanded] = useState(false);
  const names = [...new Set(runs.map((r) => r.employee_name))];
  return (
    <>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={(event) => toggleAtScrollAnchor(event.currentTarget, () => setExpanded((v) => !v))}
        className="flex w-full items-center gap-2 rounded px-1 py-1 text-left text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] focus-visible:outline-2 focus-visible:outline-ring"
      >
        <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden />
        <span className="min-w-0 flex-1 truncate">{names.join(', ')}</span>
        <span className="flex shrink-0 items-center gap-1 tabular-nums">
          {t('queuedCount', { count: runs.length })}
          <ChevronRight aria-hidden className={cn('h-3 w-3 motion-reduce:transition-none', CHEVRON_MOTION, expanded && 'rotate-90')} />
        </span>
      </button>
      <Collapse open={expanded}>
        {runs.map((r) => (
          <RunRow key={r.id} run={r} onTranscript={onTranscript} actions={actions} />
        ))}
      </Collapse>
    </>
  );
}

export const newestFirstOrder = (a: TeamRun, b: TeamRun) => b.created_at.localeCompare(a.created_at);

/** 执行日志里直接列出的已结束运行条数，更早的进「运行记录」（照 Multica LATEST_PAST_RUNS） */
export const LATEST_PAST_RUNS = 3;
/** 排队的运行到这个数才折成一组（照 Multica MIN_QUEUED_GROUP） */
const MIN_QUEUED_GROUP = 2;

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="min-w-0" title={hint}>
      <dt className="truncate text-[10px] text-[var(--text-tertiary)]">{label}</dt>
      <dd className="truncate text-xs font-medium tabular-nums">{value}</dd>
    </div>
  );
}

/**
 * 头部：「执行日志」（点了收起 / 展开）、进行中的运行数（跳动）、「N 次运行 · $费用」（点了打开运行记录）。
 * 正文：进行中的运行在上；下面 已花费 / Token / 数字员工工作 三项合计、每次运行的迷你费用柱、最近 3 次已结束的运行，
 * 还有更早的写「打开时间线 · 还有 N 次」。最近一次运行失败时它就在最上面，不用再点开。
 */
export function ExecutionLog({ runs: ownRuns, issueId: currentIssueId = '', hasChildren = false, issueLabel, onChanged }: {
  runs: TeamRun[];
  issueId?: string;
  hasChildren?: boolean;
  issueLabel?: string;
  onChanged: () => void;
}) {
  const { t } = useTranslation('teamRuns');
  const { t: tc } = useTranslation();
  const [collapsed, setCollapsed] = useState(false);
  const [runsOpen, setRunsOpen] = useState(false);
  const [includeChildren, setIncludeChildren] = useState(false);
  const [dialogIncludesChildren, setDialogIncludesChildren] = useState(false);
  const [transcript, setTranscript] = useState<TeamRun | null>(null);
  const aggregate = hasChildren && includeChildren;
  const dialogAggregate = runsOpen && hasChildren && dialogIncludesChildren;
  const needsSubtree = aggregate || dialogAggregate;
  const subtree = useQuery({ ...issueRunsOptions(currentIssueId, true), enabled: needsSubtree && !!currentIssueId }, teamQueryClient);
  const openRuns = () => {
    setDialogIncludesChildren(aggregate);
    setRunsOpen(true);
  };
  const onRunChanged = () => {
    onChanged();
    if (needsSubtree) void subtree.refetch();
  };
  const actions = useRunActions(onRunChanged);
  const runs = aggregate ? subtree.data ?? [] : ownRuns;
  const active = runs.filter(isActiveRun).sort(newestFirstOrder);
  // 排队中的单独折叠（照 Multica MIN_QUEUED_GROUP），其余在跑的运行照常一行一条
  const queued = active.filter((r) => r.status === 'queued');
  const started = active.filter((r) => r.status !== 'queued');
  const ended = runs.filter((r) => !isActiveRun(r)).sort(newestFirstOrder);
  // 日志里用到的合计、迷你柱都不随时间变（进行中的运行用量结束前是 0），不跟每秒的计时走
  const timeline = useMemo(() => buildRunTimeline(runs, Date.now()), [runs]);
  const latest = ended.slice(0, LATEST_PAST_RUNS);
  const more = ended.length - latest.length;
  const summary = [t('summaryRuns', { count: runs.length }), timeline.tokens.total > 0 && fmtTokens(timeline.tokens.total)].filter(Boolean).join(' · ');
  if (runs.length === 0 && !hasChildren) return null;
  return (
    <section id={EXECUTION_LOG_ID} aria-label={t('title')}>
      <SidebarSectionHeader
        title={t('title')}
        open={!collapsed}
        onToggle={() => setCollapsed((v) => !v)}
        trailing={
          active.length > 0 && (
            <span className="flex items-center gap-1 text-xs tabular-nums text-[var(--info-700)]" aria-label={t('summaryActive', { count: active.length })} data-active-count>
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--info-700)]" aria-hidden />
              {active.length}
            </span>
          )
        }
        actions={
          <TeamTip text={t('usageTotalTooltip')}>
          <button
            type="button"
            data-runs-total
            aria-label={`${summary} · ${t('usageTotalTooltip')}`}
            className="shrink-0 truncate rounded px-1 text-xs tabular-nums text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
            onClick={openRuns}
          >
            {summary}
          </button>
          </TeamTip>
        }
      />
      <Collapse open={!collapsed}>
        <div className="pl-2">
          {hasChildren && (
            <label className="flex min-h-7 cursor-pointer items-center gap-1.5 text-xs text-[var(--text-secondary)]">
              <input type="checkbox" checked={aggregate} onChange={(e) => setIncludeChildren(e.target.checked)} />
              {t('includeChildren')}
            </label>
          )}
          {aggregate && subtree.isPending && <Spinner size={14} />}
          {aggregate && subtree.isError && (
            <button type="button" className="text-xs text-[var(--error-fg)] underline" onClick={() => void subtree.refetch()}>
              {t('scopeRetry')}
            </button>
          )}
          {started.map((r) => (
            <RunRow key={r.id} run={r} onTranscript={setTranscript} actions={actions} />
          ))}
          {queued.length >= MIN_QUEUED_GROUP ? (
            <QueuedRunsGroup runs={queued} onTranscript={setTranscript} actions={actions} />
          ) : (
            queued.map((r) => <RunRow key={r.id} run={r} onTranscript={setTranscript} actions={actions} />)
          )}
          {active.length > 0 && ended.length > 0 && <hr className="my-1 border-[var(--border-default)]" />}
          {ended.length > 0 && (
            <>
              <dl className="grid grid-cols-3 gap-2 py-1" data-run-totals>
                <Stat label={t('statTokens')} value={timeline.tokens.total > 0 ? fmtTokens(timeline.tokens.total) : '—'} />
                <Stat label={t('statSpent')} value={timeline.pricedCount > 0 ? fmtCost(timeline.totalCost) : '—'} />
                <Stat label={t('statAgentTime')} value={timeline.agentMs > 0 ? formatSessionDuration(timeline.agentMs, tc) : '—'} />
              </dl>
              <RunCostBars timeline={timeline} onOpen={openRuns} />
              <p className="mt-2 text-[10px] text-[var(--text-tertiary)]">{t('latest')}</p>
              {latest.map((r) => (
                <RunRow key={r.id} run={r} onTranscript={setTranscript} actions={actions} compact />
              ))}
              {more > 0 && (
                <button
                  type="button"
                  className="mt-1 flex items-center gap-1 rounded px-1 py-0.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                  onClick={openRuns}
                >
                  {t('openTimeline')} · {t('moreRuns', { count: more })}
                </button>
              )}
            </>
          )}
        </div>
      </Collapse>
      <RunsDialog
        open={runsOpen}
        runs={dialogAggregate ? subtree.data ?? [] : ownRuns}
        subject={issueLabel}
        scope={hasChildren ? {
          includeChildren: dialogIncludesChildren,
          onChange: setDialogIncludesChildren,
          loading: dialogAggregate && subtree.isPending,
          retry: dialogAggregate && subtree.isError ? () => void subtree.refetch() : undefined,
        } : undefined}
        onClose={() => setRunsOpen(false)}
        onTranscript={setTranscript}
      />
      <RunTranscriptDialog run={transcript} onClose={() => setTranscript(null)} onChanged={onRunChanged} />
    </section>
  );
}

/**
 * 任务标题下方的失败卡片（和对话里失败的一轮同一个 RunFailureNotice）：原因人话 + 处理建议（不显示内部原因码，照 Multica 只给本地化原因），
 * 「查看记录」「重试」，额度 / 模型这类错误主按钮换成「换模型分组」或「复制给管理员」，报错原文收在「错误详情」里。
 */
export function FailedRunBanner({ runs, onChanged }: { runs: TeamRun[]; onChanged: () => void }) {
  const { t } = useTranslation('teamRuns');
  const failure = useFailure();
  const [transcript, setTranscript] = useState<TeamRun | null>(null);
  const { call, pending } = useRunAction(onChanged);
  const run = latestFailedRun(runs);
  if (!run) return null;
  const f = failure(run.failure_reason, run.error);
  return (
    <>
      <RunFailureNotice
        data-failed-run={run.id}
        className="mt-2"
        reason={run.failure_reason}
        raw={run.error}
        runId={run.id}
        employee={{ id: run.employee_id, name: run.employee_name }}
        message={t('failedBanner', { name: run.employee_name, reason: f.label })}
        description={f.hint}
        extraActions={
          <Button size="sm" compact tone="quiet" onClick={() => setTranscript(run)}>
            <ScrollText size={12} />
            {t('transcript')}
          </Button>
        }
        retrying={pending(retryPath(run))}
        onRetry={(fresh) => void call(retryPath(run), run, { fresh })}
      />
      <RunTranscriptDialog run={transcript} onClose={() => setTranscript(null)} onChanged={onChanged} />
    </>
  );
}

/**
 * 属性栏收起时标题下属性条最右边的运行 chip：最近一次运行（有在跑的取在跑的）的状态 · 耗时 · 查看记录，点了打开执行记录；
 * 失败时红色「运行失败」，旁边「重试」。
 */
export function LatestRunChip({ runs, onChanged }: { runs: TeamRun[]; onChanged: () => void }) {
  const { t } = useTranslation('teamRuns');
  const { t: tc } = useTranslation();
  const [transcript, setTranscript] = useState<TeamRun | null>(null);
  const { call, pending } = useRunAction(onChanged);
  const run = runs.filter(isActiveRun).sort(newestFirstOrder)[0] ?? [...runs].sort(newestFirstOrder)[0];
  if (!run) return null;
  const failed = run.status === 'failed';
  const took = runDuration(run);
  return (
    <span
      className={cn(
        'flex h-6 min-w-0 shrink items-center rounded-full border px-1 text-xs',
        failed
          ? 'border-transparent bg-[var(--error-bg)] text-[var(--error-fg)]'
          : 'border-[var(--border-default)] text-[var(--text-secondary)]',
      )}
      data-latest-run={run.status}
    >
      <button
        type="button"
        className="flex min-w-0 items-center gap-1 rounded-full px-1 hover:text-[var(--text-primary)]"
        onClick={() => setTranscript(run)}
      >
        {failed ? (
          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
        ) : run.status === 'completed' ? (
          <Check className={cn('h-3.5 w-3.5 shrink-0', STATE.green.icon)} />
        ) : run.status === 'running' ? (
          <span className={cn('h-2 w-2 shrink-0 animate-pulse rounded-full', STATE.orange.dot)} aria-hidden />
        ) : null}
        <span className="truncate">
          {failed ? t('failedTag') : t(`status.${run.status}`, { defaultValue: run.status })}
          {!failed && took != null && ` · ${formatSessionDuration(took, tc)}`}
          {!failed && ` · ${t('transcript')}`}
        </span>
      </button>
      {failed && (
        <button
          type="button"
          className="flex shrink-0 items-center gap-0.5 rounded-full px-1 hover:underline disabled:no-underline disabled:opacity-60"
          disabled={pending(retryPath(run))}
          onClick={() => void call(retryPath(run), run, { fresh: false })}
        >
          · {t('retry')}
        </button>
      )}
      <RunTranscriptDialog run={transcript} onClose={() => setTranscript(null)} onChanged={onChanged} />
    </span>
  );
}

// ---------------------------------------------------------------------------
// 执行记录：消息 → 事件
// ---------------------------------------------------------------------------

export type TranscriptKind = 'tool' | 'thinking' | 'text' | 'error';

export interface TranscriptItem {
  seq: number;
  kind: TranscriptKind;
  at?: string;
  toolName?: string;
  input?: unknown;
  output?: string | null;
  content?: string;
  /** 团队工具：结果显示人话摘要，原始数据收在「查看原始数据」 */
  team?: boolean;
  /** 团队工具的动作（「查看任务」），评论串里的运行块按它合并连续调用 */
  action?: string;
  /** 团队工具的关键参数（「UX-16」） */
  arg?: string;
  /** 工具输出超过服务端上限，只存了开头一段 */
  outputTruncated?: boolean;
}

const TEAM_CALL_TOOL = new Set(['mcp__kwork_team__call_tool', 'mcp:kwork_team:call_tool']);
const TEAM_LIST_TOOLS = new Set(['mcp__kwork_team__list_tools', 'mcp:kwork_team:list_tools']);
/** 团队工具参数里拿来当「关键参数」的字段，按顺序取第一个可读的（UUID 不算可读） */
const KEY_ARGS = ['issue_id', 'query', 'status', 'name', 'title', 'label', 'project_id', 'employee_id', 'category'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-/i;

function record(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** 团队工具名（issue_comment_add）→「添加任务评论」：整名有专门说法用它，否则末词是动作、前面是对象 */
export function teamToolLabel(name: string, t: TFunction): string {
  const whole = t(`teamTool.name.${name}`, { defaultValue: '' });
  if (whole) return whole;
  const words = name.split('_');
  const verb = words.length > 1 ? t(`teamTool.verb.${words.at(-1)}`, { defaultValue: '' }) : '';
  if (!verb) return name.replace(/_/g, ' ');
  const noun = words
    .slice(0, -1)
    .map((w) => t(`teamTool.noun.${w}`, { defaultValue: w }))
    .join(t('teamTool.joiner', { defaultValue: '' }));
  return t('teamTool.phrase', { verb, noun });
}

/**
 * 引擎原始工具名 → Solo 的 AgentActionRow 认得的形态：
 * Codex 的 shell → exec、`server.tool` → `mcp:server:tool`；团队 MCP 的 call_tool 拆开成
 * `mcp__团队__查看任务 UX-16`（行上显示「调用 团队 · 查看任务 UX-16」），输入换成真正的参数。
 */
export function normalizeTool(tool: string, input: unknown, t: TFunction): { toolName: string; input: unknown; team?: boolean; action?: string; arg?: string } {
  let name = tool;
  if (name === 'shell') name = 'exec';
  else if (/^[\w-]+\.[\w.-]+$/.test(name) && !name.startsWith('mcp')) name = `mcp:${name.replace('.', ':')}`;
  const server = t('teamServer');
  const inp = record(input);
  if (TEAM_LIST_TOOLS.has(name)) return { toolName: `mcp__${server}__${t('teamTool.listTools')}`, input };
  if (TEAM_CALL_TOOL.has(name) && typeof inp?.name === 'string') {
    const args = record(inp.args) ?? {};
    const key = KEY_ARGS.map((k) => args[k]).find((v): v is string => typeof v === 'string' && Boolean(v) && !UUID_RE.test(v));
    const action = teamToolLabel(inp.name, t);
    const arg = key && (key.length > 40 ? `${key.slice(0, 40)}…` : key);
    return { toolName: `mcp__${server}__${action}${arg ? ` ${arg}` : ''}`, input: args, team: true, action, ...(arg ? { arg } : {}) };
  }
  return { toolName: name, input };
}

const shortId = (v: string) => (v.length > 20 ? `${v.slice(0, 12)}…` : v);

/** 团队工具的返回（整条服务端记录的 JSON）→ 一句人话：「完成 · UX-16」「返回 3 条」「失败：…」 */
export function summarizeTeamResult(output: string, t: TFunction): string {
  let v: unknown;
  try {
    v = JSON.parse(output);
    // MCP 原样包装：[{type:'text', text:'{...}'}]
    if (Array.isArray(v) && v.length && v.every((x) => record(x)?.type === 'text')) {
      v = JSON.parse(v.map((x) => String((x as { text?: unknown }).text ?? '')).join(''));
    }
  } catch {
    return output.length > 200 ? `${output.slice(0, 200)}…` : output;
  }
  const o = record(v);
  if (o?.ok === false) return t('teamTool.result.failed', { error: String(o.error ?? o.code ?? '') });
  const body = o && 'data' in o ? o.data : v;
  const b = record(body);
  const list = Array.isArray(body) ? body : b ? Object.values(b).find(Array.isArray) : undefined;
  const key = b ? ['identifier', 'title', 'name', 'id'].map((k) => b[k]).find((x): x is string => typeof x === 'string' && Boolean(x)) : undefined;
  if (key) return t('teamTool.result.done', { key: shortId(key) });
  if (list) return t('teamTool.result.list', { count: list.length });
  return t('teamTool.result.ok');
}

export const pretty = (v: unknown) => {
  if (v == null) return '';
  if (typeof v !== 'string') return JSON.stringify(v, null, 2);
  try {
    return JSON.stringify(JSON.parse(v), null, 2);
  } catch {
    return v;
  }
};

const norm = (s: string | null | undefined) => (s ?? '').trim();

/**
 * 原始消息 → 事件：tool_use 和同 call_id 的 tool_result 合成一行；
 * 和运行报错（run.error）或别的报错同一段文字的「文本」「错误」不再重复出现；
 * 最终输出不在事件里时补在最后（不再在底部另开一块）。
 */
export function buildTranscript(messages: TeamRunMessage[], run: TeamRun | null, t: TFunction): TranscriptItem[] {
  const out: TranscriptItem[] = [];
  const byCall = new Map<string, TranscriptItem>();
  const runError = norm(run?.error);
  const errors = new Set<string>(runError ? [runError] : []);
  for (const m of messages) if (m.type === 'error' && norm(m.content)) errors.add(norm(m.content));
  const shownErrors = new Set<string>();
  // 合并后的消息本来就按 seq 有序，只有乱序时才排
  const ordered = messages.every((m, i) => i === 0 || messages[i - 1].seq <= m.seq) ? messages : [...messages].sort((a, b) => a.seq - b.seq);
  for (const m of ordered) {
    const at = m.created_at;
    if (m.type === 'tool_use') {
      const item: TranscriptItem = { seq: m.seq, kind: 'tool', at, ...normalizeTool(m.tool ?? '', m.input, t) };
      if (m.call_id) byCall.set(m.call_id, item);
      out.push(item);
    } else if (m.type === 'tool_result') {
      const owner = m.call_id ? byCall.get(m.call_id) : undefined;
      if (owner) {
        owner.output = m.output ?? '';
        owner.outputTruncated = m.output_truncated || undefined;
      } else {
        out.push({ seq: m.seq, kind: 'tool', at, toolName: m.tool || 'tool_result', input: null, output: m.output ?? '', outputTruncated: m.output_truncated || undefined });
      }
    } else if (m.type === 'error') {
      const text = norm(m.content);
      if (!text || text === runError || shownErrors.has(text)) continue;
      shownErrors.add(text);
      out.push({ seq: m.seq, kind: 'error', at, content: text });
    } else if (m.type === 'thinking') {
      if (norm(m.content)) out.push({ seq: m.seq, kind: 'thinking', at, content: m.content ?? '' });
    } else if (norm(m.content) && !errors.has(norm(m.content))) {
      out.push({ seq: m.seq, kind: 'text', at, content: m.content ?? '' });
    }
  }
  const result = norm(run?.result_output);
  if (result && !out.some((i) => i.kind === 'text' && norm(i.content) === result)) {
    out.push({ seq: (out.at(-1)?.seq ?? 0) + 1, kind: 'text', at: run?.completed_at ?? undefined, content: result });
  }
  return out;
}

const sameItem = (a: TranscriptItem, b: TranscriptItem) =>
  a.seq === b.seq && a.kind === b.kind && a.at === b.at && a.toolName === b.toolName && a.input === b.input && a.output === b.output && a.content === b.content && a.team === b.team && a.outputTruncated === b.outputTruncated;

/** 重建事件列表后，内容没变的条目沿用上一次的对象，TranscriptRow 的 memo 才挡得住（一批新消息只重画新增和变了的几行） */
export function reuseItems(prev: readonly TranscriptItem[], next: TranscriptItem[]): TranscriptItem[] {
  if (!prev.length) return next;
  const bySeq = new Map(prev.map((i) => [i.seq, i]));
  return next.map((i) => {
    const old = bySeq.get(i.seq);
    return old && sameItem(old, i) ? old : i;
  });
}

/** buildTranscript 加上条目复用：消息、运行、翻译函数变了才重建 */
export function useTranscriptItems(messages: TeamRunMessage[], run: TeamRun | null, t: TFunction): TranscriptItem[] {
  const prev = useRef<TranscriptItem[]>([]);
  return useMemo(() => {
    const next = reuseItems(prev.current, buildTranscript(messages, run, t));
    prev.current = next;
    return next;
  }, [messages, run, t]);
}

function itemText(item: TranscriptItem): string {
  if (item.kind !== 'tool') return item.content ?? '';
  const input = item.input == null ? '' : typeof item.input === 'string' ? item.input : JSON.stringify(item.input, null, 2);
  return [item.toolName, input, item.output].filter(Boolean).join('\n');
}

const KIND_TONE: Record<TranscriptKind, string> = {
  tool: 'bg-[var(--info-700)] opacity-60',
  thinking: 'bg-[var(--text-disabled)] opacity-50',
  text: 'bg-[var(--diff-add-fg)] opacity-70',
  error: 'bg-[var(--error-fg)]',
};

const time = (iso?: string) => {
  const ms = iso ? Date.parse(iso) : NaN;
  return Number.isNaN(ms) ? null : ms;
};

const KIND_BADGE: Record<TranscriptKind, string> = {
  tool: 'bg-[color-mix(in_srgb,var(--info-700)_14%,transparent)] text-[var(--info-700)]',
  thinking: 'bg-[var(--surface-chip)] text-[var(--text-secondary)]',
  text: 'bg-[color-mix(in_srgb,var(--diff-add-fg)_16%,transparent)] text-[var(--diff-add-fg)]',
  error: 'bg-[var(--error-bg)] text-[var(--error-fg)]',
};

/** 类型过滤可多选（空 = 全部）；菜单文案的 key 和事件类型的对应 */
const FILTER_ITEMS: [TranscriptKind, string][] = [
  ['tool', 'tools'],
  ['text', 'text'],
  ['thinking', 'thinking'],
  ['error', 'errors'],
];

/** 类型过滤和排序方向记在本机，下次打开保留（照 Multica 运行记录） */
const PREFS_KEY = 'team.runTranscript.prefs';
interface TranscriptPrefs {
  kinds: TranscriptKind[];
  newestFirst: boolean;
}
function loadPrefs(): TranscriptPrefs {
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') as Partial<TranscriptPrefs>;
    const known = FILTER_ITEMS.map(([k]) => k);
    return {
      kinds: Array.isArray(raw.kinds) ? raw.kinds.filter((k) => known.includes(k)) : [],
      newestFirst: raw.newestFirst === true,
    };
  } catch {
    return { kinds: [], newestFirst: false };
  }
}

/** 工具行的「原始数据」：自己管展开，默认收起；data-raw 让行级点击忽略它的按钮。 */
function RawDataDisclosure({ label, text }: { label: string; text: string }) {
  const [raw, setRaw] = useState(false);
  return (
    <div className="mx-2 mb-1 text-xs text-[var(--text-secondary)]" data-raw>
      <button
        type="button"
        aria-expanded={raw}
        onClick={(event) => toggleAtScrollAnchor(event.currentTarget, () => setRaw((v) => !v))}
        className="block cursor-pointer select-none py-0.5 text-left hover:text-[var(--text-primary)]"
      >
        {label}
      </button>
      <Collapse open={raw}>
        <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md bg-[var(--surface-chip)] p-2 font-mono text-[11px]">
          {text}
        </pre>
      </Collapse>
    </div>
  );
}

export const TranscriptRow = memo(function TranscriptRow({
  item,
  index,
  blockKey,
  active,
  nextAt,
}: {
  item: TranscriptItem;
  /** 第几个事件（从 1 连续编号，和头部「N 个事件」对得上） */
  index: number;
  /** 这次打开弹窗的前缀：思考块每次打开都从折叠开始 */
  blockKey: string;
  active: boolean;
  nextAt?: string;
}) {
  const { t, i18n } = useTranslation('teamRuns');
  const [open, setOpen] = useState(false);
  const start = time(item.at);
  const end = time(nextAt);
  const body = (() => {
    if (item.kind === 'tool') {
      const message = { clientId: `${blockKey}:${item.seq}`, role: 'tool_use', content: '', toolName: item.toolName, toolInput: item.input } as ChatMessage;
      const result = item.output == null ? undefined : item.team ? summarizeTeamResult(item.output, t) : item.output;
      return (
        <div
          // 行展开时（AgentActionRow 自己管展开）下面才露出「查看原始数据」
          onClick={(e) => {
            const btn = (e.target as Element).closest('button[aria-expanded]');
            if (btn && !btn.closest('[data-raw]')) setOpen(btn.getAttribute('aria-expanded') !== 'true');
          }}
        >
          <AgentActionRow message={message} toolResult={result} showRawCommand status={item.output == null && active ? 'running' : 'done'} />
          {item.outputTruncated && (
            <p className="mx-2 mb-1 text-xs text-[var(--text-tertiary)]" data-truncated>
              {t('outputTruncated')}
            </p>
          )}
          {item.team && (
            <Collapse open={open}>
              <RawDataDisclosure label={t('rawData')} text={[pretty(item.input), pretty(item.output)].filter(Boolean).join('\n\n')} />
            </Collapse>
          )}
        </div>
      );
    }
    if (item.kind === 'thinking') {
      return (
        <ThinkingCard
          blockKey={`${blockKey}:${item.seq}`}
          content={item.content ?? ''}
          durationMs={start != null && end != null ? Math.max(0, end - start) : undefined}
        />
      );
    }
    if (item.kind === 'error') {
      return <p className="whitespace-pre-wrap break-words px-2 text-sm text-[var(--error-fg)]">{item.content}</p>;
    }
    return (
      <div className="px-2 [&>div]:text-15 [&>div]:leading-[1.6]">
        <TeamMarkdown content={item.content ?? ''} />
      </div>
    );
  })();
  const tip = [t('eventIndex', { n: index }), start != null && new Date(start).toLocaleTimeString(i18n.language)].filter(Boolean).join(' · ');
  return (
    <div role="listitem" className="flex items-start gap-2 pb-1.5 pt-0.5" data-seq={item.seq} data-type={item.kind}>
      {/* 类型徽标（照 Multica task-transcript）；第几个事件、时间放悬停提示 */}
      <span
        className={cn('mt-[3px] w-10 shrink-0 rounded px-1 py-px text-center text-[11px] font-medium leading-4', KIND_BADGE[item.kind])}
        title={tip}
      >
        {t(`kind.${item.kind}`)}
      </span>
      <div className="min-w-0 flex-1">{body}</div>
    </div>
  );
});

/** 时间轴：每个事件一段，宽度按它到下一个事件的时长（最短也给一点，太长的压一压）；事件没变就不重画 */
const TranscriptTimeline = memo(function TranscriptTimeline({
  items,
  completedMs,
  onSeek,
}: {
  items: TranscriptItem[];
  /** 运行结束时间；还在跑的是 null，最后一段算到事件列表变化的那一刻 */
  completedMs: number | null;
  onSeek: (seq: number) => void;
}) {
  const { t } = useTranslation('teamRuns');
  const spans = useMemo(() => {
    const endMs = completedMs ?? Date.now();
    return items.map((item, i) => {
      const a = time(item.at);
      const b = time(items[i + 1]?.at) ?? endMs;
      return Math.min(Math.max(a != null && b != null ? b - a : 1000, 1000), 120_000);
    });
  }, [items, completedMs]);
  return (
    <div className="flex h-2 w-full shrink-0 gap-px overflow-hidden rounded-full" role="group" aria-label={t('timeline')}>
      {items.map((item, i) => (
        <button
          key={item.seq}
          type="button"
          aria-label={`${t('eventIndex', { n: i + 1 })} ${t(`kind.${item.kind}`)}`}
          title={`${t('eventIndex', { n: i + 1 })} ${t(`kind.${item.kind}`)}`}
          className={cn('h-full min-w-[3px] basis-0 hover:opacity-100', KIND_TONE[item.kind])}
          style={{ flexGrow: spans[i] }}
          onClick={() => onSeek(item.seq)}
        />
      ))}
    </div>
  );
});

/** 进行中的运行、最旧在前、滚动条停在底部时，新步骤来了窗口跟到底；往上翻或最新在前都不跟 */
export const shouldFollowTranscript = (live: boolean, newestFirst: boolean, atBottom: boolean) => live && !newestFirst && atBottom;

// Virtuoso 把行当作 List 的直接子节点挂出来；组件在模块层定义，写成内联对象每次渲染都会重建列表
const TranscriptList = forwardRef<HTMLDivElement, HTMLAttributes<HTMLDivElement> & { context?: string }>(function TranscriptList({ context, ...props }, ref) {
  return <div ref={ref} {...props} role="list" aria-label={context} />;
});
const TRANSCRIPT_COMPONENTS: Components<{ item: TranscriptItem; index: number }, string> = { List: TranscriptList };

function RunContextReceipt({ receipt }: { receipt: TeamRunContextReceipt }) {
  const { t } = useTranslation('teamRuns');
  const mounted = receipt.packages.reduce((sum, item) => sum + item.size_bytes, 0);
  return (
    <details className="rounded-md border border-[var(--border-default)] px-3 py-2 text-12">
      <summary className="cursor-pointer select-none font-medium">
        {t('contextReceipt.title')}
      </summary>
      <div
        className="max-h-[35vh] overflow-y-auto overscroll-contain"
        tabIndex={0}
        role="region"
        aria-label={t('contextReceipt.title')}
      >
        <dl className="mt-2 grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 text-[var(--text-secondary)]">
          <dt>{t('contextReceipt.brief')}</dt><dd>{formatBytes(receipt.brief_bytes)}</dd>
          <dt>{t('contextReceipt.input')}</dt><dd>{formatBytes(receipt.input_bytes)}</dd>
          <dt>{t('contextReceipt.inlineSkills')}</dt><dd>{formatBytes(receipt.inline_skill_bytes)}</dd>
          <dt>{t('contextReceipt.packages')}</dt><dd>{formatBytes(mounted)}</dd>
        </dl>
        {Boolean(receipt.model || receipt.mcp_servers?.length) && (
          <p className="mt-2 break-words text-[var(--text-secondary)]">
            {[receipt.model, receipt.mcp_servers?.length ? 'MCP · ' + receipt.mcp_servers.join(', ') : ''].filter(Boolean).join(' · ')}
          </p>
        )}
        {!!receipt.sources?.length && (
          <ul className="mt-2 space-y-1 border-t border-[var(--border-default)] pt-2">
            {receipt.sources.map((source) => (
              <li key={source.kind + ':' + (source.name ?? '')} className="flex flex-wrap items-baseline justify-between gap-x-2">
                <span className="min-w-0 max-w-full break-words">{source.name || t('contextReceipt.source.' + source.kind)}</span>
                <span className="shrink-0 text-[var(--text-secondary)]">
                  {source.delivery === 'available' ? t('contextReceipt.available') + ' · ' : ''}
                  {formatBytes(source.size_bytes)}
                </span>
              </li>
            ))}
          </ul>
        )}
        {receipt.packages.length > 0 && (
          <ul className="mt-2 space-y-1 border-t border-[var(--border-default)] pt-2">
            {receipt.packages.map((skill) => (
              <li key={skill.id} className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
                <span className="min-w-0 max-w-full break-words">{skill.name} · v{skill.version}</span>
                <span className="shrink-0 text-[var(--text-secondary)]">
                  {t('contextReceipt.' + skill.delivery)} · {formatBytes(skill.size_bytes)}
                </span>
              </li>
            ))}
          </ul>
        )}
        {receipt.resumed && <p className="mt-2 text-[var(--text-tertiary)]">{t('contextReceipt.resumed')}</p>}
      </div>
    </details>
  );
}

export function RunTranscriptDialog({
  run,
  onClose,
  onChanged,
}: {
  run: TeamRun | null;
  onClose: () => void;
  /** 在弹窗里点「重试」后通知调用方重取运行 */
  onChanged?: () => void;
}) {
  const { t, i18n } = useTranslation('teamRuns');
  const { t: tc } = useTranslation();
  const failure = useFailure();
  const [prefs, setPrefs] = useState(loadPrefs);
  const { kinds, newestFirst } = prefs;
  const [query, setQuery] = useState('');
  const { call, pending } = useRunAction(() => onChanged?.());
  const listRef = useRef<VirtuosoHandle>(null);
  const runId = run?.id;
  /** 每次打开换一个前缀：思考块、工具行的展开状态不跨打开保留，一律从折叠开始 */
  const blockKey = useMemo(() => `team-run:${runId}:${Date.now()}`, [runId]);

  // 运行详情（比列表多结果、补充说明）：run:* 事件让这份缓存过期，realtime 层负责刷新
  const detail = useQuery({ ...runDetailOptions(runId ?? ''), enabled: Boolean(runId) }, teamQueryClient).data ?? null;
  const view = detail ?? run;
  const { messages } = useRunMessages(runId, true, view ? isActiveRun(view) : false);
  const items = useTranscriptItems(messages, view, t);
  /** 过滤 / 排序后要画的行，连同它在完整事件列表里的位置（编号、下一个事件的时间都按完整列表算） */
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list: { item: TranscriptItem; index: number }[] = [];
    items.forEach((item, index) => {
      if ((!kinds.length || kinds.includes(item.kind)) && (!q || itemText(item).toLowerCase().includes(q))) list.push({ item, index });
    });
    return newestFirst ? list.reverse() : list;
  }, [items, kinds, query, newestFirst]);
  const live = view ? isActiveRun(view) : false;
  const transcriptLabel = t('transcript');
  const latest = useRef({ items, newestFirst });
  latest.current = { items, newestFirst };
  const updatePrefs = useCallback(
    (next: Partial<TranscriptPrefs>) =>
      setPrefs((p) => {
        const merged = { ...p, ...next };
        try {
          localStorage.setItem(PREFS_KEY, JSON.stringify(merged));
        } catch {
          // 存不了就只在这次打开里生效
        }
        return merged;
      }),
    [],
  );
  /** 点时间轴上的一段：清掉过滤，滚到那个事件（引用稳定，时间轴的 memo 才有用） */
  const seek = useCallback(
    (seq: number) => {
      updatePrefs({ kinds: [] });
      setQuery('');
      const { items: all, newestFirst: reversed } = latest.current;
      const at = all.findIndex((i) => i.seq === seq);
      if (at < 0) return;
      requestAnimationFrame(() => listRef.current?.scrollToIndex({ index: reversed ? all.length - 1 - at : at, align: 'center' }));
    },
    [updatePrefs],
  );
  const toggleKind = (k: TranscriptKind) => updatePrefs({ kinds: kinds.includes(k) ? kinds.filter((x) => x !== k) : [...kinds, k] });
  if (!view) return <Dialog.Root open={false} />;

  const active = live;
  const hasRunSummary = (view.push && view.branch_name) || view.svn || view.sync;
  const failed = view.status === 'failed' ? failure(view.failure_reason, view.error) : null;
  const startMs = time(view.started_at ?? view.created_at);
  const endMs = time(view.completed_at ?? undefined) ?? (active ? Date.now() : null);
  const meta = [
    startMs != null && t('meta.started', { time: new Date(startMs).toLocaleString(i18n.language, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) }),
    startMs != null && endMs != null && t('meta.took', { duration: formatSessionDuration(Math.max(0, endMs - startMs), tc) }),
    t('meta.events', { count: items.length }),
  ].filter(Boolean);
  const copyAll = () =>
    void navigator.clipboard
      ?.writeText(items.map((it, i) => `#${i + 1} [${t(`kind.${it.kind}`)}]\n${itemText(it)}`).join('\n\n'))
      .then(() => toast.success(t('copied')))
      .catch(() => {});
  const statusTone =
    view.status === 'failed'
      ? STATE.red.tint
      : view.status === 'completed'
        ? STATE.green.tint
        : 'bg-[var(--surface-chip)] text-[var(--text-secondary)]';
  const toolButton = 'flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]';

  return (
    <Dialog.Root open={Boolean(run)} onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          // 没有事件时高度跟着内容（不留大片空白）；有事件时定高 80vh，虚拟列表需要确定的高度
          className={cn(
            'modal-panel fixed inset-0 z-[10000] m-auto flex max-h-[80vh] w-[860px] max-w-[calc(100vw-32px)] flex-col gap-2 overflow-y-auto p-4',
            items.length > 0 ? 'h-[80vh]' : 'h-fit',
          )}
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
        >
          <div className="flex min-w-0 items-center gap-2">
            <span className={cn('shrink-0 rounded-full px-2 py-0.5 text-xs font-medium', statusTone)} data-status={view.status}>
              {t(`status.${view.status}`, { defaultValue: view.status })}
            </span>
            <ActorAvatar name={view.employee_name} type="employee" id={view.employee_id} hoverCard size="sm" />
            <Dialog.Title aria-label={t('transcriptTitle', { name: view.employee_name })} className="min-w-0 truncate text-sm font-medium">
              {view.employee_name}
              {view.trigger_source && (
                <span className="font-normal text-[var(--text-secondary)]">
                  {' · '}
                  {t(`trigger.${view.trigger_source}`, { defaultValue: view.trigger_source })}
                </span>
              )}
            </Dialog.Title>
            <span className="flex-1" />
            <Dialog.Close aria-label={t('close')} className="rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]">
              <X className="h-4 w-4" />
            </Dialog.Close>
          </div>
          {view?.context_receipt && <RunContextReceipt receipt={view.context_receipt} />}
          <div className="flex flex-wrap items-center gap-1 text-xs text-[var(--text-secondary)]">
            <span className="mr-auto">{meta.join(' · ')}</span>
            {items.length > 0 && (
              <>
            <label className="flex h-7 min-w-0 flex-1 items-center gap-1 rounded-md bg-[var(--surface-chip)] px-2 sm:max-w-[240px]">
              <Search className="h-3.5 w-3.5 shrink-0" />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t('search.placeholder')}
                aria-label={t('search.placeholder')}
                className="min-w-0 flex-1 bg-transparent text-xs text-[var(--text-primary)] outline-none placeholder:text-[var(--text-placeholder)]"
              />
            </label>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button type="button" className={cn(toolButton, kinds.length > 0 && 'text-[var(--text-primary)]')}>
                  <ListFilter className="h-3.5 w-3.5" />
                  {t('filter.label')}
                  {kinds.length > 0 && <span data-filter-count>{kinds.length}</span>}
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="z-[10001]">
                <DropdownMenuItem onSelect={() => updatePrefs({ kinds: [] })}>
                  <Check className={cn('h-3.5 w-3.5', kinds.length > 0 && 'invisible')} />
                  {t('filter.all')}
                </DropdownMenuItem>
                {FILTER_ITEMS.map(([kind, key]) => (
                  <DropdownMenuItem key={kind} onSelect={() => toggleKind(kind)}>
                    <Check className={cn('h-3.5 w-3.5', !kinds.includes(kind) && 'invisible')} />
                    {t(`filter.${key}`)}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
            <button type="button" aria-pressed={newestFirst} className={toolButton} onClick={() => updatePrefs({ newestFirst: !newestFirst })}>
              <ArrowDownUp className="h-3.5 w-3.5" />
              {newestFirst ? t('newestFirst') : t('oldestFirst')}
            </button>
            <button type="button" className={toolButton} onClick={copyAll}>
              <Copy className="h-3.5 w-3.5" />
              {t('copyAll')}
            </button>
              </>
            )}
          </div>
          {hasRunSummary && (
            <div
              className="flex max-h-[15vh] shrink-0 flex-col gap-2 overflow-y-auto overscroll-contain break-words"
              tabIndex={0}
              role="region"
              aria-label={t('meta.summary')}
            >
              <RunPush run={view} />
              <RunSvn run={view} />
              <RunSync run={view} />
            </div>
          )}
          {items.length > 0 && <TranscriptTimeline items={items} completedMs={time(view.completed_at ?? undefined)} onSeek={seek} />}
          {failed && (
            // 和 Solo 的错误卡片同一个组件：原因人话、处理建议、重试、报错原文
            <ErrorNotice
              role="alert"
              data-failure={failed.code}
              message={failed.label}
              description={failed.hint || undefined}
              actions={
                <>
                  <Button
                    size="sm"
                    compact
                    tone="quiet"
                    disabled={pending(retryPath(view))}
                    onClick={async () => {
                      if (await call(retryPath(view), view, { fresh: false })) onClose();
                    }}
                  >
                    {pending(retryPath(view)) ? <Spinner size={12} /> : <RotateCcw size={12} />}
                    {t('retry')}
                  </Button>
                  <Button
                    size="sm"
                    compact
                    tone="quiet"
                    disabled={pending(retryPath(view))}
                    onClick={async () => {
                      if (await call(retryPath(view), view, { fresh: true })) onClose();
                    }}
                  >
                    {t('retryFresh')}
                  </Button>
                </>
              }
            >
              {view.error && (
                <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-[var(--surface-chip)] p-2 font-mono text-[11px] text-[var(--text-secondary)]">
                  {view.error}
                </pre>
              )}
            </ErrorNotice>
          )}
          {shown.length > 0 && (
            <div className="min-h-[64px] flex-1">
              <Virtuoso
                // 换运行 / 换排序重建，让「进行中从最新一条开始」「最新在前从顶开始」重新生效
                key={`${runId}:${newestFirst}`}
                ref={listRef}
                style={{ height: '100%' }}
                data={shown}
                initialTopMostItemIndex={live && !newestFirst ? { index: 'LAST', align: 'end' } : 0}
                // 滚动条在底部时，新步骤来了窗口跟着到底；用户往上翻就不再跟
                followOutput={(atBottom) => (shouldFollowTranscript(live, newestFirst, atBottom) ? 'auto' : false)}
                atBottomThreshold={24}
                computeItemKey={(_, row) => row.item.seq}
                components={TRANSCRIPT_COMPONENTS}
                context={transcriptLabel}
                itemContent={(_, { item, index }) => (
                  <TranscriptRow
                    item={item}
                    index={index + 1}
                    blockKey={blockKey}
                    active={active}
                    nextAt={items[index + 1]?.at ?? view.completed_at ?? undefined}
                  />
                )}
              />
            </div>
          )}
          {items.length === 0 && !failed && (
            <p className="py-4 text-xs text-[var(--text-secondary)]">{active ? t('waiting') : t('noMessages')}</p>
          )}
          {items.length > 0 && shown.length === 0 && <p className="py-4 text-xs text-[var(--text-secondary)]">{t('filter.empty')}</p>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** SVN 项目这次运行：提交到 SVN 的版本、工作副本里没提交的文件（警示色，别人看不到）、收集失败的原因。 */
export function RunSvn({ run }: { run: TeamRun }) {
  const { t } = useTranslation('teamRuns');
  const svn = run.svn;
  if (!svn) return null;
  if (svn.error !== undefined)
    return (
      <p className="text-xs text-[var(--warning-fg)]" data-testid="run-svn" data-svn="failed">
        {t('svn.failed', { error: svn.error })}
      </p>
    );
  const shown = svn.uncommitted.slice(0, 5).join('、') + (svn.uncommitted.length > 5 ? ' …' : '');
  return (
    <div className="flex flex-col gap-0.5" data-testid="run-svn">
      <p className="text-xs text-[var(--text-secondary)]">
        {svn.revisions.length ? t('svn.committed', { revisions: svn.revisions.map((r) => `r${r.revision}`).join(', ') }) : t('svn.none')}
      </p>
      {svn.uncommitted.length > 0 && (
        <p className="text-xs text-[var(--warning-fg)]" data-svn="uncommitted">
          {t('svn.uncommitted', { count: svn.uncommitted.length, files: shown })}
        </p>
      )}
    </div>
  );
}

/** 运行结束推分支的结果：推上去了写分支和提交；没推上去用警示色写原因（工位里的改动别人看不到）。 */
export function RunPush({ run }: { run: TeamRun }) {
  const { t } = useTranslation('teamRuns');
  const push = run.push;
  if (!push || !run.branch_name) return null;
  return push.ok ? (
    <p className="text-xs text-[var(--text-secondary)]" data-testid="run-push">
      {t('push.ok', { branch: run.branch_name, sha: push.sha.slice(0, 8) })}
    </p>
  ) : (
    <p className="text-xs text-[var(--warning-fg)]" data-testid="run-push" data-push="failed">
      {t(push.reason === 'auth' ? 'push.failedAuth' : 'push.failed', { branch: run.branch_name, error: push.error })}
    </p>
  );
}

/** 运行结束共享文件夹的同步结果：传回了几个、合并了几个、另存的副本；没传上去的用警示色写原因（下次运行开始会再传）。 */
export function RunSync({ run }: { run: TeamRun }) {
  const { t } = useTranslation('teamRuns');
  const sync = run.sync;
  if (!sync) return null;
  const skipped = sync.skipped.filter((s) => s.reason !== 'error');
  return (
    <div className="space-y-0.5 text-xs" data-testid="run-sync" data-sync={sync.ok ? 'ok' : 'failed'}>
      <p className={sync.ok ? 'text-[var(--text-secondary)]' : 'text-[var(--warning-fg)]'}>
        {sync.ok ? t('sync.ok', { count: sync.applied + sync.merged }) : t('sync.failed', { error: sync.error ?? '' })}
        {sync.merged > 0 && <> {t('sync.merged', { count: sync.merged })}</>}
      </p>
      {sync.copies.map((c) => (
        <p key={c.copy} className="text-[var(--warning-fg)]">{t('sync.copy', { path: c.path, copy: c.copy })}</p>
      ))}
      {skipped.length > 0 && (
        <p className="text-[var(--text-secondary)]">
          {t('sync.skipped', { files: skipped.slice(0, 5).map((s) => `${s.path}（${t(`sync.reason.${s.reason}`)}）`).join('、') })}
        </p>
      )}
    </div>
  );
}
