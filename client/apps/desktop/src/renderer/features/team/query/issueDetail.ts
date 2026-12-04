/**
 * 任务详情页的 key 工厂和 queryOptions（照 Multica packages/core/issues/queries.ts：详情、时间线、运行各一份缓存）。
 *
 * key 形状 `["issue-detail", issueId, "detail" | "timeline" | "runs" | "children" | "deliverables" | "duplicates" | "pull-requests" | "subscribers"]`，
 * 任务 id 全局唯一所以不带空间。运行详情单独 `["run-detail", runId]`。
 * 实时更新见 `issueDetailSync.ts`：详情按 revision 打补丁，时间线 / 运行按事件载荷增量写进缓存，其余失效重取。
 */
import { infiniteQueryOptions, queryOptions, type InfiniteData } from '@tanstack/react-query';

import { decodeTeamError, teamApi } from '../api';
import type { Deliverables } from '../issues/detail/DeliverablesSection';
import type { ChildrenResult, TeamIssue, TeamRun, TimelineAttachment, TimelineEntry } from '../issues/types';
import type { IssueSubscriber } from '../inbox/SubscribeButton';
import type { IssuePullRequests } from '../vcs/types';

const issuePath = (id: string) => `/team/v1/issues/${encodeURIComponent(id)}`;

export const issueDetailKeys = {
  all: (issueId: string) => ['issue-detail', issueId] as const,
  detail: (issueId: string) => ['issue-detail', issueId, 'detail'] as const,
  timeline: (issueId: string) => ['issue-detail', issueId, 'timeline'] as const,
  timelineThread: (issueId: string, commentId: string) => ['issue-detail', issueId, 'timeline-thread', commentId] as const,
  timelineSearch: (issueId: string, query: string) => ['issue-detail', issueId, 'timeline-search', query] as const,
  timelineAttachments: (issueId: string) => ['issue-detail', issueId, 'timeline-attachments'] as const,
  runs: (issueId: string) => ['issue-detail', issueId, 'runs'] as const,
  subtreeRuns: (issueId: string) => ['issue-detail', issueId, 'subtree-runs'] as const,
  children: (issueId: string) => ['issue-detail', issueId, 'children'] as const,
  deliverables: (issueId: string) => ['issue-detail', issueId, 'deliverables'] as const,
  duplicates: (issueId: string) => ['issue-detail', issueId, 'duplicates'] as const,
  pullRequests: (issueId: string) => ['issue-detail', issueId, 'pull-requests'] as const,
  subscribers: (issueId: string) => ['issue-detail', issueId, 'subscribers'] as const,
};
export const runDetailKey = (runId: string) => ['run-detail', runId] as const;

/** 判断一个 key 是不是某类任务详情子缓存：`isDetailKey(key, 'children')` */
export const isDetailKey = (key: readonly unknown[], kind: string) => key[0] === 'issue-detail' && key[2] === kind;

/** 任务不存在（404）不重试，页面直接显示「已删除」 */
const retryUnlessNotFound = (count: number, error: unknown) => decodeTeamError(error).status !== 404 && count < 1;

export const issueDetailOptions = (issueId: string) =>
  queryOptions({
    queryKey: issueDetailKeys.detail(issueId),
    queryFn: ({ signal }) => teamApi.get<TeamIssue>(issuePath(issueId), signal),
    retry: retryUnlessNotFound,
    enabled: !!issueId,
  });

export interface TimelinePage {
  entries: TimelineEntry[];
  next_cursor: string | null;
}

export type TimelineData = InfiniteData<TimelinePage, string | null>;

