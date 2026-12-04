/**
 * 实时事件 → 缓存失效（照 Multica packages/core/realtime/use-realtime-sync.ts）。
 *
 * - 每个事件前缀对应一组 query key（`REFRESH_MAP`），按「前缀 + 团队空间」100ms 防抖后 invalidate；
 *   员工 / 运行状态类事件 1s 防抖，窗口内第一条事件起算（连续事件不顺延），在途时再来的事件合并成一次尾部刷新，
 *   刷新前先 cancelQueries，免得请求早于事件发出、却在事件之后落地
 * - key 里的空间取事件自己的 `space_id`：别的空间的缓存只被标成过期（没人看就不请求），切回去时才重取
 * - 任务详情页的缓存（任务、时间线、运行等）由 `issueDetailSync.ts` 增量更新，对话窗的缓存（消息、在跑 / 排队、待恢复输入）由 `chatSync.ts` 增量更新
 * - `reset`（main 补不齐事件）等于重连：全部缓存失效，在看的立刻重取
 * - `display:changed`（服务端在写库时发现某个对象的名字 / 标题 / 头像 / 图标改了）：接口里到处带着这些快照，
 *   1s 内合并成一次，全部缓存失效（流式运行消息除外），在看的重取；按字段配规则迟早漏，这里不分是谁
 * - `run:message`（流式消息，极频繁）不触发失效：交给 `runMessages.ts` 的 sink 写进「已有条目」的运行消息缓存，100ms 一并写
 */
import type { InfiniteData, QueryClient, QueryKey } from '@tanstack/react-query';

import type { TeamChat } from '../chat/model';
import { useTeamEvents, type TeamEvent } from '../events';
import { groupKey, type InboxItem } from '../inbox/inboxModel';
import { getInboxPage, type ArchivedPage } from '../inbox/useInboxList';
import { refreshTeamEventQueries, teamQueryClient } from './client';
import { createChatSync } from './chatSync';
import { runDetailKey } from './issueDetail';
import { createIssueDetailSync } from './issueDetailSync';
import { createRunMessageSink, RUN_MESSAGE_EVENT } from './runMessages';
import type { TeamRunMessage } from '../issues/types';
import { applyIssueEvent } from './issueUpdaters';
import {
  chatKeys,
  inboxKeys,
  inboxListKeys,
  issueKeys,
  issueListKeys,
  issueStatusKeys,
  issueWorkflowKeys,
  labelKeys,
  pinKeys,
  projectKeys,
  projectListOptions,
  propertyKeys,
  runKeys,
  workspaceKeys,
} from './queries';
import { PAGE_RULES } from './pageRealtime';

export const DEBOUNCE_MS = 100;
export const STATE_DEBOUNCE_MS = 1000;
export const DISPLAY_CHANGED = 'display:changed';

export type KeysFor = (spaceId: string | null, event: TeamEvent, qc: QueryClient) => QueryKey[];

export interface Rule {
  prefix: string;
  keys: KeysFor;
  /** 员工 / 运行状态类：1s 防抖合并 */
  state?: boolean;
}

/** 只有带空间的事件才能给出按空间分的 key；不分空间的 key（空间列表、未读汇总）总是给 */
const inSpace = (spaceId: string | null, ...keys: Array<(s: string) => QueryKey>): QueryKey[] =>
  spaceId ? keys.map((k) => k(spaceId)) : [];

const projectDetails = (space: string) => [...projectKeys.all(space), 'detail'];

const payloadOf = (event: TeamEvent) => (event.payload ?? {}) as Record<string, unknown>;

/** 任务事件动没动到这些字段：`issue:updated` 带 `changes`，新建 / 删除 / 别的任务事件按「都动了」算 */
const touches = (event: TeamEvent, fields: string[]): boolean => {
  const changes = event.type === 'issue:updated' ? payloadOf(event).changes : undefined;
  return !Array.isArray(changes) || fields.some((f) => changes.includes(f));
};

