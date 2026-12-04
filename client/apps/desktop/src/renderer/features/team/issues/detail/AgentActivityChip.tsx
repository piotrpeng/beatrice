/**
 * 任务头部「N 个数字员工工作中」（照 Multica issue-agent-header-chip）：和卡片上的「工作中」同一种浅橙底胶囊，头像叠在一起 + 一句话，排队的人头像半透明；
 * 一个人写「<名字> 在工作」，多个人写「N 个数字员工工作中」，只有排队没有人在跑时写「排队中」。悬停看每个人的状态和已经干了多久，
 * 点悬停卡里的某个人跳到时间线里他这次运行的块，点胶囊本身跳到第一个人的（照 Multica #9451 jumpToRun）；时间线里找不到块时滚到右栏执行日志。
 * 没有进行中的运行时不出。
 *
 *   <AgentActivityChip issueId={issue.id} runs={detail.runs} />
 */
import { useTranslation } from 'react-i18next';

import { AvatarStack } from '@/components/avatar/AvatarStack';
import { formatSessionDuration } from '@/lib/sessionDurationFormat';
import { cn } from '@/lib/utils';

import { STATE } from '../../stateColors';
import { HoverCard } from '../../components/HoverCard';
import { ShimmerText } from '../../components/motion';
import { ActorAvatar, ActorFace } from '../../avatar/ActorAvatar';
import { useIssueCatalog } from '../catalog';
import { executionActors } from '../executionActors';
import { isActiveRun, type TeamRun } from '../types';
import { EXECUTION_LOG_ID, runElapsedMs, useNow } from './runTime';
import { jumpToRun } from './timelineNav';

export interface ActiveEmployee {
  id: string;
  name: string;
  /** 这个人此刻在干活（有 running 的运行）；否则只是排队 */
  working: boolean;
  /** 起点最早的那次进行中运行，悬停卡片的计时用它 */
  run: TeamRun;
}

/** 进行中（不含「已延后」，它还没轮到）的运行按数字员工合并，在干活的排前面 */
export function activeEmployees(runs: readonly TeamRun[]): ActiveEmployee[] {
  const byId = new Map<string, ActiveEmployee>();
  for (const run of runs) {
    if (!isActiveRun(run) || run.status === 'deferred') continue;
    const working = run.status === 'running';
    const cur = byId.get(run.employee_id);
    if (!cur) byId.set(run.employee_id, { id: run.employee_id, name: run.employee_name, working, run });
    else if (working && !cur.working) byId.set(run.employee_id, { ...cur, working, run });
  }
  return [...byId.values()].sort((a, b) => Number(b.working) - Number(a.working));
}

/** 跳到这次运行的块，时间线里没有就滚到右栏执行日志 */
function openRun(issueId: string, run: TeamRun) {
  if (!jumpToRun(issueId, run.id)) document.getElementById(EXECUTION_LOG_ID)?.scrollIntoView({ block: 'nearest' });
}

function ActivityRows({ issueId, people, now }: { issueId: string; people: ActiveEmployee[]; now: number }) {
  const { t } = useTranslation('teamIssues');
  const { t: tc } = useTranslation();
  return (
    <ul className="flex flex-col gap-1.5">
      {people.map((p) => {
        const took = runElapsedMs(p.run, now);
        return (
          <li key={p.id}>
            <button type="button" data-activity-row={p.id} aria-label={t('agentActivity.jump', { name: p.name })}
              className="-mx-1 flex w-[calc(100%+0.5rem)] items-center gap-2 rounded-md px-1 py-0.5 text-left hover:bg-[var(--surface-hover)]"
              onClick={() => openRun(issueId, p.run)}>
            <ActorAvatar name={p.name} type="employee" id={p.id} />
            <span className="min-w-0 flex-1 truncate font-medium">{p.name}</span>
            <span className={cn('shrink-0', p.working ? STATE.orange.text : 'text-[var(--text-secondary)]')}>
              {t(p.working ? 'agentActivity.running' : 'agentActivity.queued')}
            </span>
            {took != null && <span className="w-14 shrink-0 text-right tabular-nums text-[var(--text-tertiary)]">{formatSessionDuration(took, tc)}</span>}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

export function AgentActivityChip({ issueId, runs }: { issueId: string; runs: readonly TeamRun[] }) {
  const { t } = useTranslation('teamIssues');
  const people = activeEmployees(runs);
  const catalog = useIssueCatalog();
  const actors = executionActors(runs.filter((run) => isActiveRun(run) && run.status !== 'deferred'), catalog);
  const now = useNow(people.length > 0);
  if (people.length === 0) return null;
  const working = people.some((p) => p.working);
  const label =
    people.length === 1
      ? t(working ? 'agentActivity.workingOne' : 'agentActivity.queuedOne', { name: people[0].name })
      : t(working ? 'agentActivity.workingMany' : 'agentActivity.queuedMany', { count: people.length });
  const header = t(working ? 'agentActivity.workingMany' : 'agentActivity.queuedMany', { count: people.length });
  return (
    <HoverCard
      label={label}
      card={
        <div className="space-y-2">
          <p className="font-medium">{header}</p>
          <ActivityRows issueId={issueId} people={people} now={now} />
        </div>
      }
    >
      <button
        type="button"
        data-testid="agent-activity-chip"
        data-working={working || undefined}
        aria-label={`${label} · ${t('agentActivity.open')}`}
        className={cn(
          'inline-flex h-7 min-w-0 max-w-72 items-center gap-1.5 rounded-full pl-1 pr-2.5 text-xs font-medium',
          working
            ? cn(STATE.orange.tint, 'hover:bg-[color-mix(in_srgb,var(--warning-accent)_22%,transparent)]')
            : cn(STATE.gray.tint, 'hover:bg-[var(--surface-hover)]'),
        )}
        onClick={() => openRun(issueId, people[0]!.run)}
      >
        <AvatarStack size="xs">
          {actors.slice(0, 3).map((actor) => (
            <ActorFace key={`${actor.type}:${actor.id}`} name={actor.name} type={actor.type}
              id={actor.id} className={actor.working ? undefined : 'opacity-50'} />
          ))}
        </AvatarStack>
        <ShimmerText active={working} className="min-w-0 truncate">{label}</ShimmerText>
      </button>
    </HoverCard>
  );
}
