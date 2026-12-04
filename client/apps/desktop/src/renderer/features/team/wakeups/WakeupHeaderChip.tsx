/**
 * 任务标题旁「在等什么」的 chip（照 Multica issues/components/issue-wakeup-header-chip.tsx）：
 * 先挑等事件 / 条件的启用规则，否则挑最早到点的定时规则，再退到子任务完成的系统规则；都没有时显示被平台暂停的规则。
 * 悬停看全部启用规则，点击跳到侧栏唤醒区。
 *
 *   <WakeupHeaderChip issueId={issue.id} onOpen={() => scrollToWakeups()} />
 */
import { Bell, TriangleAlert } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';

import { cn } from '@/lib/utils';

import { TeamTip } from '../components/TeamTip';
import { useTeamSpaceId } from '../nav';
import { childDoneOptions, issueWakeupsOptions } from '../query/pageQueries';
import { teamQueryClient } from '../query/client';
import { useConditionNames } from './useConditionNames';
import { describeTrigger, wakeupHeadline, type SystemChildDone, type Wakeup } from './model';

/** 系统规则此刻会不会唤醒人：开着、有数字员工 / 小队负责人、还有没结束的子任务（Multica 的 enabled && !blocked && target）。 */
function liveSystemRule(system: SystemChildDone | null | undefined): SystemChildDone | null {
  if (!system || system.issue_closed || !system.enabled || !system.space_enabled) return null;
  if (system.blocked || !system.target || system.observed.total <= system.observed.closed) return null;
  return system;
}

/** 等的是最早没结束的那一阶段；子任务都没分阶段时等全部（Multica staged / stage）。 */
function systemWhat(t: TFunction, system: SystemChildDone, key: 'wait' | 'system'): string {
  const stage = system.observed.stages?.find((s) => s.closed < s.total)?.stage;
  if (key === 'wait') return stage ? t('wait.children_stage', { stage }) : t('wait.children_all');
  return stage ? t('system.title_stage', { stage }) : t('system.title_all');
}

/** Multica primaryWakeup：事件 / 条件优先，再按下次触发时间，再到系统规则；全无时退到被暂停的。 */
export function primaryWakeup(rules: readonly Wakeup[], system: SystemChildDone | null = null) {
  const enabled = rules.filter((w) => w.enabled);
  const scheduled = enabled
    .filter((w) => w.kind !== 'event')
    .sort((a, b) => Date.parse(a.next_fire_at ?? '') - Date.parse(b.next_fire_at ?? ''));
  const live = liveSystemRule(system);
  const count = enabled.length + (live ? 1 : 0);
  const rule = enabled.find((w) => w.kind === 'event') ?? scheduled[0] ?? null;
  if (rule || live) return { paused: false, rule, system: live, enabled, count };
  const paused = rules.find((w) => !w.enabled && w.paused_reason);
  return paused ? { paused: true, rule: paused, system: null, enabled, count: 1 } : null;
}

export function WakeupHeaderChip({ issueId, onOpen }: { issueId: string; onOpen: () => void }) {
  const { t } = useTranslation('teamWakeups');
  const names = useConditionNames();
  const spaceId = useTeamSpaceId();
  const rules = useQuery(issueWakeupsOptions(spaceId, issueId), teamQueryClient).data ?? [];
  const system = useQuery(childDoneOptions(spaceId, issueId), teamQueryClient).data ?? null;

  const primary = primaryWakeup(rules, system);
  if (!primary) return null;
  const label = primary.paused
    ? t('wait.paused')
    : primary.rule
      ? wakeupHeadline(t, primary.rule, names)
      : t('wait.header', { agent: primary.system?.target?.name ?? '', what: systemWhat(t, primary.system!, 'wait') });
  const extra = primary.paused ? 0 : primary.count - 1;
  const details = primary.paused ? (
    t(`paused.${primary.rule!.paused_reason}`, { count: primary.rule!.max_fires ?? primary.rule!.fire_count })
  ) : (
    <div className="space-y-1 text-left">
      <p className="font-medium">{t('wait.upcoming', { count: primary.count })}</p>
      {primary.system && (
        <p>
          {systemWhat(t, primary.system, 'system')} · {t('wake_agent', { agent: primary.system.target?.name ?? '' })}
        </p>
      )}
      {primary.enabled.map((w) => (
        <p key={w.id}>
          {describeTrigger(t, w, names)} · {t('wake_agent', { agent: w.employee_name })}
        </p>
      ))}
    </div>
  );
  const Icon = primary.paused ? TriangleAlert : Bell;
  return (
    <TeamTip text={details} side="bottom" contentClassName="max-w-80">
      <button
        type="button"
        onClick={onOpen}
        aria-label={`${label}${extra > 0 ? ` +${extra}` : ''} · ${t('wait.open')}`}
        data-testid="wakeup-header-chip"
        className={cn(
          'inline-flex h-7 min-w-0 max-w-72 items-center gap-1.5 rounded-full border border-[var(--border-default)] px-2.5 text-xs hover:bg-[var(--surface-hover)]',
          primary.paused ? 'text-[var(--warning-fg)]' : 'text-[var(--text-primary)]',
        )}
      >
        <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden />
        <span className="min-w-0 truncate">{label}</span>
        {extra > 0 && <span className="shrink-0 tabular-nums text-[var(--text-tertiary)]">+{extra}</span>}
      </button>
    </TeamTip>
  );
}