/** 项目列表上每个项目的任务数 / 完成数只随任务的归属项目、状态变（以及新建、删除） */
const PROJECT_STAT_FIELDS = ['project_id', 'status'];
const COMMENT_ACTIVITY_EVENTS = new Set(['comment:created', 'comment:updated', 'comment:deleted']);
/** 派活次数：负责人变了、新建（建时就派了）、删除才变 */
const ASSIGNEE_FIELDS = ['assignee_type', 'assignee_id'];
const PROJECT_PROGRESS_FIELDS = [...ASSIGNEE_FIELDS, 'labels'];

function changesProjectActivity(event: TeamEvent): boolean {
  const payload = payloadOf(event);
  if (event.type === 'issue:updated') {
    const issue = payload.issue as { project_id?: string | null } | undefined;
    // 改项目或状态的事件已经会刷项目统计。
    return Boolean(issue?.project_id) && !touches(event, PROJECT_STAT_FIELDS);
  }
  return COMMENT_ACTIVITY_EVENTS.has(event.type) && typeof payload.issue_id === 'string';
}

/** 筛选串里带着这一项的任务列表缓存（列表 key 的第 4 段是请求的查询串） */
const listsFilteredBy = (spaceId: string | null, qc: QueryClient, needle: string): QueryKey[] =>
  spaceId
    ? qc.getQueryCache().findAll({ queryKey: issueListKeys.all(spaceId), predicate: (q) => String(q.queryKey[3]).includes(needle) })
        .map((q) => q.queryKey)
    : [];

/** 置顶的任务 / 项目改了状态、图标，侧栏行跟着变：只在被置顶的那条变化时失效 */
const pinnedChanged: KeysFor = (spaceId, event, qc) => {
  if (!spaceId) return [];
  const p = payloadOf(event) as { issue?: { id?: string }; project?: { id?: string }; id?: string };
  const changed = p.issue?.id ?? p.project?.id ?? p.id;
  if (!changed) return [];
  const hit = qc.getQueriesData<Array<{ item_id: string }>>({ queryKey: pinKeys.all(spaceId) }).some(([, list]) =>
    Array.isArray(list) && list.some((pin) => pin.item_id === changed),
  );
  return hit ? [pinKeys.all(spaceId)] : [];
};

/** 未读落点的评论被删或这轮又发表回复时才刷新置顶。 */
const pinnedReplyChanged: KeysFor = (spaceId, event, qc) => {
  if (!spaceId) return [];
  const { comment_id, comment } = payloadOf(event) as {
    comment_id?: string; comment?: { id?: string; source_run_id?: string | null; deleted_at?: string | null };
  };
  const removedId = event.type === 'comment:deleted' ? comment_id : comment?.deleted_at ? comment.id : undefined;
  const addedRun = event.type === 'comment:created' ? comment?.source_run_id : undefined;
  if (!removedId && !addedRun) return [];
  const hit = qc.getQueriesData<Array<{ unread_landing?: { comment_id: string | null; run_id: string } | null }>>({
    queryKey: pinKeys.all(spaceId),
  }).some(([, list]) => list?.some(({ unread_landing: target }) => target && (
    (removedId && target.comment_id === removedId) || (addedRun && target.run_id === addedRun)
  )));
  return hit ? [pinKeys.all(spaceId)] : [];
};

type InboxRow = { issue_id?: string | null; goal_id?: string | null; details?: Record<string, unknown> };

/** 收件箱各份缓存里的行：主列表是数组，已归档是分页，深链接单查的一组是一页 */
function inboxRows(kind: unknown, data: unknown): InboxRow[] {
  if (kind === 'snoozed') return Array.isArray(data) ? (data as InboxRow[]) : [];
  if (kind === 'archived' || kind === 'main') return ((data as { pages?: Array<{ items?: InboxRow[] }> } | undefined)?.pages ?? []).flatMap((pg) => pg.items ?? []);
  if (kind === 'group' || kind === 'active-group') return (data as { items?: InboxRow[] } | undefined)?.items ?? [];
  return [];
}

function newInboxItem(event: TeamEvent): InboxItem | undefined {
  const item = payloadOf(event).item as InboxItem | undefined;
  return event.type === 'inbox:new' && typeof item?.id === 'string' ? item : undefined;
}

