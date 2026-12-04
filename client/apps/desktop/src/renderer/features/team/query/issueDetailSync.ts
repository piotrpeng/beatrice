/**
 * 任务详情缓存的实时更新（照 Multica use-realtime-sync.ts 的 issue:updated / comment:* / task:* 处理）：
 *
 * - `issue:updated`：用事件里的任务补丁详情缓存，revision 不比缓存新的（自己刚存的回声、迟到的旧事件）丢掉；
 *   附件变了（事件里没有附件）才重取
 * - 评论 / 动态 / 回应：按事件载荷增量写进时间线缓存，再用 `refetchType: 'none'` 标成过期（下次挂载才重取）；
 *   缓存里没有这条时间线、载荷对不上、或这条缓存正在重取，就失效重取
 * - 运行事件载荷是整条运行：并进运行列表（运行列表正在重取时改为失效重取）；插话回执 `supplement:updated` 补进对应运行
 * - 子任务 / 重复 / 合并请求 / 订阅者 / 产物：失效重取，同一个 key 100ms 内合并成一次
 */
import type { QueryClient, QueryKey } from '@tanstack/react-query';

import type { TeamEvent } from '../events';
import { updateTimeline, upsertComment } from '../issues/detail/timelineEdits';
import type { TeamComment, TeamIssue, TeamReaction, TeamRun, TeamSupplement, TimelineEntry } from '../issues/types';
import { refreshTeamEventQueries } from './client';
import type { IssueDuplicates, TimelineData } from './issueDetail';
import { isDetailKey, issueDetailKeys, runDetailKey } from './issueDetail';

const DEBOUNCE_MS = 100;

type Payload = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const byTime = (a: { created_at: string; id: string }, b: { created_at: string; id: string }) =>
  a.created_at === b.created_at ? a.id.localeCompare(b.id) : a.created_at < b.created_at ? -1 : 1;

/** 把一条评论 / 动态 / 回应事件并进时间线；对不上载荷返回 null（调用方改走失效重取） */
export function applyTimelineEvent(entries: TimelineEntry[], type: string, p: Payload): TimelineEntry[] | null {
  if (type === 'comment:deleted') {
    const id = p.comment_id as string | undefined;
    if (!id) return null;
    return entries.some((e) => e.id === id) ? entries.filter((e) => e.id !== id) : entries;
  }
  if (type.startsWith('comment:')) {
    const c = p.comment as TeamComment | undefined;
    return c?.id ? upsertComment(entries, c) : null;
  }
  if (type === 'activity:created') {
    const entry = p.entry as TimelineEntry | undefined;
    if (!entry?.id) return null;
    return entries.some((e) => e.id === entry.id) ? entries : [...entries, entry].sort(byTime);
  }
  if (type === 'reaction:added' || type === 'reaction:removed') {
    const r = p.reaction as TeamReaction | undefined;
    if (!r?.id) return null;
    if (r.target_type !== 'comment') return entries;
    let touched = false;
    const next = entries.map((e) => {
      if (e.type !== 'comment' || e.id !== r.target_id) return e;
      const has = e.reactions.some((x) => x.id === r.id);
      if (type === 'reaction:added' ? has : !has) return e;
      touched = true;
      return { ...e, reactions: type === 'reaction:added' ? [...e.reactions, r] : e.reactions.filter((x) => x.id !== r.id) };
    });
    return touched ? next : entries;
  }
  return null;
}

/** 运行并进运行列表（新的在前，按创建时间倒序），已有的保留插话回执 */
export function upsertRun(runs: TeamRun[], run: TeamRun): TeamRun[] {
  const at = runs.findIndex((r) => r.id === run.id);
  if (at >= 0) {
    const next = runs.slice();
    next[at] = { ...run, supplements: run.supplements ?? runs[at].supplements };
    return next;
  }
  return [{ ...run, supplements: run.supplements ?? [] }, ...runs].sort((a, b) => (a.created_at === b.created_at ? 0 : a.created_at < b.created_at ? 1 : -1));
}

export function applySupplement(runs: TeamRun[], sup: TeamSupplement): TeamRun[] | null {
  const at = runs.findIndex((r) => r.id === sup.run_id);
  if (at < 0) return null;
  const list = runs[at].supplements ?? [];
  const next = runs.slice();
  next[at] = { ...runs[at], supplements: list.some((s) => s.id === sup.id) ? list.map((s) => (s.id === sup.id ? sup : s)) : [...list, sup] };
  return next;
}

export interface IssueDetailSync {
  handle: (event: TeamEvent) => void;
  dispose: () => void;
}

