/**
 * 「进展」里的一轮（目标闭环的一轮：负责人推进 → 等目标下其它运行跑完 → 评估）。
 * 标题行照任务页时间线的「N 条动态」：左边箭头（进行中的轮是转圈、一直展开），「第几轮」+ 这一轮做了什么
 * （派了几个任务、交了审计、评估结论、用了多少 token），右边时间。不标有没有进展：那只是平台换路阶梯用的（ADR-0046）。
 * 展开后这一轮的运行按负责人、任务、评估排，每行是 状态图标 → 头像 → 名字 → 做了什么（任务用评论里的任务引用），
 * 行尾是执行记录图标（和任务页同一个）；在跑的是任务页同款实时运行卡（InlineRunBlock）。评估那一行下面直接写一句结论；
 * 负责人交了完成审计时，那一行整行可点、箭头在行尾，审计接在下面。
 */
import { AlertCircle, CheckCircle2, ChevronRight, ListChecks, ScrollText, XCircle } from 'lucide-react';
import { lazy, Suspense, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { Collapse } from '@/components/ui/collapse';

import { ActorAvatar } from '../avatar/ActorAvatar';
import { MentionChip } from '../comments/MentionChip';
import { TeamTip } from '../components/TeamTip';
import { TimeLabel } from '../components/TimeLabel';
import { InlineRunBlock } from '../issues/detail/InlineRunBlock';
import { isActiveRun, type TeamRun } from '../issues/types';
import { fmtTokens } from '../usage/model';
import { RowChevron } from './GoalSections';
import type { GoalIssue, GoalIteration } from './model';
import { CHEVRON_MOTION } from '../components/motion';

const RunTranscriptDialog = lazy(() => import('../issues/detail/ExecutionLog').then((m) => ({ default: m.RunTranscriptDialog })));

export type RoundRunRole = 'leader' | 'task' | 'evaluation';

const inRound = (it: GoalIteration, iso: string) => {
  const at = Date.parse(iso);
  return at >= Date.parse(it.started_at) && (!it.finished_at || at <= Date.parse(it.finished_at));
};

/**
 * 这一轮的运行：负责人的是 `run_id`，评估的是 `evaluation_run_id`；任务的是目标下任务上、这一轮开始到结束之间建的运行
 * （一轮要等目标下其它运行跑完才结算，任务运行不会跨轮），按建的先后排。
 */
export function roundRuns(it: GoalIteration, runs: TeamRun[]): { run: TeamRun; role: RoundRunRole }[] {
  const byId = (id: string | null) => (id ? runs.find((r) => r.id === id) : undefined);
  const leader = byId(it.run_id);
  const evaluation = byId(it.evaluation_run_id);
  const tasks = runs
    .filter((r) => r.issue_id && r !== leader && r !== evaluation && inRound(it, r.created_at))
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
  return [
    ...(leader ? [{ run: leader, role: 'leader' as const }] : []),
    ...tasks.map((run) => ({ run, role: 'task' as const })),
    ...(evaluation ? [{ run: evaluation, role: 'evaluation' as const }] : []),
  ];
}

const LIVE_PHASES = new Set(['running', 'work', 'evaluating']);

/** 和任务页执行记录入口同一个按钮：ScrollText 图标，悬停写「执行记录」 */
function TranscriptButton({ onClick }: { onClick: () => void }) {
  const { t } = useTranslation('teamRuns');
  return (
    <TeamTip text={t('transcript')}>
      <button
        type="button"
        aria-label={t('transcript')}
        onClick={(e) => {
          e.stopPropagation();
          onClick();
        }}
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
      >
        <ScrollText className="h-3.5 w-3.5" />
      </button>
    </TeamTip>
  );
}

/** 跑完的运行一行；`below` 在名字下面对齐；`onToggle` 时整行可点、箭头在执行记录图标左边 */
function RunLine({ run, role, what, onTranscript, below, open, onToggle }: {
  run: TeamRun;
  role: RoundRunRole;
  what: ReactNode;
  onTranscript: (run: TeamRun) => void;
  below?: ReactNode;
  open?: boolean;
  onToggle?: () => void;
}) {
  const Icon = run.status === 'failed' ? AlertCircle : run.status === 'cancelled' ? XCircle : role === 'evaluation' ? ListChecks : CheckCircle2;
  return (
    <div
      className={cn('-mx-1.5 rounded-md px-1.5 py-1', onToggle && 'cursor-pointer hover:bg-[var(--surface-hover)]')}
      data-round-run={role}
      data-run-status={run.status}
      role={onToggle ? 'button' : undefined}
      aria-expanded={onToggle ? !!open : undefined}
      tabIndex={onToggle ? 0 : undefined}
      onClick={onToggle}
      onKeyDown={onToggle ? (e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), onToggle()) : undefined}
    >
      <div className="flex min-w-0 items-center gap-2 text-13">
        <Icon className={cn('h-4 w-4 shrink-0', run.status === 'failed' ? 'text-[var(--error-fg)]' : 'text-[var(--text-tertiary)]')} aria-hidden />
        <ActorAvatar name={run.employee_name} type="employee" id={run.employee_id} hoverCard />
        <span className="max-w-[30%] shrink-0 truncate font-medium text-[var(--text-primary)]">{run.employee_name}</span>
        <span className="min-w-0 flex-1 truncate text-[var(--text-secondary)]">{what}</span>
        {onToggle && <RowChevron open={!!open} />}
        <TranscriptButton onClick={() => onTranscript(run)} />
      </div>
      {below && <div className="pl-12">{below}</div>}
    </div>
  );
}