async function updateActiveInbox(qc: QueryClient, space: string, item: InboxItem, signal: AbortSignal): Promise<void> {
  const group = groupKey(item);
  const base = `/team/v1/spaces/${encodeURIComponent(space)}/inbox`;
  const queries = qc.getQueryCache().findAll({ queryKey: inboxListKeys.mainPrefix(space) });
  await Promise.all(queries.map(async (query) => {
    const key = query.queryKey;
    if (!query.isActive() || !query.state.data) {
      void refreshTeamEventQueries(qc, { queryKey: key, exact: true });
      return;
    }
    // 旧请求可能在切账号、撤权或收到更新的通知后才返回。
    const isCurrent = () => !signal.aborted && qc.getQueryCache().find({ queryKey: key, exact: true }) === query;
    try {
      const page = await getInboxPage(base, String(key[3] ?? ''), null, group, signal);
      if (!isCurrent()) return;
      await qc.cancelQueries({ queryKey: key, exact: true });
      if (!isCurrent()) return;
      qc.setQueryData<InfiniteData<ArchivedPage>>(key, (old) => {
        if (!old?.pages.length) return old;
        const fresh = page.items[0];
        const current = old.pages.flatMap((p) => p.items).find((i) => groupKey(i) === group);
        const proposed = fresh ?? item;
        if (current && (current.created_at > proposed.created_at ||
            (current.created_at === proposed.created_at && current.id > proposed.id))) return old;
        return { ...old, pages: old.pages.map((p, n) => {
          const rest = p.items.filter((i) => groupKey(i) !== group);
          if (n !== 0 || !fresh) return rest.length === p.items.length ? p : { ...p, items: rest };
          const at = rest.findIndex((i) => i.created_at < fresh.created_at ||
            (i.created_at === fresh.created_at && i.id < fresh.id));
          const index = at < 0 ? rest.length : at;
          return { ...p, items: [...rest.slice(0, index), fresh, ...rest.slice(index)] };
        }) };
      });
    } catch {
      if (isCurrent()) void refreshTeamEventQueries(qc, { queryKey: key, exact: true });
    }
  }));
}

/**
 * 任务 / 目标变了，收件箱行上的标题、状态跟着变：只重取有行指向它的那几份（照 Multica 只动相关的行），
 * 无关的任务改动不重拉整个收件箱；已归档那份有命中时，筛选计数一起刷。
 */
const inboxReferencing: KeysFor = (spaceId, event, qc) => {
  if (!spaceId) return [];
  const p = payloadOf(event) as { issue_id?: string; issue?: { id?: string }; goal_id?: string; goal?: { id?: string } };
  const ids = new Set([p.issue_id, p.issue?.id, p.goal_id, p.goal?.id].filter((x): x is string => !!x));
  if (ids.size === 0) return [inboxListKeys.all(spaceId)];
  const refers = (row: InboxRow) =>
    [row.issue_id, row.goal_id, row.details?.goal_id].some((id) => typeof id === 'string' && ids.has(id));
  const queries = qc.getQueryCache().findAll({ queryKey: inboxListKeys.all(spaceId) });
  const hits = queries.filter((q) => inboxRows(q.queryKey[2], q.state.data).some(refers)
    || (q.queryKey[2] === 'main' && Boolean(q.queryKey[3]) && event.type.startsWith('issue:'))).map((q) => q.queryKey);
  if (hits.some((key) => key[2] === 'archived' || key[2] === 'group')) {
    hits.push(...queries.filter((q) => q.queryKey[2] === 'facets').map((q) => q.queryKey));
  }
  if (hits.some((key) => key[2] === 'main' || key[2] === 'active-group')) {
    hits.push(...queries.filter((q) => q.queryKey[2] === 'active-facets').map((q) => q.queryKey));
  }
  return hits;
};

function patchChatList(qc: QueryClient, key: QueryKey, patch: (list: TeamChat[]) => TeamChat[]): void {
  if (qc.getQueryState(key)?.fetchStatus === 'fetching') {
    // 事件到达时，正在请求的列表可能仍是旧快照。
    void refreshTeamEventQueries(qc, { queryKey: key, exact: true });
  } else {
    qc.setQueryData<TeamChat[]>(key, (list) => list && patch(list));
  }
}

