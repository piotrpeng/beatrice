/**
 * 改任务的乐观更新：发请求前同步改、成功用返回值落定且不重取、失败退回。
 */
import type { QueryClient } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createTeamQueryClient } from '../../query/client';
import { type IssueListData, listCriteria } from '../../query/issueUpdaters';
import { issueListKeys } from '../../query/queries';
import type { TeamIssue } from '../types';
import { runIssueUpdate } from '../useUpdateIssue';

const mk = (id: string, over: Partial<TeamIssue> = {}): TeamIssue =>
  ({ id, status: 'todo', position: 1, revision: 1, assignee_type: null, assignee_id: null, parent_id: null, properties: {}, labels: [], ...over }) as unknown as TeamIssue;
const key = issueListKeys.list('S', 'a');
let qc: QueryClient;
const read = () => qc.getQueryData<IssueListData>(key)!.issues[0];

beforeEach(() => {
  qc = createTeamQueryClient();
  qc.setQueryData<IssueListData>(key, {
    issues: [mk('a')], total: 1, groupBy: 'status', totals: { todo: 1 }, loaded: { todo: 1 }, hiddenTotal: 0, hiddenStatuses: [], hide: [], depths: {},
    fetchVersion: Symbol(),
    ...listCriteria({}, undefined),
  });
});

describe('runIssueUpdate', () => {
  it('发请求之前缓存已经是新值（同一帧）；成功后用返回的任务落定，不重取', async () => {
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    let release!: (v: TeamIssue) => void;
    const pending = runIssueUpdate(qc, 'S', mk('a'), { status: 'done' }, (optimistic) => new Promise((r) => { optimistic(); release = r; }));
    expect(read().status).toBe('done');
    release(mk('a', { status: 'done', position: 0.5, revision: 2 }));
    await pending;
    expect(read()).toMatchObject({ status: 'done', position: 0.5, revision: 2 });
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('失败：退回改之前并作废重取，错误照常抛出', async () => {
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    await expect(runIssueUpdate(qc, 'S', mk('a'), { status: 'done' }, async (optimistic) => { optimistic(); throw new Error('boom'); })).rejects.toThrow('boom');
    expect(read().status).toBe('todo');
    expect(qc.getQueryData<IssueListData>(key)!.totals).toEqual({ todo: 1 });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: issueListKeys.all('S') });
  });

  it('等待指派确认时保持原值，取消也不重取', async () => {
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    let cancel!: () => void;
    const pending = runIssueUpdate(qc, 'S', mk('a'), { assignee_id: 'worker' },
      () => new Promise((resolve) => { cancel = () => resolve(null); }));
    expect(read().assignee_id).toBeNull();
    cancel();
    expect(await pending).toBeNull();
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('乐观改动把任务挪到另一组，组的条数跟着变', async () => {
    let release!: (v: TeamIssue | null) => void;
    const p = runIssueUpdate(qc, 'S', mk('a'), { status: 'done' }, (optimistic) => new Promise((r) => { optimistic(); release = r; }));
    expect(qc.getQueryData<IssueListData>(key)).toMatchObject({ totals: { todo: 0, done: 1 }, loaded: { todo: 0, done: 1 } });
    release(null);
    await p;
  });
});
