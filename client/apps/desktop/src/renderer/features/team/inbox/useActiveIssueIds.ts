import { useQuery } from '@tanstack/react-query';

import type { ActiveRun } from '../query/queries';
import { teamQueryClient } from '../query/client';
import { activeRunsOptions } from '../query/queries';

/** 任务上数字员工的状态：有在运行的是 `running`，只有排队 / 已派发还没跑的是 `queued` */
export type IssueActivity = 'running' | 'queued';

const NONE: ReadonlyMap<string, IssueActivity> = new Map();

/** 在跑 + 排队的运行 → 任务 id → 状态（同一任务有在跑的就算 running） */
function activityByIssue(runs: ActiveRun[]): ReadonlyMap<string, IssueActivity> {
  const next = new Map<string, IssueActivity>();
  for (const r of runs) {
    if (r.issue_id && next.get(r.issue_id) !== 'running') next.set(r.issue_id, r.status === 'running' ? 'running' : 'queued');
  }
  return next;
}

/**
 * 有数字员工在跑（运行中或排队中）的任务 id → 状态（照 Multica useIssueSurfaceActivity）。`enabled`（收件箱主视图；已归档里不用）时取，菜单项上的数量也靠它。
 * 和任务页的「工作中」共用同一份运行缓存（`runKeys.active`）；`run:*`（运行消息 `run:message` 不改状态）/ `reset` 由实时同步失效。
 */
export function useActiveIssueIds(spaceId: string, enabled: boolean): ReadonlyMap<string, IssueActivity> {
  return (
    useQuery({ ...activeRunsOptions(spaceId), enabled: enabled && !!spaceId, select: activityByIssue }, teamQueryClient).data ?? NONE
  );
}
