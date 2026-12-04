/**
 * 任务详情缓存的实时更新：revision 补丁、时间线增量写入、运行并入、插话回执、其余失效 100ms 合并。
 */
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';

import type { TeamEvent } from '../../events';
import type { TeamComment, TeamIssue, TeamRun, TeamSupplement, TimelineEntry } from '../../issues/types';
import { issueDetailKeys, runDetailKey, type TimelineData } from '../issueDetail';
import { applySupplement, applyTimelineEvent, createIssueDetailSync, upsertRun, type IssueDetailSync } from '../issueDetailSync';

vi.mock('../../events', () => ({ useTeamEvents: () => {} }));

const ev = (type: string, payload: unknown): TeamEvent => ({ type, space_id: 'S', payload }) as unknown as TeamEvent;
const issue = (over: Partial<TeamIssue> = {}) => ({ id: 'i1', revision: 3, title: 'old', parent_id: null, reactions: [], ...over }) as unknown as TeamIssue;
const comment = (id: string, over: Partial<TeamComment> = {}) =>
  ({ id, type: 'comment', issue_id: 'i1', parent_id: null, thread_root_id: id, content: id, reactions: [], created_at: `2026-10-24T10:00:0${id.length}Z`, revision: 1, ...over }) as unknown as TimelineEntry;
const run = (id: string, over: Partial<TeamRun> = {}) => ({ id, issue_id: 'i1', status: 'running', created_at: '2026-10-24T10:00:00Z', supplements: [], ...over }) as unknown as TeamRun;
const timeline = (...entries: TimelineEntry[]): TimelineData => ({ pages: [{ entries, next_cursor: null }], pageParams: [null] });

describe('applyTimelineEvent', () => {
  it('upserts and deletes comments, ignores unknown payloads', () => {
    const base = [comment('a')];
    const added = applyTimelineEvent(base, 'comment:created', { comment: comment('b') });
    expect(added?.map((e) => e.id)).toEqual(['a', 'b']);
    expect(applyTimelineEvent(added!, 'comment:deleted', { comment_id: 'a' })?.map((e) => e.id)).toEqual(['b']);
    expect(applyTimelineEvent(base, 'comment:deleted', { comment_id: 'zzz' })).toBe(base);
    expect(applyTimelineEvent(base, 'comment:created', {})).toBeNull();
  });

  it('adds an activity once and keeps the list ordered by time', () => {
    const act = { id: 'act', type: 'activity', created_at: '2026-10-24T09:00:00Z' } as unknown as TimelineEntry;
    const out = applyTimelineEvent([comment('a')], 'activity:created', { entry: act })!;
    expect(out.map((e) => e.id)).toEqual(['act', 'a']);
    expect(applyTimelineEvent(out, 'activity:created', { entry: act })).toBe(out);
  });

  it('adds and removes a reaction on its comment, leaves the list alone for other targets', () => {
    const r = { id: 'r1', target_type: 'comment', target_id: 'a', emoji: '👍' };
    const base = [comment('a')];
    const added = applyTimelineEvent(base, 'reaction:added', { reaction: r })!;
    expect((added[0] as unknown as TeamComment).reactions).toHaveLength(1);
    expect(applyTimelineEvent(added, 'reaction:added', { reaction: r })).toBe(added);
    expect((applyTimelineEvent(added, 'reaction:removed', { reaction: r })![0] as unknown as TeamComment).reactions).toHaveLength(0);
    expect(applyTimelineEvent(base, 'reaction:added', { reaction: { ...r, target_type: 'issue' } })).toBe(base);
  });
});

describe('upsertRun / applySupplement', () => {
  it('puts a new run first, keeps the supplements of an existing one', () => {
    const sup = { id: 's1', run_id: 'r1' } as TeamSupplement;
    const runs = [run('r1', { supplements: [sup] })];
    expect(upsertRun(runs, run('r2', { created_at: '2026-10-24T11:00:00Z' })).map((r) => r.id)).toEqual(['r2', 'r1']);
    const merged = upsertRun(runs, { ...run('r1', { status: 'completed' }), supplements: undefined } as unknown as TeamRun);
    expect(merged[0].status).toBe('completed');
    expect(merged[0].supplements).toEqual([sup]);
  });

  it('adds or replaces a supplement on its run, null when the run is not cached', () => {
    const runs = [run('r1')];
    const s = { id: 's1', run_id: 'r1', status: 'pending' } as unknown as TeamSupplement;
    const added = applySupplement(runs, s)!;
    expect(added[0].supplements).toHaveLength(1);
    expect(applySupplement(added, { ...s, status: 'delivered' } as unknown as TeamSupplement)![0].supplements?.[0]).toMatchObject({ status: 'delivered' });
    expect(applySupplement(runs, { ...s, run_id: 'nope' })).toBeNull();
  });
});

