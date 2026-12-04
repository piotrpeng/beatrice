/**
 * 改任务的乐观更新（照 Multica useUpdateIssue）：
 * 1. 需要时先弹「确认指派」窗，确认前保留原值；
 * 2. 发请求前同步改所有列表缓存里的这一条（没有确认窗时，拖拽松手的那一帧就是新位置）；
 * 3. 成功：用服务端返回的任务原位落定（位置、状态、负责人可能被工作流改过），不重取；
 * 4. 失败：退回改之前的缓存，并作废重取兜底，错误交给调用方提示。
 */
import type { QueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';

import { teamQueryClient } from '../query/client';
import { applyIssueChange, applyOptimisticIssuePatch, restoreIssueLists, snapshotIssueLists } from '../query/issueUpdaters';
import { issueListKeys } from '../query/queries';
import { useIssueWriter } from './runConfirm';
import type { TeamIssue } from './types';

/** `send` 在真要发请求时调用传入的函数，先显示 `local`。取消确认直接返回 null。 */
export async function runIssueUpdate(
  qc: QueryClient,
  spaceId: string,
  issue: TeamIssue,
  local: Partial<TeamIssue>,
  send: (optimistic: () => void) => Promise<TeamIssue | null>,
): Promise<TeamIssue | null> {
  const invalidate = () => qc.invalidateQueries({ queryKey: issueListKeys.all(spaceId) });
  let rollback: (() => void) | undefined;
  let cancelledFetch = false;
  try {
    const saved = await send(() => {
      const snapshot = snapshotIssueLists(qc, spaceId);
      cancelledFetch = applyOptimisticIssuePatch(qc, spaceId, { ...local, id: issue.id });
      rollback = () => {
        restoreIssueLists(qc, snapshot);
        void invalidate();
      };
    });
    if (!saved) {
      rollback?.();
      return null;
    }
    // 服务端返回的是完整任务；它的 revision 比乐观改动前的新，总是生效。同一个 revision 的实时事件随后到达会被丢掉
    const stale = applyIssueChange(qc, spaceId, saved, { revision: saved.revision });
    if (cancelledFetch) void invalidate();
    else for (const queryKey of stale) void qc.invalidateQueries({ queryKey });
    return saved;
  } catch (e) {
    rollback?.();
    throw e;
  }
}

/** 返回改任务的函数，见 `runIssueUpdate`；`handoff` 同 `useIssueWriter` */
export function useUpdateIssue(spaceId: string) {
  const write = useIssueWriter();
  return useCallback(
    (issue: TeamIssue, patch: Record<string, unknown>, local: Partial<TeamIssue>, handoff?: { stopPreviousRuns: boolean }) =>
      runIssueUpdate(teamQueryClient, spaceId, issue, local, (optimistic) => write(issue, patch, handoff, optimistic)),
    // write 每次渲染都是新函数；调用方（IssuesView 的 useStable）总是拿最新的
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [spaceId, write],
  );
}