/**
 * 对话事件只改缓存里的那一行（`chat:session_updated` / `chat:session_created` 带整行 `chat`；
 * `chat:message` / `chat:done` 只有消息，按消息里的字段补 last_message / updated_at；
 * `chat:session_deleted` 删行），不再把整张对话列表标过期重拉。
 */
export function applyChatReadReceipt(qc: QueryClient, spaceId: string, chatIds: string[], readAt: string): void {
  const marked = new Set(chatIds);
  if (!marked.size) return;
  patchChatList(qc, chatKeys.sessions(spaceId), (list) => list.map((chat) =>
    marked.has(chat.id) && (!chat.last_message || chat.last_message.created_at <= readAt)
      ? { ...chat, has_unread: false, unread_count: 0 }
      : chat,
  ));
  void refreshTeamEventQueries(qc, { queryKey: chatKeys.unread(spaceId) });
}

export function applyChatEvent(qc: QueryClient, spaceId: string | null, event: TeamEvent): void {
  if (!spaceId || !event.type.startsWith('chat:')) return;
  const payload = payloadOf(event);
  if (event.type === 'chat:read_all' && Array.isArray(payload.chat_ids) && typeof payload.read_at === 'string') {
    applyChatReadReceipt(qc, spaceId, payload.chat_ids.filter((id): id is string => typeof id === 'string'), payload.read_at);
    return;
  }
  const full = payload.chat && typeof payload.chat === 'object' ? (payload.chat as TeamChat) : null;
  const chatId = typeof payload.chat_id === 'string' ? payload.chat_id : typeof full?.id === 'string' ? full.id : '';
  if (!chatId) return;
  const activeKey = chatKeys.sessions(spaceId);
  const archivedKey = chatKeys.archived(spaceId);
  const update = (key: QueryKey, next: (list: TeamChat[]) => TeamChat[]) => patchChatList(qc, key, next);
  const removeEverywhere = () => {
    update(activeKey, (list) => list.filter((chat) => chat.id !== chatId));
    update(archivedKey, (list) => list.filter((chat) => chat.id !== chatId));
  };
  if (event.type === 'chat:session_deleted') { removeEverywhere(); return; }
  if (full && typeof full.id === 'string') {
    // 归档 / 取消归档要在两份列表之间搬：进行中的列表只放 status=active
    if (full.status === 'archived') {
      update(activeKey, (list) => list.filter((chat) => chat.id !== chatId));
      update(archivedKey, (list) => [full, ...list.filter((chat) => chat.id !== chatId)]);
    } else {
      update(archivedKey, (list) => list.filter((chat) => chat.id !== chatId));
      update(activeKey, (list) => [full, ...list.filter((chat) => chat.id !== chatId)]);
    }
    return;
  }
  // 没有整行：用消息事件里现成的字段拼出列表行会变的那两列
  if (event.type !== 'chat:message' && event.type !== 'chat:done') return;
  const message = payload.message && typeof payload.message === 'object'
    ? (payload.message as { role?: unknown; content?: unknown; failure_reason?: unknown; created_at?: unknown })
    : null;
  if (!message || typeof message.content !== 'string' || typeof message.created_at !== 'string') return;
  const { content, created_at: createdAt } = message;
  const patch = (chat: TeamChat): TeamChat => ({
    ...chat,
    last_message: {
      role: typeof message.role === 'string' ? message.role : chat.last_message?.role ?? 'assistant',
      content: content.slice(0, 200),
      failure_reason: typeof message.failure_reason === 'string' ? message.failure_reason : null,
      created_at: createdAt,
    },
    updated_at: createdAt,
  });
  update(activeKey, (list) => list.map((chat) => (chat.id === chatId ? patch(chat) : chat)));
  update(archivedKey, (list) => list.map((chat) => (chat.id === chatId ? patch(chat) : chat)));
}