/** 先取最新一页，往开头加载历史；查询页按从新到旧存储。 */
export const issueTimelineOptions = (issueId: string) =>
  infiniteQueryOptions({
    queryKey: issueDetailKeys.timeline(issueId),
    queryFn: async ({ pageParam, signal }): Promise<TimelinePage> => {
      const page = await teamApi.get<TimelinePage>(
        `${issuePath(issueId)}/timeline${pageParam ? `?cursor=${encodeURIComponent(pageParam)}` : ''}`, signal);
      return { entries: page?.entries ?? [], next_cursor: page?.next_cursor ?? null };
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last?.next_cursor ?? undefined,
    enabled: !!issueId,
  });

export const issueTimelineThreadOptions = (issueId: string, commentId: string) =>
  queryOptions({
    queryKey: issueDetailKeys.timelineThread(issueId, commentId),
    queryFn: ({ signal }) => teamApi.get<TimelineEntry[]>(`${issuePath(issueId)}/timeline/thread/${encodeURIComponent(commentId)}`, signal),
    retry: retryUnlessNotFound,
  });

export interface TimelineCommentMatch {
  id: string;
  content: string;
  thread_root_id: string;
  thread_created_at: string | null;
  thread_resolved: boolean;
  conclusion_comment_id: string | null;
  thread_is_quick_action: boolean;
}

export const issueTimelineSearchOptions = (issueId: string, query: string) =>
  queryOptions({
    queryKey: issueDetailKeys.timelineSearch(issueId, query),
    queryFn: ({ signal }) => teamApi.get<TimelineCommentMatch[]>(`${issuePath(issueId)}/timeline/search?q=${encodeURIComponent(query)}`, signal),
    enabled: !!issueId && !!query && query.length <= 256,
  });

export const issueTimelineAttachmentsOptions = (issueId: string) =>
  queryOptions({
    queryKey: issueDetailKeys.timelineAttachments(issueId),
    queryFn: ({ signal }) => teamApi.get<TimelineAttachment[]>(`${issuePath(issueId)}/timeline/attachments`, signal),
    enabled: !!issueId,
  });

/** 任务的全部运行，每行带插话回执（`supplements`），不用再逐个运行取 */
export const issueRunsOptions = (issueId: string, includeDescendants = false) =>
  queryOptions({
    queryKey: includeDescendants ? issueDetailKeys.subtreeRuns(issueId) : issueDetailKeys.runs(issueId),
    queryFn: async ({ signal }) => {
      const v = await teamApi.get<TeamRun[]>(`${issuePath(issueId)}/runs${includeDescendants ? '?include_descendants=true' : ''}`, signal);
      return Array.isArray(v) ? v : [];
    },
    enabled: !!issueId,
  });

export const issueChildrenOptions = (issueId: string) =>
  queryOptions({
    queryKey: issueDetailKeys.children(issueId),
    queryFn: async ({ signal }) => (await teamApi.get<ChildrenResult>(`${issuePath(issueId)}/children`, signal)) ?? { issues: [], groups: [] },
    enabled: !!issueId,
  });

export const issueDeliverablesOptions = (issueId: string) =>
  queryOptions({
    queryKey: issueDetailKeys.deliverables(issueId),
    queryFn: async (): Promise<Deliverables> => {
      const d = await teamApi.get<Deliverables>(`${issuePath(issueId)}/deliverables`);
      return { files: d?.files ?? [] };
    },
    enabled: !!issueId,
  });

export interface IssueDuplicates {
  duplicate_of: TeamIssue | null;
  duplicates: TeamIssue[];
}
export const issueDuplicatesOptions = (issueId: string) =>
  queryOptions({
    queryKey: issueDetailKeys.duplicates(issueId),
    queryFn: async (): Promise<IssueDuplicates> => {
      const d = await teamApi.get<IssueDuplicates>(`${issuePath(issueId)}/duplicates`);
      return { duplicate_of: d?.duplicate_of ?? null, duplicates: d?.duplicates ?? [] };
    },
    enabled: !!issueId,
  });

export const issuePullRequestsOptions = (issueId: string) =>
  queryOptions({
    queryKey: issueDetailKeys.pullRequests(issueId),
    queryFn: () => teamApi.get<IssuePullRequests>(`${issuePath(issueId)}/pull-requests`),
    enabled: !!issueId,
  });

export const issueSubscribersOptions = (issueId: string) =>
  queryOptions({
    queryKey: issueDetailKeys.subscribers(issueId),
    queryFn: async ({ signal }) => {
      const v = await teamApi.get<IssueSubscriber[]>(`${issuePath(issueId)}/subscribers`, signal);
      return Array.isArray(v) ? v : [];
    },
    enabled: !!issueId,
  });

/** 一次运行的详情（比列表多 `result_output`、`supplements`），执行记录弹窗用 */
export const runDetailOptions = (runId: string) =>
  queryOptions({
    queryKey: runDetailKey(runId),
    queryFn: () => teamApi.get<TeamRun>(`/team/v1/runs/${encodeURIComponent(runId)}`),
    enabled: !!runId,
  });
