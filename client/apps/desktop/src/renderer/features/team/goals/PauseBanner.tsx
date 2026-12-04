/**
 * 目标被暂停时的横幅：原因和现场；员工提问 / 交人拍板时只有一个回复框（回复后目标接着跑），其余原因是「继续」（管理者）。
 * 目标详情页顶部和收件箱的行内操作共用。
 */
import { ChevronDown, PauseCircle } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

import { fmtTokens } from '../usage/model';
import { goalApi } from './goalApi';
import { ReplyBox, ResumeControl, useGoalRunner } from './GoalActionBits';
import type { PauseDetail, TeamGoal } from './model';

/** 决策包：要拍板的可选做法和建议露在外面，现状、试过的、能交付的部分点开看 */
function EscalatedDetail({ d }: { d: PauseDetail }) {
  const { t } = useTranslation('teamGoals');
  const [open, setOpen] = useState(false);
  const line = (label: string, text?: string) =>
    text && (
      <p className="whitespace-pre-wrap break-words">
        <span className="text-[var(--text-secondary)]">{label}：</span>
        {text}
      </p>
    );
  const background = !!(d.summary || d.tried || d.partial);
  return (
    <div className="mt-1 space-y-1.5 text-13">
      {(d.options ?? []).length > 0 && (
        <div>
          <span className="text-[var(--text-secondary)]">{t('pause.options')}：</span>
          <ul className="mt-0.5 list-disc pl-5">
            {(d.options ?? []).map((o) => (
              <li key={o}>{o}</li>
            ))}
          </ul>
        </div>
      )}
      {line(t('pause.recommendation'), d.recommendation)}
      {background && (
        // 照任务页评论的「展开全文」：文字 + 右边向下箭头
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="inline-flex items-center gap-0.5 self-start rounded-md px-1.5 py-0.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
        >
          {t('pause.background')}
          <ChevronDown className={cn('h-3.5 w-3.5 transition-transform', open && 'rotate-180')} aria-hidden />
        </button>
      )}
      {open && (
        <div className="space-y-1.5">
          {line(t('pause.summary'), d.summary)}
          {line(t('pause.tried'), d.tried)}
          {line(t('pause.partial'), d.partial)}
        </div>
      )}
    </div>
  );
}

/** 暂停原因下面的具体数字 / 停止条件 / 问题 / 决策包 / 评估结论 */
export function PauseDetailView({ goal }: { goal: Pick<TeamGoal, 'pause_reason' | 'pause_detail'> }) {
  const { t } = useTranslation('teamGoals');
  const d = goal.pause_detail ?? {};
  switch (goal.pause_reason) {
    case 'budget':
      return <p className="mt-1 text-13">{t('pause.budgetDetail', { used: fmtTokens(d.used ?? 0), limit: fmtTokens(d.budget ?? 0) })}</p>;
    case 'deadline':
      return <p className="mt-1 text-13">{t('pause.deadlineDetail', { date: d.due_date ?? '' })}</p>;
    case 'stop_condition':
      return (
        <div className="mt-1 space-y-1 text-13">
          {d.condition && (
            <p className="whitespace-pre-wrap break-words">
              <span className="text-[var(--text-secondary)]">{t('pause.condition')}：</span>
              {d.condition}
            </p>
          )}
          {d.detail && <p className="whitespace-pre-wrap break-words">{d.detail}</p>}
        </div>
      );
    case 'evaluation_capped':
      return <p className="mt-1 whitespace-pre-wrap break-words text-13">{t('pause.cappedDetail', { summary: d.summary ?? '' })}</p>;
    case 'done_when_missing':
    case 'installed':
      return <p className="mt-1 text-13">{t(`pause.${goal.pause_reason === 'installed' ? 'installedDetail' : 'doneWhenMissingDetail'}`)}</p>;
    case 'question':
      return <p className="mt-1 whitespace-pre-wrap break-words text-13">{d.question ?? ''}</p>;
    case 'escalated':
      return <EscalatedDetail d={d} />;
    case 'runs_failed':
      return (
        <p className="mt-1 whitespace-pre-wrap break-words text-13">
          {t('pause.runsFailedDetail', { count: d.count ?? 0, reason: d.failure_reason ?? '' })}
          {d.error ? `\n${d.error}` : ''}
        </p>
      );
    default:
      return null;
  }
}

export function PauseBanner({ goal, spaceId, canResume }: { goal: TeamGoal; spaceId: string; canResume: boolean }) {
  const { t } = useTranslation('teamGoals');
  const { busy, error, run } = useGoalRunner(spaceId);
  if (!goal.paused || !goal.pause_reason) return null;
  const replying = goal.pause_reason === 'question' || goal.pause_reason === 'escalated';
  // 额度用完：调高 / 清空额度后服务端自动接着跑，「继续」在额度还超着时一定失败，不给。
  // 过了截止日：截止日还是暂停时那天就一定失败，改过截止日才给「继续」
  const resumable =
    goal.pause_reason !== 'budget' &&
    !(goal.pause_reason === 'deadline' && goal.due_date === (goal.pause_detail?.due_date ?? goal.due_date));
  return (
    <div role="alert" className="mt-4 rounded-xl border border-[var(--warning-fg)]/30 bg-[var(--warning-bg-soft)] px-4 py-3" data-testid="goal-paused-banner">
      <div className="flex items-center gap-2 text-sm font-medium text-[var(--warning-fg)]">
        <PauseCircle size={15} aria-hidden />
        {t(`pause.reason.${goal.pause_reason}`)}
      </div>
      <PauseDetailView goal={goal} />
      {replying ? (
        <ReplyBox placeholder={t('pause.replyPlaceholder')} submitLabel={t('pause.reply')} busy={busy} onSubmit={(text) => run(() => goalApi.comment(goal.id, text))} />
      ) : (
        canResume && resumable && (
          <div className="mt-2.5">
            <ResumeControl goalId={goal.id} busy={busy} run={run} />
          </div>
        )
      )}
      {error && <p className="mt-1.5 text-xs text-[var(--error-fg)]">{error}</p>}
    </div>
  );
}