describe('createIssueDetailSync', () => {
  let qc: QueryClient;
  let sync: IssueDetailSync;
  let invalidate: MockInstance<QueryClient['invalidateQueries']>;
  const invalidated = () => invalidate.mock.calls.map((c) => JSON.stringify((c[0] as { queryKey?: unknown }).queryKey));
  beforeEach(() => {
    vi.useFakeTimers();
    qc = new QueryClient();
    invalidate = vi.spyOn(qc, 'invalidateQueries');
    sync = createIssueDetailSync(qc);
  });
  afterEach(() => {
    sync.dispose();
    vi.useRealTimers();
  });

  it('patches the detail only when the event revision is newer than the cache', () => {
    qc.setQueryData(issueDetailKeys.detail('i1'), issue());
    sync.handle(ev('issue:updated', { issue: { id: 'i1', revision: 3, title: 'echo' } }));
    expect(qc.getQueryData<TeamIssue>(issueDetailKeys.detail('i1'))?.title).toBe('old');
    sync.handle(ev('issue:updated', { issue: { id: 'i1', revision: 4, title: 'new' } }));
    expect(qc.getQueryData<TeamIssue>(issueDetailKeys.detail('i1'))).toMatchObject({ title: 'new', revision: 4 });
    expect(invalidated()).toEqual([]);
  });

  it('refetches the detail when attachments changed, since the event carries none', () => {
    qc.setQueryData(issueDetailKeys.detail('i1'), issue());
    sync.handle(ev('issue:updated', { issue: { id: 'i1', revision: 4 }, changes: ['attachments'] }));
    vi.advanceTimersByTime(100);
    expect(invalidated()).toContain(JSON.stringify(issueDetailKeys.detail('i1')));
  });

  it('invalidates the parent children once for a burst of sub-issue events', () => {
    for (let i = 0; i < 5; i++) sync.handle(ev('issue:updated', { issue: { id: `c${i}`, revision: 1, parent_id: 'p1' } }));
    vi.advanceTimersByTime(100);
    expect(invalidated().filter((k) => k === JSON.stringify(issueDetailKeys.children('p1')))).toHaveLength(1);
  });

  it('writes a new comment into the cached timeline and marks it stale without refetching', () => {
    qc.setQueryData(issueDetailKeys.timeline('i1'), timeline(comment('a')));
    sync.handle(ev('comment:created', { issue_id: 'i1', comment: comment('b') }));
    expect(qc.getQueryData<TimelineData>(issueDetailKeys.timeline('i1'))?.pages[0].entries.map((e) => e.id)).toEqual(['a', 'b']);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: issueDetailKeys.timeline('i1'), refetchType: 'none' });
  });

  it('falls back to a refetch when nothing is cached or the payload does not fit', () => {
    sync.handle(ev('comment:created', { issue_id: 'i1', comment: comment('b') }));
    qc.setQueryData(issueDetailKeys.timeline('i2'), timeline());
    sync.handle(ev('comment:updated', { issue_id: 'i2' }));
    vi.advanceTimersByTime(100);
    expect(invalidated()).toEqual(expect.arrayContaining([JSON.stringify(issueDetailKeys.timeline('i1')), JSON.stringify(issueDetailKeys.timeline('i2'))]));
  });

  it('does not write incrementally while the timeline or runs are being refetched, it invalidates instead', () => {
    qc.setQueryData(issueDetailKeys.timeline('i1'), timeline(comment('a')));
    qc.setQueryData(issueDetailKeys.runs('i1'), [run('r1')]);
    vi.spyOn(qc, 'isFetching').mockReturnValue(1);
    sync.handle(ev('comment:created', { issue_id: 'i1', comment: comment('b') }));
    sync.handle(ev('run:completed', run('r1', { status: 'completed' })));
    expect(qc.getQueryData<TimelineData>(issueDetailKeys.timeline('i1'))?.pages[0].entries.map((e) => e.id)).toEqual(['a']);
    expect(qc.getQueryData<TeamRun[]>(issueDetailKeys.runs('i1'))?.[0].status).toBe('running');
    vi.advanceTimersByTime(100);
    expect(invalidated()).toEqual(expect.arrayContaining([JSON.stringify(issueDetailKeys.timeline('i1')), JSON.stringify(issueDetailKeys.runs('i1'))]));
  });

  it('patches issue reactions on the detail', () => {
    qc.setQueryData(issueDetailKeys.detail('i1'), issue());
    sync.handle(ev('reaction:added', { issue_id: 'i1', reaction: { id: 'r1', target_type: 'issue', target_id: 'i1' } }));
    expect(qc.getQueryData<TeamIssue>(issueDetailKeys.detail('i1'))?.reactions).toHaveLength(1);
  });

  it('merges run events into the runs list and refreshes the run detail', () => {
    qc.setQueryData(issueDetailKeys.runs('i1'), [run('r1')]);
    sync.handle(ev('run:completed', run('r1', { status: 'completed' })));
    expect(qc.getQueryData<TeamRun[]>(issueDetailKeys.runs('i1'))?.[0].status).toBe('completed');
    vi.advanceTimersByTime(100);
    expect(invalidated()).toContain(JSON.stringify(runDetailKey('r1')));
    expect(invalidated()).not.toContain(JSON.stringify(issueDetailKeys.deliverables('i1')));
  });

  it('puts a supplement receipt onto the cached run of any issue', () => {
    qc.setQueryData(issueDetailKeys.runs('i1'), [run('r1')]);
    sync.handle(ev('supplement:updated', { id: 's1', run_id: 'r1', status: 'delivered' }));
    expect(qc.getQueryData<TeamRun[]>(issueDetailKeys.runs('i1'))?.[0].supplements).toHaveLength(1);
  });

  it('refreshes subscribers of the issue, and pull requests only of the linked issues', () => {
    qc.setQueryData(issueDetailKeys.pullRequests('i1'), {});
    qc.setQueryData(issueDetailKeys.pullRequests('i2'), {});
    sync.handle(ev('subscriber:added', { issue_id: 'i1' }));
    sync.handle(ev('pull_request:updated', { linked_issue_ids: ['i2'] }));
    vi.advanceTimersByTime(100);
    expect(invalidated()).toEqual(expect.arrayContaining([JSON.stringify(issueDetailKeys.subscribers('i1')), JSON.stringify(issueDetailKeys.pullRequests('i2'))]));
    expect(invalidated()).not.toContain(JSON.stringify(issueDetailKeys.pullRequests('i1')));
  });
});
