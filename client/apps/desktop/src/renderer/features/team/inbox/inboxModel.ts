/**
 * 收件箱的数据形状与纯函数（照 Multica core/inbox）：同一任务的多条通知合并成一行、筛选。
 */

import type { GoalStatus } from '../goals/model';

export type InboxLanding = { kind: 'comment' | 'run'; id: string };

export interface InboxItem {
  id: string;
  space_id: string;
  recipient_id: string;
  type: string;
  severity: 'action_required' | 'attention' | 'info';
  issue_id: string | null;
  title: string;
  body: string;
  read: boolean;
  archived: boolean;
  created_at: string;
  actor_type: string | null;
  actor_id: string | null;
  actor_name: string;
  details: Record<string, string | number | string[]>;
  issue_identifier: string | null;
  issue_title: string | null;
  issue_status: string | null;
  issue_status_category: string | null;
  issue_priority: string | null;
  issue_project?: string | null;
  issue_assignee?: string | null;
  issue_label_ids?: string[] | null;
  issue_due_date?: string | null;
  snoozed_until?: string | null;
  landing?: InboxLanding | null;
  can_unsubscribe_archive?: boolean;
  /** 目标通知（没有任务）：通知指向的目标；目标已删时为 null */
  goal_id?: string | null;
  goal_title?: string | null;
  goal_status?: GoalStatus | null;
  /** 服务端合并成一行时算出：这组里最近一次运行的结果是失败 */
  failed?: boolean;
  /** 失败时的原始报错（运行失败后数字员工发的那条系统评论），用来归纳成一句人话 */
  failure_text?: string;
}

export type InboxView = 'inbox' | 'archived' | 'snoozed';

/** 目标带来的、要人当场处理的通知：各占一行，右侧嵌目标详情（即使 details 里也带着任务） */
export const GOAL_CONTRACT_TYPES = new Set([
  'goal_paused',
  'goal_digest',
  'goal_budget_warning',
  'goal_achieved',
]);

export const goalIdOf = (item: InboxItem): string | null => {
  if (item.goal_id) return item.goal_id;
  const id = GOAL_CONTRACT_TYPES.has(item.type) ? item.details?.goal_id : null;
  return typeof id === 'string' && id ? id : null;
};

export const groupKey = (item: InboxItem): string => (GOAL_CONTRACT_TYPES.has(item.type) ? item.id : (item.issue_id ?? item.id));

export interface InboxFilters {
  unreadOnly: boolean;
  /** 只看没有数字员工在跑（运行中或排队中）的任务的通知；已归档视图不看这一项 */
  idleOnly: boolean;
  runningOnly?: boolean;
  negated?: string[];
  statuses: string[];
  priorities: string[];
  /** `actor_type:actor_id` */
  actors: string[];
  types?: string[];
  projects?: string[];
  assignees?: string[];
  labels?: string[];
  due_dates?: string[];
  received_dates?: string[];
}

export const EXTRA_INBOX_FILTERS = ['types', 'received_dates', 'projects', 'assignees', 'labels', 'due_dates'] as const;
type ExtraFilter = (typeof EXTRA_INBOX_FILTERS)[number];

export const EMPTY_FILTERS: InboxFilters = { unreadOnly: false, idleOnly: false, statuses: [], priorities: [], actors: [] };

export const actorKey = (item: InboxItem): string | null =>
  item.actor_id ? `${item.actor_type ?? 'member'}:${item.actor_id}` : null;

export function filterCount(f: InboxFilters): number {
  return (f.unreadOnly ? 1 : 0) + (f.idleOnly ? 1 : 0) + (f.runningOnly ? 1 : 0) + f.statuses.length + f.priorities.length + f.actors.length +
    EXTRA_INBOX_FILTERS.reduce((count, key) => count + (f[key]?.length ?? 0), 0);
}

/** 已归档在服务端筛选，没有「没人在跑」这一维：选择先留着，不生效 */
export const archiveFilters = (f: InboxFilters): InboxFilters => (f.idleOnly || f.runningOnly ? { ...f, idleOnly: false, runningOnly: false } : f);

export function localDateKey(date: Date): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((x) => String(x).padStart(2, '0')).join('-');
}

const TYPE_GROUP: Record<string, string> = {
  mentioned: 'mention', new_comment: 'comment', reaction_added: 'comment',
  issue_assigned: 'assign', unassigned: 'assign', assignee_changed: 'assign', issue_subscribed: 'assign',
  review_requested: 'review', issue_created: 'change', status_changed: 'change', priority_changed: 'change',
  start_date_changed: 'change', due_date_changed: 'change', children_done: 'change', unblock_resolved: 'change',
  task_completed: 'run', task_failed: 'run', agent_blocked: 'run', agent_completed: 'run',
};
const RECEIVED = { today: 1, last_7_days: 7, last_30_days: 30 };

