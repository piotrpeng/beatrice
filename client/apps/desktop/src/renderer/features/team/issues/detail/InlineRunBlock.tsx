/**
 * 评论串里的实时运行块（照 Multica inline-comment-run）：
 * 数字员工被某条评论叫起来之后，在那一串的回复框上方显示它这次运行的进度——头像 + 名字、当前在做什么
 * （排队 / 准备 / 最新一步）、每秒走的用时、完整日志、停止；点「查看执行过程 · N 个步骤」展开步骤目录：
 * 每步一行摘要、点开才看细节，连续 3 次以上调用同一个工具合成一行（见 inlineSteps.ts）。读全文去完整日志弹窗。运行失败且时间线里没有对应的「运行报错」系统评论时，行下面给失败卡片
 * （原因、处理建议、重试 / 换模型分组；有系统评论的由它给入口，这里不重复）。
 * 目标详情「进展」里进行中的那一轮也用它画这一轮在跑的运行（见 goals/RoundItem.tsx），名字后面标「推进」、任务编号或「评估」。
 * 运行输出写成评论时由评论卡片承接，未发出评论的最终输出由任务时间线单独呈现。
 *
 * 步骤只在运行中、展开或打开完整日志时才拉（`/runs/{id}/messages?after=0`），之后读 `["run-messages", runId]` 缓存，
 * 实时的 `run:message` 由 realtime 层并进缓存（见 runMessages.ts）。只画最后 12 行（合并行算一行），「显示更早」每次多 12 行。
 */