export function createIssueDetailSync(qc: QueryClient): IssueDetailSync {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  /** 同一个 key 100ms 内的多次失效合并成一次，在看的重取 */
  const soon = (key: QueryKey) => {
    const id = JSON.stringify(key);
    clearTimeout(timers.get(id));
    timers.set(
      id,
      setTimeout(() => {
        timers.delete(id);
        void refreshTeamEventQueries(qc, { queryKey: key });
      }, DEBOUNCE_MS),
    );
  };
  const soonWhere = (kind: string, match: (issueId: string, data: unknown) => boolean) => {
    for (const q of qc.getQueryCache().findAll({ queryKey: ['issue-detail'] })) {
      if (isDetailKey(q.queryKey, kind) && match(q.queryKey[1] as string, q.state.data)) soon(q.queryKey);
    }
  };

  const onIssue = (type: string, p: Payload) => {
    const issue = p.issue as (Partial<TeamIssue> & { id: string }) | undefined;
    const prev = p.prev as Partial<TeamIssue> | undefined;
    const id: string | undefined = issue?.id ?? p.issue_id;
    if (type === 'issue:deleted') {
      if (id) void refreshTeamEventQueries(qc, { queryKey: issueDetailKeys.detail(id) });
      void refreshTeamEventQueries(qc, { predicate: (q) => isDetailKey(q.queryKey, 'children') });
    } else if (id) {
      const key = issueDetailKeys.detail(id);
      const cached = qc.getQueryData<TeamIssue>(key);
      if (cached && issue && type !== 'issue_labels:changed' && qc.isFetching({ queryKey: key }) === 0) {
        if ((issue.revision ?? 0) > cached.revision) qc.setQueryData<TeamIssue>(key, { ...cached, ...issue });
        if (Array.isArray(p.changes) && p.changes.includes('attachments')) {
          soon(key);
          soon(issueDetailKeys.timelineAttachments(id));
        }
      } else soon(key);
    }
    for (const parent of new Set([issue?.parent_id, prev?.parent_id])) if (parent) soon(issueDetailKeys.children(parent));
    if (type === 'issue:updated' || type === 'issue:deleted') {
      const ids = [id, issue?.duplicate_of_issue_id, prev?.duplicate_of_issue_id, p.issue_id];
      soonWhere('duplicates', (own, data) => ids.includes(own) || ((data as IssueDuplicates | undefined)?.duplicates ?? []).some((d) => ids.includes(d.id)));
      if (id) soon(issueDetailKeys.pullRequests(id));
      if (id && p.changes?.some?.((field: string) => ['assignee_type', 'assignee_id', 'project_id'].includes(field))) {
        soon(issueDetailKeys.subscribers(id));
      }
      if (type === 'issue:deleted' || issue?.parent_id !== prev?.parent_id || p.changes?.includes?.('title')) {
        soonWhere('subtree-runs', () => true);
      }
    }
  };

  const onTimeline = (type: string, p: Payload) => {
    const id = p.issue_id as string | undefined;
    if (!id) return;
    if (type.startsWith('reaction:') && p.reaction?.target_type === 'issue') {
      const key = issueDetailKeys.detail(id);
      const cached = qc.getQueryData<TeamIssue>(key);
      const r = p.reaction as TeamReaction;
      if (cached) {
        const list = cached.reactions ?? [];
        const has = list.some((x) => x.id === r.id);
        if (type === 'reaction:added' ? !has : has) {
          qc.setQueryData<TeamIssue>(key, { ...cached, reactions: type === 'reaction:added' ? [...list, r] : list.filter((x) => x.id !== r.id) });
        }
      } else soon(key);
      return;
    }
    const key = issueDetailKeys.timeline(id);
    const cached = qc.getQueryData<TimelineData>(key);
    // 正在重取时服务端的结果会盖掉增量，这时不写，等重取完再失效一次
    const next = cached && qc.isFetching({ queryKey: key }) === 0 ? updateTimeline(cached, (entries) => {
      const comment = p.comment as TeamComment | undefined;
      if (type === 'comment:created' && comment && !entries.some((e) => e.id === comment.thread_root_id)
        && comment.id !== comment.thread_root_id) return null;
      return applyTimelineEvent(entries, type, p);
    }) : null;
    if (next) {
      if (next !== cached) qc.setQueryData<TimelineData>(key, next);
      void qc.invalidateQueries({ queryKey: key, refetchType: 'none' });
    } else soon(key);
    // 评论变了，产物跟着变
    if (type.startsWith('comment:')) {
      soon(issueDetailKeys.deliverables(id));
      soon(issueDetailKeys.timelineAttachments(id));
      soonWhere('timeline-search', (issueId) => issueId === id);
    }
    soonWhere('timeline-thread', (issueId) => issueId === id);
  };

  const onRun = (p: Payload) => {
    const run = p as unknown as TeamRun;
    if (run.id) soon(runDetailKey(run.id));
    const issueId = run.issue_id;
    if (!issueId) return;
    soonWhere('subtree-runs', () => true);
    const key = issueDetailKeys.runs(issueId);
    const cached = qc.getQueryData<TeamRun[]>(key);
    if (cached && run.id && run.status && qc.isFetching({ queryKey: key }) === 0) qc.setQueryData<TeamRun[]>(key, upsertRun(cached, run));
    else soon(key);
  };

  return {
    handle(event) {
      const type = event.type;
      const p = (event.payload ?? {}) as Payload;
      if (type.startsWith('issue:') || type === 'issue_labels:changed') onIssue(type, p);
      else if (type.startsWith('comment:') || type.startsWith('reaction:') || type === 'activity:created') onTimeline(type, p);
      else if (type.startsWith('run:')) onRun(p);
      else if (type === 'supplement:updated') {
        const sup = p as unknown as TeamSupplement;
        for (const q of qc.getQueryCache().findAll({ queryKey: ['issue-detail'] })) {
          if (!isDetailKey(q.queryKey, 'runs')) continue;
          const next = applySupplement((q.state.data as TeamRun[] | undefined) ?? [], sup);
          if (next) qc.setQueryData<TeamRun[]>(q.queryKey, next);
        }
      } else if (type.startsWith('subscriber:') && p.issue_id) soon(issueDetailKeys.subscribers(p.issue_id));
      else if (type.startsWith('pull_request:')) {
        const linked = [...((p.linked_issue_ids as string[] | undefined) ?? []), ...(p.issue_id ? [p.issue_id as string] : [])];
        soonWhere('pull-requests', (own) => !p.linked_issue_ids || linked.includes(own));
      }
    },
    dispose() {
      timers.forEach(clearTimeout);
      timers.clear();
    },
  };
}
