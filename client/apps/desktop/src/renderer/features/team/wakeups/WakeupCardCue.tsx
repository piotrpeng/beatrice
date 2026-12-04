/**
 * 看板卡片 / 列表行上的唤醒小标（照 Multica issue-agent-activity-indicator 的唤醒部分）：
 * 铃铛 + 第一条在等什么 + 「+N」，等的是你本人时是青色的「等你回复」；悬停列出最多 3 条（触发 · 唤醒谁）；平台暂停了的规则显示警示。
 *
 *   <WakeupCardCue issue={issue} />
 *
 * 一个团队空间共用一份数据：`wakeup-summaries` 与 `wakeups/paused`，收到 `wakeup:*` 再取（realtime 规则）。
 */
import { Bell, TriangleAlert } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';


import { TeamTip } from '../components/TeamTip';
import { STATE } from '../stateColors';
import { useTeamMe } from '../useTeamMe';
import { cn } from '@/lib/utils';
import { wakeupCuesOptions, type WakeupCues } from '../query/pageQueries';
import { teamQueryClient } from '../query/client';
import { useConditionNames } from './useConditionNames';
import { awaitsReplyFrom, describeTrigger, waitingText, type Wakeup } from './model';

export interface WakeupSummary {
  active_count: number;
  event_count: number;
  previews: Wakeup[];
}
const EMPTY: WakeupCues = { summaries: {}, paused: new Set() };

/** 一个团队空间共用一份数据（同一个 query）；收到 `wakeup:*` 由 realtime 规则失效 */
export function useWakeupCues(spaceId: string): WakeupCues {
  return useQuery(wakeupCuesOptions(spaceId), teamQueryClient).data ?? EMPTY;
}

export function WakeupCardCue({ issue }: { issue: { id: string; space_id: string } }) {
  const { t } = useTranslation('teamWakeups');
  const names = useConditionNames();
  const { summaries, paused } = useWakeupCues(issue.space_id);
  const me = useTeamMe();
  const summary = summaries[issue.id];
  const first = summary?.previews[0];
  if (!first) {
    if (!paused.has(issue.id)) return null;
    return (
      <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-[var(--warning-fg)]" data-testid="wakeup-cue">
        <TriangleAlert className="h-3 w-3" aria-hidden />
        {t('wait.paused')}
      </span>
    );
  }
  // 等的是你本人：青色「等你回复」（状态六色表的「轮到你了」）
  const mine = awaitsReplyFrom(first, me?.id);
  const details = (
    <div className="space-y-1 text-left">
      <p className="font-medium">{t('wait.upcoming', { count: summary.active_count })}</p>
      {summary.previews.map((w) => (
        <p key={w.id}>
          {describeTrigger(t, w, names)} · {t('wake_agent', { agent: w.employee_name })}
        </p>
      ))}
    </div>
  );
  return (
    <TeamTip text={details} contentClassName="max-w-80">
      <span
        className={cn('inline-flex min-w-0 shrink items-center gap-1 text-[11px]', mine ? cn(STATE.teal.text, 'font-medium') : STATE.gray.text)}
        data-testid="wakeup-cue"
        data-awaiting-me={mine || undefined}
      >
        <Bell className="h-3 w-3 shrink-0" aria-hidden />
        <span className="max-w-36 truncate">{mine ? t('wait.reply_you') : waitingText(t, first, names)}</span>
        {summary.active_count > 1 && <span className="shrink-0 tabular-nums">+{summary.active_count - 1}</span>}
      </span>
    </TeamTip>
  );
}