export const REFRESH_MAP: Rule[] = [
  { prefix: 'status:', keys: (s) => inSpace(s, issueStatusKeys.all, issueWorkflowKeys.all, issueKeys.searchCatalog, projectDetails) },
  { prefix: 'workflow:', keys: (s) => inSpace(s, issueStatusKeys.all, issueWorkflowKeys.all, projectKeys.all) },
  // 标签改名 / 改色 / 删除：任务列表、任务详情上的标签芯片都带着标签的名字和颜色，一起重取
  { prefix: 'label:', keys: (s) => (s ? [...inSpace(s, labelKeys.all, issueListKeys.all, projectDetails), ['issue-detail']] : []) },
  // 任务上加 / 去标签：标签列表里每个标签的任务数跟着变
  { prefix: 'issue_labels:', keys: (s) => inSpace(s, labelKeys.all, projectDetails) },
  { prefix: 'property:', keys: (s) => inSpace(s, propertyKeys.all) },
  {
    prefix: 'member:',
    keys: (s) => [
      ...inSpace(s, workspaceKeys.members, workspaceKeys.detail, chatKeys.sessions),
      workspaceKeys.list(),
      inboxKeys.unreadSummary(),
      chatKeys.unreadSummary(),
    ],
  },
  // 别人经分享链接加入会发 member:added：分享链接的「已用次数」跟着变（它的缓存 staleTime 为无限，只靠事件失效）
  { prefix: 'guest:granted', keys: (s) => [workspaceKeys.list(), ...inSpace(s, workspaceKeys.detail, workspaceKeys.members)] },
  { prefix: 'guest:promoted', keys: (s) => [workspaceKeys.list(), ...inSpace(s, workspaceKeys.detail, workspaceKeys.members)] },
  { prefix: 'member:added', keys: (s) => inSpace(s, workspaceKeys.shareLinks) },
  { prefix: 'squad:', keys: (s, _e, qc) => [...inSpace(s, workspaceKeys.squads), ...listsFilteredBy(s, qc, 'my_work=true')] },
  { prefix: 'pull_request:', keys: (s) => inSpace(s, issueListKeys.all) },
  { prefix: 'project_preferences:', keys: (s) => inSpace(s, projectKeys.preferences) },
  { prefix: 'project:', keys: (s, e, qc) => [...inSpace(s, projectKeys.all), ...pinnedChanged(s, e, qc)] },
  { prefix: 'project:subscription_changed', keys: (s, _e, qc) => [
    ...listsFilteredBy(s, qc, 'subscribed='),
    ...qc.getQueryCache().findAll({ queryKey: ['issue-detail'] })
      .map((query) => query.queryKey).filter((key) => key.at(-1) === 'subscribers'),
  ] },
  {
    prefix: 'space:',
    keys: (s) => [workspaceKeys.list(), inboxKeys.unreadSummary(), chatKeys.unreadSummary(),
      ...inSpace(s, workspaceKeys.detail, issueKeys.searchCatalog)],
  },
  { prefix: 'pin:', keys: (s) => inSpace(s, pinKeys.all) },
  { prefix: 'comment:', keys: pinnedReplyChanged },
  { prefix: 'issue_view:', keys: (s) => inSpace(s, pinKeys.all) },
  // 项目统计和派活次数按相应字段失效。项目最近活动单独合并刷新。
  {
    prefix: 'issue:',
    keys: (s, e, qc) => [
      ...inSpace(s, issueKeys.searchCatalog),
      ...(touches(e, PROJECT_STAT_FIELDS) ? inSpace(s, projectKeys.all) : []),
      ...(e.type === 'issue:updated' && touches(e, PROJECT_PROGRESS_FIELDS) && !touches(e, PROJECT_STAT_FIELDS)
        ? inSpace(s, projectDetails) : []),
      ...(touches(e, ['project_id']) ? inSpace(s, issueKeys.projectMap) : []),
      ...(touches(e, ASSIGNEE_FIELDS) ? inSpace(s, workspaceKeys.assigneeFrequency) : []),
      ...pinnedChanged(s, e, qc),
    ],
  },
  // 对话行由 applyChatEvent 原位更新（整行 chat 或消息字段）；这里只刷新在跑队列与未读汇总
  { prefix: 'chat:', keys: (s) => [...inSpace(s, chatKeys.pending, chatKeys.unread), chatKeys.unreadSummary()] },
  // 订阅变了：只有开着「我订阅的」筛选的列表结果会变（筛选在服务端算），重取这几份；行上不显示订阅
  { prefix: 'subscriber:', keys: (s, _e, qc) => listsFilteredBy(s, qc, 'subscribed=') },
  // 任务未读变了（运行结束记上、打开清掉）：置顶行的圆点、开着「已读状态」筛选的列表跟着变；行上不显示未读
  { prefix: 'issue_unread:', keys: (s, _e, qc) => [...inSpace(s, pinKeys.all), ...listsFilteredBy(s, qc, 'read_state=')] },
  { prefix: 'inbox:', keys: () => [inboxKeys.unreadSummary()] },
  // 收件箱列表：通知本身变了整体重取；任务 / 目标变了只重取有行指向它的那几份（行上的标题、状态从它们来）
  { prefix: 'inbox:', keys: (s, e, qc) => s && newInboxItem(e)
    ? qc.getQueryCache().findAll({ queryKey: inboxListKeys.all(s) })
        .filter((q) => q.queryKey[2] !== 'main').map((q) => q.queryKey)
    : inSpace(s, inboxListKeys.all) },
  { prefix: 'issue:', keys: inboxReferencing },
  { prefix: 'goal:', keys: inboxReferencing },
  // 员工 / 运行状态：员工行的负载、任务上的「正在运行」、对话行的「回复中」都从这几份派生
  { prefix: 'employee:', state: true, keys: (s, _e, qc) => [
    ...inSpace(s, workspaceKeys.employees, runKeys.all, chatKeys.sessions),
    chatKeys.unreadSummary(),
    ...listsFilteredBy(s, qc, 'my_work=true'),
  ] },
  {
    prefix: 'run:',
    state: true,
    keys: (s, e) =>
      inSpace(s, workspaceKeys.employees, runKeys.active, runKeys.employeeAll, ...(payloadOf(e).chat_id ? [chatKeys.pending] : [])),
  },
  { prefix: 'run:', state: true, keys: (s, _e, qc) => s
    ? qc.getQueryCache().findAll({ queryKey: inboxListKeys.all(s) }).filter((q) =>
      q.queryKey[2] === 'active-facets' || (q.queryKey[2] === 'main' && new URLSearchParams(String(q.queryKey[3])).has('idle_only')))
        .map((q) => q.queryKey)
    : [] },
  // 最近 500 次运行只用来判「运行失败」：新运行入队（红标要消失）和运行结束才改变结果，派发 / 开跑 / 等目录不重取
  ...(['run:queued', 'run:completed', 'run:failed', 'run:cancelled'] as const).map(
    (prefix): Rule => ({ prefix, state: true, keys: (s) => inSpace(s, runKeys.recent) }),
  ),
  // 「在工作」开着的任务列表（列表 key 的 shape 带 working=true）：运行状态一变（开始、等待、结束）就重取，跑完的任务要从列表里出去
  {
    prefix: 'run:',
    state: true,
    keys: (s, _e, qc) =>
      [...listsFilteredBy(s, qc, 'working=true'), ...listsFilteredBy(s, qc, 'idle=true')],
  },
];

