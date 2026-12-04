/**
 * 任务详情页的数据：任务本身、时间线（评论 + 动态）、运行、子任务、插话回执，各是 `query/issueDetail.ts` 里的一份缓存。
 * 实时更新由 `query/issueDetailSync.ts` 统一写进缓存，这里不再订阅事件。
 * 时间线按页取记录，深链接按需加载讨论。
 */
import { useInfiniteQuery, useQuery, type QueryKey } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';

import { decodeTeamError } from '../../api';
import { teamQueryClient } from '../../query/client';
import {
  issueChildrenOptions, issueDetailKeys, issueDetailOptions, issueRunsOptions, issueTimelineAttachmentsOptions,
  issueTimelineOptions, issueTimelineThreadOptions, type TimelineData,
} from '../../query/issueDetail';
import type { ChildrenResult, TeamComment, TeamIssue, TeamRun, TeamSupplement, TimelineEntry } from '../types';
import { mergeTimelineEntries, updateTimeline, upsertComment } from './timelineEdits';

export type { ChildrenResult } from '../types';

const NO_ENTRIES: TimelineEntry[] = [];
const NO_RUNS: TeamRun[] = [];
const NO_CHILDREN: ChildrenResult = { issues: [], groups: [] };
type Update<T> = T | ((prev: T) => T);

export function useIssueDetail(issueId: string, focusCommentId?: string | null) {
  const qc = teamQueryClient;
  const issueQ = useQuery(issueDetailOptions(issueId), qc);
  const timelineOptions = issueTimelineOptions(issueId);
  const cachedTimeline = qc.getQueryData<TimelineData>(timelineOptions.queryKey);
  const inPages = Boolean(focusCommentId && cachedTimeline?.pages.some((page) => page.entries.some((entry) => entry.id === focusCommentId)));
  const threadOptions = issueTimelineThreadOptions(issueId, focusCommentId ?? '');
  const needsThread = Boolean(issueId && focusCommentId && !inPages);
  const threadQ = useQuery({ ...threadOptions, enabled: needsThread }, qc);
  const timelineQ = useInfiniteQuery(timelineOptions, qc);
  const timeline = timelineQ.data;
  const attachmentsQ = useQuery(issueTimelineAttachmentsOptions(issueId), qc);
  const runsQ = useQuery(issueRunsOptions(issueId), qc);
  const childrenQ = useQuery(issueChildrenOptions(issueId), qc);

  const issue = issueQ.data ?? null;
  const notFound = issueQ.isError && decodeTeamError(issueQ.error).status === 404;
  /** 任务本身没取回来（不是 404）：页面显示「加载失败 · 重试」而不是一直画骨架 */
  const loadFailed = issueQ.isError && !notFound && !issue;
  const entries = useMemo(() => {
    const pages = timeline?.pages.map((p) => p.entries) ?? [];
    if (!inPages && Array.isArray(threadQ.data)) pages.push(threadQ.data);
    return pages.length ? mergeTimelineEntries(pages) : NO_ENTRIES;
  }, [timeline, inPages, threadQ.data]);
  /** 目标讨论先到时，立即挂载时间线供定位。 */
  const timelineLoaded = timelineQ.status !== 'pending' || entries.some((entry) => entry.id === focusCommentId);
  const runs = runsQ.data ?? NO_RUNS;
  const runsLoaded = runsQ.isSuccess;
  const children = childrenQ.data ?? NO_CHILDREN;
  /** comment_id → 插话回执，从各运行里带的回执汇总（supplement:updated 实时补进运行） */
  const supplements = useMemo(() => {
    const map: Record<string, TeamSupplement> = {};
    for (const r of runsQ.data ?? []) for (const s of r.supplements ?? []) map[s.comment_id] ??= s;
    return map;
  }, [runsQ.data]);

  const patch = useCallback(
    <T,>(key: QueryKey, next: Update<T | undefined>) => {
      qc.setQueryData<T>(key, (cur) => (typeof next === 'function' ? (next as (p: T | undefined) => T | undefined)(cur) : next));
    },
    [qc],
  );
  /** 乐观更新 / 保存结果并回缓存；传函数拿到当前任务，返回新任务（当前没有任务时 cur 为 null） */
  const setIssue = useCallback(
    (next: Update<TeamIssue | null>) =>
      patch<TeamIssue>(issueDetailKeys.detail(issueId), (cur) => {
        const v = typeof next === 'function' ? next(cur ?? null) : next;
        return v ?? cur;
      }),
    [patch, issueId],
  );
  const setEntries = useCallback(
    (next: Update<TimelineEntry[]>) => {
      const update = typeof next === 'function' ? next : () => next;
      patch<TimelineData>(issueDetailKeys.timeline(issueId), (cur) =>
        cur ? updateTimeline(cur, update) ?? cur : { pages: [{ entries: update(NO_ENTRIES), next_cursor: null }], pageParams: [null] });
      if (focusCommentId && !inPages) {
        patch<TimelineEntry[]>(issueDetailKeys.timelineThread(issueId, focusCommentId), (cur) => cur ? update(cur) : cur);
      }
    },
    [patch, issueId, focusCommentId, inPages],
  );
  /** 发出 / 编辑后返回的评论直接并进时间线，不整条重取（实时事件随后只做对账） */
  const addComment = useCallback((c: TeamComment) => setEntries((prev) => upsertComment(prev, c)), [setEntries]);

  const { refetch: loadIssue } = issueQ;
  const { refetch: loadTimeline } = timelineQ;
  const { refetch: loadThread } = threadQ;
  const { refetch: loadRuns } = runsQ;
  const { refetch: loadChildren } = childrenQ;
  const refresh = useCallback(() => qc.invalidateQueries({ queryKey: issueDetailKeys.all(issueId) }), [qc, issueId]);

  return {
    issue,
    setIssue,
    notFound,
    loadFailed,
    entries,
    setEntries,
    addComment,
    timelineLoaded,
    timelineError: timelineQ.isError && !timeline,
    threadError: needsThread && threadQ.isError && !threadQ.isFetching && !threadQ.data,
    hasOlder: timelineQ.hasNextPage,
    loadingOlder: timelineQ.isFetchingNextPage,
    olderError: timelineQ.isFetchNextPageError,
    loadOlder: () => void timelineQ.fetchNextPage({ cancelRefetch: false }),
    attachments: attachmentsQ.data,
    runs,
    runsLoaded,
    children,
    supplements,
    refresh,
    loadIssue: useCallback(() => void loadIssue(), [loadIssue]),
    loadTimeline: useCallback(() => void loadTimeline(), [loadTimeline]),
    loadThread: useCallback(() => void loadThread(), [loadThread]),
    loadRuns: useCallback(() => void loadRuns(), [loadRuns]),
    loadChildren: useCallback(() => void loadChildren(), [loadChildren]),
  };
}