export function RoundItem({ iteration: it, runs, issues, live, onChanged }: {
  iteration: GoalIteration;
  runs: TeamRun[];
  issues: GoalIssue[];
  /** 目标还在推进（取消 / 达成后没收尾的轮也按跑完画） */
  live: boolean;
  onChanged: () => void;
}) {
  const { t } = useTranslation('teamGoals');
  const [open, setOpen] = useState(false);
  const [auditOpen, setAuditOpen] = useState(false);
  const [transcript, setTranscript] = useState<TeamRun | null>(null);
  const inProgress = live && LIVE_PHASES.has(it.phase);

  const verdictText = it.verdict ? t(`evaluation.verdict.${it.verdict.verdict}`) + (it.total ? ` ${it.passed ?? 0} / ${it.total}` : '') : '';
  const started = issues.filter((i) => inRound(it, i.created_at)).length;
  const did = [t(`iteration.role.${it.role}`)];
  if (started) did.push(t('round.started', { count: started }));
  if (it.submission) did.push(t('iteration.submitted'));
  if (inProgress) did.push(t(it.phase === 'evaluating' ? 'round.evaluating' : 'round.running'));
  else if (verdictText) did.push(t('round.evaluated', { verdict: verdictText }));
  if (it.phase === 'abandoned') did.push(t('iteration.abandoned'));
  if (it.next?.action === 'wait') did.push(t('round.waited'));
  if (it.tokens > 0) did.push(t('round.tokens', { tokens: fmtTokens(it.tokens) }));

  const entries = roundRuns(it, runs);
  const audit = it.submission.trim();
  const verdictSummary = inProgress ? '' : (it.verdict?.summary?.trim() ?? '');
  const hasLeader = entries.some((e) => e.role === 'leader');
  const hasEvaluation = entries.some((e) => e.role === 'evaluation');
  const expandable = entries.length > 0 || !!audit || !!verdictSummary;
  const expanded = inProgress || open;

  const issueOf = (run: TeamRun) => issues.find((i) => i.id === run.issue_id);
  const auditBody = auditOpen && (
    <div className="pt-1 text-sm">
      <MarkdownRenderer content={audit} workingDir="" />
    </div>
  );
  const verdictBody = verdictSummary && <p className="mt-0.5 whitespace-pre-wrap break-words text-13 leading-[1.6] text-[var(--text-secondary)]">{verdictSummary}</p>;
  const roleText = (role: RoundRunRole) => t(role === 'evaluation' ? 'round.evaluation' : `iteration.role.${it.role}`);
  const issueRef = (run: TeamRun) => {
    const issue = issueOf(run);
    return issue ? <MentionChip kind="issue" id={issue.id} label={`${issue.identifier} ${issue.title}`} /> : null;
  };

  const header = (
    <>
      {inProgress ? (
        <Spinner size={14} className="text-[var(--text-primary)]" aria-hidden />
      ) : (
        <ChevronRight
          className={cn('h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]', CHEVRON_MOTION, expanded && 'rotate-90', !expandable && 'invisible')}
          aria-hidden
        />
      )}
      <span className="shrink-0 font-medium text-[var(--text-primary)]">{t('iteration.seq', { n: it.seq })}</span>
      <span className="min-w-0 flex-1 truncate text-[var(--text-secondary)]">{did.join(' · ')}</span>
    </>
  );

  return (
    <li data-update-kind="iteration" data-round-live={inProgress || undefined}>
      <div className="flex items-center gap-2 py-1 text-13">
        {!inProgress && expandable ? (
          <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="flex min-w-0 flex-1 items-center gap-2 text-left">
            {header}
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-2">{header}</div>
        )}
        <TimeLabel iso={it.started_at} />
      </div>
      <Collapse open={expanded && expandable}>
        <div className="mb-1.5 ml-1.5 border-l border-[var(--border-default)] pl-4" data-round-runs>
          {entries.map(({ run, role }) =>
            isActiveRun(run) ? (
              <InlineRunBlock
                key={run.id}
                run={run}
                onChanged={onChanged}
                tag={<span className="min-w-0 truncate text-[var(--text-secondary)]">{role === 'task' ? issueRef(run) : roleText(role)}</span>}
              />
            ) : role === 'leader' && audit ? (
              <RunLine
                key={run.id}
                run={run}
                role={role}
                what={`${roleText(role)} · ${t('round.auditDone')}`}
                onTranscript={setTranscript}
                open={auditOpen}
                onToggle={() => setAuditOpen((v) => !v)}
                below={auditBody}
              />
            ) : (
              <RunLine
                key={run.id}
                run={run}
                role={role}
                what={
                  role === 'task' ? issueRef(run) : [roleText(role), role === 'evaluation' ? verdictText : '', run.status === 'failed' ? t('round.failed') : '']
                    .filter(Boolean)
                    .join(' · ')
                }
                onTranscript={setTranscript}
                below={role === 'evaluation' ? verdictBody : undefined}
              />
            ),
          )}
          {/* 运行记录取不到（被清理）时，审计和结论照样能看 */}
          {!hasLeader && audit && (
            <div className="py-1 text-sm">
              <MarkdownRenderer content={audit} workingDir="" />
            </div>
          )}
          {!hasEvaluation && verdictBody}
        </div>
      </Collapse>
      {transcript && (
        <Suspense fallback={null}>
          <RunTranscriptDialog run={transcript} onClose={() => setTranscript(null)} onChanged={onChanged} />
        </Suspense>
      )}
    </li>
  );
}