/** 外壳的规则 + 各页面自己的规则（`pageRealtime.ts`） */
const ALL_RULES: Rule[] = [...REFRESH_MAP, ...PAGE_RULES];

/** 不触发失效的事件 */
const IGNORED = new Set(['connection']);

const keyId = (key: QueryKey) => JSON.stringify(key);

export interface RealtimeSync {
  handle: (event: TeamEvent) => void;
  dispose: () => void;
}

export function createRealtimeSync(qc: QueryClient): RealtimeSync {
  let disposed = false;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  // 并发事务提交后的投递顺序可能颠倒。近期改过的任务如果才收到创建事件，就重新查询。
  const changedIssues = new Set<string>();
  const runMessages = createRunMessageSink(qc);
  // 显示快照变了：窗口内第一条起 1s 后全部失效一次（运行消息缓存由 runMessages 自己管，不动）
  let displayTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleDisplay = () => {
    if (displayTimer) return;
    displayTimer = setTimeout(() => {
      displayTimer = undefined;
      if (disposed) return;
      void refreshTeamEventQueries(qc, { predicate: (q) => q.queryKey[0] !== 'run-messages' });
    }, STATE_DEBOUNCE_MS);
  };
  const issueDetail = createIssueDetailSync(qc);
  const chatDetail = createChatSync(qc);

  const inboxGroups = new Map<string, {
    spaceId: string; item: InboxItem; controller: AbortController; timer?: ReturnType<typeof setTimeout>;
  }>();
  const scheduleInboxGroup = (spaceId: string, item: InboxItem) => {
    const key = JSON.stringify([spaceId, groupKey(item)]);
    const previous = inboxGroups.get(key);
    if (previous && (previous.item.created_at > item.created_at ||
        (previous.item.created_at === item.created_at && previous.item.id >= item.id))) return;
    if (previous?.timer) {
      previous.item = item;
      return;
    }
    previous?.controller.abort();
    const entry = { spaceId, item, controller: new AbortController(), timer: undefined as ReturnType<typeof setTimeout> | undefined };
    entry.timer = setTimeout(async () => {
      entry.timer = undefined;
      try {
        await updateActiveInbox(qc, spaceId, entry.item, entry.controller.signal);
      } finally {
        if (inboxGroups.get(key) === entry) inboxGroups.delete(key);
      }
    }, DEBOUNCE_MS);
    inboxGroups.set(key, entry);
  };
  const cancelInboxGroups = (spaceId?: string) => {
    for (const [key, entry] of inboxGroups) {
      if (spaceId && entry.spaceId !== spaceId) continue;
      if (entry.timer) clearTimeout(entry.timer);
      entry.controller.abort();
      inboxGroups.delete(key);
    }
  };

  // 每个请求范围从首条事件起 1s 合并刷新。在途时来的事件刷完再补一次。
  const state = new Map<string, { timer?: ReturnType<typeof setTimeout>; inFlight: boolean; dirty: Map<string, QueryKey> }>();
  const scheduleState = (scope: string, keys: QueryKey[]) => {
    const entry = state.get(scope) ?? { inFlight: false, dirty: new Map<string, QueryKey>() };
    state.set(scope, entry);
    for (const key of keys) entry.dirty.set(keyId(key), key);
    if (entry.timer || entry.inFlight) return;
    entry.timer = setTimeout(async () => {
      entry.timer = undefined;
      const batch = [...entry.dirty.values()];
      entry.dirty.clear();
      entry.inFlight = true;
      try {
        // 先作废在路上的请求：事件前发出的请求可能带回旧结果，缓存永不过期就会一直停在旧的
        await Promise.all(batch.map((queryKey) => qc.cancelQueries({ queryKey })));
        await Promise.all(batch.map((queryKey) => qc.invalidateQueries({ queryKey })));
      } finally {
        entry.inFlight = false;
        if (!disposed && entry.dirty.size) scheduleState(scope, []);
      }
    }, STATE_DEBOUNCE_MS);
  };

  // 同一个窗口里多条事件各自要失效的 key 合并起来，不只留最后一条的
  const pending = new Map<string, Map<string, QueryKey>>();
  const debounced = (id: string, keys: QueryKey[]) => {
    const existing = timers.get(id);
    if (existing) clearTimeout(existing);
    const merged = pending.get(id) ?? new Map<string, QueryKey>();
    pending.set(id, merged);
    for (const key of keys) merged.set(keyId(key), key);
    timers.set(
      id,
      setTimeout(() => {
        timers.delete(id);
        pending.delete(id);
        for (const queryKey of merged.values()) void refreshTeamEventQueries(qc, { queryKey });
      }, DEBOUNCE_MS),
    );
  };

  return {
    handle(event) {
      if (disposed) return;
      if (event.type === 'reset') {
        // 重连：断档期间错过的事件无从得知，全部标过期，在看的立刻重取
        cancelInboxGroups();
        changedIssues.clear();
        void refreshTeamEventQueries(qc);
        return;
      }
      if (event.type === 'run:context') {
        const runId = payloadOf(event).run_id;
        if (typeof runId === 'string') void refreshTeamEventQueries(qc, { queryKey: runDetailKey(runId), exact: true });
        return;
      }
      if (event.type === 'project_access:changed') {
        // 查询数据已经不再有权限，包含本地搜索和仍开着的详情。
        cancelInboxGroups();
        void qc.resetQueries({ predicate: (query) => query.queryKey[0] !== 'project-list-preferences' });
        return;
      }
      if (event.type === RUN_MESSAGE_EVENT) return runMessages.push(payloadOf(event) as unknown as TeamRunMessage);
      if (IGNORED.has(event.type)) return;
      if (event.type === DISPLAY_CHANGED) return scheduleDisplay();
      issueDetail.handle(event);
      chatDetail.handle(event);
      const spaceId = event.space_id ?? (typeof payloadOf(event).space_id === 'string' ? (payloadOf(event).space_id as string) : null);
      if (spaceId && event.user_id && (event.type === 'member:removed' || event.type === 'space:deleted')) {
        cancelInboxGroups(spaceId);
        void qc.resetQueries({ queryKey: inboxListKeys.all(spaceId) });
      }
      if (spaceId && changesProjectActivity(event)) {
        scheduleState(`project-activity|${spaceId}`, [
          projectKeys.list(spaceId),
          projectListOptions(spaceId, true).queryKey,
        ]);
      }
      // 任务事件：列表缓存原位改，拿不准的才失效（见 issueUpdaters.ts）
      const item = newInboxItem(event);
      if (spaceId && item) scheduleInboxGroup(spaceId, item);
      else if (spaceId && event.type.startsWith('inbox:')) cancelInboxGroups(spaceId);
      const issuePayload = payloadOf(event) as { issue?: { id?: string }; issue_id?: string };
      const issueId = issuePayload.issue?.id ?? issuePayload.issue_id;
      if (issueId && ['issue:updated', 'issue:deleted', 'issue_labels:changed'].includes(event.type)) {
        changedIssues.delete(issueId);
        changedIssues.add(issueId);
        if (changedIssues.size > 512) changedIssues.delete(changedIssues.values().next().value!);
      }
      const mayInsert = !issueId || !changedIssues.has(issueId);
      const staleIssueKeys = applyIssueEvent(qc, spaceId, event, mayInsert);
      if (staleIssueKeys.length) debounced(`issue-lists|${spaceId ?? ''}`, staleIssueKeys);
      // 对话事件只改那一行，不重拉整张对话列表
      applyChatEvent(qc, spaceId, event);
      ALL_RULES.forEach((rule, index) => {
        if (!event.type.startsWith(rule.prefix)) return;
        const keys = rule.keys(spaceId, event, qc);
        if (!keys.length) return;
        if (rule.state) scheduleState(spaceId ?? '', keys);
        // 序号进防抖键：同一个前缀可以有几条规则，各自的 key 不能互相顶掉
        else debounced(`${index}|${rule.prefix}|${spaceId ?? ''}`, keys);
      });
    },
    dispose() {
      disposed = true;
      if (displayTimer) clearTimeout(displayTimer);
      runMessages.dispose();
      issueDetail.dispose();
      chatDetail.dispose();
      cancelInboxGroups();
      timers.forEach(clearTimeout);
      timers.clear();
      pending.clear();
      state.forEach((s) => s.timer && clearTimeout(s.timer));
      state.clear();
    },
  };
}

/** 整个渲染进程一份：Provider 重挂载不丢在途的防抖 */
let shared: RealtimeSync | null = null;
const sync = () => (shared ??= createRealtimeSync(teamQueryClient));

/** 把 main 转来的实时事件接到缓存失效。只在 `TeamRealtimeSync`（登录区的根）里调，每个窗口一次，见 `TeamQueryProvider.tsx`。 */
export function useTeamRealtimeSync(): void {
  useTeamEvents((event) => sync().handle(event));
}