export function inboxFilterValues(item: InboxItem, key: ExtraFilter, now = new Date()): string[] {
  if (key === 'types') return [item.type, `group:${TYPE_GROUP[item.type] ?? 'system'}`];
  if (key === 'received_dates') {
    const received = new Date(item.created_at);
    received.setHours(0, 0, 0, 0);
    return Object.entries(RECEIVED).flatMap(([name, days]) => {
      const from = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days + 1);
      return received >= from && received <= now ? [name] : [];
    });
  }
  if (key === 'projects') return item.issue_id ? [item.issue_project ?? 'none'] : [];
  if (key === 'assignees') return item.issue_id ? [item.issue_assignee ?? 'none'] : [];
  if (key === 'labels') return item.issue_label_ids ?? [];
  if (!item.issue_id) return [];
  const due = item.issue_due_date;
  if (!due) return ['none'];
  const today = localDateKey(now);
  if (due < today) return item.issue_status_category === 'done' || item.issue_status_category === 'closed' ? [] : ['overdue'];
  const end = new Date(now);
  end.setDate(end.getDate() + 7);
  if (due === today) return ['today', 'next_week'];
  return due <= localDateKey(end) ? ['next_week'] : [];
}

/**
 * `activeIssueIds`：有数字员工在跑（运行中或排队中）的任务（照 Multica idleOnly）。没有任务的通知（目标）不算「没人在跑」。
 * `pinnedIdleKey`：正在看的那组，开着时不被这一项筛掉（在详情里回复会让数字员工跑起来，行不能从眼前消失）。
 */
export function filterItems(
  items: InboxItem[],
  f: InboxFilters,
  { activeIssueIds, pinnedIdleKey, openGroupKey }: {
    activeIssueIds?: { has(id: string): boolean }; pinnedIdleKey?: string | null; openGroupKey?: string;
  } = {},
): InboxItem[] {
  const now = new Date();
  const matches = (key: string, selected: string[] | undefined, values: string[]) =>
    !selected?.length || values.some((value) => selected.includes(value)) !== !!f.negated?.includes(key);
  return items.filter(
    (i) => (openGroupKey != null && groupKey(i) === openGroupKey) || (
      (!f.unreadOnly || !i.read) &&
      (!f.idleOnly ||
        (i.issue_id != null && !activeIssueIds?.has(i.issue_id)) ||
        (pinnedIdleKey != null && groupKey(i) === pinnedIdleKey)) &&
      (!f.runningOnly || (i.issue_id != null && activeIssueIds?.has(i.issue_id))) &&
      matches('statuses', f.statuses, i.issue_status ? [i.issue_status] : []) &&
      matches('priorities', f.priorities, i.issue_priority ? [i.issue_priority] : []) &&
      matches('actors', f.actors, [actorKey(i) ?? '']) &&
      EXTRA_INBOX_FILTERS.every((key) => matches(key, f[key], inboxFilterValues(i, key, now)))),
  );
}

export function toggle(list: string[], value: string): string[] {
  return list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
}

export type FailureKind = 'window' | 'model_api' | 'rate_limit' | 'quota' | 'auth' | 'repo' | 'timeout' | 'generic';

/**
 * 把运行报错归成一类，列表里显示人话（原始报错在任务详情的动态里）。
 * Kwork 5 小时额度用完单独一类（`window`）；供应商余额 / 额度不足常带着 403 回来，先认额度
 * （和执行节点 classify_error 的 provider_quota_limit 同一口径）。
 */
export function failureKind(text = ''): FailureKind {
  // Kwork 自己的 5 小时额度用完（节点报错尾巴 `[quota.window_exhausted …]`），不是供应商余额不足
  if (/\[quota\.window_exhausted[\] ]/.test(text)) return 'window';
  if (/quota|\b402\b|account balance|insufficient balance|credit balance|余额|额度/i.test(text)) return 'quota';
  if (/\b429\b|rate.?limit|too many requests/i.test(text)) return 'rate_limit';
  if (/cloning into|fatal: |repository .*not found|could not read from remote|git clone/i.test(text)) return 'repo';
  if (/\b40[13]\b|unauthori[sz]ed|forbidden|authentication|invalid.{0,10}(api.?key|token)/i.test(text)) return 'auth';
  if (/api error|\b5\d\d\b|overloaded|invalid character '<'/i.test(text)) return 'model_api';
  if (/timed? ?out|timeout|inactivity/i.test(text)) return 'timeout';
  return 'generic';
}

/** 角落角色的姿势（和 Solo 会话同一套）：运行失败 / 额度用完一类用「失败」，有结果的用「完成」，其余都是要你看一眼 / 处理的 */
const TOAST_ERROR_TYPES = new Set([
  'task_failed',
  'quick_create_failed',
  'quota_exhausted',
  'autopilot_paused',
  'autopilot_quota_exceeded',
  'agent_hop_limit',
]);
const TOAST_DONE_TYPES = new Set(['task_completed', 'agent_completed', 'children_done', 'quick_create_done', 'goal_achieved']);

export function inboxToastKind(type: string): 'done' | 'error' | 'needs-reply' {
  if (TOAST_ERROR_TYPES.has(type)) return 'error';
  if (TOAST_DONE_TYPES.has(type)) return 'done';
  return 'needs-reply';
}