import { AlertCircle, Brain, CheckCircle2, ChevronRight, Clock, MessageSquare, ScrollText, Square, Terminal } from 'lucide-react';
import { memo, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { BrandOrbit } from '@/components/branding/BrandOrbit';
import { formatSessionDuration } from '@/lib/sessionDurationFormat';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { Collapse } from '@/components/ui/collapse';

import { TeamTip } from '../../components/TeamTip';
import { ActorAvatar } from '../../avatar/ActorAvatar';
import { TeamMarkdown } from '../mentions';
import { isActiveRun, type TeamRun } from '../types';
import { RunTranscriptDialog, pretty, summarizeTeamResult, useRunActions, useTranscriptItems, type TranscriptItem } from './ExecutionLog';
import { firstLine, groupInlineSteps, inlineGroupLine, inlineStepLine, type InlineStepRow } from './inlineSteps';
import { RunFailureNotice, useFailure } from './RunFailureNotice';
import { useRunMessages } from './runMessages';
import { useRunCardMotion } from './runMotion';
import { runElapsedMs, useNow } from './runTime';
import { CHEVRON_MOTION } from '../../components/motion';

const STEP_PAGE = 12;
/** 排队原因（控制面 wait_reason）→ 说给人听的那句；没有原因就是「等待可用的数字员工」 */
const QUEUED_TEXT: Record<string, string> = { node_busy: 'inline.nodeBusy', employee_busy: 'inline.employeeBusy', goal_paused: 'inline.goalPaused' };

/** 进行中的运行的用时：每秒走，只有它自己重渲染（步骤列表不跟着重画） */
function InlineTimer({ run }: { run: TeamRun }) {
  const { t: tc } = useTranslation();
  const elapsed = runElapsedMs(run, useNow(isActiveRun(run)));
  if (elapsed == null) return null;
  return (
    <span className="shrink-0 tabular-nums text-[var(--text-secondary)]" data-inline-timer>
      {formatSessionDuration(elapsed, tc)}
    </span>
  );
}

/** 会话还没起来（排队 / 准备 / 等工作区）时没有执行记录可看 */
const PRE_RUN = new Set(['queued', 'dispatched', 'waiting_local_directory']);

/** 最新一步的一句话：还没回结果的工具调用优先，其次最后一条有内容的事件 */
function stepSummary(items: TranscriptItem[], t: (key: string) => string): string | null {
  const item = items.findLast((i) => i.kind === 'tool' && i.output == null) ?? items.findLast((i) => i.kind !== 'text' || i.content?.trim());
  if (!item) return null;
  if (item.kind === 'tool') return (item.toolName ?? '').split('__').pop() || t('inline.tool');
  if (item.kind === 'error') return t('inline.error');
  return firstLine(item.content).slice(0, 140) || (item.kind === 'thinking' ? t('inline.thinking') : t('inline.message'));
}

/**
 * 这个任务上该在评论串里画运行块的运行：进行中的（已延后的不算，它还没开始）；
 * 失败的只在时间线里没有对应「运行报错」系统评论、且是该数字员工最近一次运行时才画（要给重试）。
 * 完成后没有发出评论、仍有最终输出的运行也出现在时间线。
 */
export function inlineRunsOf(runs: TeamRun[], sourceRunIds: ReadonlySet<string>, unreadRunId?: string | null): TeamRun[] {
  const newest = new Map<string, string>();
  for (const r of runs) {
    const cur = newest.get(r.employee_id);
    if (!cur || r.created_at > cur) newest.set(r.employee_id, r.created_at);
  }
  return runs
    .filter((r) => {
      if (r.id === unreadRunId) return true;
      if (r.status === 'completed') return Boolean(r.timeline_output) && !sourceRunIds.has(r.id);
      if (r.status === 'failed') return !sourceRunIds.has(r.id) && newest.get(r.employee_id) === r.created_at;
      return r.status !== 'deferred' && isActiveRun(r);
    })
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}

/** `tag` 画在名字后面（目标「进展」里标这次运行是推进、哪个任务的还是评估） */
export const InlineRunBlock = memo(function InlineRunBlock({ run, onChanged, tag, showFinalOutput }: {
  run: TeamRun; onChanged: () => void; tag?: ReactNode; showFinalOutput?: boolean;
}) {
  const { t } = useTranslation('teamRuns');
  const failure = useFailure();
  const actions = useRunActions(onChanged);
  const active = isActiveRun(run);
  const finalOutput = showFinalOutput && run.status === 'completed' ? run.timeline_output : null;
  const [expanded, setExpanded] = useState(false);
  const [logOpen, setLogOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [limit, setLimit] = useState(STEP_PAGE);
  const motionRef = useRunCardMotion(run.id, run.status);
  // 运行中、展开或开着完整日志才拉；进行中的运行之后靠 run:message 推进缓存
  const { messages, load, reload: fetchMessages } = useRunMessages(run.id, run.status === 'running' || expanded || logOpen, run.status === 'running');
  useEffect(() => {
    if (actions.failures) setStopping(false);
  }, [actions.failures]);

  const items = useTranscriptItems(messages, run, t);
  const failed = run.status === 'failed' ? failure(run.failure_reason, run.error) : null;
  // 失败的具体原因、处理建议和「重试 / 换模型分组」在下面的失败卡片里；这一行只说出错了
  const headline = failed
    ? t('inline.error')
    : run.status === 'queued'
      ? t(QUEUED_TEXT[run.wait_reason ?? ''] ?? 'inline.queued')
      : run.status === 'dispatched'
        ? t('inline.starting')
        : run.status === 'waiting_local_directory'
          ? t('inline.waitingDirectory')
          : run.status === 'completed' ? t('status.completed')
            : (stepSummary(items, t as (key: string) => string) ?? t('inline.waitingResponse'));
  const stepLabel = items.length > 0 ? t('inline.steps', { count: items.length }) : '';
  const rows = useMemo(() => groupInlineSteps(items), [items]);
  const shown = rows.slice(-limit);
  const iconButton =
    'flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] disabled:opacity-50';
  return (
    <section
      ref={motionRef}
      aria-label={t('inline.label', { name: run.employee_name })}
      className="mb-2 mt-1 rounded-lg border border-[var(--border-default)] px-3 py-1.5"
      data-inline-run={run.id}
      data-inline-status={run.status}
    >
      <div className="flex min-h-7 min-w-0 items-center gap-2 text-xs">
        <ActorAvatar name={run.employee_name} type="employee" id={run.employee_id} hoverCard size="sm" />
        <span className="max-w-[30%] shrink-0 truncate font-medium">{run.employee_name}</span>
        {tag}
        <span
          role="status"
          data-inline-summary
          data-run-status
          className={cn('flex min-w-0 flex-1 items-center gap-1.5', failed ? 'text-[var(--error-fg)]' : 'text-[var(--text-secondary)]')}
        >
          {failed ? (
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
          ) : run.status === 'completed' ? (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
          ) : run.status === 'running' || run.status === 'dispatched' ? (
            <BrandOrbit active size={16} />
          ) : (
            <Clock className="h-3.5 w-3.5 shrink-0" />
          )}
          <span className="truncate" title={headline}>
            {headline}
          </span>
        </span>
        <InlineTimer run={run} />
        {!PRE_RUN.has(run.status) && (
          <TeamTip text={t('inline.fullLog')}>
            <span className="inline-flex">
              <button type="button" className={iconButton} aria-label={t('inline.fullLog')} aria-haspopup="dialog" onClick={() => setLogOpen(true)}>
                <ScrollText className="h-3.5 w-3.5" />
              </button>
            </span>
          </TeamTip>
        )}
        {active && (
          <TeamTip text={stopping ? t('inline.stopping') : t('stop')}>
            <span className="inline-flex">
              <button
                type="button"
                className={iconButton}
                aria-label={stopping ? t('inline.stopping') : t('stop')}
                disabled={stopping}
                onClick={() => void actions.stop(run).then((ok) => ok && setStopping(true))}
              >
                {stopping ? <Spinner size={14} /> : <Square className="h-3.5 w-3.5" />}
              </button>
            </span>
          </TeamTip>
        )}
      </div>
      {run.status === 'failed' && (
        <RunFailureNotice
          className="mt-1.5"
          reason={run.failure_reason}
          raw={run.error}
          runId={run.id}
          employee={{ id: run.employee_id, name: run.employee_name }}
          retrying={actions.retrying(run)}
          onRetry={(fresh) => actions.retry(run, fresh)}
        />
      )}
      {finalOutput && <div className="mt-1" data-run-output={run.id}><TeamMarkdown content={finalOutput} /></div>}
      <button
        type="button"
        className="mt-0.5 flex items-center gap-1 py-0.5 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <ChevronRight className={cn('h-3 w-3', CHEVRON_MOTION, expanded && 'rotate-90')} />
        {t('inline.viewActivity')}
        {stepLabel && <span className="text-[var(--text-tertiary)]"> · {stepLabel}</span>}
      </button>
      <Collapse open={expanded}>
        <div className="mt-1 min-w-0" data-inline-steps>
          {load === 'loading' && items.length === 0 && <p className="text-xs text-[var(--text-secondary)]">{t('inline.loading')}</p>}
          {load === 'error' && (
            <div role="alert" className="text-xs text-[var(--error-fg)]">
              {t('inline.loadFailed')}
              <button type="button" className="ml-2 underline" onClick={fetchMessages}>
                {t('inline.tryAgain')}
              </button>
            </div>
          )}
          {load === 'done' && items.length === 0 && <p className="text-xs text-[var(--text-secondary)]">{t('inline.empty')}</p>}
          {rows.length > limit && (
            <button type="button" className="py-1 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]" onClick={() => setLimit((n) => n + STEP_PAGE)}>
              {t('inline.showEarlier', { count: rows.length - limit })}
            </button>
          )}
          <div role="list">
            {shown.map((row) => (
              <InlineStepRowView key={row.kind === 'step' ? row.item.seq : `g${row.items[0].seq}`} row={row} live={active} />
            ))}
          </div>
        </div>
      </Collapse>
      {logOpen && <RunTranscriptDialog run={run} onClose={() => setLogOpen(false)} onChanged={onChanged} />}
    </section>
  );
});

const STEP_ICON = { tool: Terminal, text: MessageSquare, thinking: Brain, error: AlertCircle } as const;
const lineButton =
  'flex w-full min-w-0 items-center gap-2 rounded px-1 py-1.5 text-left text-xs hover:bg-[var(--surface-hover)] aria-expanded:bg-[var(--surface-hover)]';
const codeBlock = 'max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md bg-[var(--surface-chip)] p-2 font-mono text-[11px]';

/** 一步的细节：工具是参数和结果，回复是全文，思考 / 报错是原文 */
function StepDetail({ item }: { item: TranscriptItem }) {
  const { t } = useTranslation('teamRuns');
  if (item.kind === 'text') {
    return (
      <div className="[&>div]:text-sm">
        <TeamMarkdown content={item.content ?? ''} />
      </div>
    );
  }
  if (item.kind !== 'tool') {
    return <p className={cn('whitespace-pre-wrap break-words text-xs', item.kind === 'error' ? 'text-[var(--error-fg)]' : 'text-[var(--text-secondary)]')}>{item.content}</p>;
  }
  const input = pretty(item.input);
  return (
    <div className="space-y-1.5 text-xs text-[var(--text-secondary)]">
      {input && input !== '{}' && <pre className={codeBlock}>{input}</pre>}
      {item.output != null && item.team && <p>{summarizeTeamResult(item.output, t)}</p>}
      {item.output != null && <pre className={codeBlock}>{pretty(item.output)}</pre>}
      {item.outputTruncated && <p className="text-[var(--text-tertiary)]">{t('outputTruncated')}</p>}
    </div>
  );
}

/** 一行：图标 + 截断的摘要 + 右侧灰字 + 箭头；点开在下面显示 children */
function StepLine({
  icon: Icon,
  text,
  tag,
  pending,
  error,
  children,
}: {
  icon: typeof Terminal;
  text: string;
  tag?: string;
  pending?: boolean;
  error?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className={lineButton} aria-expanded={open} onClick={() => setOpen(!open)}>
        {pending ? (
          <Spinner size={14} className="text-[var(--text-secondary)]" />
        ) : (
          <Icon className={cn('h-3.5 w-3.5 shrink-0', error ? 'text-[var(--error-fg)]' : 'text-[var(--text-secondary)]')} />
        )}
        <span className={cn('min-w-0 flex-1 truncate', error && 'text-[var(--error-fg)]')} title={text}>
          {text}
        </span>
        {tag && <span className="shrink-0 text-[11px] text-[var(--text-tertiary)]">{tag}</span>}
        <ChevronRight className={cn('h-3 w-3 shrink-0 text-[var(--text-tertiary)]', CHEVRON_MOTION, open && 'rotate-90')} />
      </button>
      <Collapse open={open}>
        <div className="min-w-0 pb-1.5 pl-[22px]">{children}</div>
      </Collapse>
    </>
  );
}

function StepItem({ item, live }: { item: TranscriptItem; live: boolean }) {
  const { t } = useTranslation('teamRuns');
  const line = inlineStepLine(item);
  const fallback = item.kind === 'thinking' ? 'inline.thinking' : item.kind === 'error' ? 'inline.error' : item.kind === 'tool' ? 'inline.tool' : 'inline.message';
  return (
    <div role="listitem" className="min-w-0" data-seq={item.seq} data-type={item.kind}>
      <StepLine
        icon={STEP_ICON[item.kind]}
        text={line.text || t(fallback)}
        tag={line.tag}
        pending={item.kind === 'tool' && live && item.output == null}
        error={item.kind === 'error'}
      >
        <StepDetail item={item} />
      </StepLine>
    </div>
  );
}

function InlineStepRowView({ row, live }: { row: InlineStepRow; live: boolean }) {
  const { t } = useTranslation('teamRuns');
  if (row.kind === 'step') return <StepItem item={row.item} live={live} />;
  return (
    <div role="listitem" className="min-w-0" data-seq={row.items[0].seq} data-type="group">
      <StepLine
        icon={Terminal}
        text={inlineGroupLine(row.items)}
        tag={t('inline.steps', { count: row.items.length })}
        pending={live && row.items.some((i) => i.output == null)}
      >
        <div role="list">
          {row.items.map((item) => (
            <StepItem key={item.seq} item={item} live={live} />
          ))}
        </div>
      </StepLine>
    </div>
  );
}
